/**
 * Virowatch library client - v1
 * Paged catalog from the phone-server library service (LAN, 10-min server cache).
 * Same host as search; items carry VDM_/VDT_/ANI_ keys so hover cards, opening
 * and watchlist work unchanged. Returns null when unreachable so callers fall
 * back to the in-page rebuild. Endpoint overridable: localStorage
 * "vw_search_server" (shared with search.js - same server).
 */
(function () {
  'use strict';

  var DEFAULT_SERVER = "https://virobox.cc/api/vw";
  var CACHE_TTL = 10 * 60 * 1000; // server already caches 10 min upstream
  var TIMEOUT = 12000; // cold TMDB/AniList replies through the phone tunnel can take 3-8s; shorter cut off valid pages and caused retry bursts
  var KINDS = { anime: 1, movies: 1, shows: 1 };
  var cache = new Map(); // "kind|page|per|sort|genres" -> { ts, data }
  var inflight = new Map(); // same key -> in-flight network promise

  // Saved pages give the new library UI something to show while the phone
  // tunnel is slow or down, instead of dropping to an error / legacy grid.
  var PERSIST_PREFIX = "vw_lib_v1_";
  var PERSIST_INDEX = "vw_lib_v1_index";
  var PERSIST_TTL = 7 * 24 * 60 * 60 * 1000;
  var PERSIST_MAX = 100;

  // The ViroBox gateway rate-limits per IP; a Movies open asks for rails + 19
  // category tiles at once. Pace requests and queue them instead of bursting.
  var MAX_ACTIVE = 12, MIN_GAP = 15;
  var active = 0, nextAt = 0, waiters = [], pumpTimer = 0, cooldownUntil = 0;

  function endpoint() {
    if (window.viroBackendBase) return window.viroBackendBase();
    try { return Promise.resolve(localStorage.getItem("vw_search_server") || DEFAULT_SERVER); }
    catch (_) { return Promise.resolve(DEFAULT_SERVER); }
  }
  window.viroLibraryServer = endpoint;

  function pump() {
    if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = 0; }
    while (waiters.length && active < MAX_ACTIVE) {
      var now = Date.now();
      var wait = Math.max(nextAt, cooldownUntil) - now;
      if (wait > 0) { pumpTimer = setTimeout(pump, wait + 5); return; }
      active++;
      nextAt = now + MIN_GAP;
      waiters.shift()();
    }
  }
  function acquire() {
    return new Promise(function (resolve) { waiters.push(resolve); pump(); });
  }
  function release() {
    active = Math.max(0, active - 1);
    pump();
  }

  async function fetchPage(url) {
    await acquire();
    try {
      for (var attempt = 0; attempt < 2; attempt++) {
        var hdr = window.viroApiHeaders ? await window.viroApiHeaders() : {};
        var ctrl = new AbortController();
        var timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT);
        var r;
        try {
          r = await fetch(url, { signal: ctrl.signal, headers: hdr });
        } catch (_) {
          return null;
        } finally {
          clearTimeout(timer);
        }
        if (r.status === 401 && attempt === 0) {
          if (window.viroClearApiToken) window.viroClearApiToken();
          continue;
        }
        if (r.status === 429) {
          var ra = parseInt(r.headers && r.headers.get && r.headers.get("Retry-After"), 10);
          cooldownUntil = Math.max(cooldownUntil,
            Date.now() + Math.min(8000, Math.max(1000, (ra || 2) * 1000)));
          return null;
        }
        if (!r.ok) return null;
        try { return await r.json(); } catch (_) { return null; }
      }
      return null;
    } finally {
      release();
    }
  }

  function persistRead(ck) {
    try {
      var raw = localStorage.getItem(PERSIST_PREFIX + ck);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || !o.data || !Array.isArray(o.data.items)) return null;
      if (Date.now() - (Number(o.ts) || 0) > PERSIST_TTL) {
        try { localStorage.removeItem(PERSIST_PREFIX + ck); } catch (_) {}
        return null;
      }
      return { ts: Number(o.ts) || 0, data: o.data };
    } catch (_) { return null; }
  }
  function persistWrite(ck, data) {
    try {
      var now = Date.now();
      var idx = [];
      try { idx = JSON.parse(localStorage.getItem(PERSIST_INDEX) || "[]") || []; } catch (_) { idx = []; }
      if (!Array.isArray(idx)) idx = [];
      idx = idx.filter(function (e) { return e && e.k && e.k !== ck; });
      idx.push({ k: ck, ts: now });
      while (idx.length > PERSIST_MAX) {
        var old = idx.shift();
        try { localStorage.removeItem(PERSIST_PREFIX + old.k); } catch (_) {}
      }
      localStorage.setItem(PERSIST_PREFIX + ck, JSON.stringify({ ts: now, data: data }));
      localStorage.setItem(PERSIST_INDEX, JSON.stringify(idx));
    } catch (_) {
      // Quota hit: drop the oldest half and retry once.
      try {
        var idx2 = JSON.parse(localStorage.getItem(PERSIST_INDEX) || "[]") || [];
        if (Array.isArray(idx2)) {
          idx2.splice(0, Math.ceil(idx2.length / 2)).forEach(function (e) {
            try { localStorage.removeItem(PERSIST_PREFIX + e.k); } catch (_) {}
          });
        }
        localStorage.setItem(PERSIST_PREFIX + ck, JSON.stringify({ ts: Date.now(), data: data }));
        localStorage.setItem(PERSIST_INDEX, JSON.stringify(idx2));
      } catch (_) {}
    }
  }
  function markStale(data) {
    if (!data) return data;
    try {
      Object.defineProperty(data, "_stale", { value: true, configurable: true, enumerable: false });
    } catch (_) {}
    return data;
  }
  function remember(ck, ts, data) {
    cache.set(ck, { ts: ts, data: data });
    if (cache.size > 300) cache.delete(cache.keys().next().value);
  }
  function buildUrl(base, kind, page, perPage, sort, genres) {
    var url = base + "/library/" + kind +
      "?page=" + page + "&per_page=" + perPage + "&sort=" + encodeURIComponent(sort);
    if (genres) url += "&genres=" + encodeURIComponent(genres);
    return url;
  }
  function runNetwork(ck, kind, page, perPage, sort, genres) {
    var existing = inflight.get(ck);
    if (existing) return existing;
    var p = (async function () {
      try {
        var base = await endpoint();
        var data = await fetchPage(buildUrl(base, kind, page, perPage, sort, genres));
        if (!data || !Array.isArray(data.items)) return null;
        remember(ck, Date.now(), data);
        persistWrite(ck, data);
        return data;
      } catch (_) {
        return null;
      }
    })();
    inflight.set(ck, p);
    p.then(function () {
      if (inflight.get(ck) === p) inflight.delete(ck);
    }, function () {
      if (inflight.get(ck) === p) inflight.delete(ck);
    });
    return p;
  }

  // kind: "anime" | "movies" | "shows"; returns the raw page payload
  // { page, per_page, total, total_pages, has_next, items } or null.
  // genresCsv (optional): comma-separated genre names, AND semantics server-side.
  // Saved pages are returned immediately while a stale one refreshes quietly;
  // force=true (manual Refresh) waits for the network and falls back to saved.
  window.viroLibrary = async function (kind, page, perPage, sort, genresCsv, force) {
    if (!KINDS[kind]) return null;
    page = Math.max(1, parseInt(page, 10) || 1);
    perPage = Math.min(50, Math.max(1, parseInt(perPage, 10) || 20));
    sort = sort || "trending";
    var genres = typeof genresCsv === "string" ? genresCsv.trim() : "";

    var ck = kind + "|" + page + "|" + perPage + "|" + sort + "|" + genres;
    var now = Date.now();
    var hit = cache.get(ck);
    if (!force) {
      if (hit && now - hit.ts < CACHE_TTL) return hit.data;
      var saved = hit || null;
      if (!saved) {
        saved = persistRead(ck);
        if (saved) remember(ck, saved.ts, saved.data);
      }
      if (saved && saved.data) {
        if (now - saved.ts >= CACHE_TTL) {
          runNetwork(ck, kind, page, perPage, sort, genres);
          return markStale(saved.data);
        }
        return saved.data;
      }
    }

    var fresh = runNetwork(ck, kind, page, perPage, sort, genres);
    if (!force) return fresh;
    var data = await fresh;
    if (data) return data;
    var fallback = cache.get(ck) || persistRead(ck);
    return fallback && fallback.data ? markStale(fallback.data) : null;
  };
})();
