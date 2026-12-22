/**
 * hover-info.js — Virowatch hover info cards (anime, movies, TV shows)
 *
 * Rest the pointer on a content card (native library, anikoto grid, vidnest
 * grids, search results, watchlist) and after a short delay a floating card
 * shows the banner/backdrop, description and genre tags.
 *
 * Sources:
 *  - Anime → public AniList GraphQL (no login). Genre chips run a tag
 *    search via window.vwTagSearch (content.js).
 *  - Movies / TV shows → TMDB through window.vidnestTmdb (vidnest-loader).
 *    TMDB genres aren't searchable tags here, so those chips are static.
 *
 * Cached a week in localStorage ("vw_ani_meta_v1"). Disabled on mobile /
 * touch — no pointer to hover with and no room for the card.
 */
(function () {
  "use strict";

  // ms the pointer must rest before the card shows (localStorage override) — halved for quicker feel
  var HOVER_DELAY = Number(localStorage.getItem("vw_hover_delay")) || 750;
  var CARD_W = 340;
  var META_KEY = "vw_ani_meta_v3"; // v3: detail card fields; v2: pre-fallback empty misses are ignored
  var META_TTL = 7 * 24 * 3600 * 1000;
  var META_MAX = 400; // prune oldest entries beyond this many titles
  var BACKDROP = "https://image.tmdb.org/t/p/w780";

  // Mobile / touch: no real hover and no space — stay out of the way.
  // TV mode (tv-nav.js) forwards focus moves as synthetic mouseovers, so
  // the cards stay alive there even though TVs report coarse/no-hover.
  function hoverUnavailable() {
    if (document.body.classList.contains("vw-tv")) return false;
    return (
      window.innerWidth <= 768 ||
      window.matchMedia("(hover: none), (pointer: coarse)").matches
    );
  }

  /* ── Metadata cache ─────────────────────────────────────────────── */
  var store = {};
  try {
    var o = JSON.parse(localStorage.getItem(META_KEY) || "null");
    if (o && o.d) store = o.d;
  } catch (_) {}

  function saveStore() {
    try {
      var keys = Object.keys(store);
      if (keys.length > META_MAX) {
        keys
          .sort(function (a, b) { return (store[a].t || 0) - (store[b].t || 0); })
          .slice(0, keys.length - META_MAX)
          .forEach(function (k) { delete store[k]; });
      }
      localStorage.setItem(META_KEY, JSON.stringify({ d: store }));
    } catch (_) {}
  }

  // Every fetcher resolves to this shape (or null on hard failure):
  // { t, src: "ani"|"tmdb", ti: title, de: description, ge: [genres], ba: art }
  function emptyMeta(src) {
    return { t: Date.now(), src: src, ti: "", de: "", ge: [], ba: "" };
  }

  var pending = {};
  function getMeta(key, fetcher) {
    var hit = store[key];
    if (hit && Date.now() - hit.t < META_TTL) return Promise.resolve(hit);
    if (pending[key]) return pending[key];
    pending[key] = fetcher().then(
      function (meta) {
        delete pending[key];
        var m = meta || emptyMeta("");
        // Total miss (AniList AND TMDB failed) — expire immediately so the
        // next hover retries instead of sitting on empty for a week.
        if (!m.ti && !m.de && !(m.ge || []).length && !m.ba) m.t = 0;
        store[key] = m;
        saveStore();
        return store[key];
      },
      function () {
        delete pending[key];
        return hit || null; // stale beats nothing; misses stay unrecorded
      },
    );
    return pending[key];
  }

  /* ── AniList (anime) ────────────────────────────────────────────── */
  function gql(query, variables) {
    return fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query: query, variables: variables }),
    }).then(function (r) { return r.json(); });
  }

  var ANI_FIELDS =
    "title{romaji english native} description(asHtml:false) genres bannerImage coverImage{extraLarge} " +
    "averageScore episodes status format seasonYear startDate{year month day} endDate{year month day} " +
    "studios(isMain:true){nodes{name}} " +
    "relations{edges{relationType node{id title{romaji english} coverImage{large}}}}";

  // AniList descriptions arrive as loose HTML — reduce to plain text
  // (strip tags first, then a <textarea> decodes the entities safely)
  function cleanDesc(raw) {
    var txt = (raw || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]*>/g, "")
      .replace(/\(Source:[^)]*\)\s*$/i, "");
    var ta = document.createElement("textarea");
    ta.innerHTML = txt;
    txt = ta.value;
    // collapse 1-2 extra spaces/tabs/newlines that make gaps look wide
    txt = txt.replace(/\u00A0/g, " ").replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n\n").replace(/\n/g, " ").replace(/ {2,}/g, " ").trim();
    txt = txt.replace(/\s{2,}/g, " ");
    return txt;
  }

  function metaFromAniList(m) {
    var meta = emptyMeta("ani");
    if (!m) return meta;
    meta.ti = (m.title && (m.title.english || m.title.romaji)) || "";
    meta.de = cleanDesc(m.description);
    meta.ge = m.genres || [];
    meta.ba =
      m.bannerImage || (m.coverImage && m.coverImage.extraLarge) || "";
    // Detail-card fields. Old cached entries don't have these; the renderer
    // hides anything that is missing.
    meta.romaji = (m.title && m.title.romaji) || "";
    meta.native = (m.title && m.title.native) || "";
    meta.cover = (m.coverImage && m.coverImage.extraLarge) || "";
    meta.avg = typeof m.averageScore === "number" ? m.averageScore : null;
    meta.eps = m.episodes || null;
    meta.status = m.status || "";
    meta.format = m.format || "";
    meta.year = m.seasonYear || (m.startDate && m.startDate.year) || null;
    meta.start = m.startDate || null;
    meta.end = m.endDate || null;
    meta.studios = ((m.studios && m.studios.nodes) || [])
      .map(function (s) { return s && s.name; })
      .filter(Boolean);
    meta.relations = ((m.relations && m.relations.edges) || [])
      .map(function (e) {
        var n = e && e.node;
        if (!n) return null;
        return {
          id: n.id,
          title: (n.title && (n.title.english || n.title.romaji)) || "",
          img: (n.coverImage && n.coverImage.large) || "",
          rel: e.relationType || "",
        };
      })
      .filter(function (r) { return r && r.title; });
    return meta;
  }

  // TMDB fallback for anime cards when AniList comes back empty or errors
  // (rate limits, no match, blocked network) — TV search, top hit details.
  function tmdbAnimeFallback(title) {
    if (!title) return Promise.resolve(emptyMeta("tmdb"));
    return tmdb("/search/tv", { query: title }).then(function (res) {
      var first = res && res.results && res.results[0];
      if (!first) return emptyMeta("tmdb");
      return tmdb("/tv/" + first.id, {}).then(function (d) {
        var meta = metaFromTmdb(d, true);
        return meta.ti ? meta : emptyMeta("tmdb");
      });
    }).catch(function () { return emptyMeta("tmdb"); });
  }

  function aniById(id, fallbackTitle) {
    return getMeta("id:" + id, function () {
      return gql(
        "query($id:Int){Media(id:$id,type:ANIME){" + ANI_FIELDS + "}}",
        { id: Number(id) },
      ).then(function (j) { return metaFromAniList(j && j.data && j.data.Media); }).then(
        function (meta) {
          if (meta && meta.ti) return meta;
          return tmdbAnimeFallback(fallbackTitle);
        },
        function () { return tmdbAnimeFallback(fallbackTitle); },
      );
    });
  }

  function aniByTitle(title) {
    return getMeta("q:" + title.toLowerCase(), function () {
      return gql(
        "query($q:String){Media(search:$q,type:ANIME){" + ANI_FIELDS + "}}",
        { q: title },
      ).then(function (j) { return metaFromAniList(j && j.data && j.data.Media); }).then(
        function (meta) {
          if (meta && meta.ti) return meta;
          return tmdbAnimeFallback(title);
        },
        function () { return tmdbAnimeFallback(title); },
      );
    });
  }

  /* ── TMDB (movies + TV shows) ───────────────────────────────────── */
  function tmdb(path, params) {
    return window.vidnestTmdb
      ? window.vidnestTmdb(path, params)
      : Promise.resolve(null);
  }

  function metaFromTmdb(d, tv) {
    var meta = emptyMeta("tmdb");
    if (!d) return meta;
    meta.ti = (tv ? d.name : d.title) || "";
    meta.de = (d.overview || "").replace(/\u00A0/g, " ").replace(/\s+/g, " ").trim();
    meta.ge = (d.genres || []).map(function (g) { return g.name; });
    meta.ba = d.backdrop_path
      ? BACKDROP + d.backdrop_path
      : d.poster_path
        ? BACKDROP + d.poster_path
        : "";
    meta.avg = typeof d.vote_average === "number" ? d.vote_average : null;
    return meta;
  }

  function tmdbById(id, tv) {
    return getMeta((tv ? "tt:" : "tm:") + id, function () {
      return tmdb((tv ? "/tv/" : "/movie/") + id, {}).then(function (d) {
        return metaFromTmdb(d, tv);
      });
    });
  }

  // Native entries only have a title — search TMDB, then pull the top
  // hit's details (the search payload has genre ids but not names)
  function tmdbByTitle(title, tv) {
    return getMeta((tv ? "tqt:" : "tqm:") + title.toLowerCase(), function () {
      return tmdb(tv ? "/search/tv" : "/search/movie", { query: title }).then(
        function (res) {
          var first = res && res.results && res.results[0];
          if (!first) return emptyMeta("tmdb");
          return tmdb((tv ? "/tv/" : "/movie/") + first.id, {}).then(
            function (d) { return metaFromTmdb(d, tv); },
          );
        },
      );
    });
  }

  /* ── Age rating ─────────────────────────────────────────────────────── */
  var ageCache = {};
  var AGE_PERSIST_KEY = "vw_age_persist_v1";
  var AGE_PERSIST_TTL = 30 * 24 * 3600 * 1000;
  var agePersist = null;
  function agePersistLoad() {
    if (agePersist) return agePersist;
    try { agePersist = JSON.parse(localStorage.getItem(AGE_PERSIST_KEY) || "{}") || {}; }
    catch (_) { agePersist = {}; }
    return agePersist;
  }
  function agePersistSave() {
    try {
      var map = agePersistLoad();
      var keys = Object.keys(map);
      if (keys.length > 400) {
        keys.sort(function (a, b) { return (map[a].t || 0) - (map[b].t || 0); })
          .slice(0, keys.length - 300).forEach(function (k) { delete map[k]; });
      }
      localStorage.setItem(AGE_PERSIST_KEY, JSON.stringify(map));
    } catch (_) {}
  }
  function agePersistGet(cacheKey) {
    var row = agePersistLoad()[cacheKey];
    if (!row || !row.r) return null;
    if (row.t && Date.now() - row.t > AGE_PERSIST_TTL) { delete agePersist[cacheKey]; return null; }
    return row.r;
  }
  function agePersistSet(cacheKey, rating) {
    var map = agePersistLoad();
    map[cacheKey] = { r: rating, t: Date.now() };
    agePersistSave();
  }
  function fetchAgeRating(kind, id, title) {
    var cacheKey = kind + ":" + (id || title || "");
    if (ageCache[cacheKey] != null) return Promise.resolve(ageCache[cacheKey]);
    var stored = agePersistGet(cacheKey);
    if (stored != null) {
      ageCache[cacheKey] = stored;
      return Promise.resolve(stored);
    }
    return fetchAgeRatingUncached(kind, id, title).then(function (r) {
      r = r || "";
      ageCache[cacheKey] = r;
      if (r) agePersistSet(cacheKey, r);
      return r;
    });
  }
  function fetchAgeRatingUncached(kind, id, title) {
    var cacheKey = kind + ":" + (id || title || "");
    // TMDB movies/TV with id
    if ((kind === "movie-id" || kind === "tv-id") && id && window.vidnestTmdb) {
      var isTv = kind === "tv-id";
      var path = isTv ? "/tv/" + id + "/content_ratings" : "/movie/" + id + "/release_dates";
      return window.vidnestTmdb(path, {}).then(function (d) {
        var rating = "";
        try {
          if (isTv) {
            var results = d && d.results;
            if (results && results.length) {
              var us = results.find(function (r) { return r.iso_3166_1 === "US"; }) || results[0];
              rating = us && us.rating ? us.rating : "";
            }
          } else {
            var results2 = d && d.results;
            if (results2 && results2.length) {
              var us2 = results2.find(function (r) { return r.iso_3166_1 === "US"; }) || results2[0];
              var rel = us2 && us2.release_dates && us2.release_dates[0];
              rating = rel && rel.certification ? rel.certification : "";
            }
          }
        } catch (_) {}
        if (!rating && d && d.rating) rating = d.rating;
        ageCache[cacheKey] = rating || "";
        return rating || "";
      }).catch(function () { ageCache[cacheKey] = ""; return ""; });
    }
    // Anime — try TMDB TV rating first for granularity, fallback to AniList isAdult
    if ((kind === "ani-id" || kind === "ani-q") && title) {
      var q2 = title;
      // try TMDB TV search for anime title
      if (window.vidnestTmdb) {
        return window.vidnestTmdb("/search/tv", { query: q2 }).then(function (r) {
          var first = r && r.results && r.results[0];
          if (first && first.id) {
            return fetchAgeRating("tv-id", String(first.id), "");
          }
          // fallback to AniList isAdult
          if (kind === "ani-id" && id) {
            return gql("query($id:Int){Media(id:$id,type:ANIME){isAdult}}", { id: Number(id) }).then(function (j) {
              var m = j && j.data && j.data.Media;
              var r2 = m && m.isAdult ? "18+" : "PG-13";
              ageCache[cacheKey] = r2;
              return r2;
            }).catch(function () { ageCache[cacheKey] = ""; return ""; });
          }
          if (q2) {
            return gql("query($q:String){Media(search:$q,type:ANIME){isAdult}}", { q: q2 }).then(function (j) {
              var m = j && j.data && j.data.Media;
              var r2 = m && m.isAdult ? "18+" : "PG-13";
              ageCache[cacheKey] = r2;
              return r2;
            }).catch(function () { ageCache[cacheKey] = ""; return ""; });
          }
          ageCache[cacheKey] = "PG-13";
          return "PG-13";
        }).catch(function () {
          // TMDB failed, fallback to AniList
          if (kind === "ani-id" && id) {
            return gql("query($id:Int){Media(id:$id,type:ANIME){isAdult}}", { id: Number(id) }).then(function (j) {
              var m = j && j.data && j.data.Media;
              var r2 = m && m.isAdult ? "18+" : "PG-13";
              ageCache[cacheKey] = r2;
              return r2;
            }).catch(function () { ageCache[cacheKey] = ""; return ""; });
          }
          ageCache[cacheKey] = "PG-13";
          return "PG-13";
        });
      }
      // no vidnestTmdb, use AniList
      if (kind === "ani-id" && id) {
        return gql("query($id:Int){Media(id:$id,type:ANIME){isAdult}}", { id: Number(id) }).then(function (j) {
          var m = j && j.data && j.data.Media;
          var r2 = m && m.isAdult ? "18+" : "PG-13";
          ageCache[cacheKey] = r2;
          return r2;
        }).catch(function () { ageCache[cacheKey] = ""; return ""; });
      }
      ageCache[cacheKey] = "PG-13";
      return Promise.resolve("PG-13");
    }
    // Fallback: try TMDB search for title
    if ((kind === "movie-q" || kind === "tv-q") && title && window.vidnestTmdb) {
      var tv2 = kind === "tv-q";
      return window.vidnestTmdb(tv2 ? "/search/tv" : "/search/movie", { query: title }).then(function (r) {
        var first = r && r.results && r.results[0];
        if (!first || !first.id) { ageCache[cacheKey] = ""; return ""; }
        return fetchAgeRating(tv2 ? "tv-id" : "movie-id", String(first.id), "");
      }).catch(function () { ageCache[cacheKey] = ""; return ""; });
    }
    return Promise.resolve("");
  }
  // Translate TV-MA/PG-13 etc. → +16/+13 for display
  function toPlus(raw) {
    if (!raw) return "";
    var s = String(raw).trim().toUpperCase();
    if (s[0] === "+") return s;
    if (s === "G" || s === "TV-G" || s === "TV-Y" || s === "TV-Y7") return "+0";
    if (s === "PG" || s === "TV-PG") return "+7";
    if (s === "PG-13" || s === "TV-14") return "+13";
    if (s === "R" || s === "TV-MA" || s === "NC-17") return "+16";
    if (s === "18+" || s === "X" || s === "NC-17") return "+18";
    if (/^\d+$/.test(s)) return "+" + s;
    return s;
  }
  window.vwAgeToPlus = toPlus;
  window.vwGetAgeRating = fetchAgeRating;
  window.vwAgeCache = ageCache;
  // Ensure every piece of content gets an age rating stored for randomizer
  var AGE_STORE_KEY = "vw_age_store_v1";
  var ageStore = {};
  try { ageStore = JSON.parse(localStorage.getItem(AGE_STORE_KEY) || "{}"); } catch (_) { ageStore = {}; }
  function saveAgeStore() { try { localStorage.setItem(AGE_STORE_KEY, JSON.stringify(ageStore)); } catch (_) {} }
  window.vwEnsureAge = function (key, kind, id, title) {
    if (!key || ageStore[key]) return Promise.resolve(ageStore[key]);
    return fetchAgeRating(kind, id, title).then(function (r) {
      if (r) { ageStore[key] = r; saveAgeStore(); }
      return r || "";
    });
  };
  window.vwAgeStore = ageStore;
  var card, bannerEl, titleEl, ageEl, scoreEl, tagsEl, descEl, moreBtn;
  var metaScoreTxt = "", metaAgeTxt = "";
  function renderMetaPill() {
    // Score + age share ONE pill ("6.7 · +13") — no star, no bold.
    var t = [metaScoreTxt, metaAgeTxt].filter(Boolean).join(" · ");
    scoreEl.textContent = t;
    scoreEl.style.display = t ? "" : "none";
  }
  function ensureCard() {
    if (card) return;
    injectDetailCSS();
    card = document.createElement("div");
    card.id = "vwHoverCard";
    card.innerHTML =
      '<div class="vwh-banner"></div>' +
      '<div class="vwh-body">' +
      '<div class="vwh-title-row" style="display:flex;align-items:center;gap:8px;margin-bottom:8px;"><div class="vwh-title" style="margin-bottom:0;flex:1;"></div><span class="vwh-meta-pill" style="display:none;"></span></div>' +
      '<div class="vwh-tags"></div>' +
      '<p class="vwh-desc"></p>' +
      '<button class="vwh-more" type="button">Read more</button>' +
      "</div>";
    document.body.appendChild(card);
    bannerEl = card.querySelector(".vwh-banner");
    titleEl = card.querySelector(".vwh-title");
    ageEl = card.querySelector(".vwh-meta-pill");
    scoreEl = ageEl;
    tagsEl = card.querySelector(".vwh-tags");
    descEl = card.querySelector(".vwh-desc");
    moreBtn = card.querySelector(".vwh-more");
    // Moving onto the card keeps it open (anime genre chips are clickable)
    card.addEventListener("mouseenter", function () { clearTimeout(hideTid); });
    card.addEventListener("mouseleave", hide);
  }

  var hoverTid = null;
  var hideTid = null;
  var activeEl = null;
  var token = 0; // invalidates in-flight shows after hide()

  function hide() {
    clearTimeout(hoverTid);
    token++;
    activeEl = null;
    if (card) card.classList.remove("vwh-show");
  }
  window.vwHoverHide = hide;

  function position(anchor) {
    var r = anchor.getBoundingClientRect();
    var h = card.offsetHeight || 320;
    var x = r.right + 14;
    if (x + CARD_W > window.innerWidth - 8) x = r.left - CARD_W - 14;
    if (x < 8) x = Math.min(window.innerWidth - CARD_W - 8, Math.max(8, r.left));
    var y = Math.max(8, Math.min(r.top, window.innerHeight - h - 8));
    card.style.left = x + "px";
    card.style.top = y + "px";
  }

  function show(el, meta) {
    // Never two popups at once: the watchlist status menu owns the screen.
    var wlMenu = document.getElementById("wlStatusMenu");
    if (wlMenu && wlMenu.classList.contains("open")) return;
    ensureCard();
    titleEl.textContent = meta.ti || titleOf(el);
    var score = 0;
    if (meta.src === "ani" && meta.avg) score = Number(meta.avg) / 10;
    else if (meta.src === "tmdb" && meta.avg) score = Number(meta.avg);
    metaScoreTxt = score > 0 ? score.toFixed(1) : "";
    metaAgeTxt = "";
    renderMetaPill();
    (function () {
      var k = kindOf(el);
      var id = null;
      if (k === "movie-id" || k === "tv-id") { try { id = el.dataset.movie.slice(4); } catch (_) {} }
      else if (k === "ani-id") id = el.dataset.aniListId;
      var t = meta.ti || titleOf(el);
      fetchAgeRating(k, id, t).then(function (r) {
        var p = toPlus(r);
        if (p) { metaAgeTxt = p; renderMetaPill(); position(el); }
      });
    })();
    bannerEl.style.backgroundImage = meta.ba ? 'url("' + meta.ba + '")' : "";
    tagsEl.innerHTML = "";
    // Old cache entries predate `src` — they were all anime
    var searchableTags = meta.src !== "tmdb";
    (meta.ge || []).slice(0, 6).forEach(function (g) {
      var chip;
      if (searchableTags) {
        chip = document.createElement("button");
        chip.type = "button";
        chip.addEventListener("click", function (ev) {
          ev.stopPropagation();
          hide();
          if (window.vwTagSearch) window.vwTagSearch(g);
        });
      } else {
        chip = document.createElement("span");
        chip.className = "vwh-tag--static";
      }
      chip.classList.add("vwh-tag");
      chip.textContent = g;
      tagsEl.appendChild(chip);
    });
    tagsEl.style.display = meta.ge && meta.ge.length ? "" : "none";
    descEl.textContent = meta.de || "No description available yet.";
    // white Read more at the cut-off — always show when there is a real description
    var needsMore = meta.de && meta.de.length > 120;
    moreBtn.style.display = needsMore ? "" : "none";
    if (needsMore) {
      moreBtn._meta = meta;
      moreBtn._el = el;
      moreBtn.onclick = function (ev) {
        ev.stopPropagation();
        hide();
        openDetail(moreBtn._el, moreBtn._meta);
      };
    }
    card.style.width = CARD_W + "px";
    card.classList.add("vwh-show");
    position(el);
  }

  /* ── Detail popup (Read more) ───────────────────────────────────── */
  var detailOverlay = null;
  function injectDetailCSS() {
    if (document.getElementById("vwDetailCSS")) return;
    var s = document.createElement("style");
    s.id = "vwDetailCSS";
    s.textContent = `
      .vwh-more{margin-top:10px !important;padding:7px 16px !important;border-radius:99px !important;background:#fff !important;color:#000 !important;font-family:"Kanit",sans-serif !important;font-size:.78rem !important;font-weight:600 !important;border:none !important;cursor:pointer !important;box-shadow:0 2px 10px rgba(0,0,0,.25) !important;display:inline-block !important;}
      .vwh-more:hover{background:#eaeaea !important;}
      .vw-age-badge{position:absolute;top:6px;left:6px;background:rgba(0,0,0,.82);color:#fff;font-family:"Kanit",sans-serif;font-size:.58rem;font-weight:700;letter-spacing:.04em;padding:2px 6px;border-radius:6px;z-index:3;pointer-events:none;backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);border:1px solid rgba(255,255,255,.14);}
      .movie-item, .ani-card, .vidnest-card, .poster{position:relative;}
      #vwDetailOverlay.vws-overlay{ z-index: 10060; }
      .vw-detail-modal{ width: 70vw; max-width: 70vw; max-height: 70vh; overflow-y:auto; overflow-x:hidden; display:block; background:#141417; border-radius:14px; position:relative; }
      .vw-detail-banner{ height: 280px; background-size: cover; background-position: center 30%; background-color: #101013; flex-shrink:0; border-radius:14px 14px 0 0; position:relative; z-index:0; }
      .vw-detail-close{ position:sticky; top:10px; float:right; margin:10px 10px -32px 0; width:32px; height:32px; border-radius:50%; background:rgba(0,0,0,.55); color:#fff; border:1px solid rgba(255,255,255,.15); font-size:1.2rem; line-height:1; cursor:pointer; backdrop-filter:blur(4px); z-index:4; display:flex; align-items:center; justify-content:center; }
      .vw-detail-body{ display:flex; gap:20px; padding:0 20px 20px; overflow:visible; background:transparent; position:relative; z-index:1; }
      .vw-detail-poster{ width:160px; height:230px; object-fit:cover; border-radius:12px; flex-shrink:0; background:#1a1a1a; margin-top:-80px; border:3px solid #141417; box-shadow:0 12px 32px rgba(0,0,0,.5); position:relative; z-index:2; }
      .vw-detail-info{ flex:1; min-width:0; padding-top:4px; }
      .vw-detail-title{ font-family:"Kanit",sans-serif; font-size:1.45rem; font-weight:700; color:#fff; line-height:1.25; margin-bottom:8px; }
      .vwh-age, .vwh-score, .vw-detail-age{ padding:2px 8px; border-radius:6px; background:rgba(255,255,255,.12); border:1px solid rgba(255,255,255,.18); color:#fff; font-size:.68rem; font-weight:700; letter-spacing:.03em; white-space:nowrap; }
      .vwh-meta-pill{ padding:3px 10px; border-radius:999px; background:rgba(255,255,255,.10); border:1px solid rgba(255,255,255,.16); color:rgba(255,255,255,.88); font-size:.72rem; font-weight:500; letter-spacing:.02em; white-space:nowrap; }
      .vw-detail-age{ font-size:.75rem; padding:3px 10px; }
      .vw-detail-meta{ font-size:.78rem; color:rgba(255,255,255,.55); margin-bottom:10px; }
      .vw-detail-tags{ display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; }
      .vw-detail-tag{ padding:4px 12px; border-radius:99px; background:#fff !important; color:#000 !important; font-family:"Kanit",sans-serif; font-size:.72rem; font-weight:400; border:none; cursor:pointer; }
      .vw-detail-tag:hover{ background:#eaeaea !important; }
      .vw-detail-desc{ font-size:.85rem; line-height:1.6; color:rgba(255,255,255,.78); white-space:pre-wrap; word-spacing:normal !important; letter-spacing:normal !important; word-break:break-word; }
      .vw-detail-cast{ margin-top:12px; font-size:.8rem; line-height:1.5; color:rgba(255,255,255,.65); }
      .vwh-desc{ word-spacing:normal !important; letter-spacing:normal !important; white-space:normal !important; }
      .vw-detail-cast b{ color:#fff; }
      @media(max-width:480px){ .vw-detail-body{ flex-direction:column; align-items:center; text-align:center; padding:0 16px 16px; } .vw-detail-poster{ width:140px; height:200px; margin-top:-50px; } .vw-detail-banner{ height: 200px; } .vw-detail-info{ width:100%; padding-top:8px; } }
      .vw-detail-rate{ display:flex; align-items:center; gap:12px; margin:2px 0 12px; }
      .vw-rate-label{ font-family:"Kanit",sans-serif; font-size:.78rem; color:var(--vw-muted,rgba(255,255,255,.6)); min-width:104px; }
      .vw-rate-stars{ position:relative; display:inline-block; line-height:1; cursor:pointer; }
      .vw-rate-base{ color:rgba(255,255,255,.22); font-size:1.6rem; letter-spacing:3px; }
      .vw-rate-fill{ position:absolute; left:0; top:0; overflow:hidden; white-space:nowrap; width:0; color:#fff; font-size:1.6rem; letter-spacing:3px; transition:width .16s ease; pointer-events:none; text-shadow:0 0 12px rgba(255,255,255,.35); }
      .vw-rate-hit{ position:absolute; inset:0; display:flex; }
      .vw-rate-hit button{ flex:1; background:none; border:none; padding:0; margin:0; cursor:pointer; transition:transform .12s ease; }
      .vw-rate-hit button:hover{ transform:scale(1.3); }
      .vw-rate-stars.pop .vw-rate-fill{ animation:vw-rate-pop .3s ease; }
      @keyframes vw-rate-pop{ 40%{ transform:scale(1.12); } 100%{ transform:scale(1); } }
    `;
    document.head.appendChild(s);

    // Phase 4 detail-card layout: flat solid panels, no glass/blur.
    if (document.getElementById("vwDetailCSS2")) return;
    var s2 = document.createElement("style");
    s2.id = "vwDetailCSS2";
    s2.textContent = `
      #vwDetailOverlay.vws-overlay{ background:rgba(0,0,0,.72); backdrop-filter:none !important; -webkit-backdrop-filter:none !important; }
      #vwDetailOverlay .vws-modal.vwd-modal{ width:min(70vw,1100px); max-width:1100px; max-height:86vh; display:block; overflow-y:auto; overflow-x:hidden; background:#141417; border:1px solid rgba(255,255,255,.1); border-radius:14px; padding:0; font-family:"Kanit",sans-serif; color:#fff; position:relative; }
      .vwd-banner{ height:320px; background-size:cover; background-position:center 25%; background-color:#0f0f11; position:relative; border-radius:14px 14px 0 0; }
      .vwd-banner::after{ content:""; position:absolute; inset:0; pointer-events:none; background:linear-gradient(180deg,rgba(20,20,23,.04) 0%,rgba(20,20,23,.32) 45%,rgba(20,20,23,.9) 86%,#141417 100%); }
      .vwd-close{ position:absolute; top:14px; right:14px; width:36px; height:36px; border-radius:50%; background:#141417; border:1px solid rgba(255,255,255,.2); color:#fff; font-size:1.35rem; line-height:1; display:flex; align-items:center; justify-content:center; cursor:pointer; z-index:7; }
      .vwd-close:hover{ background:#1e1e22; }
      .vwd-body{ display:grid; grid-template-columns:190px minmax(0,1fr) 250px; gap:24px; padding:0 26px; margin-top:-112px; position:relative; z-index:2; }
      .vwd-poster{ width:190px; height:270px; object-fit:cover; border-radius:12px; border:1px solid rgba(255,255,255,.14); background:#1a1a1d; box-shadow:0 16px 36px rgba(0,0,0,.55); display:block; }
      .vwd-main{ min-width:0; padding-top:2px; }
      .vwd-badges{ display:flex; flex-wrap:wrap; gap:8px; margin-bottom:10px; }
      .vwd-badge{ display:inline-flex; align-items:center; height:24px; padding:0 10px; border:1px solid rgba(255,255,255,.22); border-radius:6px; background:rgba(10,10,12,.45); color:rgba(255,255,255,.9); font-size:.66rem; font-weight:600; letter-spacing:.05em; text-transform:uppercase; white-space:nowrap; }
      .vwd-title{ font-family:"Kanit",sans-serif; font-size:2.05rem; font-weight:700; line-height:1.15; margin:0 0 6px; color:#fff; }
      .vwd-sub{ font-size:.86rem; color:rgba(255,255,255,.6); margin-bottom:10px; }
      .vwd-rating{ display:flex; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:10px; font-size:.82rem; color:rgba(255,255,255,.8); }
      .vwd-star{ color:#f5c518; font-size:1rem; line-height:1; }
      .vwd-score b{ color:#fff; font-weight:700; }
      .vwd-tags{ display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; }
      .vwd-tag{ padding:4px 12px; border-radius:99px; background:#fff; color:#000; font-family:"Kanit",sans-serif; font-size:.72rem; font-weight:400; border:none; cursor:pointer; }
      .vwd-tag:hover{ background:#e6e6e6; }
      .vwd-desc{ font-size:.86rem; line-height:1.62; color:rgba(255,255,255,.78); white-space:pre-wrap; word-break:break-word; margin:0; }
      .vwd-desc.clamped{ display:-webkit-box; -webkit-line-clamp:4; -webkit-box-orient:vertical; overflow:hidden; }
      .vwd-read{ background:none; border:none; color:#fff; font-family:"Kanit",sans-serif; font-size:.78rem; font-weight:600; padding:4px 0 0; cursor:pointer; text-decoration:underline; text-underline-offset:3px; }
      .vwd-actions{ display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:16px; }
      .vwd-btn{ display:inline-flex; align-items:center; gap:8px; height:40px; padding:0 12px; border-radius:99px; border:1px solid transparent; font-family:"Kanit",sans-serif; font-size:.82rem; font-weight:400; cursor:pointer; white-space:nowrap; }
      .vwd-btn svg{ width:16px; height:16px; }
      .vwd-btn--primary{ background:#fff; color:#000; }
      .vwd-btn--primary:hover{ background:#e6e6e6; }
      .vwd-btn--ghost{ background:transparent; color:#fff; border-color:rgba(255,255,255,.28); }
      .vwd-btn--ghost:hover{ background:rgba(255,255,255,.08); }
      .vwd-btn--ghost.vwd-in{ background:#fff; color:#000; border-color:#fff; }
      .vwd-cast{ margin-top:14px; font-size:.78rem; line-height:1.5; color:rgba(255,255,255,.6); }
      .vwd-cast b{ color:#fff; font-weight:600; }
      .vwd-side{ margin-top:112px; background:#17171a; border:1px solid rgba(255,255,255,.09); border-radius:12px; padding:14px 16px 4px; align-self:start; }
      .vwd-side h4{ margin:0 0 4px; font-size:.8rem; font-weight:600; color:#fff; }
      .vwd-row{ display:flex; gap:10px; align-items:flex-start; padding:10px 0; border-top:1px solid rgba(255,255,255,.06); }
      .vwd-row:first-child{ border-top:0; }
      .vwd-row svg{ width:18px; height:18px; flex-shrink:0; color:rgba(255,255,255,.55); margin-top:2px; }
      .vwd-row-label{ font-size:.66rem; letter-spacing:.03em; color:rgba(255,255,255,.45); }
      .vwd-row-val{ font-size:.8rem; color:#fff; line-height:1.35; word-break:break-word; }
      .vwd-related{ padding:18px 26px 24px; border-top:1px solid rgba(255,255,255,.08); margin-top:18px; }
      .vwd-rel-head{ display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:12px; }
      .vwd-rel-head h4{ margin:0; font-size:.92rem; font-weight:600; color:#fff; }
      .vwd-rel-arrow{ width:32px; height:32px; border-radius:50%; border:1px solid rgba(255,255,255,.2); background:transparent; color:#fff; cursor:pointer; display:flex; align-items:center; justify-content:center; }
      .vwd-rel-arrow:hover{ background:rgba(255,255,255,.08); }
      .vwd-rel-track{ display:flex; gap:12px; overflow-x:auto; scrollbar-width:none; padding-bottom:4px; }
      .vwd-rel-track::-webkit-scrollbar{ display:none; }
      .vwd-rel-card{ width:150px; flex-shrink:0; background:#17171a; border:1px solid rgba(255,255,255,.08); border-radius:10px; overflow:hidden; cursor:pointer; text-align:left; padding:0; }
      .vwd-rel-card img{ width:150px; height:84px; object-fit:cover; display:block; background:#1a1a1d; }
      .vwd-rel-card span{ display:block; padding:8px 10px; font-size:.72rem; line-height:1.35; color:#fff; }
      .vwd-rel-card:hover{ border-color:rgba(255,255,255,.22); }
      .vw-detail-rate{ display:flex; align-items:center; gap:12px; margin:14px 0 0; }
      .vw-rate-label{ font-family:"Kanit",sans-serif; font-size:.78rem; color:var(--vw-muted,rgba(255,255,255,.6)); min-width:104px; }
      .vw-rate-stars{ position:relative; display:inline-block; line-height:1; cursor:pointer; }
      .vw-rate-base{ color:rgba(255,255,255,.22); font-size:1.6rem; letter-spacing:3px; }
      .vw-rate-fill{ position:absolute; left:0; top:0; overflow:hidden; white-space:nowrap; width:0; color:#fff; font-size:1.6rem; letter-spacing:3px; transition:width .16s ease; pointer-events:none; text-shadow:0 0 12px rgba(255,255,255,.35); }
      .vw-rate-hit{ position:absolute; inset:0; display:flex; }
      .vw-rate-hit button{ flex:1; background:none; border:none; padding:0; margin:0; cursor:pointer; transition:transform .12s ease; }
      .vw-rate-hit button:hover{ transform:scale(1.3); }
      .vw-rate-stars.pop .vw-rate-fill{ animation:vw-rate-pop .3s ease; }
      @media(max-width:960px){ .vwd-body{ grid-template-columns:150px minmax(0,1fr); margin-top:-84px; padding:0 18px; } .vwd-poster{ width:150px; height:214px; } .vwd-side{ grid-column:1 / -1; margin-top:0; } .vwd-title{ font-size:1.6rem; } .vwd-banner{ height:250px; } }
      @media(max-width:640px){ .vwd-body{ grid-template-columns:1fr; } .vwd-poster{ display:none; } .vwd-banner{ height:190px; } .vwd-body{ margin-top:-40px; } }
    `;
    document.head.appendChild(s2);
  }
  function ensureDetail() {
    injectDetailCSS();
    if (detailOverlay) return;
    detailOverlay = document.createElement("div");
    detailOverlay.id = "vwDetailOverlay";
    detailOverlay.className = "vws-overlay";
    detailOverlay.setAttribute("aria-hidden", "true");
    detailOverlay.innerHTML =
      '<div class="vws-modal vwd-modal" role="dialog" aria-modal="true" aria-label="Details">' +
        '<div class="vwd-banner"></div>' +
        '<button type="button" class="vwd-close" aria-label="Close">×</button>' +
        '<div class="vwd-body">' +
          '<img class="vwd-poster" alt="" />' +
          '<div class="vwd-main">' +
            '<div class="vwd-badges"></div>' +
            '<h2 class="vwd-title"></h2>' +
            '<div class="vwd-sub"></div>' +
            '<div class="vwd-rating"></div>' +
            '<div class="vwd-tags"></div>' +
            '<p class="vwd-desc"></p>' +
            '<button type="button" class="vwd-read" hidden>Read more</button>' +
            '<div class="vwd-actions"></div>' +
            '<div class="vwd-cast"></div>' +
            '<div class="vw-detail-rate" style="display:none;"></div>' +
          '</div>' +
          '<aside class="vwd-side"><h4>More info</h4><div class="vwd-rows"></div></aside>' +
        '</div>' +
        '<div class="vwd-related" hidden>' +
          '<div class="vwd-rel-head"><h4>Related titles</h4><button type="button" class="vwd-rel-arrow" aria-label="Scroll related">→</button></div>' +
          '<div class="vwd-rel-track"></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(detailOverlay);
    detailOverlay.addEventListener("mousedown", function (e) { if (e.target === detailOverlay) closeDetail(); });
    detailOverlay.querySelector(".vwd-close").addEventListener("click", closeDetail);
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && detailOverlay.classList.contains("vws-open")) closeDetail(); });
  }
  function closeDetail() {
    if (!detailOverlay) return;
    detailOverlay.classList.remove("vws-open");
    detailOverlay.setAttribute("aria-hidden", "true");
  }
  /* ── Detail card helpers ─────────────────────────────────────────── */
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var ICO_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  var ICO_PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
  var ICO_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';
  var ICO_SHARE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="18" cy="5" r="2.6"/><circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="19" r="2.6"/><path d="M8.4 10.8l7.2-4.1M8.4 13.2l7.2 4.1"/></svg>';
  var ICO_STUDIO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5h8v2M3 12h18"/></svg>';
  var ICO_EPS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>';
  var ICO_CAL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 11h18"/></svg>';

  function detailToast(msg) {
    var t = document.getElementById("vwl-toast");
    if (!t) {
      t = document.createElement("div");
      t.id = "vwl-toast";
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.className = "vwl-show";
    clearTimeout(t._tid);
    t._tid = setTimeout(function () { t.className = ""; }, 2200);
  }

  function fmtParts(d) {
    if (!d || !d.year) return "";
    if (d.month && d.day) return MONTHS[d.month - 1] + " " + d.day + ", " + d.year;
    return String(d.year);
  }
  function fmtIso(s) {
    if (!s) return "";
    var p = String(s).split("-");
    if (p.length < 3) return String(s).slice(0, 4);
    var m = parseInt(p[1], 10);
    return (MONTHS[m - 1] || p[1]) + " " + parseInt(p[2], 10) + ", " + p[0];
  }
  function fmtRange(a, b) {
    if (!a && !b) return "";
    if (a && b && a !== b) return a + " – " + b;
    return a || b;
  }
  function fmtRuntime(min) {
    if (!min) return "";
    var h = Math.floor(min / 60), m = min % 60;
    return h ? h + "h " + (m ? m + "m" : "") : m + "m";
  }
  function aniStatus(s) {
    return { FINISHED: "Completed", RELEASING: "Airing", NOT_YET_RELEASED: "Upcoming", HIATUS: "Hiatus", CANCELLED: "Cancelled" }[s] || "";
  }
  function tmdbStatus(s) {
    return { "Returning Series": "Airing", Ended: "Completed", Released: "Released", Canceled: "Cancelled", "In Production": "In Production" }[s] || s || "";
  }
  function aniFormat(f) {
    return { TV: "TV", MOVIE: "Movie", OVA: "OVA", ONA: "ONA", SPECIAL: "Special", MUSIC: "Music" }[f] || "";
  }
  function addBadge(box, text) {
    if (!text) return null;
    var b = document.createElement("span");
    b.className = "vwd-badge";
    b.textContent = text;
    box.appendChild(b);
    return b;
  }
  function addSideRow(box, icon, label, value) {
    if (!value) return;
    var row = document.createElement("div");
    row.className = "vwd-row";
    var ic = document.createElement("div");
    ic.innerHTML = icon;
    if (ic.firstChild) row.appendChild(ic.firstChild);
    var txt = document.createElement("div");
    var lab = document.createElement("div");
    lab.className = "vwd-row-label";
    lab.textContent = label;
    var val = document.createElement("div");
    val.className = "vwd-row-val";
    val.textContent = value;
    txt.appendChild(lab);
    txt.appendChild(val);
    row.appendChild(txt);
    box.appendChild(row);
  }
  function cardIdentity(el, title, image) {
    // Anime cards can also carry data-movie (ANI_<AniList id>); the watchlist
    // button keys anime by data-ani-id, so prefer that to stay in sync.
    var aid = el.dataset.aniId || el.dataset.aniListId;
    if (aid) {
      return { key: "ANI_" + aid, cat: "anime", title: title, image: image, aniId: Number(aid) };
    }
    var mv = el.dataset.movie;
    if (mv) {
      return {
        key: mv,
        cat: el.dataset.cat || (mv.indexOf("VDT_") === 0 ? "shows" : "movies"),
        title: title,
        image: image,
      };
    }
    return null;
  }

  function openDetail(el, meta) {
    ensureDetail();
    var imgEl = el.querySelector("img");
    var posterSrc = (meta && meta.cover) || (imgEl && imgEl.src) || "";
    var bannerSrc = meta.ba || "";
    var title = meta.ti || titleOf(el) || "";
    var desc = meta.de || "No description available.";
    var kind = kindOf(el);
    var isAnime = kind === "ani-id" || kind === "ani-q";

    var dBanner = detailOverlay.querySelector(".vwd-banner");
    var dPoster = detailOverlay.querySelector(".vwd-poster");
    var dBadges = detailOverlay.querySelector(".vwd-badges");
    var dTitle = detailOverlay.querySelector(".vwd-title");
    var dSub = detailOverlay.querySelector(".vwd-sub");
    var dRating = detailOverlay.querySelector(".vwd-rating");
    var dTags = detailOverlay.querySelector(".vwd-tags");
    var dDesc = detailOverlay.querySelector(".vwd-desc");
    var dRead = detailOverlay.querySelector(".vwd-read");
    var dActions = detailOverlay.querySelector(".vwd-actions");
    var dCast = detailOverlay.querySelector(".vwd-cast");
    var dRate = detailOverlay.querySelector(".vw-detail-rate");
    var dRows = detailOverlay.querySelector(".vwd-rows");
    var dRelated = detailOverlay.querySelector(".vwd-related");
    var dTrack = detailOverlay.querySelector(".vwd-rel-track");
    var dArrow = detailOverlay.querySelector(".vwd-rel-arrow");

    dBadges.innerHTML = "";
    dRating.innerHTML = "";
    dTags.innerHTML = "";
    dActions.innerHTML = "";
    dCast.innerHTML = "";
    dRate.innerHTML = "";
    dRate.style.display = "none";
    dRows.innerHTML = "";
    dRelated.hidden = true;
    dTrack.innerHTML = "";
    dSub.textContent = "";
    dTitle.textContent = title;
    dBanner.style.backgroundImage = bannerSrc ? 'url("' + bannerSrc + '")' : "";
    dPoster.src = posterSrc;
    dPoster.style.display = posterSrc ? "" : "none";

    var ageBadge = document.createElement("span");
    ageBadge.className = "vwd-badge";
    ageBadge.style.display = "none";
    (function () {
      var id2 = null;
      if (kind === "movie-id" || kind === "tv-id") { try { id2 = el.dataset.movie.slice(4); } catch (_) {} }
      else if (kind === "ani-id") id2 = el.dataset.aniListId;
      fetchAgeRating(kind, id2, title).then(function (r) {
        var p = toPlus(r);
        if (p) { ageBadge.textContent = p; ageBadge.style.display = ""; }
      });
    })();

    function setScore(score) {
      dRating.innerHTML = "";
      var n = Number(score);
      if (!(n > 0)) {
        dRating.style.display = "none";
        dBadges.appendChild(ageBadge);
        return;
      }
      dRating.style.display = "";
      var sc = document.createElement("span");
      sc.className = "vwd-score";
      sc.textContent = n.toFixed(1) + "/10";
      dRating.appendChild(sc);
      dRating.appendChild(ageBadge);
    }
    var detailScore = 0;
    if (isAnime && meta.avg) detailScore = meta.avg / 10;
    else if (!isAnime && meta.avg) detailScore = Number(meta.avg);
    setScore(detailScore);

    // Badges: type / status / episodes (age lives in the rating row).
    var typeText = isAnime ? aniFormat(meta.format) : kind === "tv-id" || kind === "tv-q" ? "TV" : "Movie";
    addBadge(dBadges, typeText);
    addBadge(dBadges, isAnime ? aniStatus(meta.status) : "");
    if (isAnime && meta.eps) addBadge(dBadges, meta.eps + " eps");

    // Alternate/native title line.
    var alt = isAnime ? (meta.romaji && meta.romaji !== title ? meta.romaji : meta.native) : "";
    if (alt) dSub.textContent = alt;

    // Description with a clamp + Read more.
    dDesc.textContent = desc;
    dDesc.classList.toggle("clamped", desc.length > 240);
    dRead.hidden = !(desc.length > 240);
    dRead.textContent = "Read more";
    dRead.onclick = function () {
      var clamped = dDesc.classList.toggle("clamped");
      dRead.textContent = clamped ? "Read more" : "Show less";
    };

    // Genres — white pills, clickable to search.
    (meta.ge || []).forEach(function (g) {
      var pill = document.createElement("button");
      pill.type = "button";
      pill.className = "vwd-tag";
      pill.textContent = g;
      pill.addEventListener("click", function () {
        closeDetail();
        hide();
        if (window.vwTagSearch) window.vwTagSearch(g);
        else {
          var si = document.getElementById("searchInput");
          if (si) { si.value = g; si.dispatchEvent(new Event("input", { bubbles: true })); si.focus(); }
        }
      });
      dTags.appendChild(pill);
    });
    dTags.style.display = meta.ge && meta.ge.length ? "" : "none";

    // Sidebar rows from the AniList meta (old cached entries simply hide).
    if (isAnime) {
      addSideRow(dRows, ICO_STUDIO, "Studio", (meta.studios || []).slice(0, 2).join(", "));
      addSideRow(dRows, ICO_EPS, "Episodes", meta.eps ? meta.eps + " episodes" : "");
      addSideRow(dRows, ICO_CAL, "Aired", fmtRange(fmtParts(meta.start), fmtParts(meta.end)));
    }

    // Actions: watch now / watchlist / share.
    var identity = cardIdentity(el, title, posterSrc);
    var watchBtn = document.createElement("button");
    watchBtn.type = "button";
    watchBtn.className = "vwd-btn vwd-btn--primary";
    watchBtn.innerHTML = ICO_PLAY + "<span>Watch now</span>";
    watchBtn.addEventListener("click", function () {
      closeDetail();
      hide();
      if (window.vwAccount && typeof window.vwAccount.close === "function") {
        try { window.vwAccount.close(); } catch (_) {}
      }
      // Movies/TV with a real TMDB key go straight to the direct player.
      // Other surfaces keep their own click behaviour.
      if ((kind === "movie-id" || kind === "tv-id") &&
          typeof window.vwBanditPlay === "function") {
        var key = el.dataset.movie || "";
        var ctx = {
          tmdbId: Number(key.slice(4)),
          kind: kind === "tv-id" ? "tv" : "movie",
          season: 1,
          episode: 1,
          title: title,
        };
        try {
          var cw = JSON.parse(localStorage.getItem("vw_continue") || "[]");
          for (var ci = 0; ci < cw.length; ci++) {
            if (cw[ci] && cw[ci].mov === key) {
              if (ctx.kind === "tv") {
                ctx.season = parseInt(String(cw[ci].season || "S1").replace(/^S/, ""), 10) || 1;
                ctx.episode = (Number(cw[ci].ep) || 0) + 1;
              }
              break;
            }
          }
        } catch (_) {}
        Promise.resolve(window.vwBanditPlay(ctx)).catch(function () {});
        return;
      }
      el.click();
    });
    dActions.appendChild(watchBtn);

    if (identity && typeof window.vwlHas === "function" && typeof window.vwlToggle === "function") {
      var wlBtn = document.createElement("button");
      wlBtn.type = "button";
      wlBtn.className = "vwd-btn vwd-btn--ghost";
      function paintWl() {
        var has = window.vwlHas(identity.key);
        wlBtn.classList.toggle("vwd-in", has);
        wlBtn.innerHTML = (has ? ICO_CHECK : ICO_PLUS) + "<span>" + (has ? "In watchlist" : "Add to watchlist") + "</span>";
      }
      paintWl();
      wlBtn.addEventListener("click", function () {
        window.vwlToggle({
          key: identity.key,
          cat: identity.cat,
          title: identity.title,
          image: identity.image,
          aniId: identity.aniId,
        });
        paintWl();
        detailToast(window.vwlHas(identity.key) ? "Added to watchlist" : "Removed from watchlist");
      });
      dActions.appendChild(wlBtn);
    }

    var shareBtn = document.createElement("button");
    shareBtn.type = "button";
    shareBtn.className = "vwd-btn vwd-btn--ghost";
    shareBtn.title = "Share";
    shareBtn.setAttribute("aria-label", "Share");
    shareBtn.innerHTML = ICO_SHARE + "<span>Share</span>";
    shareBtn.addEventListener("click", function () {
      // Direct deeplink to this title (not the bare page URL): keep the
      // current page params, set ?play=<key> (+sk/ep for shows, mirroring
      // the Watch now resume lookup above).
      var url = (function () {
        try {
          var u = new URL(location.href);
          u.hash = "";
          if (identity && identity.key) {
            u.searchParams.set("play", identity.key);
            if (identity.cat === "shows") {
              var sk = "S1", ep = "1";
              try {
                var cw = JSON.parse(localStorage.getItem("vw_continue") || "[]");
                for (var ci = 0; ci < cw.length; ci++) {
                  if (cw[ci] && cw[ci].mov === identity.key) {
                    sk = String(cw[ci].season || "S1");
                    ep = String((Number(cw[ci].ep) || 0) + 1);
                    break;
                  }
                }
              } catch (_) {}
              u.searchParams.set("sk", sk);
              u.searchParams.set("ep", ep);
            }
          }
          return u.toString();
        } catch (_) { return location.href; }
      })();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(
          function () { detailToast("Link copied"); },
          function () { detailToast("Could not copy link"); },
        );
        return;
      }
      try {
        var ta = document.createElement("textarea");
        ta.value = url;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
        detailToast("Link copied");
      } catch (_) { detailToast("Could not copy link"); }
    });
    dActions.appendChild(shareBtn);

    function renderRelated(list, openFn) {
      dTrack.innerHTML = "";
      dRelated.hidden = !list.length;
      if (!list.length) return;
      list.slice(0, 12).forEach(function (it) {
        var cardEl = document.createElement("button");
        cardEl.type = "button";
        cardEl.className = "vwd-rel-card";
        cardEl.dataset.id = it.id != null ? String(it.id) : "";
        var im = document.createElement("img");
        im.loading = "lazy";
        im.alt = "";
        im.src = it.img || "";
        var sp = document.createElement("span");
        sp.textContent = it.title || "";
        cardEl.appendChild(im);
        cardEl.appendChild(sp);
        if (openFn) {
          cardEl.addEventListener("click", function () {
            var opened = openFn(it);
            if (opened === false) return; // not available in the library; keep the card open
            closeDetail();
            hide();
          });
        } else {
          cardEl.style.cursor = "default";
        }
        dTrack.appendChild(cardEl);
      });
      dArrow.onclick = function () { dTrack.scrollBy({ left: 620, behavior: "smooth" }); };
    }

    if (isAnime && (meta.relations || []).length) {
      var canOpenAni = typeof window.anikotoFindByAniList === "function" && typeof window.openAnikotoById === "function";
      renderRelated(meta.relations.map(function (r) {
        return { id: r.id, title: r.title, img: r.img };
      }), canOpenAni ? function (it) {
        var hit = window.anikotoFindByAniList(it.id);
        if (hit && hit.id != null) {
          window.openAnikotoById(hit.id);
          return true;
        }
        return false;
      } : null);
    }

    // Your star rating (same KazoQueue 1–10 ⇔ 5-star model).
    if (identity && typeof window.vwlGet === "function" && typeof window.vwlSetRating === "function") {
      dRate.style.display = "";
      var rk = { key: identity.key, cat: identity.cat };
      var item = { key: identity.key, cat: identity.cat, title: title, image: posterSrc, genres: meta.ge || [] };
      function current() {
        var list = window.vwlGet();
        for (var i = 0; i < list.length; i++) if (list[i].key === rk.key) return list[i].rating || 0;
        return 0;
      }
      var label = document.createElement("span");
      label.className = "vw-rate-label";
      var stars = document.createElement("div");
      stars.className = "vw-rate-stars";
      stars.setAttribute("role", "radiogroup");
      stars.setAttribute("aria-label", "Your rating");
      var base = document.createElement("div");
      base.className = "vw-rate-base";
      base.textContent = "★★★★★";
      base.setAttribute("aria-hidden", "true");
      var fill = document.createElement("div");
      fill.className = "vw-rate-fill";
      fill.textContent = "★★★★★";
      fill.setAttribute("aria-hidden", "true");
      var hit = document.createElement("div");
      hit.className = "vw-rate-hit";
      function show(v) {
        v = Math.round(v * 2) / 2;
        fill.style.width = (v / 5 * 100) + "%";
        label.textContent = v > 0 ? "Your rating: " + v : "Rate it";
      }
      show(current());
      for (var s = 0; s < 5; s++) {
        (function (idx) {
          var b = document.createElement("button");
          b.type = "button";
          b.setAttribute("aria-label", (idx + 1) + " star" + (idx ? "s" : ""));
          function valFrom(e) {
            var r = b.getBoundingClientRect();
            var x = (e.clientX != null ? e.clientX : r.left + r.width / 2) - r.left;
            return idx + (x >= r.width / 2 ? 1 : 0.5);
          }
          b.addEventListener("mousemove", function (e) { show(valFrom(e)); });
          b.addEventListener("click", function (e) {
            var v = valFrom(e);
            if (window.vwlHas && !window.vwlHas(rk.key) && window.vwlToggle) window.vwlToggle(item);
            if (v === current()) window.vwlSetRating(rk.key, 0, item);
            else window.vwlSetRating(rk.key, v, item);
            stars.classList.remove("pop");
            void stars.offsetWidth;
            stars.classList.add("pop");
            show(current());
          });
          hit.appendChild(b);
        })(s);
      }
      stars.addEventListener("mouseleave", function () { show(current()); });
      stars.appendChild(base);
      stars.appendChild(fill);
      stars.appendChild(hit);
      dRate.appendChild(label);
      dRate.appendChild(stars);
    }

    detailOverlay.classList.add("vws-open");
    detailOverlay.setAttribute("aria-hidden", "false");

    // ── TMDB detail (movies/TV) ─────────────────────────────────────
    function applyTmdbDetail(d, tv) {
      if (!d) return;
      if (d.backdrop_path) dBanner.style.backgroundImage = 'url("' + BACKDROP + d.backdrop_path + '")';
      if (d.poster_path) {
        dPoster.src = "https://image.tmdb.org/t/p/w342" + d.poster_path;
        dPoster.style.display = "";
      }
      if (d.vote_average) setScore(d.vote_average);
      var orig = d.original_title || d.original_name || "";
      if (orig && orig !== title) dSub.textContent = orig;
      addBadge(dBadges, tmdbStatus(d.status));
      var eps = d.number_of_episodes;
      if (eps) addBadge(dBadges, eps + " eps");
      else if (d.runtime) addBadge(dBadges, fmtRuntime(d.runtime));
      dRows.innerHTML = "";
      var studio = (d.production_companies || []).slice(0, 2).map(function (c) { return c.name; }).filter(Boolean).join(", ");
      addSideRow(dRows, ICO_STUDIO, "Studio", studio);
      addSideRow(dRows, ICO_EPS, "Episodes", eps ? eps + " episodes" : d.number_of_seasons ? d.number_of_seasons + " seasons" : "");
      addSideRow(dRows, ICO_CAL, "Aired", fmtRange(
        fmtIso(d.first_air_date || d.release_date),
        fmtIso(d.last_air_date),
      ));
      var credits = d.credits || d.aggregate_credits || null;
      if (credits && credits.cast && credits.cast.length) {
        var cast = credits.cast.slice(0, 8).map(function (c) { return c.name || c.original_name; }).filter(Boolean).join(", ");
        dCast.innerHTML = "";
        var cb = document.createElement("b");
        cb.textContent = "Cast: ";
        dCast.appendChild(cb);
        dCast.appendChild(document.createTextNode(cast));
      }
      var recs = ((d.recommendations && d.recommendations.results) || []).map(function (r) {
        return {
          id: r.id,
          title: r.title || r.name || "",
          img: r.backdrop_path ? BACKDROP + r.backdrop_path : r.poster_path ? "https://image.tmdb.org/t/p/w342" + r.poster_path : "",
        };
      }).filter(function (r) { return r.title && r.img; });
      if (recs.length) {
        var prefix = tv ? "VDT_" : "VDM_";
        renderRelated(recs, typeof window.openVidnestById === "function" ? function (it) {
          return window.openVidnestById(prefix + it.id);
        } : null);
      }
    }

    var tmdbId = null;
    var isTv = false;
    if (kind === "movie-id") { tmdbId = el.dataset.movie.slice(4); isTv = false; }
    else if (kind === "tv-id") { tmdbId = el.dataset.movie.slice(4); isTv = true; }

    if (tmdbId && window.vidnestTmdb) {
      var detailPath = (isTv ? "/tv/" : "/movie/") + tmdbId;
      window.vidnestTmdb(detailPath, {
        append_to_response: isTv ? "aggregate_credits,recommendations" : "credits,recommendations",
      }).then(function (d) {
        applyTmdbDetail(d, isTv);
      }).catch(function () {
        dCast.innerHTML = "";
      });
    } else if ((kind === "movie-q" || kind === "tv-q") && window.vidnestTmdb) {
      var tv = kind === "tv-q";
      var q = titleOf(el);
      if (q) {
        window.vidnestTmdb(tv ? "/search/tv" : "/search/movie", { query: q }).then(function (r) {
          var first = r && r.results && r.results[0];
          if (!first) return;
          var p = (tv ? "/tv/" : "/movie/") + first.id;
          return window.vidnestTmdb(p, {
            append_to_response: tv ? "aggregate_credits,recommendations" : "credits,recommendations",
          }).then(function (det) {
            applyTmdbDetail(det, tv);
          });
        }).catch(function () { dCast.innerHTML = ""; });
      }
    }
  }

  /* ── Which cards react, and where their data lives ──────────────── */
  var SELECTOR =
    ".movie-item, .ml-card, .ml-row, .poster[data-movie], " +
    "#anikoto-grid .ani-card, .vidnest-card";

  function titleOf(el) {
    var p = el.querySelector(
      "p, .title, .ml-card-title, .al-row-title, .vw-sr-lcard-title, .vw-sr-mcard-title",
    );
    if (p && p.textContent.trim()) return p.textContent.trim();
    var img = el.querySelector("img");
    return img && img.alt ? img.alt.trim() : "";
  }

  // "ani-id" | "ani-q" | "movie-id" | "tv-id" | "movie-q" | "tv-q" | null
  function kindOf(el) {
    if (el.dataset.aniListId) return "ani-id";
    if (el.classList.contains("ani-card") || el.dataset.aniId != null)
      return "ani-q"; // anikoto without a known AniList id → title search
    var key = el.dataset.movie || "";
    if (key === "PITSORT") return null; // live sports — no useful metadata
    if (key.indexOf("VDM_") === 0) return "movie-id";
    if (key.indexOf("VDT_") === 0) return "tv-id";
    var cat = el.dataset.cat;
    if (cat === "anime") return "ani-q";
    if (cat === "shows") return "tv-q";
    if (cat === "movies") return "movie-q";
    return null;
  }

  function metaFor(el) {
    var kind = kindOf(el);
    if (!kind) return Promise.resolve(null);
    if (kind === "ani-id") return aniById(el.dataset.aniListId, titleOf(el));
    if (kind === "movie-id")
      return tmdbById(el.dataset.movie.slice(4), false);
    if (kind === "tv-id") return tmdbById(el.dataset.movie.slice(4), true);
    var t = titleOf(el);
    if (!t) return Promise.resolve(null);
    if (kind === "ani-q") return aniByTitle(t);
    return tmdbByTitle(t, kind === "tv-q");
  }

  // inject early so first hover already has white button style
  try { injectDetailCSS(); } catch (_) {}
  // Attach age badge to any card (for grid display)
  function attachAgeBadge(el) {
    if (!el || el.querySelector(".vw-age-badge")) return;
    var k = kindOf(el);
    if (!k) return;
    var id = null;
    if (k === "movie-id" || k === "tv-id") { try { id = el.dataset.movie.slice(4); } catch (_) {} }
    else if (k === "ani-id") id = el.dataset.aniListId;
    var t = titleOf(el);
    var key = el.dataset.movie || el.dataset.aniId || t;
    if (!key) return;
    var cacheKey = el.dataset.movie ? el.dataset.movie : (el.dataset.aniId ? "ANI_" + el.dataset.aniId : t);
    // check store first
    if (ageStore[cacheKey]) {
      var b = document.createElement("span");
      b.className = "vw-age-badge";
      b.textContent = ageStore[cacheKey];
      el.appendChild(b);
      return;
    }
    fetchAgeRating(k, id, t).then(function (r) {
      if (!r || el.querySelector(".vw-age-badge")) return;
      ageStore[cacheKey] = r;
      saveAgeStore();
      var badge = document.createElement("span");
      badge.className = "vw-age-badge";
      badge.textContent = r;
      el.appendChild(badge);
    });
  }
  // Grid age badges disabled per user request — don't show under add-to-watchlist circle
  // keep hover/detail age only (small + big card)
  function observeAgeGrids() { return; }
  // if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", observeAgeGrids);
  // else observeAgeGrids();

  document.addEventListener("mouseover", function (e) {
    if (hoverUnavailable()) return;
    if (!e.target.closest) return;
    var el = e.target.closest(SELECTOR);
    if (!el) return;
    if (el === activeEl) {
      clearTimeout(hideTid);
      return;
    }
    if (!kindOf(el)) return;
    clearTimeout(hoverTid);
    clearTimeout(hideTid);
    activeEl = el;
    var myToken = ++token;
    var metaP = metaFor(el); // fetch right away…
    hoverTid = setTimeout(function () {
      // …show once the delay has passed AND the data is in
      metaP.then(function (meta) {
        if (myToken !== token || !meta) return;
        if (!meta.ti && !meta.de && !(meta.ge || []).length && !meta.ba) return;
        show(el, meta);
      });
    }, HOVER_DELAY);
  });

  document.addEventListener("mouseout", function (e) {
    if (!e.target.closest) return;
    var el = e.target.closest(SELECTOR);
    if (!el || el !== activeEl) return;
    var to = e.relatedTarget;
    if (to && (el.contains(to) || (card && card.contains(to)))) return;
    clearTimeout(hoverTid);
    hideTid = setTimeout(hide, 140);
  });

  // Anything that moves the page under the pointer kills the card
  window.addEventListener("scroll", hide, { passive: true, capture: true });
  window.addEventListener("wheel", hide, { passive: true, capture: true });
  document.addEventListener("mousedown", function (e) {
    if (card && card.contains(e.target)) return;
    hide();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") hide();
  });

  // Airing rows reuse this exact detail card. One extra export, no second UI.
  window.vwOpenAniDetail = function (aniListId, title, onPlay) {
    var el = document.createElement("div");
    el.className = "vidnest-card";
    el.dataset.aniListId = String(aniListId);
    var p = document.createElement("p");
    p.textContent = title || "";
    el.appendChild(p);
    el.addEventListener("click", function () {
      if (typeof onPlay === "function") onPlay();
    });
    return metaFor(el)
      .then(function (meta) {
        if (!meta) return false;
        openDetail(el, meta);
        return true;
      })
      .catch(function () { return false; });
  };

  // Movies / TV detail by key (VDM_<tmdb> / VDT_<tmdb>) — used by the
  // library randomizer to open the same detail card without a DOM card.
  window.vwOpenTmdbDetail = function (key, title) {
    var m = /^(VDM|VDT)_(\d+)$/.exec(String(key || ""));
    if (!m) return Promise.resolve(false);
    var el = document.createElement("div");
    el.className = "vidnest-card";
    el.dataset.movie = key;
    el.dataset.cat = m[1] === "VDT" ? "shows" : "movies";
    var p = document.createElement("p");
    p.textContent = title || "";
    el.appendChild(p);
    return metaFor(el)
      .then(function (meta) {
        if (!meta) return false;
        openDetail(el, meta);
        return true;
      })
      .catch(function () { return false; });
  };

  // Watchlist/profile cards carry local items ({key,cat,title,image}) rather
  // than library DOM; open the same detail modal and let its Watch button
  // invoke the caller's play handler.
  window.vwOpenWatchlistDetail = function (item, onPlay) {
    if (!item || !item.key) return Promise.resolve(false);
    var key = String(item.key);
    var el = document.createElement("div");
    el.className = "vidnest-card";
    el.style.display = "none";
    var img = document.createElement("img");
    img.alt = item.title || "";
    img.src = item.image || "";
    el.appendChild(img);
    var p = document.createElement("p");
    p.textContent = item.title || "";
    el.appendChild(p);
    if (/^VD[MT]_/.test(key)) {
      el.dataset.movie = key;
      el.dataset.cat = key.indexOf("VDT_") === 0 ? "shows" : "movies";
    } else {
      el.dataset.movie = key;
      el.dataset.cat = "anime";
    }
    el.addEventListener("click", function () {
      if (typeof onPlay === "function") onPlay();
    });
    return metaFor(el)
      .then(function (meta) {
        if (!meta) return false;
        openDetail(el, meta);
        return true;
      })
      .catch(function () { return false; });
  };
})();
