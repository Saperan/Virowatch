/**
 * vidnest-loader.js — Virowatch TMDB browse + metadata
 *
 * Vidnest playback is retired: no resolver calls, no native <video> player,
 * no anime merge and no vidnest.fun iframes. What remains is the TMDB-backed
 * catalogue this file also provided:
 *   - window.vidnestTmdb()   metadata for hover cards and library rails
 *   - unified search rows routed into the bandit player / picker
 *
 * VD* keys still appear in old watchlist/history entries. openVidnestById()
 * routes them into the Movies & Series bandit player / picker after a bounded
 * wait for those globals; a real missing title shows the player's own
 * "This video isn't available yet" toast.
 */
(function () {
  "use strict";

  const TMDB_KEY = "77d678406118b130512ab8affd953fa9";
  const TMDB = "https://api.themoviedb.org/3";
  const IMG = "https://image.tmdb.org/t/p/w342";

  function toast(msg) {
    let t = document.getElementById("vwl-toast");
    if (!t) { t = document.createElement("div"); t.id = "vwl-toast"; document.body.appendChild(t); }
    t.textContent = msg; t.className = "vwl-show";
    clearTimeout(t._tid);
    t._tid = setTimeout(() => { t.className = ""; }, 2600);
  }

  // Same ranking formula content.js/anikoto-loader.js use, so merged search
  // results sort consistently regardless of source.
  function scoreTitle(title, q) {
    const t = (title || "").toLowerCase();
    if (!t || !q) return 0;
    if (t === q) return 1000;
    if (t.startsWith(q)) return 600 - Math.min(200, t.length);
    if (t.includes(q)) return 400 - Math.min(200, t.length);
    let j = 0;
    for (let i = 0; i < t.length && j < q.length; i++) if (t[i] === q[j]) j++;
    return j === q.length ? 120 - Math.min(100, t.length) : 0;
  }

  async function tmdbJson(path, params) {
    const qs = new URLSearchParams({ api_key: TMDB_KEY, ...(params || {}) });
    try {
      const r = await fetch(`${TMDB}${path}?${qs}`);
      if (!r.ok) return null;
      return await r.json();
    } catch (_) { return null; }
  }
  // hover-info.js uses this for movie/TV metadata (overview, genres, backdrop)
  window.vidnestTmdb = tmdbJson;

  // Old VD* entry points route into the Movies & Series page / bandit player.
  // The players load slightly after this file, so wait up to 2s for the
  // global instead of firing the old rebuild gate at a slow boot.
  function unavailable() {
    toast("This video isn't available yet");
    return Promise.resolve(false);
  }

  function waitForPlayer(name) {
    return new Promise((resolve) => {
      let tries = 0;
      (function tick() {
        if (typeof window[name] === "function") return resolve(true);
        if (++tries >= 20) return resolve(false);
        setTimeout(tick, 100);
      })();
    });
  }

  // Kept for isinstance checks in content.js/watchlist/search callers.
  window.openVidnestById = function (key, title) {
    const m = /^(VDM|VDT)_(\d+)$/.exec(String(key || ""));
    if (!m) return unavailable();
    const tmdbId = Number(m[2]);
    const isMovie = m[1] === "VDM";
    return waitForPlayer(isMovie ? "vwBanditPlay" : "movielibOpenTitle").then((ready) => {
      // A missing player after the bounded wait is honest unavailability, not
      // a rebuild notice; real no-sources is toasted by the player itself.
      if (!ready) return unavailable();
      if (isMovie) {
        return Promise.resolve(window.vwBanditPlay({ tmdbId, kind: "movie", title: title || "" }))
          .then((ok) => !!ok)
          .catch(() => false);
      }
      return Promise.resolve(window.movielibOpenTitle(key, title || ""))
        .then((opened) => opened !== false)
        .catch(() => false);
    });
  };

  window.vidnestOpenByImdb = async function (imdbId) {
    const data = imdbId
      ? await tmdbJson(`/find/${encodeURIComponent(imdbId)}`, { external_source: "imdb_id" })
      : null;
    const movie = data && data.movie_results && data.movie_results[0];
    if (movie && movie.id) {
      return window.openVidnestById("VDM_" + movie.id, movie.title || movie.original_title || "");
    }
    const tv = data && data.tv_results && data.tv_results[0];
    if (tv && tv.id) {
      return window.openVidnestById("VDT_" + tv.id, tv.name || tv.original_name || "");
    }
    return unavailable();
  };

  // ── Search (folded into content.js's unified search bar) ──────────
  window.vidnestSearch = async function (query) {
    const q = (query || "").trim();
    if (q.length < 2) return [];
    const ql = q.toLowerCase();
    const out = [];
    const [movRes, tvRes] = await Promise.all([
      tmdbJson("/search/movie", { query: q }),
      tmdbJson("/search/tv", { query: q }),
    ]);

    (movRes?.results || []).slice(0, 8).forEach((r) => {
      const title = r.title || r.original_title || "";
      const s = scoreTitle(title, ql);
      if (s <= 0) return;
      const key = "VDM_" + r.id;
      out.push({
        score: s, title, catKey: "movies", key,
        img: r.poster_path ? IMG + r.poster_path : "",
        open: () => window.openVidnestById(key, title),
      });
    });
    (tvRes?.results || []).slice(0, 8).forEach((r) => {
      const title = r.name || r.original_name || "";
      const s = scoreTitle(title, ql);
      if (s <= 0) return;
      const key = "VDT_" + r.id;
      out.push({
        score: s, title, catKey: "shows", key,
        img: r.poster_path ? IMG + r.poster_path : "",
        open: () => window.openVidnestById(key, title),
      });
    });
    return out;
  };

  // ── TMDB seasons (anime/player helpers still read this) ───────────
  window.vwTmdbSeasons = async function (tmdbId) {
    const d = await tmdbJson(`/tv/${tmdbId}`, {});
    return ((d && d.seasons) || [])
      .filter((s) => s.season_number > 0 && s.episode_count > 0)
      .sort((a, b) => a.season_number - b.season_number);
  };

  // "vidnest" is no longer a valid anime API value (anime-api.js keeps
  // anikoto/cloudflare only). Normalise old sessions so stale checks other
  // modules still do cannot resurrect a dead branch.
  try {
    if (localStorage.getItem("vw_anime_api") === "vidnest") {
      localStorage.setItem("vw_anime_api", "anikoto");
    }
  } catch (_) {}

})();
