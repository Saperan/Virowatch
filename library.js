/**
 * Virowatch library client — v1
 * Paged catalog from the phone-server library service (LAN, 10-min server cache).
 * Same host as search; items carry VDM_/VDT_/ANI_ keys so hover cards, opening
 * and watchlist work unchanged. Returns null when unreachable so callers fall
 * back to the in-page rebuild. Endpoint overridable: localStorage
 * "vw_search_server" (shared with search.js — same server).
 */
(function () {
  'use strict';

  var DEFAULT_SERVER = "https://virobox.cc/api/vw";
  var CACHE_TTL = 10 * 60 * 1000; // server already caches 10 min upstream
  var TIMEOUT = 3500; // shortcut: cold server cache can miss this (upstream AniList/TMDB slow) → null → caller fallback; upgrade = one retry when Phase 4 page shows it matters
  var KINDS = { anime: 1, movies: 1, shows: 1 };
  var cache = new Map(); // "kind|page|per|sort" -> { ts, data }

  function endpoint() {
    if (window.viroBackendBase) return window.viroBackendBase();
    try { return Promise.resolve(localStorage.getItem("vw_search_server") || DEFAULT_SERVER); }
    catch (_) { return Promise.resolve(DEFAULT_SERVER); }
  }
  window.viroLibraryServer = endpoint;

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

    var base = await endpoint();
    var url = base + "/library/" + kind +
      "?page=" + page + "&per_page=" + perPage + "&sort=" + encodeURIComponent(sort);
    if (genres) url += "&genres=" + encodeURIComponent(genres);

    var data = null;
    try {
      var hdr = window.viroApiHeaders ? await window.viroApiHeaders() : {};
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT);
      var r = await fetch(url, { signal: ctrl.signal, headers: hdr });
      clearTimeout(timer);
      if (r.ok) data = await r.json();
    } catch (_) {}

    if (!data || !Array.isArray(data.items)) {
      // Server down: stale cache only — null sends callers to the fallback.
      return hit ? hit.data : null;
    }
    cache.set(ck, { ts: Date.now(), data: data });
    // FIFO cap, same 300-entry bound the server keeps.
    if (cache.size > 300) cache.delete(cache.keys().next().value);
    return data;
  };
})();
