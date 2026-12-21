/**
 * popup-guard.js — shared ad defense for Virowatch.
 *
 * Hard-replaces window.open in the TOP window: every script-opened popup in
 * our page context gets null, logged once. There is no call-stack heuristic:
 * our own user-gesture flows call window.vwPopupGuard.open() explicitly
 * (AniList links in airing.js, AniList auth in anilist.js, the KazoQueue
 * handoff and the MegaPlay 1x1 gesture sink in anikoto-loader.js). That
 * opt-in is itself allowlisted — anilist.co, the KazoQueue handoff origin and
 * about:blank only — so a script cannot reuse it as a popup channel.
 *
 * Also strips provider-injected inline onclick="window.open(...)" or
 * onclick="vwPopupGuard.open(...)" attributes on click (click vaccine).
 * Native target="_blank" anchors stay untouched — they do not go through
 * window.open.
 *
 * Honest limit: ads fired from inside a provider iframe (VidCore injectAd /
 * fireAd) run in the frame's own context and cannot be blocked from here.
 */
(function () {
  "use strict";
  if (window.vwPopupGuard && window.vwPopupGuard.installed) return;

  var nativeOpen = window.open;
  if (typeof nativeOpen !== "function") return;

  var blocked = 0;
  var allowed = 0;
  var logged = false;

  // The only targets our own popup flows may open.
  var ALLOW_HOSTS = ["anilist.co"];
  var ALLOW_ORIGINS = ["https://kazoqueue.kazoqueue.workers.dev"];

  function noteBlock() {
    blocked++;
    if (!logged) {
      logged = true;
      try { console.info("[popup-guard] blocked a popup attempt"); } catch (_) {}
    }
  }

  function block() {
    noteBlock();
    return null;
  }

  function isAllowedUrl(url) {
    if (typeof url !== "string" || !url) return false;
    if (url === "about:blank") return true;
    var u;
    try { u = new URL(url, location.href); } catch (_) { return false; }
    if (u.protocol !== "https:") return false;
    for (var i = 0; i < ALLOW_ORIGINS.length; i++) {
      if (u.origin === ALLOW_ORIGINS[i]) return true;
    }
    var host = u.hostname.toLowerCase();
    for (var j = 0; j < ALLOW_HOSTS.length; j++) {
      if (host === ALLOW_HOSTS[j]) return true;
    }
    return false;
  }

  // Explicit opt-in for the app's own popup flows; anything else is blocked
  // exactly like the override.
  function open(url, target, features) {
    if (!isAllowedUrl(url)) return block();
    allowed++;
    return nativeOpen.call(window, url, target, features);
  }

  function guard() {
    return block();
  }

  var ok = false;
  try {
    Object.defineProperty(window, "open", {
      value: guard,
      writable: false,
      configurable: false,
    });
    ok = window.open === guard;
  } catch (_) {
    try {
      window.open = guard;
      ok = window.open === guard;
    } catch (_) {}
  }
  if (!ok) return;

  window.vwPopupGuard = {
    installed: true,
    open: open,
    blocked: function () { return blocked; },
    allowed: function () { return allowed; },
  };

  // Click vaccine: drop inline handlers injected by providers that open popups.
  document.addEventListener(
    "click",
    function (e) {
      var el = e.target;
      if (!el || typeof el.closest !== "function") return;
      var withAttr = el.closest("[onclick]");
      if (!withAttr) return;
      var code = withAttr.getAttribute("onclick") || "";
      if (/window\s*\.\s*open|vwPopupGuard\s*\.\s*open/.test(code)) {
        withAttr.removeAttribute("onclick");
        noteBlock();
      }
    },
    true,
  );
})();
