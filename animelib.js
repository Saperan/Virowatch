/**
 * animelib.js — Phase 4 anime library page.
 *
 * One snapshot (`/library/anime?view=all`) drives the header filters, the
 * category tiles, the three rails and the infinite browse grid. The snapshot
 * is cached in IndexedDB (ETag revalidation) and fetched once per session.
 * If v2 is not deployed yet, it falls back to the old paged /library/anime
 * endpoint and loads more pages from the grid sentinel.
 */
(function () {
  "use strict";

  var PRIMARY = ["Action", "Adventure", "Comedy", "Drama", "Fantasy", "Romance", "Sci-Fi", "Slice of Life"];
  var GENRE_ICONS = {
    action: "sword", adventure: "compass", comedy: "smile", drama: "mask",
    fantasy: "anime", romance: "heart", "sci-fi": "atom", "slice of life": "sun",
    mystery: "search", horror: "mask", thriller: "flame", sports: "star",
    music: "star", school: "home", shounen: "flame", seinen: "star",
    shoujo: "heart", josei: "heart", supernatural: "star", mecha: "settings",
    isekai: "compass", historical: "calendar", military: "sword", magic: "anime",
    psychological: "mask", space: "atom", game: "grid", parody: "smile",
    demons: "flame", vampire: "heart", harem: "heart", "martial arts": "sword",
    "super power": "anime", kids: "smile", dementia: "mask", suspense: "flame",
    "avant garde": "anime", gourmet: "heart", "boys love": "heart",
    "girls love": "heart", "award winning": "star", animation: "anime",
    police: "star", "shounen ai": "heart", "shoujo ai": "heart",
    ecchi: "heart", erotica: "heart", hentai: "heart", unknown: "star"
  };
  var SORTS = [
    ["trending", "Trending"],
    ["airing", "Airing now"],
    ["popular", "Most popular"],
    ["top", "Top rated"],
    ["newest", "Newest"]
  ];
  var GRID_CHUNK = 60;
  var RAIL_GAP = 12;
  var DB_NAME = "vw-animelib";
  var DB_STORE = "snap";

  var SNAP = {
    ready: false,
    loading: null,
    source: "",
    items: [],
    genres: [],
    total: 0,
    updatedAt: 0,
    etag: "",
    fallbackPage: 0,
    hasNext: false,
    notified: false,
    retried: false
  };
  var INDEX = { key: null, ani: null, anikoto: null };
  function rebuildIndex() {
    var byKey = Object.create(null);
    var byAni = Object.create(null);
    var byAnikoto = Object.create(null);
    SNAP.items.forEach(function (it) {
      if (!(it.key in byKey)) byKey[it.key] = it;
      if (it.ani != null && !(it.ani in byAni)) byAni[it.ani] = it;
      if (it.anikotoId != null && !(it.anikotoId in byAnikoto)) byAnikoto[it.anikotoId] = it;
    });
    INDEX = { key: byKey, ani: byAni, anikoto: byAnikoto };
  }
  var UI = {
    sort: "trending",
    genres: [],
    view: "grid",
    moreGenres: false,
    railCounts: {},
    gridLimit: GRID_CHUNK,
    renderedCount: 0,
    browseKey: ""
  };
  var pageOpen = false;
  var gridBusy = false;
  var observer = null;

  function $(id) { return document.getElementById(id); }
  function h(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function clear(n) { while (n && n.firstChild) n.removeChild(n.firstChild); }
  function icon(name, size) {
    return window.vwIcon ? window.vwIcon(name, size || 18) : null;
  }
  function iconSpan(name, size, cls) {
    var s = h("span", cls || "al-icon");
    var i = icon(name, size);
    if (i) s.appendChild(i);
    return s;
  }
  function normTitle(t) {
    return String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  }
  function aliasGenre(g) {
    var low = String(g || "").toLowerCase();
    if (low === "science fiction" || low === "sci fi") return "Sci-Fi";
    if (low === "slice-of-life" || low === "slice of life") return "Slice of Life";
    return String(g || "").trim();
  }

  // ── IndexedDB snapshot cache ───────────────────────────────────────
  function idbOpen() {
    return new Promise(function (resolve) {
      if (!window.indexedDB) return resolve(null);
      var req;
      try { req = indexedDB.open(DB_NAME, 1); } catch (_) { return resolve(null); }
      req.onupgradeneeded = function () {
        if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
    });
  }
  function idbGet() {
    return idbOpen().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE, "readonly");
          var r = tx.objectStore(DB_STORE).get("anime");
          r.onsuccess = function () { resolve(r.result || null); };
          r.onerror = function () { resolve(null); };
        } catch (_) { resolve(null); }
      });
    });
  }
  function idbPut(value) {
    return idbOpen().then(function (db) {
      if (!db) return;
      try {
        var tx = db.transaction(DB_STORE, "readwrite");
        tx.objectStore(DB_STORE).put(value, "anime");
      } catch (_) {}
    });
  }

  // ── normalise / dedupe ─────────────────────────────────────────────
  function normalise(raw, mode, idx) {
    if (!raw || !raw.title) return null;
    var key = String(raw.key || "");
    var ani = raw.ani != null ? Number(raw.ani)
      : raw.aniListId != null ? Number(raw.aniListId) : null;
    if (!isFinite(ani)) ani = null;
    var anikotoId = null;
    if (mode === "snapshot") {
      anikotoId = raw.id != null ? Number(raw.id) : null;
      if (!key) key = ani != null ? "ANI_" + ani : anikotoId != null ? "ANK_" + anikotoId : "";
    } else {
      if (ani == null && /^ANI_/.test(key)) ani = Number(key.slice(4)) || null;
      if (ani == null && raw.id != null) ani = Number(raw.id) || null;
      anikotoId = raw.anikotoId != null ? Number(raw.anikotoId) : null;
      if (!key) key = ani != null ? "ANI_" + ani : anikotoId != null ? "ANK_" + anikotoId : "";
    }
    if (!key) return null;
    var rating = Number(raw.rating) || 0;
    if (rating > 0 && rating <= 10) rating *= 10; // paged fallback uses 0-10
    return {
      raw: raw,
      key: key,
      ani: ani,
      anikotoId: anikotoId,
      id: anikotoId != null ? anikotoId : raw.id,
      title: String(raw.title || raw.alt || "").trim(),
      alt: raw.alt || "",
      native: raw.native || "",
      img: raw.img || raw.image || raw.poster || "",
      back: raw.back || raw.banner || "",
      year: raw.year || null,
      rating: rating,
      status: String(raw.status || ""),
      episodes: Number(raw.episodes) || 0,
      format: raw.format || "",
      genres: Array.isArray(raw.genres) ? raw.genres.map(aliasGenre).filter(Boolean) : [],
      popularity: Number(raw.popularity) || 0,
      trending: raw.trending == null ? null : Number(raw.trending),
      nextAir: raw.nextAir == null ? null : Number(raw.nextAir),
      added: Number(raw.added) || 0,
      updated: raw.added || raw.updated_at || raw.updated || 0,
      idx: idx
    };
  }
  function testLimit() {
    var n = Number(window.__animelibTestLimit) || 0;
    return n > 0 ? n : 0;
  }
  function setItems(rawItems, mode) {
    var seen = Object.create(null);
    var out = [];
    var limit = testLimit();
    if (limit) rawItems = (rawItems || []).slice(0, limit);
    (rawItems || []).forEach(function (raw, idx) {
      var it = normalise(raw, mode, idx);
      if (!it || seen[it.key]) return;
      seen[it.key] = 1;
      out.push(it);
    });
    SNAP.items = out;
    SNAP.total = Math.max(SNAP.total || 0, out.length);
    SNAP.genres = mergeGenres();
    rebuildIndex();
    filterCache.key = "";
  }
  function mergeGenres() {
    var map = Object.create(null);
    SNAP.items.forEach(function (it) {
      it.genres.forEach(function (g) {
        var key = g.toLowerCase();
        if (!map[key]) map[key] = { n: g, c: 0 };
        map[key].c++;
      });
    });
    return Object.keys(map).map(function (k) { return map[k]; })
      .sort(function (a, b) { return b.c - a.c || a.n.localeCompare(b.n); });
  }
  function genreCount(name) {
    var low = String(name).toLowerCase();
    var row = SNAP.genres.filter(function (g) { return g.n.toLowerCase() === low; })[0];
    return row ? row.c : 0;
  }

  // ── fetch snapshot / paged fallback ────────────────────────────────
  function loadSnapshot() {
    if (SNAP.ready) return Promise.resolve(SNAP);
    if (SNAP.loading) return SNAP.loading;
    SNAP.loading = (async function () {
      var cached = await idbGet();
      if (cached && cached.data && cached.data.v === 2 && Array.isArray(cached.data.items)) {
        SNAP.etag = cached.etag || "";
        applySnapshot(cached.data, "cache");
      }
      var base = "";
      try { base = await (window.viroBackendBase ? window.viroBackendBase() : Promise.resolve("")); } catch (_) {}
      if (!base) {
        if (!SNAP.items.length) await loadFallback();
        finishLoad();
        return;
      }
      var cond = {};
      if (SNAP.etag) cond["If-None-Match"] = SNAP.etag;
      var fetchSnap = async function (url, hdrs) {
        var ctrl = new AbortController();
        var timer = setTimeout(function () { ctrl.abort(); }, 12000);
        try {
          return await fetch(url, { headers: hdrs, cache: "no-store", signal: ctrl.signal });
        } catch (_) {
          return null;
        } finally {
          clearTimeout(timer);
        }
      };
      // Public edge-cacheable route first (no Authorization header -> CDN can
      // cache it). Fall back to the authenticated origin route on old servers
      // or a miss/error so existing deployments keep working.
      var r = await fetchSnap(base + "/public/anime-snapshot.jpg", cond);
      if (!r || (r.status !== 304 && !r.ok)) {
        var headers = {};
        Object.keys(cond).forEach(function (k) { headers[k] = cond[k]; });
        try {
          var auth = window.viroApiHeaders ? await window.viroApiHeaders() : {};
          Object.keys(auth || {}).forEach(function (k) { headers[k] = auth[k]; });
        } catch (_) {}
        r = await fetchSnap(base + "/library/anime?view=all", headers);
      } else if (r.status === 304 && !SNAP.items.length) {
        // Stale/empty body cache: fetch the full payload from the origin.
        r = await fetchSnap(base + "/library/anime?view=all", {});
      }
      if (r && r.status === 304 && SNAP.items.length) {
        finishLoad();
        return;
      }
      if (r && r.ok) {
        var data = null;
        try { data = await r.json(); } catch (_) {}
        if (data && data.v === 2 && Array.isArray(data.items)) {
          var prevEtag = cached && cached.etag ? cached.etag : "";
          SNAP.etag = r.headers.get("etag") || SNAP.etag;
          var same = cached && cached.data && cached.data.v === 2 &&
            cached.data.updated_at === data.updated_at &&
            (cached.data.items || []).length === data.items.length;
          if (!same) {
            applySnapshot(data, "snapshot");
            idbPut({ etag: SNAP.etag, data: data, ts: Date.now() });
          } else if (SNAP.etag && SNAP.etag !== prevEtag) {
            // Body unchanged but we just learned its ETag: persist it so the
            // next load gets a 304 instead of downloading the full snapshot.
            idbPut({ etag: SNAP.etag, data: cached.data, ts: cached.ts || Date.now() });
          }
        } else {
          await loadFallback();
        }
      } else {
        await loadFallback();
      }
      finishLoad();
    })().catch(async function () {
      if (!SNAP.items.length) await loadFallback();
      finishLoad();
    });
    return SNAP.loading;
  }
  function applySnapshot(data, source) {
    SNAP.source = source;
    SNAP.updatedAt = Number(data.updated_at) || 0;
    SNAP.total = Number(data.total) || (data.items || []).length;
    setItems(data.items || [], "snapshot");
    if (testLimit()) SNAP.total = Math.min(SNAP.total, SNAP.items.length);
    SNAP.ready = true;
    if (pageOpen) renderAll();
  }
  async function loadFallback() {
    if (!window.viroLibrary) return;
    SNAP.source = "paged";
    var first = SNAP.fallbackPage + 1;
    var pages = SNAP.fallbackPage ? 1 : 4;
    for (var n = first; n < first + pages; n++) {
      var p = null;
      try { p = await window.viroLibrary("anime", n, 50, "trending"); } catch (_) {}
      if (!p) {
        await new Promise(function (resolve) { setTimeout(resolve, 700); });
        try { p = await window.viroLibrary("anime", n, 50, "trending"); } catch (_) {}
      }
      if (!p || !Array.isArray(p.items) || !p.items.length) break;
      appendPaged(p);
      SNAP.fallbackPage = n;
      SNAP.hasNext = !!p.has_next;
      if (!p.has_next) break;
    }
    SNAP.ready = true;
    SNAP.genres = mergeGenres();
    if (testLimit()) SNAP.hasNext = false;
  }
  function appendPaged(payload) {
    var mode = "paged";
    var seen = Object.create(null);
    SNAP.items.forEach(function (it) { seen[it.key] = 1; });
    var out = SNAP.items.slice();
    var limit = testLimit();
    (payload.items || []).forEach(function (raw, idx) {
      if (limit && out.length >= limit) return;
      var it = normalise(raw, mode, out.length + idx);
      if (!it || seen[it.key]) return;
      seen[it.key] = 1;
      out.push(it);
    });
    SNAP.items = out;
    SNAP.total = Number(payload.total) || SNAP.total || out.length;
    if (limit) SNAP.total = Math.min(SNAP.total, out.length);
    SNAP.genres = mergeGenres();
    rebuildIndex();
    filterCache.key = "";
  }
  async function loadMoreFallback() {
    if (SNAP.source !== "paged" || !SNAP.hasNext || !window.viroLibrary) return false;
    var n = SNAP.fallbackPage + 1;
    var p = null;
    try { p = await window.viroLibrary("anime", n, 50, "trending"); } catch (_) {}
    if (!p || !Array.isArray(p.items) || !p.items.length) {
      SNAP.hasNext = false;
      return false;
    }
    appendPaged(p);
    SNAP.fallbackPage = n;
    SNAP.hasNext = !!p.has_next;
    return true;
  }
  function finishLoad() {
    if (!SNAP.items.length && SNAP.source === "paged") {
      SNAP.ready = false;
      SNAP.loading = null;
      if (pageOpen) renderLoading();
      if (!SNAP.retried) {
        SNAP.retried = true;
        setTimeout(loadSnapshot, 1800);
      }
      return;
    }
    SNAP.ready = true;
    SNAP.loading = null;
    if (pageOpen) renderAll();
    if (!SNAP.notified) {
      SNAP.notified = true;
      try { window.dispatchEvent(new CustomEvent("animelib-ready")); } catch (_) {}
      try { window.dispatchEvent(new CustomEvent("anikoto-recent")); } catch (_) {}
    }
  }

  // ── sorting ────────────────────────────────────────────────────────
  function byTrending(a, b) {
    var av = a.trending == null ? 1e9 : a.trending;
    var bv = b.trending == null ? 1e9 : b.trending;
    return av - bv || byPopularity(a, b) || a.idx - b.idx;
  }
  function byPopularity(a, b) {
    return (b.popularity || 0) - (a.popularity || 0) || a.idx - b.idx;
  }
  function byRating(a, b) {
    return (b.rating || 0) - (a.rating || 0) || byPopularity(a, b);
  }
  function byNextAir(a, b) {
    var av = a.nextAir == null ? 1e15 : a.nextAir;
    var bv = b.nextAir == null ? 1e15 : b.nextAir;
    return av - bv || byPopularity(a, b);
  }
  function byNewest(a, b) {
    return (b.added || b.updated || 0) - (a.added || a.updated || 0) ||
      (Number(b.year) || 0) - (Number(a.year) || 0) || a.idx - b.idx;
  }
  function sortList(list, sort) {
    var arr = list.slice();
    if (sort === "airing") {
      arr = arr.filter(function (it) { return /RELEASING/i.test(it.status) || it.nextAir; });
      arr.sort(byNextAir);
    } else if (sort === "popular") arr.sort(byPopularity);
    else if (sort === "top") arr.sort(byRating);
    else if (sort === "newest") arr.sort(byNewest);
    else arr.sort(byTrending);
    return arr;
  }
  function hasGenre(it, genre) {
    if (!genre) return true;
    var low = String(genre).toLowerCase();
    return it.genres.some(function (g) { return g.toLowerCase() === low; });
  }
  function hasSelectedGenres(it) {
    return UI.genres.every(function (g) { return hasGenre(it, g); });
  }
  var filterCache = { key: "", list: null };
  function filteredSorted() {
    var key = UI.sort + "|" + UI.genres.join(",") + "|" + SNAP.items.length;
    if (filterCache.key === key) return filterCache.list;
    var list = sortList(SNAP.items.filter(hasSelectedGenres), UI.sort);
    filterCache.key = key;
    filterCache.list = list;
    return list;
  }
  function categoryDefs() {
    var byName = Object.create(null);
    SNAP.genres.forEach(function (g) { byName[g.n.toLowerCase()] = g; });
    var out = [];
    PRIMARY.forEach(function (name) {
      out.push({ name: name, count: genreCount(name), icon: GENRE_ICONS[name.toLowerCase()] || "star" });
    });
    SNAP.genres.slice().sort(function (a, b) { return b.c - a.c || a.n.localeCompare(b.n); })
      .forEach(function (g) {
        if (PRIMARY.some(function (p) { return p.toLowerCase() === g.n.toLowerCase(); })) return;
        out.push({ name: g.n, count: g.c, icon: GENRE_ICONS[g.n.toLowerCase()] || "star" });
      });
    return out;
  }
  function categoryPicks() {
    var byGenre = Object.create(null);
    SNAP.items.forEach(function (it) {
      it.genres.forEach(function (g) {
        var low = g.toLowerCase();
        if (!byGenre[low]) byGenre[low] = [];
        byGenre[low].push(it);
      });
    });
    Object.keys(byGenre).forEach(function (g) {
      byGenre[g].sort(function (a, b) {
        return (b.popularity || 0) - (a.popularity || 0) ||
          (b.rating || 0) - (a.rating || 0) ||
          (a.trending == null ? 1e9 : a.trending) - (b.trending == null ? 1e9 : b.trending);
      });
    });
    var defs = categoryDefs().slice().sort(function (a, b) { return a.count - b.count; });
    var used = Object.create(null);
    var picks = Object.create(null);
    defs.forEach(function (def) {
      var list = byGenre[def.name.toLowerCase()] || [];
      var pick = list.filter(function (it) { return !used[it.key]; })[0];
      if (pick) {
        picks[def.name] = pick;
        used[pick.key] = 1;
      }
    });
    return picks;
  }
  function wlSnapshotItem(key) {
    if (!key || !INDEX.key) return null;
    var direct = INDEX.key[key];
    if (direct) return direct;
    var m = /^ANI_(\d+)$/.exec(key);
    if (!m) return null;
    var id = Number(m[1]);
    return INDEX.ani[id] || INDEX.anikoto[id] || null;
  }
  function recommendedItems() {
    var watch = [];
    try { watch = window.vwlGet ? window.vwlGet() : []; } catch (_) {}
    var genreHits = Object.create(null);
    watch.forEach(function (w) {
      if (!w || (w.cat && w.cat !== "anime")) return;
      var hit = wlSnapshotItem(w.key);
      if (!hit) return;
      hit.genres.forEach(function (g) {
        var low = g.toLowerCase();
        genreHits[low] = (genreHits[low] || 0) + 1;
      });
    });
    var hasGenres = Object.keys(genreHits).length > 0;
    // Score once per item: genre match count, then rating + popularity weight.
    // The old comparator recomputed both on every sort comparison (~120k times).
    var scored = new Array(SNAP.items.length);
    for (var i = 0; i < SNAP.items.length; i++) {
      var it = SNAP.items[i];
      var gh = 0;
      if (hasGenres) {
        for (var g = 0; g < it.genres.length; g++) {
          gh += genreHits[it.genres[g].toLowerCase()] || 0;
        }
      }
      scored[i] = {
        it: it,
        g: gh,
        s: (it.rating || 0) * 100 + Math.log10((it.popularity || 0) + 1) * 10
      };
    }
    scored.sort(function (a, b) {
      return (b.g - a.g) || (b.s - a.s) || byPopularity(a.it, b.it);
    });
    var out = new Array(scored.length);
    for (var j = 0; j < scored.length; j++) out[j] = scored[j].it;
    return out;
  }
  var railCache = { sig: "", lists: null };
  function railSig() {
    var wl = "";
    try {
      var w = window.vwlGet ? window.vwlGet() : [];
      for (var i = 0; i < w.length; i++) {
        wl += (w[i].key || "") + ":" + ((w[i].genres || []).join("+")) + ";";
      }
    } catch (_) {}
    return UI.sort + "|" + SNAP.items.length + "|" + (SNAP.updatedAt || 0) + "|" + wl;
  }
  function refreshRailCache() {
    var sig = railSig();
    if (railCache.sig !== sig) {
      railCache.sig = sig;
      railCache.lists = Object.create(null);
    }
  }
  function railItems(key) {
    if (!railCache.lists) refreshRailCache();
    if (railCache.lists[key]) return railCache.lists[key];
    var list = computeRailItems(key);
    railCache.lists[key] = list;
    return list;
  }
  function computeRailItems(key) {
    if (key === "recommended") return recommendedItems();
    if (key === "top") return SNAP.items.slice().sort(byRating);
    if (key === "newest") return SNAP.items.slice().sort(byNewest);
    var base = SNAP.items;
    if (key === "trending") {
      var tr = base.filter(function (it) { return it.trending != null; });
      base = tr.length ? tr : base;
    } else if (key === "airing") {
      base = base.filter(function (it) { return /RELEASING/i.test(it.status) || it.nextAir; });
    }
    var arr = base.slice();
    if (UI.sort === "trending") {
      if (key === "trending") arr.sort(byTrending);
      else if (key === "airing") arr.sort(byNextAir);
      else arr.sort(byPopularity);
    } else if (UI.sort === "airing") arr.sort(byNextAir);
    else if (UI.sort === "popular") arr.sort(byPopularity);
    else if (UI.sort === "top") arr.sort(byRating);
    else arr.sort(byNewest);
    return arr;
  }

  // ── DOM ────────────────────────────────────────────────────────────
  function ensurePage() {
    var page = $("animelib-page");
    if (page) return page;
    var wrap = $("movieListWrapper");
    if (!wrap) return null;
    page = h("div", "al-page");
    page.id = "animelib-page";
    page.style.display = "none";
    page.innerHTML =
      '<div class="al-head">' +
        '<div class="al-heading"><h1 class="al-title">Anime</h1>' +
          '<p class="al-sub">Explore the complete anime library</p></div>' +
        '<div class="al-controls">' +
          '<button type="button" class="al-sort-btn al-rand-btn" id="alRandBtn" title="Pick a random anime" aria-label="Randomizer">Randomizer</button>' +
          '<div class="al-sort" id="alSort">' +
            '<button type="button" class="al-sort-btn" id="alSortBtn" aria-haspopup="listbox">' +
              '<span id="alSortLabel">Trending</span></button>' +
            '<div class="al-menu" id="alSortMenu" role="listbox" hidden></div>' +
          '</div>' +
          '<div class="al-views">' +
            '<button type="button" class="al-view-btn" id="alGridBtn" aria-label="Grid view"></button>' +
            '<button type="button" class="al-view-btn" id="alListBtn" aria-label="List view"></button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="al-pills" id="alPills"></div>' +
      '<section class="al-section">' +
        '<div class="al-section-head"><span class="al-head-icon" id="alCatIcon"></span>' +
          '<h2 class="al-section-title">Browse by Category</h2>' +
          '<button type="button" class="al-scroll-btn" id="alCatArrow" aria-label="Scroll categories"></button>' +
        '</div>' +
        '<div class="al-cats" id="alCats"></div>' +
      '</section>' +
      '<div id="alRails"></div>' +
      '<section class="al-section al-browse">' +
        '<div class="al-section-head"><span class="al-head-icon" id="alBrowseIcon"></span>' +
          '<h2 class="al-section-title">All anime</h2>' +
          '<span class="al-count" id="alBrowseCount"></span></div>' +
        '<div class="al-grid" id="anikoto-grid"></div>' +
        '<div class="al-sentinel" id="alSentinel"></div>' +
        '<p class="al-empty" id="alEmpty" hidden>No anime found.</p>' +
      '</section>';
    var ml = $("movieList");
    wrap.insertBefore(page, ml || wrap.firstChild);

    var catIcon = $("alCatIcon");
    var catSvg = icon("star", 18);
    if (catSvg) catIcon.appendChild(catSvg);
    var browseIcon = $("alBrowseIcon");
    var browseSvg = icon("grid", 18);
    if (browseSvg) browseIcon.appendChild(browseSvg);
    var arrow = $("alCatArrow");
    var arrowSvg = icon("arrowRight", 18);
    if (arrowSvg) arrow.appendChild(arrowSvg);
    var sortCaret = icon("chevron", 14);
    if (sortCaret) $("alSortBtn").appendChild(sortCaret);
    var gridIcon = icon("grid", 18);
    if (gridIcon) $("alGridBtn").appendChild(gridIcon);
    var listIcon = icon("list", 18);
    if (listIcon) $("alListBtn").appendChild(listIcon);

    $("alSortBtn").addEventListener("click", function (e) {
      e.stopPropagation();
      $("alSortMenu").hidden = !$("alSortMenu").hidden;
    });
    document.addEventListener("click", function () { $("alSortMenu").hidden = true; });
    $("alGridBtn").addEventListener("click", function () { setView("grid"); });
    $("alListBtn").addEventListener("click", function () { setView("list"); });
    $("alCatArrow").addEventListener("click", function () {
      $("alCats").scrollBy({ left: 420, behavior: "smooth" });
    });
    return page;
  }

  function showPage() {
    var page = ensurePage();
    if (!page) return false;
    pageOpen = true;
    // Chrome scroll anchoring pins the viewport to the bottom while the grid
    // appends (sentinel then never leaves the viewport -> runaway loading).
    // The suppression must sit on the scrolling element, not the content.
    document.documentElement.style.overflowAnchor = "none";
    page.style.display = "block";
    var ml = $("movieList");
    if (ml) ml.style.display = "none";
    var oldSec = $("anikoto-section");
    if (oldSec) oldSec.style.display = "none";
    var oldSep = $("anikoto-sep");
    if (oldSep) oldSep.style.display = "none";
    if (!SNAP.ready) {
      renderLoading();
      loadSnapshot();
    } else {
      renderAll();
    }
    return true;
  }
  function hidePage() {
    pageOpen = false;
    document.documentElement.style.overflowAnchor = "";
    var page = $("animelib-page");
    if (page) page.style.display = "none";
    var ml = $("movieList");
    if (ml) ml.style.display = "";
  }
  function renderLoading() {
    var grid = $("anikoto-grid");
    if (!grid) return;
    clear(grid);
    grid.className = "al-grid";
    for (var i = 0; i < 12; i++) grid.appendChild(h("div", "al-skeleton"));
    var count = $("alBrowseCount");
    if (count) count.textContent = "Loading…";
  }

  function renderAll() {
    if (!pageOpen) return;
    renderSort();
    renderPills();
    renderCats();
    renderBrowse();
    requestAnimationFrame(function () { if (pageOpen) renderRails(); });
    startObserver();
  }
  function renderSort() {
    var menu = $("alSortMenu");
    if (!menu) return;
    clear(menu);
    SORTS.forEach(function (s) {
      var b = h("button", "al-menu-item" + (s[0] === UI.sort ? " active" : ""), s[1]);
      b.type = "button";
      b.setAttribute("role", "option");
      b.setAttribute("aria-selected", s[0] === UI.sort ? "true" : "false");
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        UI.sort = s[0];
        UI.gridLimit = GRID_CHUNK;
        menu.hidden = true;
        renderAll();
      });
      menu.appendChild(b);
    });
    var label = $("alSortLabel");
    var cur = SORTS.filter(function (s) { return s[0] === UI.sort; })[0];
    if (label) label.textContent = cur ? cur[1] : "Trending";
  }
  function renderPills() {
    var box = $("alPills");
    if (!box) return;
    clear(box);
    var names = ["All"].concat(PRIMARY);
    if (UI.moreGenres) {
      SNAP.genres.forEach(function (g) {
        if (!names.some(function (n) { return n.toLowerCase() === g.n.toLowerCase(); })) names.push(g.n);
      });
    } else {
      UI.genres.forEach(function (g) {
        if (!names.some(function (n) { return n.toLowerCase() === g.toLowerCase(); })) names.push(g);
      });
    }
    names.forEach(function (name) {
      var isAll = name === "All";
      var active = isAll ? !UI.genres.length
        : UI.genres.some(function (g) { return g.toLowerCase() === name.toLowerCase(); });
      var b = h("button", "al-pill" + (active ? " active" : ""), name);
      b.type = "button";
      b.setAttribute("aria-pressed", active ? "true" : "false");
      b.addEventListener("click", function () {
        if (isAll) {
          UI.genres = [];
        } else if (UI.genres.some(function (g) { return g.toLowerCase() === name.toLowerCase(); })) {
          UI.genres = UI.genres.filter(function (g) { return g.toLowerCase() !== name.toLowerCase(); });
        } else {
          UI.genres = UI.genres.concat([name]);
        }
        UI.gridLimit = GRID_CHUNK;
        renderPills();
        renderBrowse();
      });
      box.appendChild(b);
    });
    var more = h("button", "al-pill al-pill-more", UI.moreGenres ? "Less" : "More");
    more.type = "button";
    more.appendChild(icon("chevron", 14) || h("span"));
    more.addEventListener("click", function () {
      UI.moreGenres = !UI.moreGenres;
      renderPills();
    });
    box.appendChild(more);
  }
  function renderCats() {
    var box = $("alCats");
    if (!box) return;
    clear(box);
    var defs = categoryDefs();
    var picks = categoryPicks();
    var frag = document.createDocumentFragment();
    defs.forEach(function (cat) {
      var count = cat.count != null ? cat.count : genreCount(cat.name);
      var top = picks[cat.name];
      var card = h("button", "al-cat");
      card.type = "button";
      card.title = cat.name + " · " + count + " titles";
      if (top && top.img) {
        var img = new Image();
        img.loading = "lazy"; // before src: fetching starts on src assignment
        img.decoding = "async";
        img.src = top.img;
        img.alt = "";
        card.appendChild(img);
      }
      var shade = h("span", "al-cat-shade");
      card.appendChild(shade);
      var content = h("span", "al-cat-content");
      content.appendChild(iconSpan(cat.icon, 26, "al-cat-icon"));
      content.appendChild(h("span", "al-cat-name", cat.name));
      content.appendChild(h("span", "al-cat-count", count.toLocaleString() + " titles"));
      card.appendChild(content);
      card.addEventListener("click", function () {
        UI.genres = [cat.name];
        UI.gridLimit = GRID_CHUNK;
        renderPills();
        renderBrowse();
        var sec = document.querySelector(".al-browse");
        if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      frag.appendChild(card);
    });
    box.appendChild(frag);
  }
  function gridCardWidth() {
    var grid = $("anikoto-grid");
    var sample = grid && grid.querySelector(".al-poster");
    if (sample) {
      var sw = sample.getBoundingClientRect().width;
      if (sw > 0) return { w: sw, gap: 16 };
    }
    var w = (grid && grid.clientWidth) || 1160;
    var gap = 16, min = 170;
    var n = Math.max(1, Math.floor((w + gap) / (min + gap)));
    return { w: (w - gap * (n - 1)) / n, gap: gap };
  }
  function railCapacity(width, cardW) {
    var w = width || ($("alRails") && $("alRails").clientWidth) || 1200;
    var n = Math.max(1, Math.floor((w + RAIL_GAP) / (cardW + RAIL_GAP)));
    return n;
  }
  function renderRails() {
    var box = $("alRails");
    if (!box) return;
    refreshRailCache();
    clear(box);
    var g = gridCardWidth();
    [
      { key: "trending", title: "Trending", badge: "STREAM" },
      { key: "recommended", title: "Recommended for you", badge: "STREAM" },
      { key: "airing", title: "Airing now", badge: "ep" },
      { key: "popular", title: "Most popular", badge: "STREAM" },
      { key: "top", title: "Top rated", badge: "STREAM" },
      { key: "newest", title: "Newest added", badge: "STREAM" }
    ].forEach(function (def) {
      var items = railItems(def.key);
      if (!items.length) return;
      var sec = h("section", "al-section al-rail-section");
      var head = h("div", "al-section-head");
      head.appendChild(h("h2", "al-section-title", def.title));
      sec.appendChild(head);
      var rail = h("div", "al-rail");
      sec.appendChild(rail);
      box.appendChild(sec);
      var cap = railCapacity(rail.clientWidth || box.clientWidth, g.w);
      var count = UI.railCounts[def.key] || cap;
      if (count > items.length) count = items.length;
      UI.railCounts[def.key] = count;
      if (items.length > count) {
        var see = h("button", "al-see", "See more");
        see.type = "button";
        see.appendChild(icon("arrowRight", 14) || h("span"));
        see.addEventListener("click", function () {
          UI.railCounts[def.key] = count + cap;
          renderRails();
        });
        head.appendChild(see);
      }
      rail.style.setProperty("--al-card-w", g.w.toFixed(2) + "px");
      rail.classList.toggle("is-scroll", count > cap);
      var frag = document.createDocumentFragment();
      items.slice(0, count).forEach(function (it) {
        frag.appendChild(makeCard(it, def.badge, true));
      });
      rail.appendChild(frag);
    });
  }
  function setView(view) {
    UI.view = view;
    renderBrowse();
  }
  function browseKey() {
    return UI.sort + "|" + UI.genres.join(",") + "|" + UI.view + "|" + SNAP.items.length;
  }
  function updateBrowseMeta(list) {
    var count = $("alBrowseCount");
    if (count) count.textContent = list.length.toLocaleString() + " titles";
    var empty = $("alEmpty");
    if (empty) empty.hidden = list.length > 0;
    var gridBtn = $("alGridBtn");
    var listBtn = $("alListBtn");
    if (gridBtn) gridBtn.classList.toggle("active", UI.view === "grid");
    if (listBtn) listBtn.classList.toggle("active", UI.view === "list");
    var sentinel = $("alSentinel");
    if (sentinel) {
      sentinel.hidden = UI.renderedCount >= list.length &&
        !(SNAP.source === "paged" && SNAP.hasNext);
    }
  }
  function appendBrowseChunk(list) {
    var grid = $("anikoto-grid");
    if (!grid) return false;
    var to = Math.min(list.length, UI.gridLimit);
    var from = UI.renderedCount;
    if (to <= from) {
      updateBrowseMeta(list);
      return false;
    }
    var frag = document.createDocumentFragment();
    list.slice(from, to).forEach(function (it) {
      frag.appendChild(UI.view === "list" ? makeRow(it) : makeCard(it, "STREAM"));
    });
    grid.appendChild(frag);
    UI.renderedCount = to;
    updateBrowseMeta(list);
    return true;
  }
  function renderBrowse() {
    var grid = $("anikoto-grid");
    if (!grid) return;
    var list = filteredSorted();
    var shown = list.slice(0, UI.gridLimit);
    clear(grid);
    grid.className = UI.view === "list" ? "al-list" : "al-grid";
    grid.classList.toggle("ani-grid", UI.view === "grid");
    var frag = document.createDocumentFragment();
    shown.forEach(function (it) {
      frag.appendChild(UI.view === "list" ? makeRow(it) : makeCard(it, "STREAM"));
    });
    grid.appendChild(frag);
    UI.renderedCount = shown.length;
    UI.browseKey = browseKey();
    updateBrowseMeta(list);
  }
  function makeCard(it, badge, railMode) {
    var card = h("div", "poster al-poster al-card ani-card" + (railMode ? " vidnest-card" : ""));
    card.tabIndex = 0;
    card.dataset.key = it.key;
    if (it.anikotoId != null) card.dataset.aniId = String(it.anikotoId);
    if (it.ani != null) card.dataset.aniListId = String(it.ani);
    if (it.key) card.dataset.movie = it.key;
    if (it.img) {
      var img = new Image();
      img.loading = "lazy"; // before src: fetching starts on src assignment
      img.decoding = "async";
      img.src = it.img;
      img.alt = "";
      card.appendChild(img);
    }
    var p = h("p", "title al-card-title");
    p.appendChild(h("span", "al-title-text", String(it.title || "").trim()));
    card.appendChild(p);
    if (badge) {
      var b = h("span", "badge al-card-badge",
        badge === "ep" ? "Ep " + (it.episodes || "?") : badge);
      card.appendChild(b);
    }
    card.addEventListener("click", function () { openItem(it); });
    card.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openItem(it);
      }
    });
    ["pointerenter", "pointerdown"].forEach(function (ev) {
      card.addEventListener(ev, function () { animelibPrefetch(it); }, { passive: true });
    });
    if (window.vwlAttachButton) {
      try { window.vwlAttachButton(card); } catch (_) {}
    }
    return card;
  }
  function animelibPrefetch(it) {
    if (!it || it.anikotoId == null) return;
    if (typeof window.anikotoPrefetchById === "function") window.anikotoPrefetchById(it.anikotoId);
  }
  function makeRow(it) {
    var row = h("div", "al-row");
    row.tabIndex = 0;
    row.dataset.key = it.key;
    if (it.anikotoId != null) row.dataset.aniId = String(it.anikotoId);
    if (it.ani != null) row.dataset.aniListId = String(it.ani);
    if (it.key) row.dataset.movie = it.key;
    if (it.img) {
      var img = new Image();
      img.loading = "lazy"; // before src: fetching starts on src assignment
      img.decoding = "async";
      img.src = it.img;
      img.alt = "";
      row.appendChild(img);
    }
    var info = h("div", "al-row-info");
    info.appendChild(h("p", "al-row-title", it.title));
    var bits = [];
    if (it.year) bits.push(String(it.year));
    if (it.genres.length) bits.push(it.genres.slice(0, 3).join(" · "));
    if (bits.length) info.appendChild(h("span", "al-row-sub", bits.join(" · ")));
    row.appendChild(info);
    var rating = it.rating ? (it.rating / 10).toFixed(1) : "";
    if (rating) row.appendChild(h("span", "al-row-rating", rating));
    row.addEventListener("click", function () { openItem(it); });
    row.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openItem(it);
      }
    });
    ["pointerenter", "pointerdown"].forEach(function (ev) {
      row.addEventListener(ev, function () { animelibPrefetch(it); }, { passive: true });
    });
    return row;
  }

  function openItem(it) {
    if (!it) return null;
    if (it.anikotoId != null && window.openAnikotoById) {
      return window.openAnikotoById(it.anikotoId);
    }
    if (it.ani != null && window.anikotoFindByAniList) {
      var hit = window.anikotoFindByAniList(it.ani);
      if (hit && hit.id != null && window.openAnikotoById) {
        return window.openAnikotoById(hit.id);
      }
    }
    if (window.viroPlay && it.key) return window.viroPlay("anime", it.key);
    return null;
  }

  var scrollBound = false;
  var checkFrame = 0;
  function sentinelNear() {
    var s = $("alSentinel");
    if (!pageOpen || !s || s.hidden) return false;
    // A hidden page (Home resetView hides the wrapper without hidePage)
    // reports a 0x0 rect for everything, which used to look "near" forever
    // and appended the whole catalog in the background.
    if (!s.getClientRects().length) return false;
    var r = s.getBoundingClientRect();
    return r.top < window.innerHeight + 500 && r.bottom > -500;
  }
  function scheduleGridCheck() {
    if (checkFrame) return;
    checkFrame = requestAnimationFrame(function () {
      checkFrame = 0;
      if (!sentinelNear()) return;
      loadMoreGrid().then(function () {
        if (sentinelNear()) scheduleGridCheck();
      });
    });
  }
  function startObserver() {
    if (!scrollBound) {
      scrollBound = true;
      window.addEventListener("scroll", scheduleGridCheck, { passive: true });
      window.addEventListener("resize", scheduleGridCheck, { passive: true });
    }
    if (observer) {
      scheduleGridCheck();
      return;
    }
    var sentinel = $("alSentinel");
    if (!sentinel || !window.IntersectionObserver) {
      scheduleGridCheck();
      return;
    }
    observer = new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting; })) {
        loadMoreGrid().then(function () {
          if (sentinelNear()) scheduleGridCheck();
        });
      }
    }, { rootMargin: "500px" });
    observer.observe(sentinel);
    scheduleGridCheck();
  }
  async function loadMoreGrid() {
    if (gridBusy || !pageOpen) return;
    var list = filteredSorted();
    if (UI.gridLimit < list.length) {
      gridBusy = true;
      UI.gridLimit = Math.min(list.length, UI.gridLimit + GRID_CHUNK);
      if (UI.browseKey === browseKey() && UI.renderedCount === (UI.gridLimit - GRID_CHUNK)) {
        appendBrowseChunk(list);
      } else {
        renderBrowse();
      }
      gridBusy = false;
      return;
    }
    if (SNAP.source === "paged" && SNAP.hasNext) {
      gridBusy = true;
      var grew = await loadMoreFallback();
      if (grew) {
        UI.gridLimit += GRID_CHUNK;
        renderRails();
        renderBrowse();
      }
      gridBusy = false;
    }
  }

  // ── public lookup API used by search / deeplinks / home ────────────
  function catalog() {
    return SNAP.items.filter(function (it) { return it.anikotoId != null; })
      .map(function (it) {
        return {
          id: it.anikotoId,
          title: it.title,
          alt: it.alt,
          poster: it.img,
          aniListId: it.ani,
          genres: it.genres || []
        };
      });
  }
  window.addEventListener("vwl-updated", function () { railCache.lists = null; });
  window.animelibShow = showPage;
  window.animelibHide = hidePage;
  window.animelibReady = loadSnapshot;
  window.animelibCatalog = catalog;
  var resizeTid = 0;
  window.addEventListener("resize", function () {
    clearTimeout(resizeTid);
    resizeTid = setTimeout(function () {
      if (!pageOpen) return;
      UI.railCounts = {};
      renderRails();
    }, 140);
  }, { passive: true });
  window.animelibState = function () {
    return {
      ready: SNAP.ready,
      source: SNAP.source,
      total: SNAP.total,
      items: SNAP.items.length,
      gridLimit: UI.gridLimit,
      sort: UI.sort,
      genres: UI.genres.slice(),
      genreCount: SNAP.genres.length,
      filtered: filteredSorted().length,
      categories: categoryDefs().length,
      view: UI.view
    };
  };
  window.anikotoRecent = function () {
    return SNAP.items.slice()
      .sort(function (a, b) { return (b.added || b.updated || 0) - (a.added || a.updated || 0) || byNewest(a, b); })
      .slice(0, 24)
      .map(function (it) {
        return {
          id: it.anikotoId != null ? it.anikotoId : it.ani,
          ani_id: it.ani,
          title: it.title,
          poster: it.img
        };
      });
  };
  window.anikotoSearch = function (query) {
    var q = String(query || "").toLowerCase().trim();
    if (q.length < 2) return [];
    var out = [];
    SNAP.items.forEach(function (it) {
      var t = (it.title || "").toLowerCase();
      var alt = (it.alt || "").toLowerCase();
      var native = (it.native || "").toLowerCase();
      var score = t === q ? 1000 : t.indexOf(q) === 0 ? 700
        : t.indexOf(q) > 0 ? 500 : alt.indexOf(q) >= 0 ? 400
        : native.indexOf(q) >= 0 ? 300 : 0;
      if (!score) return;
      out.push({
        id: it.anikotoId != null ? it.anikotoId : it.ani,
        title: it.title,
        poster: it.img,
        score: score,
        aniListId: it.ani
      });
    });
    out.sort(function (a, b) { return b.score - a.score; });
    return out.slice(0, 60);
  };
  window.anikotoIndexReady = function () { return SNAP.ready; };
  window.anikotoEnsureIndex = function () { return loadSnapshot(); };
  window.anikotoFindByAniList = function (aniListId) {
    var id = Number(aniListId);
    if (!id || !INDEX.ani) return null;
    var hit = INDEX.ani[id];
    if (!hit || hit.anikotoId == null) return null;
    return { id: hit.anikotoId, title: hit.title, poster: hit.img, aniListId: id, genres: hit.genres || [] };
  };
  window.anikotoGetAniListId = async function (anikotoId) {
    await loadSnapshot();
    var hit = INDEX.anikoto && INDEX.anikoto[Number(anikotoId)];
    return hit && hit.ani != null ? hit.ani : null;
  };
  window.anikotoTvToAnime = async function (tmdbId, seasonNum, epNum, tmdbName) {
    await loadSnapshot();
    var cat = catalog();
    var base = normTitle(tmdbName);
    var sn = parseInt(seasonNum, 10) || 1;
    var en = parseInt(epNum, 10) || 1;
    if (!base || !cat.length) return null;
    var cands = cat.filter(function (a) {
      var t = normTitle(a.title);
      var alt = normTitle(a.alt || "");
      return t.indexOf(base) === 0 || alt.indexOf(base) === 0;
    });
    if (!cands.length) return null;
    var seasonEntry = cands.find(function (a) {
      return (normTitle(a.title).match(/(\d+)$/) || [])[1] === String(sn);
    }) || cands.find(function (a) {
      return (normTitle(a.alt || "").match(/(\d+)$/) || [])[1] === String(sn);
    });
    if (seasonEntry) return { id: seasonEntry.id, epIndex: en - 1 };
    var exact = cands.find(function (a) {
      return normTitle(a.title) === base || normTitle(a.alt || "") === base;
    });
    var entry = exact || cands[0];
    var before = 0;
    if (typeof window.vwTmdbSeasons === "function") {
      var seasons = await window.vwTmdbSeasons(tmdbId);
      for (var i = 0; i < seasons.length; i++) {
        if (seasons[i].season_number >= sn) break;
        before += seasons[i].episode_count;
      }
    }
    return { id: entry.id, epIndex: before + en - 1 };
  };

  // Lazy warm: the Anime tab, search fallback, AniList sync and deep links
  // call anikotoEnsureIndex()/loadSnapshot() themselves. Fetching the ~5 MB
  // snapshot on every home/watchlist page load was pure waste.
})();
