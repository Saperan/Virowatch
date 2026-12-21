// ponytail: E2E chat primitives for the in-site chat - lifted verbatim
// from virochat/public/assets/js/crypto.js (origin-agnostic IIFE, exports
// window.ViroCrypto). Do not edit by hand; re-lift from the source file.
/* ViroCrypto — end-to-end encryption for ViroAPI.
 *
 * Web Crypto only, no dependencies:
 *   X25519 ECDH -> HKDF-SHA256 -> AES-256-GCM   (falls back to ECDH P-256)
 *
 * The identity private key is generated non-extractable and kept as a CryptoKey
 * in IndexedDB. It never becomes bytes, so no script — ours or injected — can
 * read it out. The server only ever sees public keys, IVs and ciphertext.
 *
 * READ THE LIMITS BLOCK AT THE BOTTOM BEFORE TRUSTING THIS WITH ANYTHING.
 */
(function (root) {
  "use strict";

  var subtle = root.crypto && root.crypto.subtle;
  var enc = new TextEncoder();

  /* ── algorithm probe ─────────────────────────────────── */

  // X25519 shipped in all three engines; P-256 covers anything older.
  var algoPromise = null;
  function algorithm() {
    if (!algoPromise) {
      algoPromise = subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])
        .then(function () { return { name: "X25519" }; })
        .catch(function () { return { name: "ECDH", namedCurve: "P-256" }; });
    }
    return algoPromise;
  }

  /* ── storage ─────────────────────────────────────────── */

  function db() {
    return new Promise(function (resolve, reject) {
      var open = indexedDB.open("virochat", 1);
      open.onupgradeneeded = function () { open.result.createObjectStore("keys"); };
      open.onsuccess = function () { resolve(open.result); };
      open.onerror = function () { reject(open.error); };
    });
  }

  function store(mode, run) {
    return db().then(function (conn) {
      return new Promise(function (resolve, reject) {
        var tx = conn.transaction("keys", mode);
        var request = run(tx.objectStore("keys"));
        request.onsuccess = function () { resolve(request.result); };
        request.onerror = function () { reject(request.error); };
      });
    });
  }

  /* ── identity ─────────────────────────────────────────────────────────────
   * An account has one key, and every device that signs in gets the same one —
   * that is what makes a phone and a desktop able to read the same messages.
   * It is held on the server wrapped under the owner's password, so the server
   * stores it without being able to open it.
   *
   * A device may also hold an older key: the one it generated for itself back
   * when a key belonged to a browser rather than an account. That key can
   * never be moved — it was created non-extractable — so it stays here purely
   * so the messages sealed to it still open on the device that owns them.
   * Nothing is sealed with it any more.
   *
   * `identity()` is therefore "what to seal with", and `identities()` is
   * "everything that might open this". They differ only during the changeover.
   */
  var ACCOUNT_SLOT = "account";     // shared across devices, unwrapped from the vault
  var LEGACY_SLOT = "identity";     // this browser's own old key, if it has one

  var accountPromise = null;
  var legacyPromise = null;

  function accountKey() {
    if (!accountPromise) {
      accountPromise = store("readonly", function (s) { return s.get(ACCOUNT_SLOT); });
    }
    return accountPromise;
  }

  function legacyKey() {
    if (!legacyPromise) {
      // Deliberately does NOT create one. A device with no legacy key is a
      // device that never needed one, and minting it here would put us back to
      // a key per browser.
      legacyPromise = store("readonly", function (s) { return s.get(LEGACY_SLOT); });
    }
    return legacyPromise;
  }

  /* The pair to seal with: the account key once it is unlocked, and the old
     per-browser key until then, so a device that has not yet been through a
     sign-in keeps working exactly as it did. */
  function identity() {
    return accountKey().then(function (account) {
      if (account) return account;
      return legacyKey().then(function (legacy) {
        if (legacy) return legacy;
        throw new Error("This device has no encryption key yet — sign in again to unlock it.");
      });
    });
  }

  /* Every pair that might open something addressed to us, newest first. */
  function identities() {
    return Promise.all([accountKey(), legacyKey()]).then(function (pairs) {
      return pairs.filter(Boolean);
    });
  }

  function hasAccountKey() { return accountKey().then(function (k) { return !!k; }); }

  /* Raw public key to publish to the server. */
  function publicKey() {
    return identity()
      .then(function (pair) { return subtle.exportKey("raw", pair.publicKey); })
      .then(function (raw) { return new Uint8Array(raw); });
  }

  /* ── the vault ────────────────────────────────────────────────────────────
   * The account key, wrapped under the password. PBKDF2 rather than anything
   * newer because it is what Web Crypto actually ships; the iteration count is
   * what carries the weight, and 310k is what OWASP asks for SHA-256.
   */
  var PBKDF2_ROUNDS = 310000;

  function vaultKey(password, salt) {
    return subtle.importKey("raw", enc.encode(String(password)), "PBKDF2", false, ["deriveKey"])
      .then(function (material) {
        return subtle.deriveKey({
          name: "PBKDF2", salt: salt, iterations: PBKDF2_ROUNDS, hash: "SHA-256",
        }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      });
  }

  /* Store the pair as this device's account key. The private half is
     re-imported non-extractable, so although the key travelled to get here it
     cannot leave again from this browser — the vault on the server stays the
     only copy that ever moves. */
  function adoptAccount(pkcs8, publicRaw, algo) {
    return Promise.all([
      subtle.importKey("pkcs8", pkcs8, algo, false, ["deriveBits"]),
      subtle.importKey("raw", publicRaw, algo, true, []),
    ]).then(function (both) {
      var pair = { privateKey: both[0], publicKey: both[1] };
      return store("readwrite", function (s) { return s.put(pair, ACCOUNT_SLOT); })
        .then(function () {
          accountPromise = Promise.resolve(pair);
          cache.clear();          // every derived key belonged to the old identity
          return pair;
        });
    });
  }

  /* Web Crypto will not hand a public key back from a private one, and a
     pkcs8 blob carries the private scalar alone. So the public half rides
     inside the wrapped payload: it is not a secret, and recomputing it would
     mean implementing X25519 here by hand. */
  function packVault(iv, ct, publicRaw) {
    return JSON.stringify({
      v: 1, iv: b64(iv), ct: b64(new Uint8Array(ct)), pub: b64(publicRaw),
    });
  }

  /* Make a brand new account key and wrap it for the server. Returns what the
     server has to store; the unwrapped key is installed here on the way past. */
  function createVault(password, adopt) {
    var salt = root.crypto.getRandomValues(new Uint8Array(16));
    var iv = root.crypto.getRandomValues(new Uint8Array(12));
    return algorithm().then(function (algo) {
      // Extractable only for as long as it takes to wrap it. What is kept
      // locally afterwards is a non-extractable import of the same key.
      return subtle.generateKey(algo, true, ["deriveBits"]).then(function (pair) {
        return Promise.all([
          subtle.exportKey("pkcs8", pair.privateKey),
          subtle.exportKey("raw", pair.publicKey),
        ]).then(function (parts) {
          var pkcs8 = parts[0];
          var publicRaw = new Uint8Array(parts[1]);
          return vaultKey(password, salt)
            .then(function (kek) {
              return subtle.encrypt({ name: "AES-GCM", iv: iv }, kek, pkcs8);
            })
            .then(function (ct) {
              var made = { salt: b64(salt), wrapped: packVault(iv, ct, publicRaw),
                           pkcs8: pkcs8, publicRaw: publicRaw, algo: algo };
              // vccSetupKeys passes adopt=false: the new key must not become
              // this browser's identity until the vault is safely on the server.
              if (adopt === false) return made;
              return adoptAccount(pkcs8, publicRaw, algo).then(function () { return made; });
            });
        });
      });
    });
  }

  /* The key material inside a vault, without installing it. */
  function openVault(password, vault) {
    if (!vault || !vault.salt || !vault.wrapped) {
      return Promise.reject(new Error("There is no key vault for this account"));
    }
    var body;
    try { body = JSON.parse(vault.wrapped); } catch (_) {
      return Promise.reject(new Error("This account's key vault is unreadable"));
    }
    var salt = unb64(vault.salt);
    return algorithm().then(function (algo) {
      return vaultKey(password, salt).then(function (kek) {
        return subtle.decrypt(
          { name: "AES-GCM", iv: unb64(body.iv) }, kek, unb64(body.ct)
        );
      }).catch(function () {
        // Indistinguishable from a corrupt vault on purpose: the common case by
        // far is a mistyped password, and guessing which is which helps nobody.
        throw new Error("That password did not open your messages");
      }).then(function (pkcs8) {
        return { pkcs8: pkcs8, publicRaw: unb64(body.pub), algo: algo };
      });
    });
  }

  /* Open the vault with the password and adopt the key inside it. */
  function unlockVault(password, vault) {
    return openVault(password, vault).then(function (got) {
      return adoptAccount(got.pkcs8, got.publicRaw, got.algo);
    });
  }

  /* The same key, wrapped under a new password.
   *
     The old password is required and not merely convenient: what is stored
     locally is a non-extractable import, so the only way back to the key
     material is through the vault itself. That is the point — it means a
     password change re-wraps the existing key rather than minting a new one,
     and the history keeps opening afterwards. */
  function rewrapVault(oldPassword, newPassword, vault) {
    if (!newPassword) return Promise.reject(new Error("Enter the new password"));
    return openVault(oldPassword, vault).then(function (got) {
      var salt = root.crypto.getRandomValues(new Uint8Array(16));
      var iv = root.crypto.getRandomValues(new Uint8Array(12));
      return vaultKey(newPassword, salt)
        .then(function (kek) {
          return subtle.encrypt({ name: "AES-GCM", iv: iv }, kek, got.pkcs8);
        })
        .then(function (ct) {
          // Adopted again so the device is definitely holding the key it just
          // re-wrapped, whatever it held a moment ago.
          return adoptAccount(got.pkcs8, got.publicRaw, got.algo).then(function () {
            return { salt: b64(salt), wrapped: packVault(iv, ct, got.publicRaw) };
          });
        });
    });
  }

  /* Whether this device can open anything at all — an account key, or the one
     it made for itself back when a key belonged to a browser. */
  function hasAnyKey() {
    return identities().then(function (list) { return list.length > 0; });
  }

  /* The public half of every key this device holds — the account's, and the
     one this browser generated for itself before accounts had their own.
   *
     Published together so a peer can still derive the pair key for messages
     sealed to the older one. Public keys are not secret and throwing one away
     is what made history disappear when an account changed keys. */
  function publicKeys() {
    return identities().then(function (pairs) {
      return Promise.all(pairs.map(function (pair) {
        return subtle.exportKey("raw", pair.publicKey)
          .then(function (raw) { return new Uint8Array(raw); })
          .catch(function () { return null; });
      })).then(function (keys) { return keys.filter(Boolean); });
    });
  }

  /* ── key agreement ───────────────────────────────────── */

  /* Core agreement, kept free of storage so it is directly testable.
     Salt binds the key to the *pair* (order-independent), info to the purpose,
     so a DM key can never be replayed as a channel-wrapping key. */
  function agree(privateKey, myPublicRaw, peerPublicRaw, purpose) {
    return algorithm().then(function (algo) {
      return subtle.importKey("raw", peerPublicRaw, algo, false, []).then(function (peer) {
        var params = algo.name === "X25519"
          ? { name: "X25519", public: peer }
          : { name: "ECDH", public: peer };
        return subtle.deriveBits(params, privateKey, 256);
      }).then(function (secret) {
        return subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
      }).then(function (material) {
        return subtle.deriveKey({
          name: "HKDF",
          hash: "SHA-256",
          salt: pairSalt(myPublicRaw, peerPublicRaw),
          info: enc.encode("virochat/" + purpose)
        }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      });
    });
  }

  function pairSalt(a, b) {
    var first = compare(a, b) <= 0 ? a : b;
    var second = first === a ? b : a;
    var salt = new Uint8Array(first.length + second.length);
    salt.set(first, 0); salt.set(second, first.length);
    return salt;
  }

  function compare(a, b) {
    for (var i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    return a.length - b.length;
  }

  var cache = new Map();

  function keyFor(peerPublicRaw, purpose) {
    var id = purpose + ":" + hex(peerPublicRaw);
    if (!cache.has(id)) {
      cache.set(id, identity().then(function (pair) {
        return publicKey().then(function (mine) {
          return agree(pair.privateKey, mine, peerPublicRaw, purpose);
        });
      }));
    }
    return cache.get(id);
  }

  /* Every key this device could open something with, newest first.
   *
     Sealing always uses one key — the account's. Opening has to try more than
     that, because messages sealed before this device joined the account were
     addressed to the key it made for itself. Those cannot be re-sealed and the
     old key cannot be moved anywhere, so the only way they stay readable is to
     keep trying it. One extra ECDH on the rare failure path, and history that
     would otherwise have been lost. */
  function keysFor(peerPublicRaw, purpose) {
    var id = "all:" + purpose + ":" + hex(peerPublicRaw);
    if (!cache.has(id)) {
      cache.set(id, identities().then(function (pairs) {
        return Promise.all(pairs.map(function (pair) {
          return subtle.exportKey("raw", pair.publicKey)
            .then(function (raw) {
              return agree(pair.privateKey, new Uint8Array(raw), peerPublicRaw, purpose);
            })
            // A key that will not agree is one to skip, not one to fail on.
            .catch(function () { return null; });
        })).then(function (keys) { return keys.filter(Boolean); });
      }));
    }
    return cache.get(id);
  }

  /* Try each of them, hand back the first that opens. The last failure is
     rethrown so the caller still sees a real error rather than a silent
     undefined. */
  function openAny(peerPublicRaw, purpose, attempt) {
    return keysFor(peerPublicRaw, purpose).then(function (keys) {
      if (!keys.length) throw new Error("This device has no key for that conversation");
      var lastError = null;
      var tryAt = function (i) {
        if (i >= keys.length) throw lastError || new Error("Could not open that");
        return Promise.resolve()
          .then(function () { return attempt(keys[i]); })
          .catch(function (err) { lastError = err; return tryAt(i + 1); });
      };
      return tryAt(0);
    });
  }

  /* ── sealed envelopes ────────────────────────────────── */

  /* `aad` is authenticated but not encrypted — put the conversation id and
     sender in it so a valid message cannot be replayed into another thread. */
  function sealWith(key, plaintext, aad) {
    var iv = root.crypto.getRandomValues(new Uint8Array(12));
    return subtle.encrypt(
      { name: "AES-GCM", iv: iv, additionalData: enc.encode(aad || "") },
      key, plaintext
    ).then(function (ct) {
      return { v: 1, iv: b64(iv), ct: b64(new Uint8Array(ct)) };
    });
  }

  function openWith(key, envelope, aad) {
    return subtle.decrypt(
      { name: "AES-GCM", iv: unb64(envelope.iv), additionalData: enc.encode(aad || "") },
      key, unb64(envelope.ct)
    ).then(function (plain) { return new Uint8Array(plain); });
  }

  /* Direct messages: one key per peer. */
  function seal(peerPublicRaw, plaintext, aad) {
    return keyFor(peerPublicRaw, "dm/v1").then(function (key) { return sealWith(key, plaintext, aad); });
  }

  function open(peerPublicRaw, envelope, aad) {
    return openAny(peerPublicRaw, "dm/v1", function (key) {
      return openWith(key, envelope, aad);
    });
  }

  /* ── the same thing, without the base64 ──────────────────────────────
   * seal()/open() take and return an envelope with base64 fields, because a
   * message envelope travels inside JSON and has to be a string.
   *
   * A file chunk is already bytes. Pushing it through the string form meant
   * building a 4MB string one character at a time and decoding it straight
   * back — measurably a hundred times the cost of the decryption itself.
   * These are the same operations with that detour removed; the ciphertext
   * they produce is identical, so the two are interchangeable on the wire.
   */
  function sealRawWith(key, plaintext, aad) {
    var iv = root.crypto.getRandomValues(new Uint8Array(12));
    return subtle.encrypt(
      { name: "AES-GCM", iv: iv, additionalData: enc.encode(aad || "") },
      key, plaintext
    ).then(function (ct) { return { iv: iv, ct: new Uint8Array(ct) }; });
  }

  /* Raw bytes against a key we already hold — a group key, which is not
     derived from any one peer. Same operations as sealRaw/openRaw without the
     pairwise derivation in front. */
  function sealRawWithKey(key, plaintext, aad) { return sealRawWith(key, plaintext, aad); }

  /* The same seal with the nonce supplied rather than drawn at random, and
     only the ciphertext handed back — the caller already knows the nonce, so
     sending it would be twelve wasted bytes.
   *
   * For voice: a 20ms Opus frame is around sixty bytes, so a random IV beside
   * every one of them would be a fifth of the bandwidth. The call packet
   * derives its nonce from (direction, epoch, sequence) instead.
   *
   * The rule that comes with it: a nonce must never repeat for a given key.
   * AES-GCM does not merely weaken when one does — it hands over the
   * authentication key. Anything calling this owns that guarantee, which is
   * why it is a separate function with a separate name rather than an
   * argument to the one above. */
  function sealRawWithNonce(key, plaintext, aad, nonce) {
    if (!(nonce && nonce.length === 12)) {
      return Promise.reject(new Error("A 12-byte nonce is required"));
    }
    return subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: enc.encode(aad || "") },
      key, plaintext
    ).then(function (ct) { return new Uint8Array(ct); });
  }

  function openRawWithKey(key, iv, ct, aad) {
    return subtle.decrypt(
      { name: "AES-GCM", iv: iv, additionalData: enc.encode(aad || "") },
      key, ct
    ).then(function (plain) { return new Uint8Array(plain); });
  }

  function sealRaw(peerPublicRaw, plaintext, aad) {
    return keyFor(peerPublicRaw, "dm/v1")
      .then(function (key) { return sealRawWith(key, plaintext, aad); });
  }

  /* iv and ct are Uint8Arrays — subarrays of the stored chunk, with no copy. */
  function openRaw(peerPublicRaw, iv, ct, aad) {
    return openAny(peerPublicRaw, "dm/v1", function (key) {
      return subtle.decrypt(
        { name: "AES-GCM", iv: iv, additionalData: enc.encode(aad || "") },
        key, ct
      ).then(function (plain) { return new Uint8Array(plain); });
    });
  }

  /* ── channels (sender keys) ──────────────────────────── */

  /* Discord-style rooms: one random AES key per channel epoch, wrapped once per
     member over the pairwise key. Rotate on every membership change, or a
     removed member keeps reading. */
  function newChannelKey() {
    return subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  }

  function wrapChannelKey(channelKey, peerPublicRaw) {
    return subtle.exportKey("raw", channelKey).then(function (raw) {
      return keyFor(peerPublicRaw, "channel-key/v1").then(function (key) {
        return sealWith(key, new Uint8Array(raw), "channel-key");
      });
    });
  }

  function unwrapChannelKey(envelope, peerPublicRaw) {
    /* Group keys are wrapped per member, and a member's older epochs were
       wrapped to whatever key they had at the time — so this needs the same
       every-key attempt the message path uses, or joining an account on a
       second device silently loses the rooms. */
    return openAny(peerPublicRaw, "channel-key/v1", function (key) {
      return openWith(key, envelope, "channel-key");
    }).then(function (raw) {
      return subtle.importKey("raw", raw, { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
    });
  }

  /* ── safety number ───────────────────────────────────── */

  /* Compare out of band (in person, over the phone). Without this the server
     can hand each side its own public key and read everything. */
  function safetyNumber(myPublicRaw, peerPublicRaw) {
    return subtle.digest("SHA-256", pairSalt(myPublicRaw, peerPublicRaw)).then(function (hash) {
      var view = new DataView(hash);
      var groups = [];
      for (var i = 0; i < 8; i++) {
        groups.push(String(view.getUint32(i * 4) % 100000).padStart(5, "0"));
      }
      return groups.join(" ");
    });
  }

  /* ── helpers ─────────────────────────────────────────── */

  function b64(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function unb64(text) {
    var s = atob(text);
    var bytes = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return bytes;
  }

  function hex(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, "0");
    return s;
  }

  /* ── self-check ──────────────────────────────────────── */

  /* Ephemeral keys, no IndexedDB, so this runs in Node as well as the browser. */
  async function demo() {
    var algo = await algorithm();
    var alice = await subtle.generateKey(algo, false, ["deriveBits"]);
    var bob = await subtle.generateKey(algo, false, ["deriveBits"]);
    var alicePub = new Uint8Array(await subtle.exportKey("raw", alice.publicKey));
    var bobPub = new Uint8Array(await subtle.exportKey("raw", bob.publicKey));

    var aKey = await agree(alice.privateKey, alicePub, bobPub, "dm/v1");
    var bKey = await agree(bob.privateKey, bobPub, alicePub, "dm/v1");

    var message = enc.encode("keep the hairline");
    var sealed = await sealWith(aKey, message, "convo:design-crit");
    var opened = await openWith(bKey, sealed, "convo:design-crit");
    if (new TextDecoder().decode(opened) !== "keep the hairline") throw new Error("round trip failed");

    // Wrong thread must not open, even with the right key.
    var rejectedAad = false;
    try { await openWith(bKey, sealed, "convo:general"); } catch (err) { rejectedAad = true; }
    if (!rejectedAad) throw new Error("AAD not authenticated");

    // Flipped ciphertext byte must not open.
    var tampered = unb64(sealed.ct); tampered[0] ^= 1;
    var rejectedTamper = false;
    try {
      await openWith(bKey, { iv: sealed.iv, ct: b64(tampered) }, "convo:design-crit");
    } catch (err) { rejectedTamper = true; }
    if (!rejectedTamper) throw new Error("tampering not detected");

    // Purpose separation: a channel-wrap key must not open a DM envelope.
    var wrongPurpose = await agree(bob.privateKey, bobPub, alicePub, "channel-key/v1");
    var rejectedPurpose = false;
    try { await openWith(wrongPurpose, sealed, "convo:design-crit"); } catch (err) { rejectedPurpose = true; }
    if (!rejectedPurpose) throw new Error("HKDF info not binding");

    // Channel key survives wrap and unwrap.
    var channelKey = await newChannelKey();
    var raw = new Uint8Array(await subtle.exportKey("raw", channelKey));
    var wrapped = await sealWith(await agree(alice.privateKey, alicePub, bobPub, "channel-key/v1"), raw, "channel-key");
    var unwrapped = await openWith(wrongPurpose, wrapped, "channel-key");
    if (hex(unwrapped) !== hex(raw)) throw new Error("channel key wrap failed");

    // Safety numbers must agree from both sides.
    var one = await safetyNumber(alicePub, bobPub);
    var two = await safetyNumber(bobPub, alicePub);
    if (one !== two) throw new Error("safety number not symmetric");

    return { algorithm: algo.name, safetyNumber: one, envelopeBytes: sealed.ct.length };
  }

  root.ViroCrypto = {
    identity: identity,
    publicKey: publicKey,
    seal: seal,
    open: open,
    sealRaw: sealRaw,
    openRaw: openRaw,
    sealRawWithKey: sealRawWithKey,
    sealRawWithNonce: sealRawWithNonce,
    openRawWithKey: openRawWithKey,
    /* The account key and the vault it travels in. */
    createVault: createVault,
    adoptAccount: adoptAccount,
    openVault: openVault,
    unlockVault: unlockVault,
    rewrapVault: rewrapVault,
    hasAccountKey: hasAccountKey,
    hasAnyKey: hasAnyKey,
    publicKeys: publicKeys,
    newChannelKey: newChannelKey,
    wrapChannelKey: wrapChannelKey,
    unwrapChannelKey: unwrapChannelKey,
    sealWith: sealWith,
    openWith: openWith,
    safetyNumber: safetyNumber,
    agree: agree,
    algorithm: algorithm,
    demo: demo
  };
  if (typeof module !== "undefined" && module.exports) module.exports = root.ViroCrypto;

  /* ── LIMITS ──────────────────────────────────────────────────────────────
   * 1. No forward secrecy. Static ECDH means one stolen identity key decrypts
   *    every message ever sent. Fix = Double Ratchet (libsignal) or MLS
   *    (RFC 9420). Do this before anyone relies on it.
   * 2. Web delivery is the weak link. The server ships the JavaScript, so a
   *    hostile server ships key-stealing JavaScript. No in-page code prevents
   *    this. Mitigate with SRI and a signed desktop/mobile build.
   * 3. Safety numbers are useless until the UI makes people compare them.
   * 4. Metadata stays in the clear: who talks to whom, when, and how much.
   * ─────────────────────────────────────────────────────────────────────── */
})(typeof globalThis !== "undefined" ? globalThis : this);
