/**
 * airing.js — AniList airing schedule for the home live/upcoming panel
 *
 * Shows episodes that just aired (NEW badge) and the next ones about to
 * air, with times in the visitor's local timezone. Publishes items on
 * window.vwAiringItems + "vw-airing-updated"; virohome.js renders the
 * panel. The old bottom #airingStrip marquee is retired (panel replaces
 * it) — #airingStrip stays in the DOM only as the empty/hidden anchor.
 * Clicking an item opens the show via the anikoto catalog when mapped,
 * otherwise its AniList page.
 *
 * Data is cached in localStorage ("vw_airing", 10 min TTL) to stay well
 * under AniList's rate limit; badge times refresh in place every minute.
 */
(function () {
  "use strict";

  var API = "https://graphql.anilist.co";
  var LS_KEY = "vw_airing_v2"; // v2: items grew img + desc for the modal
  var CACHE_TTL = 10 * 60 * 1000; // refetch after 10 min
  var MODAL_MAX = 30;
  var LOOKBACK = 90 * 60; // include episodes aired in the last 90 min ("NEW")
  var MIN_POPULARITY = 3000; // drop titles nobody tracks

  var QUERY =
    "query($from:Int){Page(perPage:50){airingSchedules(airingAt_greater:$from,sort:TIME){" +
    "airingAt episode media{id isAdult popularity format description " +
    "coverImage{large} title{english romaji}}}}}";

  var items = []; // [{id,title,ep,airingAt,img,desc}]
  var strip; // #airingStrip anchor — kept empty/hidden, panel replaces the rail

  /* ── Data ─────────────────────────────────────────────────────── */
  function readCache() {
    try {
      var c = JSON.parse(localStorage.getItem(LS_KEY) || "null");
      if (c && c.t && Array.isArray(c.items)) return c;
    } catch (_) {}
    return null;
  }

  function fetchSchedule() {
    var from = Math.floor(Date.now() / 1000) - LOOKBACK;
    return fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query: QUERY, variables: { from: from } }),
    })
      .then(function (r) {
        if (!r.ok) throw new Error("AniList " + r.status);
        return r.json();
      })
      .then(function (j) {
        var raw =
          (j.data && j.data.Page && j.data.Page.airingSchedules) || [];
        var list = raw
          .filter(function (s) {
            var m = s.media;
            return (
              m &&
              !m.isAdult &&
              m.format !== "MUSIC" &&
              (m.popularity || 0) >= MIN_POPULARITY
            );
          })
          .slice(0, MODAL_MAX)
          .map(function (s) {
            return {
              id: s.media.id,
              title: s.media.title.english || s.media.title.romaji,
              ep: s.episode,
              airingAt: s.airingAt,
              img: (s.media.coverImage && s.media.coverImage.large) || "",
              desc: cleanDesc(s.media.description),
            };
          });
        try {
          localStorage.setItem(
            LS_KEY,
            JSON.stringify({ t: Date.now(), items: list }),
          );
        } catch (_) {}
        return list;
      });
  }

  // AniList descriptions arrive as loose HTML — flatten to one line of
  // plain text (strip tags, then a <textarea> decodes the entities safely)
  function cleanDesc(raw) {
    var txt = (raw || "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]*>/g, "")
      .replace(/\(Source:[^)]*\)\s*$/i, "");
    var ta = document.createElement("textarea");
    ta.innerHTML = txt;
    return ta.value.replace(/\s+/g, " ").trim();
  }

  /* ── Local-time labels ────────────────────────────────────────── */
  function fmtWhen(ts) {
    var diff = ts * 1000 - Date.now();
    if (diff <= 0) return "New";
    if (diff < 3600e3) return "in " + Math.max(1, Math.round(diff / 60000)) + "m";
    var d = new Date(ts * 1000);
    var now = new Date();
    var time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    if (d.toDateString() === now.toDateString()) return time;
    var tom = new Date(now);
    tom.setDate(now.getDate() + 1);
    if (d.toDateString() === tom.toDateString()) return "tmrw " + time;
    return d.toLocaleDateString([], { weekday: "short" }) + " " + time;
  }

  // Absolute local date for the modal rows ("Thu, Jul 10, 9:30 PM")
  function fmtDate(ts) {
    return new Date(ts * 1000).toLocaleString([], {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }

  function refreshBadges() {
    // strip + modal rows both tag their badges with data-at
    document.querySelectorAll(".sbadge[data-at]").forEach(function (b) {
      var label = fmtWhen(Number(b.dataset.at));
      if (b.textContent !== label) {
        b.textContent = label;
        b.className = "sbadge " + (label === "New" ? "new" : "time");
      }
    });
  }

  /* ── Click-through ────────────────────────────────────────────── */
  // Phase 7: window.open is hard-blocked; app flows go through the guard.
  function openExternal(url) {
    var g = window.vwPopupGuard;
    if (g && g.open) g.open(url, "_blank", "noopener");
  }
  function openItem(aniListId, anikotoId) {
    // ponytail: direct anikoto id first (fallback items), else AniList mapping
    if (anikotoId && typeof window.openAnikotoById === "function") {
      window.openAnikotoById(anikotoId);
      return;
    }
    function tryCatalog() {
      var hit =
        typeof window.anikotoFindByAniList === "function" &&
        window.anikotoFindByAniList(aniListId);
      if (hit && typeof window.openAnikotoById === "function") {
        window.openAnikotoById(hit.id);
        return true;
      }
      return false;
    }
    if (tryCatalog()) return;
    if (typeof window.anikotoEnsureIndex === "function") {
      window.anikotoEnsureIndex().then(function () {
        if (!tryCatalog()) {
          openExternal("https://anilist.co/anime/" + aniListId);
        }
      });
    } else {
      openExternal("https://anilist.co/anime/" + aniListId);
    }
  }

  /* ── Full airing page (See all / home upcoming rows) ──────────── */
  var page = null;

  // Worker-owned contract: absent/garbage means "detail".
  function openBehavior() {
    var v = "";
    try { v = localStorage.getItem("vw_open_behavior") || ""; } catch (_) {}
    return v === "player" ? "player" : "detail";
  }

  function playItem(it) {
    openItem(it.id, it.anikotoId); // plays via anikoto when mapped, AniList page otherwise
  }

  function openAiringItem(itOrId, anikotoId) {
    var it = itOrId && typeof itOrId === "object"
      ? itOrId
      : { id: itOrId, anikotoId: anikotoId, title: "" };
    if (!it) return;
    if (openBehavior() === "player") {
      closePage();
      playItem(it);
      return;
    }
    // Default: reuse the existing hover-info detail card; its Watch now plays.
    if (typeof window.vwOpenAniDetail === "function") {
      window.vwOpenAniDetail(it.id, it.title, function () {
        closePage();
        playItem(it);
      }).then(function (ok) {
        if (!ok) {
          closePage();
          playItem(it);
        }
      });
      return;
    }
    closePage();
    playItem(it); // stale cache without the detail export: never a dead click
  }

  function ensurePage() {
    if (page) return;
    page = document.createElement("div");
    page.id = "vwAiring";
    page.className = "vwair-page";
    page.setAttribute("aria-hidden", "true");
    page.innerHTML =
      '<div class="vwair-head"><div class="vwair-head-in">' +
      '<div class="vwair-heading"><div class="vwair-h1">Airing soon</div>' +
      '<div class="vwair-sub">AniList schedule · your local time</div></div>' +
      '<button type="button" class="vwair-close" aria-label="Close airing soon">×</button>' +
      '</div></div><div class="vwair-scroll"><div class="vwair-list"></div></div>';
    document.body.appendChild(page);
    page.querySelector(".vwair-close").addEventListener("click", closePage);
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || !page.classList.contains("vwair-open")) return;
      // The detail overlay sits on top; its own Esc handler closes it first.
      var d = document.getElementById("vwDetailOverlay");
      if (d && d.classList.contains("vws-open")) return;
      closePage();
    });
  }

  function renderPageList() {
    var list = page.querySelector(".vwair-list");
    list.innerHTML = "";
    if (!items.length) {
      var empty = document.createElement("p");
      empty.className = "vwair-empty";
      empty.textContent = "No upcoming episodes right now.";
      list.appendChild(empty);
      return;
    }
    items.forEach(function (it) {
      var row = document.createElement("button");
      row.type = "button";
      row.className = "vwair-row vwair-page-row";

      var img = document.createElement("img");
      img.className = "vwair-img";
      img.loading = "lazy";
      img.alt = "";
      if (it.img) img.src = it.img;

      var info = document.createElement("span");
      info.className = "vwair-info";
      var t = document.createElement("span");
      t.className = "vwair-title";
      t.textContent = it.title;
      var meta = document.createElement("span");
      meta.className = "vwair-meta";
      var label = fmtWhen(it.airingAt);
      var badge = document.createElement("b");
      badge.className = "sbadge " + (label === "New" ? "new" : "time");
      badge.textContent = label;
      badge.dataset.at = String(it.airingAt);
      meta.appendChild(badge);
      meta.appendChild(
        document.createTextNode(it.ep ? "EP " + it.ep + " · " + fmtDate(it.airingAt) : "Recently added · tap to stream"),
      );
      var d = document.createElement("span");
      d.className = "vwair-desc";
      d.textContent = it.desc || (it.anikotoId ? "Tap to stream." : "No description on AniList yet.");
      info.appendChild(t);
      info.appendChild(meta);
      info.appendChild(d);

      row.appendChild(img);
      row.appendChild(info);
      row.addEventListener("click", function () { openAiringItem(it); });
      list.appendChild(row);
    });
  }

  function openPage() {
    ensurePage();
    renderPageList();
    if (window.vwSettingsClose) window.vwSettingsClose(); // one popup at a time
    page.classList.add("vwair-open");
    page.setAttribute("aria-hidden", "false");
    document.body.classList.add("vwair-locked");
    var sc = page.querySelector(".vwair-scroll");
    if (sc) sc.scrollTop = 0;
  }

  function closePage() {
    if (!page) return;
    page.classList.remove("vwair-open");
    page.setAttribute("aria-hidden", "true");
    document.body.classList.remove("vwair-locked");
  }

  // Home panel (virohome.js) reuses the schedule page + click-through.
  window.vwAiringOpen = openPage;
  window.vwAiringOpenItem = openAiringItem;

  /* ── Publish to the home panel (virohome.js) ──────────────────── */
  function publish() {
    if (strip) {
      strip.innerHTML = ""; // empty so the :not(:empty) reserve rule hides it
      strip.style.display = "none";
    }
    window.vwAiringItems = items;
    window.dispatchEvent(new CustomEvent("vw-airing-updated", { detail: items }));
  }

  function render() {
    if (!strip) return;
    publish(); // panel replaces the bottom marquee; strip stays empty/hidden
  }

  /* Marquee retired: the home panel (virohome.js) replaces the bottom rail. */

  /* ── Fallback: Anikoto recent when AniList is blocked ────────── */
  // AniList manually blocks Cloudflare Worker IPs (403 "principal's
  // office") and at times browser ranges too — the strip must not die
  // with it. Anikoto recent is already in memory via the Worker /api
  // (different host, not blocked). No countdown, but tap-to-stream works.
  var usingFallback = false;
  function fallbackRecent() {
    try {
      var rec = window.anikotoRecent ? window.anikotoRecent() : [];
      if (!rec.length) return false;
      items = rec.slice(0, MODAL_MAX).map(function (a) {
        return {
          id: a.ani_id ? Number(a.ani_id) : 0,
          anikotoId: a.id,
          title: a.title || "",
          ep: 0,
          airingAt: 0,
          img: a.poster || "",
          desc: "",
        };
      });
      usingFallback = true;
      render();
      return true;
    } catch (_) { return false; }
  }

  /* ── Init ─────────────────────────────────────────────────────── */
  function load(force) {
    var cache = readCache();
    var nextUp = cache && cache.items.filter(function (it) {
      return it.airingAt * 1000 > Date.now() - LOOKBACK * 1000;
    });
    if (!force && cache && Date.now() - cache.t < CACHE_TTL && nextUp.length) {
      usingFallback = false;
      items = nextUp;
      render();
      return;
    }
    fetchSchedule()
      .then(function (list) {
        usingFallback = false;
        items = list;
        render();
      })
      .catch(function () {
        // network/rate-limit/block hiccup: stale cache, else live Anikoto recent
        if (nextUp && nextUp.length) {
          usingFallback = false;
          items = nextUp;
          render();
        } else if (!fallbackRecent() && strip) {
          strip.innerHTML = ""; // same: clear children so the reserve CSS keeps it hidden
          strip.style.display = "none";
        }
      });
  }

  function init() {
    strip = document.getElementById("airingStrip");
    if (!strip) return;
    load(false);
    // Anikoto page 1 lands after us — fill/upgrade the strip when it does
    window.addEventListener("anikoto-recent", function () {
      if (usingFallback || !items.length) fallbackRecent();
    });
    setInterval(refreshBadges, 60 * 1000);
    setInterval(function () {
      load(true);
    }, CACHE_TTL);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
