/**
 * recommendations.js — Virowatch home recommendations (v3)
 *
 * Scores candidates from the anime/movie/TV catalogs against the user's
 * watchlist: category distribution follows the watchlist counts (so 90 anime
 * + 1 TV recommends almost exclusively anime), genres favor high-rated items
 * and avoid low-rated ones, and the arrow menu next to the refresh button can
 * scope the next refresh to Anime / Movies / TV shows only.
 */
(function () {
  "use strict";

  var PAGE_SIZE = 12;
  var loaded = 0;
  var busy = false;
  var pendingJob = null;
  var exhausted = false;
  var currentRecs = [];
  var reqSeq = 0;
  var REC_CACHE_PREFIX = "vw_recs_cache_v3_";
  var REC_CACHE_TTL = 6 * 3600 * 1000;
  var PROFILE_KEY = "vw_profile_v3";
  var PROFILE_TTL = 24 * 3600 * 1000;
  var POOL_KEY = "vw_recs_pool_v3";
  var POOL_TTL = 6 * 3600 * 1000;
  var FILTER_KEY = "vw_rec_type_filter";
  var seenEverKeys = new Set();
  var seenEverTitles = new Set();

  function safeParse(key, fb) {
    try { var v = JSON.parse(localStorage.getItem(key) || "null"); return v == null ? fb : v; }
    catch (_) { return fb; }
  }
  function getWatchlist() {
    var l = safeParse("vwl_watchlist", []);
    return Array.isArray(l) ? l : [];
  }
  function getHistory() {
    var l = safeParse("vw_watch_history", []);
    return Array.isArray(l) ? l : [];
  }
  function getContinue() {
    var l = safeParse("vw_continue", []);
    return Array.isArray(l) ? l : [];
  }
  function getTypeFilter() {
    try {
      var f = localStorage.getItem(FILTER_KEY) || "all";
      return (f === "anime" || f === "movies" || f === "shows") ? f : "all";
    } catch (_) { return "all"; }
  }
  function setTypeFilter(f) {
    if (f !== "anime" && f !== "movies" && f !== "shows") f = "all";
    try { localStorage.setItem(FILTER_KEY, f); } catch (_) {}
    return f;
  }
  function norm(s) { return String(s || "").trim().toLowerCase(); }
  function normTitle(s) {
    return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  }
  function typeOfItem(it) {
    var cat = it && it.cat;
    var key = (it && (it.key || it.mov)) || "";
    if (cat === "anime" || /^ANI_/.test(key) || (it && it.aniId != null)) return "anime";
    if (cat === "shows" || /^VDT_/.test(key)) return "shows";
    if (cat === "movies" || /^VDM_/.test(key)) return "movies";
    return "movies";
  }
  function ratingFactor(r) {
    r = Number(r) || 0;
    if (r <= 0) return 0.75;
    if (r >= 4.5) return 1.9;
    if (r >= 4) return 1.55;
    if (r >= 3) return 1.05;
    if (r >= 2) return 0.55;
    return 0.2;
  }
  function itemsGenres(it) {
    if (Array.isArray(it && it.genres) && it.genres.length) return it.genres;
    try {
      var keys = ["vw_ani_meta_v3", "vw_ani_meta_v2", "vw_ani_meta_v1"];
      var k = it && (it.key || it.mov);
      var title = it && it.title;
      for (var i = 0; i < keys.length; i++) {
        var o = safeParse(keys[i], null);
        var d = o && o.d;
        if (!d) continue;
        var hit = (k && d[k]) || (title && d["q:" + String(title).toLowerCase()]);
        if (hit && Array.isArray(hit.ge) && hit.ge.length) return hit.ge;
      }
    } catch (_) {}
    return [];
  }

  // ── profile ────────────────────────────────────────────────────────────
  function buildProfile() {
    var wl = getWatchlist();
    var sig = wl.length + ":" + wl.map(function (x) {
      return (x.key || "") + ":" + (x.rating || 0) + ":" + ((x.genres || []).join(","));
    }).join("|").slice(0, 700);
    var cached = safeParse(PROFILE_KEY, null);
    if (cached && cached.t && Date.now() - cached.t < PROFILE_TTL && cached.d && cached.d._sig === sig) return cached.d;

    var typeCount = { anime: 0, movies: 0, shows: 0 };
    var genreWeights = {};
    var catGenre = { anime: {}, movies: {}, shows: {} };
    var ageSum = 0, ageN = 0;

    function ageNum(s) {
      if (!s) return null;
      var t = String(s).trim().toUpperCase();
      if (t[0] === "+") { var v = parseInt(t.slice(1), 10); return isNaN(v) ? null : v; }
      if (t === "G" || t === "TV-G" || t === "TV-Y" || t === "TV-Y7") return 0;
      if (t === "PG" || t === "TV-PG") return 7;
      if (t === "PG-13" || t === "TV-14") return 13;
      if (t === "R" || t === "TV-MA") return 16;
      if (t === "18+") return 18;
      return null;
    }

    wl.forEach(function (it) {
      if (!it) return;
      var type = typeOfItem(it);
      typeCount[type] += 1;
      var w = ratingFactor(it.rating);
      w += Math.min(1.2, ((Number(it.watched_s) || 0) / 3600) * 0.2);
      if (it.status === "watching") w += 0.25;
      else if (it.status === "watched") w += 0.15;
      else if (it.status === "planning") w *= 0.8;
      var gs = itemsGenres(it);
      gs.forEach(function (g) {
        var k = norm(g);
        if (!k) return;
        genreWeights[k] = (genreWeights[k] || 0) + w;
        catGenre[type][k] = (catGenre[type][k] || 0) + w;
      });
      var a = ageNum(it.age || (window.vwAgeStore && window.vwAgeStore[it.key]));
      if (a != null) { ageSum += a; ageN++; }
    });

    // Small history signal only when the watchlist is thin/empty.
    if (!wl.length) {
      getHistory().slice(0, 40).forEach(function (it) {
        if (!it) return;
        var type = typeOfItem(it);
        typeCount[type] += 0.4;
        itemsGenres(it).forEach(function (g) {
          var k = norm(g);
          if (k) { genreWeights[k] = (genreWeights[k] || 0) + 0.35; catGenre[type][k] = (catGenre[type][k] || 0) + 0.35; }
        });
      });
      getContinue().slice(0, 10).forEach(function (it) {
        if (!it) return;
        typeCount[typeOfItem(it)] += 0.25;
      });
    }

    var total = typeCount.anime + typeCount.movies + typeCount.shows;
    var typeWeights = total > 0
      ? { anime: typeCount.anime / total, movies: typeCount.movies / total, shows: typeCount.shows / total }
      : { anime: 1 / 3, movies: 1 / 3, shows: 1 / 3 };

    var maxG = 0;
    Object.keys(genreWeights).forEach(function (k) { if (genreWeights[k] > maxG) maxG = genreWeights[k]; });
    var genreNorm = {};
    Object.keys(genreWeights).forEach(function (k) { genreNorm[k] = maxG > 0 ? genreWeights[k] / maxG : 0; });
    var topGenres = Object.keys(genreWeights).sort(function (a, b) { return genreWeights[b] - genreWeights[a]; });

    var profile = {
      typeCount: typeCount,
      typeWeights: typeWeights,
      genreWeights: genreNorm,
      rawGenre: genreWeights,
      catGenre: catGenre,
      topGenres: topGenres,
      avgAge: ageN ? Math.round(ageSum / ageN) : null,
      _sig: sig,
    };
    try { localStorage.setItem(PROFILE_KEY, JSON.stringify({ t: Date.now(), d: profile })); } catch (_) {}
    return profile;
  }

  // ── candidate pool ─────────────────────────────────────────────────────
  function getPool() {
    var o = safeParse(POOL_KEY, null);
    if (o && o.t && Date.now() - o.t < POOL_TTL && o.p) {
      var n = (o.p.anime || []).length + (o.p.movies || []).length + (o.p.shows || []).length;
      if (n > 0) return o.p;
    }
    return null;
  }
  function savePool(p) {
    try { localStorage.setItem(POOL_KEY, JSON.stringify({ t: Date.now(), p: p })); } catch (_) {}
  }
  function dedupe(list) {
    var sk = new Set(), st = new Set(), out = [];
    (list || []).forEach(function (it) {
      if (!it || !it.title) return;
      var k = it.key || "";
      var nt = normTitle(it.title);
      if ((k && sk.has(k)) || (nt && st.has(nt))) return;
      if (k) sk.add(k);
      if (nt) st.add(nt);
      out.push(it);
    });
    return out;
  }
  function normalizeRaw(raw, cat) {
    if (!raw) return null;
    var rawType = raw.t || raw.catKey;
    var isTv = rawType === "tv" || rawType === "shows";
    var isAnime = rawType === "anime";
    var catKey = cat || (isAnime ? "anime" : isTv ? "shows" : "movies");
    var id = raw.id;
    var key = raw.key || (catKey === "anime" ? "ANI_" + id : (isTv ? "VDT_" : "VDM_") + id);
    var title = String(raw.title || raw.name || "").trim();
    if (!title) return null;
    var img = raw.img || raw.image || raw.poster || "";
    var item = {
      catKey: catKey,
      key: key,
      id: id,
      title: title,
      image: img,
      img: img,
      banner: raw.back || raw.banner || raw.bannerImage || "",
      genres: Array.isArray(raw.genres) ? raw.genres.filter(Boolean) : [],
      rating: Number(raw.rating) || 0,
      year: raw.year || null,
    };
    if (catKey === "anime") {
      item.ani_id = Number(raw.ani_id || raw.id) || null;
      item.aniListId = Number(raw.aniListId || raw.ani_id || raw.id) || null;
    }
    return item;
  }
  async function fetchLibrary(kind, pages, sort, genresCsv) {
    if (typeof window.viroLibrary !== "function") return [];
    var out = [];
    for (var p = 1; p <= pages; p++) {
      try {
        var payload = await window.viroLibrary(kind, p, 50, sort || "popular", genresCsv || "");
        if (!payload || !Array.isArray(payload.items) || !payload.items.length) break;
        payload.items.forEach(function (it) {
          var n = normalizeRaw(it, kind === "anime" ? "anime" : kind === "shows" ? "shows" : "movies");
          if (n) out.push(n);
        });
        if (!payload.has_next) break;
      } catch (_) { break; }
    }
    return out;
  }
  async function buildPool(profile) {
    var jobs = [];
    // Anime: snapshot pages are 50 each and instant; add targeted top genre.
    jobs.push(fetchLibrary("anime", 2, "popular").then(function (a) {
      var top = profile.topGenres[0];
      if (!top) return a;
      return fetchLibrary("anime", 1, "popular", top).then(function (b) { return a.concat(b); });
    }));
    jobs.push(fetchLibrary("movies", 3, "popular").then(function (a) {
      var g = profile.topGenres.filter(function (x) { return /\b(action|adventure|comedy|drama|fantasy|horror|romance|science fiction|sci-fi|thriller|animation|crime|mystery)\b/i.test(x); })[0];
      if (!g) return a;
      return fetchLibrary("movies", 1, "popular", g).then(function (b) { return a.concat(b); });
    }));
    jobs.push(fetchLibrary("shows", 3, "popular").then(function (a) {
      var g = profile.topGenres.filter(function (x) { return /\b(action|adventure|comedy|drama|fantasy|horror|romance|sci-fi|thriller|animation|crime|mystery)\b/i.test(x); })[0];
      if (!g) return a;
      return fetchLibrary("shows", 1, "popular", g).then(function (b) { return a.concat(b); });
    }));
    var res = await Promise.all(jobs.map(function (p) { return p.catch(function () { return []; }); }));
    var out = {
      anime: dedupe(res[0] || []),
      movies: dedupe(res[1] || []),
      shows: dedupe(res[2] || []),
      pages: { anime: 2, movies: 3, shows: 3 },
      done: {},
    };
    // Offline/bootstrap fallback for anime (already in memory).
    if (!out.anime.length) {
      try {
        var recent = (window.anikotoRecent && window.anikotoRecent()) || [];
        out.anime = dedupe(recent.map(function (a) {
          return normalizeRaw({
            t: "anime", id: a.id, ani_id: a.ani_id || a.id, key: "ANI_" + a.id,
            title: a.title, img: a.poster, genres: [],
          }, "anime");
        }));
      } catch (_) {}
    }
    // Give each candidate a fallback genre score pool even when the library
    // response carries no genres.
    savePool(out);
    return out;
  }
  async function ensurePool(profile, force) {
    if (!force) {
      var cached = getPool();
      if (cached) {
        if (!cached.pages) cached.pages = { anime: 2, movies: 3, shows: 3 };
        if (!cached.done) cached.done = {};
        return cached;
      }
    }
    return buildPool(profile);
  }

  // Fetch one more catalog page for a category when the consumer scrolls
  // past everything already in the pool. Returns true when new items arrived.
  async function expandPool(pool, cats) {
    if (!pool.pages) pool.pages = { anime: 2, movies: 3, shows: 3 };
    if (!pool.done) pool.done = {};
    if (typeof window.viroLibrary !== "function") return false;
    var added = false;
    for (var i = 0; i < cats.length; i++) {
      var cat = cats[i];
      if (pool.done[cat]) continue;
      var next = (Number(pool.pages[cat]) || 0) + 1;
      if (next > 500) { pool.done[cat] = true; continue; }
      var payload = null;
      try { payload = await window.viroLibrary(cat, next, 50, "popular", ""); } catch (_) {}
      if (!payload || !Array.isArray(payload.items) || !payload.items.length) {
        pool.done[cat] = true;
        continue;
      }
      var raw = [];
      payload.items.forEach(function (it) {
        var n = normalizeRaw(it, cat);
        if (n) raw.push(n);
      });
      var before = (pool[cat] || []).length;
      pool[cat] = dedupe((pool[cat] || []).concat(raw));
      pool.pages[cat] = next;
      if (pool[cat].length > before) added = true;
      if (!payload.has_next) pool.done[cat] = true;
    }
    if (added) savePool(pool);
    return added;
  }

  // ── scoring / picking ──────────────────────────────────────────────────
  function scoreItem(it, profile) {
    var cat = it.catKey;
    var cg = profile.catGenre[cat] || {};
    var maxCat = 0;
    Object.keys(cg).forEach(function (k) { if (cg[k] > maxCat) maxCat = cg[k]; });
    var s = 0;
    var gs = it.genres || [];
    gs.forEach(function (g) {
      var k = norm(g);
      s += (profile.genreWeights[k] || 0) * 1.0;
      if (maxCat > 0) s += (cg[k] || 0) / maxCat * 1.2;
    });
    if (gs.length) s = s / Math.sqrt(gs.length);
    // Quality nudge (TMDB 0-10 / AniList 0-10 on library items).
    var r = Number(it.rating) || 0;
    if (r > 0) s += Math.max(0, Math.min(1, (r - 5) / 5)) * 0.75;
    // Age affinity when both are known.
    if (profile.avgAge != null && it.age != null) {
      s -= Math.min(0.5, Math.abs(it.age - profile.avgAge) / 12);
    }
    // Refresh jitter so each refresh shuffles top matches a little.
    s += Math.random() * 0.22;
    return s;
  }
  function chooseCategory(weights, allowed, pool, filter) {
    if (filter !== "all") return filter;
    var avail = allowed.filter(function (c) { return weights[c] > 0 && (pool[c] || []).length > 0; });
    if (!avail.length) {
      avail = allowed.filter(function (c) { return (pool[c] || []).length > 0; });
      if (!avail.length) return allowed[0];
    }
    var total = 0;
    avail.forEach(function (c) { total += weights[c] || 1; });
    var r = Math.random() * total;
    for (var i = 0; i < avail.length; i++) {
      r -= weights[avail[i]] || 1;
      if (r <= 0) return avail[i];
    }
    return avail[avail.length - 1];
  }
  function pickOne(pool, cat, profile, bannedKeys, bannedTitles) {
    var list = pool[cat] || [];
    var candidates = [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it || !it.key) continue;
      var nt = normTitle(it.title);
      if (bannedKeys.has(it.key) || (nt && bannedTitles.has(nt))) continue;
      if (seenEverKeys.has(it.key) || (nt && seenEverTitles.has(nt))) continue;
      candidates.push({ it: it, score: scoreItem(it, profile) });
    }
    if (!candidates.length) return null;
    candidates.sort(function (a, b) { return b.score - a.score; });
    // Weighted pick among the strongest matches so refreshes vary.
    var topN = Math.min(candidates.length, 10);
    var weights = [], total = 0;
    for (var k = 0; k < topN; k++) {
      var w = Math.max(0.1, topN - k);
      weights.push(w);
      total += w;
    }
    var r = Math.random() * total;
    var picked = candidates[0].it;
    for (var j = 0; j < topN; j++) {
      r -= weights[j];
      if (r <= 0) { picked = candidates[j].it; break; }
    }
    seenEverKeys.add(picked.key);
    seenEverTitles.add(normTitle(picked.title));
    return picked;
  }

  // ── card rendering ─────────────────────────────────────────────────────
  function openItem(item) {
    if (!item) return;
    if (item.catKey === "anime") {
      var alId = Number(item.aniListId || item.ani_id || item.id);
      function openAnikoto(id) {
        if (id && window.openAnikotoById) return window.openAnikotoById(id);
        return null;
      }
      function tryCatalog() {
        var hit = window.anikotoFindByAniList && window.anikotoFindByAniList(alId);
        if (hit && hit.id != null) { openAnikoto(hit.id); return true; }
        var res = window.anikotoSearch && window.anikotoSearch(item.title || "");
        if (res && res.length) { openAnikoto(res[0].id); return true; }
        return false;
      }
      if (tryCatalog()) return;
      if (window.anikotoEnsureIndex) {
        window.anikotoEnsureIndex().then(function () {
          if (!tryCatalog()) openAnikoto(alId);
        }).catch(function () { openAnikoto(alId); });
      } else openAnikoto(alId);
      return;
    }
    if (window.openVidnestById) { window.openVidnestById(item.key, item.title); return; }
    if (window.viroPlay) window.viroPlay(item.catKey, item.key);
  }
  function renderCard(item, target) {
    var div = document.createElement("div");
    div.className = "poster";
    div.dataset.cat = item.catKey || "movies";
    if (item.key) div.dataset.movie = item.key;
    if (item.catKey === "anime" && item.aniListId) div.dataset.aniListId = String(item.aniListId);
    if (item.catKey === "anime" && item.ani_id) div.dataset.aniId = String(item.ani_id);
    var img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.addEventListener("error", function () {
      if (img.dataset.ph) return;
      img.dataset.ph = "1";
      var c = (item.title || "?").trim().charAt(0).toUpperCase();
      var svg = "<svg xmlns='http://www.w3.org/2000/svg' width='300' height='450'>"
        + "<rect width='300' height='450' fill='#1b1b1f'/>"
        + "<text x='50%' y='55%' font-family='Kanit,Arial' font-size='140' fill='rgba(255,255,255,.35)' text-anchor='middle'>" + c + "</text></svg>";
      img.src = "data:image/svg+xml," + encodeURIComponent(svg);
    });
    img.src = item.image || "";
    var badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = item.catKey === "movies" ? "MOVIE" : item.catKey === "shows" ? "TV" : "ANIME";
    var title = document.createElement("span");
    title.className = "title";
    title.textContent = item.title || item.key || "";
    div.appendChild(img);
    div.appendChild(badge);
    div.appendChild(title);
    if (window.vwlAttachButton) window.vwlAttachButton(div);
    div.addEventListener("click", function () { openItem(item); });
    // Hover updates the home hero art if one is visible.
    var tt = null;
    div.addEventListener("mouseenter", function () {
      tt = setTimeout(function () {
        var heroArt = document.getElementById("heroArt");
        var heroTitle = document.getElementById("heroTitle");
        var heroTags = document.getElementById("heroTags");
        if (heroTitle) heroTitle.textContent = item.title || "";
        if (heroArt) heroArt.style.backgroundImage = item.banner ? 'url("' + item.banner + '")' : (item.image ? 'url("' + item.image + '")' : "");
        if (heroTags) {
          heroTags.innerHTML = "";
          var tag = document.createElement("span");
          tag.className = "tag";
          tag.textContent = item.catKey === "movies" ? "Movie" : item.catKey === "shows" ? "TV Show" : "Anime";
          heroTags.appendChild(tag);
        }
      }, 140);
    });
    div.addEventListener("mouseleave", function () { clearTimeout(tt); });
    target.appendChild(div);
  }

  function recCacheKey(filter) { return REC_CACHE_PREFIX + (filter || "all"); }
  function loadRecCache(filter) {
    var o = safeParse(recCacheKey(filter), null);
    if (o && o.t && Array.isArray(o.d) && o.d.length && Date.now() - o.t < REC_CACHE_TTL) return o.d;
    return null;
  }
  function saveRecCache(items, filter) {
    try { localStorage.setItem(recCacheKey(filter), JSON.stringify({ t: Date.now(), d: items })); } catch (_) {}
  }
  function clearRecCaches() {
    try {
      ["all", "anime", "movies", "shows"].forEach(function (f) { localStorage.removeItem(recCacheKey(f)); });
    } catch (_) {}
  }

  function renderGrid(filter, items) {
    var grid = document.getElementById("recommendedList");
    if (!grid) return;
    grid.innerHTML = "";
    currentRecs = [];
    var spinner = document.getElementById("recSpinner");
    items.forEach(function (it) { renderCard(it, grid); });
    if (spinner && spinner.parentNode === grid) grid.appendChild(spinner);
    currentRecs = items.slice();
    loaded = currentRecs.length;
    saveRecCache(currentRecs, filter);
  }

  async function loadRecommendations(count, isInitial, force) {
    var filter = getTypeFilter();
    if (busy) { pendingJob = { count: count, isInitial: isInitial, force: force, filter: filter }; return; }
    busy = true;
    var my = ++reqSeq;
    var grid = document.getElementById("recommendedList");
    if (!grid) { busy = false; return; }
    var spinnerEl = document.getElementById("recSpinner");
    var need = count || PAGE_SIZE;

    if (!force && isInitial) {
      var cached = loadRecCache(filter);
      if (cached && cached.length) {
        // Paint cached recs immediately, no network needed for the initial view.
        grid.innerHTML = "";
        currentRecs = [];
        cached.slice(0, need).forEach(function (it) {
          renderCard(it, grid);
          if (it.key) seenEverKeys.add(it.key);
          if (it.title) seenEverTitles.add(normTitle(it.title));
        });
        if (spinnerEl) grid.appendChild(spinnerEl);
        currentRecs = cached.slice(0, need);
        loaded = currentRecs.length;
        busy = false;
        if (pendingJob) { var pj = pendingJob; pendingJob = null; setTimeout(function () { loadRecommendations(pj.count, pj.isInitial, pj.force); }, 0); }
        return;
      }
    }

    if (isInitial || force || !currentRecs.length) {
      if (!currentRecs.length) grid.innerHTML = '<p style="grid-column:1/-1;text-align:center;padding:20px;opacity:.5;">Loading recommendations…</p>';
    }

    var profile = buildProfile();
    var pool = null;
    try {
      // Reuse the 6h candidate pool on refresh; it holds 100+ titles per type
      // and rebuilding it on every refresh just adds network latency.
      pool = await ensurePool(profile, false);
    } catch (_) { pool = { anime: [], movies: [], shows: [] }; }
    if (my !== reqSeq) { busy = false; return; }

    var allowed = ["anime", "movies", "shows"];
    var weights = profile.typeWeights || { anime: 1 / 3, movies: 1 / 3, shows: 1 / 3 };
    if (filter !== "all") {
      allowed = [filter];
      weights = { anime: 0, movies: 0, shows: 0 };
      weights[filter] = 1;
    }
    var wl = getWatchlist();
    var bannedKeys = new Set(), bannedTitles = new Set();
    wl.forEach(function (it) {
      var k = it && (it.key || it.mov);
      if (k) bannedKeys.add(k);
      if (it && it.title) bannedTitles.add(normTitle(it.title));
    });
    currentRecs.forEach(function (it) {
      if (it.key) bannedKeys.add(it.key);
      if (it.title) bannedTitles.add(normTitle(it.title));
    });
    if (force) {
      // Refresh means fresh faces; keep only the persistent watchlist ban.
      var wlKeys = new Set();
      wl.forEach(function (it) { var k = it && (it.key || it.mov); if (k) wlKeys.add(k); });
      bannedKeys = wlKeys;
      bannedTitles = new Set();
      wl.forEach(function (it) { if (it && it.title) bannedTitles.add(normTitle(it.title)); });
    }

    if (force) exhausted = false;
    var picks = [];
    function pickMore(target) {
      var attempts = 0;
      while (picks.length < target && attempts < need * 8) {
        attempts++;
        var cat = chooseCategory(weights, allowed, pool, filter);
        var it = pickOne(pool, cat, profile, bannedKeys, bannedTitles);
        if (!it) {
          var others = allowed.filter(function (c) { return c !== cat && (pool[c] || []).length; });
          if (!others.length) break;
          var got = null;
          for (var oi = 0; oi < others.length && !got; oi++) got = pickOne(pool, others[oi], profile, bannedKeys, bannedTitles);
          if (!got) break;
          it = got;
        }
        picks.push(it);
        bannedKeys.add(it.key);
        if (it.title) bannedTitles.add(normTitle(it.title));
      }
    }
    pickMore(need);
    if (picks.length < need) {
      // Infinite scroll: pull the next catalog page(s) for the active types
      // before declaring the recommendations exhausted.
      var expandCats = filter !== "all"
        ? [filter]
        : allowed.filter(function (c) { return (weights[c] || 0) > 0 || !(pool[c] || []).length; });
      if (!expandCats.length) expandCats = allowed.slice();
      var grew = false;
      try { grew = await expandPool(pool, expandCats); } catch (_) {}
      if (grew) pickMore(need);
    }
    exhausted = picks.length < need;
    if (pendingJob) { /* handled below */ }
    if (my !== reqSeq) { busy = false; return; }
    if (isInitial || force) {
      grid.innerHTML = "";
      currentRecs = [];
      picks.forEach(function (it) { renderCard(it, grid); });
      if (spinnerEl) grid.appendChild(spinnerEl);
      currentRecs = picks.slice();
    } else {
      picks.forEach(function (it) { renderCard(it, grid); });
      currentRecs = currentRecs.concat(picks);
      if (spinnerEl) grid.appendChild(spinnerEl);
    }
    loaded = currentRecs.length;
    if (currentRecs.length) saveRecCache(currentRecs, filter);
    else if (isInitial || force) {
      grid.innerHTML = '<p style="grid-column:1/-1;text-align:center;padding:40px 0;opacity:.45;">No recommendations yet — add titles with genres/ratings to your watchlist and refresh.</p>';
    }
    busy = false;
    if (pendingJob) {
      var q = pendingJob; pendingJob = null;
      setTimeout(function () { loadRecommendations(q.count, q.isInitial, q.force); }, 0);
    }
  }

  // ── infinite scroll ────────────────────────────────────────────────────
  function setupInfiniteScroll() {
    var grid = document.getElementById("recommendedList");
    if (!grid) return;
    var spinner = document.createElement("div");
    spinner.id = "recSpinner";
    spinner.className = "poster rec-spinner";
    spinner.style.cssText = "display:flex;flex:0 0 148px;width:148px;aspect-ratio:2/3;border-radius:10px;background:transparent;border:1px dashed rgba(255,255,255,.14);align-items:center;justify-content:center;scroll-snap-align:start;flex-shrink:0;";
    spinner.innerHTML = '<div class="spinner" style="display:none;width:28px;height:28px;border:3px solid rgba(255,255,255,.15);border-top-color:#fff;border-radius:50%;animation:spin 0.8s linear infinite;"></div>';
    grid.appendChild(spinner);
    var inner = spinner.querySelector(".spinner");
    var loadMore = function () {
      if (busy || exhausted) return;
      var slider = document.getElementById("homeSlider");
      if (!slider || slider.getAttribute("data-active") !== "recommended") return;
      inner.style.display = "block";
      loadRecommendations(10, false, false).finally(function () {
        inner.style.display = "none";
        if (exhausted) spinner.style.display = "none";
      });
    };
    if (window.IntersectionObserver) {
      var obs = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) { if (e.isIntersecting) loadMore(); });
      }, { rootMargin: "200px" });
      obs.observe(spinner);
    }
    window.addEventListener("scroll", function () {
      if (busy) return;
      var slider = document.getElementById("homeSlider");
      if (!slider || slider.getAttribute("data-active") !== "recommended") return;
      if (window.innerHeight + window.scrollY >= document.body.offsetHeight - 700) loadMore();
    }, { passive: true });
  }

  // ── toolbar: type arrow + refresh ──────────────────────────────────────
  var TYPE_LABELS = { all: "All types", anime: "Anime only", movies: "Movies only", shows: "TV shows only" };
  function closeTypeMenu() {
    var m = document.getElementById("recTypeMenu");
    if (m) m.hidden = true;
    var b = document.getElementById("recTypeToggle");
    if (b) b.setAttribute("aria-expanded", "false");
  }
  function updateTypeButton() {
    var b = document.getElementById("recTypeToggle");
    if (!b) return;
    var f = getTypeFilter();
    b.classList.toggle("is-filtered", f !== "all");
    b.title = "Recommendation type: " + (TYPE_LABELS[f] || "All types");
    b.setAttribute("aria-label", "Choose recommendation type: " + (TYPE_LABELS[f] || "All types"));
  }
  function toggleTypeMenu(btn) {
    ensureTypeMenu();
    var menu = document.getElementById("recTypeMenu");
    if (!menu) return;
    if (!menu.hidden) { closeTypeMenu(); return; }
    var f = getTypeFilter();
    Array.prototype.forEach.call(menu.querySelectorAll("button[data-rec-type]"), function (b) {
      var on = b.getAttribute("data-rec-type") === f;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    });
    var r = btn.getBoundingClientRect();
    menu.hidden = false;
    var mw = menu.offsetWidth || 190;
    var left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.left + r.width / 2 - mw / 2));
    menu.style.left = left + "px";
    menu.style.top = (r.bottom + 8) + "px";
    btn.setAttribute("aria-expanded", "true");
  }
  function ensureTypeMenu() {
    if (document.getElementById("recTypeMenu")) return;
    var menu = document.createElement("div");
    menu.id = "recTypeMenu";
    menu.className = "rec-type-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Recommendation type");
    menu.hidden = true;
    [["all", "All types", "Anime, movies and TV shows"], ["anime", "Anime only", "Only anime recommendations"], ["movies", "Movies only", "Only movie recommendations"], ["shows", "TV shows only", "Only TV show recommendations"]].forEach(function (row) {
      var b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "menuitemradio");
      b.dataset.recType = row[0];
      b.innerHTML = '<span class="rec-type-check" aria-hidden="true"></span><span class="rec-type-copy"><span class="rec-type-title"></span><span class="rec-type-sub"></span></span>';
      b.querySelector(".rec-type-title").textContent = row[1];
      b.querySelector(".rec-type-sub").textContent = row[2];
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        var next = setTypeFilter(row[0]);
        updateTypeButton();
        closeTypeMenu();
        var slider = document.getElementById("homeSlider");
        if (slider) slider.setAttribute("data-active", "recommended");
        document.querySelectorAll("#homeToggle .home-tab").forEach(function (t) {
          t.classList.toggle("active", t.getAttribute("data-tab") === "recommended");
        });
        loadRecommendations(PAGE_SIZE, true, true);
      });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    document.addEventListener("click", function (e) {
      if (!menu.hidden && !menu.contains(e.target) && !e.target.closest("#recTypeToggle")) closeTypeMenu();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeTypeMenu();
    });
    window.addEventListener("resize", closeTypeMenu);
  }
  function setupRefresh() {
    var toggle = document.getElementById("homeToggle");
    if (toggle) {
      var recTab = toggle.querySelector('[data-tab="recommended"]');
      if (recTab && !recTab.querySelector("#recRefreshToggle")) {
        ensureTypeMenu();
        var typeBtn = document.createElement("button");
        typeBtn.id = "recTypeToggle";
        typeBtn.type = "button";
        typeBtn.className = "rec-type-toggle";
        typeBtn.setAttribute("aria-haspopup", "menu");
        typeBtn.setAttribute("aria-expanded", "false");
        typeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
        typeBtn.addEventListener("click", function (e) {
          e.stopPropagation();
          e.preventDefault();
          toggleTypeMenu(typeBtn);
        });
        recTab.appendChild(typeBtn);
        var refreshBtn = document.createElement("button");
        refreshBtn.id = "recRefreshToggle";
        refreshBtn.type = "button";
        refreshBtn.className = "rec-refresh-toggle";
        refreshBtn.textContent = "\u21bb";
        refreshBtn.title = "Refresh recommendations";
        refreshBtn.setAttribute("aria-label", "Refresh recommendations");
        refreshBtn.addEventListener("click", function (e) {
          e.preventDefault();
          e.stopPropagation();
          var slider = document.getElementById("homeSlider");
          if (slider) slider.setAttribute("data-active", "recommended");
          document.querySelectorAll("#homeToggle .home-tab").forEach(function (t) {
            t.classList.toggle("active", t.getAttribute("data-tab") === "recommended");
          });
          loadRecommendations(PAGE_SIZE, true, true);
        });
        recTab.appendChild(refreshBtn);
        updateTypeButton();
      }
    }
    var head = document.querySelector('[data-panel="recommended"] .section-head');
    if (head && !head.querySelector("#recRefresh")) {
      var btn = document.createElement("button");
      btn.id = "recRefresh";
      btn.type = "button";
      btn.title = "Refresh recommendations";
      btn.textContent = "\u21bb";
      btn.addEventListener("click", function () { loadRecommendations(PAGE_SIZE, true, true); });
      var h2 = head.querySelector("h2");
      if (h2) h2.appendChild(btn); else head.appendChild(btn);
    }
  }

  function init() {
    var grid = document.getElementById("recommendedList");
    if (!grid) return;
    setupRefresh();
    setupInfiniteScroll();
    window.addEventListener("vwl-updated", function () {
      try { localStorage.removeItem(PROFILE_KEY); } catch (_) {}
      clearRecCaches();
      loaded = 0; currentRecs = []; seenEverKeys.clear(); seenEverTitles.clear(); exhausted = false;
    });
    window.addEventListener("vw-cw-updated", function () {
      try { localStorage.removeItem(PROFILE_KEY); } catch (_) {}
      loaded = 0;
    });
    var slider = document.getElementById("homeSlider");
    if (slider) {
      new MutationObserver(function () {
        if (slider.getAttribute("data-active") === "recommended" && loaded === 0) {
          loadRecommendations(PAGE_SIZE, true, false);
        }
      }).observe(slider, { attributes: true, attributeFilter: ["data-active"] });
    }
    if (slider && slider.getAttribute("data-active") === "recommended") loadRecommendations(PAGE_SIZE, true, false);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
