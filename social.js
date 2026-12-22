/**
 * social.js — Viro account friends + encrypted DMs v2
 *
 * Uses the signed-in Viro account (localStorage "vw_account") anywhere it is
 * used: profile pictures/banners come from /vc-profile, user search/friends/
 * messages ride the same /api/vc-chat routes as ViroBox, and DMs are sealed
 * with viro-crypto.js (same key vault/protocol as ViroBox's chat).
 *
 * Load after viro-account.js and viro-crypto.js.
 */
(function () {
  "use strict";

  // Friends/chat stay parked until the VPS relay is fast and reliable.
  var FRIENDS_DISABLED = true;
  var LS_ACCOUNT = "vw_account";
  var CHAT_KEY_PREFIX = "vw_chat_key_v1_";
  var POLL_OPEN_MS = 3000;
  var POLL_IDLE_MS = 25000;
  var PROFILE_CACHE = {};
  var MSG_CACHE = {};
  var PEER_KEYS = {};
  var searchTimer = 0;
  var convTimer = null;
  var idleTimer = null;
  var msgBusy = false;
  var keyBusy = null;
  var ensureBusy = null;
  var chatHandlerAttached = false;

  var state = {
    view: "list", // list | conv | new | req | login
    friends: { friends: [], incoming: [], outgoing: [], blocked: [] },
    threads: [],
    active: null,
    messages: [],
    lastMsgSig: "",
    blocked: false,
    replyId: null,
    editingId: null,
    picker: false,
    pickerTab: "emoji",
    filter: "",
    newQ: "",
    newRows: [],
    vcc: { id: "", ready: false, locked: true, needUnlock: false, error: "" }
  };

  /* ── small DOM / utility helpers ─────────────────────────────────── */

  function $(id) { return document.getElementById(id); }

  function h(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function clear(n) { while (n && n.firstChild) n.removeChild(n.firstChild); }

  function toast(msg, isError) {
    var t = $("vwl-toast");
    if (!t) { t = document.createElement("div"); t.id = "vwl-toast"; document.body.appendChild(t); }
    t.textContent = msg;
    t.style.borderColor = isError ? "rgba(255,80,80,.4)" : "";
    t.className = "vwl-show";
    clearTimeout(t._tid);
    t._tid = setTimeout(function () { t.className = ""; t.style.borderColor = ""; }, 3200);
  }

  function account() {
    try {
      var a = JSON.parse(localStorage.getItem(LS_ACCOUNT) || "null");
      if (a && a.session && a.user && a.user.id) return a;
    } catch (_) {}
    return null;
  }
  function loggedIn() { return !!account(); }
  function myId() { var a = account(); return a ? String(a.user.id) : ""; }
  function myUser() { var a = account(); return a ? a.user : null; }
  function authHeader() {
    var a = account();
    return a && a.session ? { Authorization: "Bearer " + a.session } : {};
  }

  function base() {
    try {
      if (window.vwAccount && typeof window.vwAccount.base === "function") {
        return String(window.vwAccount.base()).replace(/\/+$/, "");
      }
    } catch (_) {}
    try {
      var o = localStorage.getItem("vw_auth_base");
      if (o) return String(o).replace(/\/+$/, "");
    } catch (_) {}
    try {
      var host = location.hostname;
      if (host === "127.0.0.1" || host === "localhost") return "http://127.0.0.1:8790/api";
    } catch (_) {}
    return "https://virobox.cc/api";
  }

  function api(path, body, opts) {
    opts = opts || {};
    if (!loggedIn()) {
      var na = new Error("Sign in to your Viro account first.");
      na.status = 401;
      return Promise.reject(na);
    }
    var method = opts.method || (body !== undefined ? "POST" : "GET");
    var headers = Object.assign({}, authHeader());
    if (body !== undefined && method !== "GET") headers["Content-Type"] = "application/json";
    return fetch(base() + "/vc-chat/" + path, {
      method: method,
      headers: headers,
      body: method === "GET" ? undefined : JSON.stringify(body || {}),
      cache: "no-store",
      mode: "cors"
    }).then(function (r) {
      return r.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : {}; } catch (_) {}
        if (!r.ok) {
          var msg = (data && (data.error || data.message || data.detail)) ||
            ("Chat request failed (" + r.status + ")");
          var err = new Error(msg);
          err.status = r.status;
          throw err;
        }
        return data || {};
      });
    }, function () {
      var err = new Error("Account server unreachable — check your connection.");
      err.net = true;
      throw err;
    });
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function initials(u) {
    var n = String((u && (u.displayName || u.name || u.username)) || "?").trim();
    return (n.split(/\s+/).slice(0, 2).map(function (x) { return x[0] || ""; }).join("") || "?").toUpperCase();
  }

  function displayName(u) {
    if (!u) return "Unknown";
    var n = String(u.displayName || u.name || u.username || "Unknown").trim();
    return n || "Unknown";
  }

  function statusLabel(u) {
    var st = String((u && u.status) || "offline");
    if (st === "online") return "Online";
    if (st === "idle") return "Idle";
    if (st === "dnd") return "Do not disturb";
    if (st === "offline") {
      if (u && u.lastSeen) {
        try { return "Last seen " + new Date(Number(u.lastSeen)).toLocaleString(); } catch (_) {}
      }
      return "Offline";
    }
    return st;
  }

  function avatarUrl(u) {
    if (!u || !u.id) return "";
    return base() + "/vc-avatar?user=" + encodeURIComponent(String(u.id)) + "&t=" +
      encodeURIComponent(String(u.avatarId || "0"));
  }

  function mediaUrl(id) {
    return id ? base() + "/vc-media?id=" + encodeURIComponent(String(id)) : "";
  }

  function makeAvatar(u, cls) {
    var wrap = h("span", "vwsoc-avwrap");
    var im = h("span", "vwsoc-avfallback", initials(u));
    wrap.appendChild(im);
    if (u && u.id) {
      var img = document.createElement("img");
      img.className = "vwsoc-av" + (cls ? " " + cls : "");
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.src = avatarUrl(u);
      img.addEventListener("error", function () { if (img.parentNode) img.parentNode.removeChild(img); });
      wrap.appendChild(img);
    }
    var dot = h("span", "vwsoc-statusdot" + (u && u.status ? " " + u.status : ""));
    wrap.appendChild(dot);
    return wrap;
  }

  /* ── playback helpers (kept for deeplink.js) ───────────────────── */

  function findNativeVideo() {
    var v = document.getElementById("viroBackupPlayer");
    if (v && v.offsetParent !== null) return v;
    return null;
  }

  window.vwSeekTo = function (t, tries) {
    t = Number(t) || 0;
    if (t <= 0) return;
    tries = tries == null ? 80 : tries;
    var v = findNativeVideo();
    if (v && v.readyState >= 1 && (!v.duration || t < v.duration + 2)) {
      try { v.currentTime = t; if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); } } catch (_) {}
      return;
    }
    if (tries <= 0) { toast("Loaded — jump to " + clock(t) + " manually."); return; }
    setTimeout(function () { window.vwSeekTo(t, tries - 1); }, 250);
  };

  function clock(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ":" : "") + (h && m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }

  window.vwPlayEpisodeAt = function (key, t) {
    if (typeof window.viroResume !== "function") return false;
    var p = String(key || "").split("|");
    if (p.length < 2) return false;
    var cat = p[0], mov = p[1], season = p[2] || null, ep = Number(p[3]) || 0;
    var dub = p[4] === "1";
    var cur = typeof window.vwCurrentEpisodeKey === "function" ? window.vwCurrentEpisodeKey() : null;
    var sameEp = cur && cur.split("|").slice(0, 4).join("|") === p.slice(0, 4).join("|");
    Promise.resolve(sameEp ? true : window.viroResume(cat, mov, season, ep, dub))
      .then(function (ok) {
        if (ok !== false && t > 0) setTimeout(function () { window.vwSeekTo(t); }, sameEp ? 0 : 600);
      }).catch(function () {});
    return true;
  };

  window.vwClipLink = function (key, t) {
    var p = String(key || "").split("|");
    var cat = p[0], mov = p[1], season = p[2] || "", ep = (Number(p[3]) || 0) + 1;
    var qs = cat === "movies" ? "play=" + encodeURIComponent(mov)
      : cat === "shows" ? "play=" + encodeURIComponent(mov) + "&sk=" + encodeURIComponent(season || "S1") + "&ep=" + ep
      : cat === "anime" ? "play=" + encodeURIComponent(mov) + "&ep=" + ep
      : "";
    if (!qs) return location.origin + location.pathname;
    if (p[4] === "1") qs += "&dub=1";
    if (t > 0) qs += "&t=" + Math.floor(t);
    return location.origin + location.pathname + "?" + qs;
  };

  /* ── ViroCrypto / ViroChat E2EE ─────────────────────────────────── */

  function b64(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function unb64(text) {
    var s = atob(text), u = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
    return u;
  }
  function pairAad(a, b) {
    return "virochat/dm/" + (a < b ? a + "|" + b : b + "|" + a);
  }
  function vccReset(msg, needUnlock) {
    state.vcc.ready = false;
    state.vcc.locked = true;
    state.vcc.needUnlock = !!needUnlock;
    state.vcc.error = msg || "";
  }
  function vccReady(id) {
    state.vcc.id = id || myId();
    state.vcc.ready = true;
    state.vcc.locked = false;
    state.vcc.needUnlock = false;
    state.vcc.error = "";
  }

  function chatWrapKey() {
    var a = account();
    var token = a && a.session;
    if (!token || !window.crypto || !window.crypto.subtle) return Promise.reject(new Error("No session"));
    var enc = new TextEncoder();
    return window.crypto.subtle.importKey("raw", enc.encode(String(token)), "HKDF", false, ["deriveKey"])
      .then(function (base) {
        return window.crypto.subtle.deriveKey({
          name: "HKDF", hash: "SHA-256",
          salt: enc.encode("virowatch-chat-key-v1"),
          info: enc.encode("account-key")
        }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      });
  }

  function rememberChatKey(userId, pkcs8, publicRaw, algo) {
    try {
      if (!userId || !pkcs8 || !publicRaw || !algo) return Promise.resolve();
      var iv = window.crypto.getRandomValues(new Uint8Array(12));
      var payload = new TextEncoder().encode(JSON.stringify({
        pkcs8: b64(new Uint8Array(pkcs8)),
        pub: b64(new Uint8Array(publicRaw)),
        algo: algo
      }));
      return chatWrapKey().then(function (key) {
        return window.crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, payload);
      }).then(function (ct) {
        try {
          localStorage.setItem(CHAT_KEY_PREFIX + String(userId), JSON.stringify({
            v: 1, iv: b64(iv), ct: b64(new Uint8Array(ct))
          }));
        } catch (_) {}
      }).catch(function () {});
    } catch (_) { return Promise.resolve(); }
  }

  function recallChatKey(userId) {
    var raw = "";
    try { raw = localStorage.getItem(CHAT_KEY_PREFIX + String(userId)) || ""; } catch (_) {}
    if (!raw) return Promise.resolve(null);
    var rec = null;
    try { rec = JSON.parse(raw); } catch (_) {}
    if (!rec || rec.v !== 1 || !rec.iv || !rec.ct) return Promise.resolve(null);
    return chatWrapKey().then(function (key) {
      return window.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: unb64(String(rec.iv)) }, key, unb64(String(rec.ct)));
    }).then(function (plain) {
      var obj = JSON.parse(new TextDecoder().decode(new Uint8Array(plain)));
      return { pkcs8: unb64(String(obj.pkcs8)), publicRaw: unb64(String(obj.pub)), algo: obj.algo };
    }).catch(function () {
      try { localStorage.removeItem(CHAT_KEY_PREFIX + String(userId)); } catch (_) {}
      return null;
    });
  }

  function forgetChatKeys() {
    try {
      var kill = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(CHAT_KEY_PREFIX) === 0) kill.push(k);
      }
      for (var j = 0; j < kill.length; j++) localStorage.removeItem(kill[j]);
    } catch (_) {}
  }

  function setupKeys(password) {
    if (keyBusy) return keyBusy;
    keyBusy = setupKeysInner(password).then(function (ok) {
      keyBusy = null;
      return ok;
    }, function (e) {
      keyBusy = null;
      throw e;
    });
    return keyBusy;
  }

  async function setupKeysInner(password) {
    var C = window.ViroCrypto;
    var me = myId();
    if (!C || !me) return false;
    if (!password) {
      vccReset("Enter your account password to unlock encrypted chats.", true);
      return false;
    }
    try {
      var keys = await api("keys?user=" + encodeURIComponent(me));
      var serverPub = String((keys && keys.publicKey) || "");
      var vaultReply = await api("keys/vault");
      var vault = (vaultReply && vaultReply.vault) || null;
      if (myId() !== me) return false;
      if (serverPub || vault) {
        if (!vault) {
          vccReset("This account has a chat key, but its server vault is missing.", true);
          return false;
        }
        var opened = await C.openVault(password, vault);
        await C.adoptAccount(opened.pkcs8, opened.publicRaw, opened.algo);
        var local = b64(await C.publicKey());
        if (serverPub && local !== serverPub) {
          vccReset("That password did not unlock this account's chat key.", true);
          return false;
        }
        if (!serverPub) await api("keys", { publicKey: local });
        if (myId() !== me) return false;
        await rememberChatKey(me, opened.pkcs8, opened.publicRaw, opened.algo);
        vccReady(me);
        PEER_KEYS = {};
        return true;
      }
      var made = await C.createVault(password, false);
      if (myId() !== me) return false;
      await api("keys/vault", { salt: made.salt, wrapped: made.wrapped });
      await api("keys", { publicKey: b64(made.publicRaw) });
      if (myId() !== me) return false;
      await C.adoptAccount(made.pkcs8, made.publicRaw, made.algo);
      if (myId() !== me) return false;
      await rememberChatKey(me, made.pkcs8, made.publicRaw, made.algo);
      vccReady(me);
      PEER_KEYS = {};
      return true;
    } catch (e) {
      vccReset((e && e.message) || "Could not unlock chats.", true);
      return false;
    }
  }

  function ensureKeys() {
    if (ensureBusy) return ensureBusy;
    ensureBusy = (async function () {
      if (keyBusy) {
        try { await keyBusy; } catch (_) {}
      }
      var C = window.ViroCrypto;
      var me = myId();
      if (!C || !me) return false;
      if (state.vcc.ready && state.vcc.id === me) return true;
      return ensureKeysInner(C, me);
    })().then(function (ok) {
      ensureBusy = null;
      return ok;
    }, function (e) {
      ensureBusy = null;
      throw e;
    });
    return ensureBusy;
  }

  async function ensureKeysInner(C, me) {
    try {
      var keys = await api("keys?user=" + encodeURIComponent(me));
      var serverPub = String((keys && keys.publicKey) || "");
      var local = "";
      if (await C.hasAccountKey()) {
        local = b64(await C.publicKey());
        if (!serverPub || local === serverPub) {
          vccReady(me);
          return true;
        }
      }
      // No IndexedDB key on this device, but the session is still signed in:
      // recover the account key from its session-wrapped local copy.
      var cached = await recallChatKey(me);
      if (cached) {
        try {
          await C.adoptAccount(cached.pkcs8, cached.publicRaw, cached.algo);
          local = b64(await C.publicKey());
          if (!serverPub || local === serverPub) {
            vccReady(me);
            PEER_KEYS = {};
            return true;
          }
        } catch (_) {}
      }
      vccReset("Enter your account password to unlock encrypted chats on this device.", true);
      return false;
    } catch (e) {
      vccReset("Chat is unavailable - " + ((e && e.message) || "try again."), false);
      return false;
    }
  }

  async function rewrapChatKey(userId, oldPassword, newPassword) {
    var C = window.ViroCrypto;
    var me = myId();
    if (!C || !me) return false;
    if (!newPassword) {
      vccReset("Enter the new account password to update encrypted chats.", true);
      return false;
    }
    if (!oldPassword) return setupKeys(newPassword);
    try {
      var vaultReply = await api("keys/vault");
      var vault = vaultReply && vaultReply.vault;
      if (!vault) return setupKeys(newPassword);
      var opened = await C.openVault(oldPassword, vault);
      var rw = await C.rewrapVault(oldPassword, newPassword, vault);
      if (myId() !== me) return false;
      await api("keys/vault", { salt: rw.salt, wrapped: rw.wrapped, replace: true });
      if (myId() !== me) return false;
      await rememberChatKey(me, opened.pkcs8, opened.publicRaw, opened.algo);
      vccReady(me);
      PEER_KEYS = {};
      return true;
    } catch (e) {
      vccReset((e && e.message) || "Could not update encrypted chats.", true);
      return false;
    }
  }

  async function peerKeys(userId) {
    userId = String(userId || "");
    if (PEER_KEYS[userId]) return PEER_KEYS[userId];
    var d = await api("keys?user=" + encodeURIComponent(userId));
    var list = (d && Array.isArray(d.keys) ? d.keys : [])
      .concat(d && d.publicKey ? [d.publicKey] : []);
    var seen = {}, keys = [];
    for (var i = 0; i < list.length; i++) {
      var k = list[i];
      if (!k || seen[k]) continue;
      seen[k] = 1;
      try { keys.push(unb64(String(k))); } catch (_) {}
    }
    if (!keys.length) throw new Error("They haven't set up encrypted chat yet.");
    PEER_KEYS[userId] = keys;
    return keys;
  }

  async function sealFor(otherId, payload) {
    var C = window.ViroCrypto;
    var me = myId();
    if (!C || !me) throw new Error("Chat is not set up.");
    var keys = await peerKeys(otherId);
    var env = await C.seal(keys[0],
      new TextEncoder().encode(JSON.stringify(payload)), pairAad(me, otherId));
    return JSON.stringify(env);
  }

  async function openFrom(otherId, envelopeText) {
    var C = window.ViroCrypto;
    var me = myId();
    var env = null;
    try { env = JSON.parse(envelopeText); } catch (_) {}
    if (!C || !me || !env) {
      return { kind: "text", text: "🔒 Can't decrypt this message", failed: true };
    }
    try {
      var keys = await peerKeys(otherId);
      var last = null;
      for (var i = 0; i < keys.length; i++) {
        try {
          var bytes = await C.open(keys[i], env, pairAad(me, otherId));
          return JSON.parse(new TextDecoder().decode(bytes));
        } catch (e) { last = e; }
      }
      throw last || new Error("could not open");
    } catch (_) {
      delete PEER_KEYS[String(otherId)];
      return { kind: "text", text: "🔒 Can't decrypt this message", failed: true };
    }
  }

  /* ── data loading ───────────────────────────────────────────────── */

  async function loadFriends() {
    if (!loggedIn()) return;
    var d = await api("friends");
    state.friends = {
      friends: Array.isArray(d.friends) ? d.friends : [],
      incoming: Array.isArray(d.incoming) ? d.incoming : [],
      outgoing: Array.isArray(d.outgoing) ? d.outgoing : [],
      blocked: Array.isArray(d.blocked) ? d.blocked : []
    };
    updateBadge();
  }

  async function loadThreads() {
    if (!loggedIn()) return;
    var d = await api("threads");
    state.threads = Array.isArray(d.threads) ? d.threads : [];
    updateBadge();
  }

  async function refreshAll() {
    if (!loggedIn()) return;
    try {
      await Promise.all([loadFriends(), loadThreads()]);
    } catch (e) {
      if (e && e.status === 401) vccReset("", false);
    }
    ensureKeys().then(function () {
      if (modal && modal.classList.contains("vws-open")) renderAll();
    });
  }

  function updateBadge() {
    var n = state.friends.incoming.length;
    state.threads.forEach(function (t) { n += Number(t.unread) || 0; });
    var b = $("railSocialBadge");
    if (!b) return;
    if (n > 0) { b.textContent = n > 99 ? "99+" : String(n); b.style.display = ""; }
    else { b.textContent = ""; b.style.display = "none"; }
  }

  /* ── styles (ViroBox chat look, scoped to the Virowatch modal) ──── */

  function css() {
    if ($("vwSocialCss")) return;
    var s = document.createElement("style");
    s.id = "vwSocialCss";
    s.textContent = `
#railSocialBtn{position:relative}
#railSocialBtn.is-disabled{opacity:.34;filter:grayscale(1);cursor:not-allowed}
#railSocialBtn.is-disabled:hover{background:none;color:inherit}
#railSocialBadge{min-width:16px;height:16px;padding:0 4px;border-radius:99px;background:#e5566a;color:#fff;font-size:.6rem;font-weight:700;display:flex;align-items:center;justify-content:center;margin-left:auto}
.vwsoc-modal{display:flex;flex-direction:column;width:min(500px,95vw);height:min(720px,90vh);padding:0;overflow:hidden;background:var(--vw-panel,#15151d);border:1px solid var(--vw-border-strong,rgba(255,255,255,.13));border-radius:16px;box-shadow:0 24px 70px rgba(0,0,0,.55)}
.vwsoc-top{display:flex;align-items:center;gap:6px;padding:10px 12px;flex:0 0 auto;border-bottom:1px solid var(--vw-border,rgba(255,255,255,.08));background:linear-gradient(180deg,rgba(255,255,255,.045),rgba(255,255,255,0));min-height:46px}
.vwsoc-title{font-size:1rem;font-weight:600;letter-spacing:.01em;color:var(--vw-text-strong,#fff);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vwsoc-headbadge{min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--vw-danger,#e5566a);color:#fff;font-size:.65rem;font-weight:700;line-height:18px;text-align:center;box-sizing:border-box}
.vwsoc-ic{width:30px;height:30px;padding:0;border:1px solid transparent;border-radius:9px;background:none;color:var(--vw-muted,#a1a1b2);font:inherit;font-size:1rem;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:0 0 auto}
.vwsoc-ic:hover{background:var(--vw-hover,rgba(255,255,255,.07));border-color:var(--vw-border,rgba(255,255,255,.1));color:var(--vw-text-strong,#fff)}
.vwsoc-body{flex:1;min-height:0;display:flex;flex-direction:column}
.vwsoc-view{flex:1;min-height:0;display:flex;flex-direction:column;position:relative;animation:vwsocFade .16s ease}
@keyframes vwsocFade{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.vwsoc-view{animation:none}}
.vwsoc-scroll{flex:1;min-height:0;overflow-y:auto;padding:6px 8px}
.vwsoc-scroll::-webkit-scrollbar,.vwsoc-msgs::-webkit-scrollbar,.vwsoc-pick-pane::-webkit-scrollbar{width:4px}
.vwsoc-scroll::-webkit-scrollbar-thumb,.vwsoc-msgs::-webkit-scrollbar-thumb,.vwsoc-pick-pane::-webkit-scrollbar-thumb{background:var(--vw-border-strong,rgba(255,255,255,.15));border-radius:2px}
.vwsoc-searchbox{padding:8px 10px 4px;flex:0 0 auto}
.vwsoc-searchbox input{width:100%;box-sizing:border-box;padding:8px 11px;border-radius:10px;border:1px solid var(--vw-border,rgba(255,255,255,.1));background:var(--vw-input-bg,rgba(255,255,255,.05));color:var(--vw-text-strong,#fff);font:inherit;font-size:.82rem;outline:none;transition:border-color .15s ease,background .15s ease}
.vwsoc-searchbox input:focus{border-color:var(--vw-chip-border,rgba(255,255,255,.26));background:var(--vw-hover,rgba(255,255,255,.07))}
.vwsoc-searchbox input::placeholder{color:var(--vw-muted-2,#777789)}
.vwsoc-reqrow{margin:6px 2px;padding:10px 12px;border:1px solid var(--vw-border-strong,rgba(255,255,255,.13));border-radius:12px;background:var(--vw-chip-bg,rgba(255,255,255,.05));cursor:pointer;transition:background .15s ease,border-color .15s ease}
.vwsoc-reqrow:hover{background:var(--vw-hover-strong,rgba(255,255,255,.09));border-color:var(--vw-chip-border,rgba(255,255,255,.2))}
.vwsoc-reqrow b{display:block;font-size:.82rem;font-weight:600;color:var(--vw-text-strong,#fff)}
.vwsoc-reqrow span{display:block;margin-top:2px;font-size:.72rem;color:var(--vw-muted-2,#8f8fa2)}
.vwsoc-sec{padding:10px 8px 4px;font-size:.65rem;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--vw-faint,rgba(255,255,255,.32))}
.vwsoc-row{display:flex;gap:9px;align-items:center;padding:8px;border-radius:11px;cursor:pointer;transition:background .14s ease}
.vwsoc-row:hover{background:var(--vw-hover,rgba(255,255,255,.055))}
.vwsoc-row.on{background:var(--vw-hover-strong,rgba(255,255,255,.1))}
.vwsoc-avwrap{position:relative;width:34px;height:34px;flex:0 0 34px;display:inline-flex;align-items:center;justify-content:center}
.vwsoc-avfallback{width:34px;height:34px;border-radius:50%;background:linear-gradient(135deg,rgba(255,255,255,.16),rgba(255,255,255,.06));display:flex;align-items:center;justify-content:center;font-size:.74rem;font-weight:700;color:var(--vw-text-strong,#fff)}
.vwsoc-av{position:absolute;inset:0;width:34px;height:34px;border-radius:50%;object-fit:cover;background:rgba(255,255,255,.08)}
.vwsoc-statusdot{position:absolute;right:-1px;bottom:-1px;width:10px;height:10px;border-radius:50%;border:2px solid var(--vw-panel,#15151d);background:#80848e}
.vwsoc-statusdot.online{background:#23a55a}.vwsoc-statusdot.idle{background:#f0b232}.vwsoc-statusdot.dnd{background:#f23f43}.vwsoc-statusdot.invisible{background:#80848e}
.vwsoc-rmain{flex:1;min-width:0}
.vwsoc-rname{font-size:.84rem;font-weight:500;color:var(--vw-text-strong,#fff);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vwsoc-rsub{font-size:.72rem;color:var(--vw-muted-2,#8d8da0);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px}
.vwsoc-rright{display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex:0 0 auto}
.vwsoc-rtime{font-size:.64rem;color:var(--vw-faint,rgba(255,255,255,.32))}
.vwsoc-rbadge{min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--vw-strong,#fff);color:#111;font-size:.65rem;font-weight:700;line-height:18px;text-align:center;box-sizing:border-box}
.vwsoc-acts{display:flex;gap:4px;flex-wrap:wrap;align-items:center;justify-content:flex-end}
.vwsoc-mini{padding:5px 9px;border-radius:8px;border:1px solid var(--vw-chip-border,rgba(255,255,255,.16));background:var(--vw-chip-bg,rgba(255,255,255,.06));color:var(--vw-text,#eaeaea);font:inherit;font-size:.7rem;cursor:pointer;white-space:nowrap;transition:background .14s ease,color .14s ease}
.vwsoc-mini:hover{background:var(--vw-hover-strong,rgba(255,255,255,.13));color:#fff}
.vwsoc-mini.go{background:#fff;color:#111;border-color:#fff;font-weight:600}
.vwsoc-mini.go:hover{background:#f0f0f5;color:#111}
.vwsoc-mini.danger{color:#ff8b9b}
.vwsoc-empty{padding:26px 16px;text-align:center;font-size:.8rem;line-height:1.6;color:var(--vw-muted-2,#8f8fa2)}
.vwsoc-empty .vwsoc-mini{margin-top:10px}
.vwsoc-convhead{display:flex;align-items:center;gap:9px;padding:9px 12px;border-bottom:1px solid var(--vw-border,rgba(255,255,255,.08));min-height:50px;flex:0 0 auto;background:rgba(255,255,255,.015)}
.vwsoc-convname{flex:1;min-width:0}
.vwsoc-convname b{display:block;font-size:.86rem;font-weight:600;color:var(--vw-text-strong,#fff);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vwsoc-convname span{display:block;font-size:.68rem;color:var(--vw-muted-2,#8f8fa2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px}
.vwsoc-back{display:inline-flex}
.vwsoc-msgs{flex:1;min-height:0;overflow-y:auto;padding:10px 12px 12px;display:flex;flex-direction:column;gap:2px}
.vwsoc-day{text-align:center;margin:10px 0 8px}
.vwsoc-day span{display:inline-block;padding:2px 10px;border-radius:999px;border:1px solid var(--vw-chip-border,rgba(255,255,255,.1));background:var(--vw-chip-bg,rgba(255,255,255,.05));font-size:.64rem;color:var(--vw-muted-2,#8f8fa2)}
.vwsoc-msg{display:flex;gap:7px;margin:2px 0;position:relative;align-items:flex-end}
.vwsoc-msg.grp{margin-top:8px}
.vwsoc-msg.me{flex-direction:row-reverse}
.vwsoc-who{flex:0 0 28px;align-self:flex-end;margin-bottom:2px}
.vwsoc-who .vwsoc-avwrap{width:26px;height:26px;flex-basis:26px}
.vwsoc-who .vwsoc-av,.vwsoc-who .vwsoc-avfallback{width:26px;height:26px;font-size:.62rem}
.vwsoc-who .vwsoc-statusdot{width:8px;height:8px;border-width:1.5px}
.vwsoc-bub{max-width:78%;padding:7px 10px;border:1px solid var(--vw-border,rgba(255,255,255,.09));border-radius:14px 14px 14px 5px;background:var(--vw-panel-2,#1c1c26);color:var(--vw-text,#eaeaea);font-size:.84rem;line-height:1.4;word-wrap:break-word;white-space:pre-wrap;position:relative}
.vwsoc-msg.me .vwsoc-bub{background:var(--vw-chip-bg,rgba(255,255,255,.09));border-color:var(--vw-chip-border,rgba(255,255,255,.16));border-radius:14px 14px 5px 14px}
.vwsoc-bub.failed{opacity:.72;font-style:italic}
.vwsoc-bub.gift{padding:5px}
.vwsoc-bub img.chgif{display:block;max-width:220px;max-height:220px;border-radius:9px;background:rgba(255,255,255,.05)}
.vwsoc-bub .lock{color:var(--vw-muted-2,#8f8fa2);font-style:italic}
.vwsoc-replyref{margin-bottom:5px;padding:2px 7px;border-left:2px solid var(--vw-border-strong,rgba(255,255,255,.26));border-radius:2px;font-size:.7rem;color:var(--vw-muted-2,#9a9ab0);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:240px}
.vwsoc-replyref:hover{color:var(--vw-text-strong,#fff)}
.vwsoc-meta{font-size:.6rem;color:var(--vw-faint,rgba(255,255,255,.34));align-self:flex-end;padding:0 2px 2px;flex:0 0 auto;white-space:nowrap}
.vwsoc-reactions{display:flex;gap:4px;flex-wrap:wrap;margin-top:5px}
.vwsoc-react{display:inline-flex;align-items:center;gap:3px;padding:2px 6px;border-radius:999px;border:1px solid var(--vw-border,rgba(255,255,255,.12));background:var(--vw-chip-bg,rgba(255,255,255,.05));color:var(--vw-text,#eaeaea);font:inherit;font-size:.72rem;line-height:1.2;cursor:pointer}
.vwsoc-react:hover{background:var(--vw-hover-strong,rgba(255,255,255,.12))}
.vwsoc-react.me{border-color:rgba(255,255,255,.4);background:rgba(255,255,255,.14)}
.vwsoc-react span{font-size:.64rem;opacity:.75}
.vwsoc-msgmenu{position:absolute;top:2px;width:22px;height:22px;border:0;border-radius:7px;background:var(--vw-panel-2,#1c1c26);color:var(--vw-muted-2,#9a9ab0);font:inherit;font-size:.8rem;line-height:1;cursor:pointer;opacity:0;transition:opacity .12s ease,background .12s ease;display:inline-flex;align-items:center;justify-content:center}
.vwsoc-msg:not(.me) .vwsoc-msgmenu{right:6px}
.vwsoc-msg.me .vwsoc-msgmenu{left:6px}
.vwsoc-msg:hover .vwsoc-msgmenu,.vwsoc-msgmenu:focus{opacity:1}
.vwsoc-msgmenu:hover{background:var(--vw-hover-strong,rgba(255,255,255,.13));color:#fff}
.vwsoc-reply{display:flex;align-items:center;gap:8px;padding:6px 12px;border-top:1px solid var(--vw-border,rgba(255,255,255,.08));font-size:.72rem;color:var(--vw-muted,#a1a1b2);background:rgba(255,255,255,.02)}
.vwsoc-reply .vwsoc-ic{width:24px;height:24px;font-size:.78rem}
.vwsoc-compose{display:flex;gap:6px;align-items:flex-end;padding:8px 10px;border-top:1px solid var(--vw-border,rgba(255,255,255,.08));flex:0 0 auto;background:rgba(0,0,0,.08)}
.vwsoc-compose textarea{flex:1;min-width:0;min-height:34px;max-height:96px;resize:none;padding:8px 10px;border-radius:11px;border:1px solid var(--vw-border,rgba(255,255,255,.1));background:var(--vw-input-bg,rgba(255,255,255,.05));color:var(--vw-text-strong,#fff);font:inherit;font-size:.84rem;line-height:1.35;outline:none}
.vwsoc-compose textarea:focus{border-color:var(--vw-chip-border,rgba(255,255,255,.26))}
.vwsoc-compose textarea::placeholder{color:var(--vw-muted-2,#777789)}
.vwsoc-send{width:34px;height:34px;padding:0;border:1px solid #fff;border-radius:10px;background:#fff;color:#111;font:inherit;font-size:1.05rem;font-weight:700;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto}
.vwsoc-send:hover{background:#f0f0f5}
.vwsoc-send:disabled{opacity:.45;cursor:default}
.vwsoc-pick{position:absolute;left:8px;right:8px;bottom:54px;height:270px;z-index:5;display:flex;flex-direction:column;overflow:hidden;background:var(--vw-panel,#181822);border:1px solid var(--vw-border-strong,rgba(255,255,255,.14));border-radius:13px;box-shadow:0 -10px 32px rgba(0,0,0,.5)}
.vwsoc-pick-tabs{display:flex;gap:4px;padding:6px 8px;border-bottom:1px solid var(--vw-border,rgba(255,255,255,.08))}
.vwsoc-pick-tabs button{padding:4px 10px;border:0;border-radius:8px;background:none;color:var(--vw-muted,#a1a1b2);font:inherit;font-size:.76rem;cursor:pointer}
.vwsoc-pick-tabs button:hover{color:#fff}
.vwsoc-pick-tabs button.on{background:var(--vw-chip-bg,rgba(255,255,255,.09));color:var(--vw-text-strong,#fff);font-weight:600}
.vwsoc-pick-pane{flex:1;min-height:0;display:flex;flex-direction:column}
.vwsoc-pick-pane input{margin:7px 8px 4px;padding:6px 9px;border-radius:8px;border:1px solid var(--vw-border,rgba(255,255,255,.1));background:var(--vw-input-bg,rgba(255,255,255,.05));color:#fff;font:inherit;font-size:.76rem;outline:none}
.vwsoc-emoji-grid{flex:1;overflow-y:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(32px,1fr));gap:2px;padding:2px 8px 8px}
.vwsoc-emoji-grid button{padding:4px;border:0;border-radius:7px;background:none;font-size:1.18rem;line-height:1;cursor:pointer}
.vwsoc-emoji-grid button:hover{background:var(--vw-hover,rgba(255,255,255,.08))}
.vwsoc-gif-grid{flex:1;overflow-y:auto;display:grid;grid-template-columns:1fr 1fr;gap:5px;padding:4px 8px 8px}
.vwsoc-gif-grid img{display:block;width:100%;border-radius:8px;cursor:pointer;background:rgba(255,255,255,.05)}
.vwsoc-gif-grid img:hover{outline:2px solid rgba(255,255,255,.4);outline-offset:-2px}
.vwsoc-pick-note{grid-column:1/-1;padding:8px 4px;font-size:.72rem;color:var(--vw-muted-2,#8f8fa2);text-align:center}
.vwsoc-menu{position:fixed;z-index:100002;min-width:170px;padding:5px;border:1px solid var(--vw-border-strong,rgba(255,255,255,.16));border-radius:11px;background:var(--vw-panel,#181822);box-shadow:0 14px 40px rgba(0,0,0,.55);color:var(--vw-text,#eaeaea);font-size:.78rem}
.vwsoc-menu button{display:flex;width:100%;align-items:center;gap:8px;padding:7px 9px;border:0;border-radius:7px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.vwsoc-menu button:hover{background:var(--vw-hover-strong,rgba(255,255,255,.1));color:#fff}
.vwsoc-menu button.danger{color:#ff8b9b}
.vwsoc-menu-sep{height:1px;margin:4px 3px;background:var(--vw-border,rgba(255,255,255,.08))}
.vwsoc-menu-react{display:flex;gap:2px;padding:3px 4px 5px}
.vwsoc-menu-react button{width:30px;height:30px;padding:0;justify-content:center;font-size:1.05rem}
.vwsoc-lockbox{margin:16px auto;max-width:340px;padding:16px;border:1px solid var(--vw-border-strong,rgba(255,255,255,.13));border-radius:13px;background:var(--vw-panel-2,#1c1c26);text-align:left}
.vwsoc-lockbox h3{margin:0 0 6px;font-size:.9rem;font-weight:600;color:var(--vw-text-strong,#fff)}
.vwsoc-lockbox p{margin:0 0 10px;font-size:.76rem;line-height:1.5;color:var(--vw-muted-2,#8f8fa2)}
.vwsoc-lockbox input{width:100%;box-sizing:border-box;margin-bottom:8px;padding:8px 10px;border-radius:9px;border:1px solid var(--vw-border,rgba(255,255,255,.12));background:var(--vw-input-bg,rgba(255,255,255,.05));color:#fff;font:inherit;font-size:.8rem;outline:none}
.vwsoc-signin{flex:1;display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;padding:28px 20px;text-align:center}
.vwsoc-signin p{margin:0;max-width:300px;font-size:.82rem;line-height:1.55;color:var(--vw-muted-2,#8f8fa2)}
.vwsoc-profov{display:flex;align-items:center;justify-content:center;z-index:100001}
.vwsoc-profcard{position:relative;width:min(390px,92vw);background:var(--vw-panel,#1a1a24);border:1px solid var(--vw-border,rgba(255,255,255,.14));border-radius:16px;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.55)}
.vwsoc-banner{height:115px;background-size:cover;background-position:center;background-color:var(--vw-hover,rgba(255,255,255,.07))}
.vwsoc-profbody{padding:0 20px 20px;text-align:center}
.vwsoc-profbody .vwsoc-avwrap{width:82px;height:82px;margin-top:-42px;border-radius:50%;border:3px solid var(--vw-panel,#1a1a24);background:var(--vw-panel,#1a1a24)}
.vwsoc-profbody .vwsoc-avwrap .vwsoc-av,.vwsoc-profbody .vwsoc-avwrap .vwsoc-avfallback{width:76px;height:76px;font-size:1.4rem}
.vwsoc-profname{font-size:1.15rem;font-weight:700;color:var(--vw-text-strong,#fff);margin-top:8px}
.vwsoc-profuser{font-size:.76rem;color:var(--vw-muted-2,#9a9ab0);margin-top:2px}
.vwsoc-profmeta{font-size:.78rem;color:var(--vw-text,#eaeaea);margin-top:10px;line-height:1.45;white-space:pre-wrap}
.vwsoc-profclose{position:absolute;top:10px;right:10px;z-index:2;background:rgba(0,0,0,.45);color:#fff;border:none;border-radius:50%;width:28px;height:28px;cursor:pointer;font-size:.85rem}
.vwsoc-profclose:hover{background:rgba(0,0,0,.75)}
@media(max-width:700px){.vwsoc-modal{width:100vw;height:100vh;max-height:none;border-radius:0;border:0}.vwsoc-msgmenu{opacity:.7}}
`;
    document.head.appendChild(s);
  }

  /* ── modal shell / navigation ───────────────────────────────────── */

  var modal = null;
  var gifTimer = null;
  var menuNode = null;

  function ensureModal() {
    if (modal) return modal;
    css();
    modal = h("div", "vws-overlay vws-open");
    modal.id = "vwSocialModal";
    modal.innerHTML =
      '<div class="vws-modal vwsoc-modal" role="dialog" aria-modal="true" aria-label="Chat">' +
        '<div class="vwsoc-top">' +
          '<span class="vwsoc-title" id="vwsocTitle">Chat</span>' +
          '<span class="vwsoc-headbadge" id="vwsocHeadBadge" style="display:none"></span>' +
          '<span style="flex:1"></span>' +
          '<button type="button" class="vwsoc-ic" id="vwsocNewBtn" title="New chat / find people" aria-label="New chat">＋</button>' +
          '<button type="button" class="vwsoc-ic" id="vwsocClose" title="Close" aria-label="Close">✕</button>' +
        '</div>' +
        '<div class="vwsoc-body">' +
          '<div class="vwsoc-view" id="vwsocViewList">' +
            '<div class="vwsoc-searchbox"><input type="text" id="vwsocSearch" placeholder="Search chats &amp; people" autocomplete="off"></div>' +
            '<div class="vwsoc-scroll" id="vwsocList"></div>' +
          '</div>' +
          '<div class="vwsoc-view" id="vwsocViewConv" style="display:none">' +
            '<div class="vwsoc-convhead">' +
              '<button type="button" class="vwsoc-ic vwsoc-back" id="vwsocConvBack" title="Back" aria-label="Back">←</button>' +
              '<span id="vwsocConvAvatar"></span>' +
              '<div class="vwsoc-convname"><b id="vwsocConvName"></b><span id="vwsocConvStatus"></span></div>' +
              '<button type="button" class="vwsoc-mini" id="vwsocProfileBtn">Profile</button>' +
            '</div>' +
            '<div class="vwsoc-msgs" id="vwsocMsgs"></div>' +
            '<div class="vwsoc-reply" id="vwsocReply" style="display:none"><span id="vwsocReplyTxt"></span><span style="flex:1"></span><button type="button" class="vwsoc-ic" id="vwsocReplyCancel" title="Cancel" aria-label="Cancel">✕</button></div>' +
            '<div class="vwsoc-compose" id="vwsocCompose">' +
              '<button type="button" class="vwsoc-ic" id="vwsocEmojiBtn" title="Emoji &amp; GIF" aria-label="Emoji and GIF picker">☺</button>' +
              '<textarea id="vwsocInput" rows="1" placeholder="Message..." maxlength="4000" autocomplete="off"></textarea>' +
              '<button type="button" class="vwsoc-send" id="vwsocSend" title="Send" aria-label="Send">↑</button>' +
            '</div>' +
            '<div class="vwsoc-pick" id="vwsocPick" style="display:none">' +
              '<div class="vwsoc-pick-tabs"><button type="button" class="on" id="vwsocPickEmoji">Emoji</button><button type="button" id="vwsocPickGif">GIF</button></div>' +
              '<div class="vwsoc-pick-pane" id="vwsocPickEmojiPane">' +
                '<input type="text" id="vwsocEmojiQ" placeholder="Search emoji" autocomplete="off">' +
                '<div class="vwsoc-emoji-grid" id="vwsocEmojiGrid"></div>' +
              '</div>' +
              '<div class="vwsoc-pick-pane" id="vwsocPickGifPane" style="display:none">' +
                '<input type="text" id="vwsocGifQ" placeholder="Search GIFs" autocomplete="off">' +
                '<div class="vwsoc-gif-grid" id="vwsocGifGrid"></div>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="vwsoc-view" id="vwsocViewNew" style="display:none">' +
            '<div class="vwsoc-convhead">' +
              '<button type="button" class="vwsoc-ic" id="vwsocNewBack" title="Back" aria-label="Back">←</button>' +
              '<div class="vwsoc-convname"><b>Find people</b><span>Search Viro users to add or message</span></div>' +
            '</div>' +
            '<div class="vwsoc-searchbox"><input type="text" id="vwsocNewQ" placeholder="Search Viro username..." autocomplete="off"></div>' +
            '<div class="vwsoc-scroll" id="vwsocNewList"></div>' +
          '</div>' +
          '<div class="vwsoc-view" id="vwsocViewReq" style="display:none">' +
            '<div class="vwsoc-convhead">' +
              '<button type="button" class="vwsoc-ic" id="vwsocReqBack" title="Back" aria-label="Back">←</button>' +
              '<div class="vwsoc-convname"><b>Friend requests</b><span>Incoming and sent</span></div>' +
            '</div>' +
            '<div class="vwsoc-scroll" id="vwsocReqList"></div>' +
          '</div>' +
          '<div class="vwsoc-view" id="vwsocViewLogin" style="display:none">' +
            '<div class="vwsoc-signin"><p>Sign in to your Viro account to find friends and send encrypted messages.</p><button type="button" class="vwsoc-mini go" id="vwsocSignInBtn">Sign in</button></div>' +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);
    modal.addEventListener("mousedown", function (e) { if (e.target === modal) closeModal(); });
    $("vwsocClose").addEventListener("click", closeModal);
    $("vwsocNewBtn").addEventListener("click", function () {
      state.view = "new";
      showView("new");
      $("vwsocNewQ").value = "";
      $("vwsocNewList").innerHTML = '<div class="vwsoc-empty">Type at least 2 letters to search Viro users.</div>';
      setTimeout(function () { $("vwsocNewQ").focus(); }, 0);
    });
    $("vwsocSignInBtn").addEventListener("click", function () {
      closeModal();
      if (window.vwAccount && window.vwAccount.open) window.vwAccount.open();
    });
    $("vwsocConvBack").addEventListener("click", goList);
    $("vwsocNewBack").addEventListener("click", goList);
    $("vwsocReqBack").addEventListener("click", goList);
    $("vwsocProfileBtn").addEventListener("click", function () { if (state.active) openProfile(state.active); });
    $("vwsocSearch").addEventListener("input", function (e) {
      state.filter = String(e.target.value || "").trim().toLowerCase();
      renderList();
    });
    $("vwsocNewQ").addEventListener("input", function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(searchUsers, 280);
    });
    $("vwsocInput").addEventListener("input", growInput);
    $("vwsocInput").addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(); }
    });
    $("vwsocSend").addEventListener("click", sendMessage);
    $("vwsocReplyCancel").addEventListener("click", cancelReply);
    $("vwsocEmojiBtn").addEventListener("click", function (e) { e.stopPropagation(); togglePicker(); });
    $("vwsocPickEmoji").addEventListener("click", function () { pickerTab("emoji"); });
    $("vwsocPickGif").addEventListener("click", function () { pickerTab("gif"); });
    $("vwsocEmojiQ").addEventListener("input", renderEmojiGrid);
    $("vwsocGifQ").addEventListener("input", function () {
      clearTimeout(gifTimer);
      gifTimer = setTimeout(searchGifs, 350);
    });
    document.addEventListener("mousedown", function (e) {
      if (!modalOpen()) return;
      var pick = $("vwsocPick");
      if (pick && pick.style.display !== "none" && !pick.contains(e.target) && !$("vwsocEmojiBtn").contains(e.target)) {
        pick.style.display = "none";
        state.picker = false;
      }
      if (menuNode && !menuNode.contains(e.target)) closeMenu();
    });
    document.addEventListener("keydown", function (e) {
      if (!modalOpen()) return;
      if (e.key === "Escape") {
        if (menuNode) { closeMenu(); return; }
        if (state.picker) { $("vwsocPick").style.display = "none"; state.picker = false; return; }
        if (state.view === "conv") { goList(); return; }
        closeModal();
      }
    });
    window.addEventListener("resize", closeMenu);
    return modal;
  }

  function openModal() {
    if (FRIENDS_DISABLED) return;
    ensureModal();
    if (window.vwSettingsClose) window.vwSettingsClose();
    modal.classList.add("vws-open");
    if (!loggedIn()) {
      showView("login");
      return;
    }
    if (!state.active) state.view = "list";
    showView(state.view || "list");
    renderAll();
    refreshAll();
    startIdlePoll();
  }

  function closeModal() {
    if (!modal) return;
    modal.classList.remove("vws-open");
    clearInterval(convTimer); convTimer = null;
    closePick(); closeMenu(); closeProfile();
  }

  function modalOpen() { return !!(modal && modal.classList.contains("vws-open")); }

  function showView(view) {
    if (!modal) return;
    state.view = view;
    var map = { login: "vwsocViewLogin", list: "vwsocViewList", conv: "vwsocViewConv", new: "vwsocViewNew", req: "vwsocViewReq" };
    Object.keys(map).forEach(function (k) {
      var n = $(map[k]);
      if (n) n.style.display = k === view ? "" : "none";
    });
    var title = $("vwsocTitle");
    if (title) {
      title.textContent = view === "conv" && state.active ? displayName(state.active)
        : view === "new" ? "Find people"
        : view === "req" ? "Requests"
        : "Chat";
    }
    var nb = $("vwsocNewBtn");
    if (nb) nb.style.display = view === "list" ? "" : "none";
    if (view === "conv") startConvPoll();
    else { clearInterval(convTimer); convTimer = null; }
  }

  function goList() {
    closePick(); closeMenu();
    state.view = "list";
    state.replyId = null;
    state.editingId = null;
    state.active = null;
    state.messages = [];
    state.lastMsgSig = "";
    showView("list");
    renderList();
  }

  async function renderAll() {
    if (!modal || !modalOpen()) return;
    if (!loggedIn()) { showView("login"); return; }
    if (state.view === "login") { state.view = state.active ? "conv" : "list"; }
    if (state.view === "conv" && state.active) {
      showView("conv");
      await renderConv();
    } else if (state.view === "new") {
      showView("new");
      renderNewRows();
    } else if (state.view === "req") {
      showView("req");
      renderReq();
    } else {
      showView("list");
      await renderList();
    }
    updateHeadBadge();
  }

  function updateHeadBadge() {
    var b = $("vwsocHeadBadge");
    if (!b) return;
    var n = state.friends.incoming.length;
    if (n > 0) { b.textContent = n > 99 ? "99+" : String(n); b.style.display = ""; }
    else { b.textContent = ""; b.style.display = "none"; }
  }

  /* ── list / threads / friends ───────────────────────────────────── */

  function formatHms(ts) {
    if (!ts) return "";
    try {
      var d = new Date(Number(ts)), now = new Date();
      if (d.toDateString() === now.toDateString()) {
        return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
      }
      return (d.getMonth() + 1) + "/" + d.getDate();
    } catch (_) { return ""; }
  }

  function dayLabel(ts) {
    try {
      var d = new Date(Number(ts)), now = new Date();
      if (d.toDateString() === now.toDateString()) return "Today";
      var y = new Date(now.getTime() - 86400000);
      if (d.toDateString() === y.toDateString()) return "Yesterday";
      return d.toLocaleDateString();
    } catch (_) { return ""; }
  }

  function statusText(u) {
    if (!u) return "Offline";
    var st = String(u.status || "offline").toLowerCase();
    var lbl = st === "online" ? "Online" : st === "idle" ? "Idle" : st === "dnd" ? "Do not disturb" : st === "invisible" ? "Invisible" : "Offline";
    if (st === "offline" && u.lastSeen) lbl = "Last seen " + formatHms(u.lastSeen);
    return (u.customStatus ? u.customStatus + " · " : "") + lbl;
  }

  function decryptPreview(userId, envText, mine) {
    var key = "preview:" + userId + ":" + String(envText).slice(-32);
    if (MSG_CACHE[key]) return Promise.resolve((mine ? "You: " : "") + MSG_CACHE[key]);
    return openFrom(userId, envText).then(function (p) {
      var txt = (!p || p.failed) ? "🔒 Encrypted message" : (p.kind === "gif" ? "GIF" : String(p.text || ""));
      MSG_CACHE[key] = txt;
      return (mine ? "You: " : "") + txt;
    }).catch(function () { return (mine ? "You: " : "") + "🔒 Encrypted message"; });
  }

  async function renderList() {
    var list = $("vwsocList");
    if (!list || !loggedIn()) return;
    clear(list);
    var filter = state.filter || "";
    var match = function (u) {
      if (!filter) return true;
      var hay = (displayName(u) + " " + String(u.username || "")).toLowerCase();
      return hay.indexOf(filter) !== -1;
    };
    if (state.friends.incoming.length) {
      var reqRow = h("div", "vwsoc-reqrow");
      reqRow.appendChild(h("b", null, state.friends.incoming.length + " friend request" + (state.friends.incoming.length > 1 ? "s" : "")));
      reqRow.appendChild(h("span", null, "Open to accept or decline"));
      reqRow.addEventListener("click", function () { state.view = "req"; showView("req"); renderReq(); });
      list.appendChild(reqRow);
    }
    var threadIds = {};
    state.threads.forEach(function (t) { if (t.user) threadIds[String(t.user.id)] = 1; });
    var friendRows = state.friends.friends.filter(function (u) { return !threadIds[String(u.id)] && match(u); });
    if (friendRows.length) {
      list.appendChild(h("div", "vwsoc-sec", "Friends"));
      friendRows.forEach(function (u) {
        var row = makeListRow(u, statusText(u), null, 0);
        row.addEventListener("click", function () { openDm(u); });
        row.addEventListener("contextmenu", function (e) { e.preventDefault(); threadMenu(e, u); });
        list.appendChild(row);
      });
    }
    var threads = state.threads.slice().sort(function (a, b) { return (Number(b.lastTs) || 0) - (Number(a.lastTs) || 0); });
    var shown = 0;
    if (threads.length) list.appendChild(h("div", "vwsoc-sec", "Messages"));
    threads.forEach(function (th) {
      var u = th.user || {};
      if (!u.id || !match(u)) return;
      shown++;
      var row = makeListRow(u, th.last && th.last.env ? "Encrypted message" : "No messages yet", formatHms(th.lastTs), Number(th.unread) || 0);
      row.classList.toggle("on", !!(state.active && String(state.active.id) === String(u.id)) && state.view === "conv");
      var sub = row.querySelector(".vwsoc-rsub");
      if (th.last && th.last.env) {
        decryptPreview(u.id, th.last.env, th.last.mine).then(function (txt) {
          if (sub && sub.isConnected) sub.textContent = txt;
        });
      }
      row.addEventListener("click", function () { openDm(u); });
      row.addEventListener("contextmenu", function (e) { e.preventDefault(); threadMenu(e, u); });
      list.appendChild(row);
    });
    if (!shown && !friendRows.length && !state.friends.incoming.length) {
      var empty = h("div", "vwsoc-empty", filter ? "No chats or people match that search." : "No conversations yet.");
      if (!filter) {
        var btn = h("button", "vwsoc-mini go", "Find people");
        btn.type = "button";
        btn.addEventListener("click", function () { state.view = "new"; showView("new"); $("vwsocNewQ").focus(); });
        empty.appendChild(document.createElement("br"));
        empty.appendChild(btn);
      }
      list.appendChild(empty);
    }
    updateHeadBadge();
  }

  function makeListRow(u, subtext, time, unread) {
    var row = h("div", "vwsoc-row");
    row.appendChild(makeAvatar(u));
    var main = h("div", "vwsoc-rmain");
    main.appendChild(h("div", "vwsoc-rname", displayName(u)));
    main.appendChild(h("div", "vwsoc-rsub", subtext || ("@" + (u.username || ""))));
    row.appendChild(main);
    if (time || unread) {
      var right = h("div", "vwsoc-rright");
      if (time) right.appendChild(h("span", "vwsoc-rtime", time));
      if (unread > 0) right.appendChild(h("span", "vwsoc-rbadge", unread > 99 ? "99+" : String(unread)));
      row.appendChild(right);
    }
    return row;
  }

  /* ── message requests / people search ───────────────────────────── */

  function renderReq() {
    var box = $("vwsocReqList");
    if (!box) return;
    clear(box);
    var total = 0;
    if (state.friends.incoming.length) {
      box.appendChild(h("div", "vwsoc-sec", "Incoming"));
      state.friends.incoming.forEach(function (u) {
        total++;
        var row = makeListRow(u, "Wants to be friends");
        var acts = h("div", "vwsoc-acts");
        var acc = h("button", "vwsoc-mini go", "Accept"); acc.type = "button";
        acc.addEventListener("click", function () { friendAction("friend/respond", { fromId: u.id, accept: true }, "You're now friends with " + displayName(u) + "."); });
        var dec = h("button", "vwsoc-mini danger", "Decline"); dec.type = "button";
        dec.addEventListener("click", function () { friendAction("friend/respond", { fromId: u.id, accept: false }, "Request declined."); });
        acts.appendChild(acc); acts.appendChild(dec);
        row.appendChild(acts);
        box.appendChild(row);
      });
    }
    if (state.friends.outgoing.length) {
      box.appendChild(h("div", "vwsoc-sec", "Sent"));
      state.friends.outgoing.forEach(function (u) {
        total++;
        var row = makeListRow(u, "Request pending");
        var can = h("button", "vwsoc-mini danger", "Cancel"); can.type = "button";
        can.addEventListener("click", function () { friendAction("friend/remove", { otherId: u.id }, "Request cancelled."); });
        var acts = h("div", "vwsoc-acts"); acts.appendChild(can);
        row.appendChild(acts);
        box.appendChild(row);
      });
    }
    if (!total) box.appendChild(h("div", "vwsoc-empty", "No pending friend requests."));
  }

  function renderNewRows() {
    var box = $("vwsocNewList");
    if (!box) return;
    clear(box);
    var q = (state.newQ || "").trim();
    if (q.length < 2) {
      box.appendChild(h("div", "vwsoc-empty", "Type at least 2 letters to search Viro users."));
      return;
    }
    if (!state.newRows.length) { box.appendChild(h("div", "vwsoc-empty", "No Viro users found.")); return; }
    state.newRows.forEach(function (u) {
      if (String(u.id) === myId()) return;
      var rel = relationOf(u.id);
      var row = makeListRow(u, "@" + (u.username || "") + " · " + statusText(u));
      row.addEventListener("click", function (e) { if (e.target.closest && e.target.closest("button")) return; openProfile(u); });
      var acts = h("div", "vwsoc-acts");
      if (rel === "friend") {
        var m = h("button", "vwsoc-mini go", "Message"); m.type = "button";
        m.addEventListener("click", function (e) { e.stopPropagation(); openDm(u); });
        acts.appendChild(m);
      } else if (rel === "incoming") {
        var acc = h("button", "vwsoc-mini go", "Accept"); acc.type = "button";
        acc.addEventListener("click", function (e) { e.stopPropagation(); friendAction("friend/respond", { fromId: u.id, accept: true }, "You're now friends with " + displayName(u) + "."); });
        acts.appendChild(acc);
      } else if (rel === "outgoing") {
        var can = h("button", "vwsoc-mini danger", "Cancel"); can.type = "button";
        can.addEventListener("click", function (e) { e.stopPropagation(); friendAction("friend/remove", { otherId: u.id }, "Request cancelled."); });
        acts.appendChild(can);
      } else if (rel === "blocked") {
        var ub = h("button", "vwsoc-mini", "Unblock"); ub.type = "button";
        ub.addEventListener("click", function (e) { e.stopPropagation(); friendAction("friend/unblock", { otherId: u.id }, "Unblocked."); });
        acts.appendChild(ub);
      } else {
        var add = h("button", "vwsoc-mini go", "Add friend"); add.type = "button";
        add.addEventListener("click", function (e) { e.stopPropagation(); friendAction("friend/request", { toId: u.id }, "Request sent to " + displayName(u) + "."); });
        var msg = h("button", "vwsoc-mini", "Message"); msg.type = "button";
        msg.addEventListener("click", function (e) { e.stopPropagation(); openDm(u); });
        acts.appendChild(add); acts.appendChild(msg);
      }
      row.appendChild(acts);
      box.appendChild(row);
    });
  }

  async function searchUsers() {
    var input = $("vwsocNewQ");
    if (!input) return;
    var q = String(input.value || "").trim();
    state.newQ = q;
    if (q.length < 2) { state.newRows = []; renderNewRows(); return; }
    try {
      var d = await api("users?q=" + encodeURIComponent(q));
      state.newRows = Array.isArray(d.users) ? d.users : [];
    } catch (e) {
      state.newRows = [];
      toast((e && e.message) || "Search failed.", true);
    }
    if (state.view === "new") renderNewRows();
  }

  function relationOf(id) {
    id = String(id);
    if (state.friends.friends.some(function (u) { return String(u.id) === id; })) return "friend";
    if (state.friends.incoming.some(function (u) { return String(u.id) === id; })) return "incoming";
    if (state.friends.outgoing.some(function (u) { return String(u.id) === id; })) return "outgoing";
    if (state.friends.blocked.some(function (u) { return String(u.id) === id; })) return "blocked";
    return "none";
  }

  async function friendAction(path, body, okMsg) {
    try {
      var d = await api(path, body);
      if (d && d.accepted) okMsg = "You're now friends.";
      toast(okMsg || "Done.");
      await loadFriends();
      await loadThreads();
      if (modalOpen()) {
        if (state.view === "new") await searchUsers();
        else if (state.view === "req") renderReq();
        else if (state.view === "conv" && state.active) {
          var fresh = state.friends.friends.find(function (u) { return String(u.id) === String(state.active.id); });
          if (fresh) state.active = fresh;
          await renderConv();
        } else await renderList();
        updateHeadBadge();
      }
    } catch (e) {
      toast((e && e.message) || "Something went wrong.", true);
    }
  }

  /* ── conversation ───────────────────────────────────────────────── */

  function growInput() {
    var ta = $("vwsocInput");
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(96, ta.scrollHeight) + "px";
  }

  async function openDm(u) {
    if (!u || !u.id) return;
    state.active = u;
    state.messages = [];
    state.lastMsgSig = "";
    state.replyId = null;
    state.editingId = null;
    state.blocked = false;
    state.view = "conv";
    closePick(); closeMenu();
    var inp = $("vwsocInput");
    if (inp) { inp.value = ""; growInput(); }
    showView("conv");
    await renderConv();
    if (state.vcc.ready) await loadMessages(true);
    else ensureKeys().then(function (ok) { if (ok) { renderConv(); loadMessages(true); } });
  }

  async function renderConv() {
    var u = state.active;
    if (!u) return;
    var nameEl = $("vwsocConvName"), statEl = $("vwsocConvStatus"), avBox = $("vwsocConvAvatar");
    if (nameEl) nameEl.textContent = displayName(u);
    if (statEl) statEl.textContent = statusText(u);
    if (avBox) { clear(avBox); avBox.appendChild(makeAvatar(u)); }
    var inp = $("vwsocInput");
    if (inp) inp.placeholder = "Message " + displayName(u) + "…";
    var compose = $("vwsocCompose");
    var reply = $("vwsocReply");
    var msgs = $("vwsocMsgs");
    if (!msgs) return;
    if (!state.vcc.ready) {
      if (compose) compose.style.display = "none";
      if (reply) reply.style.display = "none";
      closePick();
      clear(msgs);
      if (keyBusy || ensureBusy) {
        msgs.appendChild(h("div", "vwsoc-empty", "Unlocking encrypted chats…"));
        Promise.resolve(ensureBusy || keyBusy).then(function () {
          if (modalOpen() && state.view === "conv") { renderAll(); if (state.active && state.vcc.ready) loadMessages(true); }
        });
      } else {
        var box = h("div", "vwsoc-lockbox");
        box.appendChild(h("h3", null, "One-time unlock on this device"));
        box.appendChild(h("p", null, state.vcc.error || "Enter your account password to unlock encrypted chats on this device."));
        var pwd = h("input");
        pwd.type = "password";
        pwd.placeholder = "Account password";
        pwd.autocomplete = "current-password";
        var unlock = h("button", "vwsoc-mini go", "Unlock chat");
        unlock.type = "button";
        unlock.addEventListener("click", async function () {
          unlock.disabled = true;
          var ok = await setupKeys(pwd.value);
          unlock.disabled = false;
          pwd.value = "";
          if (ok) { await renderConv(); await loadMessages(true); }
          else renderConv();
        });
        pwd.addEventListener("keydown", function (e) { if (e.key === "Enter") unlock.click(); });
        box.appendChild(pwd); box.appendChild(unlock);
        var note = h("p", null, "Your password only unwraps your Viro chat key locally. Same key as ViroBox.");
        note.style.marginTop = "8px"; note.style.marginBottom = "0";
        box.appendChild(note);
        msgs.appendChild(box);
      }
      return;
    }
    if (compose) compose.style.display = "";
    renderReplyBar();
    await renderMessages();
  }

  function renderReplyBar() {
    var bar = $("vwsocReply");
    if (!bar) return;
    if (state.editingId) {
      $("vwsocReplyTxt").textContent = "Editing message — Enter saves, ✕ cancels";
      bar.style.display = "flex";
    } else if (state.replyId) {
      $("vwsocReplyTxt").textContent = "Replying to a message";
      bar.style.display = "flex";
    } else {
      bar.style.display = "none";
    }
  }

  function cancelReply() {
    state.replyId = null;
    state.editingId = null;
    var inp = $("vwsocInput");
    if (inp) { inp.value = ""; growInput(); inp.focus(); }
    renderReplyBar();
  }

  function safeGifUrl(u) {
    try {
      var x = new URL(String(u || ""));
      if (x.protocol !== "https:") return "";
      if (/(^|\.)(giphy\.com|giphy\.media|tenor\.com|tenor\.co)$/.test(x.hostname.toLowerCase())) return x.href;
    } catch (_) {}
    return "";
  }

  async function decryptMessageCached(peerId, m) {
    if (!m) return null;
    if (m.sys) return { kind: "text", text: m.sys };
    var key = "msg:" + m.id + ":" + String(m.env || "").slice(-40);
    if (MSG_CACHE[key]) return MSG_CACHE[key];
    var p = await openFrom(peerId, m.env);
    if (p && !p.failed) MSG_CACHE[key] = p;
    else MSG_CACHE[key] = { kind: "text", text: "🔒 Can't decrypt this message", failed: true };
    return MSG_CACHE[key];
  }

  async function renderMessages() {
    var box = $("vwsocMsgs");
    if (!box || !state.active) return;
    var msgs = state.messages;
    clear(box);
    if (!msgs.length) {
      box.appendChild(h("div", "vwsoc-empty", "Say hi 👋"));
      return;
    }
    var me = myId();
    var peerId = state.active.id;
    // Decrypt in parallel; awaiting one message at a time serialized 100 ECDH
    // opens and made long conversations feel slow to open.
    var plainByIndex = await Promise.all(msgs.map(function (m) {
      return decryptMessageCached(m.mine ? peerId : String(m.from || peerId), m);
    }));
    var plainById = {};
    msgs.forEach(function (m, idx) { plainById[String(m.id)] = plainByIndex[idx]; });
    var lastDay = "", lastFrom = "", lastTs = 0;
    var rendered = [];
    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];
      var day = new Date(Number(m.ts)).toDateString();
      if (day !== lastDay) {
        var dEl = h("div", "vwsoc-day");
        dEl.appendChild(h("span", null, dayLabel(m.ts)));
        box.appendChild(dEl);
        lastDay = day; lastFrom = ""; lastTs = 0;
      }
      var mine = !!m.mine || String(m.from) === me;
      var grp = (m.from === lastFrom && (Number(m.ts) - lastTs) < 7 * 60000);
      var senderId = mine ? peerId : String(m.from || peerId);
      var sender = mine ? (myUser() || { id: me }) : state.active;
      var row = h("div", "vwsoc-msg" + (mine ? " me" : "") + (grp ? "" : " grp"));
      row.dataset.mid = String(m.id);
      if (!mine) {
        var who = h("div", "vwsoc-who");
        if (!grp) who.appendChild(makeAvatar(sender)); else who.style.visibility = "hidden";
        row.appendChild(who);
      }
      var bub = h("div", "vwsoc-bub");
      var plain = plainByIndex[i];
      if (m.replyTo) {
        var ref = h("div", "vwsoc-replyref");
        var parent = msgs.find(function (x) { return String(x.id) === String(m.replyTo); });
        var refText = "Message";
        if (parent) {
          var pp = plainById[String(parent.id)];
          refText = (pp && !pp.failed) ? (pp.kind === "gif" ? "GIF" : String(pp.text || "")) : "Message";
        }
        ref.textContent = "↩ " + String(refText).slice(0, 90);
        ref.addEventListener("click", function (e) { e.stopPropagation(); jumpMessage(m.replyTo); });
        bub.appendChild(ref);
      }
      if (plain && plain.kind === "gif") {
        var gu = safeGifUrl(plain.gif);
        if (gu) {
          bub.classList.add("gift");
          var img = document.createElement("img");
          img.className = "chgif"; img.src = gu; img.alt = "GIF"; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
          bub.appendChild(img);
        } else {
          bub.appendChild(h("span", "lock", "[GIF from an unsupported host]"));
        }
      } else if (plain && plain.failed) {
        bub.classList.add("failed");
        bub.appendChild(document.createTextNode(String(plain.text || "🔒 Can't decrypt this message")));
      } else {
        bub.appendChild(document.createTextNode(plain && plain.text != null ? String(plain.text) : ""));
      }
      if (Array.isArray(m.reactions) && m.reactions.length) {
        var reacts = h("div", "vwsoc-reactions");
        m.reactions.forEach(function (r) {
          if (!r || !r.emoji) return;
          var rb = h("button", "vwsoc-react" + (r.me ? " me" : ""));
          rb.type = "button";
          rb.appendChild(document.createTextNode(r.emoji));
          if (Number(r.count) > 1) rb.appendChild(h("span", null, String(r.count)));
          rb.title = r.me ? "Remove reaction" : "React " + r.emoji;
          rb.addEventListener("click", function (e) { e.stopPropagation(); toggleReaction(m.id, r.emoji); });
          reacts.appendChild(rb);
        });
        bub.appendChild(reacts);
      }
      var meta = h("span", "vwsoc-meta", formatHms(m.ts) + (m.edited ? " · edited" : ""));
      if (m.pinned) meta.textContent = "📌 " + meta.textContent;
      row.appendChild(bub);
      row.appendChild(meta);
      var menuBtn = h("button", "vwsoc-msgmenu", "⋯");
      menuBtn.type = "button";
      menuBtn.title = "Message actions";
      menuBtn.addEventListener("click", function (e) { e.stopPropagation(); messageMenu(e, m); });
      row.appendChild(menuBtn);
      row.addEventListener("contextmenu", function (e) { e.preventDefault(); messageMenu(e, m); });
      box.appendChild(row);
      rendered.push(row);
      lastFrom = m.from; lastTs = Number(m.ts);
    }
    box.scrollTop = box.scrollHeight;
  }

  function jumpMessage(id) {
    var el = document.querySelector('#vwsocMsgs [data-mid="' + String(id).replace(/"/g, '\\"') + '"]');
    if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  async function toggleReaction(id, emoji) {
    try {
      await api("reaction", { id: Number(id), emoji: String(emoji) });
      await loadMessages(true);
    } catch (e) {
      toast((e && e.message) || "Reaction failed.", true);
    }
  }

  async function editMessage(id) {
    var m = state.messages.find(function (x) { return String(x.id) === String(id); });
    if (!m) return;
    var peerId = m.mine ? state.active.id : String(m.from || state.active.id);
    var p = await decryptMessageCached(peerId, m);
    if (!p || p.failed || p.kind !== "text") { toast("Only text messages can be edited.", true); return; }
    var ta = $("vwsocInput");
    ta.value = p.text || "";
    growInput();
    state.editingId = id;
    state.replyId = null;
    renderReplyBar();
    ta.focus();
  }

  async function deleteMessage(id) {
    try {
      await api("message/delete", { id: Number(id) });
      await loadMessages(true);
      loadThreads().then(function () { if (modalOpen() && state.view === "list") renderList(); });
    } catch (e) {
      toast((e && e.message) || "Delete failed.", true);
    }
  }

  function messageMenu(ev, m) {
    ev.preventDefault();
    ev.stopPropagation();
    closeMenu();
    closePick();
    var menu = h("div", "vwsoc-menu");
    var rect = modal.querySelector(".vwsoc-modal").getBoundingClientRect();
    var x = Math.min(window.innerWidth - 190, Math.max(8, (ev.clientX || rect.left + 40)));
    var y = Math.min(window.innerHeight - 220, Math.max(8, (ev.clientY || rect.top + 40)));
    menu.style.left = x + "px";
    menu.style.top = y + "px";
    var reactRow = h("div", "vwsoc-menu-react");
    ["👍", "❤️", "😂", "😮", "😢", "🔥"].forEach(function (em) {
      var rb = h("button", null, em); rb.type = "button"; rb.title = "React " + em;
      rb.addEventListener("click", function () { closeMenu(); toggleReaction(m.id, em); });
      reactRow.appendChild(rb);
    });
    menu.appendChild(reactRow);
    menu.appendChild(h("div", "vwsoc-menu-sep"));
    var replyBtn = h("button", null, "↩  Reply"); replyBtn.type = "button";
    replyBtn.addEventListener("click", function () {
      closeMenu();
      state.replyId = m.id; state.editingId = null;
      renderReplyBar();
      $("vwsocInput").focus();
    });
    menu.appendChild(replyBtn);
    var copyBtn = h("button", null, "Copy text"); copyBtn.type = "button";
    copyBtn.addEventListener("click", async function () {
      closeMenu();
      var peerId = m.mine ? state.active.id : String(m.from || state.active.id);
      var p = await decryptMessageCached(peerId, m);
      var txt = (p && !p.failed) ? String(p.text || "") : "";
      if (txt && navigator.clipboard) navigator.clipboard.writeText(txt).then(function () { toast("Copied."); }).catch(function () {});
    });
    menu.appendChild(copyBtn);
    if (m.mine && !m.sys) {
      var editBtn = h("button", null, "Edit message"); editBtn.type = "button";
      editBtn.addEventListener("click", function () { closeMenu(); editMessage(m.id); });
      menu.appendChild(editBtn);
      var delBtn = h("button", "danger", "Delete message"); delBtn.type = "button";
      delBtn.addEventListener("click", function () { closeMenu(); deleteMessage(m.id); });
      menu.appendChild(delBtn);
    }
    document.body.appendChild(menu);
    menuNode = menu;
  }

  function threadMenu(ev, u) {
    ev.preventDefault();
    closeMenu();
    var rel = relationOf(u.id);
    var menu = h("div", "vwsoc-menu");
    menu.style.left = Math.min(window.innerWidth - 190, Math.max(8, ev.clientX || 40)) + "px";
    menu.style.top = Math.min(window.innerHeight - 240, Math.max(8, ev.clientY || 40)) + "px";
    function item(label, fn, cls) {
      var b = h("button", cls || null, label); b.type = "button";
      b.addEventListener("click", function () { closeMenu(); fn(); });
      menu.appendChild(b);
    }
    item("View profile", function () { openProfile(u); });
    if (rel === "friend") item("Remove friend", function () { friendAction("friend/remove", { otherId: u.id }, "Removed " + displayName(u) + "."); });
    else if (rel === "incoming") {
      item("Accept friend request", function () { friendAction("friend/respond", { fromId: u.id, accept: true }, "You're now friends with " + displayName(u) + "."); });
      item("Decline friend request", function () { friendAction("friend/respond", { fromId: u.id, accept: false }, "Request declined."); });
    } else if (rel === "outgoing") item("Cancel friend request", function () { friendAction("friend/remove", { otherId: u.id }, "Request cancelled."); });
    else if (rel === "blocked") item("Unblock", function () { friendAction("friend/unblock", { otherId: u.id }, "Unblocked."); });
    else item("Add friend", function () { friendAction("friend/request", { toId: u.id }, "Request sent to " + displayName(u) + "."); });
    if (rel !== "blocked") item("Block user", function () { friendAction("friend/block", { otherId: u.id }, "Blocked."); }, "danger");
    document.body.appendChild(menu);
    menuNode = menu;
  }

  function closeMenu() {
    if (menuNode && menuNode.parentNode) menuNode.parentNode.removeChild(menuNode);
    menuNode = null;
  }

  function closePick() {
    state.picker = false;
    var p = $("vwsocPick");
    if (p) p.style.display = "none";
  }

  function togglePicker() {
    if (!state.picker) {
      state.picker = true;
      var p = $("vwsocPick");
      if (p) p.style.display = "";
      pickerTab("emoji");
    } else closePick();
  }

  function pickerTab(tab) {
    state.pickerTab = tab;
    $("vwsocPickEmoji").classList.toggle("on", tab === "emoji");
    $("vwsocPickGif").classList.toggle("on", tab === "gif");
    $("vwsocPickEmojiPane").style.display = tab === "emoji" ? "" : "none";
    $("vwsocPickGifPane").style.display = tab === "gif" ? "" : "none";
    if (tab === "emoji") { renderEmojiGrid(); setTimeout(function () { $("vwsocEmojiQ").focus(); }, 0); }
    else {
      if (!$("vwsocGifGrid").dataset.loaded) searchGifs();
      setTimeout(function () { $("vwsocGifQ").focus(); }, 0);
    }
  }

  function renderEmojiGrid() {
    var grid = $("vwsocEmojiGrid");
    if (!grid) return;
    clear(grid);
    var q = String($("vwsocEmojiQ").value || "").toLowerCase();
    Object.keys(CHAT_EMOJI).forEach(function (name) {
      if (q && name.indexOf(q) === -1) return;
      var b = h("button", null, CHAT_EMOJI[name]);
      b.type = "button"; b.title = ":" + name + ":";
      b.addEventListener("click", function () { insertEmoji(CHAT_EMOJI[name]); });
      grid.appendChild(b);
    });
    if (!grid.firstChild) grid.appendChild(h("div", "vwsoc-pick-note", "No emoji match."));
  }

  function insertEmoji(ch) {
    var ta = $("vwsocInput");
    if (!ta) return;
    var s = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    var e = ta.selectionEnd == null ? s : ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + ch + ta.value.slice(e);
    ta.focus();
    ta.selectionStart = ta.selectionEnd = s + ch.length;
    growInput();
    closePick();
  }

  async function searchGifs() {
    var grid = $("vwsocGifGrid");
    if (!grid) return;
    clear(grid);
    grid.appendChild(h("div", "vwsoc-pick-note", "Loading…"));
    try {
      var q = String($("vwsocGifQ").value || "").trim();
      var d = await api("gifs?limit=24" + (q ? "&q=" + encodeURIComponent(q) : ""));
      clear(grid);
      grid.dataset.loaded = "1";
      var items = Array.isArray(d.items) ? d.items : [];
      items.forEach(function (g) {
        var full = safeGifUrl(g.url), thumb = safeGifUrl(g.thumb || g.url);
        if (!full || !thumb) return;
        var img = document.createElement("img");
        img.src = thumb; img.alt = "GIF"; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
        img.addEventListener("click", function () { sendGif(full); });
        grid.appendChild(img);
      });
      if (!grid.firstChild) grid.appendChild(h("div", "vwsoc-pick-note", d.error || "No GIFs found."));
    } catch (e) {
      clear(grid);
      grid.appendChild(h("div", "vwsoc-pick-note", (e && e.message) || "GIF search unavailable."));
    }
  }

  async function sendGif(url) {
    if (!safeGifUrl(url) || !state.active) return;
    if (!state.vcc.ready) { toast("Unlock encrypted chats first.", true); return; }
    try {
      var env = await sealFor(state.active.id, { kind: "gif", gif: url });
      var body = { toId: state.active.id, env: env };
      if (state.replyId) body.replyTo = Number(state.replyId);
      await api("message", body);
      state.replyId = null;
      renderReplyBar();
      closePick();
      await loadMessages(true);
      loadThreads().then(function () { if (modalOpen() && state.view === "list") renderList(); });
    } catch (e) {
      toast((e && e.message) || "GIF could not be sent.", true);
    }
  }

  async function sendMessage() {
    var ta = $("vwsocInput");
    if (!ta || !state.active) return;
    var text = String(ta.value || "").trim();
    if (!text) return;
    if (!state.vcc.ready) { toast("Unlock encrypted chats first.", true); return; }
    var btn = $("vwsocSend");
    if (btn) btn.disabled = true;
    try {
      var env = await sealFor(state.active.id, { kind: "text", text: text });
      if (state.editingId) {
        await api("message/edit", { id: Number(state.editingId), env: env });
        state.editingId = null;
      } else {
        var body = { toId: state.active.id, env: env };
        if (state.replyId) body.replyTo = Number(state.replyId);
        await api("message", body);
        state.replyId = null;
      }
      ta.value = "";
      growInput();
      renderReplyBar();
      closePick();
      await loadMessages(true);
      loadThreads().then(function () { if (modalOpen() && state.view === "list") renderList(); });
    } catch (e) {
      toast((e && e.message) || "Message could not be sent.", true);
    } finally {
      if (btn) btn.disabled = false;
      ta.focus();
    }
  }

  async function loadMessages(force) {
    if (!state.active || !loggedIn() || msgBusy) return;
    msgBusy = true;
    try {
      var id = state.active.id;
      var d = await api("messages?with=" + encodeURIComponent(id) + "&limit=100");
      var rows = Array.isArray(d.messages) ? d.messages : [];
      state.blocked = !!d.blocked;
      var sig = JSON.stringify(rows.map(function (m) {
        return [m.id, m.ts, m.edited, String(m.env || "").length, m.replyTo, m.pinned, m.reactions || null];
      }));
      if (force || sig !== state.lastMsgSig) {
        state.messages = rows;
        state.lastMsgSig = sig;
        if (modalOpen() && state.view === "conv" && state.active && String(state.active.id) === String(id)) await renderMessages();
      }
      api("read", { withId: id }).catch(function () {});
      var th = state.threads.find(function (t) { return t.user && String(t.user.id) === String(id); });
      if (th) th.unread = 0;
      updateBadge();
      updateHeadBadge();
    } catch (e) {
      if (e && e.status === 401) renderAll();
    } finally { msgBusy = false; }
  }

  function startConvPoll() {
    clearInterval(convTimer);
    convTimer = setInterval(function () {
      if (!modalOpen() || state.view !== "conv") { clearInterval(convTimer); convTimer = null; return; }
      if (state.active && state.vcc.ready) loadMessages(false);
    }, POLL_OPEN_MS);
  }

  function startIdlePoll() {
    if (idleTimer) return;
    idleTimer = setInterval(function () {
      if (!loggedIn() || modalOpen()) return;
      loadFriends().catch(function () {});
      loadThreads().catch(function () {});
    }, POLL_IDLE_MS);
  }

  /* ── emoji table (same names as ViroBox/ViroAPI) ─────────────────── */

  var CHAT_EMOJI = {
    grinning: "😀", smiley: "😃", smile: "😄", grin: "😁", laughing: "😆", satisfied: "😆",
    sweat_smile: "😅", joy: "😂", rofl: "🤣", blush: "😊", slight_smile: "🙂", wink: "😉",
    heart_eyes: "😍", smiling_face_with_three_hearts: "🥰", kissing_heart: "😘", sunglasses: "😎",
    star_struck: "🤩", thinking: "🤔", face_with_raised_eyebrow: "🤨", neutral_face: "😐",
    no_mouth: "😶", roll_eyes: "🙄", sleeping: "😴", yawning_face: "🥱", pensive: "😔",
    cry: "😢", sob: "😭", triumph: "😤", rage: "😡", angry: "😠", cursing_face: "🤬",
    scream: "😱", flushed: "😳", pleading_face: "🥺", exploding_head: "🤯", smirk: "😏",
    hugging: "🤗", handshake: "🤝", pray: "🙏", thumbsup: "👍", "+1": "👍",
    thumbsdown: "👎", "-1": "👎", clap: "👏", raised_hands: "🙌", muscle: "💪",
    call_me: "🤙", v: "✌️", crossed_fingers: "🤞", wave: "👋", eyes: "👀", brain: "🧠",
    fire: "🔥", sparkles: "✨", star: "⭐", tada: "🎉", confetti_ball: "🎊", "100": "💯",
    heart: "❤️", orange_heart: "🧡", yellow_heart: "💛", green_heart: "💚",
    blue_heart: "💙", purple_heart: "💜", black_heart: "🖤", white_heart: "🤍",
    broken_heart: "💔", skull: "💀", clown: "🤡", ghost: "👻", film_frames: "🎬",
    popcorn: "🍿", video_game: "🎮", zap: "⚡", trophy: "🏆", grimacing: "😬",
    upside_down: "🙃", melting_face: "🫠", salute: "🫡", face_holding_back_tears: "🥹",
    partying_face: "🥳", cold_face: "🥶", hot_face: "🥵", nauseated_face: "🤢",
    zany_face: "🤪", money_mouth: "🤑", shushing_face: "🤫", lying_face: "🤥",
    sleepy: "😪", drooling_face: "🤤", weary: "😩", tired_face: "😫", worried: "😟",
    frowning2: "☹️", confused: "😕", slight_frown: "🙁", open_mouth: "😮",
    hushed: "😯", astonished: "😲", disappointed: "😞", persevere: "😣",
    confounded: "😖", anguished: "😧", fearful: "😨", cold_sweat: "😰",
    disappointed_relieved: "😥", sweat: "😓", innocent: "😇", cowboy: "🤠",
    nerd: "🤓", monocle: "🧐", expressionless: "😑", unamused: "😒",
    zipper_mouth: "🤐", mask: "😷", ok_hand: "👌", pinching_hand: "🤏",
    point_up: "☝️", point_down: "👇", point_left: "👈", point_right: "👉",
    raised_hand: "✋", vulcan: "🖖", writing_hand: "✍️", fist: "✊", punch: "👊",
    middle_finger: "🖕", heart_hands: "🫶", palms_up_together: "🤲", nail_care: "💅",
    ear: "👂", nose: "👃", tongue: "👅", lips: "👄", bulb: "💡", moneybag: "💰",
    gem: "💎", crown: "👑", rocket: "🚀", boom: "💥", dizzy: "💫", zzz: "💤",
    poop: "💩", alien: "👽", robot: "🤖", jack_o_lantern: "🎃", gift: "🎁",
    balloon: "🎈", birthday: "🎂", cake: "🍰", pizza: "🍕", hamburger: "🍔",
    fries: "🍟", coffee: "☕", beer: "🍺", beers: "🍻", wine_glass: "🍷",
    cookie: "🍪", doughnut: "🍩", apple: "🍎", banana: "🍌", eggplant: "🍆",
    peach: "🍑", cat: "🐱", dog: "🐶", fox: "🦊", bear: "🐻", panda: "🐼",
    monkey: "🐵", see_no_evil: "🙈", hear_no_evil: "🙉", speak_no_evil: "🙊",
    snake: "🐍", frog: "🐸", penguin: "🐧", bird: "🐦", whale: "🐳", fish: "🐟",
    unicorn: "🦄", dragon: "🐉", sun: "☀️", cloud: "☁️", snowflake: "❄️",
    umbrella: "☔", rainbow: "🌈", moon: "🌙", earth_americas: "🌎",
    ocean: "🌊", christmas_tree: "🎄", snowman: "⛄", art: "🎨", musical_note: "🎵",
    headphones: "🎧", guitar: "🎸", microphone: "🎤", books: "📚", pencil: "📝",
    computer: "💻", iphone: "📱", camera: "📷", tv: "📺", radio: "📻",
    hourglass: "⌛", alarm_clock: "⏰", lock: "🔒", key: "🔑", hammer: "🔨",
    wrench: "🔧", gear: "⚙️", link: "🔗", warning: "⚠️", no_entry: "⛔",
    white_check_mark: "✅", heavy_check_mark: "✔️", x: "❌", question: "❓",
    exclamation: "❗", bangbang: "‼️", arrow_right: "➡️", arrow_left: "⬅️",
    arrow_up: "⬆️", arrow_down: "⬇️", recycle: "♻️", infinity: "♾️",
    soccer: "⚽", basketball: "🏀", football: "🏈", tennis: "🎾", "8ball": "🎱",
    dart: "🎯", game_die: "🎲", slot_machine: "🎰", medal: "🏅", first_place: "🥇",
    second_place: "🥈", third_place: "🥉", checkered_flag: "🏁",
    car: "🚗", bike: "🚲", airplane: "✈️", ship: "🚢", house: "🏠", office: "🏢",
    hospital: "🏥", school: "🏫", bank: "🏦", church: "⛪", statue_of_liberty: "🗽",
    moyai: "🗿", bell: "🔔", loudspeaker: "📢", mega: "📣"
  };

  /* ── profile popup (PFP + banner + bio) ─────────────────────────── */

  var profileOv = null;

  function closeProfile() {
    if (profileOv && profileOv.parentNode) profileOv.parentNode.removeChild(profileOv);
    profileOv = null;
  }

  async function openProfile(u) {
    if (!u || !u.id) return;
    closeProfile();
    var ov = h("div", "vws-overlay vws-open vwsoc-profov");
    var card = h("div", "vwsoc-profcard");
    var close = h("button", "vwsoc-profclose", "✕");
    close.type = "button";
    close.setAttribute("aria-label", "Close profile");
    close.addEventListener("click", closeProfile);
    var banner = h("div", "vwsoc-banner");
    var body = h("div", "vwsoc-profbody");
    var av = makeAvatar(u);
    var name = h("div", "vwsoc-profname", displayName(u));
    var user = h("div", "vwsoc-profuser", "@" + (u.username || ""));
    var meta = h("div", "vwsoc-profmeta", "");
    var acts = h("div", "vwsoc-acts");
    acts.style.justifyContent = "center"; acts.style.marginTop = "14px";
    card.appendChild(close); card.appendChild(banner); card.appendChild(body);
    body.appendChild(av); body.appendChild(name); body.appendChild(user); body.appendChild(meta); body.appendChild(acts);
    ov.appendChild(card);
    document.body.appendChild(ov);
    profileOv = ov;
    ov.addEventListener("mousedown", function (e) { if (e.target === ov) closeProfile(); });

    var data = null;
    try {
      var r = await fetch(base() + "/vc-profile?user=" + encodeURIComponent(String(u.id)), {
        headers: authHeader(), cache: "no-store", mode: "cors"
      });
      if (r.ok) data = await r.json();
    } catch (_) {}
    var pUser = (data && data.user) || u;
    var profile = (data && data.profile) || {};
    if (profile.bannerId) banner.style.backgroundImage = 'url("' + mediaUrl(profile.bannerId).replace(/"/g, "%22") + '")';
    name.textContent = displayName(pUser);
    user.textContent = "@" + (pUser.username || u.username || "");
    var bits = [statusLabel(pUser)];
    if (pUser.customStatus) bits.push(String(pUser.customStatus));
    if (pUser.pronouns) bits.push(String(pUser.pronouns));
    if (pUser.about) bits.push("\n" + String(pUser.about));
    meta.textContent = bits.filter(Boolean).join(" · ");

    var rel = relationOf(u.id);
    if (rel === "friend") {
      var msg = h("button", "vwsoc-mini go", "Message");
      msg.type = "button";
      msg.addEventListener("click", function () { closeProfile(); openDm(pUser); });
      acts.appendChild(msg);
      var rem = h("button", "vwsoc-mini danger", "Remove friend");
      rem.type = "button";
      rem.addEventListener("click", function () {
        closeProfile();
        friendAction("friend/remove", { otherId: u.id }, "Removed " + displayName(u) + ".");
      });
      acts.appendChild(rem);
    } else if (rel === "incoming") {
      var acc = h("button", "vwsoc-mini go", "Accept request");
      acc.type = "button";
      acc.addEventListener("click", function () {
        closeProfile();
        friendAction("friend/respond", { fromId: u.id, accept: true }, "You're now friends with " + displayName(u) + ".");
      });
      acts.appendChild(acc);
    } else if (rel === "outgoing") {
      acts.appendChild(h("span", "vwsoc-rsub", "Request pending"));
    } else {
      var add = h("button", "vwsoc-mini go", "Add friend");
      add.type = "button";
      add.addEventListener("click", function () {
        closeProfile();
        friendAction("friend/request", { toId: u.id }, "Request sent to " + displayName(u) + ".");
      });
      acts.appendChild(add);
    }
  }

  /* ── rail entry ─────────────────────────────────────────────────── */

  function ensureRailBtn() {
    if ($("railSocialBtn")) return;
    var anchor = $("railAniListBtn");
    if (!anchor || !anchor.parentNode) return;
    var b = document.createElement("button");
    b.type = "button";
    b.id = "railSocialBtn";
    b.className = "rail-item";
    b.title = "Friends & messages — coming soon";
    b.disabled = true;
    b.classList.add("is-disabled");
    b.setAttribute("aria-disabled", "true");
    b.innerHTML =
      '<span class="icon" id="railSocialIcon">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><circle cx="9" cy="8" r="3"/><path d="M3.5 20c0-3.1 2.5-5.5 5.5-5.5s5.5 2.4 5.5 5.5"/><path d="M16 5.4a3 3 0 0 1 0 5.4M17.6 14.3c2 .6 3.4 2.3 3.4 4.4"/></svg>' +
      '</span><span class="rail-label">Friends</span><span id="railSocialBadge" class="vwsoc-rbadge" style="display:none"></span>';
    b.addEventListener("click", function (e) { e.preventDefault(); });
    anchor.parentNode.insertBefore(b, anchor);
    updateBadge();
  }

  /* ── account lifecycle ──────────────────────────────────────────── */

  function resetForAccount() {
    state.friends = { friends: [], incoming: [], outgoing: [], blocked: [] };
    state.threads = [];
    state.active = null;
    state.messages = [];
    state.lastMsgSig = "";
    state.blocked = false;
    state.replyId = null;
    state.editingId = null;
    state.picker = false;
    state.filter = "";
    state.newQ = "";
    state.newRows = [];
    state.view = "list";
    PEER_KEYS = {};
    MSG_CACHE = {};
    keyBusy = null;
    ensureBusy = null;
    state.vcc = { id: "", ready: false, locked: true, needUnlock: false, error: "" };
    updateBadge();
  }

  function onAccountChanged() {
    if (FRIENDS_DISABLED) return;
    var prev = state.vcc.id;
    var now = myId();
    if (prev && prev !== now) { forgetChatKeys(); resetForAccount(); }
    if (!now) {
      forgetChatKeys();
      resetForAccount();
      clearInterval(idleTimer); idleTimer = null;
      if (modalOpen()) renderAll();
      return;
    }
    ensureKeys().then(function (ready) {
      if (ready && modalOpen()) { renderAll(); }
    });
    refreshAll().then(function () {
      if (modalOpen()) renderAll();
    });
    startIdlePoll();
  }

  function attachChatUnlock() {
    if (chatHandlerAttached) return true;
    var A = window.vwAccount;
    if (!A || typeof A.setChatUnlockHandler !== "function") return false;
    A.setChatUnlockHandler(function (userId, password, oldPassword) {
      if (!loggedIn() || !password) return;
      if (userId && String(userId) !== myId()) return;
      var work = oldPassword
        ? rewrapChatKey(String(userId), String(oldPassword), String(password))
        : setupKeys(String(password));
      work.then(function (ok) {
        if (!ok) return;
        if (modalOpen()) { renderAll(); if (state.active) loadMessages(true); }
      });
    });
    chatHandlerAttached = true;
    return true;
  }
  attachChatUnlock();

  window.addEventListener("vw-account-changed", onAccountChanged);
  window.addEventListener("storage", function (e) {
    if (e.key === LS_ACCOUNT) onAccountChanged();
  });

  /* ── init ───────────────────────────────────────────────────────── */

  function init() {
    if (FRIENDS_DISABLED) {
      try { css(); } catch (_) {}
      ensureRailBtn();
      return;
    }
    if (!attachChatUnlock()) setTimeout(attachChatUnlock, 1200);
    ensureRailBtn();
    if (loggedIn()) {
      ensureKeys().then(function () { if (modalOpen()) renderAll(); });
      refreshAll();
      startIdlePoll();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { setTimeout(init, 700); });
  } else {
    setTimeout(init, 700);
  }
})();
