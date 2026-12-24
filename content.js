(function () {
  "use strict";
  // Backend base: virobox.cc's external API. The phone path is gone - GitHub
  // Pages is https, so http LAN calls are blocked there anyway; when virobox
  // is down the in-page fallback runs. One resolver for search.js, library.js
  // and searchui.js; localStorage override wins (local testing).
  function bases() {
    return ["https://virobox.cc/api/vw"];
  }
  var SESSION_KEY = "vw_backend_base";
  var pending = null;
  function clean(s) { return String(s || "").replace(/\/+$/, ""); }
  function override() {
    try { return clean(localStorage.getItem("vw_search_server")); } catch (_) { return ""; }
  }
  function cached() {
    try { return clean(sessionStorage.getItem(SESSION_KEY)); } catch (_) { return ""; }
  }
  function remember(base) {
    try { sessionStorage.setItem(SESSION_KEY, base); } catch (_) {}
  }
  function ping(base) {
    return new Promise(function (resolve) {
      var done = false, ctrl = null, timer = 0;
      function finish(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ok);
      }
      try { ctrl = new AbortController(); } catch (_) {}
      timer = setTimeout(function () {
        try { if (ctrl) ctrl.abort(); } catch (_) {}
        finish(false);
      }, 1100);
      try {
        fetch(base + "/ping", {
          signal: ctrl && ctrl.signal,
          cache: "no-store",
          mode: "cors",
        }).then(function (r) { finish(!!r && r.ok); })
          .catch(function () { finish(false); });
      } catch (_) { finish(false); }
    });
  }
  window.viroBackendBase = function () {
    var o = override();
    if (o) return Promise.resolve(o);
    var c = cached();
    if (c) return Promise.resolve(c);
    // Single fixed API origin: use it immediately. Pinging first delayed every
    // backend request by a full round-trip (measured 1.1s) and callers already
    // have their own in-page fallback when the fetch fails.
    var base = bases()[0] || "";
    if (base) remember(base);
    return Promise.resolve(base);
  };

  // ViroBox external API gate: challenge -> HMAC proof -> 30-min token.
  // The app key is assembled at runtime; it is a public-site deterrent, not
  // a secret (real identity would be a ViroBox account).
  var KEY_CODES = [18,73,29,72,30,75,31,25,24,27,19,31,26,75,79,76,24,31,76,26,24,26,26,25,19,29,25,25,79,19,29,75,72,26,76,73,29,24,73,28,28,28,29,27,24,73,18,75,75,28,28,18,30,72,27,78,19,24,26,76,18,78,30,29];
  var KEY_XOR = 42;
  var TOKEN_KEY = "vw_api_token";
  // Account-bound auth: flip once Worker 2's CORS/proxy probe is green.
  var ACCOUNT_UPGRADE = false;
  var pendingToken = null, pendingBase = "", tokenRefreshTimer = 0;
  function appKey() {
    var s = "";
    for (var i = 0; i < KEY_CODES.length; i++) s += String.fromCharCode(KEY_CODES[i] ^ KEY_XOR);
    return s;
  }
  function hex(buf) {
    var b = new Uint8Array(buf), s = "";
    for (var i = 0; i < b.length; i++) s += (b[i] < 16 ? "0" : "") + b[i].toString(16);
    return s;
  }
  function cachedToken(base) {
    try {
      var v = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || "null");
      if (v && v.base === base && v.exp > Date.now() + 60000) return v.token;
    } catch (_) {}
    return "";
  }
  function clearCachedToken(base) {
    clearTimeout(tokenRefreshTimer);
    tokenRefreshTimer = 0;
    try {
      var v = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || "null");
      if (!base || !v || v.base === base) sessionStorage.removeItem(TOKEN_KEY);
    } catch (_) {
      try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) {}
    }
  }
  async function mintTokenOnce(base) {
    var cr = await fetch(base + "/challenge?app=virowatch", { cache: "no-store" });
    if (!cr.ok) {
      var ce = new Error("challenge " + cr.status);
      ce.status = cr.status;
      throw ce;
    }
    var ch = await cr.json();
    if (!ch || !ch.nonce || ch.ts == null) {
      var ie = new Error("challenge invalid");
      ie.retry = true;
      throw ie;
    }
    var enc = new TextEncoder();
    var k = await crypto.subtle.importKey("raw", enc.encode(appKey()),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    var mac = hex(await crypto.subtle.sign("HMAC", k,
      enc.encode("virowatch." + ch.nonce + "." + ch.ts)));
    var r = await fetch(base + "/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: "virowatch", nonce: ch.nonce, ts: ch.ts, mac: mac }),
    });
    if (!r.ok) {
      var te = new Error("token " + r.status);
      te.status = r.status;
      throw te;
    }
    var data = await r.json();
    if (!data || !data.token) throw new Error("token missing");
    var expiresIn = Number(data.expiresIn) || 1800;
    try {
      sessionStorage.setItem(TOKEN_KEY, JSON.stringify({
        base: base, token: data.token,
        exp: Date.now() + expiresIn * 1000,
      }));
    } catch (_) {}
    // Keep sessionStorage fresh ahead of expiry: HLS xhrSetup reads the token
    // synchronously, so long playback must not be left holding an expired one.
    clearTimeout(tokenRefreshTimer);
    tokenRefreshTimer = setTimeout(function () {
      clearCachedToken(base);
      pendingToken = null;
      window.viroApiHeaders().catch(function () {});
    }, Math.max(60000, (expiresIn - 120) * 1000));
    return data.token;
  }
  async function mintToken(base) {
    var hit = cachedToken(base);
    if (hit) return hit;
    try {
      return await mintTokenOnce(base);
    } catch (e) {
      // A used/expired challenge nonce (or a dropped token reply) 401s once;
      // retry with a fresh challenge instead of leaving the page unauthenticated.
      if (e && (e.retry || e.status === 401)) {
        clearCachedToken(base);
        return await mintTokenOnce(base);
      }
      throw e;
    }
  }
  window.viroClearApiToken = function (base) {
    clearCachedToken(base || "");
    pendingToken = null;
  };
  // Fetch a guarded /api/vw URL, attaching the app token and retrying once
  // with a fresh token if the server rejects it with 401.
  window.viroApiFetch = async function (url, opts) {
    opts = opts || {};
    for (var attempt = 0; attempt < 2; attempt++) {
      var auth = window.viroApiHeaders ? await window.viroApiHeaders() : {};
      var headers = Object.assign({}, opts.headers || {}, auth || {});
      var r = await fetch(url, Object.assign({}, opts, { headers: headers }));
      if (r.status === 401 && attempt === 0) {
        window.viroClearApiToken();
        continue;
      }
      return r;
    }
  };
  window.viroApiHeaders = function () {
    if (ACCOUNT_UPGRADE) {
      try {
        var account = window.vwAccountAuthHeader && window.vwAccountAuthHeader();
        // One Authorization slot: an account session replaces the app token.
        if (account && account.Authorization) return Promise.resolve(account);
      } catch (_) {}
    }
    return window.viroBackendBase().then(function (base) {
      if (base.indexOf("/api/vw") < 0) return {}; // direct phone: no gate
      if (!pendingToken || pendingBase !== base) {
        pendingBase = base;
        pendingToken = mintToken(base).then(
          function (t) { pendingToken = null; return t; },
          function () { pendingToken = null; return ""; },
        );
      }
      return pendingToken.then(function (t) {
        return t ? { Authorization: "VWToken " + t } : {};
      });
    });
  };
})();
document.addEventListener("DOMContentLoaded", async () => {
  const RESERVED_KEYS = [
    "title",
    "image",
    "video",
    "episodeTitles",
    "customDownloads",
    "dubbed",
    "dubbedepisodetitle",
    "dubbedcustomdownloads",
  ];
  const hardRefreshBtn = document.getElementById("refreshPageBtn");
  if (hardRefreshBtn) {
    hardRefreshBtn.addEventListener("click", () => window.location.reload());
  }

  // Load all data into one object
  window.mediaData = {
    movies: window.movies || {},
    shows: window.shows || {},
    anime: window.anime || {},
  };

  const linkEl = document.getElementById("themeStylesheet");
  const THEME_VER = "18";
  const THEME_HREF = {
    auto: null,
    "desktop-dark": "virostyle.css?v=" + THEME_VER,
    "desktop-light": "virostyle-light.css?v=" + THEME_VER,
    "mobile-dark": "virostyle2.css?v=" + THEME_VER,
    "mobile-light": "virostyle2-light.css?v=" + THEME_VER,
  };
  const spinner = document.getElementById("videoSpinner");

  // Global State
  let cat = null,
    mov = null,
    season = null,
    ep = 0,
    dubbed = false,
    timer;

  function isMobileViewport() {
    const w = window.innerWidth,
      h = window.innerHeight;
    return w <= 768 || w / h <= 9 / 16;
  }
  function validThemeKey(key) {
    if (key === "auto" || THEME_HREF[key]) return true;
    return typeof key === "string" && !key.includes("..") &&
      /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9._-]+\.css(?:\?[A-Za-z0-9=&._-]*)?$/.test(key);
  }

  function resolveThemeHref(key) {
    if (!validThemeKey(key)) key = "auto";
    if (key === "auto")
      return (isMobileViewport() ? "virostyle2.css" : "virostyle.css") +
        "?v=" + THEME_VER;

    // Built-in key maps to its local stylesheet; custom themes must be a
    // safe relative .css path so a poisoned localStorage value cannot pull CSS
    // from another origin.
    if (THEME_HREF[key]) return THEME_HREF[key];
    return key;
  }

  const themeSelect = document.getElementById("app-sidebar-theme-select");

  // Theme: apply by key or custom file path
  function applyTheme(key) {
    if (!validThemeKey(key)) key = "auto";
    if (linkEl) linkEl.href = resolveThemeHref(key);
    // Home UI (virohome.css) picks light/dark tokens from this attribute
    document.documentElement.setAttribute(
      "data-vw-theme",
      resolveThemeHref(key) || "",
    );
    localStorage.setItem("theme", key);

    if (themeSelect) {
      // Check if the option already exists in the dropdown
      let exists = Array.from(themeSelect.options).some(
        (opt) => opt.value === key,
      );

      // If it's a custom style and NOT in the dropdown yet, add it so it shows up
      if (!exists && key !== "auto" && !THEME_HREF[key]) {
        const opt = document.createElement("option");
        opt.value = key;
        opt.textContent =
          key.split("/").pop().replace(".css", "") + " (Custom)";
        themeSelect.appendChild(opt);
      }
      themeSelect.value = key;
    }
  }

  const saved = localStorage.getItem("theme");
  applyTheme(saved ? saved : "auto");

  if (themeSelect) {
    themeSelect.addEventListener("change", () => applyTheme(themeSelect.value));
  }

  // When theme is Auto, re-apply on resize so layout follows viewport
  window.addEventListener("resize", () => {
    if (localStorage.getItem("theme") === "auto" && linkEl) {
      linkEl.href = resolveThemeHref("auto");
      document.documentElement.setAttribute("data-vw-theme", linkEl.href);
    }
  });

  // --- Custom CSS (saved locally, inject into page, removable) ---
  const CUSTOM_CSS_KEY = "virowatch_custom_css";
  const customListEl = document.getElementById("app-custom-css-list");
  const customFileInput = document.getElementById("app-custom-css-file");
  const importCssBtn = document.getElementById("app-import-css-btn");

  function getCustomCssList() {
    try {
      return JSON.parse(localStorage.getItem(CUSTOM_CSS_KEY) || "[]");
    } catch (_) {
      return [];
    }
  }

  function saveCustomCssList(list) {
    localStorage.setItem(CUSTOM_CSS_KEY, JSON.stringify(list));
  }

  function applyCustomCss(list) {
    list.forEach((item) => {
      const existing = document.getElementById("custom-css-" + item.id);
      if (existing) existing.remove();
    });
    list.forEach((item) => {
      if (item.type === "inline") {
        const style = document.createElement("style");
        style.id = "custom-css-" + item.id;
        style.textContent = item.value;
        document.head.appendChild(style);
      } else if (item.type === "url" && item.value) {
        const link = document.createElement("link");
        link.id = "custom-css-" + item.id;
        link.rel = "stylesheet";
        link.href = item.value;
        document.head.appendChild(link);
      }
    });
  }

  function renderCustomCssList() {
    if (!customListEl) return;
    const list = getCustomCssList();
    customListEl.innerHTML = "";
    list.forEach((item) => {
      const row = document.createElement("div");
      row.className = "app-sidebar-custom-item";
      const name = document.createElement("span");
      name.title = item.name;
      name.textContent = item.name;
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "app-sidebar-custom-remove";
      removeBtn.setAttribute("aria-label", "Remove");
      removeBtn.dataset.id = item.id;
      removeBtn.addEventListener("click", () => {
        const arr = getCustomCssList().filter((i) => i.id !== item.id);
        saveCustomCssList(arr);
        applyCustomCss(arr);
        const el = document.getElementById("custom-css-" + item.id);
        if (el) el.remove();
        renderCustomCssList();
      });
      row.appendChild(name);
      row.appendChild(removeBtn);
      customListEl.appendChild(row);
    });
  }

  applyCustomCss(getCustomCssList());
  renderCustomCssList();

  if (importCssBtn && customFileInput) {
    importCssBtn.addEventListener("click", () => customFileInput.click());
    customFileInput.addEventListener("change", () => {
      const file = customFileInput.files && customFileInput.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const list = getCustomCssList();
        const id = "custom-" + Date.now();
        list.push({
          id,
          name: file.name || "Custom CSS",
          type: "inline",
          value: reader.result || "",
        });
        saveCustomCssList(list);
        applyCustomCss(list);
        renderCustomCssList();
      };
      reader.readAsText(file);
      customFileInput.value = "";
    });
  }

  // Publish the open embed to the Viro account status (same key
  // bandit-player.js writes for direct Movies/TV playback).
  function announceWatching(title) {
    title = String(title || "").trim();
    if (!title) return clearAnnouncedWatching();
    try {
      const cur = JSON.parse(localStorage.getItem("vw_watching_now") || "null");
      if (cur && cur.title === title) return;
      localStorage.setItem("vw_watching_now", JSON.stringify({
        title: title.slice(0, 160), kind: cat, at: Date.now(),
      }));
    } catch (_) { return; }
    try { window.dispatchEvent(new CustomEvent("vw-watching-change")); } catch (_) {}
  }

  function clearAnnouncedWatching() {
    try {
      if (!localStorage.getItem("vw_watching_now")) return;
      localStorage.removeItem("vw_watching_now");
    } catch (_) { return; }
    try { window.dispatchEvent(new CustomEvent("vw-watching-change")); } catch (_) {}
  }

  function publishCurrentWatching() {
    if (!cat || !mov) return clearAnnouncedWatching();
    if (cat === "shows" && (mov === "PITSORT" || mov === "IPTV")) return clearAnnouncedWatching();
    const info = window.mediaData && window.mediaData[cat] && window.mediaData[cat][mov];
    if (!info || !info.title) return;
    announceWatching(info.title);
  }

  // Save and Load State
  function saveState() {
    localStorage.setItem(
      "lastState",
      JSON.stringify({ cat, mov, season, ep, dubbed }),
    );
    updateContinueWatching();
    syncUrlToState();
    // Lets other modules (megaplay-backup.js, watchparty.js) know what's
    // playing without reaching into this closure's private state.
    window.dispatchEvent(
      new CustomEvent("vw-nowplaying", { detail: { cat, mov, season, ep, dubbed } }),
    );
  }

  // Keep the address bar in sync with what's playing, using the same
  // ?play=/?sk=/?ep=/?dub= format deeplink.js reads — so copying the URL
  // out of the bar works the same as a Discord bot "Watch in Virowatch"
  // link, instead of only working the other way around.
  function clearUrlParams() {
    if (!location.search) return;
    history.replaceState(null, "", location.pathname + location.hash);
  }
  function syncUrlToState() {
    let params;
    if (cat === "anime" && typeof mov === "string" && mov.indexOf("ANI_") === 0) {
      params = "play=" + mov + "&ep=" + (ep + 1);
    } else if (cat === "movies" && typeof mov === "string" && mov.indexOf("VDM_") === 0) {
      params = "play=" + mov;
    } else if (cat === "shows" && typeof mov === "string" && mov.indexOf("VDT_") === 0) {
      params = "play=" + mov + "&sk=" + (season || "S1") + "&ep=" + (ep + 1);
    } else if (mov === "PITSORT") {
      // Live stream: ?live=<tab>&i=<index in that tab> — deeplink.js opens
      // the same event, PitSport or PPTV (both live in PITSORT seasons).
      var liveTab = { PSLiveNow: "live", PSUpcoming: "upcoming", PS247: "247" }[season] || "live";
      params = "live=" + liveTab + "&i=" + (ep || 0);
    } else {
      // Lunora / live-sports titles aren't in deeplink.js's vocabulary
      return clearUrlParams();
    }
    if (dubbed) params += "&dub=1";
    history.replaceState(null, "", location.pathname + "?" + params + location.hash);
  }

  // custom-player-ui.js keys saved playback positions on this (resume
  // "where you left off" + clearing it once an episode is finished)
  window.vwCurrentEpisodeKey = function () {
    if (!cat || !mov || mov === "PITSORT") return null;
    return [cat, mov, season || "", ep || 0, dubbed ? 1 : 0].join("|");
  };

  // Continue watching list (drives the rail section in virohome.js)
  const CW_KEY = "vw_continue";
  function updateContinueWatching() {
    if (!cat || !mov || mov === "PITSORT") return; // live sports aren't resumable
    const info = mediaData[cat]?.[mov];
    if (!info) return;
    const data = activeData();
    const total = (
      dubbed && data?.dubbed?.length ? data.dubbed : data?.video || []
    ).length;
    const sData = season ? info[season] : null;
    const entry = {
      cat,
      mov,
      season,
      ep,
      dubbed,
      title: info.title || mov,
      image: info.image || "",
      total,
      seasonLabel:
        (sData && sData.chapter) ||
        (season && season.indexOf("ANI_") !== 0 ? season : ""),
      t: Date.now(),
    };
    // IP TV is temporarily removed (Phase 5); Live is PitSport only.
    // history.js keeps the full per-episode log (this list is per-title)
    if (window.vwHistoryAdd) window.vwHistoryAdd(entry);
    let list = [];
    try {
      list = JSON.parse(localStorage.getItem(CW_KEY) || "[]");
    } catch (_) {}
    list = list.filter((i) => !(i.cat === cat && i.mov === mov));
    list.unshift(entry);
    // 100 is a storage guard, not a display cap — the rail shows vw_cw_count
    localStorage.setItem(CW_KEY, JSON.stringify(list.slice(0, 100)));
    window.dispatchEvent(new CustomEvent("vw-cw-updated"));
  }

  // ── Anime playback progress (watchlist bar + Continue Watching) ────────
  // Cloudflare backup video reports exact currentTime; MegaPlay/Vidnest
  // embeds are cross-origin so we count visible playback time per episode
  // (24 min default unless the saved episode already has a duration).
  function animeProgressTotal() {
    const d = activeData();
    const v = dubbed && d?.dubbed?.length ? d.dubbed : d?.video || [];
    return v.length || 1;
  }
  function readAnimeProgress(key) {
    try {
      const list = JSON.parse(localStorage.getItem("vwl_watchlist") || "[]");
      for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].key === key) return list[i].progress || null;
      }
    } catch (_) {}
    return null;
  }
  function reportAnimeProgress(pos, dur, source, delta) {
    if (cat !== "anime" || !mov || !/^ANI_/.test(mov)) return;
    pos = Number(pos); dur = Number(dur);
    if (!isFinite(pos) || !isFinite(dur) || dur <= 0 || pos <= 0) return;
    pos = Math.min(pos, dur);
    const total = animeProgressTotal();
    const prog = {
      ep: ep || 0,
      total_eps: total,
      pos_s: Math.floor(pos),
      dur_s: Math.floor(dur),
      src: source || "embed",
      updated: Date.now(),
    };
    const d = Math.round(Number(delta) || 0);
    try { window.vwlSetProgress?.(mov, prog, d > 0 ? d : 0); } catch (_) {}
    // Keep the Continue Watching entry's time-left bar current too.
    try {
      const cw = JSON.parse(localStorage.getItem(CW_KEY) || "[]");
      const hit = cw.find((e) => e && e.cat === "anime" && e.mov === mov);
      if (hit) {
        hit.ep = ep || 0;
        hit.season = season || hit.season || "";
        hit.pos_s = prog.pos_s;
        hit.dur_s = prog.dur_s;
        hit.total = total > 1 ? total : hit.total;
        hit.t = Date.now();
        localStorage.setItem(CW_KEY, JSON.stringify(cw.slice(0, 100)));
        window.dispatchEvent(new CustomEvent("vw-cw-updated"));
      }
    } catch (_) {}
  }
  window.vwReportAnimeProgress = reportAnimeProgress;

  let embedTrack = null;
  function stopAnimeEmbedTracker(save) {
    if (!embedTrack) return;
    const tr = embedTrack;
    embedTrack = null;
    if (tr.timer) clearInterval(tr.timer);
    const pos = Math.min(tr.dur, tr.pos + tr.acc);
    if (save && pos > 0) reportAnimeProgress(pos, tr.dur, "embed", tr.acc);
  }
  function animeEmbedPlayingElsewhere() {
    const bv = document.getElementById("viroBackupPlayer");
    return !!(bv && bv.offsetParent !== null && !bv.paused && !bv.ended);
  }
  function startAnimeEmbedTracker() {
    if (cat !== "anime" || !mov) return;
    stopAnimeEmbedTracker(false);
    const prev = readAnimeProgress(mov);
    const sameEp = prev && Number(prev.ep) === Number(ep || 0);
    const dur = sameEp && Number(prev.dur_s) > 0 ? Number(prev.dur_s) : 1440;
    const pos = sameEp && prev.pos_s != null ? Number(prev.pos_s) : 0;
    const tr = { pos: Math.max(0, pos), dur: dur, acc: 0, lastSave: Date.now(), timer: 0 };
    tr.timer = setInterval(() => {
      if (embedTrack !== tr) return;
      if (document.hidden) { tr.lastSave = Date.now(); return; }
      const box = document.getElementById("episodeContainer");
      const frame = document.getElementById("videoPlayer");
      if (!box || getComputedStyle(box).display === "none") return;
      if (!frame || getComputedStyle(frame).display === "none") return;
      if (animeEmbedPlayingElsewhere()) return; // backup <video> reports itself
      if (tr.pos >= tr.dur) return;
      tr.acc = Math.min(tr.dur - tr.pos, tr.acc + 1);
      if (Date.now() - tr.lastSave >= 9000) {
        const p = tr.pos + tr.acc;
        reportAnimeProgress(p, tr.dur, "embed", tr.acc);
        tr.pos = p;
        tr.acc = 0;
        tr.lastSave = Date.now();
      }
    }, 1000);
    embedTrack = tr;
  }
  window.vwFlushAnimeProgress = function () {
    stopAnimeEmbedTracker(true);
    try { window.vwFlushAnimeBackup?.(); } catch (_) {}
  };

  // Helpers
  const currentData = () =>
    cat && mediaData[cat] ? mediaData[cat][mov] : null;
  function activeData() {
    const data = currentData();
    if (!data) return null;
    if (season && data[season]) return data[season];
    const seasons = Object.keys(data).filter(
      (k) => !RESERVED_KEYS.includes(k) && typeof data[k] === "object",
    );
    if (seasons.length) {
      season = seasons[0];
      return data[season];
    }
    return data;
  }

  // Elements
  const movieListWrapper = document.getElementById("movieListWrapper");
  const movieList = document.getElementById("movieList");
  const categoryContainer = document.getElementById("categoryContainer");
  const episodeContainer = document.getElementById("episodeContainer");
  const seasonSelectorContainer = document.getElementById(
    "seasonSelectorContainer",
  );
  const heroSection = document.getElementById("hero"); // Ensure this matches HTML ID if used

  // Live page needs a block layout, but Watchlist/search fill #movieList
  // directly without calling renderList - drop live mode when its page goes.
  if (movieList && window.MutationObserver) {
    new MutationObserver(() => {
      if (movieList.classList.contains("vw-live-mode") &&
          !movieList.querySelector(".vw-live-page")) {
        movieList.classList.remove("vw-live-mode");
      }
    }).observe(movieList, { childList: true });
  }

  // Catalogue rows for a rail tab. Live is live sources only — TMDB TV
  // browse rows live in the shows bucket but belong to the Movies/TV tab.
  const LIVE_ONLY_KEYS = ["PITSORT"];
  function catalogFor(category) {
    const rows = [];
    const take = (store, catKey) =>
      Object.entries(store || {}).forEach(([key, info]) =>
        rows.push({ key, info, catKey }),
      );
    if (category === "movies") {
      take(mediaData.movies, "movies");
      Object.entries(mediaData.shows || {}).forEach(([key, info]) => {
        if (key.indexOf("VDT_") === 0) rows.push({ key, info, catKey: "shows" });
      });
      // Trending TV rows (vidnest-loader.js): lightweight, fetched separately
      // from mediaData so they stay out of search/watchlist duplicates.
      const seen = new Set(
        rows.filter((r) => !(r.info && r.info._hidden)).map((r) => r.key),
      );
      (window.vidnestTvBrowse || []).forEach((b) => {
        if (b && b.key && !seen.has(b.key))
          rows.push({ key: b.key, info: b, catKey: "shows" });
      });
    } else if (category === "shows") {
      Object.entries(mediaData.shows || {}).forEach(([key, info]) => {
        if (LIVE_ONLY_KEYS.includes(key))
          rows.push({ key, info, catKey: "shows" });
      });
    } else {
      take(mediaData[category], category);
    }
    return rows;
  }

  // ── Phase 5: Live page (PitSport) ─────────────────────────────────
  // Replaces the single PITSORT tile: hero + event cards. Card clicks call
  // viroResume with the same season/index as the player's PSLiveNow data.
  let vwLiveShowAll = false;
  const VW_LIVE_INITIAL = 8;

  function vwLiveOpen(seasonKey, index) {
    if (typeof window.viroResume === "function") {
      window.viroResume("shows", "PITSORT", seasonKey, index);
      return;
    }
    cat = "shows";
    selectMovie("PITSORT", seasonKey, index);
  }

  function vwLiveWhen(ts) {
    if (!ts) return "";
    const d = new Date(ts * 1000);
    if (isNaN(d.getTime())) return "";
    const now = new Date();
    const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === now.toDateString()) return `Today ${hm}`;
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    if (d.toDateString() === tomorrow.toDateString()) return `Tomorrow ${hm}`;
    return `${d.toLocaleDateString([], { weekday: "short" })} ${hm}`;
  }

  function vwLiveCard(ev) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "vw-live-card " + (ev.season === "PSLiveNow" ? "is-live" : "is-soon");
    if (ev.background) {
      const bg = String(ev.background).replace(/["\\\n\r]/g, "");
      card.style.setProperty("--vw-live-bg", `url("${bg}")`);
      card.classList.add("has-bg");
    }
    const media = document.createElement("div");
    media.className = "vw-live-card-media";
    // The league wordmark already carries the league name; showing the text
    // next to it read as a duplicate. Text is the fallback when no logo.
    const league = document.createElement("span");
    league.className = "vw-live-card-league";
    league.textContent = ev.league || "";
    if (ev.logo) {
      const img = document.createElement("img");
      img.className = "vw-live-card-logo";
      img.src = ev.logo;
      img.alt = ev.league || "";
      img.loading = "lazy";
      img.addEventListener("error", () => {
        img.remove();
        if (ev.league) media.appendChild(league);
      });
      media.appendChild(img);
    } else if (ev.league) {
      media.appendChild(league);
    }
    const info = document.createElement("div");
    info.className = "vw-live-card-info";
    const status = document.createElement("div");
    status.className = "vw-live-card-status " + (ev.season === "PSLiveNow" ? "live" : "soon");
    if (ev.season === "PSLiveNow") {
      status.innerHTML = '<span class="vw-live-live-dot"></span><span>LIVE</span>';
    } else if (ev.season === "PS247") {
      status.textContent = "24/7";
    } else {
      status.textContent = vwLiveWhen(ev.time);
    }
    const title = document.createElement("div");
    title.className = "vw-live-card-title";
    title.textContent = ev.title;
    const meta = document.createElement("div");
    meta.className = "vw-live-card-meta";
    meta.textContent = ev.session || "";
    info.append(status, title, meta);
    card.append(media, info);
    card.addEventListener("click", () => vwLiveOpen(ev.season, ev.index));
    return card;
  }

  function renderLivePage() {
    if (!movieList) return;
    movieList.innerHTML = "";
    movieList.classList.add("vw-live-mode");
    const ev = window.pitsportEvents || {};
    const live = Array.isArray(ev.live) ? ev.live : [];
    const upcoming = Array.isArray(ev.upcoming) ? ev.upcoming : [];
    const all247 = Array.isArray(ev[247]) ? ev[247] : [];
    const all = live.concat(upcoming);
    const nextEvent = !live.length && upcoming.length ? upcoming[0] : null;
    const loading = !window._pitsportLoaded || !!ev.loading;
    const error = ev.error || "";

    if (!window._pitsportLoaded && !window._pitsportLoading &&
        typeof window.reloadPitSport === "function") {
      window.reloadPitSport();
    }

    const page = document.createElement("div");
    page.className = "vw-live-page";
    const pitLogo = (window.shows && window.shows.PITSORT && window.shows.PITSORT.image) || window.pitsportLogo || "";
    const heroArtEvent = live[0] || upcoming[0] || null;
    const heroBg = (heroArtEvent && heroArtEvent.background) || "";

    const hero = document.createElement("section");
    hero.className = "vw-live-hero";
    // Base gradient keeps the hero readable when no cover art exists.
    hero.appendChild(Object.assign(document.createElement("div"), { className: "vw-live-hero-art" }));

    if (heroBg) {
      hero.classList.add("has-bg");
      // The API cover is a 608x1080 portrait. Never scale it past its natural
      // width: a blurred copy fills the frame, a sharp copy sits at 608px on
      // the right and fades into the scrim.
      const ambient = document.createElement("img");
      ambient.className = "vw-live-hero-ambient";
      ambient.src = heroBg;
      ambient.alt = "";
      const sharp = document.createElement("img");
      sharp.className = "vw-live-hero-sharp";
      sharp.src = heroBg;
      sharp.alt = "";
      const dropArt = () => {
        ambient.remove();
        sharp.remove();
        hero.classList.remove("has-bg");
      };
      ambient.addEventListener("error", dropArt);
      sharp.addEventListener("error", dropArt);
      hero.append(ambient, sharp);
    }
    hero.appendChild(Object.assign(document.createElement("div"), { className: "vw-live-hero-scrim" }));

    const body = document.createElement("div");
    body.className = "vw-live-hero-body";

    const brand = document.createElement("div");
    brand.className = "vw-live-brand";
    const logo = document.createElement("img");
    logo.className = "vw-live-logo";
    logo.alt = "";
    if (pitLogo) {
      logo.src = pitLogo;
      logo.addEventListener("error", () => logo.remove());
    }
    const title = document.createElement("h1");
    title.className = "vw-live-title";
    title.textContent = "Live TV";
    if (pitLogo) brand.append(logo, title);
    else brand.append(title);

    const tagline = document.createElement("div");
    tagline.className = "vw-live-tagline";
    tagline.textContent = "Live sports, PPV events and 24/7 channels.";
    body.append(brand, tagline);

    const now = document.createElement("div");
    now.className = "vw-live-hero-now";
    if (live.length) {
      now.classList.add("is-live");
      const tag = document.createElement("span");
      tag.className = "vw-live-now-tag";
      tag.textContent = "LIVE";
      const text = document.createElement("span");
      text.className = "vw-live-now-text";
      text.textContent = live[0].title;
      now.append(tag, text);
    } else if (nextEvent) {
      const tag = document.createElement("span");
      tag.className = "vw-live-now-tag";
      tag.textContent = "NEXT UP";
      const text = document.createElement("span");
      text.className = "vw-live-now-text";
      text.textContent = nextEvent.title;
      const time = document.createElement("span");
      time.className = "vw-live-now-time";
      time.textContent = vwLiveWhen(nextEvent.time);
      now.append(tag, text, time);
    } else {
      now.classList.add("is-idle");
      const text = document.createElement("span");
      text.className = "vw-live-now-text";
      text.textContent = loading ? "Checking live events…" : "No events scheduled right now.";
      now.appendChild(text);
    }
    body.appendChild(now);

    const actions = document.createElement("div");
    actions.className = "vw-live-actions";
    const watch = document.createElement("button");
    watch.type = "button";
    watch.className = "btn-primary";
    if (live.length) {
      watch.textContent = "Watch Live";
      watch.addEventListener("click", () => vwLiveOpen("PSLiveNow", 0));
      actions.appendChild(watch);
    } else if (nextEvent) {
      watch.textContent = "Watch Next";
      watch.addEventListener("click", () => vwLiveOpen("PSUpcoming", 0));
      actions.appendChild(watch);
    } else if (loading) {
      watch.textContent = "Watch Live";
      watch.disabled = true;
      watch.classList.add("is-disabled");
      watch.title = "Checking live events";
      actions.appendChild(watch);
    }
    const schedule = document.createElement("button");
    schedule.type = "button";
    schedule.className = "btn-ghost";
    schedule.textContent = "View Schedule";
    schedule.addEventListener("click", () => {
      vwLiveShowAll = true;
      renderLivePage();
      const sec = document.getElementById("vwLiveEvents");
      if (!sec) return;
      sec.scrollIntoView({ behavior: "smooth", block: "center" });
      const next = sec.querySelector(".vw-live-card.is-soon");
      if (next) {
        const row = sec.querySelector(".vw-live-row");
        if (row) {
          row.scrollTo({ left: Math.max(0, next.offsetLeft - row.offsetLeft - 12), behavior: "smooth" });
        }
        next.classList.add("is-focus");
        setTimeout(() => next.classList.remove("is-focus"), 1600);
      }
    });
    actions.appendChild(schedule);
    body.append(actions);
    hero.appendChild(body);

    const section = document.createElement("section");
    section.className = "vw-live-events";
    section.id = "vwLiveEvents";
    const head = document.createElement("div");
    head.className = "vw-live-head";
    const h2 = document.createElement("h2");
    h2.textContent = "Live Events";
    const count = document.createElement("span");
    count.className = "vw-live-count";
    count.textContent = loading && !all.length && !all247.length
      ? "Loading…"
      : `${live.length} live · ${upcoming.length} upcoming · ${all247.length} 24/7`;
    head.append(h2, count);
    if (all.length + all247.length > VW_LIVE_INITIAL) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "vw-live-more";
      more.textContent = vwLiveShowAll ? "Show less" : "See more →";
      more.addEventListener("click", () => {
        vwLiveShowAll = !vwLiveShowAll;
        renderLivePage();
        document.getElementById("vwLiveEvents")?.scrollIntoView({ block: "nearest" });
      });
      head.appendChild(more);
    }
    section.appendChild(head);

    if (loading && !all.length && !all247.length) {
      const row = document.createElement("div");
      row.className = "vw-live-row is-loading";
      for (let i = 0; i < 4; i++) {
        const sk = document.createElement("div");
        sk.className = "vw-live-card vw-live-skeleton";
        row.appendChild(sk);
      }
      section.appendChild(row);
    } else if (!all.length && !all247.length) {
      const empty = document.createElement("div");
      empty.className = "vw-live-empty";
      const msg = document.createElement("p");
      msg.textContent = error ? "Live schedule unavailable." : "No live or upcoming events right now.";
      empty.appendChild(msg);
      if (error) {
        const reason = document.createElement("span");
        reason.textContent = error;
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "btn-ghost";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => {
          if (window.pitsportEvents) window.pitsportEvents.loading = true;
          renderLivePage();
          if (typeof window.reloadPitSport === "function") window.reloadPitSport();
        });
        const open = document.createElement("a");
        open.className = "btn-ghost";
        open.href = "https://pitsport.st/live-now";
        open.target = "_blank";
        open.rel = "noopener";
        open.textContent = "Open PitSport";
        empty.append(reason, retry, open);
      }
      section.appendChild(empty);
    } else {
      const addRow = (label, items) => {
        if (!items.length) return;
        const sub = document.createElement("h3");
        sub.className = "vw-live-row-title";
        sub.textContent = label;
        section.appendChild(sub);
        const row = document.createElement("div");
        row.className = "vw-live-row";
        const shown = vwLiveShowAll ? items : items.slice(0, VW_LIVE_INITIAL);
        shown.forEach((item) => row.appendChild(vwLiveCard(item)));
        section.appendChild(row);
      };
      addRow("Live Now", live);
      addRow("Upcoming", upcoming);
      addRow("24/7 Live", all247);
    }

    page.append(hero, section);
    movieList.appendChild(page);
  }

  // Render list for a specific category (Menu clicks)
  function renderList(category) {
    cat = category;
    window._vwlCurrentCat = category;
    if (window.animelibHide) window.animelibHide();
    if (window.movielibHide) window.movielibHide();
    movieList.innerHTML = "";
    movieList.classList.remove("vw-live-mode");
    // Phase 4: the Anime tab is the snapshot library page; playback stays
    // in anikoto-loader.js.
    if (category === "anime" && window.animelibShow && window.animelibShow()) {
      if (heroSection) heroSection.style.display = "none";
      if (categoryContainer) categoryContainer.style.display = "none";
      if (movieListWrapper) movieListWrapper.style.display = "block";
      if (window.setRailActive) window.setRailActive(category);
      window.dispatchEvent(new CustomEvent("vwcattab", { detail: category }));
      const cl = document.getElementById("changelog-container");
      if (cl) cl.style.marginTop = "20px";
      return;
    }
    // Movies & Series is the server-paged library page.
    if (category === "movies" && window.movielibShow && window.movielibShow()) {
      if (heroSection) heroSection.style.display = "none";
      if (categoryContainer) categoryContainer.style.display = "none";
      if (movieListWrapper) movieListWrapper.style.display = "block";
      if (window.setRailActive) window.setRailActive(category);
      window.dispatchEvent(new CustomEvent("vwcattab", { detail: category }));
      const cl = document.getElementById("changelog-container");
      if (cl) cl.style.marginTop = "20px";
      return;
    }
    if (category === "shows") {
      renderLivePage();
    } else {
      catalogFor(category).forEach(({ key, info, catKey }) => {
        if (info && info._hidden) return; // skip Anikoto entries injected by anikoto-loader
        const div = document.createElement("div");
        div.className = "movie-item";
        div.dataset.movie = key;
        div.dataset.cat = catKey; // hover-info.js keys off cat === "anime"
        const cardImg = document.createElement("img");
        cardImg.src = info.image || "https://via.placeholder.com/150";
        cardImg.loading = "lazy";
        cardImg.alt = "";
        const cardTitle = document.createElement("p");
        cardTitle.className = "kanit-extralight";
        cardTitle.textContent = info.title || key;
        div.append(cardImg, cardTitle);
        const clean = div.cloneNode(true);
        clean.addEventListener("click", () => {
          // Server-browse rows open the TMDB player; anything still flagged
          // as browse-only keeps the legacy notice instead of a dead click.
          if (info && info._browse) {
            showMoviesGate();
            return;
          }
          if (/^VD[MT]_/.test(key)) {
            playVdKey(key, info && info.title);
            return;
          }
          cat = catKey;
          selectMovie(key);
        });
        movieList.appendChild(clean);
      });
    }
    if (heroSection) heroSection.style.display = "none";
    if (categoryContainer) categoryContainer.style.display = "none";
    if (movieListWrapper) movieListWrapper.style.display = "block";
    if (category === "shows") {
      // Live is live-only on every page. Hide any retired Vidnest TV strip
      // left by a stale cached loader; setTimeout runs after its observers.
      const hideRetiredTv = () => {
        ["vidnest-shows-sep", "vidnest-shows-section"].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.style.display = "none";
        });
      };
      hideRetiredTv();
      setTimeout(hideRetiredTv, 0);
    }
    if (window.setRailActive) window.setRailActive(category);
    if (category === "movies") window.vidnestPrimeTvBrowse?.();
    // Loader sections watch this instead of the removed category nav bar.
    window.dispatchEvent(new CustomEvent("vwcattab", { detail: category }));

    const clContainer = document.getElementById("changelog-container");
    if (clContainer) clContainer.style.marginTop = "20px";
  }

  // Trending-TV browse rows arrive after the tab paints; repaint Movies.
  window.vwRefreshBrowse = () => {
    if (cat !== "movies" || movieListWrapper?.style.display === "none") return;
    if (document.getElementById("searchInput")?.value.trim()) return;
    renderList("movies");
  };

  // Last-watched spot for a title, from the continue-watching store that
  // saveState keeps fresh. Live entries are skipped.
  // indexes shift between sessions.
  function savedSpot(key) {
    if (localStorage.getItem("vw_auto_resume") === "0") return null;
    try {
      return (
        JSON.parse(localStorage.getItem(CW_KEY) || "[]").find(
          (i) => i.cat === cat && i.mov === key && !i.live,
        ) || null
      );
    } catch (_) {
      return null;
    }
  }

  // Select movie (Load Player) — optionally start at a season/episode
  function selectMovie(key, startSeason, startEp) {
    // Any native/embed/live title takes the shared player over from a bandit
    // stream (bandit->bandit stays in vwBanditPlay, which already pauses old).
    window.vwBanditStop?.();
    mov = key;
    // Auto-resume: opening a title with no explicit target (search results,
    // grids, hero, watchlist) jumps straight back to your last episode.
    // Explicit resumes (rail/history/deeplink) pass season/ep and skip this.
    const spot = startEp == null && !startSeason ? savedSpot(key) : null;
    if (spot) {
      if (!startSeason) startSeason = spot.season;
      if (!Number.isInteger(startEp)) startEp = spot.ep;
    }
    ep = 0;
    season =
      startSeason && mediaData[cat]?.[key]?.[startSeason] ? startSeason : null;
    dubbed = !!(spot && spot.dubbed);
    saveState();
    syncDubbedToggle();
    // Update now-playing title
    const npt = document.getElementById("nowPlayingTitle");
    if (npt) npt.textContent = mediaData[cat]?.[key]?.title || key;

    // ── PitSport: data arrives async, handle loading state ───────
    if (key === "PITSORT" && cat === "shows") {
      const pitData = window.mediaData?.shows?.PITSORT;
      const hasVideos =
        pitData &&
        Object.keys(pitData).some(
          (k) =>
            !RESERVED_KEYS.includes(k) &&
            typeof pitData[k] === "object" &&
            pitData[k].video?.length,
        );

      if (!hasVideos) {
        // Show the player area immediately with a loading indicator
        if (episodeContainer) {
          episodeContainer.style.display = "flex";
          document.body.classList.add("modal-open");
        }
        const listEl = document.getElementById("episodeListContainer");
        if (listEl)
          listEl.innerHTML =
            '<div class="episode" style="opacity:0.6;cursor:default;">⏳ Loading live events…</div>';
        seasonSelectorContainer.innerHTML = "";

        if (!window._pitsportLoaded) {
          // Kick off the fetch if it hasn't started yet
          if (
            !window._pitsportLoading &&
            typeof window.reloadPitSport === "function"
          ) {
            window.reloadPitSport();
          }
        }
        // The pitsportReady listener below will finish rendering once data arrives
        return;
      }
    }
    // ── Normal path ───────────────────────────────────────────────
    updateSeasonSelector();
    updateEpisodeList();
    const startIndex =
      Number.isInteger(startEp) &&
      startEp > 0 &&
      (activeData()?.video || [])[startEp]
        ? startEp
        : 0;
    updateVideo(startIndex);
    updateDownloads();
    if (episodeContainer) {
      episodeContainer.style.display = "flex";
      document.body.classList.add("modal-open");
      if (window.vwSettingsClose) window.vwSettingsClose(); // close settings popup if open
    }
  }

  // When PitSport finishes loading, refresh the player if it's currently open
  window.addEventListener("pitsportReady", () => {
    if (cat === "shows" && mov === "PITSORT") {
      ep = 0;
      season = null;
      updateSeasonSelector();
      updateEpisodeList();
      updateVideo(0);
      updateDownloads();
    }
  });

  // Live page: repaint cards/hero whenever PitSport data (re)loads.
  window.addEventListener("pitsportReady", () => {
    if (cat !== "shows") return;
    if (!document.querySelector("#movieList .vw-live-page")) return;
    renderLivePage();
  });

  // Update season dropdown
  function updateSeasonSelector() {
    seasonSelectorContainer.innerHTML = "";
    const data = currentData();
    if (!data) return;
    const seasons = Object.keys(data).filter(
      (k) => !RESERVED_KEYS.includes(k) && typeof data[k] === "object",
    );
    if (!seasons.length) return;
    const select = document.createElement("select");
    select.id = "seasonSelector";
    seasons.forEach((s, i) => {
      const opt = document.createElement("option");
      opt.value = s;
      opt.textContent = data[s].chapter || s;
      if (i === 0 && !season) season = s;
      select.appendChild(opt);
    });
    select.value = season;
    select.addEventListener("change", (e) => {
      season = e.target.value;
      ep = 0;
      saveState();
      updateEpisodeList();
      updateVideo(0);
      updateDownloads();
    });
    seasonSelectorContainer.appendChild(select);
  }

  // Update episode list. Long series (One Piece etc.) render in chunks of
  // 100 with a range dropdown ("1–100", "101–200", …) next to the season
  // selector; every row also carries its absolute episode number on the
  // right so titled episodes stay identifiable.
  const EP_CHUNK = 100;
  let epRangeStart = 0;

  function updateEpisodeList(keepRange) {
    const container = document.getElementById("episodeListContainer");
    if (!container) return;
    container.innerHTML = "";
    const oldRangeSel = document.getElementById("epRangeSelector");
    if (oldRangeSel) (oldRangeSel.closest(".vw-select") || oldRangeSel).remove();
    const data = activeData();
    if (!data) return;
    const titles =
      dubbed && data.dubbedepisodetitle?.length
        ? data.dubbedepisodetitle
        : data.episodeTitles || [];
    const vids = data.video || [];
    // Episode picker tiers (grid setting on): <50 episodes get compact
    // titled tiles (#01 over the title), 50+ keep the #N block grid.
    // Setting off keeps the old titled rows at every count.
    let gridSetting = true;
    try {
      gridSetting = localStorage.getItem("vw_ep_grid") !== "0";
    } catch (_) {}
    // Three episode-list layouts: <25 episodes uses the classic single-column
    // titled rows, 25-49 uses the two-column titled grid, 50+ uses the compact
    // numbered grid.
    const midMode = gridSetting && vids.length >= 25 && vids.length < 50;
    const gridMode = gridSetting && vids.length >= 50;
    container.classList.toggle("ep-block-grid", gridMode);
    container.classList.toggle("ep-mid-grid", midMode);
    container.classList.remove("ep-list-default");
    if (!midMode && !gridMode) container.classList.add("ep-list-default");
    let start = 0;
    let end = vids.length;
    // Long episode and sports lists are chunked in 100s.
    if (vids.length > EP_CHUNK) {
      // Default to the chunk holding the current episode (resume/deeplink)
      if (!keepRange) epRangeStart = Math.floor((ep || 0) / EP_CHUNK) * EP_CHUNK;
      if (epRangeStart >= vids.length || epRangeStart < 0) epRangeStart = 0;
      start = epRangeStart;
      end = Math.min(start + EP_CHUNK, vids.length);
      const sel = document.createElement("select");
      sel.id = "epRangeSelector";
      sel.title = "Episode range";
      for (let s = 0; s < vids.length; s += EP_CHUNK) {
        const opt = document.createElement("option");
        opt.value = String(s);
        opt.textContent =
          "Episodes " + (s + 1) + "–" + Math.min(s + EP_CHUNK, vids.length);
        sel.appendChild(opt);
      }
      sel.value = String(start);
      sel.addEventListener("change", () => {
        epRangeStart = parseInt(sel.value, 10) || 0;
        updateEpisodeList(true);
      });
      seasonSelectorContainer.appendChild(sel);
    }
    for (let i = start; i < end; i++) {
      const div = document.createElement("div");
      div.className = "episode";
      if (gridMode) {
        // Block grid: just the number, name kept in the tooltip
        const num = document.createElement("span");
        num.className = "ep-num";
        num.textContent = "#" + (i + 1);
        div.appendChild(num);
        div.title = titles[i] || "Episode " + (i + 1);
      } else if (midMode) {
        // Middle tier: padded number over the episode title, two columns
        const num = document.createElement("span");
        num.className = "ep-num";
        num.textContent = "#" + String(i + 1).padStart(2, "0");
        div.appendChild(num);
        // Live tiles carry a source badge between number and title
        // (PitSport vs PPTV) from pitsport-live.js's sentinel map.
        if (mov === "PITSORT" && window._pitSourceOf) {
          const sm = /^about:blank#vwpit-(\d+)$/.exec(vids[i] || "");
          const srcLabel = sm ? window._pitSourceOf[Number(sm[1])] : null;
          if (srcLabel) {
            const badge = document.createElement("span");
            badge.className = "ep-src";
            badge.textContent = srcLabel;
            badge.title = srcLabel === "PPTV" ? "PPTV (PPV.st)" : "PitSport";
            div.appendChild(badge);
          }
        }
        const name = document.createElement("span");
        name.className = "ep-name";
        name.textContent = titles[i] || `Episode ${i + 1}`;
        div.appendChild(name);
        div.title = name.textContent;
      } else {
        const name = document.createElement("span");
        name.className = "ep-name";
        name.textContent = titles[i] || `Episode ${i + 1}`;
        div.appendChild(name);
        // Number badge only where a real title hides the episode number
        if (titles[i]) {
          const num = document.createElement("span");
          num.className = "ep-num";
          num.textContent = "#" + (i + 1);
          div.appendChild(num);
        }
      }
      div.dataset.episodeIndex = i;
      div.addEventListener("click", () => updateVideo(i));
      container.appendChild(div);
    }
    highlightEpisode(ep);
  }

  // Block-grid layout + live re-render when the experimental toggle flips
  const EP_GRID_CSS = [
    "#episodeListContainer.ep-block-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(48px,1fr));gap:6px;align-content:start;padding:4px 2px;}",
    "#episodeListContainer.ep-block-grid .episode{aspect-ratio:1/1;display:flex;align-items:center;justify-content:center;margin:0;padding:0;text-align:center;font-weight:600;}",
    "#episodeListContainer.ep-block-grid .episode:hover{transform:none;}",
    "#episodeListContainer.ep-block-grid .ep-name{display:none;}",
    "#episodeListContainer.ep-block-grid .ep-num{font-size:.78rem;}",
    "#episodeListContainer.ep-mid-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;align-content:start;padding:4px 2px;}",
    "#episodeListContainer.ep-mid-grid .episode{display:flex;flex-direction:column;gap:2px;margin:0;padding:10px 12px;text-align:left;}",
    "#episodeListContainer.ep-mid-grid .episode:hover{transform:none;}",
    "#episodeListContainer.ep-mid-grid .ep-num{font-size:.72rem;opacity:.65;font-weight:600;}",
    "#episodeListContainer .ep-src{align-self:flex-start;font-size:.58rem;font-weight:700;letter-spacing:.06em;line-height:1;padding:3px 6px;border-radius:99px;background:rgba(255,255,255,.12);color:rgba(255,255,255,.75);}",
    "#episodeListContainer.ep-mid-grid .ep-name{font-size:.9rem;line-height:1.25;}",
  ].join("");
  const epGridStyle = document.createElement("style");
  epGridStyle.textContent = EP_GRID_CSS;
  document.head.appendChild(epGridStyle);
  window.addEventListener("vw-ep-grid-updated", () => {
    if (document.getElementById("episodeListContainer")) {
      updateEpisodeList(true);
    }
  });

  // Provider embeds: MegaPlay refuses sandboxed frames at init (detector in
  // app.main.js), and a sandbox applied after load does not block popups in
  // the running page (verified with real mouse input). The working defense:
  // MegaPlay loads its popunder ad script only for non-exempt referrers, and
  // our page URL is the referrer (the frame sends unsafe-url), so every
  // MegaPlay navigation first ensures an exempt referrer string is in our
  // query; their page then skips the ad script entirely. The late sandbox
  // plus click shield stay as seatbelts for the load gap. Every
  // #videoPlayer src write must go through here.
  const SANDBOX_FLAGS =
    "allow-scripts allow-same-origin allow-forms allow-presentation";
  const SANDBOX_DELAY = 0;
  const PROVIDER_RE =
    /^https?:\/\/([^/]+\.)?(megaplay\.buzz|vidwish\.live|pitsport\.(st|xyz)|embdlol\.st|megaembed\.com)\//i;
  function setEmbedSrc(frame, src, opts) {
    if (!frame) return;
    opts = opts || {};
    const target = src || "about:blank";
    const provider = PROVIDER_RE.test(target);
    const token = (frame._vwSandbox = (frame._vwSandbox || 0) + 1);
    frame.removeAttribute("sandbox");
    // Click-proof while unsandboxed: until the sandbox lands, the (old or
    // still-loading) player picture must not take clicks.
    frame.style.pointerEvents = provider ? "none" : "";
    if (provider) {
      const allow = frame.getAttribute("allow") || "";
      if (!allow.includes("screen-wake-lock")) {
        frame.setAttribute("allow", (allow ? allow + "; " : "") + "screen-wake-lock *");
      }
    }
    // Per-navigation listener, not frame.onload: several components call this
    // for the same load, and an onload property would let the last caller
    // silently drop the spinner/fade callback of the previous one.
    frame.addEventListener("load", function onLoad() {
      if (typeof opts.onload === "function") opts.onload();
      if (!provider) { frame.style.pointerEvents = ""; return; }
      setTimeout(function () {
        if (frame._vwSandbox !== token) return;
        frame.setAttribute("sandbox", SANDBOX_FLAGS);
        frame.style.pointerEvents = "";
      }, SANDBOX_DELAY);
    }, { once: true });
    if (/megaplay\.buzz|vidwish\.live/i.test(target)) {
      try {
        const u = new URL(location.href);
        if (!u.search.includes("anichi.to")) {
          u.searchParams.set("via", "anichi.to");
          history.replaceState(null, "", u);
        }
      } catch (_) {}
    }
    frame.src = target;
  }
  window.vwSetEmbedSrc = setEmbedSrc;

  // Update video player
  function updateVideo(index) {
    const data = activeData();
    if (!data) return;
    syncDubbedToggle();
    const vids = dubbed && data.dubbed?.length ? data.dubbed : data.video || [];
    if (!vids[index]) return;
    // Flush the previous episode's playback progress before switching.
    try { window.vwFlushAnimeProgress?.(); } catch (_) {}
    // Episode list/next/prev can switch the box to a non-bandit source while
    // a bandit stream is still attached.
    window.vwBanditStop?.();
    if (spinner) spinner.style.display = "block";
    const iframe = document.getElementById("videoPlayer");

    // pitsport.st sends X-Frame-Options: DENY, so its own pages (the
    // "no events" fallback + /programs pages) can't be framed. Framing them just
    // shows a blank box + console error. Detect that and show a manual
    // open-in-new-tab panel instead of trying to embed it.
    if (/^https?:\/\/(www\.)?pitsport\.(st|xyz)\//i.test(vids[index])) {
      showPitsportFallback(vids[index]);
      ep = index;
      saveState();
      highlightEpisode(index);
      return;
    }
    clearPitsportFallback();

    // Sandbox is managed by setEmbedSrc below (removed for the new document,
    // re-added after its init detector ran).
    iframe.removeAttribute("referrerpolicy");
    // MegaPlay's player page answers 410 ("file deleted") when the embed
    // request carries no Referer — always our case: the no-referrer meta
    // strips it, and file:// has no origin to send. Any value passes
    // (even file://), and unsafe-url is the only policy that emits one
    // from opaque origins — so force it for megaplay embeds only.
    if (/megaplay\.buzz|vidwish\.live/i.test(vids[index] || "")) {
      iframe.setAttribute("referrerpolicy", "unsafe-url");
    }

    iframe.classList.add("fade-out");
    // PitSport direct playback owns the spinner while it resolves the stream;
    // the about:blank sentinel fires load instantly, so don't clear it here.
    const isPitSentinel = /^about:blank#vwpit-/.test(vids[index] || "");
    // never let an empty src resolve to the file:// page (Unsafe attempt noise)
    setEmbedSrc(iframe, vids[index] || "about:blank", {
      onload: () =>
        setTimeout(() => {
          if (!isPitSentinel && spinner) spinner.style.display = "none";
          iframe.classList.remove("fade-out");
        }, 200),
    });
    ep = index;
    saveState();
    publishCurrentWatching();
    if (cat === "anime") startAnimeEmbedTracker();
    // "Next episode" can cross a 100-episode chunk boundary — re-render
    // the list around the new episode so it stays visible
    if (vids.length > EP_CHUNK && (index < epRangeStart || index >= epRangeStart + EP_CHUNK)) {
      updateEpisodeList();
    }
    highlightEpisode(index);
  }

  // Show a "can't embed — open externally" panel over the player. Used when
  // PitSport has no live events (fallback) or hands back a pitsport.st page.
  let pitsportHidIframe = false;
  function showPitsportFallback(url) {
    const iframe = document.getElementById("videoPlayer");
    if (iframe) { setEmbedSrc(iframe, "about:blank"); iframe.style.display = "none"; pitsportHidIframe = true; }
    if (spinner) spinner.style.display = "none";
    const player = document.querySelector(".player");
    if (!player) return;
    let box = document.getElementById("pitsportFallback");
    if (!box) {
      box = document.createElement("div");
      box.id = "pitsportFallback";
      box.style.cssText =
        "position:absolute;inset:0;display:flex;flex-direction:column;" +
        "align-items:center;justify-content:center;gap:14px;text-align:center;" +
        "background:#0d0d10;color:#eee;padding:24px;z-index:5;" +
        'font-family:"Kanit",sans-serif;';
      player.insertBefore(box, player.firstChild);
    }
    box.innerHTML =
      '<div style="font-size:1.1rem;font-weight:600;">No live PitSport event right now</div>' +
      '<div style="opacity:.7;max-width:420px;font-size:.9rem;">' +
      "PitSport can't be embedded here, so it opens in a new tab. " +
      "Check back when an event is live.</div>";
    const a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.className = "button";
    a.textContent = "↗ Open PitSport Live";
    box.appendChild(a);
    box.style.display = "flex";
  }

  function clearPitsportFallback() {
    const box = document.getElementById("pitsportFallback");
    if (box) box.style.display = "none";
    // Only undo OUR hide — megaplay-backup.js also hides this iframe while
    // its backup <video> plays, and blindly re-showing it here stacked the
    // errored embed on top of the playing backup player.
    if (pitsportHidIframe) {
      const iframe = document.getElementById("videoPlayer");
      if (iframe) iframe.style.display = "";
      pitsportHidIframe = false;
    }
  }

  function highlightEpisode(i) {
    document
      .querySelectorAll(".episode")
      .forEach((el) => el.classList.remove("active"));
    document
      .querySelector(`.episode[data-episode-index="${i}"]`)
      ?.classList.add("active");
  }

  function updateDownloads() {
    const dc = document.getElementById("downloadContainer");
    dc.innerHTML = "";
    const data = activeData();
    if (!data) return;
    const downs =
      dubbed && data.dubbedcustomdownloads?.[ep]?.length
        ? data.dubbedcustomdownloads[ep]
        : data.customDownloads?.[ep] || [];
    if (downs.length)
      downs.forEach((d) => {
        const a = document.createElement("a");
        a.href = d.url;
        a.textContent = d.name;
        a.className = "button";
        dc.appendChild(a);
      });
    else dc.innerHTML = ""; // nothing to show when no downloads
  }

  // ==========================================
  //  SEARCH (Phase 3B: palette + expanded page own all search UI)
  // ==========================================
  // Search clear button
  const searchClearBtn = document.getElementById("searchClear");
  if (searchClearBtn) {
    searchClearBtn.addEventListener("click", () => {
      const sInput = document.getElementById("searchInput");
      if (sInput) {
        sInput.value = "";
        sInput.dispatchEvent(new Event("input"));
        sInput.focus();
      }
    });
  }

  const searchInput = document.getElementById("searchInput");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      const clearBtn = document.getElementById("searchClear");
      if (clearBtn) clearBtn.style.display = e.target.value ? "block" : "none";
      // searchui.js owns search. This only runs when it failed to load, and
      // shows a plain error card - never a second search UI.
      if (window.viroSearchUI) return;
      if (!movieList || !movieListWrapper) return;
      const q = e.target.value.trim();
      if (!q) {
        movieList.innerHTML = "";
        movieListWrapper.style.display = "none";
        if (heroSection) heroSection.style.display = "";
        if (categoryContainer) categoryContainer.style.display = "";
        return;
      }
      if (heroSection) heroSection.style.display = "none";
      if (categoryContainer) categoryContainer.style.display = "none";
      movieListWrapper.style.display = "block";
      movieList.innerHTML = "";
      const card = document.createElement("div");
      card.className = "search-error-card";
      card.style.cssText =
        "grid-column:1/-1;max-width:520px;margin:24px auto;padding:22px 24px;" +
        "border-radius:14px;border:1px solid var(--vw-chip-border,rgba(255,255,255,.16));" +
        "background:var(--vw-chip-bg,rgba(255,255,255,.08));color:var(--vw-text,#eaeaea);" +
        "text-align:center;font-size:.92rem;line-height:1.5;";
      card.textContent = "Search is unavailable right now. Reload the page to try again.";
      movieList.appendChild(card);
    });
  }

  // Genre chip on the hover info card -> browse that genre (server feed)
  window.vwTagSearch = function (genre) {
    if (window.viroSearchUI && window.viroSearchUI.openGenre) {
      window.viroSearchUI.openGenre(genre);
      return;
    }
    if (window.viroSearchUI && window.viroSearchUI.openExpanded) {
      window.viroSearchUI.openExpanded(genre);
      return;
    }
    const si = document.getElementById("searchInput");
    if (!si) return;
    si.value = genre;
    si.dispatchEvent(new Event("input"));
  };

  // ── AniList banner backdrops for the hero ─────────────────────────
  // Public GraphQL endpoint — works without an AniList login. Results are
  // cached a week in localStorage so a normal visit costs 0–1 requests.
  // v2: value = bannerImage, falling back to coverImage.extraLarge for
  // titles AniList has no banner for (beats stretching the tiny poster)
  const BANNER_KEY = "vw_banner_cache_v2";
  const BANNER_TTL = 7 * 24 * 3600 * 1000;
  let bannerCache = {};
  try {
    const o = JSON.parse(localStorage.getItem(BANNER_KEY) || "null");
    if (o && Date.now() - o.t < BANNER_TTL) bannerCache = o.d || {};
  } catch (_) {}
  const saveBannerCache = () => {
    try {
      localStorage.setItem(
        BANNER_KEY,
        JSON.stringify({ t: Date.now(), d: bannerCache }),
      );
    } catch (_) {}
  };
  // Anime → AniList, Movies/TV → TMDB backdrop
  const bannerKeyOf = (item) => {
    if (item.aniListId) return "id:" + item.aniListId;
    if (item.catKey === "anime" && item.info.title) return "q:" + item.info.title.toLowerCase();
    if (item.key && item.key.indexOf("VDM_") === 0) return "tmdb:movie:" + item.key.slice(4);
    if (item.key && item.key.indexOf("VDT_") === 0) return "tmdb:tv:" + item.key.slice(4);
    if (item.catKey === "movies" && item.key && item.key.indexOf("VDM_") === 0) return "tmdb:movie:" + item.key.slice(4);
    if (item.catKey === "shows" && item.key && item.key.indexOf("VDT_") === 0) return "tmdb:tv:" + item.key.slice(4);
    return null;
  };
  const bannerFor = (item) => {
    const k = bannerKeyOf(item);
    return (k && bannerCache[k]) || "";
  };
  const aniListGql = (query, variables) =>
    fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables }),
    }).then((r) => r.json());

  async function prefetchBanners(items, onBanner) {
    // Anikoto rows carry the AniList media id — one batch query covers all
    const idItems = items.filter(
      (i) => i.aniListId && bannerCache["id:" + i.aniListId] == null,
    );
    if (idItems.length) {
      try {
        const j = await aniListGql(
          "query($ids:[Int]){Page(perPage:25){media(id_in:$ids,type:ANIME){id bannerImage coverImage{extraLarge}}}}",
          { ids: idItems.map((i) => i.aniListId) },
        );
        (j?.data?.Page?.media || []).forEach((m) => {
          bannerCache["id:" + m.id] =
            m.bannerImage || m.coverImage?.extraLarge || "";
        });
        // cache misses as "" too, so we don't re-ask every render
        idItems.forEach((i) => {
          if (bannerCache["id:" + i.aniListId] == null)
            bannerCache["id:" + i.aniListId] = "";
        });
        saveBannerCache();
        onBanner?.();
      } catch (_) {}
    }
    // Native anime have no id — match by title (cached, so this costs a
    // handful of requests once a week, not per visit)
    for (const it of items) {
      const k = bannerKeyOf(it);
      if (!k || k[0] !== "q" || bannerCache[k] != null) continue;
      try {
        const j = await aniListGql(
          "query($q:String){Media(search:$q,type:ANIME){bannerImage coverImage{extraLarge}}}",
          { q: it.info.title },
        );
        const m = j?.data?.Media;
        bannerCache[k] = m?.bannerImage || m?.coverImage?.extraLarge || "";
        saveBannerCache();
        onBanner?.();
      } catch (_) {
        break; // network trouble — poster fallback is fine
      }
    }
    // Movies / TV — TMDB backdrop via vidnestTmdb (cached)
    const tmdbItems = items.filter((i) => {
      const k = bannerKeyOf(i);
      return k && k.indexOf("tmdb:") === 0 && bannerCache[k] == null;
    });
    for (const it of tmdbItems) {
      const k = bannerKeyOf(it);
      const isTv = k.indexOf("tmdb:tv:") === 0;
      const id = k.split(":")[2];
      try {
        const d = window.vidnestTmdb ? await window.vidnestTmdb((isTv ? "/tv/" : "/movie/") + id, {}) : null;
        const p = d && (d.backdrop_path || d.poster_path);
        bannerCache[k] = p ? "https://image.tmdb.org/t/p/w780" + p : "";
        saveBannerCache();
        onBanner?.();
      } catch (_) {
        bannerCache[k] = "";
        saveBannerCache();
      }
    }
  }

  // Newest added: hero (featured = #1) + poster grid — the anime the Anikoto
  // source last updated / added an episode to, from the library snapshot
  // sorted by `added` desc. Watchable only: no NOT_YET_RELEASED, no zero or
  // unknown episode counts, no entry without an Anikoto id. Movies and TV
  // are out until their page returns.
  const NEWEST_CACHE_KEY = "vw_newest_mixed_v1";
  const NEWEST_TTL = 10 * 60 * 1000;
  let newestPromise = null;
  let newestRefreshing = null;
  let newestAttemptAt = 0;
  let newestRenderGen = 0;
  function newestCacheRead() {
    for (var i = 0; i < 2; i++) {
      try {
        var store = i === 0 ? localStorage : sessionStorage;
        var s = JSON.parse(store.getItem(NEWEST_CACHE_KEY) || "null");
        if (s && s.d && s.d.length) return s;
      } catch (_) {}
    }
    return null;
  }
  function newestCacheWrite(items) {
    var raw = JSON.stringify({ t: Date.now(), d: items });
    try { localStorage.setItem(NEWEST_CACHE_KEY, raw); } catch (_) {}
    try { sessionStorage.setItem(NEWEST_CACHE_KEY, raw); } catch (_) {}
  }
  function newestFromRecent() {
    return (typeof window.anikotoRecent === "function" ? window.anikotoRecent() : [])
      .slice(0, 12)
      .map((a) => ({
        catKey: "anime",
        key: "ANI_" + a.id,
        aniId: a.id,
        aniListId: a.ani_id ? Number(a.ani_id) : null,
        info: { title: a.title || "", image: a.poster || "" },
      }));
  }
  async function newestFetch() {
    newestAttemptAt = Date.now();
    if (newestRefreshing) return newestRefreshing;
    newestRefreshing = (async () => {
      try {
        const base = await window.viroBackendBase();
        const fetchMixed = async () => {
          const mr = await window.viroApiFetch(base + "/search?newest=1", { cache: "no-store" });
          if (!mr.ok) return [];
          const md = await mr.json();
          return ((md && md.items) || []).map((it) => {
            if (!it) return null;
            if (it.t === "anime") {
              if (it.id == null) return null;
              return {
                catKey: "anime",
                key: "ANI_" + it.id,
                aniId: it.id,
                aniListId: it.ani ? Number(it.ani) : null,
                info: { title: it.title || "", image: it.img || "" },
              };
            }
            if (it.id == null) return null;
            const key = it.key || ((it.t === "tv" ? "VDT_" : "VDM_") + it.id);
            if (!/^VD[MT]_\d+$/.test(key)) return null;
            return {
              catKey: it.t === "tv" ? "shows" : "movies",
              key: key,
              aniListId: null,
              info: { title: it.title || "", image: it.img || "" },
            };
          }).filter(Boolean);
        };
        const fetchAnimeFeed = async () => {
          let r = null;
          try { r = await fetch(base + "/public/anime-newest.jpg", { cache: "no-store" }); } catch (_) {}
          if (!r || !r.ok) {
            try { r = await fetch(base + "/public/anime-snapshot.jpg", { cache: "no-store" }); } catch (_) {}
          }
          if (!r || !r.ok) {
            r = await window.viroApiFetch(base + "/library/anime?view=all");
          }
          if (!r || !r.ok) return [];
          const data = await r.json();
          return ((data && data.items) || [])
            .filter((a) =>
              a && a.id != null &&
              String(a.status || "").toUpperCase() !== "NOT_YET_RELEASED" &&
              (Number(a.episodes) || 0) > 0,
            )
            .sort((a, b) => (Number(b.added) || 0) - (Number(a.added) || 0))
            .slice(0, 12)
            .map((a) => ({
              catKey: "anime",
              key: "ANI_" + a.id,
              aniId: a.id,
              aniListId: a.ani ? Number(a.ani) : null,
              info: { title: a.title || "", image: a.img || "" },
            }));
        };
        const mixedP = fetchMixed().then((items) => ({ kind: "mixed", items }), () => ({ kind: "mixed", items: [] }));
        const animeP = fetchAnimeFeed().then((items) => ({ kind: "anime", items }), () => ({ kind: "anime", items: [] }));
        const first = await Promise.race([mixedP, animeP]);
        if (first.items.length) {
          if (first.kind === "anime") {
            // Paint the fast anime feed immediately; upgrade to the mixed
            // feed (movies + TV appended) as soon as it lands.
            mixedP.then((res) => {
              if (!res.items.length) return;
              let changed = false;
              try { changed = JSON.stringify(res.items) !== JSON.stringify(first.items); } catch (_) {}
              if (changed) { newestCacheWrite(res.items); renderNewestAdded(); }
            });
          } else {
            newestCacheWrite(first.items);
          }
          return first.items;
        }
        const second = first.kind === "mixed" ? await animeP : await mixedP;
        if (second.items.length) {
          newestCacheWrite(second.items);
          return second.items;
        }
      } catch (_) {}
      return [];
    })().finally(() => { newestRefreshing = null; });
    return newestRefreshing;
  }
  function newestAddedItems() {
    const saved = newestCacheRead();
    if (saved) {
      // Paint immediately from cache; refresh in the background when stale.
      if (Date.now() - (saved.t || 0) > NEWEST_TTL && Date.now() - newestAttemptAt > 60 * 1000) {
        newestFetch().then((items) => {
          if (!items.length) return;
          let changed = false;
          try { changed = JSON.stringify(saved.d) !== JSON.stringify(items); } catch (_) {}
          if (changed) renderNewestAdded();
        });
      }
      return Promise.resolve(saved.d);
    }
    if (newestPromise) return newestPromise;
    newestPromise = newestFetch().then((items) => items.length ? items : newestFromRecent());
    return newestPromise;
  }

  async function renderNewestAdded() {
    const listEl = document.getElementById("newestAddedList");
    if (!listEl) return;
    const gen = ++newestRenderGen;
    listEl.innerHTML = "";
    const items = await newestAddedItems();
    if (gen !== newestRenderGen) return; // a newer render took over mid-fetch
    if (!items.length) return;

    const playItem = (item) => {
      if (item.aniId) {
        window.openAnikotoById?.(item.aniId);
        return;
      }
      if (/^VD[MT]_\d+$/.test(item.key || "") && typeof window.openVidnestById === "function") {
        window.openVidnestById(item.key, (item.info && item.info.title) || "");
        return;
      }
      if (heroSection) heroSection.style.display = "none";
      if (categoryContainer) categoryContainer.style.display = "none";
      if (movieListWrapper) movieListWrapper.style.display = "none";
      cat = item.catKey;
      selectMovie(item.key);
    };

    // ── Hero = newest added #1, then follows the last hovered poster ──
    const featured = items[0];
    const heroArt = document.getElementById("heroArt");
    const heroTitle = document.getElementById("heroTitle");
    const heroTags = document.getElementById("heroTags");
    const heroWatch = document.getElementById("heroWatchBtn");
    const heroWl = document.getElementById("heroWlBtn");

    let heroItem = null;
    const setHero = (item) => {
      if (!item || !heroArt || !heroTitle) return;
      heroItem = item;
      const { catKey, key, info } = item;
      // AniList banner (landscape) when we have it, poster otherwise
      const art = bannerFor(item) || info.image;
      heroArt.style.backgroundImage = art ? `url("${art}")` : "";
      heroTitle.textContent = info.title || key;
      if (heroTags) {
        heroTags.innerHTML = "";
        const labels = [catKey === "anime" ? "Anime" : catKey === "movies" ? "Movie" : "TV Show"];
        if (item === featured) labels.push("New");
        labels.forEach((label) => {
          const tag = document.createElement("span");
          tag.className = "tag";
          tag.textContent = label;
          heroTags.appendChild(tag);
        });
      }
      if (heroWatch) heroWatch.onclick = () => playItem(item);
      if (heroWl) {
        heroWl.dataset.key = key;
        const syncWl = () => {
          heroWl.textContent = window.vwlHas?.(key)
            ? "✓ In watchlist"
            : "+ Watchlist";
        };
        syncWl();
        heroWl.onclick = () => {
          const payload = {
            key,
            title: info.title || key,
            image: info.image || "",
            cat: catKey,
          };
          if (item.aniId) payload.aniId = Number(item.aniId);
          window.vwlToggle?.(payload);
          syncWl();
        };
      }
    };
    if (featured) setHero(featured);

    // ── Poster grid ──
    items.forEach((item, idx) => {
      const { catKey, key, info } = item;
      const div = document.createElement("div");
      div.className = "poster";
      if (item.aniId) {
        div.dataset.aniId = String(item.aniId); // watchlist button reads this
      } else {
        div.dataset.cat = catKey;
        div.dataset.movie = key;
      }

      const img = document.createElement("img");
      img.src = info.image || "https://via.placeholder.com/150";
      img.loading = "lazy";
      img.alt = "";

      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent =
        idx === 0 ? "NEW" : catKey === "anime" ? "ANIME" : catKey === "movies" ? "MOVIE" : "TV";

      const title = document.createElement("span");
      title.className = "title";
      title.textContent = info.title || key;

      div.appendChild(img);
      div.appendChild(badge);
      div.appendChild(title);
      // Same +/✓ button as the movie grid (watchlist.js owns look + state).
      window.vwlAttachButton?.(div);
      div.addEventListener("click", () => playItem(item));
      // Hero follows the last hovered poster (140ms intent so sweeping
      // across the row doesn't strobe the banner)
      let heroTid;
      div.addEventListener("mouseenter", () => {
        heroTid = setTimeout(() => setHero(item), 140);
      });
      div.addEventListener("mouseleave", () => clearTimeout(heroTid));
      listEl.appendChild(div);
    });

    // Banners arrive async — re-apply the hero so the backdrop upgrades
    // from poster to banner as soon as its image is known
    prefetchBanners(items, () => {
      if (heroItem) setHero(heroItem);
    });
  }
  renderNewestAdded();
  // Re-render once the Anikoto first page arrives (it loads async)
  window.addEventListener("anikoto-recent", renderNewestAdded);

  // Phase 4: one delegated wheel handler — wheel over any horizontally
  // scrollable box (home rails, anime page rails, library rows, pill bars)
  // scrolls it sideways; anywhere else the page keeps scrolling vertically.
  // Matched by scrollability, not class names, so rails animelib.js builds
  // later are covered without touching it. An inner handler that already
  // called preventDefault (e.g. the sports marquee) keeps its own behavior.
  document.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.defaultPrevented) return;
      if (!e.deltaY || e.deltaX) return; // pinch-zoom / native horizontal
      let el = e.target;
      while (el && el !== document.documentElement) {
        const ox = getComputedStyle(el).overflowX;
        if ((ox === "auto" || ox === "scroll") && el.scrollWidth > el.clientWidth + 1) {
          const goingRight = e.deltaY > 0;
          const canGo = goingRight
            ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1
            : el.scrollLeft > 0;
          if (canGo) {
            // deltaMode: 0 = pixels, 1 = lines, 2 = pages
            const d =
              e.deltaMode === 1 ? e.deltaY * 16
              : e.deltaMode === 2 ? e.deltaY * el.clientWidth
              : e.deltaY;
            e.preventDefault();
            // CSS scroll-behavior:smooth turns every tick into a ~300 ms
            // animation that the next tick retargets. Wheel input is instant.
            if (typeof el.scrollBy === "function") {
              try {
                el.scrollBy({ left: d, behavior: "instant" });
              } catch (_) {
                el.scrollLeft += d;
              }
            } else {
              el.scrollLeft += d;
            }
          }
          return; // at the end of the row → let the page scroll vertically
        }
        el = el.parentElement;
      }
    },
    { passive: false },
  );

  // Movies is gated while the library is rebuilt. This is browse-only:
  // rail clicks stop here, while lastState/resume still call renderList.
  let moviesGateEl = null;
  let moviesGateTimer = null;
  let moviesGateKey = null;
  function hideMoviesGate() {
    if (moviesGateTimer) clearTimeout(moviesGateTimer);
    moviesGateTimer = null;
    if (moviesGateKey) {
      document.removeEventListener("keydown", moviesGateKey);
      moviesGateKey = null;
    }
    if (moviesGateEl) {
      moviesGateEl.remove();
      moviesGateEl = null;
    }
  }
  function showMoviesGate() {
    if (!moviesGateEl) {
      const wrap = document.createElement("div");
      wrap.id = "moviesGatePopup";
      wrap.setAttribute("aria-live", "polite");
      wrap.style.cssText =
        "position:fixed;inset:0;display:flex;align-items:center;justify-content:center;z-index:1000000;pointer-events:auto;padding:24px;";
      const box = document.createElement("div");
      box.setAttribute("role", "status");
      box.style.cssText =
        "max-width:520px;padding:22px 26px;border-radius:14px;border:1px solid rgba(255,255,255,.18);background:rgba(18,18,18,.94);color:#eaeaea;font-family:'Kanit',sans-serif;font-size:1rem;line-height:1.45;text-align:center;box-shadow:0 16px 40px rgba(0,0,0,.55);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);";
      box.textContent =
        "Currently being rebuilt from the ground up but when it comes it's gonna be good!";
      wrap.appendChild(box);
      // Click outside the box dismisses; clicks on the message do not.
      wrap.addEventListener("click", (e) => {
        if (e.target === wrap) hideMoviesGate();
      });
      document.body.appendChild(wrap);
      moviesGateEl = wrap;
      moviesGateKey = (e) => {
        if (e.key === "Escape") hideMoviesGate();
      };
      document.addEventListener("keydown", moviesGateKey);
    }
    if (moviesGateTimer) clearTimeout(moviesGateTimer);
    moviesGateTimer = setTimeout(hideMoviesGate, 5000);
  }
  // vidnest-loader's old VD* entry points reuse the same notice.
  window.vwMoviesGate = showMoviesGate;

  // Rail button clicks
  document.querySelectorAll(".rail-item[data-cat]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const c = btn.dataset.cat;
      if (!c) return;
      window._vwlCurrentCat = c;
      renderList(c);
    });
  });

  // Category Banners Click (only the category cards, not the link inside Movies)
  document.querySelectorAll(".movie-item-banner").forEach((b) => {
    b.addEventListener("click", async (e) => {
      if (e.target.closest("a.category-card-link")) return;
      const c = b.dataset.category;
      if (!c) return;
      renderList(c);
    });
  });

  // Dubbed is anime-only; live/TV/movie headers keep just Pop out.
  function syncDubbedToggle() {
    const show = cat === "anime";
    const t = document.querySelector(".dubbed-toggle");
    if (t) {
      t.style.display = show ? "" : "none";
      t.setAttribute("aria-hidden", show ? "false" : "true");
      t.tabIndex = show ? 0 : -1;
      t.classList.toggle("active", !!(show && dubbed));
    }
    const tvb = document.querySelector('.vw-player-tvbtn[data-tv="dubbed"]');
    if (tvb) tvb.style.display = show ? "" : "none";
  }

  // Dubbed Toggle
  const dubToggle = document.querySelector(".dubbed-toggle");
  if (dubToggle) {
    dubToggle.addEventListener("click", (e) => {
      e.preventDefault();
      dubbed = !dubbed;
      saveState();
      e.target.classList.toggle("active", dubbed);
      updateEpisodeList();
      updateVideo(ep);
      updateDownloads();
    });
  }

  // Player Buttons
  const prevBtn = document.getElementById("prevEpisode");
  if (prevBtn)
    prevBtn.addEventListener("click", (e) => {
      e.preventDefault();
      updateVideo(ep - 1);
      updateDownloads();
    });

  const nextBtn = document.getElementById("nextEpisode");
  if (nextBtn)
    nextBtn.addEventListener("click", (e) => {
      e.preventDefault();
      updateVideo(ep + 1);
      updateDownloads();
    });

  const backBtn = document.getElementById("backToCategory");
  if (backBtn)
    backBtn.addEventListener("click", (e) => {
      e.preventDefault();
      resetView();
    });

  // ── Keep the screen awake while the player is open ─────────────────
  // Phones dim and sleep mid-episode: the OS only holds the screen on for a
  // <video> playing in the page itself, and most of our sources play inside
  // a cross-origin iframe, which doesn't count. So take an explicit screen
  // wake lock for as long as the player is open. body.modal-open is set from
  // four different places and cleared in resetView() — observing the class
  // covers all of them at once instead of five call sites.
  let wakeLock = null;
  async function holdWake(on) {
    try {
      if (on) {
        if (wakeLock || !navigator.wakeLock) return;
        wakeLock = await navigator.wakeLock.request("screen");
        // The OS drops it whenever the tab is hidden; note that so the
        // visibilitychange handler below knows to take a fresh one.
        wakeLock.addEventListener("release", () => { wakeLock = null; });
      } else if (wakeLock) {
        const l = wakeLock;
        wakeLock = null;
        await l.release();
      }
    } catch (_) {
      wakeLock = null; // unsupported, or denied (e.g. battery saver) — nothing to do
    }
  }
  const playerOpen = () => document.body.classList.contains("modal-open");
  new MutationObserver(() => holdWake(playerOpen())).observe(document.body, {
    attributes: true,
    attributeFilter: ["class"],
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && playerOpen()) holdWake(true);
  });

  function resetView() {
    try { window.vwFlushAnimeProgress?.(); } catch (_) {}
    // The bandit player lives in the shared .player box; without this it keeps
    // fetching and playing audio after Back/close tears the view down.
    window.vwBanditStop?.();
    window.vwPitStop?.();
    syncDubbedToggle();
    clearAnnouncedWatching();
    if (episodeContainer) episodeContainer.style.display = "none";
    document.body.classList.remove("modal-open");
    if (movieListWrapper) movieListWrapper.style.display = "none";
    if (heroSection) heroSection.style.display = "";
    if (categoryContainer) categoryContainer.style.display = "";
    localStorage.removeItem("lastState");
    clearUrlParams();
    // Vidnest's browse-grid sections (vidnest-loader.js) key their own
    // visibility off this — never reset here before, so anything that plays
    // through the same cat value the grid checks (shows) stayed visible on
    // the home page after Back.
    window._vwlCurrentCat = "home";
    // Clear search on back
    const sInput = document.getElementById("searchInput");
    if (sInput) sInput.value = "";
    const vid = document.getElementById("videoPlayer");
    // removeAttribute, not vid.src = "" — an empty string src resolves to the
    // current document's own URL, which on file:// pages makes Chromium log
    // "Unsafe attempt to load URL ... from frame with URL ..." (it blocks the
    // load, so nothing actually breaks, but removeAttribute avoids the noise
    // and skips the pointless resolve+block cycle entirely).
    if (vid) {
      vid.removeAttribute("sandbox");
      vid._vwSandbox = (vid._vwSandbox || 0) + 1; // cancel a pending late-sandbox
      vid.removeAttribute("src"); // Stop audio
    }
    // Clear now-playing
    const npt = document.getElementById("nowPlayingTitle");
    if (npt) npt.textContent = "";
    const clearBtn = document.getElementById("searchClear");
    if (clearBtn) clearBtn.style.display = "none";
    if (window.setRailActive) window.setRailActive("home");
  }

  // Render Changelogs
  (function renderChangelogs() {
    if (!Array.isArray(window.changelogs)) return;
    const container = document.getElementById("changelog-container");
    if (!container) return;
    window.changelogs.forEach((log) => {
      const box = document.createElement("div");
      box.className = "changelog-box";
      box.innerHTML = `<h3>${log.version}</h3><p>${log.description}</p>`;
      container.appendChild(box);
    });
  })();

  // Ensure hero/category use explicit flex on initial load (matches wider layout when returning via title)
  let last = JSON.parse(localStorage.getItem("lastState") || "null");
  // Auto-resume waits for window load so the home/player page paints before
  // the resumed title's catalog/stream requests compete with initial assets.
  function resumeAfterLoad(fn) {
    const run = () => setTimeout(fn, 150);
    if (document.readyState === "complete") run();
    else window.addEventListener("load", run, { once: true });
  }
  // Cold ?play= deeplink: deeplink.js owns playback — restoring lastState
  // here races it (defaults to the Live tab, clobbers the URL, and fights
  // the bandit player for the shared frame → tiny/dead video).
  try { if (new URLSearchParams(location.search).get("play")) last = null; } catch (_) {}
  if (!last?.cat) {
    if (heroSection) heroSection.style.display = "flex";
    if (categoryContainer) categoryContainer.style.display = "flex";
  }
  // Anikoto entries are injected into mediaData only when opened, so a
  // reloaded lastState ANI_ key can be absent: resume through the loader
  // (which re-injects it) instead of dropping to Home. Old VD* keys are
  // deliberately not resumed; their source is gone.
  const lastIsLoaderKey =
    typeof last?.mov === "string" && last.mov.indexOf("ANI_") === 0;
  const lastIsStaleIptv =
    last?.cat === "shows" && last?.mov === "IPTV";
  const lastIsVidnestKey =
    typeof last?.mov === "string" && /^VD[MTA]_/.test(last.mov);
  if (lastIsStaleIptv) {
    resumeAfterLoad(() => {
      window.viroResume?.("shows", "IPTV", last.season, last.ep, last.dubbed);
    });
  } else if (last?.cat && lastIsVidnestKey) {
    // Vidnest playback is gone: show the rebuild notice instead of silently
    // dropping the resume.
    resumeAfterLoad(() => {
      window.viroResume?.(last.cat, last.mov, last.season, last.ep, last.dubbed);
    });
  } else if (last?.cat && (mediaData[last.cat]?.[last.mov] || lastIsLoaderKey)) {
    if (!mediaData[last.cat]?.[last.mov]) {
      resumeAfterLoad(() => {
        window.viroResume?.(
          last.cat,
          last.mov,
          last.season,
          last.ep,
          last.dubbed,
        );
      });
    } else {
      renderList(last.cat);
      if (movieListWrapper) movieListWrapper.style.display = "block";
      mov = last.mov;
      season = last.season;
      ep = last.ep || 0;
      dubbed = !!last.dubbed;
      syncDubbedToggle();
      updateSeasonSelector();
      updateEpisodeList();
      updateVideo(ep);
      updateDownloads();
      if (episodeContainer) {
        episodeContainer.style.display = "flex";
        document.body.classList.add("modal-open");
      }
      // Restore now-playing title
      const npt = document.getElementById("nowPlayingTitle");
      if (npt)
        npt.textContent = mediaData[last.cat]?.[last.mov]?.title || last.mov;
    }
  }

  // Sidebar Logic
  const sidebarToggle = document.getElementById("sidebarToggle");
  const sidebarMenu = document.getElementById("sidebarMenu");
  const sidebarOverlay = document.getElementById("sidebarOverlay");
  const sidebarCloseBtn = document.getElementById("sidebarCloseBtn");

  if (sidebarToggle && sidebarMenu && sidebarOverlay) {
    function openSidebar() {
      sidebarMenu.classList.add("active");
      sidebarOverlay.classList.add("active");
      sidebarMenu.setAttribute("aria-hidden", "false");
    }

    function closeSidebar() {
      sidebarMenu.classList.remove("active");
      sidebarOverlay.classList.remove("active");
      sidebarMenu.setAttribute("aria-hidden", "true");
    }

    sidebarToggle.addEventListener("click", openSidebar);
    if (sidebarCloseBtn)
      sidebarCloseBtn.addEventListener("click", closeSidebar);
    sidebarOverlay.addEventListener("click", closeSidebar);

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && sidebarMenu.classList.contains("active")) {
        closeSidebar();
      }
    });
  }

  // Expose for watchlist (and any external module) to load content directly.
  // startEp (0-based) lets callers open straight at a season's episode.
  window.viroPlay = async function (catKey, key, startEp, seasonKey) {
    if (!mediaData[catKey] || !mediaData[catKey][key]) return false;
    cat = catKey;
    renderList(catKey);
    selectMovie(key, seasonKey, startEp);
    return true;
  };

  // Resume/legacy callers can run before movielib.js or bandit-player.js
  // load (auto-resume timer, old watchlist entries, cold deeplinks): wait
  // up to 15s for the global instead of failing the first time — cold
  // loads with many scripts routinely exceed 2s.
  function waitForGlobalFn(name, tries, delay) {
    return new Promise((resolve) => {
      const check = (left) => {
        if (typeof window[name] === "function") return resolve(window[name]);
        if (left <= 1) return resolve(null);
        setTimeout(() => check(left - 1), delay || 100);
      };
      check(tries || 150);
    });
  }

  // Movies/TV playback entry point: movie keys play directly through the
  // bandit player; TV keys either start the requested episode or open the
  // season/episode picker.
  function playVdKey(key, title, seasonKey, epIndex) {
    const m = /^(VDM|VDT)_(\d+)$/.exec(String(key || ""));
    if (!m) return Promise.resolve(false);
    const tmdbId = Number(m[2]);
    const isTv = m[1] === "VDT";
    if (!title) {
      const store = isTv ? mediaData.shows : mediaData.movies;
      const info = store && store[key];
      title = (info && info.title) || "";
    }
    if (!isTv) {
      return waitForGlobalFn("vwBanditPlay").then((play) => {
        if (!play) return false;
        return Promise.resolve(play.call(window, { tmdbId, kind: "movie", title }))
          .then((ok) => !!ok)
          .catch(() => false);
      });
    }
    const hasEpisode = seasonKey != null && epIndex != null && isFinite(Number(epIndex));
    if (hasEpisode) {
      const season = parseInt(String(seasonKey).replace(/[^0-9]/g, ""), 10) || 1;
      const episode = Number(epIndex) + 1;
      return waitForGlobalFn("vwBanditPlay").then((play) => {
        if (!play) return false;
        return Promise.resolve(play.call(window, { tmdbId, kind: "tv", season, episode, title }))
          .then((ok) => !!ok)
          .catch(() => false);
      });
    }
    return waitForGlobalFn("movielibOpenTitle").then((open) => {
      if (!open) return false;
      return Promise.resolve(open.call(window, key))
        .then((opened) => opened !== false)
        .catch(() => false);
    });
  }

  // Resume a title at a specific season/episode (rail Continue watching +
  // the live-sports strip use this).
  window.viroResume = async function (catKey, key, seasonKey, epIndex, dub) {
    var startEp =
      Number.isInteger(epIndex) && epIndex > 0 ? epIndex : undefined;
    // True only when the Anikoto loader actually opened the player below
    // (viroPlay) — an already-injected ANI_ key must still go through
    // selectMovie, or a second resume (e.g. Continue watching after ← Back)
    // silently no-ops.
    var loaderOpened = false;
    if (catKey === "shows" && key === "IPTV") {
      // Old continue-watching/watchlist rows carry chapter + slot, not the
      // channel URL, so load the playlist on demand and replay that slot.
      if (typeof window.reloadIptv !== "function") return false;
      if (!window._iptvLoaded) {
        await new Promise((res) => {
          window.addEventListener("iptvReady", res, { once: true });
          if (!window._iptvLoading) window.reloadIptv();
        });
      }
      if (!window._iptvLoaded || !mediaData.shows?.IPTV) return false;
      cat = "shows";
      renderList("shows");
      selectMovie("IPTV", seasonKey, epIndex);
      return true;
    }
    if (
      catKey === "anime" &&
      typeof key === "string" &&
      key.indexOf("ANI_") === 0 &&
      !mediaData.anime?.[key]
    ) {
      // Anikoto entry not injected yet — fetch it (this also starts
      // playback, straight at the resume episode via viroPlay).
      if (typeof window.openAnikotoById !== "function") return false;
      const ok = await window.openAnikotoById(key.slice(4), null, startEp);
      if (!ok) return false;
      loaderOpened = true;
    } else if (typeof key === "string" && /^VD[MT]_/.test(key)) {
      return playVdKey(key, null, seasonKey, epIndex);
    } else {
      if (!mediaData[catKey] || !mediaData[catKey][key]) return false;
      cat = catKey;
      renderList(catKey);
    }
    // The Anikoto loader already opened the player (viroPlay) — re-selecting
    // here would open it a second time. Only that path skips selectMovie;
    // the native/injected path falls through to it.
    if (loaderOpened) {
      if (dub) {
        dubbed = true;
        syncDubbedToggle();
        updateEpisodeList();
        updateVideo(ep);
        updateDownloads();
        saveState();
      }
      return true;
    }
    cat = catKey;
    selectMovie(key, seasonKey, epIndex);
    if (dub) {
      dubbed = true;
      syncDubbedToggle();
      updateEpisodeList();
      updateVideo(ep);
      updateDownloads();
      saveState();
    }
    return true;
  };

  // Rail "Home" / brand clicks land here (virohome.js)
  window.viroHome = resetView;
});
