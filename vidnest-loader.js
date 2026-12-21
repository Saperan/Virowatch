/**
 * vidnest-loader.js — Virowatch TMDB browse + metadata
 *
 * Vidnest playback is retired: no resolver calls, no native <video> player,
 * no anime merge and no vidnest.fun iframes. What remains is the TMDB-backed
 * catalogue this file also provided:
 *   - window.vidnestTmdb()   metadata for hover cards and library rails
 *   - Movies trending grid + trending TV browse rows (browse only)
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

  // ── Browse sections (Movies tab) ──────────────────────────────────
  // Same skeleton/pager pattern as anikoto-loader.js's anime section.
  const sections = {};

  function makeSection(cfg) {
    // cfg: { id, tabCat, mediaCat, label, fetchPage(n) }
    const state = { page: 1, totalPages: 1, fetching: false };
    sections[cfg.id] = state;

    function grid() { return document.getElementById(`vidnest-${cfg.id}-grid`); }
    function pagerLabel() { return document.getElementById(`vidnest-${cfg.id}-page-label`); }
    function prevBtn() { return document.getElementById(`vidnest-${cfg.id}-prev`); }
    function nextBtn() { return document.getElementById(`vidnest-${cfg.id}-next`); }

    function updatePager() {
      const p = prevBtn(), n = nextBtn(), l = pagerLabel();
      if (p) p.disabled = state.fetching || state.page <= 1;
      if (n) n.disabled = state.fetching || state.page >= state.totalPages;
      if (l) l.textContent = state.fetching ? "Loading…" : `Page ${state.page} / ${state.totalPages}`;
    }

    function card(item) {
      const c = document.createElement("div");
      c.className = "movie-item vidnest-card";
      c.dataset.movie = item.key;
      c.dataset.cat = cfg.mediaCat;
      const img = document.createElement("img");
      img.src = item.poster || ""; img.alt = ""; img.loading = "lazy";
      const p = document.createElement("p");
      p.className = "kanit-extralight"; p.textContent = item.title || "";
      const badge = document.createElement("span");
      badge.className = "vidnest-badge"; badge.textContent = "TMDB";
      c.appendChild(img); c.appendChild(p); c.appendChild(badge);
      c.addEventListener("click", () => { window.openVidnestById(item.key, item.title); });
      return c;
    }

    async function loadPage(n) {
      if (state.fetching || n < 1) return;
      state.fetching = true;
      updatePager();
      const g = grid();
      if (g) g.innerHTML = "";
      const items = await cfg.fetchPage(n);
      state.fetching = false;
      if (!items) {
        if (g) g.innerHTML = '<p class="vidnest-error">Could not load the TMDB catalogue — check connection.</p>';
        updatePager();
        return;
      }
      state.page = n;
      state.totalPages = items.totalPages || 1;
      if (g) items.list.forEach((it) => g.appendChild(card(it)));
      updatePager();
    }

    function isVisible() { return window._vwlCurrentCat === cfg.tabCat; }
    function updateVis() {
      const show = isVisible();
      const sep = document.getElementById(`vidnest-${cfg.id}-sep`);
      const sec = document.getElementById(`vidnest-${cfg.id}-section`);
      if (sep) sep.style.display = show ? "" : "none";
      if (sec) sec.style.display = show ? "" : "none";
      if (show && state.page === 1 && !grid()?.children.length && !state.fetching) loadPage(1);
    }

    function buildDOM() {
      const wrapper = document.getElementById("movieListWrapper");
      if (!wrapper) return;
      const sep = document.createElement("div");
      sep.id = `vidnest-${cfg.id}-sep`;
      sep.className = "vidnest-sep";
      sep.style.display = "none";
      sep.innerHTML = `<div class="vidnest-sep-line"></div><span class="vidnest-sep-label">${cfg.label} · TMDB</span><div class="vidnest-sep-line"></div>`;

      const sec = document.createElement("div");
      sec.id = `vidnest-${cfg.id}-section`;
      sec.style.display = "none";

      const g = document.createElement("div");
      g.id = `vidnest-${cfg.id}-grid`;
      // movie-list = the shared card-grid class, so the rows size the same
      // as every other catalogue grid.
      g.className = "movie-list vidnest-grid";

      const pager = document.createElement("div");
      pager.className = "vidnest-pager";
      const prev = document.createElement("button");
      prev.id = `vidnest-${cfg.id}-prev`; prev.type = "button"; prev.textContent = "‹ Prev"; prev.disabled = true;
      const label = document.createElement("span");
      label.id = `vidnest-${cfg.id}-page-label`; label.textContent = "Page 1 / 1";
      const next = document.createElement("button");
      next.id = `vidnest-${cfg.id}-next`; next.type = "button"; next.textContent = "Next ›"; next.disabled = true;

      prev.addEventListener("click", () => { loadPage(state.page - 1); sec.scrollIntoView({ behavior: "smooth", block: "start" }); });
      next.addEventListener("click", () => { loadPage(state.page + 1); sec.scrollIntoView({ behavior: "smooth", block: "start" }); });

      pager.appendChild(prev); pager.appendChild(label); pager.appendChild(next);
      sec.appendChild(g); sec.appendChild(pager);
      wrapper.insertAdjacentElement("afterend", sec);
      wrapper.insertAdjacentElement("afterend", sep);
    }

    function watchVisibility() {
      const w = document.getElementById("movieListWrapper");
      const ml = document.getElementById("movieList");
      const mo = new MutationObserver(updateVis);
      if (w) mo.observe(w, { attributes: true, attributeFilter: ["style"] });
      if (ml) mo.observe(ml, { childList: true });
      window.addEventListener("vwcattab", updateVis);
    }

    buildDOM();
    watchVisibility();
    updateVis();
  }

  function movieSection() {
    makeSection({
      id: "movies", tabCat: "movies", mediaCat: "movies", label: "Movies",
      fetchPage: async (n) => {
        const d = await tmdbJson("/trending/movie/week", { page: n });
        if (!d) return null;
        return {
          totalPages: d.total_pages || 1,
          list: (d.results || []).map((r) => ({
            key: "VDM_" + r.id, title: r.title || r.original_title || "",
            poster: r.poster_path ? IMG + r.poster_path : "",
          })),
        };
      },
    });
  }

  // ── TV browse rows for the Movies tab ─────────────────────────────
  // Trending TV titles are written as light rows that content.js renders in
  // the Movies grid. Clicks show the rebuild notice; nothing resolves.
  let tvBrowsePromise = null;
  function primeTvBrowse() {
    if (tvBrowsePromise) return tvBrowsePromise;
    tvBrowsePromise = (async () => {
      const d = await tmdbJson("/trending/tv/week", { page: 1 });
      if (!d) {
        tvBrowsePromise = null; // retry on the next call instead of caching the miss
        return;
      }
      window.vidnestTvBrowse = (d.results || []).slice(0, 20).map((r) => ({
        key: "VDT_" + r.id,
        title: r.name || r.original_name || "",
        image: r.poster_path ? IMG + r.poster_path : "",
        _browse: true,
      }));
      window.vwRefreshBrowse?.();
    })();
    return tvBrowsePromise;
  }
  window.vidnestPrimeTvBrowse = primeTvBrowse;

  function injectCSS() {
    if (document.getElementById("vidnest-css")) return;
    const s = document.createElement("style");
    s.id = "vidnest-css";
    s.textContent = `
      .vidnest-sep{display:flex;align-items:center;gap:12px;padding:24px 0 14px;}
      .vidnest-sep-line{flex:1;height:1px;background:var(--vw-border,rgba(255,255,255,.1));}
      .vidnest-sep-label{color:var(--vw-muted,rgba(255,255,255,.35));font-family:"Kanit",sans-serif;font-size:.7rem;text-transform:uppercase;letter-spacing:.12em;white-space:nowrap;flex-shrink:0;}
      .vidnest-grid{padding:5px 0 20px;}
      .vidnest-badge{position:absolute;top:6px;right:6px;background:rgba(0,0,0,.75);color:#fff;font-family:"Kanit",sans-serif;font-size:.6rem;font-weight:500;text-transform:uppercase;letter-spacing:.06em;padding:2px 7px;border-radius:6px;pointer-events:none;z-index:2;backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);}
      .vidnest-error{color:rgba(255,100,100,.75);font-family:"Kanit",sans-serif;font-size:.85rem;text-align:center;padding:24px;grid-column:1/-1;}
      .vidnest-pager{display:flex;align-items:center;justify-content:center;gap:16px;padding:6px 0 26px;}
      .vidnest-pager button{background:var(--vw-chip-bg,rgba(255,255,255,.08));border:1px solid var(--vw-chip-border,rgba(255,255,255,.16));color:var(--vw-text,#eaeaea);font-family:"Kanit",sans-serif;font-size:.8rem;padding:7px 18px;border-radius:99px;cursor:pointer;transition:background .18s ease,border-color .18s ease,opacity .15s;}
      .vidnest-pager button:hover:not(:disabled){background:var(--vw-hover-strong,rgba(255,255,255,.14));border-color:var(--vw-active-border,rgba(255,255,255,.2));}
      .vidnest-pager button:disabled{opacity:.35;cursor:default;}
      .vidnest-pager span{color:var(--vw-muted,rgba(255,255,255,.5));font-family:"Kanit",sans-serif;font-size:.75rem;letter-spacing:.08em;min-width:90px;text-align:center;}
      @media(max-width:768px){.vidnest-badge{font-size:.5rem;padding:1px 4px;}}
    `;
    document.head.appendChild(s);
  }

  // "vidnest" is no longer a valid anime API value (anime-api.js keeps
  // anikoto/cloudflare only). Normalise old sessions so stale checks other
  // modules still do cannot resurrect a dead branch.
  try {
    if (localStorage.getItem("vw_anime_api") === "vidnest") {
      localStorage.setItem("vw_anime_api", "anikoto");
    }
  } catch (_) {}

  document.addEventListener("DOMContentLoaded", () => {
    setTimeout(() => {
      injectCSS();
      movieSection();
      primeTvBrowse();
    }, 350);
  });
})();
