/**
 * Virowatch search UI — Phase 3B
 * Concept 1: command palette (focus on the header search field, or Ctrl+K).
 * Concept 2: expanded search page with filters, franchise grouping and a
 * detail panel. Data comes from search.js (window.viroSearch) / the phone
 * server; the old inline results stay as the fallback when this file fails.
 *
 * Card open/watchlist machinery is reused unchanged: VDM_/VDT_ open through
 * window.openVidnestById, ANI_ through window.anikotoFindByAniList + openAnikotoById.
 */
(function () {
  "use strict";

  var RECENT_KEY = "vw_recent_searches";
  var COUNT_KEY = "vw_search_counts";
  var POPULAR_KEY = "vw_popular_searches_v1";
  var POPULAR_TTL = 30 * 60 * 1000;
  var POPULAR_DEFAULTS = ["one piece", "demon slayer", "attack on titan"];
  var DEFAULT_SERVER = "https://virobox.cc/api/vw";
  var popularRemote = null;
  var palCloseTimer = 0;

  var pal = { open: false, seq: 0, items: [], query: "", featured: null, featuredTried: false };
  var exp = {
    open: false, seq: 0, mode: "search", query: "", label: "", items: [],
    sort: "best", genre: "all", year: "all", row: null, heroMore: false,
    genreName: "", genreBack: null
  };
  var suppressFocus = false;
  var palTimer = 0;

  function $(id) { return document.getElementById(id); }
  function h(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function clear(n) { while (n && n.firstChild) n.removeChild(n.firstChild); }
  function trim(q) { return String(q == null ? "" : q).trim(); }
  function endpoint() {
    if (window.viroBackendBase) return window.viroBackendBase();
    try { return Promise.resolve(localStorage.getItem("vw_search_server") || DEFAULT_SERVER); }
    catch (_) { return Promise.resolve(DEFAULT_SERVER); }
  }
  function store(key, value) {
    try {
      if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {}
  }
  function load(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) { return fallback; }
  }

  // ── shared line-icon set (rail + palette) ───────────────────────────
  // One <symbol> sprite, 24px grid, 1.55 stroke, round caps/joins. Rail
  // icons are hydrated by name; palette icons reuse the same symbols.
  var ICON_PATHS = {
    home: '<path d="M4 10.7 12 4l8 6.7V19a1.5 1.5 0 0 1-1.5 1.5H14v-6h-4v6H5.5A1.5 1.5 0 0 1 4 19v-8.3Z"/>',
    movies: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M7.5 5v14M16.5 5v14M3.5 9.5h4M3.5 14.5h4M16.5 9.5h4M16.5 14.5h4"/>',
    live: '<circle cx="12" cy="12" r="2.2"/><path d="M8.4 8.4a5.1 5.1 0 0 0 0 7.2M15.6 8.4a5.1 5.1 0 0 1 0 7.2M5.3 5.3a9.5 9.5 0 0 0 0 13.4M18.7 5.3a9.5 9.5 0 0 1 0 13.4"/>',
    anime: '<path d="M12 3.5c.5 3.4 1.6 4.5 5 5-3.4.5-4.5 1.6-5 5-.5-3.4-1.6-4.5-5-5 3.4-.5 4.5-1.6 5-5Z"/><path d="M18 14.5c.3 2 1 2.7 3 3-2 .3-2.7 1-3 3-.3-2-1-2.7-3-3 2-.3 2.7-1 3-3Z"/>',
    watchlist: '<path d="M6.5 4.5A1.5 1.5 0 0 1 8 3h8a1.5 1.5 0 0 1 1.5 1.5V21L12 17.4 6.5 21V4.5Z"/>',
    party: '<circle cx="9" cy="8" r="3"/><path d="M3.5 20c0-3.1 2.5-5.5 5.5-5.5s5.5 2.4 5.5 5.5"/><path d="m17 11 4.5 2.8L17 16.6V11Z"/>',
    friends: '<circle cx="9" cy="8" r="3"/><path d="M3.5 20c0-3.1 2.5-5.5 5.5-5.5s5.5 2.4 5.5 5.5"/><path d="M16 5.4a3 3 0 0 1 0 5.4M17.6 14.3c2 .6 3.4 2.3 3.4 4.4"/>',
    account: '<circle cx="12" cy="8" r="3.2"/><path d="M5.5 20c0-3.4 2.9-5.8 6.5-5.8s6.5 2.4 6.5 5.8"/>',
    settings: '<path d="M4 7h8M16 7h4M4 17h4M12 17h8"/><circle cx="14" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
    search: '<circle cx="10.8" cy="10.8" r="6.3"/><path d="m15.6 15.6 4.4 4.4"/>',
    clock: '<circle cx="12" cy="12" r="8.2"/><path d="M12 7.5V12l3.1 1.9"/>',
    close: '<path d="m7 7 10 10M17 7 7 17"/>',
    trending: '<path d="m4 16 5.5-5.5 3.5 3.5L20 7"/><path d="M15 7h5v5"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M8 3v4M16 3v4M3.5 10h17"/>',
    grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.2"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>',
    chevron: '<path d="m7 9.5 5 5 5-5"/>',
    arrowRight: '<path d="M4 12h15M14 7l5 5-5 5"/>',
    star: '<path d="m12 3.8 2.5 5.1 5.6.8-4 3.9.9 5.6-5-2.6-5 2.6.9-5.6-4-3.9 5.6-.8L12 3.8Z"/>',
    flame: '<path d="M12 21c3.6 0 6-2.4 6-5.7 0-2.6-1.5-4.7-4-6.8.2 1.9-.6 3.2-1.6 3.8.2-3.4-1.6-6-3.4-7.3.2 3-3 5.5-3 10.3C6 18.6 8.4 21 12 21Z"/>',
    sword: '<path d="M14.5 4.5 20 10l-7.5 7.5H8.5v-4L14.5 4.5Z"/><path d="m4 20 4-4M5.5 18.5 4 20"/>',
    compass: '<circle cx="12" cy="12" r="8.5"/><path d="m15 9-2 5-4 2 2-5 4-2Z"/>',
    smile: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 14.5c.8 1.2 2 2 3.5 2s2.7-.8 3.5-2M9 9.5h.01M15 9.5h.01"/>',
    mask: '<path d="M4.5 5.5c2.5 1 4.5 1 7.5 0 3 1 5 1 7.5 0v6c0 4-3.4 7-7.5 7s-7.5-3-7.5-7v-6Z"/><path d="M8.5 10.5h.01M15.5 10.5h.01M9 15c1.8 1.2 4.2 1.2 6 0"/>',
    heart: '<path d="M12 20s-7-4.4-7-9a4 4 0 0 1 7-2.6A4 4 0 0 1 19 11c0 4.6-7 9-7 9Z"/>',
    atom: '<circle cx="12" cy="12" r="2"/><path d="M4.5 12c0-2.2 3.4-4 7.5-4s7.5 1.8 7.5 4-3.4 4-7.5 4-7.5-1.8-7.5-4Z"/><path d="M8.2 5.3c1.9-1.1 4.9 1 6.7 4.7s2 7.5.1 8.6-4.9-1-6.7-4.7-2-7.5-.1-8.6Z"/><path d="M15.8 5.3c1.9 1.1.1 5-1.8 8.6s-4.8 5.8-6.7 4.7-.1-5 1.8-8.6 4.8-5.8 6.7-4.7Z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4"/>'
  };
  function ensureIconSprite() {
    if ($("vwIconSprite")) return;
    var NS = "http://www.w3.org/2000/svg";
    var sprite = document.createElementNS(NS, "svg");
    sprite.id = "vwIconSprite";
    sprite.setAttribute("aria-hidden", "true");
    sprite.style.cssText = "position:absolute;width:0;height:0;overflow:hidden";
    Object.keys(ICON_PATHS).forEach(function (name) {
      var sym = document.createElementNS(NS, "symbol");
      sym.id = "vwIco-" + name;
      sym.setAttribute("viewBox", "0 0 24 24");
      sym.innerHTML = ICON_PATHS[name];
      sprite.appendChild(sym);
    });
    document.body.appendChild(sprite);
  }
  function icon(name, size) {
    if (!ICON_PATHS[name]) return null;
    ensureIconSprite();
    var NS = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(NS, "svg");
    svg.setAttribute("width", size || 16);
    svg.setAttribute("height", size || 16);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.55");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var use = document.createElementNS(NS, "use");
    use.setAttribute("href", "#vwIco-" + name);
    svg.appendChild(use);
    return svg;
  }
  window.vwIcon = icon;

  function railIconName(item) {
    if (!item) return null;
    if (item.id === "railHomeBtn" || item.dataset.railId === "home") return "home";
    if (item.id === "railWatchlistBtn" || item.dataset.railId === "watchlist") return "watchlist";
    if (item.id === "railPartyBtn") return "party";
    if (item.id === "railSocialBtn") return "friends";
    if (item.id === "railAniListBtn") return "account";
    if (item.id === "railSettingsBtn") return "settings";
    var cat = item.dataset.cat;
    if (cat === "movies") return "movies";
    if (cat === "shows") return "live";
    if (cat === "anime") return "anime";
    var label = ((item.querySelector(".rail-label") || {}).textContent || "").toLowerCase();
    if (/watch party/.test(label)) return "party";
    if (/friends/.test(label)) return "friends";
    return null;
  }
  function hydrateRailIcons() {
    Array.prototype.forEach.call(document.querySelectorAll(".rail .rail-item"), function (item) {
      var span = item.querySelector(".icon");
      if (!span || span.querySelector(".rail-avatar")) return; // keep AniList avatar
      var name = railIconName(item);
      if (!name) return;
      var existing = span.querySelector("svg[data-vw-icon]");
      if (existing && existing.getAttribute("data-vw-icon") === name) return;
      var svg = icon(name, 20);
      if (!svg) return;
      svg.setAttribute("data-vw-icon", name);
      span.textContent = "";
      span.appendChild(svg);
    });
  }
  function startRailIcons() {
    hydrateRailIcons();
    var rail = document.querySelector(".rail");
    if (!rail) return;
    var queued = false;
    new MutationObserver(function () {
      if (queued) return;
      queued = true;
      requestAnimationFrame(function () {
        queued = false;
        hydrateRailIcons();
      });
    }).observe(rail, { childList: true, subtree: true, characterData: true });
  }

  // ── recents / popular ──────────────────────────────────────────────
  function recentList() {
    var list = load(RECENT_KEY, []);
    return Array.isArray(list) ? list.filter(function (q) { return typeof q === "string" && q; }) : [];
  }
  function saveRecent(q) {
    q = trim(q);
    if (q.length < 2) return;
    var list = recentList().filter(function (r) { return r.toLowerCase() !== q.toLowerCase(); });
    list.unshift(q);
    store(RECENT_KEY, list.slice(0, 8));
    var counts = load(COUNT_KEY, {});
    if (!counts || typeof counts !== "object") counts = {};
    var key = q.toLowerCase();
    counts[key] = (parseInt(counts[key], 10) || 0) + 1;
    var keys = Object.keys(counts);
    if (keys.length > 40) {
      keys.sort(function (a, b) { return counts[a] - counts[b]; });
      keys.slice(0, keys.length - 40).forEach(function (k) { delete counts[k]; });
    }
    store(COUNT_KEY, counts);
    trackSearch(q);
  }
  function trackSearch(q) {
    q = trim(q);
    if (q.length < 2) return;
    endpoint().then(function (base) {
      var url = base + "/search?track=" + encodeURIComponent(q) + "&_=" + Date.now();
      var p = window.viroApiFetch
        ? window.viroApiFetch(url, { cache: "no-store", keepalive: true })
        : Promise.resolve(window.viroApiHeaders ? window.viroApiHeaders() : {}).then(function (hdr) {
            return fetch(url, { headers: hdr || {}, cache: "no-store", keepalive: true });
          });
      return p.catch(function () {});
    }).catch(function () {});
  }
  function refreshPopular(force) {
    var cached = load(POPULAR_KEY, null);
    if (cached && cached.d && cached.d.length) {
      popularRemote = cached.d;
      if (!force && cached.t && Date.now() - cached.t < POPULAR_TTL) return;
    }
    endpoint().then(function (base) {
      var url = base + "/search?popular=1";
      var ctrl = new AbortController();
      var tid = setTimeout(function () { ctrl.abort(); }, 5000);
      var p = window.viroApiFetch
        ? window.viroApiFetch(url, { cache: "no-store", signal: ctrl.signal })
        : Promise.resolve(window.viroApiHeaders ? window.viroApiHeaders() : {}).then(function (hdr) {
            return fetch(url, { headers: hdr || {}, cache: "no-store", signal: ctrl.signal });
          });
      return p.finally(function () { clearTimeout(tid); });
    }).then(function (r) { return r && r.ok ? r.json() : null; }).then(function (d) {
      var arr = ((d && d.items) || []).map(function (x) {
        return typeof x === "string" ? x : (x && x.q) || "";
      }).filter(Boolean);
      if (!arr.length) return;
      popularRemote = arr;
      store(POPULAR_KEY, { t: Date.now(), d: arr });
      if (pal.open) {
        var inp = $("vwPalInput");
        if (inp && !trim(inp.value)) renderPaletteColumns();
      }
    }).catch(function () {});
  }
  function removeRecent(q) {
    store(RECENT_KEY, recentList().filter(function (r) {
      return r.toLowerCase() !== String(q).toLowerCase();
    }));
  }
  function popularList() {
    var counts = load(COUNT_KEY, {});
    if (!counts || typeof counts !== "object") counts = {};
    var cached = load(POPULAR_KEY, null);
    var remote = popularRemote || (cached && cached.d) || [];
    var localTop = Object.keys(counts).sort(function (a, b) {
      return (counts[b] || 0) - (counts[a] || 0);
    }).slice(0, 8);
    var recents = recentList().slice().sort(function (a, b) {
      return (counts[b.toLowerCase()] || 0) - (counts[a.toLowerCase()] || 0);
    });
    var out = [];
    remote.concat(localTop, recents, POPULAR_DEFAULTS).forEach(function (q) {
      if (!q || out.length >= 8) return;
      var low = q.toLowerCase();
      if (out.some(function (o) { return o.toLowerCase() === low; })) return;
      out.push(q);
    });
    return out;
  }

  // ── item helpers ───────────────────────────────────────────────────
  function typeOf(it) {
    var key = (it && it.key) || "";
    if (it && (it.aniId != null || it.catKey === "anime" || it.t === "anime" || /^ANI_/.test(key))) return "anime";
    if (it && (it.catKey === "shows" || it.t === "tv" || /^VDT_/.test(key))) return "shows";
    return "movies";
  }
  var TYPE_LABEL = { anime: "Anime", shows: "TV show", movies: "Movie" };

  function genresOf(it) {
    return it && Array.isArray(it.genres)
      ? it.genres.filter(function (g) { return typeof g === "string" && g; })
      : [];
  }
  function yearOf(it) {
    var y = it && it.year;
    return y == null ? "" : String(y);
  }

  function openAnimeByAniList(aniListId, key) {
    var id = String(aniListId || "");
    return Promise.resolve()
      .then(function () {
        // The snapshot is lazy: a cold search click must load it before the
        // AniList id -> Anikoto id lookup or every result silently no-ops.
        return window.anikotoEnsureIndex ? window.anikotoEnsureIndex() : null;
      })
      .then(function () {
        return window.anikotoFindByAniList && window.anikotoFindByAniList(id);
      })
      .then(function (hit) {
        if (hit && window.openAnikotoById) return window.openAnikotoById(hit.id);
        if (window.viroPlay) return window.viroPlay("anime", key || "ANI_" + id);
        return null;
      })
      .catch(function () { return null; });
  }

  function openItem(it) {
    if (!it) return null;
    // Search page sits above the player (z 300 vs 200); mark playback so the
    // player can layer above the results instead of opening underneath.
    if (exp.open || pal.open) document.body.classList.add("vw-play-from-search");
    if (typeof it.open === "function") return it.open();
    var key = it.key || "";
    if (/^VD[MT]_/.test(key) && window.openVidnestById) return window.openVidnestById(key);
    if (/^ANI_/.test(key)) {
      return openAnimeByAniList(it.aniListId || it.id || key.slice(4), key);
    }
    if (it.aniId != null && window.openAnikotoById) return window.openAnikotoById(it.aniId);
    return null;
  }

  // Fill desc/genres/year from the raw server reply while search.js still
  // returns only title/img/score (Worker's server contract adds the fields).
  function rawKey(it) {
    if (!it) return "";
    if (it.t === "movie") return "VDM_" + it.id;
    if (it.t === "tv") return "VDT_" + it.id;
    if (it.t === "anime") return "ANI_" + it.id;
    return "";
  }
  var rawCache = new Map(); // q -> { ts, results }
  async function fetchRaw(q, timeout) {
    var hit = rawCache.get(q);
    if (hit && Date.now() - hit.ts < 10 * 60 * 1000) return hit.results;
    var base = await endpoint();
    var url = base + "/search?q=" + encodeURIComponent(q);
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, timeout || 8000);
    try {
      var r = window.viroApiFetch
        ? await window.viroApiFetch(url, { signal: ctrl.signal })
        : await fetch(url, { signal: ctrl.signal, headers: window.viroApiHeaders ? await window.viroApiHeaders() : {} });
      if (!r.ok) return null;
      var data = await r.json();
      if (!data || !Array.isArray(data.results)) return null;
      rawCache.set(q, { ts: Date.now(), results: data.results });
      return data.results;
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  // Server genre browse: GET /search?genre=NAME returns the same item shape
  // as q= search. Empty/absent endpoint falls back to filtering the items
  // already on the page (never a plain title search).
  var genreCache = new Map();
  async function fetchGenre(name, timeout) {
    var key = trim(name).toLowerCase();
    if (!key) return [];
    var hit = genreCache.get(key);
    if (hit && Date.now() - hit.ts < 10 * 60 * 1000) return hit.results;
    var base = await endpoint();
    var url = base + "/search?genre=" + encodeURIComponent(name);
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, timeout || 8000);
    try {
      var r = window.viroApiFetch
        ? await window.viroApiFetch(url, { signal: ctrl.signal })
        : await fetch(url, { signal: ctrl.signal, headers: window.viroApiHeaders ? await window.viroApiHeaders() : {} });
      if (!r.ok) return null;
      var data = await r.json();
      var raw = data && (Array.isArray(data.results) ? data.results : data.items);
      if (!Array.isArray(raw)) return null;
      var mapped = mapRaw(raw);
      genreCache.set(key, { ts: Date.now(), results: mapped });
      return mapped;
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function mapRaw(rawItems) {
    var out = [];
    (rawItems || []).forEach(function (it) {
      if (!it || !it.title) return;
      out.push({
        score: it.score || 500, title: it.title, img: it.img || "",
        back: it.back || null,
        key: rawKey(it), id: it.id, t: it.t,
        catKey: it.t === "anime" ? "anime" : it.t === "tv" ? "shows" : "movies",
        desc: it.desc || null,
        genres: Array.isArray(it.genres) ? it.genres : [],
        year: it.year || null,
        format: it.format || null,
        status: it.status || null
      });
    });
    return out;
  }
  function enrich(items, q) {
    if (!items || !items.length) return Promise.resolve(items || []);
    // Missing year alone OR missing genres alone needs the raw reply: search.js
    // drops both, and dedupe's year rule is blind without them.
    var missing = items.some(function (it) { return !genresOf(it).length || !yearOf(it); });
    if (!missing) return Promise.resolve(items);
    return fetchRaw(q, 4000).then(function (rawItems) {
      var byKey = {};
      (rawItems || []).forEach(function (raw) { byKey[rawKey(raw)] = raw; });
      items.forEach(function (it) {
        var raw = byKey[it.key || ""];
        if (!raw) return;
        if (it.desc == null) it.desc = raw.desc || null;
        if (!it.back) it.back = raw.back || null;
        if (!genresOf(it).length) it.genres = Array.isArray(raw.genres) ? raw.genres : [];
        if (it.year == null) it.year = raw.year || null;
        if (it.format == null) it.format = raw.format || null;
        if (it.status == null) it.status = raw.status || null;
      });
      return items;
    });
  }

  // Off-LAN fallback: the in-page Vidnest/Anikoto search APIs (same ones the
  // old inline flow uses), mapped to the palette item shape.
  async function fallbackSearch(q) {
    var out = [];
    // Search is also reachable before the Anime tab has ever been opened.
    if (window.anikotoEnsureIndex && !(window.anikotoIndexReady && window.anikotoIndexReady())) {
      try { await window.anikotoEnsureIndex(); } catch (_) {}
    }
    if (window.anikotoSearch) {
      try {
        (window.anikotoSearch(q) || []).forEach(function (a) {
          out.push({
            score: a.score || 300, title: a.title, img: a.poster || "",
            catKey: "anime", key: a.aniListId ? "ANI_" + a.aniListId : "",
            aniId: a.id, aniListId: a.aniListId,
            open: function () { return window.openAnikotoById && window.openAnikotoById(a.id); }
          });
        });
      } catch (_) {}
    }
    if (window.vidnestSearch) {
      try {
        (await window.vidnestSearch(q) || []).forEach(function (v) { out.push(v); });
      } catch (_) {}
    }
    return out;
  }

  // Same title from two catalogs (AniList anime + TMDB tv for the same show)
  // rendered as two rows. Collapse only cross-catalog twins: same normalized
  // title AND no more than a year apart. Different years are different works
  // (Taxi 1998 / 2004 / 2015, sequels keep separate titles). Rank preference
  // applies only inside a collapsed twin.
  var TYPE_RANK = { anime: 0, tv: 1, movie: 2 };
  function dedupeTitles(items) {
    var groups = {}, order = [];
    (items || []).forEach(function (it) {
      var base = String(it.title || "").toLowerCase()
        .replace(/[^a-z0-9]+/g, " ").trim();
      if (!base) base = "key:" + (it.key || it.id);
      var bucket = groups[base];
      if (!bucket) { bucket = groups[base] = []; order.push(base); }
      var y = Number(it.year) || 0;
      var twin = -1;
      for (var i = 0; i < bucket.length; i++) {
        var oy = Number(bucket[i].year) || 0;
        // Only known years within 1 collapse; an unknown year is not proof
        // of a twin and must not hide a real different-year work.
        if (y && oy && Math.abs(y - oy) <= 1) { twin = i; break; }
      }
      if (twin < 0) { bucket.push(it); return; }
      var a = TYPE_RANK[it.t], b = TYPE_RANK[bucket[twin].t];
      if ((a == null ? 9 : a) < (b == null ? 9 : b)) bucket[twin] = it;
    });
    var out = [];
    order.forEach(function (k) {
      groups[k].forEach(function (it) { out.push(it); });
    });
    return out;
  }

  async function searchAll(q) {
    var items = null;
    try { items = await (window.viroSearch ? window.viroSearch(q) : null); } catch (_) {}
    if (!items || !items.length) {
      // Cold server can miss search.js's own timeout; one longer direct try
      // against the same endpoint keeps quality, then the in-page fallback.
      var raw = await fetchRaw(q, 8000);
      if (raw && raw.length) items = mapRaw(raw);
    }
    if (!items || !items.length) {
      var fallback = await fallbackSearch(q);
      if (fallback.length) items = fallback;
    }
    // Enrich BEFORE dedupe: search.js drops year/genres, so the year rule
    // below would see nulls and collapse different-year works again.
    return dedupeTitles(await enrich(items || [], q));
  }

  // ── palette (Concept 1) ────────────────────────────────────────────
  function ensurePalette() {
    if ($("vwSearchPalette")) return;
    var overlay = h("div", "vw-pal-overlay");
    overlay.id = "vwSearchPalette";
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="vw-pal" role="dialog" aria-modal="true" aria-label="Search">' +
        '<div class="vw-pal-top">' +
          '<span class="vw-pal-icon" aria-hidden="true">⌕</span>' +
          '<input id="vwPalInput" class="vw-pal-input" type="text" autocomplete="off" spellcheck="false" ' +
            'aria-label="Search anime, movies and shows" placeholder="Search anime, movies, shows…" />' +
          '<span class="vw-pal-hint">Esc</span>' +
        '</div>' +
        '<div class="vw-pal-body" id="vwPalBody">' +
          '<section class="vw-pal-col vw-pal-actions"><h3>Quick actions</h3><div id="vwPalActions"></div></section>' +
          '<section class="vw-pal-col"><h3>Recent searches</h3><div id="vwPalRecents"></div></section>' +
          '<section class="vw-pal-col"><h3>Popular this week</h3><div id="vwPalPopular"></div></section>' +
          '<aside class="vw-pal-feature" id="vwPalFeature" aria-label="Featured title"></aside>' +
        '</div>' +
        '<div class="vw-pal-results" id="vwPalResults" hidden></div>' +
        '<div class="vw-pal-foot">Enter opens the full results page · Ctrl+K anytime</div>' +
      '</div>';
    document.body.appendChild(overlay);

    overlay.addEventListener("mousedown", function (e) {
      if (e.target === overlay) closePalette();
    });
    var input = $("vwPalInput");
    input.addEventListener("input", function () { onPaletteInput(); });
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        commitPalette();
      }
    });
    renderPaletteColumns();
  }

  function renderPaletteColumns() {
    var actions = $("vwPalActions");
    var recents = $("vwPalRecents");
    var popular = $("vwPalPopular");
    if (!actions || !recents || !popular) return;

    clear(actions);
    [
      ["Trending anime", "What everyone is watching", "anime", "trending", "trending"],
      ["This season", "Currently airing", "anime", "airing", "calendar"],
      ["Popular movies", "Top TMDB picks", "movies", "popular", "movies"]
    ].forEach(function (a) {
      var b = h("button", "vw-pal-action");
      b.type = "button";
      var tile = h("span", "vw-pal-action-icon");
      var ico = icon(a[4], 18);
      if (ico) tile.appendChild(ico);
      b.appendChild(tile);
      b.appendChild(h("span", "vw-pal-action-title", a[0]));
      b.appendChild(h("span", "vw-pal-action-sub", a[1]));
      b.addEventListener("click", function () { openLibrary(a[2], a[3], a[0]); });
      actions.appendChild(b);
    });

    clear(recents);
    var list = recentList();
    if (!list.length) {
      recents.appendChild(h("p", "vw-pal-empty", "Your searches will show up here."));
    } else {
      list.forEach(function (q) {
        var row = h("div", "vw-pal-recent-row");
        var b = h("button", "vw-pal-chip vw-pal-chip--recent");
        b.type = "button";
        b.dataset.query = q;
        var clock = icon("clock", 14);
        if (clock) b.appendChild(clock);
        b.appendChild(h("span", "vw-pal-chip-text", q));
        b.addEventListener("click", function () {
          $("vwPalInput").value = q;
          onPaletteInput();
          $("vwPalInput").focus();
        });
        var x = h("button", "vw-pal-recent-clear");
        x.type = "button";
        x.setAttribute("aria-label", "Remove " + q + " from recent searches");
        var xi = icon("close", 12);
        if (xi) x.appendChild(xi);
        x.addEventListener("click", function (e) {
          e.stopPropagation();
          removeRecent(q);
          renderPaletteColumns();
        });
        row.appendChild(b);
        row.appendChild(x);
        recents.appendChild(row);
      });
    }

    clear(popular);
    popularList().forEach(function (q) {
      var b = h("button", "vw-pal-chip vw-pal-chip--ghost");
      b.type = "button";
      var ico = icon("search", 14);
      if (ico) b.appendChild(ico);
      b.appendChild(h("span", "vw-pal-chip-text", q));
      b.addEventListener("click", function () {
        $("vwPalInput").value = q;
        onPaletteInput();
        $("vwPalInput").focus();
      });
      popular.appendChild(b);
    });
  }

  function renderFeatured() {
    var box = $("vwPalFeature");
    if (!box) return;
    clear(box);
    if (pal.featured) {
      var it = pal.featured;
      var btn = h("button", "vw-pal-feature-card");
      btn.type = "button";
      btn.appendChild(cardImg(it));
      var meta = h("span", "vw-pal-feature-meta");
      meta.appendChild(h("span", "vw-pal-feature-kicker", "Featured"));
      meta.appendChild(h("span", "vw-pal-feature-title", it.title || ""));
      var sub = [yearOf(it), genresOf(it).slice(0, 2).join(" · ")].filter(Boolean).join(" · ");
      if (sub) meta.appendChild(h("span", "vw-pal-feature-sub", sub));
      btn.appendChild(meta);
      btn.addEventListener("click", function () {
        closePalette();
        openItem(it);
      });
      box.appendChild(btn);
      return;
    }
    if (pal.featuredTried || !window.viroLibrary) {
      box.appendChild(h("p", "vw-pal-empty", "Featured title unavailable."));
      return;
    }
    box.appendChild(h("p", "vw-pal-empty", "Featured title loading…"));
    pal.featuredTried = true;
    // one retry: same cold-cache timeout as shelves
    var fetchFeature = function () {
      return window.viroLibrary("anime", 1, 1, "trending").then(function (p) {
        return p || window.viroLibrary("anime", 1, 1, "trending");
      });
    };
    fetchFeature().then(function (page) {
      var first = page && page.items && page.items[0];
      if (!first) {
        if ($("vwPalFeature")) {
          clear($("vwPalFeature"));
          $("vwPalFeature").appendChild(h("p", "vw-pal-empty", "Featured title unavailable."));
        }
        return;
      }
      pal.featured = {
        title: first.title, img: first.img, key: first.key, id: first.id,
        t: first.t, year: first.year, genres: first.genres || []
      };
      renderFeatured();
    }).catch(function () {});
  }

  function openPalette(prefill) {
    ensurePalette();
    if (exp.open) return;
    var overlay = $("vwSearchPalette");
    if (!overlay) return;
    clearTimeout(palCloseTimer);
    pal.open = true;
    overlay.hidden = false;
    overlay.classList.remove("is-closing");
    // Force a frame so the open transition always runs from its base state.
    void overlay.offsetWidth;
    overlay.classList.add("is-open");
    document.body.classList.add("vw-sr-lock");
    renderPaletteColumns();
    refreshPopular(false);
    renderFeatured();
    var input = $("vwPalInput");
    input.value = trim(prefill || (($("searchInput") || {}).value || ""));
    input.focus();
    input.select();
    onPaletteInput();
  }

  function closePalette(refocus) {
    var overlay = $("vwSearchPalette");
    if (!overlay || !pal.open) return;
    pal.open = false;
    pal.seq++;
    clearTimeout(palTimer);
    clearTimeout(palCloseTimer);
    overlay.classList.remove("is-open");
    overlay.classList.add("is-closing");
    var finish = function () {
      if (pal.open) return;
      overlay.hidden = true;
      overlay.classList.remove("is-closing");
    };
    palCloseTimer = setTimeout(finish, 190);
    updateLock();
    if (refocus !== false) {
      var base = $("searchInput");
      if (base) {
        suppressFocus = true;
        base.focus();
        setTimeout(function () { suppressFocus = false; }, 0);
      }
    }
  }

  function onPaletteInput() {
    var q = trim($("vwPalInput") && $("vwPalInput").value);
    var body = $("vwPalBody");
    var results = $("vwPalResults");
    if (!body || !results) return;
    clearTimeout(palTimer);
    if (!q) {
      pal.query = "";
      results.hidden = true;
      body.hidden = false;
      return;
    }
    if (q.length < 2) {
      results.hidden = true;
      body.hidden = false;
      return;
    }
    body.hidden = true;
    results.hidden = false;
    clear(results);
    results.appendChild(h("p", "vw-pal-empty", "Searching…"));
    palTimer = setTimeout(function () { runPaletteSearch(q); }, 260);
  }

  async function runPaletteSearch(q) {
    var my = ++pal.seq;
    pal.query = q;
    var items = [];
    try { items = (await searchAll(q)) || []; } catch (_) {}
    if (my !== pal.seq || !pal.open) return;
    pal.items = items;
    var results = $("vwPalResults");
    if (!results) return;
    clear(results);
    if (!items.length) {
      results.appendChild(h("p", "vw-pal-empty", "No results for " + q + ". Press Enter to try the full page."));
      return;
    }
    items.slice(0, 8).forEach(function (it) {
      var row = h("button", "vw-pal-result");
      row.type = "button";
      row.appendChild(cardImg(it));
      var info = h("span", "vw-pal-result-info");
      info.appendChild(h("span", "vw-pal-result-title", it.title || ""));
      var bits = [TYPE_LABEL[typeOf(it)], yearOf(it), genresOf(it).slice(0, 2).join(" · ")].filter(Boolean);
      info.appendChild(h("span", "vw-pal-result-sub", bits.join(" · ")));
      row.appendChild(info);
      row.addEventListener("click", function () {
        openExpanded(q);
      });
      results.appendChild(row);
    });
    var all = h("button", "vw-pal-see-all", "See all results for " + q + " →");
    all.type = "button";
    all.addEventListener("click", function () { openExpanded(q); });
    results.appendChild(all);
  }

  function commitPalette() {
    var q = trim($("vwPalInput") && $("vwPalInput").value);
    if (q.length < 2) return;
    openExpanded(q);
  }

  // ── expanded page (Concept 2, round 2 layout) ──────────────────────
  var ROW_DEFS = [
    { key: "anime", title: "Anime Series" },
    { key: "anime_movies", title: "Anime Movies" },
    { key: "movies", title: "Movies" },
    { key: "shows", title: "TV Shows" },
    { key: "related", title: "Related Results" }
  ];

  function ensurePage() {
    if ($("vwSrPage")) return;
    var page = h("div", "vw-sr");
    page.id = "vwSrPage";
    page.hidden = true;
    page.innerHTML =
      '<div class="vw-sr-head">' +
        '<div class="vw-sr-topline">' +
          '<button type="button" class="vw-sr-back" id="vwSrClose">← Back</button>' +
          '<h2 class="vw-sr-label" id="vwSrLabel"></h2>' +
        '</div>' +
        '<div class="vw-sr-bar" id="vwSrBar">' +
          '<span class="vw-sr-icon" aria-hidden="true">⌕</span>' +
          '<input id="vwSrInput" class="vw-sr-input" type="text" autocomplete="off" spellcheck="false" ' +
            'aria-label="Search again" placeholder="Search anime, movies, shows…" />' +
          '<button type="button" class="vw-sr-go" id="vwSrGo">Search</button>' +
        '</div>' +
      '</div>' +
      '<section class="vw-sr-hero" id="vwSrHero"></section>' +
      '<div class="vw-sr-toolbar">' +
        '<p class="vw-sr-count" id="vwSrCount"></p>' +
        '<div class="vw-sr-chips" id="vwSrChips"></div>' +
      '</div>' +
      '<div class="vw-sr-rows" id="vwSrRows"></div>';
    document.body.appendChild(page);

    $("vwSrClose").addEventListener("click", function () { closeExpanded(true); });
    $("vwSrGo").addEventListener("click", function () { submitExpandedSearch(); });
    $("vwSrInput").addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        submitExpandedSearch();
      }
    });
    document.addEventListener("click", function () { closeMenus(); });
    $("vwSrPage").addEventListener("scroll", function () {
      var head = $("vwSrPage").querySelector(".vw-sr-head");
      var y = $("vwSrPage").scrollTop;
      // Hysteresis: one threshold made the header flip between states when
      // hovering around it. Collapse past 80, expand below 20, hold between.
      if (head && y > 80) head.classList.add("is-compact");
      else if (head && y < 20) head.classList.remove("is-compact");
    }, { passive: true });
  }

  function closeMenus(except) {
    Array.prototype.forEach.call(document.querySelectorAll(".vw-sr-menu"), function (m) {
      if (m !== except) m.hidden = true;
    });
  }

  function updateLock() {
    document.body.classList.toggle("vw-sr-lock", pal.open || exp.open);
  }

  function showPage() {
    ensurePage();
    if (pal.open) closePalette(false);
    var fresh = !exp.open;
    exp.open = true;
    var page = $("vwSrPage");
    page.hidden = false;
    if (fresh) {
      page.scrollTop = 0;
      var head = page.querySelector(".vw-sr-head");
      if (head) head.classList.remove("is-compact");
    }
    updateLock();
  }

  function morphBarToHeader(done) {
    var page = $("vwSrPage");
    var bar = $("vwSrBar");
    var base = $("searchInput");
    if (!page || !bar || !base) return false;
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
    var from = bar.getBoundingClientRect();
    var to = base.getBoundingClientRect();
    if (!from.width || !from.height || !to.width || !to.height) return false;

    var clone = bar.cloneNode(true);
    clone.removeAttribute("id");
    Array.prototype.forEach.call(clone.querySelectorAll("[id]"), function (n) {
      n.removeAttribute("id");
    });
    // Ghost is visual only: pointer-events does not block Tab + Enter.
    clone.setAttribute("aria-hidden", "true");
    Array.prototype.forEach.call(clone.querySelectorAll("input,button,a,select,textarea,[tabindex]"), function (n) {
      n.setAttribute("tabindex", "-1");
    });
    clone.className += " vw-sr-morph";
    clone.style.cssText =
      "position:fixed;left:" + from.left + "px;top:" + from.top + "px;" +
      "width:" + from.width + "px;height:" + from.height + "px;" +
      "margin:0;max-width:none;box-sizing:border-box;z-index:400;" +
      "pointer-events:none;opacity:1;" +
      "transition:left 220ms cubic-bezier(.2,.7,.2,1)," +
      "top 220ms cubic-bezier(.2,.7,.2,1)," +
      "width 220ms cubic-bezier(.2,.7,.2,1)," +
      "height 220ms cubic-bezier(.2,.7,.2,1),opacity 220ms ease;";
    document.body.appendChild(clone);
    page.hidden = true;
    clone.getBoundingClientRect();
    requestAnimationFrame(function () {
      clone.style.left = to.left + "px";
      clone.style.top = to.top + "px";
      clone.style.width = to.width + "px";
      clone.style.height = to.height + "px";
      clone.style.opacity = "0.15";
    });
    setTimeout(function () {
      if (clone.parentNode) clone.parentNode.removeChild(clone);
      done();
    }, 240);
    return true;
  }

  function closeExpanded(refocus) {
    var page = $("vwSrPage");
    if (!page || !exp.open) return;
    exp.open = false;
    exp.seq++;
    exp.row = null;
    exp.heroMore = false;
    exp.items = []; // stale items must not feed a later genre fallback
    document.body.classList.remove("vw-play-from-search");
    updateLock();
    // Carry the page query into the header field the bar morphs into.
    var pageInput = $("vwSrInput");
    var header = $("searchInput");
    if (header && pageInput) header.value = pageInput.value || "";
    var finish = function () {
      // A click, Ctrl+K or reopen during the 240ms morph must win: stealing
      // focus then would leave the palette open with keystrokes landing in
      // the hidden header input.
      if (pal.open || exp.open) return;
      if (refocus !== false) {
        var base = $("searchInput");
        if (base) {
          suppressFocus = true;
          base.focus();
          setTimeout(function () { suppressFocus = false; }, 0);
        }
      }
    };
    if (refocus !== false && morphBarToHeader(finish)) return;
    page.hidden = true;
    finish();
  }

  function submitExpandedSearch() {
    var input = $("vwSrInput");
    var q = trim(input && input.value);
    if (q.length < 2) return;
    runSearch(q);
  }

  function resetFilters() {
    exp.sort = "best";
    exp.genre = "all";
    exp.year = "all";
    exp.row = null;
    exp.heroMore = false;
    exp.genreName = "";
    exp.genreBack = null;
  }

  function setLoadingPage() {
    var hero = $("vwSrHero");
    if (hero) { clear(hero); hero.hidden = true; }
    var rows = $("vwSrRows");
    if (rows) {
      clear(rows);
      rows.appendChild(h("p", "vw-sr-empty", "Searching…"));
    }
    var count = $("vwSrCount");
    if (count) count.textContent = "Searching…";
    var chips = $("vwSrChips");
    if (chips) clear(chips);
  }

  function openExpanded(q) {
    q = trim(q);
    resetFilters();
    showPage();
    var input = $("vwSrInput");
    if (input) input.value = q;
    exp.query = q;
    exp.label = q ? 'Search results for "' + q + '"' : "Search";
    return runSearch(q, true);
  }

  function openLibrary(kind, sort, label) {
    resetFilters();
    showPage();
    var input = $("vwSrInput");
    if (input) input.value = "";
    exp.mode = "library";
    exp.query = "";
    exp.label = label;
    exp.items = [];
    ++exp.seq;
    renderExpanded();
    if (!window.viroLibrary) {
      renderExpanded();
      return Promise.resolve();
    }
    var my = exp.seq;
    setLoadingPage();
    // one retry: viroLibrary's 3.5s timeout misses a cold server cache on the
    // first call of the day; the retry lands on the warm cache
    var fetchShelf = function () {
      return window.viroLibrary(kind, 1, 24, sort).then(function (p) {
        return p || window.viroLibrary(kind, 1, 24, sort);
      });
    };
    return Promise.resolve(fetchShelf()).then(function (payload) {
      if (my !== exp.seq) return;
      var items = (payload && payload.items) || [];
      exp.items = items.map(function (it) {
        return {
          title: it.title, img: it.img, back: it.back || null, key: it.key, id: it.id,
          t: it.t, year: it.year, genres: Array.isArray(it.genres) ? it.genres : [],
          catKey: it.t === "anime" ? "anime" : it.t === "tv" ? "shows" : "movies",
          rating: it.rating
        };
      });
      renderExpanded();
    }).catch(function () { renderExpanded(); });
  }

  async function runSearch(q, remember) {
    resetFilters();
    showPage();
    exp.mode = "search";
    exp.query = q;
    exp.label = q ? 'Search results for "' + q + '"' : "Search results";
    exp.items = [];
    var my = ++exp.seq;
    renderExpanded();
    setLoadingPage();
    var items = [];
    try { items = (await searchAll(q)) || []; } catch (_) {}
    if (my !== exp.seq) return;
    exp.items = items;
    if (remember !== false && q.length >= 2) saveRecent(q);
    renderExpanded();
  }

  // Genre chip / dropdown: browse the server genre feed, not a title search.
  function openGenre(name) {
    name = trim(name);
    if (!name) return Promise.resolve();
    // Keep the previous search page so "All genres" can restore it.
    if (exp.mode !== "genre") {
      exp.genreBack = {
        mode: exp.mode, query: exp.query, label: exp.label,
        items: exp.items.slice(), genre: exp.genre,
        sort: exp.sort, year: exp.year
      };
    }
    resetFiltersKeepBack();
    showPage();
    exp.mode = "genre";
    exp.genreName = name;
    exp.query = "";
    exp.label = "Genre: " + name;
    exp.items = [];
    var input = $("vwSrInput");
    if (input) input.value = "";
    renderExpanded();
    return runGenre(name);
  }

  function resetFiltersKeepBack() {
    var back = exp.genreBack;
    resetFilters();
    exp.genreBack = back;
  }

  async function runGenre(name) {
    var my = ++exp.seq;
    setLoadingPage();
    var items = null;
    try { items = await fetchGenre(name); } catch (_) {}
    if (my !== exp.seq) return;
    // Server genre feed not shipped yet / unreachable: filter the page's
    // existing results locally instead of falling back to a title search.
    if ((!items || !items.length) && exp.genreBack && exp.genreBack.items.length) {
      var low = name.toLowerCase();
      items = exp.genreBack.items.filter(function (it) {
        return genresOf(it).some(function (g) { return g.toLowerCase() === low; });
      });
    }
    exp.items = items || [];
    renderExpanded();
  }

  function renderExpanded() {
    if (!exp.open) return;
    var label = $("vwSrLabel");
    if (label) label.textContent = exp.label || "Search";
    var input = $("vwSrInput");
    if (input && document.activeElement !== input && exp.mode === "search") input.value = exp.query;

    var list = filteredItems();
    var visible = exp.row
      ? list.filter(function (it) { return rowKeyOf(it) === exp.row; })
      : list;
    var count = $("vwSrCount");
    if (count) {
      count.textContent = "About " + visible.length + " result" +
        (visible.length === 1 ? "" : "s");
    }
    renderChips();

    var hero = $("vwSrHero");
    var rows = $("vwSrRows");
    if (!rows) return;
    clear(rows);

    if (exp.row) {
      if (hero) { clear(hero); hero.hidden = true; }
      renderRowView(visible, exp.row, rows);
      return;
    }

    if (hero) {
      hero.hidden = false;
      renderHero(pickHero(list, exp.query), hero);
    }
    var map = {};
    ROW_DEFS.forEach(function (d) { map[d.key] = []; });
    list.forEach(function (it) { map[rowKeyOf(it)].push(it); });
    var shown = 0;
    ROW_DEFS.forEach(function (def) {
      var items = map[def.key];
      if (!items.length) return;
      shown++;
      rows.appendChild(rowSection(def, items));
    });
    if (!shown) {
      rows.appendChild(h("p", "vw-sr-empty",
        exp.mode === "search" ? "No results found." : "Nothing loaded for this shelf."));
    }
  }

  // ── filters ────────────────────────────────────────────────────────
  function uniqueGenres(items) {
    var out = [];
    items.forEach(function (it) {
      genresOf(it).forEach(function (g) {
        if (out.indexOf(g) < 0) out.push(g);
      });
    });
    return out.sort();
  }

  function uniqueYears(items) {
    var out = [];
    items.forEach(function (it) {
      var y = parseInt(it.year, 10);
      if (y && out.indexOf(String(y)) < 0) out.push(String(y));
    });
    return out.sort(function (a, b) { return parseInt(b, 10) - parseInt(a, 10); });
  }

  function filteredItems() {
    var list = exp.items.slice();
    if (exp.genre !== "all") {
      list = list.filter(function (it) { return genresOf(it).indexOf(exp.genre) >= 0; });
    }
    if (exp.year !== "all") {
      list = list.filter(function (it) { return yearOf(it) === exp.year; });
    }
    if (exp.sort === "newest" || exp.sort === "oldest") {
      var dir = exp.sort === "newest" ? -1 : 1;
      list.sort(function (a, b) {
        var ya = parseInt(a.year, 10) || 0;
        var yb = parseInt(b.year, 10) || 0;
        if (!ya && !yb) return 0;
        if (!ya) return 1;
        if (!yb) return -1;
        return (ya - yb) * dir;
      });
    }
    return list;
  }

  function renderChips() {
    var box = $("vwSrChips");
    if (!box) return;
    clear(box);

    var genres = uniqueGenres(exp.items);
    if (genres.length) {
      var curGenre = exp.mode === "genre" ? exp.genreName : exp.genre;
      var gOpts = [["all", "All genres"]];
      genres.forEach(function (g) { gOpts.push([g, g]); });
      box.appendChild(dropdown("Genre", curGenre, gOpts, function (v) {
        if (v === "all") {
          if (exp.mode === "genre" && exp.genreBack) {
            var back = exp.genreBack;
            exp.genreBack = null;
            exp.mode = back.mode;
            exp.query = back.query;
            exp.label = back.label;
            exp.items = back.items;
            exp.genre = back.genre;
            exp.sort = back.sort || "best";
            exp.year = back.year || "all";
            exp.genreName = "";
            renderExpanded();
            return;
          }
          exp.genre = "all";
          renderExpanded();
          return;
        }
        openGenre(v);
      }));
    }

    box.appendChild(dropdown("Sort", exp.sort, [
      ["best", "Best match"],
      ["newest", "Newest first"],
      ["oldest", "Oldest first"]
    ], function (v) {
      exp.sort = v;
      renderExpanded();
    }));

    var years = uniqueYears(exp.items);
    if (years.length) {
      var yOpts = [["all", "All years"]];
      years.forEach(function (y) { yOpts.push([y, y]); });
      box.appendChild(dropdown("Year", exp.year, yOpts, function (v) {
        exp.year = v;
        renderExpanded();
      }));
    }
  }

  function dropdown(label, current, options, onPick) {
    var wrap = h("div", "vw-sr-drop");
    var btn = h("button", "vw-sr-chip");
    btn.type = "button";
    btn.appendChild(h("span", "vw-sr-chip-label", label));
    var currentLabel = current;
    options.forEach(function (o) { if (o[0] === current) currentLabel = o[1]; });
    btn.appendChild(h("span", "vw-sr-chip-value", currentLabel));
    btn.appendChild(h("span", "vw-sr-chip-caret", "▾"));

    var menu = h("div", "vw-sr-menu");
    menu.hidden = true;
    options.forEach(function (o) {
      var b = h("button", "vw-sr-menu-item" + (o[0] === current ? " active" : ""), o[1]);
      b.type = "button";
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        menu.hidden = true;
        onPick(o[0]);
      });
      menu.appendChild(b);
    });

    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      var wasHidden = menu.hidden;
      closeMenus();
      menu.hidden = !wasHidden;
    });
    wrap.appendChild(btn);
    wrap.appendChild(menu);
    return wrap;
  }

  // ── hero ───────────────────────────────────────────────────────────
  // Prefer the main entry of the largest multi-entry franchise group whose
  // base title contains every query token. Falls back to the top scored item.
  function pickHero(list, query) {
    if (!list || !list.length) return null;
    var tokens = String(query || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    var groups = {};
    list.forEach(function (it, idx) {
      var parsed = splitSuffix(it.title);
      var key = parsed.base.replace(/[^a-z0-9]+/g, "");
      if (!key) return;
      if (!groups[key]) {
        groups[key] = {
          entries: [],
          first: idx,
          tokens: parsed.base.split(/[^a-z0-9]+/).filter(Boolean)
        };
      }
      groups[key].entries.push({ item: it, parsed: parsed, idx: idx });
    });
    var candidates = [];
    Object.keys(groups).forEach(function (key) {
      var g = groups[key];
      if (g.entries.length < 2 || !tokens.length) return;
      var matches = tokens.every(function (t) { return g.tokens.indexOf(t) >= 0; });
      if (matches) candidates.push(g);
    });
    // Keep franchise roots: drop a group when another, shorter matching
    // group's base is a prefix of it (e.g. "Attack on Titan" beats
    // "Attack on Titan: Chronicle"; "Demon Slayer: Kimetsu no Yaiba" beats
    // the "... Infinity Castle" spin-off group).
    var roots = candidates.filter(function (g) {
      return !candidates.some(function (o) {
        if (o === g || o.tokens.length >= g.tokens.length) return false;
        for (var i = 0; i < o.tokens.length; i++) {
          if (o.tokens[i] !== g.tokens[i]) return false;
        }
        return true;
      });
    });
    var pool = roots.length ? roots : candidates;
    var best = null;
    pool.forEach(function (g) {
      if (!best || g.entries.length > best.entries.length ||
          (g.entries.length === best.entries.length && g.first < best.first)) {
        best = g;
      }
    });
    if (!best) return list[0];
    var bare = best.entries.filter(function (e) { return !e.parsed.tag; });
    var bareSeries = bare.filter(function (e) { return typeOf(e.item) !== "movies"; });
    if (bareSeries.length) return bareSeries[0].item;
    if (bare.length) return bare[0].item;
    var numbered = best.entries.filter(function (e) { return e.parsed.num != null; });
    if (numbered.length) {
      return numbered.reduce(function (a, b) {
        return b.parsed.num < a.parsed.num ? b : a;
      }).item;
    }
    return best.entries[0].item;
  }

  function renderHero(it, box) {
    clear(box);
    if (!it) {
      box.hidden = true;
      return;
    }
    box.hidden = false;

    // Library shelf items carry only a poster (img), no backdrop (back):
    // fall back so the hero never renders as an empty black box.
    var src = it.back || it.img || "";
    var art = h("div", "vw-sr-hero-art" + (src ? "" : " vw-sr-hero-art--empty"));
    if (src) art.style.backgroundImage = 'url("' + String(src).replace(/"/g, "%22") + '")';
    box.appendChild(art);
    box.appendChild(h("div", "vw-sr-hero-shade"));

    var content = h("div", "vw-sr-hero-content");
    content.appendChild(h("span", "vw-sr-hero-kicker", "Featured"));
    content.appendChild(h("h1", "vw-sr-hero-title", it.title || ""));
    var sub = [TYPE_LABEL[typeOf(it)], yearOf(it)].filter(Boolean).join(" · ");
    if (sub) content.appendChild(h("p", "vw-sr-hero-sub", sub));

    var gs = genresOf(it);
    if (gs.length) {
      var gr = h("div", "vw-sr-genres");
      gs.slice(0, 6).forEach(function (g) { gr.appendChild(h("span", "vw-sr-genre", g)); });
      content.appendChild(gr);
    }
    if (it.desc) {
      content.appendChild(h("p", "vw-sr-hero-desc" + (exp.heroMore ? " is-open" : ""),
        String(it.desc).trim()));
    }
    if (exp.heroMore && it.rating) {
      content.appendChild(h("p", "vw-sr-hero-sub", "Rating: " + it.rating));
    }

    var actions = h("div", "vw-sr-hero-actions");
    var watch = h("button", "vw-sr-watch", "Watch now");
    watch.type = "button";
    watch.addEventListener("click", function () { openItem(it); });
    var more = h("button", "vw-sr-more", exp.heroMore ? "Less info" : "More info");
    more.type = "button";
    more.setAttribute("aria-expanded", exp.heroMore ? "true" : "false");
    more.addEventListener("click", function () {
      exp.heroMore = !exp.heroMore;
      renderHero(it, box);
    });
    actions.appendChild(watch);
    actions.appendChild(more);
    content.appendChild(actions);
    box.appendChild(content);
  }

  // ── type rows ──────────────────────────────────────────────────────
  function isRelatedItem(it) {
    var tag = splitSuffix(it.title).tag;
    if (/(^|\s)(ova|ona|specials?|recap|version)(\s|$)/.test(tag)) return true;
    return /\b(recap|ova|ona|compilation|picture drama|version)\b\s*$/i.test(it.title || "");
  }

  function rowKeyOf(it) {
    if (isRelatedItem(it)) return "related";
    var t = typeOf(it);
    if (t === "anime")
      return String(it.format || "").toUpperCase() === "MOVIE" ? "anime_movies" : "anime";
    return t === "shows" ? "shows" : "movies";
  }

  function subtitleFor(it) {
    var bits = [];
    if (it.episodes) bits.push(it.episodes + (Number(it.episodes) === 1 ? " episode" : " episodes"));
    else if (it.seasons) bits.push(it.seasons + (Number(it.seasons) === 1 ? " season" : " seasons"));
    if (it.year) bits.push(String(it.year));
    var g = genresOf(it)[0];
    if (g) bits.push(g);
    return bits.join(" · ");
  }

  // Poster fallback: generated gradient + initial letter (data URI), used
  // when a title has no poster or the poster URL 404s — never an empty box.
  function placeholderURI(title) {
    var t = String(title || "?");
    var h = 0;
    for (var i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) % 360;
    var letter = (t.replace(/^(the|a|an)\s+/i, "").charAt(0) || "?").toUpperCase();
    var svg = "<svg xmlns='http://www.w3.org/2000/svg' width='300' height='450'>"
      + "<defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'>"
      + "<stop offset='0' stop-color='hsl(" + h + ",26%,27%)'/>"
      + "<stop offset='1' stop-color='hsl(" + ((h + 40) % 360) + ",30%,15%)'/>"
      + "</linearGradient></defs><rect width='300' height='450' fill='url(#g)'/>"
      + "<text x='50%' y='56%' font-family='Kanit,Arial,sans-serif' font-size='150' font-weight='300' fill='rgba(255,255,255,.72)' text-anchor='middle'>" + letter + "</text></svg>";
    return "data:image/svg+xml," + encodeURIComponent(svg);
  }

  function cardImg(it) {
    var img = new Image();
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", function () {
      if (!img.dataset.ph) { img.dataset.ph = "1"; img.src = placeholderURI(it.title); }
    });
    img.src = it.img || placeholderURI(it.title);
    return img;
  }

  function seedCard(c, it) {
    var key = it.key || "";
    if (key) {
      c.dataset.movie = key;
      c.dataset.cat = it.catKey || (typeOf(it) === "anime" ? "anime" : typeOf(it));
    }
    if (it.aniId != null) c.dataset.aniId = String(it.aniId);
    if (it.aniListId) c.dataset.aniListId = String(it.aniListId);
    c.tabIndex = 0;
    c.addEventListener("click", function () { openItem(it); });
    c.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openItem(it);
      }
    });
    // Same watchlist + button as the movie grids (watchlist.js export).
    if (window.vwlAttachButton) {
      try { window.vwlAttachButton(c); } catch (_) {}
    }
    return c;
  }

  function landscapeCard(it) {
    var c = h("div", "movie-item vw-sr-lcard");
    c.appendChild(cardImg(it));
    var body = h("div", "vw-sr-lcard-body");
    body.appendChild(h("p", "vw-sr-lcard-title kanit-extralight", it.title || ""));
    body.appendChild(h("span", "vw-sr-lcard-sub", subtitleFor(it)));
    c.appendChild(body);
    return seedCard(c, it);
  }

  function wideCard(it) {
    var c = h("div", "movie-item vw-sr-mcard");
    c.appendChild(cardImg(it));
    var body = h("div", "vw-sr-mcard-body");
    body.appendChild(h("p", "vw-sr-mcard-title kanit-extralight", it.title || ""));
    var metaBits = [];
    if (it.year) metaBits.push(String(it.year));
    var gs = genresOf(it).slice(0, 2).join(" · ");
    if (gs) metaBits.push(gs);
    if (metaBits.length) {
      body.appendChild(h("span", "vw-sr-mcard-meta", metaBits.join(" · ")));
    }
    c.appendChild(body);
    return seedCard(c, it);
  }

  function posterCard(it, extraClass) {
    var c = h("div", "movie-item vw-sr-poster" + (extraClass ? " " + extraClass : ""));
    c.appendChild(cardImg(it));
    c.appendChild(h("p", "kanit-extralight", it.title || ""));
    return seedCard(c, it);
  }

  function rowCard(it, kind) {
    if (kind === "related") return posterCard(it, "vw-sr-scard");
    if (kind === "movies") return wideCard(it);
    return landscapeCard(it);
  }

  function rowSection(def, items) {
    var sec = h("section", "vw-sr-row");
    sec.dataset.row = def.key;
    var head = h("div", "vw-sr-row-head");
    head.appendChild(h("h3", "vw-sr-row-title", def.title));
    head.appendChild(h("span", "vw-sr-row-count", items.length + (items.length === 1 ? " title" : " titles")));
    var see = h("button", "vw-sr-see", "See more");
    see.type = "button";
    see.addEventListener("click", function () {
      exp.row = def.key;
      exp.heroMore = false;
      renderExpanded();
    });
    head.appendChild(see);
    sec.appendChild(head);

    var list = h("div", "vw-sr-row-list");
    // 10, not 8: same-name works can rank just past a short preview
    // (Taxi 4 is 10th for "taxi"); the row scrolls horizontally.
    var limit = def.key === "related" ? 12 : 10;
    items.slice(0, limit).forEach(function (it) {
      list.appendChild(rowCard(it, def.key));
    });
    sec.appendChild(list);
    return sec;
  }

  function renderRowView(items, key, box) {
    var def = null;
    ROW_DEFS.forEach(function (d) { if (d.key === key) def = d; });
    var head = h("div", "vw-sr-row-head");
    head.appendChild(h("h3", "vw-sr-row-title", def ? def.title : key));
    var back = h("button", "vw-sr-see", "← Back to all results");
    back.type = "button";
    back.addEventListener("click", function () {
      exp.row = null;
      renderExpanded();
    });
    head.appendChild(back);
    box.appendChild(head);

    var grid = h("div", "vw-sr-grid");
    items.forEach(function (it) { grid.appendChild(posterCard(it)); });
    box.appendChild(grid);
  }

  // ── franchise suffix parsing (classification + related row) ────────
  function splitSuffix(title) {
    var low = String(title || "").trim().toLowerCase();
    var tags = [];
    var guard = 0;
    // Explicit suffixes only. A bare trailing number is NOT stripped
    // ("Blade Runner 2049" stays distinct from "Blade Runner"); sequel
    // numbers must follow a separator and are 1-2 digits.
    var suffixRe = /\s*(?:[:\-–—]\s*)?(the\s+final\s+season|final\s+season|season\s*\d{1,2}|part\s*\d{1,2}|cour\s*\d{1,2}|specials?|movie|ova|ona|final)$/i;
    var sequelRe = /\s*[:\-–—]\s*(\d{1,2})$/i;
    while (guard++ < 4) {
      var m = low.match(suffixRe);
      var tag = m && m[1];
      if (!m) {
        m = low.match(sequelRe);
        tag = m && m[1];
      }
      if (!m) break;
      var next = low.slice(0, m.index).replace(/[\s:\-–—]+$/, "").trim();
      if (next.length < 2) break;
      tags.unshift(tag.replace(/\s+/g, " "));
      low = next;
    }
    var num = null;
    tags.forEach(function (t) {
      var n = parseInt((t.match(/\d+/) || [])[0], 10);
      if (!isNaN(n) && (num == null || n < num)) num = n;
    });
    return { base: low, tag: tags.join(" "), num: num };
  }

  // ── wiring ─────────────────────────────────────────────────────────
  var baseInput = $("searchInput");
  if (baseInput) {
    baseInput.addEventListener("focus", function () {
      if (suppressFocus || pal.open || exp.open) return;
      openPalette(this.value);
    });
    // Retained focus (e.g. right after Close) must not make typing a dead
    // end: any real text input or click reopens the palette with that value.
    baseInput.addEventListener("input", function () {
      if (suppressFocus || pal.open || exp.open) return;
      if (!trim(this.value)) return;
      openPalette(this.value);
    });
    baseInput.addEventListener("click", function () {
      if (suppressFocus || pal.open || exp.open) return;
      openPalette(this.value);
    });
  }
  // Warm the weekly popular list when the search module loads.
  refreshPopular(false);

  document.addEventListener("keydown", function (e) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key || "").toLowerCase() === "k") {
      e.preventDefault();
      if (exp.open) return;
      if (pal.open) closePalette();
      else openPalette();
      return;
    }
    if (e.key === "Escape") {
      if (pal.open) closePalette();
      else if (exp.open) closeExpanded(true);
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startRailIcons);
  } else {
    startRailIcons();
  }

  window.viroSearchUI = {
    openPalette: function () { openPalette(); },
    closePalette: closePalette,
    openExpanded: openExpanded,
    openGenre: openGenre,
    closeExpanded: closeExpanded,
    openLibrary: openLibrary,
    isPaletteOpen: function () { return pal.open; },
    isExpanded: function () { return exp.open; },
    getRecents: recentList
  };
})();
