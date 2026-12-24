/**
 * movielib.js — Movies & Series library page.
 *
 * Server-paged twin of animelib.js: viroLibrary(kind, page, per, sort, genres)
 * drives the rails, genre tiles and the infinite browse grid. No snapshot;
 * every list is fetched on demand and cached by library.js for 10 minutes.
 */
(function () {
  "use strict";

  var GENRES = {
    movies: [
      "Action", "Adventure", "Animation", "Comedy", "Crime", "Documentary",
      "Drama", "Family", "Fantasy", "History", "Horror", "Music", "Mystery",
      "Romance", "Science Fiction", "Thriller", "War", "Western", "TV Movie"
    ],
    shows: [
      "Action & Adventure", "Animation", "Comedy", "Crime", "Documentary",
      "Drama", "Family", "Kids", "Mystery", "News", "Reality",
      "Sci-Fi & Fantasy", "Soap", "Talk", "War & Politics", "Western"
    ]
  };
  var TYPE_LABEL = {
    movies: { title: "Movies", all: "All movies", badge: "MOVIE", cat: "movies" },
    shows: { title: "TV Series", all: "All series", badge: "SERIES", cat: "shows" }
  };
  var SORTS = [
    ["trending", "Trending"],
    ["popular", "Most popular"],
    ["top", "Top rated"],
    ["newest", "Newest"],
    ["upcoming", "Coming soon"]
  ];
  var RAILS = [
    { key: "trending", title: "Trending", wide: true },
    { key: "popular", title: "Most popular" },
    { key: "top", title: "Top rated" },
    { key: "newest", title: "Newest" }
  ];
  var PAGE_PER = 20;
  var RAIL_PER = 30;
  var RAIL_GAP = 12;
  var CAT_CONCURRENCY = 8;

  var STATE = {
    type: "movies",
    sort: "trending",
    genres: [],
    view: "grid",
    items: [],
    page: 0,
    total: 0,
    hasNext: false,
    loading: false,
    gen: 0,
    railGen: 0,
    railData: {},
    railCounts: {},
    cats: {},
    catLoading: {},
    catGen: 0,
    error: false,
    cached: false,
    forceUntil: 0,
    ready: false
  };
  var USED_ART = Object.create(null);
  var pageOpen = false;
  var observer = null;
  var gridBusy = false;
  var scrollBound = false;
  var checkFrame = 0;
  var toastTimer = null;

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
    var s = h("span", cls || "ml-icon");
    var i = icon(name, size);
    if (i) s.appendChild(i);
    return s;
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function kind() { return STATE.type === "shows" ? "shows" : "movies"; }
  function catFor(it) {
    return it && it.t === "tv" ? "shows" : "movies";
  }
  function typeLabel() { return TYPE_LABEL[STATE.type] || TYPE_LABEL.movies; }
  function genresCsv() { return STATE.genres.join(","); }
  function ratingText(r) {
    var n = Number(r);
    if (!isFinite(n) || n <= 0) return "";
    if (n > 10) n /= 10;
    return n.toFixed(1);
  }
  function isMovie(it) { return it && it.t !== "tv"; }

  function toast(msg) {
    var t = $("mlToast");
    if (!t) {
      t = h("div", "ml-toast");
      t.id = "mlToast";
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, 3200);
  }

  // ── data ───────────────────────────────────────────────────────────
  function normalise(raw) {
    if (!raw || !raw.title) return null;
    var t = raw.t === "tv" ? "tv" : "movie";
    var id = Number(raw.id);
    if (!isFinite(id) || id <= 0) id = 0;
    var key = String(raw.key || "");
    if (!key && id) key = (t === "tv" ? "VDT_" : "VDM_") + id;
    if (!key) return null;
    if (!id) id = Number(key.slice(4)) || 0;
    if (!id) return null;
    return {
      raw: raw,
      t: t,
      key: key,
      id: id,
      title: String(raw.title || "").trim(),
      img: raw.img || "",
      back: raw.back || "",
      year: raw.year || null,
      rating: Number(raw.rating) || 0,
      genres: Array.isArray(raw.genres) ? raw.genres.filter(function (g) { return typeof g === "string" && g; }) : []
    };
  }
  function normaliseList(raws) {
    var seen = Object.create(null);
    var out = [];
    (raws || []).forEach(function (raw) {
      var it = normalise(raw);
      if (!it || seen[it.key]) return;
      seen[it.key] = 1;
      out.push(it);
    });
    return out;
  }
  async function libPage(page, sort, genres, per) {
    if (typeof window.viroLibrary !== "function") return null;
    try {
      return await window.viroLibrary(kind(), page, per, sort, genres || "", Date.now() < STATE.forceUntil);
    } catch (_) { return null; }
  }
  async function libPageRetry(page, sort, genres, per) {
    var p = await libPage(page, sort, genres, per);
    if (p) return p;
    await sleep(700);
    return libPage(page, sort, genres, per);
  }

  // ── page skeleton ──────────────────────────────────────────────────
  function ensurePage() {
    var page = $("movielib-page");
    if (page) return page;
    var wrap = $("movieListWrapper");
    if (!wrap) return null;
    page = h("div", "ml-page");
    page.id = "movielib-page";
    page.style.display = "none";
    page.innerHTML =
      '<div class="al-head ml-head">' +
        '<div class="al-heading"><h1 class="al-title">Movies &amp; Series</h1>' +
          '<p class="al-sub">Explore movies and TV series</p></div>' +
        '<div class="al-controls ml-controls">' +
          '<div class="ml-seg" id="mlType" role="group" aria-label="Type">' +
            '<button type="button" class="ml-seg-btn" id="mlTypeMovies" aria-pressed="true">Movies</button>' +
            '<button type="button" class="ml-seg-btn" id="mlTypeTv" aria-pressed="false">TV Series</button>' +
          '</div>' +
          '<button type="button" class="al-sort-btn al-rand-btn" id="mlRandBtn" title="Pick a random movie or series" aria-label="Randomizer">Randomizer</button>' +
          '<div class="al-sort" id="mlSort">' +
            '<button type="button" class="al-sort-btn" id="mlSortBtn" aria-haspopup="listbox">' +
              '<span id="mlSortLabel">Trending</span></button>' +
            '<div class="al-menu" id="mlSortMenu" role="listbox" hidden></div>' +
          '</div>' +
          '<div class="al-views">' +
            '<button type="button" class="al-view-btn" id="mlGridBtn" aria-label="Grid view"></button>' +
            '<button type="button" class="al-view-btn" id="mlListBtn" aria-label="List view"></button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="ml-notice" id="mlNotice" hidden>' +
        '<span id="mlNoticeText">Library server is slow &mdash; showing a saved copy.</span>' +
        '<button type="button" class="ml-notice-btn" id="mlNoticeRefresh">Refresh</button>' +
      '</div>' +
      '<div class="al-pills" id="mlPills"></div>' +
      '<section class="al-section">' +
        '<div class="al-section-head">' +
          '<h2 class="al-section-title">Browse by Category</h2>' +
          '<button type="button" class="al-see" id="mlCatArrow" aria-label="Scroll categories">See more</button>' +
        '</div>' +
        '<div class="al-cats" id="mlCats"></div>' +
      '</section>' +
      '<div id="mlRails"></div>' +
      '<section class="al-section al-browse ml-browse">' +
        '<div class="al-section-head">' +
          '<h2 class="al-section-title" id="mlBrowseTitle">All movies</h2>' +
          '<span class="al-count" id="mlBrowseCount"></span></div>' +
        '<div class="al-grid ml-grid" id="mlGrid"></div>' +
        '<div class="ml-fallback" id="mlFallback" hidden>' +
          '<p class="ml-fallback-title">Movies &amp; Series is unavailable right now.</p>' +
          '<p class="ml-fallback-sub">The library server did not answer.</p>' +
          '<button type="button" class="ml-retry" id="mlRetry">Try again</button>' +
        '</div>' +
        '<div class="al-sentinel" id="mlSentinel"></div>' +
        '<p class="al-empty" id="mlEmpty" hidden>No titles found.</p>' +
      '</section>';
    var ml = $("movieList");
    wrap.insertBefore(page, ml || wrap.firstChild);

    var arrow = icon("arrowRight", 14);
    if (arrow) $("mlCatArrow").appendChild(arrow);
    var caret = icon("chevron", 14);
    if (caret) $("mlSortBtn").appendChild(caret);
    var gridIcon = icon("grid", 18);
    if (gridIcon) $("mlGridBtn").appendChild(gridIcon);
    var listIcon = icon("list", 18);
    if (listIcon) $("mlListBtn").appendChild(listIcon);

    $("mlTypeMovies").addEventListener("click", function () { switchType("movies"); });
    $("mlTypeTv").addEventListener("click", function () { switchType("shows"); });
    $("mlSortBtn").addEventListener("click", function (e) {
      e.stopPropagation();
      $("mlSortMenu").hidden = !$("mlSortMenu").hidden;
    });
    document.addEventListener("click", function () { if ($("mlSortMenu")) $("mlSortMenu").hidden = true; });
    $("mlGridBtn").addEventListener("click", function () { setView("grid"); });
    $("mlListBtn").addEventListener("click", function () { setView("list"); });
    $("mlCatArrow").addEventListener("click", function () {
      $("mlCats").scrollBy({ left: 420, behavior: "smooth" });
    });
    $("mlRetry").addEventListener("click", function () { reloadFromNetwork(); });
    $("mlNoticeRefresh").addEventListener("click", function () { reloadFromNetwork(); });
    return page;
  }

  function showPage() {
    var page = ensurePage();
    if (!page) return false;
    if (window.animelibHide) window.animelibHide();
    pageOpen = true;
    // Chrome scroll anchoring pins the viewport to the grid sentinel while
    // pages append; suppress it on the scrolling element like animelib.
    document.documentElement.style.overflowAnchor = "none";
    page.style.display = "block";
    var ml = $("movieList");
    if (ml) ml.style.display = "none";
    var oldSec = $("anikoto-section");
    if (oldSec) oldSec.style.display = "none";
    var oldSep = $("anikoto-sep");
    if (oldSep) oldSep.style.display = "none";
    renderChrome();
    if (!STATE.ready) {
      STATE.ready = true;
      renderBrowseLoading();
      renderRailsLoading();
      loadBrowse(true);
      loadRails();
      primeCats();
    } else {
      renderPills();
      primeCats();
      renderRails();
      if (STATE.error && !STATE.items.length) renderBrowseError();
      else renderBrowse();
    }
    startObserver();
    return true;
  }

  function hidePage() {
    pageOpen = false;
    document.documentElement.style.overflowAnchor = "";
    var page = $("movielib-page");
    if (page) page.style.display = "none";
    var ml = $("movieList");
    if (ml) ml.style.display = "";
  }

  // ── header / filters ───────────────────────────────────────────────
  function renderChrome() {
    var t = TYPE_LABEL[STATE.type] || TYPE_LABEL.movies;
    $("mlTypeMovies").classList.toggle("active", STATE.type === "movies");
    $("mlTypeTv").classList.toggle("active", STATE.type === "shows");
    $("mlTypeMovies").setAttribute("aria-pressed", STATE.type === "movies" ? "true" : "false");
    $("mlTypeTv").setAttribute("aria-pressed", STATE.type === "shows" ? "true" : "false");
    $("mlSortLabel").textContent = sortLabel(STATE.sort);
    $("mlBrowseTitle").textContent = t.all;
    renderSortMenu();
    renderPills();
    renderViewButtons();
    renderNotice();
  }
  function renderNotice() {
    var n = $("mlNotice");
    if (n) n.hidden = !STATE.cached;
  }
  function sortLabel(key) {
    var row = SORTS.filter(function (s) { return s[0] === key; })[0];
    return row ? row[1] : "Trending";
  }
  function renderSortMenu() {
    var menu = $("mlSortMenu");
    if (!menu) return;
    clear(menu);
    SORTS.forEach(function (s) {
      var b = h("button", "al-menu-item" + (s[0] === STATE.sort ? " active" : ""), s[1]);
      b.type = "button";
      b.setAttribute("role", "option");
      b.setAttribute("aria-selected", s[0] === STATE.sort ? "true" : "false");
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        menu.hidden = true;
        if (STATE.sort === s[0]) return;
        STATE.sort = s[0];
        $("mlSortLabel").textContent = s[1];
        refresh();
      });
      menu.appendChild(b);
    });
  }
  function renderViewButtons() {
    $("mlGridBtn").classList.toggle("active", STATE.view === "grid");
    $("mlListBtn").classList.toggle("active", STATE.view === "list");
  }
  function setView(view) {
    STATE.view = view;
    renderViewButtons();
    renderBrowse();
  }
  function renderPills() {
    var box = $("mlPills");
    if (!box) return;
    clear(box);
    var names = ["All"].concat(GENRES[STATE.type] || []);
    names.forEach(function (name) {
      var isAll = name === "All";
      var active = isAll ? !STATE.genres.length : STATE.genres.some(function (g) {
        return g.toLowerCase() === name.toLowerCase();
      });
      var b = h("button", "al-pill" + (active ? " active" : ""), name);
      b.type = "button";
      b.setAttribute("aria-pressed", active ? "true" : "false");
      b.addEventListener("click", function () {
        if (isAll) {
          if (!STATE.genres.length) return;
          STATE.genres = [];
        } else if (STATE.genres.some(function (g) { return g.toLowerCase() === name.toLowerCase(); })) {
          STATE.genres = STATE.genres.filter(function (g) { return g.toLowerCase() !== name.toLowerCase(); });
        } else {
          STATE.genres = STATE.genres.concat([name]);
        }
        refresh();
      });
      box.appendChild(b);
    });
  }
  function switchType(type) {
    if (type === STATE.type) return;
    STATE.type = type;
    STATE.genres = [];
    STATE.railCounts = {};
    STATE.railData = {};
    STATE.cached = false;
    STATE.gen++;
    STATE.railGen++;
    STATE.items = [];
    STATE.page = 0;
    STATE.total = 0;
    STATE.hasNext = false;
    STATE.loading = false;
    STATE.error = false;
    renderChrome();
    renderBrowseLoading();
    renderRailsLoading();
    primeCats();
    loadBrowse(true);
    loadRails();
  }
  function refresh() {
    STATE.gen++;
    STATE.railGen++;
    STATE.items = [];
    STATE.page = 0;
    STATE.total = 0;
    STATE.hasNext = false;
    STATE.loading = false;
    STATE.error = false;
    STATE.cached = false;
    STATE.railData = {};
    STATE.railCounts = {};
    renderPills();
    renderNotice();
    renderBrowseLoading();
    renderRailsLoading();
    loadBrowse(true);
    loadRails();
  }
  function reloadFromNetwork() {
    STATE.forceUntil = Date.now() + 2500;
    STATE.cats[STATE.type] = null;
    STATE.catLoading[STATE.type] = false;
    STATE.gen++;
    STATE.railGen++;
    STATE.items = [];
    STATE.page = 0;
    STATE.total = 0;
    STATE.hasNext = false;
    STATE.loading = false;
    STATE.error = false;
    STATE.railData = {};
    STATE.railCounts = {};
    renderChrome();
    renderBrowseLoading();
    renderRailsLoading();
    renderCats();
    loadBrowse(true);
    loadRails();
    loadCats(true);
  }

  // ── category tiles ─────────────────────────────────────────────────
  async function mapLimit(list, limit, fn) {
    var out = new Array(list.length);
    var next = 0;
    async function worker() {
      while (next < list.length) {
        var i = next++;
        out[i] = await fn(list[i], i);
      }
    }
    var workers = [];
    for (var i = 0; i < Math.min(limit, list.length); i++) workers.push(worker());
    await Promise.all(workers);
    return out;
  }
  function pickArt(raws) {
    var first = "";
    var list = raws || [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (!r) continue;
      var art = r.back || r.img || "";
      if (!art) continue;
      if (!first) first = art;
      if (!USED_ART[art]) {
        USED_ART[art] = 1;
        return art;
      }
    }
    if (first) {
      USED_ART[first] = 1;
      return first;
    }
    return "";
  }
  // Counts change rarely: keep them in memory (STATE.cats) and sessionStorage,
  // and never let them delay the first grid paint (19 roundtrips otherwise).
  var CATS_CACHE_KEY = "vw_movielib_cats_v1";
  var CATS_CACHE_TTL = 30 * 60 * 1000;
  var catsTimer = 0;
  function readCatsCache(type) {
    try {
      var all = JSON.parse(sessionStorage.getItem(CATS_CACHE_KEY) || "null");
      var e = all && all[type];
      if (e && Array.isArray(e.list) && Date.now() - e.ts < CATS_CACHE_TTL) return e.list;
    } catch (_) {}
    return null;
  }
  function saveCatsCache(type, list) {
    try {
      var all = null;
      try { all = JSON.parse(sessionStorage.getItem(CATS_CACHE_KEY) || "{}"); } catch (_) {}
      if (!all || typeof all !== "object") all = {};
      all[type] = { ts: Date.now(), list: list };
      sessionStorage.setItem(CATS_CACHE_KEY, JSON.stringify(all));
    } catch (_) {}
  }
  function scheduleCats() {
    var type = STATE.type;
    if (catsTimer || STATE.cats[type] || STATE.catLoading[type]) return;
    catsTimer = setTimeout(function () {
      catsTimer = 0;
      loadCats();
    }, 500);
  }
  function primeCats() {
    var type = STATE.type;
    if (!STATE.cats[type]) {
      var cached = readCatsCache(type);
      if (cached) STATE.cats[type] = cached;
    }
    renderCats();
    if (!STATE.cats[type]) scheduleCats();
  }
  function loadCats(force) {
    var type = STATE.type;
    if (STATE.cats[type] && !force) { renderCats(); return; }
    if (STATE.catLoading[type]) return;
    if (!force) {
      var cached = readCatsCache(type);
      if (cached) { STATE.cats[type] = cached; renderCats(); return; }
    }
    STATE.catLoading[type] = true;
    var gen = ++STATE.catGen;
    renderCats();
    mapLimit(GENRES[type], CAT_CONCURRENCY, async function (name) {
      var p = await libPageRetry(1, "popular", name, 20);
      var items = (p && p.items) || [];
      var count = null;
      if (p) {
        count = Number(p.total) || items.length;
        // TMDB 200 with nothing loaded and no total is a failure, not "0 titles".
        if (!items.length && !count) count = null;
      }
      return { name: name, count: count, art: pickArt(items) };
    }).then(function (list) {
      STATE.catLoading[type] = false;
      if (gen !== STATE.catGen) return;
      STATE.cats[type] = list;
      // Don't cache incomplete lists (a failed fetch shows "Count unavailable").
      if (!list.some(function (c) { return c.count == null; })) saveCatsCache(type, list);
      if (pageOpen && STATE.type === type) renderCats();
    }).catch(function () {
      STATE.catLoading[type] = false;
      if (gen !== STATE.catGen) return;
      // Keep the section usable: every tile shows "Count unavailable" and the
      // failed result is not cached, so a later open can retry.
      STATE.cats[type] = GENRES[type].map(function (name) {
        return { name: name, count: null, art: null };
      });
      if (pageOpen && STATE.type === type) renderCats();
    });
  }
  // TMDB reports 20001 total_results for every large result set (verified: the
  // cap, not a real count). Show a lower bound there and never turn a failed
  // fetch into "0 titles".
  function catCountLabel(count) {
    if (count == null) return "Count unavailable";
    if (count >= 20000) return "20,000+ titles";
    if (count <= 0) return "No titles";
    return count.toLocaleString() + " titles";
  }
  function renderCats() {
    var box = $("mlCats");
    if (!box) return;
    clear(box);
    var list = STATE.cats[STATE.type];
    if (!list) {
      for (var i = 0; i < 6; i++) {
        var sk = h("button", "al-cat ml-cat-loading");
        sk.type = "button";
        sk.setAttribute("aria-hidden", "true");
        box.appendChild(sk);
      }
      return;
    }
    list.forEach(function (cat) {
      var card = h("button", "al-cat ml-cat");
      card.type = "button";
      card.title = cat.name + " · " + catCountLabel(cat.count);
      if (cat.art) {
        var img = new Image();
        img.loading = "lazy"; // before src: fetching starts on assignment
        img.decoding = "async";
        img.src = cat.art;
        img.alt = "";
        card.appendChild(img);
      }
      card.appendChild(h("span", "al-cat-shade"));
      var content = h("span", "al-cat-content");
      content.appendChild(h("span", "al-cat-name", cat.name));
      content.appendChild(h("span", "al-cat-count", catCountLabel(cat.count)));
      card.appendChild(content);
      card.addEventListener("click", function () {
        STATE.genres = [cat.name];
        refresh();
        var sec = document.querySelector(".ml-browse");
        if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      box.appendChild(card);
    });
  }

  // ── rails ──────────────────────────────────────────────────────────
  function gridCardWidth() {
    var grid = $("mlGrid");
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
    var w = width || ($("mlRails") && $("mlRails").clientWidth) || 1200;
    return Math.max(1, Math.floor((w + RAIL_GAP) / (cardW + RAIL_GAP)));
  }
  function renderRailsLoading() {
    var box = $("mlRails");
    if (!box) return;
    clear(box);
    for (var r = 0; r < 2; r++) {
      var sec = h("section", "al-section al-rail-section");
      sec.appendChild(h("div", "al-section-head")).appendChild(h("h2", "al-section-title", "Loading"));
      var rail = h("div", "al-rail ml-rail-skeleton");
      for (var i = 0; i < 6; i++) rail.appendChild(h("div", "al-skeleton ml-rail-skel-card"));
      sec.appendChild(rail);
      box.appendChild(sec);
    }
  }
  async function loadRails() {
    var my = ++STATE.railGen;
    var genres = genresCsv();
    renderRailsLoading();
    var results = await Promise.all(RAILS.map(function (def) {
      return libPageRetry(1, def.key, genres, RAIL_PER);
    }));
    if (my !== STATE.railGen) return;
    if (results.some(function (r) { return r && r._stale; })) {
      STATE.cached = true;
      renderNotice();
    }
    STATE.railData = {};
    RAILS.forEach(function (def, i) {
      STATE.railData[def.key] = normaliseList(results[i] && results[i].items);
    });
    STATE.railCounts = {};
    renderRails();
  }
  function renderRails() {
    var box = $("mlRails");
    if (!box) return;
    clear(box);
    var g = gridCardWidth();
    RAILS.forEach(function (def) {
      var items = STATE.railData[def.key] || [];
      if (!items.length) return;
      var sec = h("section", "al-section al-rail-section");
      var head = h("div", "al-section-head");
      head.appendChild(h("h2", "al-section-title", def.title));
      sec.appendChild(head);
      var rail = h("div", "al-rail ml-rail" + (def.wide ? " ml-rail-wide" : ""));
      var cardW = def.wide
        ? Math.max(260, Math.min(360, Math.round((box.clientWidth || 1200) * 0.3)))
        : g.w;
      var cap = railCapacity(box.clientWidth, cardW);
      var count = STATE.railCounts[def.key] || cap;
      if (count > items.length) count = items.length;
      STATE.railCounts[def.key] = count;
      if (items.length > count) {
        var see = h("button", "al-see", "See more");
        see.type = "button";
        see.appendChild(icon("arrowRight", 14) || h("span"));
        see.addEventListener("click", function () {
          STATE.railCounts[def.key] = Math.min(items.length, count + cap);
          renderRails();
        });
        head.appendChild(see);
      }
      rail.style.setProperty("--al-card-w", cardW.toFixed(2) + "px");
      rail.classList.toggle("is-scroll", count > cap);
      var frag = document.createDocumentFragment();
      items.slice(0, count).forEach(function (it) {
        frag.appendChild(def.wide ? makeWideCard(it) : makePosterCard(it, true));
      });
      rail.appendChild(frag);
      sec.appendChild(rail);
      box.appendChild(sec);
    });
  }

  // ── cards ──────────────────────────────────────────────────────────
  function cardBase(it, classes) {
    var card = h("div", "poster al-poster ml-card" + (classes ? " " + classes : ""));
    card.tabIndex = 0;
    card.dataset.key = it.key;
    card.dataset.movie = it.key;
    card.dataset.cat = catFor(it);
    card.addEventListener("click", function () { openItem(it); });
    card.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openItem(it);
      }
    });
    ["pointerenter", "pointerdown"].forEach(function (ev) {
      card.addEventListener(ev, function () { mlPrefetch(it); }, { passive: true });
    });
    return card;
  }
  function mlPrefetch(it) {
    if (!it || !it.key || typeof window.vwPrefetchStreams !== "function") return;
    var m = /^(VDM|VDT)_(\d+)$/.exec(it.key);
    if (!m) return;
    window.vwPrefetchStreams(m[1] === "VDM"
      ? { tmdbId: Number(m[2]), kind: "movie" }
      : { tmdbId: Number(m[2]), kind: "tv", season: 1, episode: 1 });
  }
  function appendImg(card, src, cls) {
    if (!src) return;
    var img = new Image();
    img.loading = "lazy"; // before src: fetching starts on assignment
    img.decoding = "async";
    img.src = src;
    img.alt = "";
    if (cls) img.className = cls;
    card.appendChild(img);
  }
  function metaRow(it, wide) {
    var meta = h("div", "ml-card-meta");
    if (it.year) meta.appendChild(h("span", "ml-year", String(it.year)));
    var rt = ratingText(it.rating);
    if (rt) {
      var rate = h("span", "ml-rate");
      var star = icon("star", 11);
      if (star) rate.appendChild(star);
      rate.appendChild(h("span", null, rt));
      meta.appendChild(rate);
    }
    var genres = it.genres.slice(0, wide ? 3 : 2);
    if (genres.length) {
      var gbox = h("span", "ml-card-genres");
      genres.forEach(function (g) { gbox.appendChild(h("span", "ml-genre", g)); });
      meta.appendChild(gbox);
    }
    return meta;
  }
  function makePosterCard(it, railMode) {
    var card = cardBase(it, railMode ? "ml-rail-card" : "ml-browse-card");
    appendImg(card, it.img);
    card.appendChild(h("span", "badge al-card-badge ml-type-badge", isMovie(it) ? "MOVIE" : "SERIES"));
    var info = h("div", "ml-card-info");
    var p = h("p", "title ml-card-title");
    p.appendChild(h("span", "ml-card-title-text", it.title));
    info.appendChild(p);
    info.appendChild(metaRow(it, false));
    card.appendChild(info);
    if (window.vwlAttachButton) {
      try { window.vwlAttachButton(card); } catch (_) {}
    }
    return card;
  }
  function makeWideCard(it) {
    var card = cardBase(it, "ml-wide");
    appendImg(card, it.back || it.img, "ml-wide-img");
    card.appendChild(h("span", "ml-wide-scrim"));
    card.appendChild(h("span", "badge al-card-badge ml-type-badge", isMovie(it) ? "MOVIE" : "SERIES"));
    var info = h("div", "ml-wide-info");
    var p = h("p", "title ml-wide-title");
    p.appendChild(h("span", "ml-card-title-text", it.title));
    info.appendChild(p);
    info.appendChild(metaRow(it, true));
    card.appendChild(info);
    if (window.vwlAttachButton) {
      try { window.vwlAttachButton(card); } catch (_) {}
    }
    return card;
  }
  function makeRow(it) {
    var row = h("div", "al-row ml-row");
    row.tabIndex = 0;
    row.dataset.key = it.key;
    row.dataset.movie = it.key;
    row.dataset.cat = catFor(it);
    appendImg(row, it.img);
    var info = h("div", "al-row-info");
    info.appendChild(h("p", "al-row-title", it.title));
    var bits = [];
    if (it.year) bits.push(String(it.year));
    if (it.genres.length) bits.push(it.genres.slice(0, 3).join(" · "));
    if (bits.length) info.appendChild(h("span", "al-row-sub", bits.join(" · ")));
    row.appendChild(info);
    var rt = ratingText(it.rating);
    if (rt) row.appendChild(h("span", "al-row-rating", rt));
    row.addEventListener("click", function () { openItem(it); });
    row.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openItem(it);
      }
    });
    ["pointerenter", "pointerdown"].forEach(function (ev) {
      row.addEventListener(ev, function () { mlPrefetch(it); }, { passive: true });
    });
    return row;
  }

  function openItem(it) {
    if (!it) return;
    if (it.t === "tv") { playTv(it.id, it.title); return; }
    playMovie(it.id, it.title);
  }
  function playTv(id, title) {
    if (!id) {
      toast("This series isn't available yet");
      return Promise.resolve(false);
    }
    if (typeof window.vwBanditPlay !== "function") {
      toast("Player is still loading");
      return Promise.resolve(false);
    }
    return Promise.resolve().then(function () {
      return window.vwBanditPlay({
        tmdbId: Number(id), kind: "tv", season: 1, episode: 1, title: title || ""
      });
    }).then(function (ok) { return !!ok; }).catch(function () {
      toast("This series isn't available yet");
      return false;
    });
  }
  function titleForKey(key) {
    var lists = [STATE.items];
    Object.keys(STATE.railData).forEach(function (k) {
      if (STATE.railData[k]) lists.push(STATE.railData[k]);
    });
    for (var i = 0; i < lists.length; i++) {
      for (var j = 0; j < lists[i].length; j++) {
        if (lists[i][j] && lists[i][j].key === key) return lists[i][j].title || "";
      }
    }
    // Bare VD keys (deep link/watchlist/search) may not be in this page's
    // state but are already in content.js's mediaData after injection.
    var md = window.mediaData;
    var stores = [md && md.movies, md && md.shows];
    for (var s = 0; s < stores.length; s++) {
      var info = stores[s] && stores[s][key];
      if (info && info.title) return info.title;
    }
    return "";
  }
  function playMovie(id, title) {
    if (!id) return Promise.resolve(false);
    if (typeof window.vwBanditPlay !== "function") {
      toast("Player is still loading");
      return Promise.resolve(false);
    }
    return Promise.resolve(window.vwBanditPlay({
      tmdbId: Number(id), kind: "movie", title: title || ""
    })).then(function (ok) { return !!ok; }).catch(function () { return false; });
  }

  // ── browse grid ────────────────────────────────────────────────────
  function renderBrowseLoading() {
    var grid = $("mlGrid");
    if (!grid) return;
    clear(grid);
    grid.className = "al-grid ml-grid";
    for (var i = 0; i < 12; i++) grid.appendChild(h("div", "al-skeleton"));
    var count = $("mlBrowseCount");
    if (count) count.textContent = "Loading…";
    var empty = $("mlEmpty");
    if (empty) empty.hidden = true;
    hideFallback();
    var sentinel = $("mlSentinel");
    if (sentinel) sentinel.hidden = true;
  }
  function renderBrowse() {
    var grid = $("mlGrid");
    if (!grid) return;
    clear(grid);
    grid.className = STATE.view === "list" ? "al-list ml-grid" : "al-grid ml-grid";
    var frag = document.createDocumentFragment();
    STATE.items.forEach(function (it) {
      frag.appendChild(STATE.view === "list" ? makeRow(it) : makePosterCard(it, false));
    });
    grid.appendChild(frag);
    updateBrowseMeta();
  }
  function appendBrowse(items) {
    var grid = $("mlGrid");
    if (!grid) return;
    var frag = document.createDocumentFragment();
    items.forEach(function (it) {
      frag.appendChild(STATE.view === "list" ? makeRow(it) : makePosterCard(it, false));
    });
    grid.appendChild(frag);
    updateBrowseMeta();
  }
  function updateBrowseMeta() {
    var count = $("mlBrowseCount");
    if (count) count.textContent = STATE.total ? STATE.total.toLocaleString() + " titles" : "";
    var empty = $("mlEmpty");
    if (empty) empty.hidden = !(!STATE.loading && !STATE.error && STATE.total === 0 && STATE.ready);
    var sentinel = $("mlSentinel");
    if (sentinel) sentinel.hidden = !STATE.hasNext || STATE.error;
  }
  function hideFallback() {
    var f = $("mlFallback");
    if (f) f.hidden = true;
  }
  function renderBrowseError() {
    if (STATE.items.length) {
      toast("Could not load the next page");
      return;
    }
    var grid = $("mlGrid");
    if (grid) clear(grid);
    var count = $("mlBrowseCount");
    if (count) count.textContent = "Unavailable";
    var empty = $("mlEmpty");
    if (empty) empty.hidden = true;
    var f = $("mlFallback");
    if (f) f.hidden = false;
    var sentinel = $("mlSentinel");
    if (sentinel) sentinel.hidden = true;
  }
  // Last-resort local copy when the phone server never answered and no page
  // cache exists yet: reuse the recommendation pool the library already saved.
  function localPoolFallback() {
    try {
      var o = JSON.parse(localStorage.getItem("vw_recs_pool_v3") || "null");
      var p = o && o.p;
      if (!p) return [];
      var isTv = STATE.type === "shows";
      var rawList = Array.isArray(p[isTv ? "shows" : "movies"]) ? p[isTv ? "shows" : "movies"] : [];
      var want = STATE.genres.map(function (g) { return String(g || "").toLowerCase(); });
      var seen = Object.create(null);
      var items = [];
      rawList.forEach(function (raw) {
        if (!raw || !raw.title) return;
        if (want.length) {
          var gs = (Array.isArray(raw.genres) ? raw.genres : []).map(function (g) { return String(g || "").toLowerCase(); });
          for (var i = 0; i < want.length; i++) if (gs.indexOf(want[i]) < 0) return;
        }
        var id = raw.id;
        if (id == null) {
          var m = /^VD[MT]_(\d+)$/.exec(String(raw.key || ""));
          id = m ? Number(m[1]) : null;
        }
        var it = normalise({
          t: isTv ? "tv" : "movie",
          key: raw.key,
          id: id,
          title: raw.title,
          img: raw.img || raw.image || "",
          back: raw.banner || raw.back || "",
          year: raw.year || null,
          rating: raw.rating || 0,
          genres: Array.isArray(raw.genres) ? raw.genres : []
        });
        if (!it || seen[it.key]) return;
        seen[it.key] = 1;
        items.push(it);
      });
      if (STATE.sort === "top") {
        items.sort(function (a, b) { return (b.rating || 0) - (a.rating || 0); });
      } else if (STATE.sort === "newest" || STATE.sort === "upcoming") {
        items.sort(function (a, b) { return String(b.year || "").localeCompare(String(a.year || "")); });
      }
      return items.slice(0, 60);
    } catch (_) { return []; }
  }
  async function loadBrowse(reset) {
    if (STATE.loading) return;
    if (reset) {
      STATE.gen++;
      STATE.items = [];
      STATE.page = 0;
      STATE.total = 0;
      STATE.hasNext = false;
      STATE.error = false;
      renderBrowseLoading();
    }
    var my = STATE.gen;
    STATE.loading = true;
    var next = STATE.page + 1;
    var res = await libPageRetry(next, STATE.sort, genresCsv(), PAGE_PER);
    if (my !== STATE.gen) return;
    STATE.loading = false;
    if (!res) {
      if (reset && next === 1) {
        var local = localPoolFallback();
        if (local.length) {
          STATE.items = local;
          STATE.page = 1;
          STATE.total = local.length;
          STATE.hasNext = false;
          STATE.error = false;
          STATE.cached = true;
          renderNotice();
          renderBrowse();
          updateBrowseMeta();
          return;
        }
      }
      if (reset) STATE.cached = false;
      renderNotice();
      STATE.error = true;
      renderBrowseError();
      updateBrowseMeta();
      return;
    }
    STATE.cached = !!res._stale;
    renderNotice();
    var fresh = normaliseList(res.items);
    var seen = Object.create(null);
    STATE.items.forEach(function (it) { seen[it.key] = 1; });
    var add = fresh.filter(function (it) {
      if (seen[it.key]) return false;
      seen[it.key] = 1;
      return true;
    });
    STATE.page = next;
    STATE.total = Number(res.total) || STATE.items.length + add.length;
    STATE.hasNext = !!res.has_next;
    STATE.items = STATE.items.concat(add);
    STATE.error = false;
    hideFallback();
    if (reset) renderBrowse();
    else appendBrowse(add);
    updateBrowseMeta();
  }
  async function loadMoreGrid() {
    if (gridBusy || !pageOpen || STATE.loading || STATE.error) return;
    if (!STATE.hasNext) return;
    gridBusy = true;
    await loadBrowse(false);
    gridBusy = false;
  }
  function sentinelNear() {
    var s = $("mlSentinel");
    if (!pageOpen || !s || s.hidden) return false;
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
    if (observer) { scheduleGridCheck(); return; }
    var sentinel = $("mlSentinel");
    if (!sentinel || !window.IntersectionObserver) { scheduleGridCheck(); return; }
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

  // ── public API ─────────────────────────────────────────────────────
  window.movielibShow = showPage;
  window.movielibHide = hidePage;
  window.movielibOpenTitle = function (key, title) {
    var tv = /^VDT_(\d+)$/.exec(String(key || ""));
    if (tv) return playTv(Number(tv[1]), title || titleForKey(key));
    var movie = /^VDM_(\d+)$/.exec(String(key || ""));
    if (movie) return playMovie(Number(movie[1]), title || titleForKey(key));
    return false;
  };
  window.movielibState = function () {
    return {
      ready: STATE.ready,
      type: STATE.type,
      sort: STATE.sort,
      genres: STATE.genres.slice(),
      view: STATE.view,
      items: STATE.items.length,
      total: STATE.total,
      hasNext: STATE.hasNext,
      error: STATE.error,
      cached: !!STATE.cached,
      cards: document.querySelectorAll("#mlGrid .ml-card, #mlGrid .ml-row").length,
      categories: (STATE.cats[STATE.type] || []).length,
      rails: document.querySelectorAll("#mlRails .ml-rail").length
    };
  };

  // Home / watchlist / other rail buttons must hide this page; content.js
  // only calls movielibHide from renderList, and virohome.js predates the page.
  document.addEventListener("click", function (e) {
    if (!pageOpen) return;
    var rail = e.target && e.target.closest ? e.target.closest(".rail-item") : null;
    if (!rail) return;
    if (rail.dataset && rail.dataset.cat === "movies") return;
    hidePage();
  }, true);

  var resizeTid = 0;
  window.addEventListener("resize", function () {
    clearTimeout(resizeTid);
    resizeTid = setTimeout(function () {
      if (!pageOpen) return;
      STATE.railCounts = {};
      renderRails();
    }, 140);
  }, { passive: true });
})();
