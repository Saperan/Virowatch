/**
 * deeplink.js — auto-open a title from a URL the Discord bot builds.
 *
 * The bot's "▶ Watch in Virowatch" buttons link here with query params:
 *   ?play=VDM_<tmdbId>                       → a movie
 *   ?play=VDT_<tmdbId>&sk=S<season>&ep=<n>   → a TV episode (n = TMDB episode
 *                                              number within that TMDB season)
 *   ?play=ANI_<anikotoId>&ep=<n>             → an anime episode
 *   ?anilist=<mediaId>&ep=<n>                → anime by AniList id (resolved to
 *                                              the Anikoto catalog entry here)
 *   &dub=1                                   → start on the dub
 *   ?page=home|movies|tv|shows|live|anime|watchlist|search[&q=<term>]
 *                                            → open that page (rail click, same
 *                                              handler the sidebar uses)
 *   ?page=live&tab=live|upcoming|247[&i=<n>] → Live page at that chapter,
 *                                              opening stream n (default 0)
 *   ?live=live|upcoming|247[&i=<n>]          → same, direct form; also what
 *                                              the address bar shows while a
 *                                              live stream plays
 *   ?settings=<section>  (or bare ?settings) → full-page settings at a section:
 *                                account/profile/status/security/appearance/
 *                                playback/imports/session/watchlist/api/live/
 *                                continue/experimental/tv/links/legal/recovery
 *   Hash forms work too: #/page/live, #/live/247, #/settings/profile,
 *   #settings=profile. A ?play= link still wins over page/settings.
 *
 * It waits for content.js's window.viroResume() to exist, then calls it — the
 * same entrypoint the watchlist / continue-watching rails use, so injection of
 * Vidnest/Anikoto titles and starting at a specific episode are already handled.
 *
 * Load it last, after content.js / vidnest-loader.js / anikoto-loader.js:
 *   <script src="deeplink.js" defer></script>
 */
(function () {
  "use strict";

  var p = new URLSearchParams(location.search);
  var play = p.get("play"); // VDM_/VDT_/ANI_
  var anilist = p.get("anilist"); // AniList media id (anime)
  var sk = p.get("sk"); // season key for shows, e.g. "S1"
  var epNum = parseInt(p.get("ep") || "1", 10);
  var dub = p.get("dub") === "1";
  var seekT = parseInt(p.get("t") || "0", 10); // clip deep link → seek here
  var pageParam = p.get("page");
  var settingsParam = p.has("settings") ? (p.get("settings") || "1") : null;
  var tabParam = p.get("tab");
  var liveParam = p.get("live"); // live|upcoming|247 — a specific live stream
  var liveIdx = Math.max(0, parseInt(p.get("i") || "0", 10) || 0);
  var qParam = p.get("q") || "";

  // Hash routes: #/page/live, #/live/247, #/settings/profile, #settings=profile
  function hashRoute() {
    var h = String(location.hash || "").replace(/^#\/?/, "");
    if (!h) return null;
    if (h.indexOf("=") !== -1) {
      var hp = new URLSearchParams(h);
      return { page: hp.get("page"), tab: hp.get("tab"), settings: hp.get("settings") };
    }
    var seg = h.split("/").filter(Boolean).map(decodeURIComponent);
    if (seg[0] === "settings") return { settings: seg[1] || "1" };
    if (seg[0] === "page") return { page: seg[1], tab: seg[2], liveIdx: seg[3] };
    if (seg[0] === "live" || seg[0] === "shows") return { page: "live", tab: seg[1], liveIdx: seg[2] };
    if (seg[0]) return { page: seg[0], tab: seg[1] };
    return null;
  }
  var hr = (pageParam || settingsParam || liveParam) ? null : hashRoute();
  if (hr) {
    if (!pageParam && hr.page) pageParam = hr.page;
    if (!tabParam && hr.tab) tabParam = hr.tab;
    if (hr.liveIdx != null) liveIdx = Math.max(0, parseInt(hr.liveIdx, 10) || 0);
    if (settingsParam == null && hr.settings != null) settingsParam = hr.settings;
  }
  if (liveParam && !tabParam) tabParam = liveParam;
  if (pageParam === "settings" && settingsParam == null) {
    settingsParam = tabParam || "1";
    tabParam = null;
  }
  // Outbound page sync: rail navigation writes ?page= so a copied link
  // reopens the same page (Home clears params). Capture phase so this
  // lands regardless of which handler renders the page; a later bandit
  // stop only strips its play params, leaving the page param intact.
  document.addEventListener("click", function (e) {
    var t = e.target && e.target.closest ? e.target.closest(".rail-item[data-cat], #railWatchlistBtn, .rail-item[title='Home']") : null;
    if (!t) return;
    var page = t.id === "railWatchlistBtn" ? "watchlist" : t.getAttribute("data-cat");
    if (page === "shows") page = "live";
    history.replaceState(null, "", page ? location.pathname + "?page=" + page : location.pathname);
  }, true);

  if (!play && !anilist && !pageParam && !liveParam && settingsParam == null) return;

  var epIdx = Math.max(0, (isNaN(epNum) ? 1 : epNum) - 1); // video[] is 0-based

  // Toast — shares the site-wide #vwl-toast pill (same one anilist.js/
  // watchlist.js/vidnest-loader.js/etc. all target) instead of a one-off
  // style, so this popup actually matches the rest of the design. deeplink.js
  // loads `defer`, which can run before watchlist.js's DOMContentLoaded
  // handler injects that shared CSS, so the base rule is duplicated here
  // under the same #vwl-styles id — injectCSS() calls from either file are
  // idempotent (first one wins, second one no-ops).
  function ensureToastStyles() {
    if (!document.getElementById("vwl-styles")) {
      var base = document.createElement("style");
      base.id = "vwl-styles";
      base.textContent =
        '#vwl-toast{position:fixed;bottom:80px;left:50%;transform:translateX(-50%) translateY(8px);background:rgba(20,20,20,.92);color:rgba(255,255,255,.93);padding:7px 18px;border-radius:18px;font-size:.82rem;font-family:"Kanit",sans-serif;opacity:0;pointer-events:none;z-index:99999;white-space:nowrap;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.08);transition:opacity .22s,transform .22s;}' +
        '#vwl-toast.vwl-show{opacity:1;transform:translateX(-50%) translateY(0);}';
      document.head.appendChild(base);
    }
  }

  function toast(msg) {
    ensureToastStyles();
    var t = document.getElementById("vwl-toast");
    if (!t) {
      t = document.createElement("div");
      t.id = "vwl-toast";
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.className = "vwl-show";
    clearTimeout(t._tid);
    t._tid = setTimeout(function () {
      t.className = "";
    }, 3200);
  }

  function waitFor(cond, cb, tries) {
    tries = tries == null ? 160 : tries; // ~40s at 250ms
    if (cond()) return cb();
    if (tries <= 0) {
      toast("Virowatch didn't finish loading — try the link again.");
      return;
    }
    setTimeout(function () {
      waitFor(cond, cb, tries - 1);
    }, 250);
  }

  // Silent poll for page/settings targets (no toast on timeout).
  function poll(cond, cb, tries) {
    tries = tries == null ? 120 : tries; // ~30s at 250ms
    if (cond()) return cb();
    if (tries <= 0) return;
    setTimeout(function () { poll(cond, cb, tries - 1); }, 250);
  }

  var LIVE_SEASONS = { live: "PSLiveNow", upcoming: "PSUpcoming", "247": "PS247", "24/7": "PS247" };
  var SETTINGS_SECTIONS = {
    account: "account", profile: "profile", status: "status",
    security: "security", appearance: "appearance", playback: "playback",
    imports: "imports", session: "session", watchlist: "watchlist",
    api: "api", live: "live", sports: "live", continue: "continue",
    experimental: "experimental", tv: "tv", links: "links",
    legal: "legal", recovery: "recovery",
  };

  function railTarget(name) {
    if (name === "home") {
      return document.querySelector('.rail-item[title="Home"]') || document.querySelector(".rail-item");
    }
    if (name === "movies" || name === "tv") return document.querySelector('.rail-item[data-cat="movies"]');
    if (name === "live" || name === "shows") return document.querySelector('.rail-item[data-cat="shows"]');
    if (name === "anime") return document.querySelector('.rail-item[data-cat="anime"]');
    if (name === "watchlist") return document.getElementById("railWatchlistBtn");
    return null;
  }

  function openPage(name) {
    name = String(name || "").toLowerCase();
    if (name === "search") {
      poll(function () { return !!(window.viroSearchUI && typeof window.viroSearchUI.openExpanded === "function"); }, function () {
        try { window.viroSearchUI.openExpanded(); } catch (_) { return; }
        if (!qParam) return;
        poll(function () {
          return document.getElementById("vwSrInput") || document.querySelector('.vw-sr input[type="search"]');
        }, function () {
          var inp = document.getElementById("vwSrInput") || document.querySelector('.vw-sr input[type="search"]');
          if (!inp) return;
          inp.focus();
          inp.value = qParam;
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          inp.dispatchEvent(new Event("change", { bubbles: true }));
          // Typing alone does not run the search (no input listener);
          // press the Search button so results load, not just the text.
          var goBtn = document.getElementById("vwSrGo");
          if (goBtn) goBtn.click();
          else inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        }, 20);
      });
      return true;
    }
    // Gate on content readiness: the rail handlers are bound inside
    // content.js's DOMContentLoaded (which also restores lastState), and
    // window.viroResume exists only after that ran. Clicking before it
    // lands on an unbound button and gets rendered over by the restore.
    poll(function () {
      return typeof window.viroResume === "function" && !!railTarget(name);
    }, function () {
      var t = railTarget(name);
      if (t) t.click();
    });
    return true;
  }

  function openSettings(section) {
    var key = String(section || "1").toLowerCase();
    var target = SETTINGS_SECTIONS[key] || "";
    if (key !== "1" && !target) {
      toast("Unknown settings section.");
      target = "";
    }
    poll(function () { return window.vwAccount && typeof window.vwAccount.openSettings === "function"; }, function () {
      try { window.vwAccount.openSettings(target || undefined); } catch (_) {}
    });
  }

  function openLiveTab(tab, index) {
    var season = LIVE_SEASONS[String(tab || "live").toLowerCase()] || "PSLiveNow";
    var idx = Math.max(0, parseInt(index || "0", 10) || 0);
    openPage("live");
    poll(function () { return window._pitsportLoaded; }, function () {
      if (typeof window.viroResume === "function") {
        Promise.resolve(window.viroResume("shows", "PITSORT", season, idx))
          .then(function (ok) { if (!ok) toast("That live section has nothing on right now."); })
          .catch(function () { toast("Couldn't open that live section."); });
      }
    }, 160);
  }

  function resume(cat, key, seasonKey, index) {
    return Promise.resolve(window.viroResume(cat, key, seasonKey, index, dub))
      .then(function (ok) {
        // content.js's saveState() now keeps the address bar synced to
        // whatever is playing, so nothing to clean up here on success —
        // the ?play=... URL stays live and shareable/refreshable.
        if (!ok) {
          // bandit-player owns the failure toast for VD keys; caller stays silent.
          if (!/^VD/.test(String(key || ""))) toast("That title isn't available on this source.");
        } else {
          // Small delay so the iframe/video src is actually set before any
          // pop-out can be triggered — viroResume() resolves as soon as
          // it *starts* loading the source, not once it's playable.
          setTimeout(function () {
            toast(seekT > 0 ? "Jumping to the shared moment…" : "Now playing.");
          }, 500);
          // clip deep link (?t=) → seek once a readable native player exists
          if (seekT > 0 && typeof window.vwSeekTo === "function") {
            setTimeout(function () { window.vwSeekTo(seekT); }, 900);
          }
        }
        return ok;
      })
      .catch(function () {
        toast("Couldn't open that title.");
      });
  }

  // KazoQueue/TMDB deep links point at the Vidnest/IMDB TV version of an
  // anime ("?play=VDT_12971&sk=S1" = Dragon Ball Z), which gets hidden from
  // search because its Vidnest stream isn't guaranteed to work. When the
  // title is also in the anikoto catalog, prefer that (MegaPlay) version and
  // let the ⇄ Source picker switch back to Vidnest/IMDB — otherwise the link
  // "works" but loads a broken player.
  function resumeTvPrefersAnime(play, seasonKey, epIdx) {
    var tmdbId = play.slice(4);
    var seasonNum = parseInt(String(seasonKey || "S1").replace(/[^0-9]/g, ""), 10) || 1;
    var tryAnime = function () {
      if (typeof window.vidnestTmdb !== "function" ||
          typeof window.anikotoTvToAnime !== "function") {
        return Promise.resolve(null);
      }
      return window.vidnestTmdb("/tv/" + tmdbId, {})
        .then(function (d) {
          if (!d || !d.name) return null;
          return window.anikotoTvToAnime(tmdbId, seasonNum, epIdx + 1, d.name);
        })
        .catch(function () { return null; });
    };
    return tryAnime().then(function (hit) {
      if (hit) {
        return resume("anime", "ANI_" + hit.id, "ANI_S1", hit.epIndex).then(
          function (ok) {
            // Anime source failed to open (no episodes yet / MegaPlay down) —
            // fall back to the Vidnest/IMDB version so the link still plays.
            return ok || resume("shows", play, seasonKey || "S1", epIdx);
          },
        );
      }
      return resume("shows", play, seasonKey || "S1", epIdx);
    });
  }

  // Page/settings links (a ?play= title link wins when both are present).
  if (!play && !anilist) {
    if (settingsParam != null) openSettings(settingsParam);
    else if (liveParam || pageParam) {
      var pg = String(pageParam || "live").toLowerCase();
      if ((pg === "live" || pg === "shows") && (tabParam || liveParam)) openLiveTab(tabParam || liveParam, liveIdx);
      else openPage(pg);
    }
  }

  if (play || anilist) waitFor(
    function () {
      return typeof window.viroResume === "function";
    },
    function () {
      if (play) {
        if (play.indexOf("VDM_") === 0) return resume("movies", play);
        if (play.indexOf("VDT_") === 0) return resumeTvPrefersAnime(play, sk || "S1", epIdx);
        if (play.indexOf("ANI_") === 0) return resume("anime", play, "ANI_S1", epIdx);
        return;
      }
      // anime by AniList id → resolve to the Anikoto catalog entry, then play.
      var go = function () {
        var entry =
          typeof window.anikotoFindByAniList === "function"
            ? window.anikotoFindByAniList(anilist)
            : null;
        if (!entry) {
          toast("Not on the anime source yet — check back after it airs.");
          return;
        }
        resume("anime", "ANI_" + entry.id, "ANI_S1", epIdx);
      };
      if (typeof window.anikotoEnsureIndex === "function") {
        toast("Finding episode…");
        window.anikotoEnsureIndex().then(go).catch(go);
      } else {
        go();
      }
    },
  );
})();
