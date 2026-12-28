/**
 * Virowatch - Viro account  v1.0  (PLAN.md Phase 8)
 *
 * Auth rides virobox.cc's existing ViroAPI. Sign-in is the identity; AniList
 * and AniList sync live in Settings → Connections.
 *
 * Routes used (JSON in, JSON out, error text in error|message|detail):
 *   POST /vclogin          {identifier,password,remember} -> {session,user,expiresAt}
 *   POST /vcregister       {username,password,email}      -> same + recoveryToken
 *   POST /vctoken          {token}                        -> {session,temporary,recoveryToken,user}
 *   POST /vctoken-request  {identifier}                   -> {sent}
 *   POST /vctoken-recover  {code}                         -> {recoveryToken}
 *   POST /vcpassword       Bearer session, {newPassword,currentPassword?} -> {session,recoveryToken}
 *   GET  /vc-me            Bearer session                 -> {user}
 *
 * Recovery chain: request code by username/email -> recover code -> token ->
 * vctoken sign-in (30-min temporary session) -> set new password. The token
 * route rotates the recovery token every time; show the replacement once.
 *
 * Profile view routes (public data, IDs are opaque media capabilities):
 *   GET /vc-profile?user=   Bearer self        -> {user,profile:{bannerId,layers}}
 *   GET /vc-avatar?user=<id>                    -> image bytes
 *   GET /vc-media?id=<id>                       -> banner/layer image bytes
 * Profile user: id, username, name, initials, status, about, pronouns,
 * customStatus, avatarId, bannerId. Media URLs hang off authBase(), never a
 * hardcoded host, so the loopback bridge serves them too.
 *
 * Session lives in localStorage "vw_account" as {session,user}; passwords
 * are never stored, logged or put in a URL.
 */
(function () {
  "use strict";

  // Worker 2 probe (Dec 12): direct /api/vc* routes answer but send no CORS
  // headers; /api/vw/auth/* answers OPTIONS 204 with CORS but POST is still
  // 405. Flip this to "https://virobox.cc/api/vw/auth" once the proxy ships.
  var AUTH_BASE = "https://virobox.cc/api";
  var LS_KEY = "vw_account";
  var BASE_OVERRIDE_KEY = "vw_auth_base"; // local harness / LAN testing only
  var BANNER_KEYS = ["banner", "cover", "bannerUrl", "coverUrl"];
  var AVATAR_KEYS = ["avatar", "pfp", "avatarUrl", "profilePicture"];
  var POSTER_KEYS = ["image", "poster", "img", "posterUrl", "cover"];
  var MEMBER_KEYS = ["createdAt", "created_at", "joinedAt", "joined_at",
    "created", "joined", "memberSince", "member_since", "since"];
  // Same presence keys as virobox's SOC_STATUS (invisible included).
  var STATUS_KEYS = ["online", "idle", "dnd", "invisible"];
  var STATUS_LABELS = {
    online: "Online", idle: "Idle", dnd: "Do not disturb",
    invisible: "Invisible", offline: "Offline",
  };
  var WATCH_PREF_KEY = "vw_status_watching";
  var WATCH_PUSH_KEY = "vw_status_watching_push";
  var WATCH_PREV_KEY = "vw_status_watching_prev";
  var OPEN_BEHAVIOR_KEY = "vw_open_behavior"; // "detail" (default) | "player"

  function authBase() {
    try {
      var o = localStorage.getItem(BASE_OVERRIDE_KEY);
      if (o) return String(o).replace(/\/+$/, "");
    } catch (_) {}
    return AUTH_BASE;
  }

  /* ─────────────────────────────── transport ─────────────────────────────── */

  function api(path, body, opts) {
    opts = opts || {};
    var method = opts.method || "POST";
    var headers = {};
    if (method !== "GET") headers["Content-Type"] = "application/json";
    if (opts.session) headers.Authorization = "Bearer " + opts.session;
    return fetch(authBase() + path, {
      method: method,
      headers: headers,
      body: method === "GET" ? undefined : JSON.stringify(body || {}),
      cache: "no-store",
      mode: "cors",
    }).then(function (r) {
      return r.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (_) {}
        if (!r.ok) {
          var msg = (data && (data.error || data.message || data.detail)) ||
            (txt && txt.slice(0, 160)) ||
            ("Account request failed (" + r.status + ")");
          var err = new Error(msg);
          err.status = r.status;
          // 502 = the loopback bridge could not reach virobox.cc.
          if (r.status === 502) err.net = true;
          throw err;
        }
        return data || {};
      });
    }, function () {
      var err = new Error("Account server unreachable - check the connection and try again.");
      err.net = true;
      throw err;
    });
  }

  function sessionOf(d) {
    if (!d || !d.session) throw new Error("The server did not return a session.");
    return { session: d.session, user: d.user || null };
  }

  /* ───────────────────────────────── state ───────────────────────────────── */

  var state = null;
  var sessionTemporary = false; // recovery-token sessions skip the current password
  var chatUnlockHandler = null;
  var pendingChatPassword = null;

  // Password handoff for the chat key stays in memory and goes straight to the
  // one registered callback, never through a window event visible to every script.
  function offerChatPassword(userId, password, oldPassword) {
    if (!userId || !password) return;
    pendingChatPassword = { userId: String(userId), password: String(password), oldPassword: oldPassword || "" };
    if (typeof chatUnlockHandler === "function") {
      try { chatUnlockHandler(pendingChatPassword.userId, pendingChatPassword.password, pendingChatPassword.oldPassword); } catch (_) {}
    }
  }
  function setChatUnlockHandler(fn) {
    chatUnlockHandler = typeof fn === "function" ? fn : null;
    if (chatUnlockHandler && pendingChatPassword) {
      try { chatUnlockHandler(pendingChatPassword.userId, pendingChatPassword.password, pendingChatPassword.oldPassword); } catch (_) {}
    }
  }
  var PROFILE_CACHE_PREFIX = "vw_vc_profile_v1_";
  function profileCacheRead(uid) {
    if (!uid) return null;
    try {
      var o = JSON.parse(localStorage.getItem(PROFILE_CACHE_PREFIX + uid) || "null");
      if (o && o.d && Date.now() - (o.t || 0) < 24 * 3600 * 1000) return o.d;
    } catch (_) {}
    return null;
  }
  function profileCacheWrite(uid, d) {
    if (!uid || !d) return;
    try { localStorage.setItem(PROFILE_CACHE_PREFIX + uid, JSON.stringify({ t: Date.now(), d: d })); } catch (_) {}
  }
  var pData = null;             // /vc-profile payload (cached briefly for instant banner/PFP paint)
  var profileBusy = false;
  var pDataFailed = false;
  var profileFailAt = 0;        // last network-fail time; 15s cooldown stops force-refetch spam while the bridge/server is down
  try {
    var saved = JSON.parse(localStorage.getItem(LS_KEY) || "null");
    if (saved && saved.session) {
      state = saved;
      sessionTemporary = !!(saved.user && saved.user.temporary);
      pData = profileCacheRead(String((saved.user && (saved.user.id || saved.user.username)) || ""));
    }
  } catch (_) {}

  function save(a, quiet) {
    var prevId = state && state.user ? String(state.user.id || state.user.username || "") : "";
    state = a && a.session ? a : null;
    var nextId = state && state.user ? String(state.user.id || state.user.username || "") : "";
    if (prevId !== nextId) {
      pData = profileCacheRead(nextId);
      profileBusy = false; pDataFailed = false;
    }
    if (!state) {
      pane = ""; tab = "login"; sheetTab = "overview"; tokenFocus = false;
      sessionTemporary = false; pData = null; profileBusy = false; pDataFailed = false;
      pendingChatPassword = null;
      try { localStorage.removeItem(WATCH_PREV_KEY); } catch (_) {}
    }
    try {
      if (state) localStorage.setItem(LS_KEY, JSON.stringify(state));
      else localStorage.removeItem(LS_KEY);
    } catch (_) {}
    if (state && state.session) startPresence();
    else stopPresence();
    applyRail();
    try { window.dispatchEvent(new CustomEvent("vw-account-changed")); } catch (_) {}
    if (!quiet) {
      if (overlay && overlay.classList.contains("vws-open")) render();
      else if (settingsPageIsOpen()) renderSettingsPage();
    }
  }

  function session() { return state ? state.session : ""; }
  function user() { return state ? state.user : null; }

  /* Presence is derived server-side from last_seen: /sync is the heartbeat
     (25s online window), and only it keeps a signed-in account online. */
  var PRESENCE_MS = 10000;
  var presenceTimer = null;
  var presenceBusy = false;

  function helloPresence() {
    if (!state || !state.session || presenceBusy) return;
    presenceBusy = true;
    var idle = document.hidden ? "&idle=1" : "";
    api("/vc-chat/sync?conv=" + idle, null, { method: "GET", session: session() })
      .catch(function () {})
      .then(function () { presenceBusy = false; });
  }

  function startPresence() {
    if (!state || !state.session) return;
    if (presenceTimer) return;
    helloPresence();
    presenceTimer = setInterval(helloPresence, PRESENCE_MS);
  }

  function stopPresence() {
    if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
    presenceBusy = false;
  }

  function firstValue(obj, keys) {
    if (!obj) return "";
    for (var i = 0; i < keys.length; i++) {
      var v = obj[keys[i]];
      if (v) return v;
    }
    return "";
  }

  // Absolute URLs stay as-is; relative paths hang off the auth base origin so
  // the loopback bridge works exactly like production virobox.cc.
  function originBase() {
    var b = authBase();
    var i = b.indexOf("/", b.indexOf("://") + 3);
    return i < 0 ? b : b.slice(0, i);
  }

  function mediaUrl(v) {
    if (!v) return "";
    v = String(v).trim();
    if (!v) return "";
    if (/^(https?:|data:|blob:)/i.test(v)) return v;
    if (v.indexOf("//") === 0) return "https:" + v;
    return originBase() + "/" + v.replace(/^\/+/, "");
  }

  function userBanner(u) { return mediaUrl(firstValue(u, BANNER_KEYS)); }
  function userAvatar(u) { return mediaUrl(firstValue(u, AVATAR_KEYS)); }

  // Account details show only the first 3 local-part characters plus a
  // Show/Hide toggle; the verified badge always stays visible.
  function maskEmail(email) {
    var s = String(email || "").trim();
    var at = s.lastIndexOf("@");
    if (at < 1) return s ? s.slice(0, 3) + "......" : "";
    var local = s.slice(0, at);
    return local.slice(0, Math.min(3, local.length)) + "......" + s.slice(at);
  }

  function vcJson(path, body) {
    return api("/vc-json", { path: path, body: body || {} }, { session: session() });
  }

  function uploadMedia(kind, file) {
    if (!file) return Promise.reject(new Error("Pick a file first."));
    var fd = new FormData();
    fd.append("file", file, file.name || (kind + ".png"));
    return fetch(authBase() + "/vc-upload?kind=" + encodeURIComponent(kind), {
      method: "POST",
      headers: { Authorization: "Bearer " + session() },
      body: fd,
      cache: "no-store",
      mode: "cors",
    }).then(function (r) {
      return r.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (_) {}
        if (!r.ok) {
          var err = new Error((data && (data.error || data.message || data.detail)) ||
            ("Upload failed (" + r.status + ")"));
          err.status = r.status;
          if (r.status === 502) err.net = true;
          throw err;
        }
        return data || {};
      });
    }, function () {
      var err = new Error("Account server unreachable - check the connection and try again.");
      err.net = true;
      throw err;
    });
  }

  /* ── watchlist grouping metadata: shared helpers live in watchlist.js ── */
  function readWatchMeta() {
    try { return window.vwlMeta ? window.vwlMeta() : {}; } catch (_) { return {}; }
  }

  function watchStateOf(it, meta) {
    try {
      if (window.vwlWatchState) return window.vwlWatchState(it);
    } catch (_) {}
    var e = it && meta ? meta[it.key] : null;
    if (e && /^(favorite|watching|watched|plan)$/.test(String(e.s || ""))) return e.s;
    if (it && it.status === "watching") return "watching";
    if (it && it.status === "watched") return "watched";
    return "plan";
  }

  function sortFavorites(items, meta) {
    try {
      if (window.vwlFavorites) return window.vwlFavorites(items);
    } catch (_) {}
    return items.slice().sort(function (a, b) {
      var ea = meta && meta[a.key], eb = meta && meta[b.key];
      var ra = ea && typeof ea.r === "number" ? ea.r : Infinity;
      var rb = eb && typeof eb.r === "number" ? eb.r : Infinity;
      if (ra !== rb) return ra < rb ? -1 : 1;
      return itemTitle(a).localeCompare(itemTitle(b));
    });
  }

  function setWatchState(key, state) {
    if (window.vwlSetWatchState) { window.vwlSetWatchState(key, state); return; }
  }

  function moveFavorite(items, key, dir) {
    if (window.vwlMoveFavorite) window.vwlMoveFavorite(items, key, dir);
  }

  /* ── "Show what I'm watching" local pref + optional Virobox push ──────── */
  function prefOn(key) {
    try { return localStorage.getItem(key) === "1"; } catch (_) { return false; }
  }
  function setPref(key, on) {
    try {
      if (on) localStorage.setItem(key, "1");
      else localStorage.removeItem(key);
    } catch (_) {}
  }
  function watchingNow() {
    try {
      var w = JSON.parse(localStorage.getItem("vw_watching_now") || "null");
      return w && w.title ? w : null;
    } catch (_) { return null; }
  }

  function patchLocalUser(fields) {
    if (!state || !state.user) return;
    for (var k in fields) {
      if (Object.prototype.hasOwnProperty.call(fields, k)) state.user[k] = fields[k];
    }
    if (pData && pData.user) {
      for (var j in fields) {
        if (Object.prototype.hasOwnProperty.call(fields, j)) pData.user[j] = fields[j];
      }
    }
    save(state, true);
  }

  function saveStatus(status, text) {
    return api("/vc-chat/auth/status", { status: status }, { session: session() })
      .then(function () {
        return api("/vc-chat/auth/statustext", { text: text }, { session: session() });
      })
      .then(function () {
        patchLocalUser({ status: status, customStatus: text });
      });
  }

  // null = never captured; "" is a valid prior status and must still restore.
  function watchingPrev() {
    try { return localStorage.getItem(WATCH_PREV_KEY); } catch (_) { return null; }
  }

  // Only called when the user ticks "also update on Virobox"; the stored
  // custom status is restored when playback clears.
  function restoreWatchingStatus(prev) {
    if (!state || !state.session || prev === null || prev === undefined) return Promise.resolve();
    return api("/vc-chat/auth/statustext", { text: prev }, { session: session() })
      .then(function () {
        try { localStorage.removeItem(WATCH_PREV_KEY); } catch (_) {}
        patchLocalUser({ customStatus: prev });
        refreshHeaderPill();
      });
  }

  function pushWatchingStatus() {
    if (!prefOn(WATCH_PUSH_KEY)) return Promise.resolve();
    var w = watchingNow();
    var prev = watchingPrev();
    if (w && w.title) {
      if (!prefOn(WATCH_PREF_KEY)) return Promise.resolve();
      if (prev === null) {
        var mine = String((mergedUser() && mergedUser().customStatus) || "");
        try { localStorage.setItem(WATCH_PREV_KEY, mine); } catch (_) {}
      }
      return api("/vc-chat/auth/statustext", { text: "Watching " + w.title }, { session: session() })
        .then(function () { patchLocalUser({ customStatus: "Watching " + w.title }); });
    }
    if (prev === null) return Promise.resolve();
    return restoreWatchingStatus(prev);
  }

  // A closed/crashed tab or an old push could leave the ViroBox custom status
  // as "Watching ..." forever; reconcile it on next load when playback isn't
  // actually open.
  function reconcileWatchingStatus() {
    if (!state || !state.session) return;
    var w = watchingNow();
    var prev = watchingPrev();
    if (prev !== null && !w) {
      restoreWatchingStatus(prev).catch(function () {});
      return;
    }
    if (w) return;
    var u = mergedUser();
    var cs = String((u && u.customStatus) || "");
    if (/^Watching\s/.test(cs)) {
      restoreWatchingStatus("").catch(function () {});
    }
  }

  function vcMedia(id) {
    return id ? authBase() + "/vc-media?id=" + encodeURIComponent(String(id)) : "";
  }

  // Bumped after avatar upload/remove so the browser cannot keep painting the
  // old picture from cache at the unchanged vc-avatar URL.
  var mediaStamp = 0;

  // Real path first (vc-avatar by account id), then media id, then old URL
  // fields so pre-profile mocks still render. No fallback=1: a transparent
  // 1x1 would hide the letter/initials fallback instead of erroring.
  function avatarCandidates(u) {
    var out = [];
    if (!u) return out;
    if (u.id) {
      out.push(authBase() + "/vc-avatar?user=" + encodeURIComponent(String(u.id)) +
        (mediaStamp ? "&v=" + mediaStamp : ""));
    }
    if (u.avatarId) {
      var m = vcMedia(u.avatarId);
      if (m && out.indexOf(m) < 0) out.push(m);
    }
    var legacy = userAvatar(u);
    if (legacy && out.indexOf(legacy) < 0) out.push(legacy);
    return out;
  }

  function mergedUser() {
    var base = (state && state.user) || {};
    var over = (pData && pData.user) || {};
    var out = {};
    for (var k in base) if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k];
    for (var j in over) {
      if (!Object.prototype.hasOwnProperty.call(over, j)) continue;
      // /vc-me is the authoritative self status snapshot; profile responses
      // can race the first /sync heartbeat and say offline.
      if ((j === "status" || j === "customStatus") && base[j] !== undefined) continue;
      out[j] = over[j];
    }
    return out;
  }

  function displayNameOf(u) {
    var n = String((u && (u.name || u.displayName)) || "").trim();
    return n || String((u && u.username) || "Viro user");
  }

  function initialsOf(u) {
    var s = u && u.initials ? String(u.initials).trim() : "";
    if (!s) s = String((u && (u.name || u.displayName || u.username)) || "V").trim();
    return (s.charAt(0) || "V").toUpperCase();
  }

  function statusOf(u) {
    var key = u && typeof u.status === "string" ? u.status.trim().toLowerCase() : "";
    if (!key) return null;
    var label = STATUS_LABELS[key] || key.charAt(0).toUpperCase() + key.slice(1);
    var custom = typeof u.customStatus === "string" ? u.customStatus.trim() : "";
    if (custom) label = custom + " · " + label;
    return { key: key, label: label };
  }

  // The profile pill can advertise what the user is watching locally,
  // without touching the stored Virobox custom status unless they opt in.
  function headerStatusOf(u) {
    var base = statusOf(u);
    if (!prefOn(WATCH_PREF_KEY)) return base;
    var w = watchingNow();
    if (!w || !w.title) return base;
    return { key: base ? base.key : "online", label: "Watching " + String(w.title) };
  }

  function memberSinceOf(u) {
    var v = firstValue(u, MEMBER_KEYS);
    if (!v) return "";
    var d;
    if (typeof v === "number") d = new Date(v < 1e12 ? v * 1000 : v);
    else if (/^\d+$/.test(String(v))) {
      var n = Number(v);
      d = new Date(n < 1e12 ? n * 1000 : n);
    } else {
      d = new Date(String(v));
    }
    if (!isFinite(d.getTime())) return String(v).slice(0, 40);
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function itemTitle(it) {
    if (!it) return "";
    if (typeof it.title === "string" && it.title) return it.title;
    if (typeof it.name === "string" && it.name) return it.name;
    var m = it.media;
    if (m) {
      if (typeof m.title === "string") return m.title;
      if (m.title && typeof m.title === "object") return m.title.romaji || m.title.english || m.title.userPreferred || "";
      if (typeof m.name === "string") return m.name;
    }
    return "";
  }

  function anilistLinked() {
    try { return window.vwAniListState ? window.vwAniListState() : null; }
    catch (_) { return null; }
  }

  function watchlistPrivate(u) {
    if (!u) return false;
    var keys = ["watchlistPublic", "publicWatchlist", "isWatchlistPublic", "watchlist_public"];
    for (var i = 0; i < keys.length; i++) {
      if (typeof u[keys[i]] === "boolean") return u[keys[i]] === false;
    }
    return false;
  }

  // Source order: future account endpoint hook, then the normal local list.
  function getWatchlist() {
    try {
      var fn = typeof window.vwAccountWatchlist === "function" ? window.vwAccountWatchlist
        : typeof window.vwlGet === "function" ? window.vwlGet : null;
      if (!fn) return Promise.resolve([]);
      return Promise.resolve(fn()).then(function (v) {
        if (Array.isArray(v)) return v;
        if (v && Array.isArray(v.items)) return v.items;
        return [];
      }, function () { return []; });
    } catch (_) {
      return Promise.resolve([]);
    }
  }

  function login(identifier, password, remember) {
    return api("/vclogin", {
      identifier: identifier,
      password: password,
      remember: !!remember,
    }).then(function (d) {
      sessionTemporary = false;
      save(sessionOf(d));
      offerChatPassword(d.user && d.user.id, password);
      refreshMe(); // login carries a short user; vc-me has email/profile fields
      fetchProfile(true, true);
      return d;
    });
  }

  var pendingRecoveryToken = "";

  function register(username, password, email) {
    return api("/vcregister", {
      username: username,
      password: password,
      email: email,
    }).then(function (d) {
      if (d.recoveryToken) { pendingRecoveryToken = String(d.recoveryToken); tokenFocus = true; }
      sessionTemporary = false;
      if (d.session && d.user) {
        save(sessionOf(d));
        offerChatPassword(d.user.id, password);
        refreshMe(); fetchProfile(true, true);
      }
      return d;
    });
  }

  function signInWithToken(token) {
    return api("/vctoken", { token: token }).then(function (d) {
      // vctoken consumes the token and returns its replacement - show once.
      if (d.recoveryToken) { pendingRecoveryToken = String(d.recoveryToken); tokenFocus = true; }
      sessionTemporary = !!d.temporary;
      save(sessionOf(d));
      refreshMe();
      fetchProfile(true, true);
      return d;
    });
  }

  function requestRecovery(identifier) {
    return api("/vctoken-request", { identifier: identifier });
  }

  // Recovery: emailed code -> recovery token -> temporary session; the new
  // password is set afterwards through vcpassword.
  function recover(code) {
    return api("/vctoken-recover", { code: code }).then(function (d) {
      if (!d || !d.recoveryToken) throw new Error("No recovery token returned.");
      return signInWithToken(d.recoveryToken).then(function () { return d; });
    });
  }

  function changePassword(current, next) {
    var body = { newPassword: next };
    if (current) body.currentPassword = current; // temporary sessions skip it
    return api("/vcpassword", body, { session: session() }).then(function (d) {
      if (d.recoveryToken) { pendingRecoveryToken = String(d.recoveryToken); tokenFocus = true; }
      sessionTemporary = false;
      if (d.session) save({ session: d.session, user: d.user || (state && state.user) || null });
      offerChatPassword(state && state.user && state.user.id, next, current || "");
      if (d.session) fetchProfile(true, true);
      return d;
    }, function (e) {
      if (e && e.status === 401 && /sign in first/i.test(e.message || "")) save(null);
      throw e;
    });
  }

  // Refresh stored user without blocking the popup; 401 = signed out.
  function refreshMe() {
    if (!state || !state.session) return Promise.resolve();
    var s = state.session;
    var stamp = mediaStamp;
    return api("/vc-me", null, { method: "GET", session: s }).then(function (d) {
      if (!d || !d.user || !state || state.session !== s || stamp !== mediaStamp) return;
      var wasTemporary = sessionTemporary;
      if (typeof d.user.temporary === "boolean") sessionTemporary = d.user.temporary;
      if (JSON.stringify(state.user || null) === JSON.stringify(d.user) && wasTemporary === sessionTemporary) return;
      save({ session: s, user: d.user }, true); // store quietly, keep typed input
      repaintIfIdle();
    }, function (e) {
      if (e && e.status === 401 && state && state.session === s) save(null);
      else showNetPopup(e, refreshMe);
    });
  }

  function repaintIfIdle() {
    var a = document.activeElement;
    var inSheet = !!(a && overlay && overlay.contains(a));
    var inPage = !!(a && settingsEl && settingsEl.contains(a));
    var editing = !!((inSheet || inPage) && a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
    if (editing) return;
    if (settingsPageIsOpen()) renderSettingsPage();
    if (overlay && overlay.classList.contains("vws-open")) render();
  }

  // Public profile: paint stored vc-me data first, then repaint with this.
  // 404 = no profile row yet (pre-avatar accounts), not an error state.
  function fetchProfile(force, quiet) {
    if (!state || !state.session) return Promise.resolve();
    if (profileBusy || (pData && !force) || (pDataFailed && !force)) return Promise.resolve();
    if (force && pDataFailed && Date.now() - profileFailAt < 15000) return Promise.resolve();
    var s = state.session;
    var stamp = mediaStamp;
    profileBusy = true;
    return api("/vc-profile?user=", null, { method: "GET", session: s }).then(function (d) {
      profileBusy = false;
      if (!d || !d.user || !state || state.session !== s || stamp !== mediaStamp) return;
      pData = d;
      pDataFailed = false;
      profileFailAt = 0;
      profileCacheWrite(String((d.user && (d.user.id || d.user.username)) || (state.user && (state.user.id || state.user.username)) || ""), d);
      applyRail();
      if (!quiet) repaintIfIdle();
    }, function (e) {
      profileBusy = false;
      pDataFailed = true; // keep the vc-me paint and avatar-by-id attempt
      profileFailAt = Date.now();
      // 404 = no profile row yet; never an error state. Network failures do
      // get the connection popup. Explicit Retry bypasses the cooldown.
      if (!e || e.status !== 404) showNetPopup(e, function () { profileFailAt = 0; fetchProfile(true); });
    });
  }

  function logout() {
    var s = session();
    if (s) {
      // Best effort: revoke the server session, never block local logout.
      try { api("/vclogout", {}, { session: s }).catch(function () {}); } catch (_) {}
    }
    stopPresence();
    save(null);
  }

  window.vwAccount = {
    session: session,
    user: user,
    base: authBase,
    setChatUnlockHandler: setChatUnlockHandler,
    avatarUrl: function () {
      var c = avatarCandidates(mergedUser());
      return c[0] || "";
    },
    login: login,
    register: register,
    logout: logout,
    requestRecovery: requestRecovery,
    recover: recover,
    signInWithToken: signInWithToken,
    changePassword: changePassword,
    open: openPopup,
    close: closePopup,
    openSettings: openSettingsPage,
  };

  // Merged into viroApiHeaders only when content.js ACCOUNT_UPGRADE is true.
  window.vwAccountAuthHeader = function () {
    return state && state.session ? { Authorization: "Bearer " + state.session } : {};
  };

  /* ─────────────────────────────── rail label ─────────────────────────────── */

  var railName = "";

  // Viro avatar wins over AniList while signed in (Account rail is Viro-first).
  // On sign-out only our own image is cleared; anilist.js restores its label
  // and avatar on the vw-account-changed event.
  function applyRail() {
    var label = document.getElementById("railAniListLabel");
    var icon = document.getElementById("railAniListIcon");
    var btn = document.getElementById("railAniListBtn");
    var u = state && state.session ? mergedUser() : null;
    if (!u) {
      if (icon) {
        var mine = icon.querySelector ? icon.querySelector('img.rail-avatar[data-vwa="1"]') : null;
        if (mine) icon.textContent = "◍";
      }
      if (label && railName && label.textContent === railName) label.textContent = "Account";
      railName = "";
      return;
    }
    var name = String(u.username || "Viro user");
    railName = name;
    if (label) label.textContent = name;
    if (icon) {
      var cands = avatarCandidates(u);
      var fallback = initialsOf(u);
      icon.textContent = fallback;
      if (cands.length) {
        var img = document.createElement("img");
        img.className = "rail-avatar";
        img.alt = "";
        img.loading = "eager";
        img.referrerPolicy = "no-referrer";
        img.setAttribute("data-vwa", "1");
        var shown = false;
        function showRailImg() {
          if (shown) return;
          shown = true;
          icon.textContent = "";
          icon.appendChild(img);
        }
        var ci = 0;
        img.addEventListener("load", showRailImg);
        img.addEventListener("error", function () {
          if (ci < cands.length) { img.src = cands[ci++]; return; }
        });
        img.src = cands[ci++];
        if (img.complete && img.naturalWidth > 0) showRailImg();
      }
    }
    if (btn) btn.title = "Viro account - " + name;
  }

  /* ────────────────────────────────── UI ─────────────────────────────────── */

  var overlay = null;
  var tab = "login";      // login | register
  var pane = "";          // "" | "recover"
  var sheetTab = "overview"; // overview | watchlist | settings
  var tokenFocus = false;
  var busy = false;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function mkInput(type, placeholder, autocomplete) {
    var i = el("input", "vwa-input");
    i.type = type;
    if (placeholder) i.placeholder = placeholder;
    if (autocomplete) i.autocomplete = autocomplete;
    i.spellcheck = false;
    return i;
  }

  function field(labelText, input) {
    var lab = el("label", "vwa-field");
    lab.appendChild(el("span", "vwa-label", labelText));
    lab.appendChild(input);
    return lab;
  }

  function statusLine() { return el("div", "vwa-status"); }

  function setStatus(node, msg, kind) {
    node.textContent = msg || "";
    node.className = "vwa-status" + (kind ? " " + kind : "");
  }

  function actionButton(text, primary) {
    var b = el("button", "app-sidebar-import-btn" + (primary ? " vwa-primary" : ""), text);
    b.type = "button";
    return b;
  }

  /* ── connection popup (network failures only, never 401/404) ──────────── */
  var netPopup = null;
  var netRetry = null;
  var netEsc = null;

  function showNetPopup(err, retry) {
    if (!err || !err.net) return;
    if (netPopup) return; // one at a time; Retry handles the rest
    injectStyle();
    netRetry = typeof retry === "function" ? retry : null;
    netPopup = el("div", "vwnet-overlay");
    netPopup.innerHTML =
      '<div class="vwnet-card" role="alertdialog" aria-modal="true" aria-labelledby="vwnetTitle">' +
      '<div class="vwnet-icon">!</div>' +
      '<h3 id="vwnetTitle">Could not reach virobox.cc</h3>' +
      '<p>The connection may be blocked by internet or DNS settings. Check your connection or DNS, then retry.</p>' +
      '<div class="vwnet-actions">' +
      '<button type="button" class="app-sidebar-import-btn vwnet-retry">Retry</button>' +
      '<button type="button" class="vwa-link vwnet-close">Not now</button>' +
      "</div></div>";
    document.body.appendChild(netPopup);
    netPopup.querySelector(".vwnet-close").addEventListener("click", closeNetPopup);
    netPopup.querySelector(".vwnet-retry").addEventListener("click", function () {
      var fn = netRetry;
      closeNetPopup();
      if (fn) { try { fn(); } catch (_) {} }
    });
    netPopup.addEventListener("mousedown", function (e) {
      if (e.target === netPopup) closeNetPopup();
    });
    netEsc = function (e) { if (e.key === "Escape") closeNetPopup(); };
    document.addEventListener("keydown", netEsc);
  }

  function closeNetPopup() {
    if (netEsc) { document.removeEventListener("keydown", netEsc); netEsc = null; }
    if (netPopup && netPopup.parentNode) netPopup.parentNode.removeChild(netPopup);
    netPopup = null;
    netRetry = null;
  }

  // Runs one async action with busy guards and status feedback.
  function run(btns, status, btnText, work) {
    if (busy) return;
    busy = true;
    var disabled = [];
    for (var i = 0; i < btns.length; i++) {
      if (btns[i]) { disabled.push([btns[i], btns[i].textContent]); btns[i].disabled = true; }
    }
    if (btnText) btns[0].textContent = btnText;
    setStatus(status, "Working...");
    work().then(function () {
      busy = false;
      for (var j = 0; j < disabled.length; j++) {
        disabled[j][0].disabled = false;
        disabled[j][0].textContent = disabled[j][1];
      }
    }, function (e) {
      busy = false;
      for (var k = 0; k < disabled.length; k++) disabled[k][0].disabled = false;
      if (btnText) btns[0].textContent = disabled.length ? disabled[0][1] : btnText;
      setStatus(status, (e && e.message) || "Something went wrong.", "err");
    });
  }

  function onEnter(inputs, fn) {
    for (var i = 0; i < inputs.length; i++) {
      inputs[i].addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); fn(); }
      });
    }
  }

  function ensureOverlay() {
    if (overlay) return overlay;
    injectStyle();
    overlay = el("div", "vws-overlay");
    overlay.id = "vwaOverlay";
    overlay.setAttribute("aria-hidden", "true");
    overlay.innerHTML =
      '<div class="vws-modal vwa-modal" role="dialog" aria-modal="true" aria-label="Viro account">' +
        '<div class="vws-header">' +
          '<span class="vwa-logo"><img src="https://i.ibb.co/HfcvRBMD/virowatch-discord-icon-512.png" alt=""></span>' +
          '<div><div class="vws-title">Viro account</div>' +
          '<div class="vws-sub">Watchlist identity</div></div>' +
          '<button type="button" class="vws-close" id="vwaClose" aria-label="Close">×</button>' +
        '</div>' +
        '<div class="vws-body" id="vwaBody"></div>' +
      '</div>';
    document.body.appendChild(overlay);
    overlay.addEventListener("mousedown", function (e) {
      if (e.target === overlay) closePopup();
    });
    overlay.querySelector("#vwaClose").addEventListener("click", closePopup);
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && overlay.classList.contains("vws-open")) closePopup();
    });
    return overlay;
  }

  function openPopup() {
    if (overlay && overlay.classList.contains("vws-open")) return; // keep typed input
    ensureOverlay();
    render();
    overlay.classList.add("vws-open");
    overlay.setAttribute("aria-hidden", "false");
    if (window.vwSettingsClose) window.vwSettingsClose(); // one popup at a time
    if (window.vwAniListClose) window.vwAniListClose();
    refreshMe(); // background; never blocks the popup
    fetchProfile(true); // refresh avatar/banner/about; 404 keeps vc-me paint
  }

  function closePopup() {
    if (!overlay) return;
    overlay.classList.remove("vws-open");
    try {
      var ae = document.activeElement;
      if (ae && overlay.contains(ae) && ae.blur) ae.blur();
    } catch (_) {}
    overlay.setAttribute("aria-hidden", "true");
  }

  function renderTabs(body, active) {
    var row = el("div", "vwa-tabs");
    [["login", "Log in"], ["register", "Register"]].forEach(function (t) {
      var b = el("button", "vwa-tab" + (active === t[0] ? " on" : ""), t[1]);
      b.type = "button";
      b.setAttribute("aria-pressed", active === t[0] ? "true" : "false");
      b.addEventListener("click", function () {
        if (busy || tab === t[0]) return;
        tab = t[0];
        render();
      });
      row.appendChild(b);
    });
    body.appendChild(row);
  }

  function render() {
    if (!overlay) return;
    var modal = overlay.querySelector(".vws-modal");
    if (modal) modal.classList.toggle("vwa-wide", !!(state && state.session));
    var body = overlay.querySelector("#vwaBody");
    if (!body) return;
    body.innerHTML = "";
    if (state && state.session) renderSignedIn(body);
    else if (pane === "recover") renderRecovery(body);
    else {
      renderTabs(body, tab);
      if (tab === "register") renderRegister(body);
      else renderLogin(body);
    }
  }

  function aniLink(body) {
    var link = el("button", "vwa-link", "AniList sync");
    link.type = "button";
    link.addEventListener("click", function () {
      if (!window.vwAniListOpen) return;
      closePopup();
      window.vwAniListOpen();
    });
    body.appendChild(link);
  }

  function renderLogin(body) {
    var idf = mkInput("text", "Username or email", "username");
    var pwd = mkInput("password", "Password", "current-password");
    var remember = el("input");
    remember.type = "checkbox";
    remember.checked = true;
    var remRow = el("label", "vwa-check");
    remRow.appendChild(remember);
    remRow.appendChild(el("span", null, "Remember me on this device"));

    body.appendChild(field("Username or email", idf));
    body.appendChild(field("Password", pwd));
    body.appendChild(remRow);

    var btn = actionButton("Log in", true);
    var status = statusLine();
    body.appendChild(btn);
    body.appendChild(status);

    var forgot = el("button", "vwa-link", "Forgot password?");
    forgot.type = "button";
    forgot.addEventListener("click", function () {
      if (!busy) { pane = "recover"; render(); }
    });
    body.appendChild(forgot);

    var codeBox = el("details", "vwa-details");
    codeBox.appendChild(el("summary", null, "Have a recovery code?"));
    var code = mkInput("text", "Paste the recovery code", "one-time-code");
    var codeBtn = actionButton("Sign in with code", true);
    codeBox.appendChild(code);
    codeBox.appendChild(codeBtn);
    body.appendChild(codeBox);
    aniLink(body);

    function submit() {
      var id = idf.value.trim(), pw = pwd.value;
      if (!id || !pw) { setStatus(status, "Enter your username and password.", "err"); return; }
      run([btn], status, "Logging in...", function () {
        return login(id, pw, remember.checked).then(function () { return null; });
      });
    }

    btn.addEventListener("click", submit);
    onEnter([idf, pwd], submit);
    codeBtn.addEventListener("click", function () {
      var v = code.value.trim();
      if (!v) { setStatus(status, "Paste the recovery code first.", "err"); return; }
      run([codeBtn], status, "Signing in...", function () {
        return signInWithToken(v).then(function () { return null; });
      });
    });
  }

  function renderRegister(body) {
    var uname = mkInput("text", "3-24 characters", "username");
    var email = mkInput("email", "you@example.com", "email");
    var pwd = mkInput("password", "Password", "new-password");

    body.appendChild(field("Username", uname));
    body.appendChild(field("Email", email));
    body.appendChild(field("Password", pwd));
    body.appendChild(el("div", "anilist-hint",
      "Username: 3-24 characters, letters, numbers, . _ - · Password: 8-512 characters. " +
      "After registering you get a recovery token. Save it - it is the only way back in if you forget your password."));

    var btn = actionButton("Create account", true);
    var status = statusLine();
    body.appendChild(btn);
    body.appendChild(status);
    aniLink(body);

    function submit() {
      var u = uname.value.trim(), e = email.value.trim(), p = pwd.value;
      if (!/^[A-Za-z0-9_.-]{3,24}$/.test(u)) {
        setStatus(status, "Username must be 3-24 characters: letters, numbers, . _ -", "err");
        return;
      }
      if (p.length < 8 || p.length > 512) {
        setStatus(status, "Password must be 8-512 characters.", "err");
        return;
      }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) {
        setStatus(status, "Enter a valid email address.", "err");
        return;
      }
      run([btn], status, "Creating...", function () {
        return register(u, p, e).then(function (d) {
          if (!d.session) {
            setStatus(status, d.recoveryToken ?
              "Account created. Save this recovery token: " + d.recoveryToken :
              "Account created - now log in.", "ok");
          }
          return null;
        });
      });
    }

    btn.addEventListener("click", submit);
    onEnter([uname, email, pwd], submit);
  }

  function renderRecovery(body) {
    var back = el("button", "vwa-link", "< Back to log in");
    back.type = "button";
    back.addEventListener("click", function () {
      if (!busy) { pane = ""; render(); }
    });
    body.appendChild(back);

    body.appendChild(el("div", "anilist-hint",
      "Enter your username or email and we send a recovery code. Paste the code below to sign in, then set a new password."));

    var idf = mkInput("text", "Username or email", "username");
    body.appendChild(field("Username or email", idf));
    var sendBtn = actionButton("Email me a recovery code", true);
    var status = statusLine();
    body.appendChild(sendBtn);
    body.appendChild(status);

    body.appendChild(el("div", "vwa-sep"));

    var code = mkInput("text", "Paste the recovery code", "one-time-code");
    body.appendChild(field("Recovery code", code));
    var recoverBtn = actionButton("Recover account", true);
    body.appendChild(recoverBtn);

    sendBtn.addEventListener("click", function () {
      var id = idf.value.trim();
      if (!id) { setStatus(status, "Enter your username or email first.", "err"); return; }
      run([sendBtn], status, "Sending...", function () {
        return requestRecovery(id).then(function () {
          setStatus(status, "Recovery code sent - check the email on the account.", "ok");
          return null;
        });
      });
    });

    function doRecover() {
      var c = code.value.trim();
      if (!c) { setStatus(status, "Paste the recovery code first.", "err"); return; }
      run([recoverBtn], status, "Recovering...", function () {
        return recover(c).then(function () { return null; });
      });
    }
    recoverBtn.addEventListener("click", doRecover);
    onEnter([code], doRecover);
  }

  function mountAvatar(box, u) {
    var fallback = initialsOf(u);
    var cands = avatarCandidates(u);
    box.textContent = fallback;
    if (!cands.length) return;
    var img = document.createElement("img");
    img.alt = "";
    img.loading = "eager";
    img.referrerPolicy = "no-referrer";
    var shown = false;
    function showImg() {
      if (shown) return;
      shown = true;
      box.textContent = "";
      box.appendChild(img);
    }
    var i = 0;
    img.addEventListener("load", showImg);
    img.addEventListener("error", function () {
      if (i < cands.length) { img.src = cands[i++]; return; }
    });
    img.src = cands[i++];
    if (img.complete && img.naturalWidth > 0) showImg();
  }

  function mountBanner(cover, u) {
    var p = pData && pData.profile ? pData.profile : null;
    var bannerId = (p && p.bannerId) || u.bannerId;
    var src = bannerId ? vcMedia(bannerId) : userBanner(u);
    if (src) {
      var img = document.createElement("img");
      img.className = "vwa-cover-img";
      img.src = src;
      img.alt = "";
      img.loading = "eager";
      img.decoding = "async";
      img.setAttribute("fetchpriority", "high");
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", function () { img.remove(); });
      cover.appendChild(img);
    }
    var layers = p && Array.isArray(p.layers) ? p.layers : [];
    layers.forEach(function (l) {
      if (!l || !l.mediaId) return;
      // shortcut: virobox layer preset animations are not ported; blend and
      // opacity are enough for the static profile sheet.
      var d = document.createElement("div");
      d.className = "vwa-cover-layer";
      d.style.mixBlendMode = /^[a-z-]+$/i.test(String(l.blend || "")) ? String(l.blend) : "normal";
      var op = Number(l.opacity);
      d.style.opacity = String(isFinite(op) ? Math.max(0, Math.min(1, op)) : 1);
      d.style.backgroundImage = 'url("' + vcMedia(l.mediaId) + '")';
      cover.appendChild(d);
    });
    cover.appendChild(el("div", "vwa-cover-shade"));
  }

  function sheetHeader(sheet, u) {
    var cover = el("div", "vwa-cover");
    mountBanner(cover, u);

    var actions = el("div", "vwa-top-actions");
    var edit = el("button", "vwa-edit", "Edit profile");
    edit.type = "button";
    edit.title = "Edit your profile in Settings";
    edit.addEventListener("click", function () {
      if (busy) return;
      openSettingsPage("profile");
    });
    actions.appendChild(edit);
    var x = el("button", "vwa-x", "×");
    x.type = "button";
    x.setAttribute("aria-label", "Close");
    x.addEventListener("click", closePopup);
    actions.appendChild(x);
    cover.appendChild(actions);
    sheet.appendChild(cover);

    // The head sits outside the cover so the avatar can hang over the banner
    // edge without being clipped by the cover's overflow.
    var head = el("div", "vwa-head");
    var av = el("div", "vwa-big-avatar");
    mountAvatar(av, u);
    head.appendChild(av);

    var txt = el("div", "vwa-headtext");
    txt.appendChild(el("div", "vwa-name", displayNameOf(u)));
    var handle = "@" + String(u.username || "");
    if (u.pronouns) handle += " · " + String(u.pronouns);
    txt.appendChild(el("div", "vwa-handle", handle));
    var st = headerStatusOf(u);
    if (st) {
      var pill = el("div", "vwa-statuspill");
      pill.appendChild(el("span", "vwa-dot " + st.key));
      pill.appendChild(el("span", null, st.label));
      txt.appendChild(pill);
    }
    if (sessionTemporary) txt.appendChild(el("div", "vwa-muted", "Recovery session"));
    head.appendChild(txt);
    sheet.appendChild(head);
  }

  function sheetTabs(sheet) {
    var row = el("div", "vwa-sheet-tabs");
    [["overview", "Overview"], ["watchlist", "Watchlist"], ["settings", "Settings"]].forEach(function (t) {
      var b = el("button", "vwa-sheet-tab" + (sheetTab === t[0] ? " on" : ""), t[1]);
      b.type = "button";
      b.setAttribute("aria-pressed", sheetTab === t[0] ? "true" : "false");
      b.addEventListener("click", function () {
        if (busy || sheetTab === t[0]) return;
        if (t[0] === "settings") {
          openSettingsPage("account");
          return;
        }
        sheetTab = t[0];
        render();
        var body = overlay.querySelector(".vws-body");
        if (body) body.scrollTop = 0;
      });
      row.appendChild(b);
    });
    sheet.appendChild(row);
  }

  function card(titleText, extra) {
    var c = el("div", "vwa-card");
    if (titleText) {
      var h = el("div", "vwa-card-head");
      h.appendChild(el("div", "vwa-card-title", titleText));
      if (extra) h.appendChild(extra);
      c.appendChild(h);
    }
    return c;
  }

  function watchTile(it) {
    var tile = el("div", "vwa-tile vwa-tile-click");
    tile.setAttribute("role", "button");
    tile.tabIndex = 0;
    var src = mediaUrl(firstValue(it, POSTER_KEYS));
    if (src) {
      var img = document.createElement("img");
      img.src = src;
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", function () { img.remove(); });
      tile.appendChild(img);
    } else {
      tile.appendChild(el("div", "vwa-poster-empty"));
    }
    var title = itemTitle(it);
    tile.appendChild(el("div", "vwa-watch-cap", title || "Untitled"));
    if (title) tile.title = title;
    tile.addEventListener("click", function () { openProfileItemInfo(it); });
    tile.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openProfileItemInfo(it); }
    });
    return tile;
  }

  function profileTypeOf(it) {
    if (it && (it.cat === "anime" || /^ANI_/.test(String(it.key || "")))) return "anime";
    if (it && (it.cat === "shows" || /^VDT_/.test(String(it.key || "")))) return "tv";
    return "movies";
  }

  function profileWlFmtDate(s) {
    if (!s) return "";
    var d = new Date(String(s) + "T12:00:00");
    if (isNaN(d.getTime())) return String(s);
    return d.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
  }

  function profileWlDatesLine(it) {
    var bits = [];
    var a = profileWlFmtDate(it && it.startedAt);
    var b = profileWlFmtDate(it && it.completedAt);
    if (a) bits.push("Started " + a);
    if (b) bits.push("Finished " + b);
    return bits.join(" · ");
  }

  function profileWlProgress(it) {
    var p = it && it.progress;
    if (!p || !(Number(p.dur_s) > 0) || p.pos_s == null) return 0;
    var frac = Math.max(0, Math.min(1, Number(p.pos_s) / Number(p.dur_s)));
    var total = Number(p.total_eps) || 1;
    if (total > 1 && p.ep != null) return ((Number(p.ep) + frac) / total) * 100;
    return frac * 100;
  }

  function playWatchlistItem(it) {
    if (!it) return;
    var key = String(it.key || "");
    var aniId = it.aniId || (/^ANI_(\d+)$/.exec(key) || [])[1];
    if (aniId && typeof window.openAnikotoById === "function") {
      window.openAnikotoById(aniId);
      return;
    }
    if (/^VD[MT]_/.test(key) && typeof window.openVidnestById === "function") {
      window.openVidnestById(key);
      return;
    }
    if (typeof window.viroPlay === "function") window.viroPlay(it.cat, key);
  }

  function openProfileItemInfo(it) {
    if (!it || !it.key) return;
    var fallback = function () {
      if (/^VD[MT]_/.test(String(it.key)) && window.vwOpenTmdbDetail) {
        return window.vwOpenTmdbDetail(it.key, itemTitle(it));
      }
      playWatchlistItem(it);
      return Promise.resolve(false);
    };
    if (typeof window.vwOpenWatchlistDetail === "function") {
      Promise.resolve(window.vwOpenWatchlistDetail(it, function () { playWatchlistItem(it); }))
        .then(function (ok) { if (!ok) fallback(); })
        .catch(function () { fallback(); });
      return;
    }
    fallback();
  }

  function watchCard() {
    var extra = el("div", "vwa-card-extra");
    var count = el("span", "vwa-count", "");
    extra.appendChild(count);
    var see = el("button", "vwa-seeall", "See all");
    see.type = "button";
    see.addEventListener("click", function () {
      if (busy) return;
      sheetTab = "watchlist";
      render();
    });
    extra.appendChild(see);

    var c = card("My watchlist", extra);
    var box = el("div", "vwa-preview");
    box.appendChild(el("div", "anilist-hint", "Loading watchlist..."));
    c.appendChild(box);
    getWatchlist().then(function (items) {
      if (!box.isConnected) return; // stale render
      box.innerHTML = "";
      if (!items.length) {
        box.appendChild(el("span", "anilist-hint", "Nothing here yet"));
        return;
      }
      count.textContent = items.length + (items.length === 1 ? " title" : " titles");
      items.slice(0, 12).forEach(function (it) { box.appendChild(watchTile(it)); });
    });
    return c;
  }

  function accountCard(u) {
    var c = card("Account details");
    function row(k, v) {
      if (!v) return;
      var r = el("div", "vwa-row");
      r.appendChild(el("span", "vwa-row-k", k));
      r.appendChild(el("span", "vwa-row-v", v));
      c.appendChild(r);
    }
    row("Username", String(u.username || ""));
    var email = typeof u.email === "string" ? u.email.trim() : "";
    var verified = u.emailVerified === true ? " · Verified" : u.emailVerified === false ? " · Not verified" : "";
    if (email) {
      var er = el("div", "vwa-row");
      er.appendChild(el("span", "vwa-row-k", "Email"));
      var ev = el("span", "vwa-row-v vwa-email");
      var addr = el("span", "vwa-email-addr", maskEmail(email));
      ev.appendChild(addr);
      if (verified) ev.appendChild(el("span", "vwa-email-badge", verified));
      var toggle = el("button", "vwa-eye", "Show");
      toggle.type = "button";
      toggle.setAttribute("aria-label", "Show full email address");
      var full = false;
      toggle.addEventListener("click", function () {
        full = !full;
        addr.textContent = full ? email : maskEmail(email);
        toggle.textContent = full ? "Hide" : "Show";
        toggle.setAttribute("aria-label", full ? "Hide full email address" : "Show full email address");
      });
      ev.appendChild(toggle);
      er.appendChild(ev);
      c.appendChild(er);
    } else if (typeof u.emailVerified === "boolean") {
      row("Email", u.emailVerified ? "Verified" : "Not verified");
    }
    row("Member since", memberSinceOf(u));

    var out = actionButton("Log out");
    out.classList.add("vwa-logout");
    out.addEventListener("click", function () { logout(); });
    c.appendChild(out);
    return c;
  }

  function renderOverview(box, u) {
    var grid = el("div", "vwa-grid");
    var left = el("div", "vwa-col");
    var about = typeof u.about === "string" ? u.about.trim() : "";
    if (about) {
      var ac = card("About me");
      ac.appendChild(el("div", "vwa-card-text", about));
      left.appendChild(ac);
    }
    left.appendChild(watchCard());
    var right = el("div", "vwa-col");
    right.appendChild(accountCard(u));
    grid.appendChild(left);
    grid.appendChild(right);
    box.appendChild(grid);
  }

  var currentWatchItems = [];
  var profileWlType = "all";
  var profileWlQuery = "";

  function profileWlStars(rating) {
    var n = Number(rating) || 0;
    if (n <= 0) return null;
    var wrap = el("span", "vwa-wl-rate");
    wrap.appendChild(document.createTextNode("★ " + n.toFixed(1)));
    return wrap;
  }

  function buildProfileWlCard(it) {
    var cardEl = el("button", "vwa-wl-card");
    cardEl.type = "button";
    cardEl.title = itemTitle(it) || "Untitled";
    var poster = el("div", "vwa-wl-poster");
    var src = mediaUrl(firstValue(it, POSTER_KEYS));
    if (src) {
      var img = document.createElement("img");
      img.src = src;
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", function () {
        img.remove();
        if (!poster.querySelector(".vwa-poster-empty")) poster.appendChild(el("div", "vwa-poster-empty"));
      });
      poster.appendChild(img);
    } else {
      poster.appendChild(el("div", "vwa-poster-empty"));
    }
    var kind = profileTypeOf(it);
    poster.appendChild(el("span", "vwa-wl-type", kind === "anime" ? "Anime" : kind === "tv" ? "TV" : "Movie"));
    cardEl.appendChild(poster);
    var info = el("div", "vwa-wl-info");
    info.appendChild(el("div", "vwa-wl-title", itemTitle(it) || "Untitled"));
    var stars = profileWlStars(it.rating);
    if (stars) info.appendChild(stars);
    var dates = profileWlDatesLine(it);
    if (dates) info.appendChild(el("div", "vwa-wl-dates", dates));
    var pct = profileWlProgress(it);
    if (pct > 0) {
      var bar = el("div", "vwa-wl-bar");
      var fill = document.createElement("i");
      fill.style.width = Math.max(2, Math.round(pct)) + "%";
      bar.appendChild(fill);
      info.appendChild(bar);
    }
    cardEl.appendChild(info);
    cardEl.addEventListener("click", function () { openProfileItemInfo(it); });
    return cardEl;
  }

  function renderWatchlistTab(box, u) {
    var countBadge = el("span", "vwa-count", "");
    var c = card("Watchlist", countBadge);
    if (watchlistPrivate(u)) c.appendChild(el("div", "vwa-muted", "Only you can see this"));
    var wb = el("div", "vwa-watch-body");
    wb.appendChild(el("div", "anilist-hint", "Loading watchlist..."));
    c.appendChild(wb);
    box.appendChild(c);
    getWatchlist().then(function (items) {
      if (!wb.isConnected) return;
      currentWatchItems = items;
      wb.innerHTML = "";
      if (!items.length) {
        countBadge.textContent = "0 titles";
        wb.appendChild(el("div", "vwa-wl-empty", "Nothing here yet — add titles from the watchlist page and they will show up here."));
        return;
      }
      countBadge.textContent = items.length + (items.length === 1 ? " title" : " titles");
      var tools = el("div", "vwa-wl-tools");
      var searchWrap = el("div", "vwa-wl-search-wrap");
      var ico = el("span", "vwa-wl-search-ico");
      ico.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>';
      var search = document.createElement("input");
      search.className = "vwa-wl-search";
      search.type = "text";
      search.placeholder = "Search watchlist…";
      search.value = profileWlQuery;
      search.autocomplete = "off";
      search.spellcheck = false;
      search.setAttribute("aria-label", "Search watchlist");
      var clear = el("button", "vwa-wl-search-clear", "×");
      clear.type = "button";
      clear.title = "Clear search";
      clear.setAttribute("aria-label", "Clear search");
      clear.style.display = profileWlQuery ? "" : "none";
      searchWrap.appendChild(ico);
      searchWrap.appendChild(search);
      searchWrap.appendChild(clear);
      tools.appendChild(searchWrap);
      var seg = el("div", "vwa-seg vwa-wl-seg");
      seg.setAttribute("role", "group");
      seg.setAttribute("aria-label", "Filter watchlist by type");
      [["all", "All"], ["anime", "Anime"], ["movies", "Movies"], ["tv", "TV Shows"]].forEach(function (pair) {
        var b = el("button", "vwa-seg-opt" + (profileWlType === pair[0] ? " on" : ""), pair[1]);
        b.type = "button";
        b.dataset.type = pair[0];
        b.setAttribute("aria-pressed", profileWlType === pair[0] ? "true" : "false");
        b.addEventListener("click", function () {
          profileWlType = pair[0];
          seg.querySelectorAll(".vwa-seg-opt").forEach(function (x) {
            var on = x === b;
            x.classList.toggle("on", on);
            x.setAttribute("aria-pressed", on ? "true" : "false");
          });
          draw();
        });
        seg.appendChild(b);
      });
      tools.appendChild(seg);
      wb.appendChild(tools);
      var metaLine = el("div", "vwa-wl-meta", "");
      wb.appendChild(metaLine);
      var grid = el("div", "vwa-wl-grid");
      wb.appendChild(grid);

      function draw() {
        var q = profileWlQuery.trim().toLowerCase();
        var list = items.filter(function (it) {
          if (profileWlType !== "all" && profileTypeOf(it) !== profileWlType) return false;
          if (!q) return true;
          var hay = (itemTitle(it) + " " + String(it.key || "")).toLowerCase();
          return hay.indexOf(q) !== -1;
        });
        metaLine.textContent = list.length === items.length
          ? "Showing all " + items.length + " " + (items.length === 1 ? "title" : "titles")
          : "Showing " + list.length + " of " + items.length + " titles";
        grid.innerHTML = "";
        if (!list.length) {
          var empty = el("div", "vwa-wl-empty");
          empty.appendChild(el("b", null, "No matching titles"));
          empty.appendChild(document.createTextNode("Try a different search or filter."));
          grid.appendChild(empty);
          return;
        }
        list.forEach(function (it) { grid.appendChild(buildProfileWlCard(it)); });
      }

      search.addEventListener("input", function () {
        profileWlQuery = search.value;
        clear.style.display = profileWlQuery ? "" : "none";
        draw();
      });
      clear.addEventListener("click", function () {
        profileWlQuery = "";
        search.value = "";
        clear.style.display = "none";
        draw();
        search.focus();
      });
      draw();
    });
  }

  function setBlock(title, hint) {
    var b = el("section", "vwa-setblock");
    if (title) {
      var h = el("div", "vwa-sethead");
      h.appendChild(el("h3", "vwa-set-title", title));
      if (hint) h.appendChild(el("div", "vwa-set-hint", hint));
      b.appendChild(h);
    }
    return b;
  }

  // virobox settings language: title/description on the left, control right.
  function setRow(parent, label, hint, control) {
    var r = el("div", "vwa-setrow");
    var l = el("div", "vwa-setlabel");
    l.appendChild(el("div", "vwa-setname", label));
    if (hint) l.appendChild(el("div", "vwa-sethint", hint));
    r.appendChild(l);
    if (control) r.appendChild(control);
    parent.appendChild(r);
    return r;
  }

  function mountPreview(box, urls, fallbackText) {
    box.innerHTML = "";
    box.textContent = fallbackText || "";
    var list = (urls || []).filter(Boolean);
    if (!list.length) return;
    var img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    var i = 0;
    img.addEventListener("error", function () {
      if (i < list.length) { img.src = list[i++]; return; }
      img.remove();
      box.textContent = fallbackText || "";
    });
    img.src = list[i++];
    box.textContent = "";
    box.appendChild(img);
  }

  function bannerCandidates(u) {
    var out = [];
    var p = pData && pData.profile ? pData.profile : null;
    var id = (p && p.bannerId) || (u && u.bannerId);
    if (id) out.push(vcMedia(id));
    var legacy = userBanner(u);
    if (legacy && out.indexOf(legacy) < 0) out.push(legacy);
    return out;
  }

  function liveSetStatus(kind, msg, ok) {
    var sel = '[data-vwa-setstatus="' + kind + '"]';
    var n = (overlay && overlay.querySelector(sel)) ||
      (settingsEl && settingsEl.querySelector(sel));
    if (n) setStatus(n, msg, ok ? "ok" : "err");
  }

  function refreshHeaderPill() {
    if (!overlay) return;
    var pill = overlay.querySelector(".vwa-statuspill");
    var st = headerStatusOf(mergedUser());
    if (!pill || !st) return;
    var dot = pill.querySelector(".vwa-dot");
    var label = pill.querySelector("span:last-child");
    if (dot) dot.className = "vwa-dot " + st.key;
    if (label) label.textContent = st.label;
  }

  function recoveryBlock() {
    if (!pendingRecoveryToken) return null;
    var b = setBlock("Recovery token", "Shown once. Save it before you close this page.");
    b.id = "vwsSecRecovery";
    b.setAttribute("data-vws-owned", "1");
    var tb = el("div", "vwa-token");
    tb.appendChild(el("div", "vwa-label", "Recovery token - save it now"));
    tb.appendChild(el("code", "vwa-token-code", pendingRecoveryToken));
    tb.appendChild(el("div", "anilist-hint",
      "Shown once. Without it and without your password the account cannot be recovered."));
    var savedBtn = actionButton("I saved it");
    savedBtn.addEventListener("click", function () {
      pendingRecoveryToken = "";
      tokenFocus = false;
      refreshSettingsView();
    });
    tb.appendChild(savedBtn);
    b.appendChild(tb);
    return b;
  }

  function renderSettingsCards(box) {
    var u = mergedUser();

    /* ── Profile ─────────────────────────────────────────────────────── */
    var pb = setBlock("Public profile", "Pictures and details shown on your Viro profile.");
    pb.id = "vwsSecProfile";
    pb.classList.add("vwa-profile-edit");
    var picStatus = statusLine();
    picStatus.setAttribute("data-vwa-setstatus", "pics");

    var avPrev = el("span", "vwa-setpic vwa-setpic-av");
    mountAvatar(avPrev, u);
    var avRow = setRow(pb, "Avatar", "Square photo, shown on your profile.", avPrev);
    avRow.classList.add("vw-prof-pic", "vw-prof-avatar");
    var avCtl = el("div", "vwa-picctl");
    var avFile = document.createElement("input");
    avFile.type = "file";
    avFile.accept = "image/*";
    avFile.className = "vwa-file";
    avFile.setAttribute("aria-label", "Choose an avatar");
    avCtl.appendChild(avFile);
    var avUp = el("button", "vwa-mini", "Upload");
    avUp.type = "button";
    avUp.title = "Upload an avatar";
    avUp.addEventListener("click", function () { avFile.click(); });
    avCtl.appendChild(avUp);
    var avRemove = el("button", "vwa-mini", "Remove");
    avRemove.type = "button";
    avCtl.appendChild(avRemove);
    avRow.appendChild(avCtl);

    var bnPrev = el("span", "vwa-setpic vwa-setpic-bn");
    mountPreview(bnPrev, bannerCandidates(u), "No banner");
    var bnRow = setRow(pb, "Banner", "Wide image behind your avatar.", bnPrev);
    bnRow.classList.add("vw-prof-pic", "vw-prof-banner");
    var bnCtl = el("div", "vwa-picctl");
    var bnFile = document.createElement("input");
    bnFile.type = "file";
    bnFile.accept = "image/*";
    bnFile.className = "vwa-file";
    bnFile.setAttribute("aria-label", "Choose a banner");
    bnCtl.appendChild(bnFile);
    var bnUp = el("button", "vwa-mini", "Upload");
    bnUp.type = "button";
    bnUp.title = "Upload a banner";
    bnUp.addEventListener("click", function () { bnFile.click(); });
    bnCtl.appendChild(bnUp);
    var bnRemove = el("button", "vwa-mini", "Remove");
    bnRemove.type = "button";
    bnCtl.appendChild(bnRemove);
    bnRow.appendChild(bnCtl);

    function refreshPics() {
      mountAvatar(avPrev, mergedUser());
      mountPreview(bnPrev, bannerCandidates(mergedUser()), "No banner");
    }

    function afterMediaChange(msg) {
      mediaStamp++;
      pData = null;
      pDataFailed = false;
      refreshMe().then(function () { return fetchProfile(true, true); }).then(function () {
        refreshPics();
        setStatus(picStatus, msg, "ok");
      }, function (e) {
        setStatus(picStatus, (e && e.message) || "Picture did not save.", "err");
        showNetPopup(e, refreshPics);
      });
    }

    // Local preview shows the picked file immediately; the upload starts at
    // once. shortcut: virobox has a drag/zoom cropper, this build skips it.
    // Upgrade if users want framing control.
    function previewPicked(kind, file) {
      var url = URL.createObjectURL(file);
      var img = document.createElement("img");
      img.alt = "";
      img.onload = function () { URL.revokeObjectURL(url); };
      img.src = url;
      if (kind === "avatar") {
        avPrev.textContent = "";
        avPrev.appendChild(img);
      } else {
        bnPrev.textContent = "";
        bnPrev.appendChild(img);
      }
    }

    function uploadPic(kind, input) {
      if (busy) return;
      var file = input.files && input.files[0];
      if (!file) return;
      previewPicked(kind, file);
      run([], picStatus, "", function () {
        return uploadMedia(kind, file).then(function () {
          input.value = "";
          afterMediaChange(kind === "avatar" ? "Avatar updated." : "Banner updated.");
          return null;
        }, function (e) {
          refreshPics();
          showNetPopup(e, function () { uploadPic(kind, input); });
          throw e;
        });
      });
    }

    function removePic(kind) {
      run([], picStatus, "", function () {
        return vcJson("/media/clear", { kind: kind }).then(function () {
          afterMediaChange(kind === "avatar" ? "Avatar removed." : "Banner removed.");
          return null;
        }, function (e) {
          showNetPopup(e, function () { removePic(kind); });
          throw e;
        });
      });
    }

    avFile.addEventListener("change", function () { uploadPic("avatar", avFile); });
    bnFile.addEventListener("change", function () { uploadPic("banner", bnFile); });
    avRemove.addEventListener("click", function () { removePic("avatar"); });
    bnRemove.addEventListener("click", function () { removePic("banner"); });
    pb.appendChild(picStatus);

    var uname = mkInput("text", "Username", "username");
    uname.value = String(u.username || "");
    uname.maxLength = 40;
    var unameBtn = el("button", "app-sidebar-import-btn vwa-mini-btn", "Save name");
    unameBtn.type = "button";
    var unameCtl = el("div", "vwa-inline");
    unameCtl.appendChild(uname);
    unameCtl.appendChild(unameBtn);
    var unameRow = setRow(pb, "Username", "Also your login. Taken names are refused.", unameCtl);
    unameRow.classList.add("vw-prof-field", "vw-prof-username");

    function saveNameFn() {
      var name = uname.value.trim();
      if (!name) { setStatus(profStatus, "Enter a username.", "err"); return; }
      run([unameBtn], profStatus, "Saving...", function () {
        return vcJson("/auth/username", { username: name }).then(function () {
          patchLocalUser({ username: name });
          refreshSettingsView();
          liveSetStatus("profile", "Username saved.", true);
          return null;
        }, function (e) {
          showNetPopup(e, saveNameFn);
          throw e;
        });
      });
    }
    unameBtn.addEventListener("click", saveNameFn);

    var pronouns = mkInput("text", "e.g. she/her", "off");
    pronouns.value = String(u.pronouns || "");
    pronouns.maxLength = 40;
    var pronounsRow = setRow(pb, "Pronouns", "One short line.", pronouns);
    pronounsRow.classList.add("vw-prof-field", "vw-prof-pronouns");

    var about = document.createElement("textarea");
    about.className = "vwa-input vwa-textarea";
    about.rows = 4;
    about.maxLength = 300;
    about.placeholder = "Tell people a little about yourself…";
    about.value = String(u.about || "");
    var aboutRow = setRow(pb, "About me", "Plain text · ", about);
    aboutRow.classList.add("vwa-setrow-stack", "vw-prof-field", "vw-prof-about");
    var aboutCount = el("span", "vwa-about-count", "");
    var aboutHint = aboutRow.querySelector(".vwa-sethint");
    if (aboutHint) aboutHint.appendChild(aboutCount);
    function updateAboutCount() { aboutCount.textContent = about.value.length + " / 300"; }
    about.addEventListener("input", updateAboutCount);
    updateAboutCount();

    var profStatus = statusLine();
    profStatus.setAttribute("data-vwa-setstatus", "profile");
    var saveDetails = actionButton("Save profile");
    var detailsRow = el("div", "vwa-setactions");
    detailsRow.appendChild(saveDetails);
    pb.appendChild(detailsRow);
    pb.appendChild(profStatus);

    function saveDetailsFn() {
      var name = uname.value.trim();
      var pr = pronouns.value.trim();
      var ab = about.value;
      if (!name) { setStatus(profStatus, "Enter a username.", "err"); return; }
      run([saveDetails], profStatus, "Saving...", function () {
        return vcJson("/auth/username", { username: name }).then(function (r) {
          return vcJson("/auth/about", { about: ab });
        }).then(function () {
          return vcJson("/auth/pronouns", { pronouns: pr });
        }).then(function () {
          patchLocalUser({ username: name, about: ab, pronouns: pr });
          refreshSettingsView();
          liveSetStatus("profile", "Profile saved.", true);
          return null;
        }, function (e) {
          showNetPopup(e, saveDetailsFn);
          throw e;
        });
      });
    }
    saveDetails.addEventListener("click", saveDetailsFn);

    var fallback = el("div", "vwa-setnote");
    fallback.appendChild(document.createTextNode("Prefer the full editor? "));
    var fallbackLink = document.createElement("a");
    fallbackLink.className = "vwa-inline-link";
    fallbackLink.href = "https://virobox.cc/";
    fallbackLink.target = "_blank";
    fallbackLink.rel = "noopener noreferrer";
    fallbackLink.textContent = "Open virobox.cc";
    fallback.appendChild(fallbackLink);
    pb.appendChild(fallback);
    box.appendChild(pb);

    /* ── Status ──────────────────────────────────────────────────────── */
    var sb = setBlock("Presence & custom status", "Shown next to your name and on your Viro profile.");
    sb.id = "vwsSecStatus";
    var picked = String(u.status || "online").toLowerCase();
    if (STATUS_KEYS.indexOf(picked) < 0) picked = "online";
    var seg = el("div", "vwa-seg");
    STATUS_KEYS.forEach(function (key) {
      var b = el("button", "vwa-seg-opt" + (key === picked ? " on" : ""), STATUS_LABELS[key]);
      b.type = "button";
      b.setAttribute("aria-pressed", key === picked ? "true" : "false");
      b.addEventListener("click", function () {
        picked = key;
        seg.querySelectorAll(".vwa-seg-opt").forEach(function (x) {
          var on = x === b;
          x.classList.toggle("on", on);
          x.setAttribute("aria-pressed", on ? "true" : "false");
        });
      });
      seg.appendChild(b);
    });
    setRow(sb, "Presence", "Shown next to your name.", seg);

    var cst = mkInput("text", "Set a custom status...", "off");
    cst.value = String(u.customStatus || "");
    cst.maxLength = 128;
    setRow(sb, "Custom status", "Up to 128 characters.", cst);

    var showWatch = el("input");
    showWatch.type = "checkbox";
    showWatch.className = "vws-switch";
    showWatch.checked = prefOn(WATCH_PREF_KEY);
    var showWatchRow = el("label", "vwa-setcheck");
    var showWatchCopy = el("span", "vwa-setcopy");
    showWatchCopy.appendChild(el("span", "vwa-setcheck-title", "Show what I'm watching"));
    showWatchCopy.appendChild(el("span", "vwa-setcheck-hint", "Appear on your profile while a title is open."));
    showWatchRow.appendChild(showWatchCopy);
    showWatchRow.appendChild(showWatch);
    sb.appendChild(showWatchRow);

    var pushWatch = el("input");
    pushWatch.type = "checkbox";
    pushWatch.className = "vws-switch";
    pushWatch.checked = prefOn(WATCH_PUSH_KEY);
    pushWatch.disabled = !showWatch.checked;
    var pushWatchRow = el("label", "vwa-setcheck" + (showWatch.checked ? "" : " disabled"));
    var pushWatchCopy = el("span", "vwa-setcopy");
    pushWatchCopy.appendChild(el("span", "vwa-setcheck-title", "Also update on ViroBox"));
    pushWatchCopy.appendChild(el("span", "vwa-setcheck-hint", "Keep your ViroBox presence in step."));
    pushWatchRow.appendChild(pushWatchCopy);
    pushWatchRow.appendChild(pushWatch);
    sb.appendChild(pushWatchRow);

    var stStatus = statusLine();
    stStatus.setAttribute("data-vwa-setstatus", "status");
    var saveStatusBtn = actionButton("Save status");
    var statusRow = el("div", "vwa-setactions");
    statusRow.appendChild(saveStatusBtn);
    sb.appendChild(statusRow);
    sb.appendChild(stStatus);

    function saveStatusFn() {
      var text = cst.value.trim();
      run([saveStatusBtn], stStatus, "Saving...", function () {
        return saveStatus(picked, text).then(function () {
          // While watching with the Virobox push on, the transient "Watching"
          // text stays on top; remember this as the text to restore after.
          if (prefOn(WATCH_PUSH_KEY) && watchingNow()) {
            try { localStorage.setItem(WATCH_PREV_KEY, text); } catch (_) {}
            pushWatchingStatus().catch(function (e) { showNetPopup(e, pushWatchingStatus); });
          }
          refreshHeaderPill();
          setStatus(stStatus, "Status saved.", "ok");
          return null;
        }, function (e) {
          showNetPopup(e, saveStatusFn);
          throw e;
        });
      });
    }
    saveStatusBtn.addEventListener("click", saveStatusFn);

    showWatch.addEventListener("change", function () {
      setPref(WATCH_PREF_KEY, showWatch.checked);
      pushWatch.disabled = !showWatch.checked;
      pushWatchRow.classList.toggle("disabled", !showWatch.checked);
      refreshHeaderPill();
      if (!showWatch.checked) {
        var prev = watchingPrev();
        try { localStorage.removeItem(WATCH_PREV_KEY); } catch (_) {}
        if (prev !== null && prefOn(WATCH_PUSH_KEY)) {
          api("/vc-chat/auth/statustext", { text: prev }, { session: session() })
            .then(function () { patchLocalUser({ customStatus: prev }); refreshHeaderPill(); })
            .catch(function (e) { showNetPopup(e, function () {}); });
        }
      } else if (pushWatch.checked) {
        pushWatchingStatus().catch(function (e) { showNetPopup(e, pushWatchingStatus); });
      }
    });
    pushWatch.addEventListener("change", function () {
      setPref(WATCH_PUSH_KEY, pushWatch.checked);
      if (pushWatch.checked) {
        if (watchingNow()) {
          try { localStorage.setItem(WATCH_PREV_KEY, String(mergedUser().customStatus || "")); } catch (_) {}
          pushWatchingStatus().catch(function (e) { showNetPopup(e, pushWatchingStatus); });
        }
      } else {
        var prev = watchingPrev();
        try { localStorage.removeItem(WATCH_PREV_KEY); } catch (_) {}
        if (prev !== null) {
          api("/vc-chat/auth/statustext", { text: prev }, { session: session() })
            .then(function () { patchLocalUser({ customStatus: prev }); refreshHeaderPill(); })
            .catch(function (e) { showNetPopup(e, function () {}); });
        }
      }
    });
    box.appendChild(sb);

    /* ── Security (texts/flows unchanged) ────────────────────────────── */
    var secb = setBlock("Password", "Use at least 8 characters. Your recovery token stays tied to this account.");
    secb.id = "vwsSecSecurity";
    if (sessionTemporary) {
      secb.appendChild(el("div", "anilist-hint",
        "Recovery session - set a new password now. This session expires in 30 minutes."));
    }
    var cur = null;
    var next = mkInput("password", "New password", "new-password");
    if (!sessionTemporary) {
      cur = mkInput("password", "Current password", "current-password");
      setRow(secb, "Current password", "", cur);
    }
    setRow(secb, "New password", "8 characters minimum.", next);
    var pwBtn = actionButton(sessionTemporary ? "Set new password" : "Change password");
    var status = statusLine();
    status.setAttribute("data-vwa-setstatus", "password");
    var pwRow = el("div", "vwa-setactions");
    pwRow.appendChild(pwBtn);
    secb.appendChild(pwRow);
    secb.appendChild(status);

    function doChange() {
      var c = cur ? cur.value : "";
      var n = next.value;
      if (cur && !c) {
        setStatus(status, "Enter your current password.", "err");
        return;
      }
      if (n.length < 8 || n.length > 512) {
        setStatus(status, "Password must be 8-512 characters.", "err");
        return;
      }
      run([pwBtn], status, "Saving...", function () {
        return changePassword(c, n).then(function () {
          // save() inside changePassword re-renders Settings; confirm on the
          // live status node, not the detached one from this render.
          liveSetStatus("password", "Password changed.", true);
          return null;
        });
      });
    }
    pwBtn.addEventListener("click", doChange);
    onEnter(cur ? [cur, next] : [next], doChange);

    box.appendChild(secb);
  }

  function aniSyncAge(ts) {
    if (!ts) return "Not synced yet";
    var diff = Math.max(0, Date.now() - ts);
    var min = Math.floor(diff / 60000);
    if (min < 1) return "just now";
    if (min < 60) return min + (min === 1 ? " minute ago" : " minutes ago");
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + (hr === 1 ? " hour ago" : " hours ago");
    return new Date(ts).toLocaleDateString();
  }

  function importsBlock() {
    var ic = document.createElement("section");
    ic.className = "vwa-setblock vw-conn-card";
    ic.id = "vwsSecImports";
    ic.setAttribute("data-vws-owned", "1");
    var head = el("div", "vwa-sethead");
    head.appendChild(el("h3", "vwa-set-title", "AniList"));
    head.appendChild(el("div", "vwa-set-hint", "Two-way sync for your anime watchlist."));
    ic.appendChild(head);
    var body = el("div", "vw-conn-body");
    ic.appendChild(body);

    var st = anilistLinked();
    if (st) {
      var main = el("div", "vw-conn-main");
      var av = el("span", "vw-conn-avatar");
      if (st.avatar) {
        var avImg = document.createElement("img");
        avImg.src = st.avatar;
        avImg.alt = "";
        avImg.addEventListener("error", function () { avImg.remove(); av.textContent = "A"; });
        av.appendChild(avImg);
      } else av.textContent = "A";
      main.appendChild(av);
      var copy = el("div", "vw-conn-copy");
      var nr = el("div", "vw-conn-name-row");
      nr.appendChild(el("span", "vw-conn-name", String(st.name || "AniList user")));
      nr.appendChild(el("span", "vw-conn-pill on", "Connected"));
      copy.appendChild(nr);
      copy.appendChild(el("div", "vw-conn-sub", "AniList account linked to Virowatch."));
      main.appendChild(copy);
      var actions = el("div", "vw-conn-actions");
      var syncBtn = el("button", "app-sidebar-import-btn vw-conn-btn", "Sync now");
      syncBtn.type = "button";
      syncBtn.addEventListener("click", function () {
        if (!window.vwAniListSync) return;
        syncBtn.disabled = true;
        syncBtn.textContent = "Syncing…";
        Promise.resolve(window.vwAniListSync()).catch(function () {}).then(function () {
          if (syncBtn.isConnected) {
            syncBtn.disabled = false;
            syncBtn.textContent = "Sync now";
          }
        });
      });
      actions.appendChild(syncBtn);
      var outBtn = el("button", "app-sidebar-import-btn vw-conn-btn vw-conn-out", "Disconnect");
      outBtn.type = "button";
      outBtn.addEventListener("click", function () {
        if (window.vwAniListLogout) window.vwAniListLogout();
      });
      actions.appendChild(outBtn);
      main.appendChild(actions);
      body.appendChild(main);
      body.appendChild(el("div", "vw-conn-desc",
        "Changes sync both ways. AniList additions, progress and status updates pull into Virowatch, while additions, status changes and removals in Virowatch push back to AniList automatically."));
      var last = 0;
      try { last = parseInt(localStorage.getItem("vw_anilist_last_sync") || "0", 10) || 0; } catch (_) {}
      var syncLine = el("div", "vw-sync-line", "Last synced " + aniSyncAge(last));
      syncLine.id = "vwAniLastSync";
      body.appendChild(syncLine);
      return ic;
    }

    var dmain = el("div", "vw-conn-main");
    var dav = el("span", "vw-conn-avatar is-off", "A");
    dmain.appendChild(dav);
    var dcopy = el("div", "vw-conn-copy");
    var dnr = el("div", "vw-conn-name-row");
    dnr.appendChild(el("span", "vw-conn-name", "AniList"));
    dnr.appendChild(el("span", "vw-conn-pill", "Not connected"));
    dcopy.appendChild(dnr);
    dcopy.appendChild(el("div", "vw-conn-sub", "Connect once to pull your existing AniList anime list. After that it stays in sync both ways."));
    dmain.appendChild(dcopy);
    var dactions = el("div", "vw-conn-actions");
    var connectBtn = el("button", "app-sidebar-import-btn vws-primary-btn", "Connect AniList");
    connectBtn.type = "button";
    dactions.appendChild(connectBtn);
    dmain.appendChild(dactions);
    body.appendChild(dmain);

    var box = el("div", "vw-connect-box");
    box.hidden = true;
    box.appendChild(el("div", "vw-connect-line", "1. Authorize Virowatch on AniList, then copy the code AniList shows."));
    var go = document.createElement("a");
    go.className = "app-sidebar-import-btn vw-conn-btn vw-conn-open";
    go.href = "https://anilist.co/api/v2/oauth/authorize?response_type=token&client_id=45267";
    go.target = "_blank";
    go.rel = "noopener";
    go.textContent = "Continue with AniList ↗";
    var goRow = el("div", "vw-connect-actions");
    goRow.appendChild(go);
    box.appendChild(goRow);
    box.appendChild(el("div", "vw-connect-line", "2. Paste the code here."));
    var code = document.createElement("input");
    code.className = "vwa-input vw-connect-code";
    code.type = "text";
    code.placeholder = "Paste AniList code…";
    code.autocomplete = "off";
    code.spellcheck = false;
    var confirm = el("button", "app-sidebar-import-btn vws-primary-btn", "Connect");
    confirm.type = "button";
    var inputRow = el("div", "vw-connect-actions");
    inputRow.appendChild(code);
    inputRow.appendChild(confirm);
    box.appendChild(inputRow);
    var status = el("div", "vw-conn-status", "");
    box.appendChild(status);
    box.appendChild(el("div", "vw-connect-note",
      "Only anime entries sync with AniList. Movies and TV stay in your ViroBox watchlist."));
    body.appendChild(box);
    body.appendChild(el("div", "vw-conn-desc",
      "Only anime entries sync with AniList. Movies and TV stay in your ViroBox watchlist."));

    connectBtn.addEventListener("click", function () {
      box.hidden = false;
      connectBtn.hidden = true;
      code.focus();
    });
    confirm.addEventListener("click", function () {
      if (!window.vwAniListConnectWithCode) {
        status.textContent = "AniList connect is not available right now.";
        return;
      }
      var val = code.value.trim();
      if (!val) { status.textContent = "Paste the AniList code from step 1 first."; code.focus(); return; }
      confirm.disabled = true;
      confirm.textContent = "Connecting…";
      status.textContent = "Checking code with AniList…";
      Promise.resolve(window.vwAniListConnectWithCode(val)).then(function (res) {
        if (res && res.ok) {
          status.textContent = "Connected. Syncing your list both ways…";
          return;
        }
        confirm.disabled = false;
        confirm.textContent = "Connect";
        status.textContent = (res && res.message) || "That code did not work — copy it again from AniList.";
      }, function (e) {
        confirm.disabled = false;
        confirm.textContent = "Connect";
        status.textContent = (e && e.message) || "Could not connect to AniList.";
      });
    });
    code.addEventListener("keydown", function (e) { if (e.key === "Enter") confirm.click(); });
    return ic;
  }

  function sessionBlock() {
    var b = setBlock("Session");
    b.id = "vwsSecSession";
    b.setAttribute("data-vws-owned", "1");
    var out = actionButton("Log out");
    out.classList.add("vwa-logout");
    out.addEventListener("click", function () { logout(); });
    var outRow = el("div", "vwa-setrow vwa-setrow-end");
    outRow.appendChild(el("div", "vwa-setlabel"));
    outRow.firstChild.appendChild(el("div", "vwa-setname", "Log out"));
    outRow.firstChild.appendChild(el("div", "vwa-sethint", "Ends this session on this device."));
    outRow.appendChild(out);
    b.appendChild(outRow);
    return b;
  }

  /* ── Full-page settings: Virobox layout (sidebar + cards) ─────────────
     #vwSettings markup lives in index.html; it is restructured here once
     and reordered on every open. Existing ids, controls and listeners stay
     intact (nodes are moved, never recreated). */
  var settingsEl = null;
  var settingsBuilt = false;
  var settingsLanding = "";
  var settingsSite = {};
  var settingsNavActive = "";

  var SETTINGS_NAV = [
    ["account", "My Account", "account", "email login logout identity"],
    ["profile", "Profile", "account", "username about pronouns avatar banner"],
    ["status", "Status", "account", "presence custom status"],
    ["security", "Security", "account", "password recovery"],
    ["imports", "Connections", "account", "anilist anime sync linked account"],
    ["appearance", "Appearance", "app", "theme dark light css content tags badges labels"],
    ["playback", "Playback", "app", "click open title"],
    ["watchlist", "Watchlist", "app", "saved titles export import"],
    ["history", "Watch history", "app", "episodes resume"],
    ["api", "Anime API", "app", "anikoto cloudflare source"],
    ["live", "Live sports", "app", "pitsport home live bar"],
    ["continue", "Continue watching", "app", "rail resume"],
    ["experimental", "Experimental", "app", "features"],
    ["tv", "TV mode", "app", "remote navigation console"],
    ["links", "Links", "app", "discord refresh help support"],
    ["legal", "Legal & contact", "app", "terms privacy takedown contact dmca"],
  ];
  var SETTINGS_META = {
    account: ["My Account", "Manage your Viro account and sign-in."],
    profile: ["Profile", "Edit how you appear on your Viro profile."],
    status: ["Status", "Presence and custom status shown on your profile."],
    security: ["Security", "Password and account protection."],
    appearance: ["Appearance", "Pick a theme and fine-tune how Virowatch looks."],
    playback: ["Playback", "Choose what happens when you open a title."],
    imports: ["Connections", "Sync your anime watchlist with AniList."],
    watchlist: ["Watchlist", "Summary of titles saved to your Viro account."],
    history: ["Watch history", "Episodes you've watched, ready to resume."],
    api: ["Anime API", "Choose which source anime episodes load from."],
    live: ["Live sports", "Control PitSport and the Home live bar."],
    continue: ["Continue watching", "Tune the Continue watching rail and auto-resume."],
    experimental: ["Experimental", "Optional features that are still being tested."],
    tv: ["TV mode", "Remote navigation for TV and console layouts."],
    links: ["Links", "Community, support and refresh tools."],
    legal: ["Legal & contact", "Terms of service, takedowns and how to reach us."],
  };
  var SETTINGS_ICONS = {
    account: '<circle cx="12" cy="8" r="3.2"/><path d="M5 20a7 7 0 0 1 14 0"/>',
    profile: '<rect x="4" y="5" width="16" height="14" rx="2.5"/><circle cx="9" cy="11" r="2"/><path d="M6.5 16c.8-1.4 4.2-1.4 5 0"/><path d="M14 10h3M14 14h3"/>',
    status: '<path d="M4 13h3l2-5 4 9 2-4h5"/>',
    security: '<path d="M12 3l7 3v5c0 4.4-2.8 8-7 10-4.2-2-7-5.6-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/>',
    appearance: '<circle cx="12" cy="12" r="8"/><circle cx="9" cy="10" r="1"/><circle cx="14.5" cy="9" r="1"/><circle cx="15" cy="14" r="1"/><circle cx="9.5" cy="15" r="1"/>',
    playback: '<polygon points="8,5 19,12 8,19"/>',
    imports: '<path d="M10 14a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L12 6.3"/><path d="M14 10a4 4 0 0 0-5.7 0L5.5 12.8a4 4 0 0 0 5.7 5.7L12 17.7"/>',
    watchlist: '<path d="M6 4h12v16l-6-4-6 4V4z"/>',
    history: '<path d="M4 5h16v14H4z"/><path d="M8 9h8M8 13h6"/>',
    api: '<path d="M8 7a4 4 0 0 1 8 0v3H8V7z"/><rect x="5" y="10" width="14" height="8" rx="2"/><path d="M9 14h.01M15 14h.01"/>',
    live: '<circle cx="12" cy="12" r="2.5"/><path d="M7.5 7.5a6.4 6.4 0 0 0 0 9M16.5 7.5a6.4 6.4 0 0 1 0 9M4.5 4.5a10.6 10.6 0 0 0 0 15M19.5 4.5a10.6 10.6 0 0 1 0 15"/>',
    continue: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    experimental: '<path d="M9 4h6"/><path d="M10 4v5l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V4"/><path d="M8.5 15h7"/>',
    tv: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M8 21h8M12 18v3"/>',
    links: '<path d="M10 14a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L12 6.3"/><path d="M14 10a4 4 0 0 0-5.7 0L5.5 12.8a4 4 0 0 0 5.7 5.7L12 17.7"/>',
    legal: '<path d="M12 3v18"/><path d="M5 7h14"/><path d="M5 7l-2.5 6a3 3 0 0 0 5 0L5 7z"/><path d="M19 7l-2.5 6a3 3 0 0 0 5 0L19 7z"/><path d="M8 21h8"/>',
  };
  var settingsNavQuery = "";

  function settingsNavIcon(key) {
    var s = el("span", "vws-nav-ico");
    s.setAttribute("aria-hidden", "true");
    s.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + (SETTINGS_ICONS[key] || SETTINGS_ICONS.account) + "</svg>";
    return s;
  }

  function filterSettingsNav() {
    var list = document.getElementById("vwSettingsPageLinks");
    if (!list) return;
    var q = settingsNavQuery;
    var shown = 0;
    Array.prototype.forEach.call(list.querySelectorAll(".vws-navgroup"), function (g) {
      var any = false;
      Array.prototype.forEach.call(g.querySelectorAll(".vws-navlink"), function (b) {
        var label = ((b.textContent || "") + " " + (b.getAttribute("data-alias") || "")).toLowerCase();
        var match = !q || label.indexOf(q) !== -1;
        b.hidden = !match;
        if (match) { any = true; shown++; }
      });
      g.hidden = !any;
    });
    var empty = list.querySelector(".vws-nav-empty");
    if (!shown) {
      if (!empty) {
        empty = el("div", "vws-nav-empty", "No settings match that search.");
        list.appendChild(empty);
      }
    } else if (empty && empty.parentNode) {
      empty.parentNode.removeChild(empty);
    }
  }

  function settingsSectionId(key) {
    return "vwsSec" + key.charAt(0).toUpperCase() + key.slice(1);
  }

  function settingsSectionNode(key) {
    return settingsSite[key] || document.getElementById(settingsSectionId(key));
  }

  function settingsPageIsOpen() {
    return !!(settingsEl && settingsEl.classList.contains("vws-open"));
  }

  function cleanHeading(node, text) {
    var h = node && node.querySelector(".app-sidebar-theme-label");
    if (h) h.textContent = text;
  }

  var aniAutoBusy = false;
  function autoSyncAniList() {
    if (aniAutoBusy) return;
    if (!anilistLinked() || typeof window.vwAniListSync !== "function") return;
    var last = 0;
    try { last = parseInt(localStorage.getItem("vw_anilist_last_sync") || "0", 10) || 0; } catch (_) {}
    if (last && Date.now() - last < 5 * 60 * 1000) return;
    aniAutoBusy = true;
    Promise.resolve().then(function () { return window.vwAniListSync(); })
      .catch(function () {}).then(function () { aniAutoBusy = false; });
  }

  function addStaticHead(node, title, hint) {
    if (!node || node.getAttribute("data-vw-head") === "1") return;
    node.setAttribute("data-vw-head", "1");
    var head = el("div", "vwa-sethead vw-static-head");
    head.appendChild(el("h3", "vwa-set-title", title));
    if (hint) head.appendChild(el("div", "vwa-set-hint", hint));
    node.insertBefore(head, node.firstChild);
  }

  function compactLegalSections(node) {
    if (!node || node.getAttribute("data-vw-legal-compact") === "1") return;
    var old = node.querySelector(".vw-tos");
    if (!old) return;
    var items = Array.prototype.slice.call(old.querySelectorAll(".vw-tos-item")).map(function (it) {
      return {
        num: (it.querySelector(".vw-tos-num") || {}).textContent || "",
        title: (it.querySelector("h4") || {}).textContent || "",
        text: (it.querySelector("p") || {}).textContent || "",
      };
    });
    var foot = ((old.querySelector(".vw-tos-foot") || {}).textContent || "").trim();
    var discord = old.querySelector(".vw-tos-link");
    var discordHref = discord ? discord.getAttribute("href") : "https://discord.gg/6Dp792s53D";
    node.innerHTML = "";
    node.setAttribute("data-vw-legal-compact", "1");

    var meta = el("div", "vw-legal-meta");
    var m1 = el("span");
    m1.appendChild(el("b", null, "Terms of service"));
    m1.appendChild(document.createTextNode(" · Last updated 18 December 2026"));
    meta.appendChild(m1);
    meta.appendChild(el("span", null, "Using Virowatch means you accept these terms."));
    node.appendChild(meta);

    var grid = el("div", "vw-legal-contact-grid");
    var c1 = el("div", "vw-legal-contact-card");
    c1.appendChild(el("div", "vw-legal-kicker", "Takedown & legal"));
    c1.appendChild(el("div", "vw-legal-contact-title", "Contact the operator"));
    c1.appendChild(el("div", "vw-legal-contact-text", "Include the title and a link to the content in question. We respond as soon as possible."));
    var c1a = el("div", "vw-legal-contact-actions");
    var mail = document.createElement("a");
    mail.className = "app-sidebar-import-btn vw-legal-btn";
    mail.href = "mailto:Virowatch19@inbox.lv?subject=Takedown%20request";
    mail.textContent = "Virowatch19@inbox.lv";
    var copy = document.createElement("button");
    copy.type = "button";
    copy.id = "vwCopyLegalMail";
    copy.className = "app-sidebar-import-btn vw-legal-btn";
    copy.textContent = "Copy";
    c1a.appendChild(mail);
    c1a.appendChild(copy);
    c1.appendChild(c1a);
    grid.appendChild(c1);

    var c2 = el("div", "vw-legal-contact-card");
    c2.appendChild(el("div", "vw-legal-kicker", "Community"));
    c2.appendChild(el("div", "vw-legal-contact-title", "Viro Discord"));
    c2.appendChild(el("div", "vw-legal-contact-text", "Community, support and Viro updates live on the Viro Discord server."));
    var c2a = el("div", "vw-legal-contact-actions");
    var disc = document.createElement("a");
    disc.className = "app-sidebar-import-btn vw-legal-btn";
    disc.href = discordHref;
    disc.target = "_blank";
    disc.rel = "noopener";
    disc.textContent = "Open Viro Discord ↗";
    c2a.appendChild(disc);
    c2.appendChild(c2a);
    grid.appendChild(c2);
    node.appendChild(grid);

    var list = el("div", "vw-legal-list");
    items.forEach(function (it, i) {
      var d = document.createElement("details");
      d.className = "vw-legal-item";
      if (i === 0) d.open = true;
      var sum = document.createElement("summary");
      sum.appendChild(el("span", "vw-legal-num", it.num));
      sum.appendChild(el("span", "vw-legal-title", it.title));
      sum.appendChild(el("span", "vw-legal-chev"));
      d.appendChild(sum);
      d.appendChild(el("div", "vw-legal-body", it.text));
      list.appendChild(d);
    });
    node.appendChild(list);
    if (foot) node.appendChild(el("p", "vw-legal-foot", foot));
  }

  function prepareSiteSections(body) {
    var nodes = Array.prototype.slice.call(body.children);
    var appearance = null;
    var custom = null;
    var keyed = {};

    nodes.forEach(function (n) {
      if (!n.classList) return;
      var key = "";
      if (n.id === "vwl-section" || n.classList.contains("app-sidebar-custom-section")) key = "watchlist";
      else if (n.querySelector("#sgGrid")) key = "appearance";
      else if (n.querySelector("#app-custom-css-file")) key = "custom";
      else if (n.querySelector("#vwApiList")) key = "api";
      else if (n.querySelector("#pitsportAutoToggle")) key = "live";
      else if (n.querySelector("#cwCountInput")) key = "continue";
      else if (n.querySelector("#epGridToggle")) key = "experimental";
      else if (n.querySelector("#tvModeToggle")) key = "tv";
      else if (n.querySelector("#vwHistOpenBtn")) key = "history";
      else if (n.classList.contains("vws-legal") || n.querySelector('a[href^="mailto:"]')) key = "legal";
      else if (n.querySelector('a[href*="discord.gg"]')) key = "links";
      if (!key) return;
      if (key === "custom") { custom = n; return; }
      keyed[key] = n;
    });

    appearance = keyed.appearance;

    // The screengrab's Appearance card owns the CSS import too.
    if (appearance && custom) {
      while (custom.firstChild) appearance.appendChild(custom.firstChild);
      if (custom.parentNode) custom.parentNode.removeChild(custom);
      var sub = appearance.querySelectorAll(".app-sidebar-theme-label");
      if (sub.length > 1) sub[sub.length - 1].classList.add("vws-subhead");
    }

    var names = {
      appearance: "Appearance",
      watchlist: "Watchlist",
      api: "Anime API",
      live: "Live sports",
      continue: "Continue watching",
      experimental: "Experimental",
      tv: "TV mode",
      links: "Links",
      legal: "Legal & contact",
      history: "Watch history",
    };
    Object.keys(keyed).forEach(function (key) {
      var n = keyed[key];
      if (!n) return;
      n.classList.add("vws-site-card");
      n.setAttribute("data-vws-site", key);
      if (names[key]) cleanHeading(n, names[key]);
      // Keep watchlist.js's own #vwl-section id; it uses it as its init guard.
      if (!n.id) n.id = settingsSectionId(key);
      settingsSite[key] = n;
    });
    if (settingsSite.appearance) {
      addStaticHead(settingsSite.appearance, "Themes", "Pick a theme and fine-tune how Virowatch looks.");
      var row = el("label", "vws-toggle-row");
      var text = el("span", "vws-toggle-text");
      text.appendChild(el("span", "vws-toggle-title", "Content tags"));
      text.appendChild(el("span", "vws-toggle-sub", "Show labels like Anime, Movie, TV and Darts on cards."));
      var tags = el("input", "vws-switch");
      tags.type = "checkbox";
      tags.id = "contentTagsToggle";
      tags.checked = document.documentElement.hasAttribute("data-content-tags");
      tags.onchange = function () {
        document.documentElement.toggleAttribute("data-content-tags", tags.checked);
        try { localStorage.setItem("vw_content_tags", tags.checked ? "1" : "0"); } catch (_) {}
      };
      row.append(text, tags);
      settingsSite.appearance.prepend(row);
    }
    if (settingsSite.api) {
      var apiHint = settingsSite.api.querySelector(".vws-api-hint");
      var apiHintText = apiHint ? apiHint.textContent.trim() : "";
      if (apiHint) apiHint.remove();
      addStaticHead(settingsSite.api, "Anime API",
        apiHintText || "Choose which source anime episodes load from by default. You can still switch per episode in the player.");
    }
    if (settingsSite.live) {
      addStaticHead(settingsSite.live, "Live sports & Home live bar",
        "Control PitSport and the live strip at the top of Home.");
    }
    if (settingsSite.legal) compactLegalSections(settingsSite.legal);
  }

  /* One category at a time: each top-level card belongs to a nav pane and
     only the active pane is shown (Virobox-style), not one long scroll. */
  function settingsPaneKeyOf(node, signed) {
    var site = node.getAttribute("data-vws-site");
    if (site) return site;
    var map = {
      vwsSecAccount: "account", vwsSecAccountInfo: "account",
      vwsSecRecovery: "security", vwsSecProfile: "profile",
      vwsSecStatus: "status", vwsSecSecurity: "security",
      vwsSecImports: "imports", vwsSecSession: "session",
      vwsSecPlayback: "playback",
    };
    if (map[node.id]) return map[node.id];
    return signed ? "account" : "appearance";
  }

  function tagSettingsPanes(signed) {
    var body = document.getElementById("vwSettingsNav");
    if (!body) return;
    Array.prototype.forEach.call(body.children, function (n) {
      if (n.setAttribute) n.setAttribute("data-vws-pane", settingsPaneKeyOf(n, signed));
    });
  }

  function showSettingsPane(key) {
    if (key === "recovery") key = "security";
    var body = document.getElementById("vwSettingsNav");
    if (!body) return key || "";
    var applied = "";
    var candidates = [key, "appearance", "account"];
    for (var i = 0; i < candidates.length && !applied; i++) {
      var cand = candidates[i];
      if (!cand) continue;
      var any = false;
      Array.prototype.forEach.call(body.children, function (n) {
        if (n.getAttribute && n.getAttribute("data-vws-pane") === cand) any = true;
      });
      if (any) applied = cand;
    }
    if (!applied) applied = key || "";
    Array.prototype.forEach.call(body.children, function (n) {
      if (n.classList) {
        n.classList.toggle("vws-pane-on", !!(applied && n.getAttribute && n.getAttribute("data-vws-pane") === applied));
      }
    });
    if (applied) settingsNavActive = applied;
    var dupTitle = String((SETTINGS_META[applied] || [])[0] || "").trim().toLowerCase();
    Array.prototype.forEach.call(body.children, function (n) {
      if (!n.querySelectorAll) return;
      Array.prototype.forEach.call(n.querySelectorAll(".app-sidebar-theme-label"), function (h) {
        h.classList.toggle("vws-dup-title", !!dupTitle && h.textContent.trim().toLowerCase() === dupTitle);
      });
    });
    var headerMeta = SETTINGS_META[applied] || SETTINGS_META.account;
    var headTitle = document.getElementById("vwSettingsHeadTitle");
    if (headTitle) headTitle.textContent = headerMeta[0];
    var headSub = document.getElementById("vwSettingsHeadSub");
    if (headSub) headSub.textContent = headerMeta[1];
    var pageEl = settingsEl && settingsEl.querySelector(".vws-page");
    if (pageEl) pageEl.classList.toggle("vws-hide-aside", applied === "legal" || applied === "appearance");
    var links = document.querySelectorAll("#vwSettingsPageLinks .vws-navlink");
    Array.prototype.forEach.call(links, function (b) {
      var on = b.getAttribute("data-vws-goto") === applied;
      b.classList.toggle("on", on);
      if (on && window.matchMedia("(max-width: 900px)").matches) {
        try { b.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" }); } catch (_) {}
      }
    });
    if (applied === "imports") autoSyncAniList();
    filterSettingsNav();
    return applied;
  }

  function updateActiveNav() {
    if (!settingsPageIsOpen()) return;
    showSettingsPane(settingsNavActive || "");
  }

  function gotoSettingsSection(key) {
    if (key === "recovery") key = "security";
    var body = document.getElementById("vwSettingsNav");
    if (body) body.scrollTop = 0;
    settingsNavActive = key;
    showSettingsPane(key);
  }

  function buildSettingsNav(signed) {
    var list = document.getElementById("vwSettingsPageLinks");
    if (!list) return;
    list.innerHTML = "";
    var groups = {};
    SETTINGS_NAV.forEach(function (row) {
      var key = row[0];
      if (!settingsSectionNode(key)) return;
      if (!signed && row[2] === "account" && key !== "account") return;
      var g = row[2];
      if (!groups[g]) {
        var box = el("div", "vws-navgroup");
        box.appendChild(el("div", "vws-navgroup-label", g === "account" ? "Account" : "Preferences"));
        list.appendChild(box);
        groups[g] = box;
      }
      var b = el("button", "vws-navlink");
      b.type = "button";
      b.setAttribute("data-vws-goto", key);
      if (row[3]) b.setAttribute("data-alias", row[3]);
      b.appendChild(settingsNavIcon(key));
      b.appendChild(document.createTextNode(row[1]));
      b.addEventListener("click", function () { gotoSettingsSection(key); });
      groups[g].appendChild(b);
    });
    var landing = settingsNavActive || (signed ? "account" : "appearance");
    Array.prototype.forEach.call(list.querySelectorAll(".vws-navlink"), function (b) {
      b.classList.toggle("on", b.getAttribute("data-vws-goto") === landing);
    });
    filterSettingsNav();
  }

  function accountHeroCard(u) {
    var hero = el("section", "vwa-setblock vws-account-hero");
    hero.id = "vwsSecAccount";
    hero.setAttribute("data-vws-owned", "1");
    var top = el("div", "vws-acct-top");
    var av = el("div", "vws-acct-av");
    mountAvatar(av, u);
    top.appendChild(av);
    var txt = el("div", "vws-acct-id");
    txt.appendChild(el("div", "vws-acct-name", displayNameOf(u)));
    var handle = "@" + String(u.username || "");
    if (u.pronouns) handle += " · " + String(u.pronouns);
    txt.appendChild(el("div", "vws-acct-handle", handle));
    top.appendChild(txt);
    var prof = el("button", "vws-pill", "My profile");
    prof.type = "button";
    prof.addEventListener("click", function () {
      if (busy) return;
      sheetTab = "overview";
      openPopup();
    });
    top.appendChild(prof);
    hero.appendChild(top);
    return hero;
  }

  function accountInfoBlock(u) {
    var b = setBlock("Account");
    b.id = "vwsSecAccountInfo";
    b.setAttribute("data-vws-owned", "1");
    var email = typeof u.email === "string" ? u.email.trim() : "";
    var verified = u.emailVerified === true ? " · Verified" :
      u.emailVerified === false ? " · Not verified" : "";
    if (email) {
      var er = el("div", "vwa-setrow");
      var lab = el("div", "vwa-setlabel");
      lab.appendChild(el("div", "vwa-setname", "Email"));
      er.appendChild(lab);
      var ev = el("div", "vws-email");
      var addr = el("span", "vws-email-addr", maskEmail(email));
      ev.appendChild(addr);
      if (verified) ev.appendChild(el("span", "vws-email-badge", verified));
      var toggle = el("button", "vws-eye", "Show");
      toggle.type = "button";
      toggle.setAttribute("aria-label", "Show full email address");
      var full = false;
      toggle.addEventListener("click", function () {
        full = !full;
        addr.textContent = full ? email : maskEmail(email);
        toggle.textContent = full ? "Hide" : "Show";
        toggle.setAttribute("aria-label", full ? "Hide full email address" : "Show full email address");
      });
      ev.appendChild(toggle);
      er.appendChild(ev);
      b.appendChild(er);
    } else if (typeof u.emailVerified === "boolean") {
      setRow(b, "Email", "", el("span", "vws-value", u.emailVerified ? "Verified" : "Not verified"));
    }

    var since = memberSinceOf(u);
    if (since) setRow(b, "Member since", "", el("span", "vws-value", since));
    var outRow = el("div", "vwa-setrow vw-account-logout");
    var outLab = el("div", "vwa-setlabel");
    outLab.appendChild(el("div", "vwa-sethint", "Ends this session on this device."));
    outRow.appendChild(outLab);
    var out = actionButton("Log out");
    out.classList.add("vwa-logout");
    out.addEventListener("click", function () { logout(); });
    outRow.appendChild(out);
    b.appendChild(outRow);
    return b;
  }

  function signInCard() {
    var b = setBlock("My account", "Sign in to manage your profile, status and watchlist.");
    b.id = "vwsSecAccount";
    b.setAttribute("data-vws-owned", "1");
    b.classList.add("vws-signin-card");
    var points = el("div", "vws-signin-points");
    [
      ["Synced watchlist", "Ratings, dates and episode progress follow your account across devices."],
      ["Viro profile", "Keep your avatar, banner, status and social presence in one place."],
      ["Guest mode", "You can keep browsing without an account — guest data stays in this browser."],
    ].forEach(function (pair) {
      var p = el("div", "vws-signin-point");
      p.appendChild(el("span", "vws-signin-dot"));
      var tx = el("span");
      tx.appendChild(el("b", null, pair[0]));
      tx.appendChild(document.createTextNode(" " + pair[1]));
      p.appendChild(tx);
      points.appendChild(p);
    });
    b.appendChild(points);
    var btn = actionButton("Log in or register");
    btn.addEventListener("click", function () { openPopup(); });
    var row = el("div", "vwa-setactions");
    row.appendChild(btn);
    b.appendChild(row);
    return b;
  }

  function playbackBlock() {
    var b = setBlock("Opening a title", "Choose what happens when you click a movie or show card.");
    b.id = "vwsSecPlayback";
    b.setAttribute("data-vws-owned", "1");
    var picked = "detail";
    try { if (localStorage.getItem(OPEN_BEHAVIOR_KEY) === "player") picked = "player"; } catch (_) {}
    var seg = el("div", "vws-openbeh");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "When I click a title");
    [["detail", "Open details page"], ["player", "Play immediately"]].forEach(function (pair) {
      var btn = el("button", "vws-openbeh-btn" + (picked === pair[0] ? " on" : ""), pair[1]);
      btn.type = "button";
      btn.setAttribute("aria-pressed", picked === pair[0] ? "true" : "false");
      btn.addEventListener("click", function () {
        picked = pair[0];
        try { localStorage.setItem(OPEN_BEHAVIOR_KEY, picked); } catch (_) {}
        Array.prototype.forEach.call(seg.querySelectorAll(".vws-openbeh-btn"), function (x) {
          var on = x === btn;
          x.classList.toggle("on", on);
          x.setAttribute("aria-pressed", on ? "true" : "false");
        });
        try { window.dispatchEvent(new CustomEvent("vw-open-behavior-changed", { detail: { value: picked } })); } catch (_) {}
      });
      seg.appendChild(btn);
    });
    var row = el("div", "vwa-setrow");
    var lab = el("div", "vwa-setlabel");
    lab.appendChild(el("div", "vwa-setname", "When I click a title"));
    lab.appendChild(el("div", "vwa-sethint", "You can still press Play from the details page."));
    row.appendChild(lab);
    row.appendChild(seg);
    b.appendChild(row);
    return b;
  }

  // Home live/upcoming bar on/off. Contract with virohome.js: key
  // vw_show_home_bar, "0" hides the bar, anything else shows it.
  function homeLiveBarRow() {
    var barPicked = "show";
    try { if (localStorage.getItem("vw_show_home_bar") === "0") barPicked = "hide"; } catch (_) {}
    var barRow = el("div", "vws-toggle-row vw-home-live-row");
    var text = el("span", "vws-toggle-text");
    text.appendChild(el("span", "vws-toggle-title", "Home live bar"));
    text.appendChild(el("span", "vws-toggle-sub", "Show live sports and upcoming episodes at the top of Home."));
    barRow.appendChild(text);
    var barSeg = el("div", "vws-openbeh");
    barSeg.setAttribute("role", "group");
    barSeg.setAttribute("aria-label", "Home live bar");
    [["show", "Show"], ["hide", "Hide"]].forEach(function (pair) {
      var btn = el("button", "vws-openbeh-btn" + (barPicked === pair[0] ? " on" : ""), pair[1]);
      btn.type = "button";
      btn.setAttribute("aria-pressed", barPicked === pair[0] ? "true" : "false");
      btn.addEventListener("click", function () {
        barPicked = pair[0];
        try { localStorage.setItem("vw_show_home_bar", barPicked === "hide" ? "0" : "1"); } catch (_) {}
        Array.prototype.forEach.call(barSeg.querySelectorAll(".vws-openbeh-btn"), function (x) {
          var on = x === btn;
          x.classList.toggle("on", on);
          x.setAttribute("aria-pressed", on ? "true" : "false");
        });
        try { window.dispatchEvent(new CustomEvent("vw-home-bar-changed", { detail: { value: barPicked } })); } catch (_) {}
      });
      barSeg.appendChild(btn);
    });
    barRow.appendChild(barSeg);
    return barRow;
  }

  function bindLegalCopy() {
    var btn = document.getElementById("vwCopyLegalMail");
    if (!btn || btn._vwBound) return;
    btn._vwBound = true;
    btn.addEventListener("click", function () {
      var email = "Virowatch19@inbox.lv";
      function done() {
        btn.textContent = "Copied";
        clearTimeout(btn._vwTid);
        btn._vwTid = setTimeout(function () {
          if (btn) btn.textContent = "Copy";
        }, 1600);
      }
      function fallback() {
        try {
          var ta = document.createElement("textarea");
          ta.value = email;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
        } catch (_) {}
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(email).then(done, function () { fallback(); done(); });
      } else {
        fallback();
        done();
      }
    });
  }

  function renderSettingsAside(signed, u) {
    var aside = document.getElementById("vwSettingsAside");
    if (!aside) return;
    aside.innerHTML = "";
    var acct = el("section", "vws-aside-card vws-aside-account");
    acct.appendChild(el("span", "vws-aside-kicker", "Account"));
    var row = el("div", "vws-aside-user");
    var av = el("div", "vws-aside-avatar");
    var copy = el("div", "vws-aside-user-copy");
    if (signed) {
      mountAvatar(av, u);
      copy.appendChild(el("span", "vws-aside-user-name", displayNameOf(u)));
      copy.appendChild(el("span", "vws-aside-user-handle", "@" + String(u.username || "")));
      var aniAside = anilistLinked();
      if (aniAside) {
        copy.appendChild(el("span", "vws-aside-ani", "AniList: " + String(aniAside.name || "Connected")));
      }
      row.appendChild(av);
      row.appendChild(copy);
      acct.appendChild(row);
      acct.appendChild(el("p", null, "Synced with ViroBox — your watchlist, ratings and progress follow your account."));
      var prof = el("button", "vws-aside-btn", "Open Viro profile");
      prof.type = "button";
      prof.addEventListener("click", function () { openPopup(); });
      acct.appendChild(prof);
    } else {
      av.textContent = "V";
      copy.appendChild(el("span", "vws-aside-user-name", "Guest mode"));
      copy.appendChild(el("span", "vws-aside-user-handle", "Local browser profile"));
      row.appendChild(av);
      row.appendChild(copy);
      acct.appendChild(row);
      acct.appendChild(el("p", null, "Sign in to sync your watchlist, ratings and progress across devices."));
      var login = el("button", "vws-aside-btn", "Log in or register");
      login.type = "button";
      login.addEventListener("click", function () { openPopup(); });
      acct.appendChild(login);
    }
    aside.appendChild(acct);

    var linksCard = el("section", "vws-aside-card");
    linksCard.appendChild(el("span", "vws-aside-kicker", "Quick links"));
    var linksBox = el("div", "vws-aside-links");
    function asideLink(label, hint, href, onClick) {
      var n = href ? el("a", "vws-aside-link") : el("button", "vws-aside-link");
      if (href) {
        n.href = href;
        n.target = "_blank";
        n.rel = "noopener";
      } else {
        n.type = "button";
        n.addEventListener("click", onClick);
      }
      n.appendChild(document.createTextNode(label));
      n.appendChild(el("span", null, hint));
      linksBox.appendChild(n);
    }
    asideLink("ViroBox", "↗", "https://virobox.cc");
    asideLink("Legal & contact", "→", null, function () { gotoSettingsSection("legal"); });
    linksCard.appendChild(linksBox);
    aside.appendChild(linksCard);

    var count = 0;
    try {
      var wl = JSON.parse(localStorage.getItem("vwl_watchlist") || "[]");
      if (Array.isArray(wl)) count = wl.length;
    } catch (_) {}
    var stats = el("section", "vws-aside-card vws-aside-note");
    stats.appendChild(el("span", "vws-aside-kicker", "This browser"));
    var stRow = el("div", "vws-aside-stat");
    stRow.appendChild(el("span", "vws-aside-stat-num", String(count)));
    stRow.appendChild(el("span", "vws-aside-stat-label", count === 1 ? "watchlist title saved locally" : "watchlist titles saved locally"));
    stats.appendChild(stRow);
    stats.appendChild(el("p", null, "Guest data stays on this device. Signed-in accounts also sync to ViroBox."));
    aside.appendChild(stats);
  }

  function renderAniListLinkBlock() {
    var host = settingsSite.links;
    if (!host) return;
    var block = host.querySelector("#vwsAniListLink");
    if (!block) {
      block = el("div", "vws-anilink");
      block.id = "vwsAniListLink";
      host.appendChild(block);
    }
    block.innerHTML = "";
    var head = el("div", "vws-anilink-head");
    head.appendChild(el("span", "vws-anilink-title", "AniList account"));
    var st = anilistLinked();
    head.appendChild(el("span", "vws-anilink-badge" + (st ? " on" : ""), st ? "Connected" : "Not linked"));
    block.appendChild(head);
    if (st) {
      var row = el("div", "vws-anilink-acc");
      if (st.avatar) {
        var av = document.createElement("img");
        av.className = "vws-anilink-av";
        av.alt = "";
        av.src = st.avatar;
        row.appendChild(av);
      }
      var id = el("div", "vws-anilink-id");
      id.appendChild(el("span", "vws-anilink-name", String(st.name || "AniList user")));
      id.appendChild(el("span", "vws-anilink-sub", "Anime watchlist changes sync to AniList automatically."));
      row.appendChild(id);
      block.appendChild(row);
      var last = 0;
      try { last = parseInt(localStorage.getItem("vw_anilist_last_sync") || "0", 10) || 0; } catch (_) {}
      if (last) {
        block.appendChild(el("div", "vws-anilink-hint",
          "Last synced " + new Date(last).toLocaleString() + "."));
      }
      var actions = el("div", "vws-anilink-actions");
      var syncBtn = el("button", "app-sidebar-import-btn", "Sync now");
      syncBtn.type = "button";
      syncBtn.addEventListener("click", function () {
        if (!window.vwAniListSync) return;
        Promise.resolve(window.vwAniListSync()).catch(function () {});
      });
      var outBtn = el("button", "app-sidebar-import-btn vws-anilink-out", "Disconnect");
      outBtn.type = "button";
      outBtn.addEventListener("click", function () {
        if (window.vwAniListLogout) window.vwAniListLogout();
      });
      actions.appendChild(syncBtn);
      actions.appendChild(outBtn);
      block.appendChild(actions);
    } else {
      block.appendChild(el("div", "vws-anilink-hint",
        "Link your AniList account so anime watchlist statuses, start dates and finish dates stay updated on AniList."));
      var connect = el("button", "app-sidebar-import-btn", "Connect AniList");
      connect.type = "button";
      connect.addEventListener("click", function () {
        if (!window.vwAniListOpen) return;
        window.vwAniListOpen({ keepSettings: true });
      });
      block.appendChild(connect);
    }
  }

  function renderSettingsAccountChip(signed, u) {
    var chip = document.getElementById("vwAccountChip");
    if (!chip) return;
    chip.innerHTML = "";
    var av = el("span", "vw-settings-account-avatar");
    if (signed) mountAvatar(av, u);
    else av.textContent = "G";
    chip.appendChild(av);
    chip.appendChild(el("span", "vw-settings-account-name", signed ? displayNameOf(u) : "Guest"));
    var arrow = el("span", "vw-settings-account-arrow");
    arrow.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17L17 7"/><path d="M8 7h9v9"/></svg>';
    chip.appendChild(arrow);
    chip.title = signed ? "Open Viro profile" : "Log in or register";
    chip.classList.toggle("is-guest", !signed);
  }

  function renderSettingsPage() {
    if (!settingsBuilt) initSettingsPage();
    var body = document.getElementById("vwSettingsNav");
    if (!body || !settingsEl) return;
    var u = state && state.session ? mergedUser() : null;
    var signed = !!u;
    if (!settingsSite.history) {
      var histEl = Array.prototype.slice.call(body.children).find(function (n) {
        return n.querySelector && n.querySelector("#vwHistOpenBtn");
      });
      if (histEl) {
        histEl.classList.add("vws-site-card");
        histEl.setAttribute("data-vws-site", "history");
        settingsSite.history = histEl;
      }
    }

    Array.prototype.slice.call(body.querySelectorAll('[data-vws-owned="1"]')).forEach(function (n) {
      if (n.parentNode) n.parentNode.removeChild(n);
    });

    var head = [];
    var playback = null;
    var tail = [];
    if (signed) {
      head.push(accountHeroCard(u));
      head.push(accountInfoBlock(u));
      var rec = recoveryBlock();
      if (rec) {
        rec.setAttribute("data-vws-owned", "1");
        head.push(rec);
      }
      var tmp = el("div", "vws-owned-batch");
      renderSettingsCards(tmp);
      Array.prototype.slice.call(tmp.children).forEach(function (n) {
        n.setAttribute("data-vws-owned", "1");
        head.push(n);
      });
    } else {
      head.push(signInCard());
    }

    playback = playbackBlock();
    if (signed) tail.push(importsBlock());

    // Cards: account/profile/security, Appearance, Playback, Connections,
    // then the app sections. Nodes are moved, so their listeners survive.
    head.forEach(function (n) { body.appendChild(n); });
    if (settingsSite.appearance) body.appendChild(settingsSite.appearance);
    body.appendChild(playback);
    tail.forEach(function (n) { body.appendChild(n); });
    if (settingsSite.watchlist) body.appendChild(settingsSite.watchlist);
    if (settingsSite.history) body.appendChild(settingsSite.history);
    ["api", "live", "continue", "experimental", "tv", "links", "legal"].forEach(function (key) {
      if (settingsSite[key]) body.appendChild(settingsSite[key]);
    });
    if (settingsSite.live && !settingsSite.live.querySelector(".vw-home-live-row")) {
      settingsSite.live.appendChild(homeLiveBarRow());
    }

    tagSettingsPanes(signed);
    buildSettingsNav(signed);
    var badge = document.getElementById("vwSettingsHeadBadge");
    if (badge) {
      if (signed) {
        var ani = anilistLinked();
        badge.textContent = "@" + String(u.username || "account") + " · ViroBox" +
          (ani ? " · AniList: " + String(ani.name || "Connected") : "");
      } else badge.textContent = "Guest mode";
    }
    renderSettingsAccountChip(signed, u);
    updateActiveNav();
  }

  function refreshSettingsView() {
    if (settingsPageIsOpen()) renderSettingsPage();
    else render();
  }

  function openSettingsPage(section) {
    var s = document.getElementById("vwSettings");
    if (!s) return;
    if (!settingsBuilt) initSettingsPage();
    if (overlay && overlay.classList.contains("vws-open")) closePopup();
    if (!s.classList.contains("vws-open")) {
      var gear = document.getElementById("railSettingsBtn");
      if (gear) gear.click();
      else s.classList.add("vws-open");
      settingsLanding = section || "";
    }
    renderSettingsPage();
    gotoSettingsSection(section || "account", true);
  }

  function initSettingsPage() {
    injectStyle();
    if (settingsBuilt) return;
    var s = document.getElementById("vwSettings");
    if (!s) return;
    settingsEl = s;
    s.classList.add("vws-fullpage");
    var modal = s.querySelector(".vws-modal");
    var body = document.getElementById("vwSettingsNav");
    if (!modal || !body) return;
    var close = document.getElementById("vwSettingsClose");
    if (close) {
      close.classList.add("vws-back");
      close.textContent = "← Back";
    }
    var sub = s.querySelector(".vws-sub");
    if (sub) sub.textContent = "Manage your Viro account, site appearance and playback.";
    var headerEl = s.querySelector(".vws-header");
    if (headerEl && close) {
      var chip = el("button", "vw-settings-account-chip");
      chip.type = "button";
      chip.id = "vwAccountChip";
      chip.addEventListener("click", function () { openPopup(); });
      headerEl.insertBefore(chip, close);
    }
    var page = el("div", "vws-page");
    var nav = el("aside", "vws-page-nav");
    nav.setAttribute("aria-label", "Settings sections");
    var search = el("div", "vws-navsearch");
    search.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>' +
      '<input id="vwSettingsSearch" type="text" placeholder="Search settings…" autocomplete="off" spellcheck="false" aria-label="Search settings">';
    nav.appendChild(search);
    var list = el("div", "vws-page-navlist");
    list.id = "vwSettingsPageLinks";
    nav.appendChild(list);
    var main = el("div", "vws-page-main");
    var head = el("header", "vws-main-head");
    head.innerHTML =
      '<div class="vws-main-head-copy">' +
      '<h2 id="vwSettingsHeadTitle">My Account</h2>' +
      '<p id="vwSettingsHeadSub">Manage your Viro account and sign-in.</p></div>';
    main.appendChild(head);
    page.appendChild(nav);
    page.appendChild(main);
    main.appendChild(body);
    modal.appendChild(page);
    var searchInput = document.getElementById("vwSettingsSearch");
    if (searchInput) {
      searchInput.addEventListener("input", function () {
        settingsNavQuery = searchInput.value.trim().toLowerCase();
        filterSettingsNav();
      });
    }
    prepareSiteSections(body);
    bindLegalCopy();
    settingsBuilt = true;

    new MutationObserver(function () {
      var open = s.classList.contains("vws-open");
      if (open && s.getAttribute("data-vws-painted") !== "1") {
        s.setAttribute("data-vws-painted", "1");
        renderSettingsPage();
        gotoSettingsSection(settingsLanding || (state && state.session ? "account" : "appearance"), true);
        settingsLanding = "";
      } else if (!open) {
        s.removeAttribute("data-vws-painted");
        settingsLanding = "";
      }
    }).observe(s, { attributes: true, attributeFilter: ["class"] });

    var gear = document.getElementById("railSettingsBtn");
    if (gear) {
      gear.addEventListener("click", function () { settingsLanding = "appearance"; }, true);
    }
  }

  function renderSignedIn(body) {
    if (tokenFocus && pendingRecoveryToken) {
      tokenFocus = false;
      setTimeout(function () { openSettingsPage("recovery"); }, 0);
    }
    if (sheetTab === "settings") sheetTab = "overview";
    var u = mergedUser();
    var sheet = el("div", "vwa-sheet");
    sheetHeader(sheet, u);
    sheetTabs(sheet);
    var box = el("div", "vwa-sheet-body");
    if (sheetTab === "watchlist") renderWatchlistTab(box, u);
    else renderOverview(box, u);
    sheet.appendChild(box);
    body.appendChild(sheet);
    if (!pData && !pDataFailed) fetchProfile();
  }

  function injectStyle() {
    if (document.getElementById("vwaStyle")) return;
    var css =
      "#vwaOverlay .vws-modal{width:min(480px,100%)}" +
      "#vwaOverlay .vws-modal.vwa-wide{width:min(1080px,96vw);max-height:min(90vh,900px)}" +
      "#vwaOverlay .vws-modal.vwa-wide .vws-header{display:none}" +
      "#vwaOverlay .vws-modal.vwa-wide .vws-body{padding:0}" +
      "#vwaOverlay .vwa-logo{width:34px;height:34px;border-radius:9px;background:var(--vw-chip-bg,rgba(255,255,255,.08));" +
      "border:1px solid var(--vw-chip-border,rgba(255,255,255,.16));color:var(--vw-text-strong,#fff);" +
      "display:flex;align-items:center;justify-content:center;font-family:Kanit,sans-serif;font-weight:500;flex-shrink:0;overflow:hidden}" +
      "#vwaOverlay .vwa-logo img{width:100%;height:100%;object-fit:contain;display:block}" +
      "#vwaOverlay .app-sidebar-import-btn.vwa-primary{background:var(--vw-text-strong,#fff);border-color:var(--vw-text-strong,#fff);color:#111;font-weight:600}" +
      "#vwaOverlay .app-sidebar-import-btn.vwa-primary:hover{background:#e8e8ee;border-color:#e8e8ee;color:#111}" +
      "#vwaOverlay .app-sidebar-import-btn.vwa-primary:disabled{opacity:.55;background:var(--vw-text-strong,#fff);color:#111}" +
      "#vwaOverlay .vwa-tabs{display:flex;gap:8px;margin-bottom:16px}" +
      "#vwaOverlay .vwa-tab{flex:1;padding:9px 12px;border-radius:99px;border:1px solid var(--vw-chip-border,rgba(255,255,255,.12));" +
      "background:var(--vw-chip-bg,rgba(255,255,255,.06));color:var(--vw-muted,rgba(255,255,255,.55));" +
      "font-family:Kanit,sans-serif;font-size:.85rem;cursor:pointer;transition:background .2s,color .2s,border-color .2s}" +
      "#vwaOverlay .vwa-tab.on{background:var(--vw-hover-strong,rgba(255,255,255,.14));color:var(--vw-text-strong,#fff);" +
      "border-color:var(--vw-active-border,rgba(255,255,255,.22))}" +
      "#vwaOverlay .vwa-field{display:block;margin-bottom:10px}" +
      "#vwaOverlay .vwa-label{display:block;font-family:Kanit,sans-serif;font-size:.64rem;font-weight:700;" +
      "letter-spacing:.12em;text-transform:uppercase;color:var(--vw-muted,rgba(255,255,255,.45));margin:0 0 5px 4px}" +
      "#vwaOverlay .vwa-input{width:100%;padding:9px 14px;background:var(--vw-input-bg,rgba(255,255,255,.07));" +
      "border:1px solid var(--vw-input-border,rgba(255,255,255,.1));border-radius:99px;color:var(--vw-text,#eaeaea);" +
      "font-family:Kanit,sans-serif;font-size:.82rem;font-weight:300;outline:none;box-sizing:border-box;transition:border-color .2s}" +
      "#vwaOverlay .vwa-input:focus{border-color:var(--vw-active-border,rgba(255,255,255,.28))}" +
      "#vwaOverlay .vwa-check{display:flex;align-items:center;gap:9px;font-family:Kanit,sans-serif;font-size:.75rem;" +
      "color:var(--vw-muted,rgba(255,255,255,.62));margin:0 0 12px 4px;cursor:pointer;user-select:none}" +
      "#vwaOverlay .vwa-check input[type=checkbox]{-webkit-appearance:none;appearance:none;width:17px;height:17px;margin:0;flex:none;" +
      "border:1.5px solid var(--vw-border-strong,rgba(255,255,255,.24));border-radius:5px;background:var(--vw-input-bg,rgba(255,255,255,.04));" +
      "display:inline-flex;align-items:center;justify-content:center;cursor:pointer;position:relative;transition:background .15s,border-color .15s,box-shadow .15s}" +
      "#vwaOverlay .vwa-check input[type=checkbox]:hover{border-color:var(--vw-chip-border,rgba(255,255,255,.4))}" +
      "#vwaOverlay .vwa-check input[type=checkbox]:focus-visible{outline:none;box-shadow:0 0 0 3px rgba(255,255,255,.14)}" +
      "#vwaOverlay .vwa-check input[type=checkbox]:checked{background:var(--vw-text-strong,#fff);border-color:var(--vw-text-strong,#fff)}" +
      "#vwaOverlay .vwa-check input[type=checkbox]:checked::after{content:'';width:4px;height:8px;border:solid #111;border-width:0 2px 2px 0;" +
      "transform:rotate(45deg);margin-top:-2px}" +
      "#vwaOverlay .vwa-status{font-family:Kanit,sans-serif;font-size:.72rem;min-height:1.2em;margin:8px 0 8px;" +
      "color:var(--vw-muted,rgba(255,255,255,.45))}" +
      "#vwaOverlay .vwa-status.err{color:#ff8a8a}" +
      "#vwaOverlay .vwa-status.ok{color:#8affb0}" +
      "#vwaOverlay .vwa-link{background:none;border:0;padding:0;margin:0 0 10px;color:var(--vw-text,#eaeaea);" +
      "font-family:Kanit,sans-serif;font-size:.75rem;text-decoration:underline;cursor:pointer}" +
      "#vwaOverlay .vwa-details{margin-top:6px;border-top:1px solid var(--vw-border,rgba(255,255,255,.08));padding-top:10px}" +
      "#vwaOverlay .vwa-details summary{font-family:Kanit,sans-serif;font-size:.75rem;color:var(--vw-muted,rgba(255,255,255,.55));" +
      "cursor:pointer;margin-bottom:9px;list-style:none;display:flex;align-items:center;gap:7px;user-select:none}" +
      "#vwaOverlay .vwa-details summary::-webkit-details-marker{display:none}" +
      "#vwaOverlay .vwa-details summary::before{content:'';width:5px;height:5px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;" +
      "transform:rotate(-45deg);transition:transform .15s ease;flex:none;margin-top:-2px}" +
      "#vwaOverlay .vwa-details[open] summary::before{transform:rotate(45deg);margin-top:1px}" +
      "#vwaOverlay .vwa-sheet{background:var(--vw-panel,#1a1a1a)}" +
      "#vwaOverlay .vwa-cover{position:relative;height:190px;overflow:hidden;" +
      "background:linear-gradient(135deg,var(--vw-chip-bg,rgba(255,255,255,.12)),var(--vw-hover,rgba(255,255,255,.03)))}" +
      "#vwaOverlay .vwa-cover-img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}" +
      "#vwaOverlay .vwa-cover-layer{position:absolute;inset:0;background-size:cover;background-position:center;pointer-events:none}" +
      "#vwaOverlay .vwa-cover-shade{position:absolute;inset:0;pointer-events:none;" +
      "background:linear-gradient(180deg,rgba(0,0,0,.22),rgba(0,0,0,0) 34%,rgba(0,0,0,.62))}" +
      "#vwaOverlay .vwa-top-actions{position:absolute;top:14px;right:14px;display:flex;align-items:center;gap:8px;z-index:3}" +
      "#vwaOverlay .vwa-edit{display:inline-flex;align-items:center;padding:7px 14px;border-radius:99px;" +
      "border:1px solid var(--vw-chip-border,rgba(255,255,255,.22));background:rgba(0,0,0,.38);color:#fff;" +
      "font-family:Kanit,sans-serif;font-size:.75rem;text-decoration:none;backdrop-filter:blur(4px);cursor:pointer}" +
      "#vwaOverlay .vwa-edit:hover{background:rgba(0,0,0,.58)}" +
      "#vwaOverlay .vwa-x{width:32px;height:32px;padding:0;border-radius:50%;" +
      "border:1px solid var(--vw-chip-border,rgba(255,255,255,.22));background:rgba(0,0,0,.38);color:#fff;" +
      "font-size:1.15rem;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;" +
      "backdrop-filter:blur(4px)}" +
      "#vwaOverlay .vwa-x:hover{background:rgba(0,0,0,.6)}" +
      "#vwaOverlay .vwa-head{position:relative;display:flex;align-items:flex-end;gap:18px;z-index:2;" +
      "margin:-56px 26px 0;min-height:56px}" +
      "#vwaOverlay .vwa-big-avatar{width:112px;height:112px;flex:none;border-radius:50%;" +
      "border:4px solid var(--vw-panel,#1a1a1a);background:var(--vw-chip-bg,rgba(255,255,255,.12));" +
      "display:flex;align-items:center;justify-content:center;overflow:hidden;font-family:Kanit,sans-serif;" +
      "font-size:2.1rem;font-weight:500;color:var(--vw-text-strong,#fff);box-sizing:border-box}" +
      "#vwaOverlay .vwa-big-avatar img{width:100%;height:100%;object-fit:cover;object-position:center;display:block}" +
      "#vwaOverlay .vwa-headtext{min-width:0;padding-bottom:0}" +
      "#vwaOverlay .vwa-name{font-family:Kanit,sans-serif;font-size:2rem;line-height:1.1;color:#fff;" +
      "text-shadow:0 2px 10px rgba(0,0,0,.45);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      "#vwaOverlay .vwa-handle{font-family:Kanit,sans-serif;font-size:.85rem;color:rgba(255,255,255,.78);margin-top:3px;" +
      "white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      "#vwaOverlay .vwa-statuspill{display:inline-flex;align-items:center;gap:6px;max-width:100%;margin-top:8px;" +
      "padding:3px 11px 3px 9px;border-radius:99px;background:rgba(0,0,0,.45);color:#fff;" +
      "font-family:Kanit,sans-serif;font-size:.72rem;overflow:hidden}" +
      "#vwaOverlay .vwa-statuspill span:last-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}" +
      "#vwaOverlay .vwa-dot{width:8px;height:8px;border-radius:50%;background:#80848e;flex:none}" +
      "#vwaOverlay .vwa-dot.online{background:#23a55a}" +
      "#vwaOverlay .vwa-dot.idle{background:#f0b232}" +
      "#vwaOverlay .vwa-dot.dnd{background:#f23f43}" +
      "#vwaOverlay .vwa-muted{font-family:Kanit,sans-serif;font-size:.68rem;color:var(--vw-muted,rgba(255,255,255,.45))}" +
      "#vwaOverlay .vwa-head .vwa-muted{color:rgba(255,255,255,.75);margin-top:4px}" +
      "#vwaOverlay .vwa-sheet-tabs{display:flex;gap:24px;padding:16px 28px 0;margin-top:16px;" +
      "border-bottom:1px solid var(--vw-border,rgba(255,255,255,.08));overflow-x:auto}" +
      "#vwaOverlay .vwa-sheet-tab{flex:none;padding:6px 0 12px;border:0;border-bottom:2px solid transparent;" +
      "background:none;color:var(--vw-muted,rgba(255,255,255,.5));font-family:Kanit,sans-serif;font-size:.9rem;cursor:pointer}" +
      "#vwaOverlay .vwa-sheet-tab:hover{color:var(--vw-text,#eaeaea)}" +
      "#vwaOverlay .vwa-sheet-tab.on{color:var(--vw-text-strong,#fff);border-bottom-color:var(--vw-text-strong,#fff)}" +
      "#vwaOverlay .vwa-sheet-body{padding:20px 28px 28px}" +
      "#vwaOverlay .vwa-grid{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(0,1fr);gap:18px;align-items:start}" +
      "#vwaOverlay .vwa-col{display:flex;flex-direction:column;gap:18px;min-width:0}" +
      "#vwaOverlay .vwa-card{background:var(--vw-input-bg,rgba(255,255,255,.04));" +
      "border:1px solid var(--vw-border,rgba(255,255,255,.08));border-radius:14px;padding:16px 18px;min-width:0}" +
      "#vwaOverlay .vwa-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}" +
      "#vwaOverlay .vwa-card-title{font-family:Kanit,sans-serif;font-size:1rem;font-weight:500;color:var(--vw-text-strong,#fff)}" +
      "#vwaOverlay .vwa-card-extra{display:flex;align-items:center;gap:12px}" +
      "#vwaOverlay .vwa-count{font-family:Kanit,sans-serif;font-size:.7rem;color:var(--vw-muted,rgba(255,255,255,.45));white-space:nowrap}" +
      "#vwaOverlay .vwa-card-text{font-family:Kanit,sans-serif;font-size:.82rem;line-height:1.55;font-weight:300;" +
      "color:var(--vw-text,#eaeaea);white-space:pre-wrap;overflow-wrap:anywhere}" +
      "#vwaOverlay .vwa-seeall{padding:0;border:0;background:none;color:var(--vw-muted,rgba(255,255,255,.55));" +
      "font-family:Kanit,sans-serif;font-size:.75rem;cursor:pointer;white-space:nowrap}" +
      "#vwaOverlay .vwa-seeall:hover{color:var(--vw-text-strong,#fff)}" +
      "#vwaOverlay .vwa-row{display:flex;justify-content:space-between;gap:16px;padding:8px 0;" +
      "border-bottom:1px solid var(--vw-border,rgba(255,255,255,.07));font-family:Kanit,sans-serif;" +
      "font-size:.8rem;font-weight:300}" +
      "#vwaOverlay .vwa-row:last-of-type{border-bottom:0;padding-bottom:2px}" +
      "#vwaOverlay .vwa-row-k{color:var(--vw-muted,rgba(255,255,255,.45));flex:none}" +
      "#vwaOverlay .vwa-row-v{color:var(--vw-text,#eaeaea);text-align:right;min-width:0;overflow-wrap:anywhere}" +
      "#vwaOverlay .vwa-preview{display:flex;gap:10px;overflow-x:auto;overflow-y:hidden;padding:2px 2px 8px}" +
      "#vwaOverlay .vwa-preview .vwa-tile{width:104px;flex:none}" +
      "#vwaOverlay .vwa-watch-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(118px,1fr));gap:12px}" +
      "#vwaOverlay .vwa-tile-click{cursor:pointer;transition:transform .18s ease}" +
      "#vwaOverlay .vwa-tile-click:hover{transform:translateY(-2px)}" +
      "#vwaOverlay .vwa-wl-tools{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:4px 0 12px}" +
      "#vwaOverlay .vwa-wl-search-wrap{position:relative;flex:1 1 200px;min-width:160px;display:flex;align-items:center}" +
      "#vwaOverlay .vwa-wl-search{width:100%;box-sizing:border-box;padding:9px 34px 9px 34px;border-radius:10px;border:1px solid var(--vw-input-border,rgba(255,255,255,.1));" +
      "background:var(--vw-input-bg,rgba(255,255,255,.06));color:var(--vw-text,#eaeaea);font-family:Kanit,sans-serif;font-size:.78rem;outline:none;transition:border-color .15s,background .15s}" +
      "#vwaOverlay .vwa-wl-search:focus{border-color:var(--vw-active-border,rgba(255,255,255,.28));background:var(--vw-hover,rgba(255,255,255,.08))}" +
      "#vwaOverlay .vwa-wl-search::placeholder{color:var(--vw-muted,rgba(255,255,255,.38))}" +
      "#vwaOverlay .vwa-wl-search-ico{position:absolute;left:11px;display:flex;color:var(--vw-muted,rgba(255,255,255,.42));pointer-events:none}" +
      "#vwaOverlay .vwa-wl-search-clear{position:absolute;right:7px;width:22px;height:22px;border:0;border-radius:50%;background:var(--vw-chip-bg,rgba(255,255,255,.08));" +
      "color:var(--vw-muted,rgba(255,255,255,.7));font-family:Kanit,sans-serif;font-size:.9rem;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center}" +
      "#vwaOverlay .vwa-wl-search-clear:hover{background:var(--vw-hover-strong,rgba(255,255,255,.16));color:#fff}" +
      "#vwaOverlay .vwa-wl-seg{flex:none;justify-content:flex-start}" +
      "#vwaOverlay .vwa-wl-meta{font-family:Kanit,sans-serif;font-size:.68rem;color:var(--vw-muted,rgba(255,255,255,.45));margin:0 2px 12px}" +
      "#vwaOverlay .vwa-wl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:16px}" +
      "#vwaOverlay .vwa-wl-card{display:flex;flex-direction:column;gap:8px;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;min-width:0}" +
      "#vwaOverlay .vwa-wl-poster{position:relative;aspect-ratio:2/3;border-radius:12px;overflow:hidden;background:var(--vw-input-bg,rgba(255,255,255,.05));" +
      "border:1px solid var(--vw-border,rgba(255,255,255,.08));box-shadow:0 6px 18px rgba(0,0,0,.28);transition:transform .18s ease,border-color .18s ease,box-shadow .18s ease}" +
      "#vwaOverlay .vwa-wl-card:hover .vwa-wl-poster{transform:translateY(-3px);border-color:var(--vw-border-strong,rgba(255,255,255,.2));box-shadow:0 12px 28px rgba(0,0,0,.42)}" +
      "#vwaOverlay .vwa-wl-poster img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}" +
      "#vwaOverlay .vwa-wl-type{position:absolute;top:8px;left:8px;padding:3px 7px;border-radius:6px;background:rgba(10,10,12,.72);color:#fff;font-family:Kanit,sans-serif;" +
      "font-size:.56rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);border:1px solid rgba(255,255,255,.14)}" +
      "#vwaOverlay .vwa-wl-info{display:flex;flex-direction:column;gap:3px;min-width:0}" +
      "#vwaOverlay .vwa-wl-title{font-family:Kanit,sans-serif;font-size:.8rem;font-weight:500;line-height:1.25;color:var(--vw-text-strong,#fff);" +
      "display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:2em}" +
      "#vwaOverlay .vwa-wl-rate{font-family:Kanit,sans-serif;font-size:.66rem;color:#f5c518;letter-spacing:.02em}" +
      "#vwaOverlay .vwa-wl-dates{font-family:Kanit,sans-serif;font-size:.66rem;line-height:1.4;color:var(--vw-muted,rgba(255,255,255,.52))}" +
      "#vwaOverlay .vwa-wl-bar{height:3px;border-radius:99px;background:var(--vw-chip-bg,rgba(255,255,255,.08));overflow:hidden;margin-top:3px}" +
      "#vwaOverlay .vwa-wl-bar i{display:block;height:100%;border-radius:99px;background:var(--vw-text-strong,#fff);opacity:.75}" +
      "#vwaOverlay .vwa-wl-empty{grid-column:1/-1;padding:34px 12px;text-align:center;font-family:Kanit,sans-serif;font-size:.78rem;color:var(--vw-muted,rgba(255,255,255,.45))}" +
      "#vwaOverlay .vwa-wl-empty b{display:block;color:var(--vw-text,#eaeaea);font-weight:500;margin-bottom:4px;font-size:.86rem}" +
      "#vwaOverlay .vwa-tile{position:relative;min-width:0;aspect-ratio:2/3;border-radius:10px;overflow:hidden;" +
      "background:var(--vw-input-bg,rgba(255,255,255,.05))}" +
      "#vwaOverlay .vwa-tile img,#vwaOverlay .vwa-poster-empty{position:absolute;inset:0;width:100%;height:100%;" +
      "object-fit:cover;display:block}" +
      "#vwaOverlay .vwa-watch-cap{position:absolute;left:0;right:0;bottom:0;font-family:Kanit,sans-serif;" +
      "font-size:.7rem;color:#fff;padding:20px 7px 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" +
      "background:linear-gradient(180deg,rgba(0,0,0,0),rgba(0,0,0,.8))}" +
      "#vwaOverlay .vwa-email{display:flex;align-items:center;gap:8px;justify-content:flex-end;flex-wrap:wrap}" +
      "#vwaOverlay .vwa-email-addr{font-variant-numeric:tabular-nums}" +
      "#vwaOverlay .vwa-email-badge{color:var(--vw-muted,rgba(255,255,255,.45));font-size:.7rem;white-space:nowrap}" +
      "#vwaOverlay .vwa-eye{border:1px solid var(--vw-chip-border,rgba(255,255,255,.16));" +
      "background:var(--vw-chip-bg,rgba(255,255,255,.06));color:var(--vw-text,#eaeaea);border-radius:99px;" +
      "padding:2px 9px;font-family:Kanit,sans-serif;font-size:.64rem;cursor:pointer}" +
      "#vwaOverlay .vwa-eye:hover{background:var(--vw-hover-strong,rgba(255,255,255,.14))}" +
      "#vwaOverlay .vwa-item{display:flex;flex-direction:column;gap:5px;min-width:0}" +
      "#vwaOverlay .vwa-item .vwa-tile{width:100%}" +
      "#vwaOverlay .vwa-item-ctl{display:flex;gap:4px;min-width:0}" +
      "#vwaOverlay .vwa-tsel{flex:1;min-width:0;background:var(--vw-input-bg,rgba(255,255,255,.06));" +
      "border:1px solid var(--vw-border,rgba(255,255,255,.1));border-radius:7px;color:var(--vw-text,#eaeaea);" +
      "font-family:Kanit,sans-serif;font-size:.62rem;padding:3px 4px;outline:none;cursor:pointer}" +
      "#vwaOverlay .vwa-rank{width:23px;flex:none;padding:0;border-radius:7px;cursor:pointer;" +
      "border:1px solid var(--vw-border,rgba(255,255,255,.1));background:var(--vw-chip-bg,rgba(255,255,255,.06));" +
      "color:var(--vw-text,#eaeaea);font-size:.7rem;line-height:1}" +
      "#vwaOverlay .vwa-rank:disabled{opacity:.32;cursor:default}" +
      "#vwaOverlay .vwa-wlcount{font-family:Kanit,sans-serif;font-size:.7rem;color:var(--vw-muted,rgba(255,255,255,.45));margin:2px 0 4px}" +
      "#vwaOverlay .vwa-wlsec{margin-top:18px}" +
      "#vwaOverlay .vwa-wlsec:first-of-type{margin-top:8px}" +
      "#vwaOverlay .vwa-wlsec-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:9px}" +
      "#vwaOverlay .vwa-wlsec-title{margin:0;font-family:Kanit,sans-serif;font-size:.9rem;font-weight:500;color:var(--vw-text-strong,#fff)}" +
      "#vwaOverlay .vwa-settings{max-width:740px}" +
      "#vwaOverlay .vwa-settings .vwa-card{margin-bottom:14px}" +
      "#vwaOverlay .vwa-setblock{background:var(--vw-input-bg,rgba(255,255,255,.04));" +
      "border:1px solid var(--vw-border,rgba(255,255,255,.08));border-radius:14px;padding:2px 18px 14px;margin-bottom:16px}" +
      "#vwaOverlay .vwa-sethead{padding:14px 0 9px;border-bottom:1px solid var(--vw-border,rgba(255,255,255,.08))}" +
      "#vwaOverlay .vwa-set-title{margin:0;font-family:Kanit,sans-serif;font-size:1rem;font-weight:500;color:var(--vw-text-strong,#fff)}" +
      "#vwaOverlay .vwa-set-hint{font-family:Kanit,sans-serif;font-size:.7rem;color:var(--vw-muted,rgba(255,255,255,.45));margin-top:2px}" +
      "#vwaOverlay .vwa-setrow{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:11px 0;" +
      "border-bottom:1px solid var(--vw-border,rgba(255,255,255,.06));font-family:Kanit,sans-serif;min-width:0}" +
      "#vwaOverlay .vwa-setrow:last-child{border-bottom:0;padding-bottom:4px}" +
      "#vwaOverlay .vwa-setrow-stack{flex-direction:column;align-items:stretch;gap:7px}" +
      "#vwaOverlay .vwa-setlabel{min-width:0;flex:1}" +
      "#vwaOverlay .vwa-setname{font-size:.82rem;font-weight:300;color:var(--vw-text,#eaeaea)}" +
      "#vwaOverlay .vwa-sethint{font-size:.68rem;color:var(--vw-muted,rgba(255,255,255,.45));margin-top:2px;line-height:1.4}" +
      "#vwaOverlay .vwa-setrow .vwa-input{width:230px;flex:none;border-radius:9px}" +
      "#vwaOverlay .vwa-setrow .vwa-textarea{width:100%;flex:none;border-radius:10px;padding:9px 12px;" +
      "min-height:78px;resize:vertical;line-height:1.45;font-family:Kanit,sans-serif}" +
      "#vwaOverlay .vwa-setactions{display:flex;justify-content:flex-end;padding-top:11px}" +
      "#vwaOverlay .vwa-setnote{font-family:Kanit,sans-serif;font-size:.7rem;color:var(--vw-muted,rgba(255,255,255,.45));" +
      "padding-top:9px;margin-top:2px;border-top:1px solid var(--vw-border,rgba(255,255,255,.06))}" +
      "#vwaOverlay .vwa-inline{display:flex;align-items:center;gap:6px;flex:none;min-width:0}" +
      "#vwaOverlay .vwa-inline .vwa-input{width:190px}" +
      "#vwaOverlay .vwa-inline-link{color:var(--vw-text,#eaeaea);text-decoration:underline}" +
      "#vwaOverlay .vwa-setcheck{display:flex;align-items:center;gap:9px;font-family:Kanit,sans-serif;" +
      "font-size:.78rem;font-weight:300;color:var(--vw-text,#eaeaea);padding:8px 0;cursor:pointer}" +
      "#vwaOverlay .vwa-setcheck.disabled{opacity:.45}" +
      "#vwaOverlay .vwa-setpic{width:52px;height:52px;flex:none;border-radius:50%;overflow:hidden;" +
      "background:var(--vw-chip-bg,rgba(255,255,255,.1));display:flex;align-items:center;justify-content:center;" +
      "font-family:Kanit,sans-serif;font-size:1.1rem;color:var(--vw-text-strong,#fff)}" +
      "#vwaOverlay .vwa-setpic img{width:100%;height:100%;object-fit:cover;display:block}" +
      "#vwaOverlay .vwa-setpic-bn{width:132px;height:53px;border-radius:8px;font-size:.62rem;" +
      "color:var(--vw-muted,rgba(255,255,255,.45));text-align:center}" +
      "#vwaOverlay .vwa-picctl{display:flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end}" +
      "#vwaOverlay .vwa-file{display:none}" +
      "#vwaOverlay .vwa-setactions .app-sidebar-import-btn,#vwaOverlay .vwa-inline .app-sidebar-import-btn," +
      "#vwaOverlay .vwa-setrow .app-sidebar-import-btn{width:auto!important;margin:0!important;padding:7px 16px!important;flex:none}" +
      "#vwaOverlay .vwa-mini{border:1px solid var(--vw-chip-border,rgba(255,255,255,.16));border-radius:99px;" +
      "background:var(--vw-chip-bg,rgba(255,255,255,.06));color:var(--vw-text,#eaeaea);padding:4px 10px;" +
      "font-family:Kanit,sans-serif;font-size:.66rem;cursor:pointer}" +
      "#vwaOverlay .vwa-mini:hover{background:var(--vw-hover-strong,rgba(255,255,255,.14))}" +
      "#vwaOverlay .vwa-mini-btn{padding:7px 12px!important;margin:0!important;font-size:.72rem!important;flex:none}" +
      "#vwaOverlay .vwa-seg{display:flex;gap:3px;padding:3px;border-radius:99px;background:var(--vw-chip-bg,rgba(255,255,255,.06));" +
      "border:1px solid var(--vw-border,rgba(255,255,255,.08));flex-wrap:wrap;justify-content:flex-end}" +
      "#vwaOverlay .vwa-seg-opt{border:0;background:none;border-radius:99px;padding:5px 11px;cursor:pointer;" +
      "font-family:Kanit,sans-serif;font-size:.7rem;color:var(--vw-muted,rgba(255,255,255,.5))}" +
      "#vwaOverlay .vwa-seg-opt.on{background:var(--vw-hover-strong,rgba(255,255,255,.16));color:var(--vw-text-strong,#fff)}" +
      "#vwaOverlay .vwa-setrow .vwa-seg{flex:none}" +
      "#vwaOverlay .vwa-logout{margin:0}" +
      "#vwaOverlay .vwa-sep{border-top:1px solid var(--vw-border,rgba(255,255,255,.08));margin:14px 0}" +
      "#vwaOverlay .vwa-token{background:var(--vw-input-bg,rgba(255,255,255,.05));border:1px solid var(--vw-border-strong,rgba(255,255,255,.16));" +
      "border-radius:12px;padding:12px;margin-bottom:12px}" +
      "#vwaOverlay .vwa-token-code{display:block;font-family:monospace;font-size:.76rem;word-break:break-all;" +
      "color:var(--vw-text-strong,#fff);background:var(--vw-chip-bg,rgba(255,255,255,.07));border-radius:8px;" +
      "padding:7px 9px;margin:6px 0 8px;user-select:all}" +
      "#vwaOverlay .vwa-logout{margin:14px 0 0}" +
      "#vwaOverlay .app-sidebar-import-btn:disabled{opacity:.45;cursor:not-allowed}" +
      "@media (max-width:760px){" +
      "#vwaOverlay .vws-modal.vwa-wide{width:100%;max-height:92vh}" +
      "#vwaOverlay .vwa-cover{height:150px}" +
      "#vwaOverlay .vwa-head{margin:-41px 14px 0;gap:12px;min-height:41px}" +
      "#vwaOverlay .vwa-big-avatar{width:82px;height:82px;border-width:3px;font-size:1.5rem}" +
      "#vwaOverlay .vwa-headtext{padding-bottom:0}" +
      "#vwaOverlay .vwa-name{font-size:1.4rem}" +
      "#vwaOverlay .vwa-handle{font-size:.74rem}" +
      "#vwaOverlay .vwa-statuspill{font-size:.66rem;margin-top:6px}" +
      "#vwaOverlay .vwa-wl-grid{grid-template-columns:repeat(auto-fill,minmax(118px,1fr));gap:12px}" +
      "#vwaOverlay .vwa-top-actions{top:10px;right:10px;gap:6px}" +
      "#vwaOverlay .vwa-edit{padding:6px 10px;font-size:.68rem}" +
      "#vwaOverlay .vwa-x{width:28px;height:28px;font-size:1rem}" +
      "#vwaOverlay .vwa-sheet-tabs{padding:10px 14px 0;gap:16px;margin-top:12px}" +
      "#vwaOverlay .vwa-sheet-tab{font-size:.82rem;padding-bottom:10px}" +
      "#vwaOverlay .vwa-sheet-body{padding:14px 14px 22px}" +
      "#vwaOverlay .vwa-grid{grid-template-columns:minmax(0,1fr);gap:14px}" +
      "#vwaOverlay .vwa-preview .vwa-tile{width:92px}" +
      "#vwaOverlay .vwa-settings{max-width:none}" +
      "#vwaOverlay .vwa-setblock{padding:2px 13px 12px}" +
      "#vwaOverlay .vwa-setrow{flex-wrap:wrap;gap:8px}" +
      "#vwaOverlay .vwa-setrow .vwa-input{width:100%}" +
      "#vwaOverlay .vwa-setrow .vwa-textarea{width:100%}" +
      "#vwaOverlay .vwa-inline{width:100%}" +
      "#vwaOverlay .vwa-inline .vwa-input{flex:1;width:auto}" +
      "#vwaOverlay .vwa-picctl{width:100%;justify-content:flex-start}" +
      "#vwaOverlay .vwa-setpic-bn{width:110px;height:44px}" +
      "#vwaOverlay .vwa-setrow .vwa-seg{width:100%;justify-content:flex-start}" +
      "#vwaOverlay .vwa-email{justify-content:flex-end}" +
      "}" +
      ".vwnet-overlay{position:fixed;inset:0;z-index:100001;display:flex;align-items:center;justify-content:center;" +
      "background:rgba(0,0,0,.62);padding:20px;backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)}" +
      ".vwnet-card{width:min(420px,100%);background:var(--vw-panel,#1a1a1a);color:var(--vw-text,#eaeaea);" +
      "border:1px solid var(--vw-border-strong,rgba(255,255,255,.16));border-radius:18px;padding:22px 22px 18px;" +
      "font-family:Kanit,sans-serif;box-shadow:0 24px 70px rgba(0,0,0,.55);text-align:center}" +
      ".vwnet-icon{width:42px;height:42px;border-radius:50%;margin:0 auto 12px;display:flex;align-items:center;" +
      "justify-content:center;background:rgba(255,90,90,.16);color:#ff8a8a;font-size:1.3rem;font-weight:700}" +
      ".vwnet-card h3{margin:0 0 6px;font-size:1.05rem;font-weight:500}" +
      ".vwnet-card p{margin:0 0 16px;font-size:.8rem;line-height:1.5;color:var(--vw-muted,rgba(255,255,255,.55))}" +
      ".vwnet-actions{display:flex;align-items:center;justify-content:center;gap:14px}" +
      ".vwnet-retry{width:auto!important;padding:8px 22px!important;margin:0!important}" +
      ".vwnet-close{margin:0!important;padding:6px 10px!important;border:0!important;background:none!important;" +
      "cursor:pointer;color:var(--vw-muted,rgba(255,255,255,.55))!important;text-decoration:underline}" +
      /* Full-page settings layout (Boss finish of Worker slice: JS landed, CSS was the missing step) */
      "#vwSettings.vws-fullpage{padding:0;background:var(--vw-panel,#141414);backdrop-filter:none;-webkit-backdrop-filter:none}" +
      "#vwSettings.vws-fullpage .vws-modal{width:100%;height:100%;max-height:none;border-radius:0;border:0;box-shadow:none}" +
      "#vwSettings .vws-dup-title{display:none!important}" +
      "#vwSettings .vws-body>[data-vws-pane]{display:none}" +
      "#vwSettings .vws-body>[data-vws-pane].vws-pane-on{display:block}" +
      "#vwSettings .vwa-setrow-stack{flex-direction:column;align-items:stretch;gap:7px}" +
      "#vwSettings.vws-fullpage .vws-header{flex:none}" +
      "#vwSettings .vws-anilink{margin-top:14px;padding-top:14px;border-top:1px solid var(--vw-border,rgba(255,255,255,.08));font-family:Kanit,sans-serif}" +
      "#vwSettings .vws-anilink-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:9px}" +
      "#vwSettings .vws-anilink-title{font-size:.86rem;font-weight:500;color:var(--vw-text-strong,#fff)}" +
      "#vwSettings .vws-anilink-badge{display:inline-flex;align-items:center;font-size:.66rem;font-weight:500;letter-spacing:0;text-transform:none;padding:4px 10px;border-radius:99px;line-height:1;" +
      "border:1px solid var(--vw-border,rgba(255,255,255,.12));color:var(--vw-muted,rgba(255,255,255,.55));background:var(--vw-chip-bg,rgba(255,255,255,.05))}" +
      "#vwSettings .vws-anilink-badge.on{color:var(--vw-text,#eaeaea);border-color:var(--vw-border,rgba(255,255,255,.12));background:var(--vw-chip-bg,rgba(255,255,255,.05))}" +
      "#vwSettings .vws-anilink-acc{display:flex;align-items:center;gap:10px;margin-bottom:9px}" +
      "#vwSettings .vws-anilink-av{width:34px;height:34px;border-radius:50%;object-fit:cover;flex:none;background:var(--vw-chip-bg,rgba(255,255,255,.08))}" +
      "#vwSettings .vws-anilink-id{min-width:0;display:flex;flex-direction:column;gap:2px}" +
      "#vwSettings .vws-anilink-name{font-size:.82rem;font-weight:500;color:var(--vw-text-strong,#fff)}" +
      "#vwSettings .vws-anilink-sub{font-size:.66rem;color:var(--vw-muted,rgba(255,255,255,.45));line-height:1.35}" +
      "#vwSettings .vws-anilink-hint{font-size:.7rem;line-height:1.45;color:var(--vw-muted,rgba(255,255,255,.52));margin:0 0 10px}" +
      "#vwSettings .vws-anilink-actions{display:flex;gap:8px;flex-wrap:wrap}" +
      "#vwSettings .vws-anilink-actions .app-sidebar-import-btn{width:auto!important;margin:0!important;padding:7px 14px!important}" +
      "#vwSettings .vws-anilink-out{opacity:.8}" +
      "#vwSettings .vws-aside-ani{display:block;font-size:.64rem;color:#9cceff;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      "#vwSettings .vws-back{width:auto;height:auto;border-radius:99px;padding:7px 16px;font-size:.78rem}" +
      "#vwSettings .vws-page{display:flex;flex:1;min-height:0}" +
      "#vwSettings .vws-page-nav{width:232px;flex:none;border-right:1px solid var(--vw-border,rgba(255,255,255,.08));" +
      "padding:18px 14px;overflow-y:auto;font-family:Kanit,sans-serif}" +
      "#vwSettings .vws-navgroup{margin-bottom:14px}" +
      "#vwSettings .vws-navgroup-label{font-size:.62rem;font-weight:700;letter-spacing:.14em;text-transform:uppercase;" +
      "color:var(--vw-muted,rgba(255,255,255,.4));margin:0 10px 7px}" +
      "#vwSettings .vws-navlink{display:block;width:100%;text-align:left;padding:9px 14px;border-radius:10px;border:0;" +
      "background:none;color:var(--vw-muted,rgba(255,255,255,.6));font-family:Kanit,sans-serif;font-size:.86rem;cursor:pointer}" +
      "#vwSettings .vws-navlink:hover{color:var(--vw-text-strong,#fff)}" +
      "#vwSettings .vws-navlink.on{background:var(--vw-hover-strong,rgba(255,255,255,.13));color:var(--vw-text-strong,#fff)}" +
      "#vwSettings .vws-page-main{flex:1;min-width:0;display:flex;flex-direction:column}" +
      "#vwSettings .vws-page-main .vws-body{flex:1;overflow-y:auto;padding:22px 28px 44px}" +
      "#vwSettings .vws-page-main .vws-body>*{max-width:860px;margin-left:auto;margin-right:auto}" +
      "#vwSettings .vws-site-card{background:var(--vw-input-bg,rgba(255,255,255,.04));border:1px solid var(--vw-border,rgba(255,255,255,.08));" +
      "border-radius:14px;padding:16px 18px;margin-bottom:16px}" +
      "#vwSettings .vws-subhead{margin-top:16px}" +
      "#vwSettings .vws-acct-top{display:flex;align-items:center;gap:14px;padding:14px 0 6px;font-family:Kanit,sans-serif}" +
      "#vwSettings .vws-acct-av{width:52px;height:52px;flex:none;border-radius:50%;overflow:hidden;" +
      "background:var(--vw-chip-bg,rgba(255,255,255,.1));display:flex;align-items:center;justify-content:center;" +
      "font-size:1.1rem;color:var(--vw-text-strong,#fff)}" +
      "#vwSettings .vws-acct-av img{width:100%;height:100%;object-fit:cover;display:block}" +
      "#vwSettings .vws-acct-id{min-width:0;flex:1}" +
      "#vwSettings .vws-acct-name{font-size:1rem;font-weight:500;color:var(--vw-text-strong,#fff);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      "#vwSettings .vws-acct-handle{font-size:.74rem;color:var(--vw-muted,rgba(255,255,255,.5));margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      "#vwSettings .vws-pill{flex:none;border:1px solid var(--vw-chip-border,rgba(255,255,255,.18));border-radius:99px;" +
      "background:var(--vw-chip-bg,rgba(255,255,255,.06));color:var(--vw-text,#eaeaea);padding:7px 16px;font-family:Kanit,sans-serif;font-size:.75rem;cursor:pointer}" +
      "#vwSettings .vws-pill:hover{background:var(--vw-hover-strong,rgba(255,255,255,.14))}" +
      "#vwSettings .vws-value{font-variant-numeric:tabular-nums;color:var(--vw-text,#eaeaea)}" +
      "#vwSettings .vws-email{display:flex;align-items:center;gap:8px;justify-content:flex-end;flex-wrap:wrap;font-family:Kanit,sans-serif}" +
      "#vwSettings .vws-email-addr{font-variant-numeric:tabular-nums;font-size:.82rem;color:var(--vw-text,#eaeaea)}" +
      "#vwSettings .vws-email-badge{color:var(--vw-muted,rgba(255,255,255,.45));font-size:.7rem;white-space:nowrap}" +
      "#vwSettings .vws-eye{border:1px solid var(--vw-chip-border,rgba(255,255,255,.16));background:var(--vw-chip-bg,rgba(255,255,255,.06));" +
      "color:var(--vw-text,#eaeaea);border-radius:99px;padding:4px 10px;font-family:Kanit,sans-serif;font-size:.66rem;cursor:pointer}" +
      "#vwSettings .vws-eye:hover{background:var(--vw-hover-strong,rgba(255,255,255,.14))}" +
      "#vwSettings .vws-openbeh{display:flex;gap:3px;padding:3px;border-radius:99px;background:var(--vw-chip-bg,rgba(255,255,255,.06));" +
      "border:1px solid var(--vw-border,rgba(255,255,255,.08));flex:none;font-family:Kanit,sans-serif}" +
      "#vwSettings .vws-openbeh-btn{border:0;background:none;border-radius:99px;padding:6px 14px;cursor:pointer;" +
      "font-family:Kanit,sans-serif;font-size:.72rem;color:var(--vw-muted,rgba(255,255,255,.5));white-space:nowrap}" +
      "#vwSettings .vws-openbeh-btn.on{background:var(--vw-hover-strong,rgba(255,255,255,.16));color:var(--vw-text-strong,#fff)}" +
      "#vwSettings .vwa-setblock{background:var(--vw-input-bg,rgba(255,255,255,.04));border:1px solid var(--vw-border,rgba(255,255,255,.08));" +
      "border-radius:14px;padding:2px 18px 14px;margin-bottom:16px;font-family:Kanit,sans-serif}" +
      "#vwSettings .vwa-sethead{padding:14px 0 9px;border-bottom:1px solid var(--vw-border,rgba(255,255,255,.08))}" +
      "#vwSettings .vwa-set-title{margin:0;font-size:1rem;font-weight:500;color:var(--vw-text-strong,#fff)}" +
      "#vwSettings .vwa-set-hint{font-size:.7rem;color:var(--vw-muted,rgba(255,255,255,.45));margin-top:2px}" +
      "#vwSettings .vwa-setrow{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:11px 0;" +
      "border-bottom:1px solid var(--vw-border,rgba(255,255,255,.06));min-width:0}" +
      "#vwSettings .vwa-setrow:last-child{border-bottom:0;padding-bottom:4px}" +
      "#vwSettings .vwa-setlabel{min-width:0;flex:1}" +
      "#vwSettings .vwa-setname{font-size:.82rem;font-weight:300;color:var(--vw-text,#eaeaea)}" +
      "#vwSettings .vwa-sethint{font-size:.68rem;color:var(--vw-muted,rgba(255,255,255,.45));margin-top:2px;line-height:1.4}" +
      "#vwSettings .vwa-label{display:block;font-size:.64rem;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--vw-muted,rgba(255,255,255,.45));margin:0 0 5px 4px}" +
      "#vwSettings .vwa-input{width:230px;flex:none;padding:9px 14px;background:var(--vw-input-bg,rgba(255,255,255,.07));" +
      "border:1px solid var(--vw-input-border,rgba(255,255,255,.1));border-radius:9px;color:var(--vw-text,#eaeaea);" +
      "font-family:Kanit,sans-serif;font-size:.82rem;font-weight:300;outline:none;box-sizing:border-box}" +
      "#vwSettings .vwa-input:focus{border-color:var(--vw-active-border,rgba(255,255,255,.28))}" +
      "#vwSettings .vwa-textarea{width:100%;flex:none;border-radius:10px;padding:9px 12px;min-height:78px;resize:vertical;line-height:1.45;" +
      "background:var(--vw-input-bg,rgba(255,255,255,.07));border:1px solid var(--vw-input-border,rgba(255,255,255,.1));" +
      "color:var(--vw-text,#eaeaea);font-family:Kanit,sans-serif;font-size:.82rem;font-weight:300;outline:none;box-sizing:border-box}" +
      "#vwSettings .vwa-setactions{display:flex;justify-content:flex-end;padding-top:11px}" +
      "#vwSettings .vwa-setnote{font-size:.7rem;color:var(--vw-muted,rgba(255,255,255,.45));padding-top:9px;margin-top:2px;border-top:1px solid var(--vw-border,rgba(255,255,255,.06))}" +
      "#vwSettings .vwa-inline{display:flex;align-items:center;gap:6px;flex:none;min-width:0}" +
      "#vwSettings .vwa-inline .vwa-input{width:190px}" +
      "#vwSettings .vwa-check{display:flex;align-items:center;gap:8px;font-size:.75rem;color:var(--vw-muted,rgba(255,255,255,.55));margin:0 0 12px 4px;cursor:pointer}" +
      "#vwSettings .vwa-status{font-size:.72rem;min-height:1.2em;margin:8px 0;color:var(--vw-muted,rgba(255,255,255,.45))}" +
      "#vwSettings .vwa-status.err{color:#ff8a8a}#vwSettings .vwa-status.ok{color:#8affb0}" +
      "#vwSettings .vwa-setcheck{display:flex;align-items:center;gap:9px;font-size:.78rem;font-weight:300;color:var(--vw-text,#eaeaea);padding:8px 0;cursor:pointer}" +
      "#vwSettings .vwa-setcheck.disabled{opacity:.45}" +
      "#vwSettings .vwa-setpic{width:52px;height:52px;flex:none;border-radius:50%;overflow:hidden;background:var(--vw-chip-bg,rgba(255,255,255,.1));" +
      "display:flex;align-items:center;justify-content:center;font-size:1.1rem;color:var(--vw-text-strong,#fff)}" +
      "#vwSettings .vwa-setpic img{width:100%;height:100%;object-fit:cover;display:block}" +
      "#vwSettings .vwa-setpic-bn{width:132px;height:53px;border-radius:8px;font-size:.62rem;color:var(--vw-muted,rgba(255,255,255,.45));text-align:center}" +
      "#vwSettings .vwa-picctl{display:flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end}" +
      "#vwSettings .vwa-file{display:none}" +
      "#vwSettings .vwa-mini{border:1px solid var(--vw-chip-border,rgba(255,255,255,.16));border-radius:99px;background:var(--vw-chip-bg,rgba(255,255,255,.06));" +
      "color:var(--vw-text,#eaeaea);padding:4px 10px;font-family:Kanit,sans-serif;font-size:.66rem;cursor:pointer}" +
      "#vwSettings .vwa-mini:hover{background:var(--vw-hover-strong,rgba(255,255,255,.14))}" +
      "#vwSettings .vwa-mini-btn{padding:7px 12px!important;margin:0!important;font-size:.72rem!important;flex:none}" +
      "#vwSettings .vwa-seg{display:flex;gap:3px;padding:3px;border-radius:99px;background:var(--vw-chip-bg,rgba(255,255,255,.06));" +
      "border:1px solid var(--vw-border,rgba(255,255,255,.08));flex-wrap:wrap;justify-content:flex-end}" +
      "#vwSettings .vwa-seg-opt{border:0;background:none;border-radius:99px;padding:5px 11px;cursor:pointer;font-size:.7rem;color:var(--vw-muted,rgba(255,255,255,.5))}" +
      "#vwSettings .vwa-seg-opt.on{background:var(--vw-hover-strong,rgba(255,255,255,.16));color:var(--vw-text-strong,#fff)}" +
      "#vwSettings .vwa-token{background:var(--vw-input-bg,rgba(255,255,255,.05));border:1px solid var(--vw-border-strong,rgba(255,255,255,.16));border-radius:12px;padding:12px;margin-bottom:12px}" +
      "#vwSettings .vwa-token-code{display:block;font-family:monospace;font-size:.76rem;word-break:break-all;color:var(--vw-text-strong,#fff);" +
      "background:var(--vw-chip-bg,rgba(255,255,255,.07));border-radius:8px;padding:7px 9px;margin:6px 0 8px;user-select:all}" +
      "#vwSettings .app-sidebar-import-btn{width:auto!important;margin:0!important;padding:7px 16px!important;flex:none}" +
      "@media (max-width:900px){" +
      "#vwSettings .vws-page{flex-direction:column}" +
      "#vwSettings .vws-page-nav{width:auto;border-right:0;border-bottom:1px solid var(--vw-border,rgba(255,255,255,.08));padding:12px 14px 4px}" +
      "#vwSettings .vws-page-navlist{display:flex;gap:6px;overflow-x:auto;padding-bottom:8px}" +
      "#vwSettings .vws-navgroup{display:flex;gap:6px;flex:none;margin-bottom:0}" +
      "#vwSettings .vws-navgroup-label{display:none}" +
      "#vwSettings .vws-navlink{width:auto;white-space:nowrap}" +
      "#vwSettings .vws-page-main .vws-body{padding:16px 14px 36px}" +
      "#vwSettings .vwa-setrow{flex-wrap:wrap;gap:8px}" +
      "#vwSettings .vwa-setrow .vwa-input{width:100%}" +
      "#vwSettings .vwa-inline{width:100%}" +
      "#vwSettings .vwa-inline .vwa-input{flex:1;width:auto}" +
      "#vwSettings .vwa-picctl{width:100%;justify-content:flex-start}" +
      "#vwSettings .vwa-setpic-bn{width:110px;height:44px}" +
      "#vwSettings .vws-openbeh{flex-wrap:wrap}" +
      "}";
    var style = document.createElement("style");
    style.id = "vwaStyle";
    style.textContent = css;
    document.head.appendChild(style);
  }

  /* ───────────────────────────────── init ────────────────────────────────── */

  window.addEventListener("storage", function (e) {
    if (e.key !== LS_KEY) return;
    try {
      var v = JSON.parse(localStorage.getItem(LS_KEY) || "null");
      state = v && v.session ? v : null;
    } catch (_) { state = null; }
    pData = null;
    profileBusy = false;
    pDataFailed = false;
    sheetTab = "overview";
    tokenFocus = false;
    sessionTemporary = !!(state && state.user && state.user.temporary);
    if (!state) { pane = ""; tab = "login"; }
    if (state && state.session) startPresence();
    else stopPresence();
    applyRail();
    try { window.dispatchEvent(new CustomEvent("vw-account-changed")); } catch (_) {}
    if (overlay && overlay.classList.contains("vws-open")) render();
    else if (settingsPageIsOpen()) renderSettingsPage();
  });

  // What-I'm-watching feed from bandit-player: repaint the pill and push the
  // optional Virobox custom status.
  window.addEventListener("vw-watching-change", function () {
    if (!state) return;
    refreshHeaderPill();
    pushWatchingStatus().catch(function (e) {
      showNetPopup(e, pushWatchingStatus);
    });
  });

  window.addEventListener("vw-anilist-changed", function () {
    if (settingsPageIsOpen()) renderSettingsPage();
  });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && settingsPageIsOpen() && settingsNavActive === "imports") {
      autoSyncAniList();
    }
  });

  // Watchlist changes from anywhere while the profile tab is open.
  window.addEventListener("vwl-updated", function () {
    if (overlay && overlay.classList.contains("vws-open") && state && sheetTab === "watchlist") {
      repaintIfIdle();
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initSettingsPage);
  } else {
    initSettingsPage();
  }

  document.addEventListener("visibilitychange", helloPresence);
  window.addEventListener("online", helloPresence);
  window.addEventListener("pageshow", function () {
    if (!state || !state.session) return;
    startPresence();
    helloPresence();
  });
  window.addEventListener("pagehide", function () {
    if (!state || !state.session) return;
    stopPresence();
    var s = session();
    try {
      fetch(authBase() + "/vc-chat/auth/offline", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + s },
        body: "{}",
        mode: "cors",
        keepalive: true,
        cache: "no-store",
      }).catch(function () {});
    } catch (_) {}
    var prev = watchingPrev();
    if (prev !== null) {
      try { localStorage.removeItem("vw_watching_now"); } catch (_) {}
      try { localStorage.removeItem(WATCH_PREV_KEY); } catch (_) {}
      try {
        fetch(authBase() + "/vc-chat/auth/statustext", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + s },
          body: JSON.stringify({ text: prev }),
          mode: "cors",
          keepalive: true,
          cache: "no-store",
        }).catch(function () {});
      } catch (_) {}
    }
  });

  applyRail();
  // A previous page may have closed while a title was open. Drop that stale
  // "Watching ..." key (playback re-announces itself when it resumes), then
  // restore any saved custom status left behind by an interrupted push.
  (function () {
    if (!watchingNow()) return;
    if (document.body.classList.contains("modal-open")) return;
    try { localStorage.removeItem("vw_watching_now"); } catch (_) {}
  })();
  if (state && state.session) {
    reconcileWatchingStatus();
    startPresence();
    pushWatchingStatus().catch(function () {});
    // Warm the profile payload (banner/layers) in the background so opening
    // the profile paints the banner immediately from cached data.
    setTimeout(function () { fetchProfile(true, true); }, 700);
  }
  try { window.dispatchEvent(new CustomEvent("vw-account-changed")); } catch (_) {}
})();
