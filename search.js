/**
 * Virowatch unified search client — v1
 * Tries the phone-server search service first (LAN, fast, cached upstream);
 * returns null when unreachable so content.js falls back to the in-page
 * search. Endpoint overridable: localStorage "vw_search_server".
 */
(function () {
  'use strict';

  var DEFAULT_SERVER = "https://virobox.cc/api/vw";
  var CACHE_TTL = 10 * 60 * 1000; // 10 min in-page cache of server replies
  var TIMEOUT = 3500;
  var cache = new Map(); // q -> { ts, items }

  function endpoint() {
    if (window.viroBackendBase) return window.viroBackendBase();
    try { return Promise.resolve(localStorage.getItem("vw_search_server") || DEFAULT_SERVER); }
    catch (_) { return Promise.resolve(DEFAULT_SERVER); }
  }
  window.viroSearchServer = endpoint;

  // Map server items to the same shape content.js's scored[] uses.
  function build(items) {
    var out = [];
    (items || []).forEach(function (it) {
      if (!it || !it.title) return;
      if (it.t === "movie") {
        out.push({
          score: it.score || 500, t: it.t, title: it.title, catKey: "movies",
          key: "VDM_" + it.id, img: it.img || "",
          open: function () { return window.openVidnestById && window.openVidnestById("VDM_" + it.id); },
        });
      } else if (it.t === "tv") {
        out.push({
          score: it.score || 500, t: it.t, title: it.title, catKey: "shows",
          key: "VDT_" + it.id, img: it.img || "",
          open: function () { return window.openVidnestById && window.openVidnestById("VDT_" + it.id); },
        });
      } else if (it.t === "anime") {
        out.push({
          score: it.score || 500, t: it.t, title: it.title, img: it.img || "",
          catKey: "anime", key: "ANI_" + it.id,
          aniListId: it.id, format: it.format || null,
          open: async function () {
            var hit = null;
            try {
              if (window.anikotoEnsureIndex) await window.anikotoEnsureIndex();
              hit = window.anikotoFindByAniList && window.anikotoFindByAniList(it.id);
            } catch (_) {}
            if (hit && window.openAnikotoById) return window.openAnikotoById(hit.id);
            if (window.viroPlay) return window.viroPlay("anime", "ANI_" + it.id);
            return false;
          },
        });
      }
    });
    return out.length ? out : null;
  }

  window.viroSearch = async function (q) {
    q = (q || "").trim();
    if (q.length < 2) return null;

    var hit = cache.get(q);
    if (hit && Date.now() - hit.ts < CACHE_TTL) return build(hit.items);

    var data = null;
    try {
      var base = await endpoint();
      var url = base + "/search?q=" + encodeURIComponent(q);
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT);
      var r = window.viroApiFetch
        ? await window.viroApiFetch(url, { signal: ctrl.signal })
        : await fetch(url, { signal: ctrl.signal, headers: window.viroApiHeaders ? await window.viroApiHeaders() : {} });
      clearTimeout(timer);
      if (r.ok) data = await r.json();
    } catch (_) {}

    if (!data || !Array.isArray(data.results)) {
      // Server down / stale cache only — null sends content.js to fallback.
      return hit ? build(hit.items) : null;
    }
    cache.set(q, { ts: Date.now(), items: data.results });
    return build(data.results);
  };
})();
