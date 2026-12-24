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
  var inflight = new Map(); // same key -> in-flight promise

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

  // kind: "anime" | "movies" | "shows"; returns the raw page payload
  // { page, per_page, total, total_pages, has_next, items } or null.
  // genresCsv (optional): comma-separated genre names, AND semantics server-side.
  window.viroLibrary = async function (kind, page, perPage, sort, genresCsv) {
    if (!KINDS[kind]) return null;
    page = Math.max(1, parseInt(page, 10) || 1);
    perPage = Math.min(50, Math.max(1, parseInt(perPage, 10) || 20));
    sort = sort || "trending";
    var genres = typeof genresCsv === "string" ? genresCsv.trim() : "";

    var ck = kind + "|" + page + "|" + perPage + "|" + sort + "|" + genres;
    var hit = cache.get(ck);
    if (hit && Date.now() - hit.ts < CACHE_TTL) return hit.data;
    if (inflight.has(ck)) return inflight.get(ck);

    var p = (async function () {
      var base = await endpoint();
      var url = base + "/library/" + kind +
        "?page=" + page + "&per_page=" + perPage + "&sort=" + encodeURIComponent(sort);
      if (genres) url += "&genres=" + encodeURIComponent(genres);
      var data = await fetchPage(url);
      if (!data || !Array.isArray(data.items)) {
        // Server down: stale cache only - null sends callers to the fallback.
        return hit ? hit.data : null;
      }
      cache.set(ck, { ts: Date.now(), data: data });
      // FIFO cap, same 300-entry bound the server keeps.
      if (cache.size > 300) cache.delete(cache.keys().next().value);
      return data;
    })();
    inflight.set(ck, p);
    p.then(function () { inflight.delete(ck); }, function () { inflight.delete(ck); });
    return p;
  };
})();
