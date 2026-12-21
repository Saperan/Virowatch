/**
 * anikoto-loader.js  —  Virowatch × Anikoto / MegaPlay  v3.3
 *
 * Fixes:
 * - Reliable proxy chain with retries + safe JSON parsing
 * - Hover-prefetch so clicking a card feels instant
 * - Background preloads extra pages so search has real coverage
 * - Search shows result count + "still loading" hint
 * - Deep master database search endpoint queries included
 * - MegaPlay server variants (Vidstream-2/Vidstream-1/HD-1/HD-2) selectable
 *   via the ⇄ Source picker (window.vwMegaServer; applied by megaplay-backup)
 */
(function () {
  "use strict";

  const BASE     = "https://anikotoapi.site";
  const MEGAPLAY = "https://megaplay.buzz/stream/s-2";
  const PER_PAGE = 24;
  const TIMEOUT  = 10000;

  // Your Cloudflare Worker (reliable, adds CORS). Tried first; public
  // proxies below stay as fallback. Set to "" to disable.
  const WORKER = "https://anikoto-request.vmtgaming13.workers.dev";

  // Route every browser AniList GraphQL call through a small queue with
  // backoff. Bursts (hover cards, banner prefetch, airing schedule, sync) were
  // tripping AniList's rate limit and then each failure retried the blocked
  // Cloudflare worker, flooding DevTools with 429/CORS/403 errors.
  if (!window._vwAniPatched) {
    window._vwAniPatched = true;
    const _f = window.fetch.bind(window);
    let aniChain = Promise.resolve();
    let aniPauseUntil = 0;
    let aniLastAt = 0;
    function aniJsonResponse(text, status, statusText) {
      return new Response(text, {
        status: status || 200,
        statusText: statusText || "",
        headers: { "Content-Type": "application/json" },
      });
    }
    function aniRateLimited() {
      return aniJsonResponse(JSON.stringify({
        data: null,
        errors: [{ message: "AniList temporarily unavailable (rate limited)" }],
      }), 429, "Too Many Requests");
    }
    function aniFetch(u, o) {
      const run = aniChain.then(async function () {
        if (Date.now() < aniPauseUntil) {
          return { text: JSON.stringify({ data: null, errors: [{ message: "AniList temporarily unavailable (rate limited)" }] }), status: 429, statusText: "Too Many Requests" };
        }
        const wait = 140 - (Date.now() - aniLastAt);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        aniLastAt = Date.now();
        try {
          const r = await _f(u, o);
          const text = await r.text();
          if (r.status === 429 || r.status === 403) aniPauseUntil = Date.now() + 60000;
          return { text: text, status: r.status, statusText: r.statusText };
        } catch (_) {
          // CORS/network failure on a 429 page: pause all AniList traffic
          // instead of retrying through a proxy that is itself blocked.
          aniPauseUntil = Date.now() + 60000;
          return { text: JSON.stringify({ data: null, errors: [{ message: "AniList temporarily unavailable" }] }), status: 503, statusText: "Service Unavailable" };
        }
      });
      aniChain = run.catch(function () {});
      return run.then(function (res) {
        return aniJsonResponse(res.text, res.status, res.statusText);
      });
    }
    window.fetch = function (u, o) {
      const url = typeof u === "string" ? u : (u && u.url) || "";
      if (url.indexOf("https://graphql.anilist.co") === 0) return aniFetch(u, o);
      return _f(u, o);
    };
  }

  // ── Proxy list ────────────────────────────────────────────────────
  const PROXIES = [
    ...(WORKER ? [{
      build: u => `${WORKER}/api?u=${encodeURIComponent(u)}`,
      parse: r => r.json(),
    }] : []),
    {
      build: u => `https://api.allorigins.win/get?url=${encodeURIComponent(u)}`,
      parse: async r => {
        const j = await r.json();
        const raw = j.contents;
        if (!raw) throw new Error("no contents");
        return typeof raw === "string" ? JSON.parse(raw) : raw;
      },
    },
    {
      build: u => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`,
      parse: r => r.json(),
    },
    {
      build: u => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
      parse: r => r.json(),
    },
    {
      build: u => `https://thingproxy.freeboard.io/fetch/${encodeURIComponent(u)}`,
      parse: r => r.json(),
    },
    {
      build: u => `https://corsproxy.io/?url=${encodeURIComponent(u)}`,
      parse: r => r.json(),
    },
  ];

  let winProxy = null; // index of last successful proxy (cached for speed)

  function sleep(ms) { return new Promise(res => setTimeout(res, ms)); }

  // ── Core fetch with proxy chain + retry ───────────────────────────
  async function apiFetch(url, retries = 2) {
    const order = winProxy !== null
      ? [winProxy, ...PROXIES.map((_, i) => i).filter(i => i !== winProxy)]
      : PROXIES.map((_, i) => i);

    for (let attempt = 0; attempt < retries; attempt++) {
      let saw429 = false;
      let retryAfter = 0;
      for (const idx of order) {
        const proxy = PROXIES[idx];
        try {
          const ctrl = new AbortController();
          const tid  = setTimeout(() => ctrl.abort(), TIMEOUT);
          const r    = await fetch(proxy.build(url), { signal: ctrl.signal });
          clearTimeout(tid);
          if (r.status === 429) {
            // Upstream allows 60 req/min per IP — wait it out, not 1.2s.
            saw429 = true;
            const ra = parseInt(r.headers?.get?.("Retry-After"), 10);
            if (ra > 0) retryAfter = Math.max(retryAfter, ra * 1000);
            continue;
          }
          if (!r.ok) continue;
          const data = await proxy.parse(r);
          if (data) { winProxy = idx; return data; }
        } catch (_) {}
      }
      if (attempt < retries - 1) await sleep(saw429 ? Math.max(6000, retryAfter) : 1200 * (attempt + 1));
    }
    return null;
  }

  // ── State ──────────────────────────────────────────────────────────
  // The anime catalog itself now lives in animelib.js (snapshot); this file
  // only owns playback + source resolution.

  // ── MegaPlay server variants ───────────────────────────────────────
  // anikoto.cz fans every episode over the same MegaPlay player on several
  // routes/CDNs: Vidstream-2 (default) and HD-1/HD-2 (the ?s=tcdn / ?s=bcdn
  // alternate CDNs). Vidstream-1 (/videojs/) is removed: its older bundle
  // loads the popunder ad script unconditionally (its referrer exemption
  // check is unreachable), so no referrer trick can clean it. Same
  // episode id either way — pure URL rewrite, so we derive them locally
  // instead of scraping anikoto.cz's server list (3 signed, CORS-blocked
  // requests). megaplay-backup.js applies the pick to every embed load.
  const SRV_KEY = "vw_mega_server";
  const SERVERS = [
    { id: "v2",  label: "Vidstream-2" },
    { id: "hd1", label: "HD-1" },
    { id: "hd2", label: "HD-2" },
  ];
  function serverId() {
    let v = null;
    try { v = localStorage.getItem(SRV_KEY); } catch (_) {}
    return SERVERS.some((s) => s.id === v) ? v : "v2";
  }
  function validServerId(id) {
    return SERVERS.some((s) => s.id === id);
  }
  // Idempotent: strips any variant already on the URL, then applies the
  // chosen one (so re-applying to a live iframe src is safe).
  function serverApplyFor(id, url) {
    if (!url || !/megaplay\.buzz|vidwish\.live/i.test(url)) return url;
    let u = String(url)
      .replace(/\/videojs\/stream\//i, "/stream/")
      .replace(/([?&])s=[^&#]*/gi, "$1")
      .replace(/\?&/g, "?")
      .replace(/&&/g, "&")
      .replace(/[?&]$/, "");
    if (!validServerId(id)) id = serverId();
    if (id === "v1") u = u.replace(/^(https?:\/\/[^/]+)\//i, "$1/videojs/");
    else if (id === "hd1") u += (u.indexOf("?") === -1 ? "?" : "&") + "s=tcdn";
    else if (id === "hd2") u += (u.indexOf("?") === -1 ? "?" : "&") + "s=bcdn";
    return u;
  }
  function serverApply(url) {
    return serverApplyFor(serverId(), url);
  }
  window.vwMegaServer = {
    list : () => SERVERS.slice(),
    get  : serverId,
    label: (id) => (SERVERS.find((s) => s.id === id) || {}).label || id,
    set  : (id) => {
      if (!validServerId(id)) return;
      try { localStorage.setItem(SRV_KEY, id); } catch (_) {}
      window.dispatchEvent(
        new CustomEvent("vw-mega-server-changed", { detail: { id } }),
      );
    },
    apply: serverApply,
    urlFor: serverApplyFor,
  };

  // Phase 6: the four variants are the Anikoto group in the shared registry.
  if (window.VWCore && window.VWCore.sources) {
    SERVERS.forEach((s) => {
      function activate() {
        window.vwMegaServer.set(s.id);
        if (window.vwAnimeApi && window.vwAnimeApi.set) {
          window.vwAnimeApi.set("anikoto");
        } else {
          try { localStorage.setItem("vw_anime_api", "anikoto"); } catch (_) {}
        }
      }
      window.VWCore.sources.register({
        id: "anikoto:" + s.id,
        label: s.label,
        service: "Anikoto",
        kind: "anime",
        available: () => true,
        isActive: () =>
          !!window.vwAnimeApi &&
          window.vwAnimeApi.get() === "anikoto" &&
          serverId() === s.id,
        activate: activate,
        play: (ctx) => {
          activate();
          const f = window.VWCore.player && window.VWCore.player.iframe();
          const url = (ctx && ctx.url) || (f && (f.getAttribute("src") || f.src));
          if (f && url) {
            var next = window.vwMegaServer.urlFor(s.id, url);
            if (window.vwSetEmbedSrc) window.vwSetEmbedSrc(f, next);
            else { f.removeAttribute("sandbox"); f.src = next; }
          }
        },
        resolve: (ctx) => {
          const url = ctx && (ctx.url || ctx.embedUrl);
          return url ? window.vwMegaServer.urlFor(s.id, url) : null;
        },
      });
    });
  }

  // ── Embed URL ──────────────────────────────────────────────────────
  // MegaPlay's player page 410s when the embed request carries no Referer,
  // so the iframe forces referrerpolicy="unsafe-url" (see content.js) and
  // we use the s-2 player route — the newer full player. (s-3 is a dead
  // shell: loads but never requests sources.)
  function embedUrl(ep, type) {
    if (ep.embed_url?.[type])
      return ep.embed_url[type].replace(/\/stream\/s-\d+\//, "/stream/s-2/");
    if (ep.episode_embed_id) return `${MEGAPLAY}/${ep.episode_embed_id}/${type}`;
    return "";
  }

  // ── Inject series into window.mediaData.anime ─────────────────────
  function injectEntry(id, anime, episodes) {
    const hasDub = episodes.some(ep => embedUrl(ep, "dub"));
    const season = {
      chapter       : "Episodes",
      video         : episodes.map(ep => embedUrl(ep, "sub")),
      episodeTitles : episodes.map((ep, i) => ep.title || `Episode ${ep.number || i + 1}`),
    };
    if (hasDub) season.dubbed = episodes.map(ep => embedUrl(ep, "dub"));

    window.mediaData             = window.mediaData || {};
    window.mediaData.anime       = window.mediaData.anime || {};
    window.mediaData.anime[`ANI_${id}`] = {
      title   : anime.title || `ANI_${id}`,
      image   : anime.poster || anime.background_image || "",
      _hidden : true,
      ANI_S1  : season,
    };
    if (window.vwEnsureAge) window.vwEnsureAge(`ANI_${id}`, "ani-id", String(anime.ani_id || id), anime.title || "");
  }

  // ── Series cache + hover-prefetch ─────────────────────────────────
  // Persist the last good /series payload per id: an episode list that
  // loaded once stays playable while the API is rate-limited/offline.
  const SER_KEY = "aniSeries_v1_";
  const SER_TTL = 3 * 24 * 3600 * 1000; // ponytail: tighten if a stale episode list bites
  const EX_KEY = "aniExists_v1_";
  const EX_TTL = 60 * 60 * 1000;
  const seriesMem = Object.create(null);
  const seriesInflight = Object.create(null);
  const existsMem = Object.create(null);
  const existsInflight = Object.create(null);

  function readSeriesCache(id) {
    const mem = seriesMem[id];
    if (mem && Date.now() - mem.t < SER_TTL) return mem.d;
    try {
      const o = JSON.parse(localStorage.getItem(SER_KEY + id) || "null");
      if (o && o.d && Date.now() - o.t < SER_TTL) {
        seriesMem[id] = o;
        return o.d;
      }
    } catch (_) {}
    return null;
  }

  async function fetchSeries(id) {
    const hit = readSeriesCache(id);
    if (hit) return hit;
    if (seriesInflight[id]) return seriesInflight[id];
    const p = (async function () {
      try {
        const data = await apiFetch(`${BASE}/series/${id}`);
        if (data && data.ok) {
          seriesMem[id] = { t: Date.now(), d: data };
          try { localStorage.setItem(SER_KEY + id, JSON.stringify({ t: Date.now(), d: data })); } catch (_) {}
          return data;
        }
      } catch (_) {}
      // Offline/rate-limited fallback: stale persisted copy still plays.
      try {
        const o = JSON.parse(localStorage.getItem(SER_KEY + id) || "null");
        if (o && o.d) return o.d;
      } catch (_) {}
      return null;
    })();
    seriesInflight[id] = p;
    try { return await p; } finally { delete seriesInflight[id]; }
  }

  function readExistsCache(s2Url) {
    const mem = existsMem[s2Url];
    if (mem && Date.now() - mem.t < EX_TTL) return mem.v;
    try {
      const o = JSON.parse(localStorage.getItem(EX_KEY + s2Url) || "null");
      if (o && typeof o.v === "boolean" && Date.now() - o.t < EX_TTL) {
        existsMem[s2Url] = o;
        return o.v;
      }
    } catch (_) {}
    return null;
  }

  async function cachedEmbedExists(s2Url) {
    const hit = readExistsCache(s2Url);
    if (hit !== null) return hit;
    if (existsInflight[s2Url]) return existsInflight[s2Url];
    const p = embedExists(s2Url).then(function (ok) {
      existsMem[s2Url] = { t: Date.now(), v: !!ok };
      try { localStorage.setItem(EX_KEY + s2Url, JSON.stringify({ t: Date.now(), v: !!ok })); } catch (_) {}
      return !!ok;
    });
    existsInflight[s2Url] = p;
    try { return await p; } finally { delete existsInflight[s2Url]; }
  }

  async function prefetchSeries(id) {
    if (window.mediaData?.anime?.[`ANI_${id}`]) return;
    const data = await fetchSeries(id);
    if (!data?.ok) return;
    if (!window.mediaData?.anime?.[`ANI_${id}`]) {
      injectEntry(id, data.data?.anime || {}, data.data?.episodes || []);
    }
    const vids = (window.mediaData?.anime?.[`ANI_${id}`]?.ANI_S1?.video || []).filter(Boolean);
    if (vids.length) {
      const s2Url = vids[0].replace("/stream/s-3/", "/stream/s-2/");
      cachedEmbedExists(s2Url).catch(function () {});
    }
  }
  window.anikotoPrefetchById = function (id) {
    const n = Number(id);
    if (n > 0) prefetchSeries(n).catch(function () {});
  };

  // ── Check whether an episode file really exists on MegaPlay ───────
  // Via the Worker the probe carries the real Referer, so MegaPlay answers
  // 200 (player page = file exists) or 404 (not released yet). Without the
  // Worker we fall back to a public proxy that returns the error page body.
  async function embedExists(s2Url) {
    try {
      const ctrl = new AbortController();
      const tid  = setTimeout(() => ctrl.abort(), 8000);
      if (WORKER) {
        const r = await fetch(
          `${WORKER}/hls?u=${encodeURIComponent(s2Url)}`,
          { signal: ctrl.signal },
        );
        clearTimeout(tid);
        return r.status !== 404; // 404 = not on MegaPlay yet; else assume playable
      }
      const r = await fetch(
        `https://api.allorigins.win/raw?url=${encodeURIComponent(s2Url)}`,
        { signal: ctrl.signal },
      );
      clearTimeout(tid);
      if (!r.ok) return true; // proxy trouble — don't block playback
      const text = await r.text();
      if (/Error Code:\s*<span>404/i.test(text)) return false;
      return true;
    } catch (_) {
      return true; // unknown — assume playable
    }
  }

  // ── Load a series by id, then play it ─────────────────────────────
  // statusCb(state) optional: "loading" | "soon" | "error" | "ready".
  // startEp (0-based, optional) opens playback at that episode instead of 0.
  // Returns true if playback started. Reused by library cards + search results.
  async function openAnikotoById(id, statusCb, startEp) {
    const key = `ANI_${id}`;
    const say = (s) => { if (statusCb) statusCb(s); };

    if (!window.mediaData?.anime?.[key]) {
      if (!statusCb) toast("Loading episodes…");
      say("loading");
      const data = await fetchSeries(id);
      if (!data?.ok) {
        say("error");
        toast("Could not load episodes — check connection");
        window.dispatchEvent?.(new CustomEvent("vw-player-error"));
        return false;
      }
      injectEntry(id, data.data?.anime || {}, data.data?.episodes || []);
    }

    const vids = (window.mediaData.anime[key]?.ANI_S1?.video || []).filter(Boolean);
    if (!vids.length) {
      say("soon");
      toast("No episodes released yet — check back after it airs");
      window.dispatchEvent?.(new CustomEvent("vw-player-error"));
      return false;
    }

    // Probe the first episode so missing files show a message, not a 404 page.
    const s2Url = vids[0].replace("/stream/s-3/", "/stream/s-2/");
    if (!(await cachedEmbedExists(s2Url))) {
      say("soon");
      toast("Not on MegaPlay yet — episode should appear soon");
      window.dispatchEvent?.(new CustomEvent("vw-player-error"));
      return false;
    }

    say("ready");
    window.viroPlay?.("anime", key, startEp);
    return true;
  }
  window.openAnikotoById = openAnikotoById;

  // ── Popup vaccine for MegaPlay embeds ─────────────────────────────
  // MegaPlay's ad scripts call window.open() from inside the iframe, and the
  // iframe can't be sandboxed (their app.main.js detector throws in any
  // sandboxed frame and replaces the player). But Chrome enforces one popup
  // per user gesture (verified with the popup blocker on), so each click
  // that lands on OUR page while a MegaPlay embed is live burns the token
  // with a throwaway popup first — the ad's own popup on that gesture is
  // then blocked. Reusing a named window does NOT consume the token
  // (verified), so it must be a fresh window each time: open it 1x1
  // (features string) so it's a tiny off-screen window, not a flashing
  // about:blank tab, and close it immediately. Clicks inside the iframe
  // itself can't be seen from here; the guaranteed ad-free path for anikoto
  // episodes is the ⇄ Source → Cloudflare player (no iframe).
  const SINK_FEATURES = "popup,width=1,height=1,left=99999,top=99999";
  function megaplayShield() {
    const f = document.getElementById("videoPlayer");
    if (!f) return;
    const isMega = (src) => /megaplay\.buzz|vidwish\.live/i.test(src || "");
    let live = isMega(f.getAttribute("src"));
    new MutationObserver(() => { live = isMega(f.getAttribute("src")); })
      .observe(f, { attributes: true, attributeFilter: ["src"] });
    document.addEventListener("click", () => {
      if (!live) return;
      try {
        const w = window.vwPopupGuard.open("about:blank", "_blank", SINK_FEATURES);
        if (w) w.close();
      } catch (_) {}
    }, true);
  }

  // ── Toast ─────────────────────────────────────────────────────────
  function toast(msg) {
    let t = document.getElementById("vwl-toast");
    if (!t) { t = document.createElement("div"); t.id = "vwl-toast"; document.body.appendChild(t); }
    t.textContent = msg; t.className = "vwl-show";
    clearTimeout(t._tid);
    t._tid = setTimeout(() => { t.className = ""; }, 2600);
  }

  document.addEventListener("DOMContentLoaded", () => {
    setTimeout(megaplayShield, 300);
  });
})();
