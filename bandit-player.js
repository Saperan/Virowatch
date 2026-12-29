/**
 * bandit-player.js - EmbedBandit direct player for Virowatch.
 *
 * Resolves streams through our /library/streams backend instead of loading the
 * provider's embed page, so no popunder script can run. hls.js plays the CDN
 * master directly; the iframe is hidden behind an about:blank sentinel.
 *
 * Public API:
 *   window.vwBanditPlay({tmdbId,kind,season,episode,title}) -> Promise<bool>
 *   window.vwBanditStop()
 *
 * No page edits needed: the player reuses the existing .player box, the shared
 * spinner and window.VWPlayerUI controls.
 */
(function () {
  'use strict';

  var HLS_CDN = 'https://cdn.jsdelivr.net/npm/hls.js@1.6.16/dist/hls.min.js';
  var DEFAULT_BASE = 'https://virobox.cc/api/vw';
  var NO_SOURCES = "This video isn't available yet";
  var POS_PREFIX = 'vw_bandit_pos_';
  var WATCH_KEY = 'vw_watching_now';
  var CW_KEY = 'vw_continue';
  var TMDB_IMG = 'https://image.tmdb.org/t/p/w342';

  var hls = null;
  var hlsLoading = null;
  var playToken = 0;
  var playerUI = null;
  var currentCtx = null;
  var currentStreams = null; // last fetched streams[] (module scope: registerTranslate reads it)
  var activeStream = null; // source currently selected for playback (download uses its name)
  var currentKey = '';
  var currentResolve = null;
  var resumeApplied = false;
  var lastSave = 0;
  var sideKey = '';
  var sideSeason = 0;
  var sideEpisode = 0;
  var sideEpisodes = [];
  var sideGen = 0;
  var sideTitle = '';
  var sideMovie = false;

  function iframe() { return document.getElementById('videoPlayer'); }
  function spinner() { return document.getElementById('videoSpinner'); }

  function loadHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsLoading) return hlsLoading;
    hlsLoading = new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = HLS_CDN;
      s.onload = function () { res(window.Hls); };
      s.onerror = function () { rej(new Error('hls.js failed to load')); };
      document.head.appendChild(s);
    });
    return hlsLoading;
  }

  function hostEl() {
    var f = iframe();
    return (f && f.parentNode) || document.querySelector('.player');
  }

  function frameEl() {
    var fr = document.getElementById('vwBanditFrame');
    if (fr) return fr;
    var host = hostEl();
    if (!host) return null;
    fr = document.createElement('div');
    fr.id = 'vwBanditFrame';
    // Flex child: takes the space above .player-controls so the Prev/Next
    // bar stays below the video (absolute inset-0 covered the whole .player
    // and with the iframe hidden the bar floated to the top). The class on
    // .player keeps the iframe hidden in CSS even if another player's watcher
    // re-shows it.
    fr.style.cssText =
      'position:relative;flex:1 1 auto;min-width:0;min-height:0;display:none;';
    var f = iframe();
    if (f && f.parentNode) f.parentNode.insertBefore(fr, f.nextSibling);
    else host.appendChild(fr);
    return fr;
  }

  function banditVideo() {
    var v = document.getElementById('vwBanditPlayer');
    if (v) return v;
    var fr = frameEl();
    if (!fr) return null;
    v = document.createElement('video');
    v.id = 'vwBanditPlayer';
    v.playsInline = true;
    v.autoplay = true;
    v.style.cssText = 'width:100%;height:100%;display:block;background:#000;border:0;';
    fr.appendChild(v);
    v.addEventListener('timeupdate', onTimeUpdate);
    v.addEventListener('ended', function () {
      clearWatchingNow();
      clearPlayUrl();
    });
    if (window.VWPlayerUI) {
      try {
        playerUI = window.VWPlayerUI.attach(v, fr);
        if (playerUI && playerUI.setDownloadHandler) {
          playerUI.setDownloadHandler(downloadVideoHandler);
        }
      } catch (_) {
        v.controls = true;
      }
    } else {
      v.controls = true;
    }
    return v;
  }

  var toastTimer = null;
  function toast(msg) {
    var t = document.getElementById('vwBanditToast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'vwBanditToast';
      t.style.cssText =
        'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);' +
        'background:#111;color:#eee;padding:10px 18px;border-radius:8px;' +
        'font-family:"Kanit",sans-serif;font-size:.9rem;z-index:99999;' +
        'box-shadow:0 4px 18px rgba(0,0,0,.5);opacity:0;transition:opacity .25s;' +
        'pointer-events:none;max-width:80vw;text-align:center;';
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.style.opacity = '0'; }, 4000);
  }

  // Watching-now badge feed. Movies/TV only: anime playback runs in the anime
  // player (out of scope), so this key is never written from there.
  function setWatchingNow(ctx) {
    if (!ctx || !ctx.title) return;
    try {
      localStorage.setItem(WATCH_KEY, JSON.stringify({
        title: ctx.title || '',
        kind: ctx.kind,
        at: Date.now(),
      }));
    } catch (_) {}
    try { window.dispatchEvent(new CustomEvent('vw-watching-change')); } catch (_) {}
  }

  function clearWatchingNow() {
    try { localStorage.removeItem(WATCH_KEY); } catch (_) {}
    try { window.dispatchEvent(new CustomEvent('vw-watching-change')); } catch (_) {}
  }

  /* Movies/TV resume entry for the home Continue watching rail. Same shape as
     content.js updateContinueWatching, so virohome.js resumes both the same
     way (viroResume -> playVdKey). History.js keeps the per-episode log. */
  function cwKeyOf(ctx) {
    return (ctx.kind === 'tv' ? 'VDT_' : 'VDM_') + ctx.tmdbId;
  }

  function readCW() {
    try {
      var l = JSON.parse(localStorage.getItem(CW_KEY) || '[]');
      return Array.isArray(l) ? l : [];
    } catch (_) {
      return [];
    }
  }

  function writeCW(list) {
    try { localStorage.setItem(CW_KEY, JSON.stringify(list.slice(0, 100))); } catch (_) {}
    try { window.dispatchEvent(new CustomEvent('vw-cw-updated')); } catch (_) {}
  }

  function cwEntryOf(ctx) {
    var tv = ctx.kind === 'tv';
    var season = Number(ctx.season) || 1;
    var episode = Number(ctx.episode) || 1;
    return {
      cat: tv ? 'shows' : 'movies',
      mov: cwKeyOf(ctx),
      season: tv ? 'S' + season : '',
      ep: tv ? episode - 1 : 0,
      dubbed: false,
      title: ctx.title || cwKeyOf(ctx),
      image: '',
      total: tv ? Math.max(2, episode) : 1,
      seasonLabel: tv ? 'Season ' + season : '',
      t: Date.now(),
    };
  }

  // Keep the rail entry in sync with a later episode of the same title.
  function saveCW(entry) {
    var list = readCW().filter(function (it) {
      return !(it && it.cat === entry.cat && it.mov === entry.mov);
    });
    list.unshift(entry);
    writeCW(list);
  }

  function enrichCW(entry, ctx) {
    if (typeof window.vidnestTmdb !== 'function') return;
    var tv = ctx.kind === 'tv';
    var season = Number(ctx.season) || 1;
    var path = tv
      ? '/tv/' + ctx.tmdbId + '/season/' + season
      : '/movie/' + ctx.tmdbId;
    try {
      Promise.resolve(window.vidnestTmdb(path, {})).then(function (d) {
      if (!d) return;
      var img = d.poster_path ? TMDB_IMG + d.poster_path : '';
      var fetchedTitle = d.title || d.name || '';
      var total = 0;
      if (tv) {
        total = ((d.episodes || []).filter(function (e) {
          return e && Number(e.episode_number) > 0;
        })).length;
      }
      if (!img && !total && !fetchedTitle) return;
      // History rows are written before enrichment; fill their poster/total
      // in place without changing the row order.
      try {
        var hist = JSON.parse(localStorage.getItem('vw_watch_history') || '[]');
        if (Array.isArray(hist)) {
          var hChanged = false;
          for (var h = 0; h < hist.length; h++) {
            var hr = hist[h];
            if (!hr || hr.cat !== entry.cat || hr.mov !== entry.mov) continue;
            if ((hr.season || '') !== (entry.season || '') ||
                (Number(hr.ep) || 0) !== (Number(entry.ep) || 0)) continue;
            if (img && !hr.image) { hr.image = img; hChanged = true; }
            if (fetchedTitle && (!hr.title || /^(VDM_|VDT_|ANI_)/.test(hr.title))) { hr.title = fetchedTitle; hChanged = true; }
            if (total > 1 && Number(hr.total) !== total) { hr.total = total; hChanged = true; }
            break;
          }
          if (hChanged) {
            localStorage.setItem('vw_watch_history', JSON.stringify(hist.slice(0, 1000)));
          }
        }
      } catch (_) {}
      // Do not overwrite a newer episode the user switched to meanwhile.
      var list = readCW();
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (!it || it.cat !== entry.cat || it.mov !== entry.mov) continue;
        if (it.season !== entry.season || it.ep !== entry.ep) return;
        if (img) it.image = img;
        if (fetchedTitle && (!it.title || /^(VDM_|VDT_|ANI_)/.test(it.title))) it.title = fetchedTitle;
        if (total > 1) it.total = total;
        writeCW(list);
        if (fetchedTitle && ctx === currentCtx) {
          ctx.title = fetchedTitle;
          var npt2 = document.getElementById('nowPlayingTitle');
          if (npt2 && !npt2.textContent) npt2.textContent = fetchedTitle;
        }
        return;
      }
      }).catch(function () {});
    } catch (_) {}
  }

  // Called on every successful attempt start, so TV episode switches refresh
  // the entry. Async enrichment never blocks playback.
  function saveContinueWatching(ctx) {
    if (!ctx || !ctx.tmdbId) return;
    var entry = cwEntryOf(ctx);
    saveCW(entry);
    if (typeof window.vwHistoryAdd === 'function') {
      try { window.vwHistoryAdd(entry); } catch (_) {}
    }
    enrichCW(entry, ctx);
  }

  // Address bar mirrors deeplink.js's vocabulary (?play=VDM_/VDT_&sk=&ep=),
  // so a copied URL reopens the same title. Other params (?page=) stay.
  function syncPlayUrl(ctx) {
    if (!ctx || !ctx.tmdbId) return;
    try {
      var p = new URLSearchParams(location.search);
      p.set('play', cwKeyOf(ctx));
      if (ctx.kind === 'tv') {
        p.set('sk', 'S' + (Number(ctx.season) || 1));
        p.set('ep', String(Number(ctx.episode) || 1));
      } else {
        p.delete('sk');
        p.delete('ep');
      }
      // Bandit has no dub flag; drop any leftover anime-only params.
      p.delete('dub');
      p.delete('anilist');
      var qs = p.toString();
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
    } catch (_) {}
  }

  // Strip only the play params; keep ?page= and any other rail state.
  function clearPlayUrl() {
    if (!location.search) return;
    try {
      var p = new URLSearchParams(location.search);
      ['play', 'sk', 'ep', 'dub', 'anilist'].forEach(function (k) { p.delete(k); });
      var qs = p.toString();
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
    } catch (_) {}
  }

  // ── TV sidebar: Seasons + episodes in the shared player panel ───────
  // Reuses the anime player's #seasonSelectorContainer/#episodeListContainer,
  // so placement and theme styling match without touching page markup.
  var sideCtx = null;

  // Mid tier for seasons under 50 episodes: two titled tiles per row, padded
  // number over the title. .ml-side-ep's base layout lives in movielib.css, so
  // these selectors carry the extra class to win over it.
  var SIDE_MID_CSS = [
    '#episodeListContainer.ml-side-mid{display:grid;grid-template-columns:1fr 1fr;gap:8px;align-content:start;padding:4px 2px;}',
    '#episodeListContainer.ml-side-mid .ml-side-ep{display:flex;flex-direction:column;align-items:flex-start;justify-content:flex-start;gap:2px;margin:0;padding:10px 12px;text-align:left;}',
    '#episodeListContainer.ml-side-mid .ml-side-ep .ep-num{order:0;flex:none;font-size:.72rem;opacity:.65;font-weight:600;font-variant-numeric:tabular-nums;}',
    '#episodeListContainer.ml-side-mid .ml-side-ep .ep-name{order:1;width:100%;min-width:0;white-space:normal;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;font-size:.9rem;line-height:1.25;}',
  ].join('');
  (function injectSideMidCss() {
    if (document.getElementById('vwBanditSideCss')) return;
    var s = document.createElement('style');
    s.id = 'vwBanditSideCss';
    s.textContent = SIDE_MID_CSS;
    (document.head || document.documentElement).appendChild(s);
  })();

  function sideEls() {
    return {
      seasons: document.getElementById('seasonSelectorContainer'),
      list: document.getElementById('episodeListContainer'),
    };
  }

  function resetTvSidebar() {
    sideGen++;
    sideKey = '';
    sideSeason = 0;
    sideEpisode = 0;
    sideEpisodes = [];
    sideTitle = '';
    sideMovie = false;
    sideCtx = null;
    var e = sideEls();
    if (e.seasons) e.seasons.innerHTML = '';
    if (e.list) {
      e.list.innerHTML = '';
      e.list.classList.remove('ep-block-grid');
      e.list.classList.remove('ep-mid-grid');
      e.list.classList.remove('ml-side-mid');
    }
  }

  // Movies reuse the shared player sidebar: one lit row, no seasons select.
  // Always overwrites whatever a previous source (PitSport/anime/TV) left there.
  function renderMovieSidebar() {
    resetTvSidebar();
    sideMovie = true;
    var e = sideEls();
    if (!e.list) return;
    e.list.classList.remove('ep-block-grid');
    e.list.classList.remove('ep-mid-grid');
    e.list.classList.remove('ml-side-mid');
    e.list.innerHTML = '';
    var row = document.createElement('div');
    row.className = 'episode ml-side-ep active';
    row.dataset.episode = '1';
    row.dataset.season = '0';
    var name = document.createElement('span');
    name.className = 'ep-name';
    name.textContent = 'Movie';
    var num = document.createElement('span');
    num.className = 'ep-num';
    num.textContent = '#1';
    row.appendChild(name);
    row.appendChild(num);
    row.title = 'Movie';
    e.list.appendChild(row);
  }

  function sideStatus(text) {
    var e = sideEls();
    if (!e.list) return;
    e.list.innerHTML = '';
    if (!text) return;
    var d = document.createElement('div');
    d.className = 'ml-side-status';
    d.textContent = text;
    e.list.appendChild(d);
  }

  function sideLabel(text) {
    var d = document.createElement('div');
    d.className = 'ml-side-label';
    d.textContent = text;
    return d;
  }

  function waitTmdb() {
    return new Promise(function (resolve) {
      var left = 20;
      (function check() {
        if (typeof window.vidnestTmdb === 'function') return resolve(window.vidnestTmdb);
        if (--left <= 0) return resolve(null);
        setTimeout(check, 100);
      })();
    });
  }

  function setSideActive() {
    var list = document.getElementById('episodeListContainer');
    if (!list) return;
    var rows = list.querySelectorAll('.episode');
    for (var i = 0; i < rows.length; i++) {
      var on = Number(rows[i].dataset.season) === sideSeason &&
        Number(rows[i].dataset.episode) === sideEpisode;
      rows[i].classList.toggle('active', on);
      if (on) {
        try { rows[i].scrollIntoView({ block: 'nearest' }); } catch (_) {}
      }
    }
  }

  function playSideEpisode(season, episode) {
    var id = Number(sideKey);
    if (!id) return;
    sideSeason = Number(season) || 1;
    sideEpisode = Number(episode) || 1;
    setSideActive();
    if (typeof window.vwBanditPlay !== 'function') return;
    Promise.resolve(window.vwBanditPlay({
      tmdbId: id,
      kind: 'tv',
      season: sideSeason,
      episode: sideEpisode,
      title: sideTitle,
    })).catch(function () {});
  }

  async function loadEpisodes(id, season, gen, activeEp) {
    season = Number(season) || 1;
    sideSeason = season;
    sideEpisode = Number(activeEp) || 0;
    sideEpisodes = [];
    var e = sideEls();
    if (e.list) {
      e.list.classList.remove('ep-block-grid');
      e.list.classList.remove('ep-mid-grid');
      e.list.classList.remove('ml-side-mid');
    }
    sideStatus('Loading episodes…');
    var tmdb = await waitTmdb();
    if (gen !== sideGen || sideKey !== String(id) || sideSeason !== season) return;
    if (!tmdb) {
      sideStatus('TV data is unavailable right now.');
      toast('TV data is unavailable right now.');
      return;
    }
    var d = null;
    try { d = await tmdb('/tv/' + id + '/season/' + season, {}); } catch (_) {}
    if (gen !== sideGen || sideKey !== String(id) || sideSeason !== season) return;
    var eps = ((d && d.episodes) || []).filter(function (ep) {
      return ep && Number(ep.episode_number) > 0;
    }).sort(function (a, b) {
      return Number(a.episode_number) - Number(b.episode_number);
    });
    if (!eps.length) {
      sideStatus('No episodes found for this season.');
      toast('No episodes found for this season.');
      return;
    }
    sideEpisodes = eps.map(function (ep) { return Number(ep.episode_number); });
    // Keep a row lit and Prev/Next sane when the playing episode is absent
    // here: step down to the nearest episode, else the first one.
    var wantEp = sideEpisode;
    var pick = 0;
    for (var i = 0; i < sideEpisodes.length; i++) {
      if (sideEpisodes[i] <= wantEp) pick = sideEpisodes[i];
      else break;
    }
    sideEpisode = pick || sideEpisodes[0];
    var list = e.list;
    if (!list) return;
    list.innerHTML = '';
    var midMode = eps.length < 50;
    if (midMode) list.classList.add('ml-side-mid');
    var frag = document.createDocumentFragment();
    eps.forEach(function (ep) {
      var n = Number(ep.episode_number);
      var row = document.createElement('div');
      row.className = 'episode ml-side-ep';
      row.dataset.episodeIndex = String(n - 1);
      row.dataset.episode = String(n);
      row.dataset.season = String(season);
      var name = document.createElement('span');
      name.className = 'ep-name';
      var label = String(ep.name || '').trim();
      name.textContent = label && label !== 'Episode ' + n ? label : 'Episode ' + n;
      var num = document.createElement('span');
      num.className = 'ep-num';
      if (midMode) {
        // Compact titled tile: padded number above a two-line title.
        num.textContent = '#' + String(n).padStart(2, '0');
        row.appendChild(num);
        row.appendChild(name);
      } else {
        num.textContent = '#' + n;
        row.appendChild(name);
        row.appendChild(num);
      }
      row.title = name.textContent;
      row.addEventListener('click', function () { playSideEpisode(season, n); });
      frag.appendChild(row);
    });
    list.appendChild(frag);
    setSideActive();
  }

  async function loadSeasons(id, gen) {
    var e = sideEls();
    if (e.seasons) e.seasons.innerHTML = '';
    sideStatus('Loading seasons…');
    var tmdb = await waitTmdb();
    if (gen !== sideGen || sideKey !== String(id)) return;
    if (!tmdb) {
      sideStatus('TV data is unavailable right now.');
      toast('TV data is unavailable right now.');
      return;
    }
    var d = null;
    try { d = await tmdb('/tv/' + id, {}); } catch (_) {}
    if (gen !== sideGen || sideKey !== String(id)) return;
    // Bare VDT deep links carry no title; the show metadata is already here.
    if (!sideTitle && d && d.name) {
      sideTitle = d.name;
      var npt = document.getElementById('nowPlayingTitle');
      if (npt) npt.textContent = sideTitle;
    }
    var seasons = ((d && d.seasons) || []).filter(function (s) {
      return s && Number(s.season_number) > 0 && Number(s.episode_count) > 0;
    }).sort(function (a, b) {
      return Number(a.season_number) - Number(b.season_number);
    });
    if (!seasons.length) {
      sideStatus('No seasons found for this title.');
      toast('No episodes available for this series yet.');
      return;
    }
    var want = sideCtx || {};
    var start = Number(want.season) || 0;
    var found = seasons.some(function (s) { return Number(s.season_number) === start; });
    if (!found) start = Number(seasons[0].season_number);
    if (e.seasons) {
      e.seasons.innerHTML = '';
      e.seasons.appendChild(sideLabel('Seasons'));
      var select = document.createElement('select');
      select.id = 'seasonSelector';
      select.setAttribute('aria-label', 'Seasons');
      seasons.forEach(function (s) {
        var n = Number(s.season_number);
        var opt = document.createElement('option');
        opt.value = String(n);
        opt.textContent = 'Season ' + n;
        select.appendChild(opt);
      });
      select.value = String(start);
      select.addEventListener('change', function () {
        // Keep the playing episode as the active/Prev-Next base when the
        // browsed season has it; changing the dropdown alone does not play.
        loadEpisodes(Number(sideKey), Number(select.value) || start, sideGen, sideEpisode || 0);
      });
      e.seasons.appendChild(select);
    }
    loadEpisodes(id, start, gen, Number(want.episode) || 1);
  }

  function ensureTvSidebar(ctx) {
    sideCtx = ctx;
    var id = String(ctx.tmdbId);
    if (sideKey !== id) {
      resetTvSidebar();
      sideCtx = ctx;
      sideKey = id;
      sideTitle = ctx.title || '';
      loadSeasons(ctx.tmdbId, ++sideGen);
      return;
    }
    sideTitle = ctx.title || sideTitle;
    if (!ctx.title && sideTitle) {
      var npt = document.getElementById('nowPlayingTitle');
      if (npt) npt.textContent = sideTitle;
    }
    var wantSeason = Number(ctx.season) || 1;
    sideEpisode = Number(ctx.episode) || 1;
    if (sideSeason && wantSeason !== sideSeason) {
      loadEpisodes(ctx.tmdbId, wantSeason, sideGen, sideEpisode);
      return;
    }
    setSideActive();
  }

  function sideStep(dir) {
    if (!sideKey || !sideEpisodes.length) return;
    var idx = sideEpisodes.indexOf(sideEpisode);
    if (idx < 0) idx = dir > 0 ? -1 : 0;
    var next = idx + dir;
    if (next < 0) next = 0;
    if (next >= sideEpisodes.length) next = sideEpisodes.length - 1;
    var ep = sideEpisodes[next];
    if (ep === sideEpisode) return;
    playSideEpisode(sideSeason, ep);
  }

  function onSidePrevNext(e) {
    if (!sideKey) {
      // A movie's single row has no prev/next; block the page's own handlers
      // so they cannot step the stale list underneath.
      if (currentCtx && currentCtx.kind === 'movie') {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    sideStep(this.id === 'nextEpisode' ? 1 : -1);
  }

  function bindSideButtons() {
    ['prevEpisode', 'nextEpisode'].forEach(function (id) {
      var b = document.getElementById(id);
      if (!b || b.dataset.vwSideBound) return;
      b.dataset.vwSideBound = '1';
      b.addEventListener('click', onSidePrevNext, true);
    });
  }

  function normalize(input) {
    if (!input) return null;
    var tmdbId = Number(input.tmdbId || input.tmdb || input.id);
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) return null;
    var kind = input.kind === 'tv' ? 'tv' : 'movie';
    var season = kind === 'tv' ? Number(input.season) : 0;
    var episode = kind === 'tv' ? Number(input.episode) : 0;
    if (!Number.isInteger(season) || season < 0) season = 1;
    if (!Number.isInteger(episode) || episode < 0) episode = 1;
    return {
      tmdbId: tmdbId,
      kind: kind,
      season: season,
      episode: episode,
      title: input.title || '',
    };
  }

  function localBase() {
    try {
      var s = localStorage.getItem('vw_search_server');
      if (s) return String(s).replace(/\/+$/, '');
    } catch (_) {}
    return DEFAULT_BASE;
  }

  function banditBase() {
    try {
      if (typeof window.viroBackendBase === 'function') {
        return Promise.resolve(window.viroBackendBase()).then(function (b) {
          if (b) return String(b).replace(/\/+$/, '');
          return localBase();
        }, function () { return localBase(); });
      }
    } catch (_) {}
    return Promise.resolve(localBase());
  }

  var STREAM_CACHE_PREFIX = 'vw_streams_v3_';
  var STREAM_CACHE_TTL = 8 * 60 * 1000; // sidecar caches 10 min; keep safety margin
  var streamInflight = Object.create(null);
  function streamKey(ctx) {
    return ctx.tmdbId + '|' + ctx.kind +
      (ctx.kind === 'tv' ? '|' + (ctx.season || 1) + '|' + (ctx.episode || 1) : '');
  }
  function streamCacheGet(ctx) {
    try {
      var raw = localStorage.getItem(STREAM_CACHE_PREFIX + streamKey(ctx));
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || !Array.isArray(o.list) || !o.list.length) return null;
      var exp = o.exp || ((o.t || 0) + STREAM_CACHE_TTL);
      if (Date.now() > exp) {
        localStorage.removeItem(STREAM_CACHE_PREFIX + streamKey(ctx));
        return null;
      }
      var list = o.list;
      list._at = o.at || o.t || 0;
      list._stale = (Date.now() - list._at > 60000) &&
        list.some(function (s) { return s && s.available === false; });
      return list;
    } catch (_) { return null; }
  }
  function streamCachePut(ctx, list) {
    try {
      var now = Date.now();
      var pending = list.some(function (s) { return s && s.pending; });
      var unavailable = list.some(function (s) { return s && s.available === false; });
      // Pending/partial provider results must expire fast: a transient sidecar
      // miss cached for 8 minutes made VidFast look permanently unavailable.
      var ttl = pending ? 5000 : unavailable ? 45000 : STREAM_CACHE_TTL;
      localStorage.setItem(STREAM_CACHE_PREFIX + streamKey(ctx),
        JSON.stringify({ t: now, exp: now + ttl, at: list._at || now, list: list }));
    } catch (_) {}
  }
  function streamCacheClear(ctx) {
    try { localStorage.removeItem(STREAM_CACHE_PREFIX + streamKey(ctx)); } catch (_) {}
  }
  var hlsAuthHeaders = {};
  var streamPauseUntil = 0;
  function fetchStreamsResponse(url, signal, attempt) {
    return Promise.resolve(window.viroApiHeaders ? window.viroApiHeaders() : {})
      .catch(function () { return {}; })
      .then(function (headers) {
        hlsAuthHeaders = headers || {};
        return fetch(url, {
          headers: headers || {},
          signal: signal,
          mode: 'cors',
          cache: 'no-store',
        });
      })
      .then(function (r) {
        if (attempt >= 1) return r;
        if (r.status === 401 && window.viroClearApiToken) {
          try { window.viroClearApiToken(); } catch (_) {}
          return fetchStreamsResponse(url, signal, 1);
        }
        if (r.status === 429) {
          var ra = parseInt(r.headers && r.headers.get && r.headers.get('Retry-After'), 10);
          var wait = Math.min(5, Math.max(1, ra || 2));
          streamPauseUntil = Math.max(streamPauseUntil, Date.now() + wait * 1000);
          return new Promise(function (res) { setTimeout(res, wait * 1000); })
            .then(function () { return fetchStreamsResponse(url, signal, 1); });
        }
        return r;
      });
  }
  function fetchStreamsRaw(ctx, force) {
    var key = streamKey(ctx);
    var cached = force ? null : streamCacheGet(ctx);
    if (cached) {
      return Promise.resolve(window.viroApiHeaders ? window.viroApiHeaders() : {})
        .catch(function () { return {}; })
        .then(function (h) { hlsAuthHeaders = h || {}; return cached; });
    }
    if (!force && streamInflight[key]) return streamInflight[key];
    var p = banditBase().then(function (base) {
      var qs = new URLSearchParams({ tmdb: String(ctx.tmdbId) });
      if (ctx.kind === 'tv') {
        qs.set('season', String(ctx.season));
        qs.set('episode', String(ctx.episode));
      }
      if (force) {
        // Ask vwsearch for the full both-provider merge and bypass the
        // ViroBox ext_api cache with a changing query key.
        qs.set('full', '1');
        qs.set('_', String(Date.now()));
      }
      var url = base + '/library/streams?' + qs.toString();
      var wait = streamPauseUntil - Date.now();
      return (wait > 0
        ? new Promise(function (res) { setTimeout(res, Math.min(wait, 5000)); })
        : Promise.resolve()
      ).then(function () {
        var ctrl = new AbortController();
        var tid = setTimeout(function () { try { ctrl.abort(); } catch (_) {} }, 95000);
        return fetchStreamsResponse(url, ctrl.signal, 0).then(function (r) {
          if (r.status === 404) {
            var e = new Error('no sources');
            e.noSources = true;
            throw e;
          }
          if (!r.ok) throw new Error('streams ' + r.status);
          return r.json();
        }).then(function (d) {
          var list = d && Array.isArray(d.streams) ? d.streams.map(function (s) {
            if (!s) return null;
            if (!s.source) s.source = (d && d.server) || '';
            if (s.available === false) { s._unavailable = true; return s; }
            if (!s.url && s.proxyPath) { s.url = base + s.proxyPath; s._proxy = true; }
            if (s.url) s.available = true;
            return s;
          }).filter(function (s) { return s && (s.available === false || s.url); }) : [];
          if (!list.some(function (s) { return s && s.available !== false && s.url; })) {
            var e = new Error('no sources');
            e.noSources = true;
            throw e;
          }
          var respAt = Number(d && d.at) || 0;
          list._at = respAt || Date.now();
          list._stale = list.some(function (s) { return s && s.available === false; }) &&
            (!respAt || Date.now() - respAt > 60000);
          streamCachePut(ctx, list);
          return list;
        }).finally(function () {
          clearTimeout(tid);
        });
      });
    });
    streamInflight[key] = p;
    p.then(function () { delete streamInflight[key]; }, function () { delete streamInflight[key]; });
    return p;
  }
  function fetchStreams(ctx, token) {
    return fetchStreamsRaw(ctx).then(function (list) {
      return token === playToken ? list : null;
    });
  }
  // Warm a movie/TV stream from card hover/focus or the watchlist idle pass.
  // Shares the in-flight request with the real click and persists the result
  // for 8 min so repeat clicks are instant. Coalesce fast hover sweeps into
  // one trailing request so crossing a row cannot fire a dozen lookups at once.
  var prefetchTimer = 0, prefetchNext = null;
  window.vwPrefetchStreams = function (input) {
    var ctx = normalize(input);
    if (!ctx) return;
    if (Date.now() < streamPauseUntil || streamCacheGet(ctx)) return;
    prefetchNext = ctx;
    if (prefetchTimer) return;
    prefetchTimer = setTimeout(function () {
      prefetchTimer = 0;
      var next = prefetchNext;
      prefetchNext = null;
      if (!next || Date.now() < streamPauseUntil || streamCacheGet(next)) return;
      try { loadHls(); } catch (_) {}
      fetchStreamsRaw(next).catch(function () {});
    }, 220);
  };

  // Quality labels like "4K" do not parseInt; treat them as the best tier so
  // they are not silently ranked below a 1080p stream.
  function qualityRank(s) {
    var q = parseInt(s && s.quality, 10);
    if (isFinite(q)) return q;
    if (/4k|2160|uhd|high[- ]?res/i.test(String((s && s.quality) || ''))) return Infinity;
    return 0;
  }

  function pickStream(streams, tried) {
    // Skip sources already tried this session (multi-source failover: proxy
    // streams go through our backend and need auth headers; direct CDN
    // streams play without an extra hop, so rank them first regardless of
    // advertised quality).
    var best = null;
    var bestScore = -Infinity;
    var bestAny = null;
    var bestAnyScore = -Infinity;
    (streams || []).forEach(function (s) {
      if (!s || s.available === false || !s.url) return;
      var score = (s._proxy ? 0 : 1000000) + qualityRank(s);
      if (!bestAny || score > bestAnyScore) { bestAny = s; bestAnyScore = score; }
      if (tried && tried[s.url]) return;
      if (!best || score > bestScore) {
        best = s;
        bestScore = score;
      }
    });
    return best || bestAny;
  }

  function addTracks(v, subs) {
    var tracks = (subs || [])
      .filter(function (s) { return s && s.url && String(s.type || 'vtt').toLowerCase() === 'vtt'; })
      .map(function (s) { return { label: s.label || s.lang || 'Subtitles', file: s.url }; });
    if (playerUI && playerUI.setSubtitleTracks) {
      playerUI.setSubtitleTracks(tracks); // file-based mode; also clears stale tracks
      return;
    }
    Array.prototype.slice.call(v.querySelectorAll('track')).forEach(function (t) { t.remove(); });
    tracks.forEach(function (t) {
      var el = document.createElement('track');
      el.kind = 'subtitles';
      el.src = t.file;
      el.label = t.label;
      v.appendChild(el);
    });
  }

  // ── SubSource fallback subtitles ──────────────────────────────────────
  // Picked streams sometimes carry no subtitle tracks. Search goes through
  // virobox (/api/vc-subsource/*, login-gated; the SubSource API key lives
  // server-side in virobox config — zero Cloudflare Worker requests).
  // Registered as the custom player's "Fetch subtitles" menu-row handler
  // (custom-player-ui.js); the row is hidden when no handler is registered.
  var subFetchToken = 0;

  // Mirrors viro-account.js authBase().
  function ssBase() {
    try {
      var o = localStorage.getItem("vw_auth_base");
      if (o) return String(o).replace(/\/+$/, "");
    } catch (_) {}
    return "https://virobox.cc/api";
  }

  function hideSubFetch() {
    subFetchToken++;
    if (playerUI && playerUI.setSubtitleFetchHandler) playerUI.setSubtitleFetchHandler(null);
    if (playerUI && playerUI.setTranslateOptions) playerUI.setTranslateOptions(null);
  }

  // ── Auto-translate an existing subtitle track (sidecar Argos) ──
  var LANG_CODES = {
    english: 'en', french: 'fr', spanish: 'es', german: 'de', italian: 'it',
    portuguese: 'pt', russian: 'ru', japanese: 'ja', korean: 'ko',
    chinese: 'zh', arabic: 'ar', hindi: 'hi', dutch: 'nl', polish: 'pl',
    turkish: 'tr', ukrainian: 'uk', swedish: 'sv',
  };

  function langCodeOf(s) {
    var l = String((s && s.lang) || '').toLowerCase().trim();
    if (LANG_CODES[l]) return LANG_CODES[l];
    if (/^[a-z]{2,3}$/.test(l)) return l;
    var lb = String((s && s.label) || '').toLowerCase();
    for (var k in LANG_CODES) if (lb.indexOf(k) >= 0) return LANG_CODES[k];
    return 'en';
  }

  function parseVttCues(vtt) {
    var cues = [];
    String(vtt).replace(/^\ufeff/, '').split(/\r?\n\r?\n+/).forEach(function (b) {
      var lines = b.split(/\r?\n/);
      var ti = -1;
      for (var i = 0; i < lines.length; i++) if (lines[i].indexOf('-->') >= 0) { ti = i; break; }
      if (ti < 0) return;
      cues.push({ timing: lines[ti].trim(), text: lines.slice(ti + 1).join(' ').trim() });
    });
    return cues;
  }

  function translatePost(base, headers, from, to, text) {
    var ctrl = new AbortController();
    var tid = setTimeout(function () { try { ctrl.abort(); } catch (_) {} }, 180000);
    return fetch(base + '/translate', {
      method: 'POST', signal: ctrl.signal, cache: 'no-store',
      headers: Object.assign({}, headers, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ from: from, to: to, text: text }),
    }).then(function (r) {
      clearTimeout(tid);
      if (!r.ok) throw new Error('translate ' + r.status);
      return r.json();
    }).then(function (d) { return (d && d.text) || ''; });
  }

  function translateCuesInBatches(base, headers, from, to, cues, token) {
    var out = new Array(cues.length);
    var chain = Promise.resolve();
    for (var start = 0; start < cues.length; start += 200) {
      (function (s0) {
        chain = chain.then(function () {
          if (token !== playToken) return;
          var batch = cues.slice(s0, s0 + 200);
          var joined = batch.map(function (c) { return c.text; }).join('\n');
          return translatePost(base, headers, from, to, joined).then(function (res) {
            var lines = String(res).split('\n');
            if (lines.length === batch.length) {
              batch.forEach(function (c, i) { out[s0 + i] = lines[i]; });
              return;
            }
            // Line drift: per-cue fallback for this batch.
            var c2 = Promise.resolve();
            batch.forEach(function (c, i) {
              c2 = c2.then(function () {
                if (token !== playToken) return;
                return translatePost(base, headers, from, to, c.text).then(function (r2) {
                  out[s0 + i] = String(r2).replace(/\n+/g, ' ').trim() || c.text;
                });
              });
            });
            return c2;
          });
        });
      })(start);
    }
    return chain.then(function () { return out; });
  }

  function translateTrack(srcTrack, srcCode, toCode, toLabel, token) {
    return fetch(srcTrack.url).then(function (r) {
      if (!r.ok) throw new Error('subs ' + r.status);
      return r.text();
    }).then(function (vtt) {
      var cues = parseVttCues(vtt);
      if (!cues.length) throw new Error('no cues');
      return banditBase().then(function (base) {
        return Promise.resolve(window.viroApiHeaders ? window.viroApiHeaders() : {}).then(function (headers) {
          return translateCuesInBatches(base, headers, srcCode, toCode, cues, token);
        });
      }).then(function (translated) {
        if (token !== playToken) return [];
        var out = 'WEBVTT\n\n' + cues.map(function (c, i) {
          return c.timing + '\n' + (translated[i] || c.text);
        }).join('\n\n') + '\n';
        toast('Translated subtitles added — pick "' + toLabel + ' (auto)" in the Subtitles menu');
        return [{ label: toLabel + ' (auto)', file: 'data:text/vtt;charset=utf-8,' + encodeURIComponent(out) }];
      });
    }).catch(function () {
      toast('Auto-translate failed — try again');
      return [];
    });
  }

  function registerTranslate(ctx, token, best) {
    if (!playerUI || !playerUI.setTranslateOptions) return;
    var vttOnly = function (list) {
      return (list || []).filter(function (s) {
        return s && s.url && String(s.type || 'vtt').toLowerCase() === 'vtt';
      });
    };
    var subs = vttOnly(best.subtitles);
    if (!subs.length && currentStreams) {
      // Playing stream has no subs (e.g. VidFast 2160p beat the bandit
      // stream that carries them): translate from another source's track.
      for (var i = 0; i < currentStreams.length && !subs.length; i++) {
        subs = vttOnly(currentStreams[i].subtitles);
      }
    }
    if (!subs.length) { playerUI.setTranslateOptions(null); return; }
    var srcTrack = subs.filter(function (s) { return langCodeOf(s) === 'en'; })[0] || subs[0];
    var srcCode = langCodeOf(srcTrack);
    banditBase().then(function (base) {
      return Promise.resolve(window.viroApiHeaders ? window.viroApiHeaders() : {}).then(function (headers) {
        var ctrl = new AbortController();
        var tid = setTimeout(function () { try { ctrl.abort(); } catch (_) {} }, 30000);
        return fetch(base + '/translate/languages', { headers: headers, signal: ctrl.signal, cache: 'no-store' })
          .then(function (r) { clearTimeout(tid); return r.ok ? r.json() : null; })
          .catch(function () { clearTimeout(tid); return null; });
      });
    }).then(function (d) {
      if (token !== playToken || !d || !Array.isArray(d.pairs)) return;
      var langs = d.pairs.filter(function (p) { return p.from === srcCode; })
        .map(function (p) { return { code: p.to, label: p.toName || p.to }; });
      if (!langs.length) return;
      playerUI.setTranslateOptions({
        languages: langs,
        onPick: function (code) {
          var hit = langs.filter(function (l) { return l.code === code; })[0];
          return translateTrack(srcTrack, srcCode, code, hit ? hit.label : code, token);
        },
      });
    }).catch(function () {});
  }

  function prettyLang(lang) {
    return String(lang || 'Unknown').replace(/_/g, ' ')
      .replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }

  function fetchSubSourceTracks(ctx) {
    if (!ctx || !ctx.title) {
      toast('No title to search for subtitles');
      return Promise.resolve([]);
    }
    var sess = "";
    try { sess = (window.vwAccount && window.vwAccount.session()) || ""; } catch (_) {}
    if (!sess) {
      toast('Log in to fetch subtitles');
      return Promise.resolve([]);
    }
    var myToken = ++subFetchToken;
    var base = ssBase();
    var origin = base.replace(/\/api$/, "");
    var qs = new URLSearchParams({
      title: ctx.title || '',
      type: ctx.kind === 'tv' ? 'tv' : 'movie',
    });
    if (ctx.kind === 'tv') { qs.set('s', String(ctx.season)); qs.set('e', String(ctx.episode)); }
    var ctrl = new AbortController();
    var tid = setTimeout(function () { try { ctrl.abort(); } catch (_) {} }, 20000);
    return fetch(base + '/vc-subsource/search?' + qs.toString(), {
      signal: ctrl.signal, cache: 'no-store',
      headers: { Authorization: 'Bearer ' + sess },
    })
      .then(function (r) {
        clearTimeout(tid);
        if (!r.ok) throw new Error('subs ' + r.status);
        return r.json();
      })
      .then(function (d) {
        if (myToken !== subFetchToken || ctx !== currentCtx) return [];
        // Up to 3 per language: first-per-language picks are sometimes
        // mislabeled uploads (an "english" entry with Bulgarian cues).
        // Release tag from the server label keeps same-language rows apart.
        var byLang = new Map();
        ((d && d.subtitles) || []).forEach(function (s) {
          var k = String((s && s.lang) || '').toLowerCase();
          if (!k || !s.file) return;
          if (!byLang.has(k)) byLang.set(k, []);
          if (byLang.get(k).length < 3) byLang.get(k).push(s);
        });
        var tracks = [];
        [...byLang.keys()]
          .sort(function (a, b) {
            if (a === 'english') return -1;
            if (b === 'english') return 1;
            return a.localeCompare(b);
          })
          .forEach(function (k) {
            byLang.get(k).forEach(function (s) {
              if (tracks.length >= 96) return;
              var f = s.file || "";
              // playerUI fetches track files with the account Bearer header;
              // never put the session token in a URL.
              if (f.charAt(0) === '/') f = origin + f;
              var m = String(s.label || '').match(/\(([^)]+)\)/);
              var tag = m ? ' · ' + m[1].slice(0, 28) : '';
              tracks.push({
                label: prettyLang(s.lang) + tag,
                file: f,
                headers: { Authorization: 'Bearer ' + sess },
              });
            });
          });
        if (tracks.length) toast(tracks.length + ' subtitles fetched — pick one in the Subtitles menu');
        else toast('No subtitles found for this title');
        return tracks;
      })
      .catch(function () {
        clearTimeout(tid);
        if (myToken === subFetchToken) toast('Subtitle search failed — try again');
        return [];
      });
  }

  function maybeShowSubFetch(ctx, token, best) {
    // Always offer the fetch row (logged-in users may want a different
    // release's subs even when the stream carries its own); the handler
    // itself gates on login/title at click time. Never gate registration
    // on ctx.title — several click paths pass an empty one.
    if (!ctx || !playerUI || !playerUI.setSubtitleFetchHandler) {
      hideSubFetch();
      return;
    }
    playerUI.setSubtitleFetchHandler(function () { return fetchSubSourceTracks(ctx); });
  }


  function posKey(ctx) {
    return POS_PREFIX + ctx.kind + '_' + ctx.tmdbId + '_s' + (ctx.season || 0) + 'e' + (ctx.episode || 0);
  }

  function loadPos(key) {
    try {
      var n = parseFloat(localStorage.getItem(key));
      return isFinite(n) && n > 0 ? n : 0;
    } catch (_) { return 0; }
  }

  function savePos(key, t) {
    try { localStorage.setItem(key, String(Math.floor(t))); } catch (_) {}
  }

  function clearPos(key) {
    try { localStorage.removeItem(key); } catch (_) {}
  }

  var lastPosSec = 0;
  function onTimeUpdate() {
    var v = document.getElementById('vwBanditPlayer');
    if (!v || !currentKey || !isFinite(v.duration) || v.duration <= 0) return;
    if (Date.now() - lastSave < 5000) return;
    lastSave = Date.now();
    if (v.currentTime < 1) return;
    if (v.duration - v.currentTime <= 30) clearPos(currentKey);
    else savePos(currentKey, v.currentTime);
    // Watchlist progress + accumulated seconds (stats/CW cards, synced).
    if (currentCtx && typeof window.vwlSetProgress === 'function') {
      var delta = v.currentTime - lastPosSec;
      if (!(delta > 0) || delta > 10) delta = 0;
      window.vwlSetProgress(cwKeyOf(currentCtx), {
        season: Number(currentCtx.season) || 1,
        ep: Number(currentCtx.episode) || 1,
        pos_s: Math.floor(v.currentTime),
        dur_s: Math.floor(v.duration),
      }, delta);
    }
    lastPosSec = v.currentTime;
    // Mirror pos/dur onto the CW entry for progress bars + time-left.
    try {
      var cwList = readCW();
      for (var ci = 0; ci < cwList.length; ci++) {
        var ce = cwList[ci];
        if (ce && currentCtx && ce.mov === cwKeyOf(currentCtx) &&
            ce.season === (currentCtx.kind === 'tv' ? 'S' + (Number(currentCtx.season) || 1) : '') &&
            Number(ce.ep) === (currentCtx.kind === 'tv' ? (Number(currentCtx.episode) || 1) - 1 : 0)) {
          ce.pos_s = Math.floor(v.currentTime);
          ce.dur_s = Math.floor(v.duration);
          writeCW(cwList);
          break;
        }
      }
    } catch (_) {}
  }

  function applyResume(v) {
    if (resumeApplied || !currentKey) return;
    resumeApplied = true;
    var saved = loadPos(currentKey);
    if (!(saved > 10)) return;
    if (isFinite(v.duration) && v.duration > 0 && v.duration - saved <= 30) {
      clearPos(currentKey);
      return;
    }
    try { v.currentTime = Math.max(0, saved - 5); } catch (_) {}
  }

  function destroyHls() {
    if (hls) {
      try { hls.destroy(); } catch (_) {}
      hls = null;
    }
  }

  function spinnerOff() {
    if (spinner()) spinner().style.display = 'none';
  }

  function showBandit(ctx) {
    // Hide the iframe FIRST: attaching the custom UI while it still takes
    // flex space squeezes the frame, and the video can come up tiny on
    // cold deeplink opens (attach-time layout is never re-measured).
    var f0 = iframe();
    if (f0) f0.style.display = 'none';
    var v = banditVideo();
    if (!v) return null;
    var f = iframe();
    if (f) {
      f.style.display = 'none';
      try { f.src = 'about:blank#vwbandit-0'; } catch (_) {}
    }
    var fr = frameEl();
    if (fr) {
      fr.style.display = '';
      if (fr.parentNode) fr.parentNode.classList.add('vw-bandit-on');
    }
    // Nothing else opens the player box for a VD title, so the controls would
    // render inside a display:none container. Same open shape as content.js.
    var ep = document.getElementById('episodeContainer');
    if (ep) ep.style.display = 'flex';
    document.body.classList.add('modal-open');
    // Re-assert full-frame sizing once layout settles (cold opens attach
    // the player while the container is still display:none / squeezed).
    requestAnimationFrame(function () {
      v.style.width = '100%';
      v.style.height = '100%';
    });
    // Resolve title/image first (title-less plays from search/deeplink
    // paths), then notify watchlist.js via the same vw-nowplaying contract
    // content.js uses for anime — its player-controls Watchlist button
    // reads title/image from this detail (or mediaData).
    var resolvedTitle = (ctx && ctx.title) || '';
    var resolvedImage = '';
    if (ctx) {
      var md = window.mediaData || {};
      var kk = cwKeyOf(ctx);
      var info = (md.movies && md.movies[kk]) || (md.shows && md.shows[kk]) || (md.anime && md.anime[kk]);
      if (info) {
        if (!resolvedTitle && info.title) { resolvedTitle = info.title; ctx.title = resolvedTitle; }
        resolvedImage = info.image || info.img || info.poster || (info.poster_path ? TMDB_IMG + info.poster_path : '');
      }
    }
    var npt = document.getElementById('nowPlayingTitle');
    if (npt) npt.textContent = resolvedTitle;
    if (ctx) {
      try {
        window.dispatchEvent(new CustomEvent('vw-nowplaying', {
          detail: {
            cat: ctx.kind === 'tv' ? 'shows' : 'movies',
            mov: cwKeyOf(ctx),
            season: ctx.kind === 'tv' ? 'S' + (Number(ctx.season) || 1) : '',
            ep: ctx.kind === 'tv' ? (Number(ctx.episode) || 1) - 1 : 0,
            dubbed: false,
            title: resolvedTitle,
            image: resolvedImage,
          },
        }));
      } catch (_) {}
    }
    // megaplay-backup teardown may re-show the iframe right after our sentinel
    // lands in it — re-assert once the dust settles (pitsport-live.js:483).
    setTimeout(function () {
      var f2 = iframe();
      if (f2 && frameEl() && frameEl().style.display !== 'none') f2.style.display = 'none';
    }, 50);
    return v;
  }

  function hideBandit(restore) {
    var fr = frameEl();
    if (fr) {
      fr.style.display = 'none';
      if (fr.parentNode) fr.parentNode.classList.remove('vw-bandit-on');
    }
    if (!restore) return;
    var f = iframe();
    if (f) {
      f.style.display = '';
      try { f.src = 'about:blank'; } catch (_) {}
    }
  }

  var sessionCleanup = null; // tears down the live session's stall guard/timers

  function stopSession() {
    var c = sessionCleanup;
    sessionCleanup = null;
    if (c) { try { c(); } catch (_) {} }
  }

  function startSession(ctx, token, resolvePlay) {
    var attempts = 0;
    var triedUrls = {}; // sources already attempted this session (failover)
    var forcedSourceIdx = null; // user-picked source for the next attempt
    var pendingSeek = null; // resume position after a source switch
    var started = false;
    var finished = false;
    var stallTimer = null;
    var attemptCleanup = null;
    var refreshTimer = null;
    var refreshSeq = 0;
    var v = document.getElementById('vwBanditPlayer');
    if (!v) {
      if (resolvePlay) resolvePlay(false);
      return;
    }

    function stopStallGuard() {
      if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
    }

    sessionCleanup = function () {
      stopStallGuard();
      if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
      refreshSeq++;
      if (attemptCleanup) { attemptCleanup(); attemptCleanup = null; }
    };

    function finish(ok) {
      if (finished) return;
      finished = true;
      // Success keeps the stall guard live for the rest of playback; a failed
      // session tears everything down.
      if (!ok) stopSession();
      if (currentResolve === resolvePlay) currentResolve = null;
      try { resolvePlay(!!ok); } catch (_) {}
    }

    function failFinal(message) {
      forcedSourceIdx = null;
      destroyHls();
      if (!started && currentCtx) streamCacheClear(currentCtx);
      spinnerOff();
      toast(message);
      if (!started) finish(false);
    }

    function retryOrFail(message) {
      destroyHls();
      if (token !== playToken) return;
      if (attempts < 2) {
        toast('Reconnecting stream...');
        setTimeout(attempt, 600);
        return;
      }
      failFinal(message);
    }

    // Post-start stall guard (ported from pitsport-live.js:587): a starved
    // stream can freeze without any fatal hls error. An unpaused video that
    // stops advancing for 10s takes the bounded restart path; a user pause
    // sets v.paused and is never touched.
    function startStallGuard() {
      if (stallTimer) return;
      var lastTime = v.currentTime;
      var lastMoveAt = Date.now();
      stallTimer = setInterval(function () {
        if (token !== playToken) { stopStallGuard(); return; }
        if (v.paused || v.readyState < 2) { lastTime = v.currentTime; lastMoveAt = Date.now(); return; }
        if (Math.abs(v.currentTime - lastTime) > 0.25) {
          lastTime = v.currentTime;
          lastMoveAt = Date.now();
          return;
        }
        if (Date.now() - lastMoveAt >= 10000) {
          stopStallGuard();
          console.warn('[bandit] post-start stall at ' + v.currentTime.toFixed(1) + 's readyState=' + v.readyState);
          retryOrFail('Stream interrupted');
        }
      }, 1000);
    }

    // User picked a different source in the menu: restart playback from
    // that source at the current position (fresh attempt budget).
    function switchSource(idx) {
      if (!currentStreams || !currentStreams[idx] || currentStreams[idx].available === false || token !== playToken) return;
      pendingSeek = v.currentTime;
      forcedSourceIdx = idx;
      attempts = 0;
      stopStallGuard();
      destroyHls();
      if (attemptCleanup) { attemptCleanup(); attemptCleanup = null; }
      try { v.pause(); v.removeAttribute('src'); v.load(); } catch (_) {}
      attempt();
    }

    function attachNative(best) {
      addTracks(v, best.subtitles);
      maybeShowSubFetch(ctx, token, best);
      registerTranslate(ctx, token, best);
      v.src = best.url;
      var onErr = function () {
        v.removeEventListener('error', onErr);
        if (token !== playToken) return;
        retryOrFail(started ? 'Stream interrupted' : 'Playback failed');
      };
      v.addEventListener('error', onErr);
      v.play().catch(function () {});
    }

    function attempt() {
      if (token !== playToken) return;
      attempts++;
      var myRefresh = ++refreshSeq;
      if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
      if (attemptCleanup) { attemptCleanup(); attemptCleanup = null; }
      var attemptStarted = false;
      var nudge = null;
      var startTimer = null;

      function clearAttemptTimers() {
        if (nudge) { clearInterval(nudge); nudge = null; }
        if (startTimer) { clearTimeout(startTimer); startTimer = null; }
        v.removeEventListener('playing', onAttemptPlaying);
      }

      function onAttemptPlaying() {
        if (token !== playToken) return;
        attemptStarted = true;
        forcedSourceIdx = null;
        clearAttemptTimers();
        spinnerOff();
        v.style.width = '100%';
        v.style.height = '100%';
        applyResume(v);
        if (pendingSeek != null && isFinite(pendingSeek)) {
          try { v.currentTime = pendingSeek; } catch (_) {}
          pendingSeek = null;
        }
        if (!started) {
          started = true;
          finish(true);
          setWatchingNow(ctx);
        }
        // Every successful start, including TV episode switches and retries.
        saveContinueWatching(ctx);
        syncPlayUrl(ctx);
        startStallGuard();
      }
      attemptCleanup = clearAttemptTimers;
      v.addEventListener('playing', onAttemptPlaying);

      fetchStreams(ctx, token).then(function (streams) {
        if (token !== playToken) { clearAttemptTimers(); return; }
        if (!streams) return;
        currentStreams = streams;
        var best = (forcedSourceIdx != null && streams[forcedSourceIdx] && streams[forcedSourceIdx].available !== false)
          ? streams[forcedSourceIdx] : pickStream(streams, triedUrls);
        if (forcedSourceIdx != null && best !== streams[forcedSourceIdx]) forcedSourceIdx = null;
        if (!best) {
          failFinal(NO_SOURCES);
          return;
        }
        activeStream = best;
        triedUrls[best.url] = true;
        function sourceOpts(list) {
          return list.map(function (s, i) {
            var name = s.source || ('Source ' + (i + 1));
            var state = s.available === false ? (s.pending ? 'Loading…' : 'Unavailable') : 'Available';
            return { label: name + ' |-| ' + state, disabled: s.available === false };
          });
        }
        if (playerUI && playerUI.setSourceOptions) {
          playerUI.setSourceOptions(sourceOpts(streams), streams.indexOf(best), function (idx) { switchSource(idx); });
        }
        if (streams._stale || streams.some(function (s) { return s && s.pending; })) {
          var refreshLeft = 2;
          var refreshFull = function () {
            refreshTimer = null;
            if (token !== playToken || myRefresh !== refreshSeq) return;
            fetchStreamsRaw(ctx, true).then(function (fresh) {
              if (token !== playToken || myRefresh !== refreshSeq || !fresh || !fresh.length) return;
              currentStreams = fresh;
              var pickIdx = 0;
              for (var fi = 0; fi < fresh.length; fi++) {
                if (fresh[fi] && fresh[fi].available !== false &&
                    fresh[fi].source === activeStream.source &&
                    (fresh[fi].quality || '') === (activeStream.quality || '')) { pickIdx = fi; break; }
              }
              if (!fresh[pickIdx] || fresh[pickIdx].available === false) {
                for (var fj = 0; fj < fresh.length; fj++) {
                  if (fresh[fj] && fresh[fj].available !== false && fresh[fj].url) { pickIdx = fj; break; }
                }
              }
              if (playerUI && playerUI.setSourceOptions) {
                playerUI.setSourceOptions(sourceOpts(fresh), pickIdx, function (idx) { switchSource(idx); });
              }
              if (fresh.some(function (s) { return s && s.pending; }) && refreshLeft-- > 0) {
                refreshTimer = setTimeout(refreshFull, 2500);
              }
            }).catch(function () {});
          };
          refreshTimer = setTimeout(refreshFull, 1800);
        }
        v.dataset.vwPreviewSrc = best.url; // seek-hover preview thumbnail
        loadHls().then(function (Hls) {
          if (token !== playToken) { clearAttemptTimers(); return; }
          if (!Hls || !Hls.isSupported()) {
            if (v.canPlayType('application/vnd.apple.mpegurl')) {
              attachNative(best);
              return;
            }
            retryOrFail('Playback failed');
            return;
          }

          addTracks(v, best.subtitles);
          maybeShowSubFetch(ctx, token, best);
          registerTranslate(ctx, token, best);
          destroyHls();
          var instance = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            maxBufferLength: 30,
            backBufferLength: 10,
            manifestLoadingTimeOut: 25000,
            levelLoadingTimeOut: 30000,
            fragLoadingMaxRetry: 4,
            xhrSetup: function (xhr, url) {
              if (!/\/api\/vw\//.test(url || '')) return;
              var applyAuth = function () {
                if (xhr.readyState < 1) return; // must run after open()
                var auth = hlsAuthHeaders;
                try {
                  var tok = JSON.parse(sessionStorage.getItem('vw_api_token') || 'null');
                  if (tok && tok.token && tok.exp > Date.now() + 60000) {
                    auth = { Authorization: 'VWToken ' + tok.token };
                  }
                } catch (_) {}
                for (var k in auth) {
                  if (auth[k]) {
                    try { xhr.setRequestHeader(k, auth[k]); } catch (_) {}
                  }
                }
              };
              applyAuth();
              if (!xhr._vwAuthHooked) {
                xhr._vwAuthHooked = true;
                var origOpen = xhr.open;
                xhr.open = function () {
                  var r = origOpen.apply(xhr, arguments);
                  applyAuth();
                  return r;
                };
              }
            },
          });
          hls = instance;
          instance.loadSource(best.url);
          instance.attachMedia(v);
          var nudges = 0;
          nudge = setInterval(function () {
            if (token !== playToken || instance !== hls) { clearInterval(nudge); nudge = null; return; }
            if (v.paused && v.readyState >= 3 && nudges < 14) {
              nudges++;
              v.play().catch(function () {});
            }
          }, 700);
          // Attempt-local flag: a session that already started once (attempt 1)
          // must not let a silently stalled attempt 2 hang forever.
          startTimer = setTimeout(function () {
            startTimer = null;
            if (token !== playToken || instance !== hls) return;
            if (!attemptStarted) retryOrFail('Playback failed');
          }, best && best._proxy ? 35000 : 20000);
          instance.on(Hls.Events.MANIFEST_PARSED, function () {
            if (token !== playToken || instance !== hls) return;
            v.play().catch(function () {});
            if (playerUI && playerUI.setQualityOptions && instance.levels && instance.levels.length > 1) {
              var heights = [];
              instance.levels.forEach(function (l) { if (l.height && heights.indexOf(l.height) < 0) heights.push(l.height); });
              heights.sort(function (a, b) { return b - a; });
              var opts = [{ value: 'auto', label: 'Auto' }];
              heights.forEach(function (h) { opts.push({ value: String(h), label: h + 'p' }); });
              playerUI.setQualityOptions(opts, 'auto', function (val) {
                if (token !== playToken || hls !== instance || !instance.levels) return;
                if (val === 'auto') {
                  instance.autoLevelCapping = -1;
                  instance.currentLevel = -1;
                  return;
                }
                var idx = -1;
                var bestH = -1;
                instance.levels.forEach(function (l, i) {
                  if (l.height <= Number(val) && l.height > bestH) {
                    bestH = l.height;
                    idx = i;
                  }
                });
                if (idx === -1) idx = 0;
                instance.autoLevelCapping = idx;
                instance.currentLevel = idx;
              });
            }
          });
          instance.on(Hls.Events.ERROR, function (_e, d) {
            if (token !== playToken || instance !== hls || !d || !d.fatal) return;
            clearAttemptTimers();
            var why = [d.type, d.details].filter(Boolean).join('/') || 'fatal';
            console.warn('[bandit] hls fatal:', why);
            retryOrFail(started ? 'Stream interrupted' : 'Playback failed');
          });
        }).catch(function () {
          if (token !== playToken) return;
          retryOrFail('Playback failed');
        });
      }).catch(function (e) {
        if (token !== playToken) return;
        if (e && e.noSources) {
          failFinal(NO_SOURCES);
          return;
        }
        console.warn('[bandit] streams fetch failed:', e && e.message ? e.message : e);
        retryOrFail('Playback failed');
      });
    }

    attempt();
  }

  function downloadVideoHandler(setStatus) {
    if (!currentCtx) {
      toast('Open a movie or episode before downloading');
      return Promise.reject(new Error('nothing selected'));
    }
    var ctx = currentCtx;
    var source = (activeStream && activeStream.source) ? String(activeStream.source) : 'auto';
    if (source === 'auto' && Array.isArray(currentStreams)) {
      for (var si = 0; si < currentStreams.length; si++) {
        var cs = currentStreams[si];
        if (cs && cs.available !== false && cs.source) { source = String(cs.source); break; }
      }
    }
    var baseUrl = '';
    return banditBase().then(function (base) {
      baseUrl = base;
      var qs = new URLSearchParams({
        tmdb: String(ctx.tmdbId),
        source: source,
      });
      var label = ctx.title || (ctx.kind === 'tv' ? ('TV ' + ctx.tmdbId) : ('Movie ' + ctx.tmdbId));
      if (ctx.kind === 'tv') {
        var s = Number(ctx.season) || 1;
        var ep = Number(ctx.episode) || 1;
        qs.set('season', String(s));
        qs.set('episode', String(ep));
        label += ' S' + String(s).padStart(2, '0') + 'E' + String(ep).padStart(2, '0');
      }
      qs.set('name', label);
      return Promise.resolve(window.viroApiHeaders ? window.viroApiHeaders() : {})
        .catch(function () { return {}; })
        .then(function (hdr) {
          return fetch(base + '/download-link?' + qs.toString(), {
            headers: hdr || {},
            cache: 'no-store',
          });
        });
    }).then(function (r) {
      if (!r.ok) throw new Error('download ' + r.status);
      return r.json();
    }).then(function (d) {
      if (!d || !d.url) throw new Error('no download link');
      var href = /^https?:\/\//i.test(d.url) ? d.url : baseUrl + d.url;
      var a = document.createElement('a');
      a.href = href;
      a.download = d.filename || '';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { try { a.remove(); } catch (_) {} }, 1500);
      return { direct: true };
    }).catch(function (err) {
      toast('Download failed');
      throw err;
    });
  }

  function vwBanditPlay(input) {
    var ctx = normalize(input);
    if (!ctx) {
      toast('This title is not available yet');
      return Promise.resolve(false);
    }
    if (ctx.kind !== 'tv') renderMovieSidebar();
    var token = ++playToken;
    if (currentResolve) {
      var old = currentResolve;
      currentResolve = null;
      try { old(false); } catch (_) {}
    }
    destroyHls();
    stopSession();
    hideSubFetch();
    clearWatchingNow();
    var v = document.getElementById('vwBanditPlayer');
    if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (_) {} }
    currentCtx = ctx;
    activeStream = null;
    currentKey = posKey(ctx);
    resumeApplied = false;
    lastSave = 0;
    v = banditVideo();
    if (!v) {
      toast('Player is not available right now');
      return Promise.resolve(false);
    }
    showBandit(ctx);
    if (ctx.kind === 'tv') ensureTvSidebar(ctx);
    if (spinner()) spinner().style.display = 'block';
    return new Promise(function (resolve) {
      var done = function (ok) {
        if (currentResolve === done) currentResolve = null;
        resolve(!!ok);
      };
      currentResolve = done;
      startSession(ctx, token, done);
    });
  }

  window.vwBanditPlay = vwBanditPlay;

  window.vwBanditStop = function () {
    playToken++;
    if (currentResolve) {
      var r = currentResolve;
      currentResolve = null;
      try { r(false); } catch (_) {}
    }
    destroyHls();
    stopSession();
    hideSubFetch();
    clearWatchingNow();
    clearPlayUrl();
    try { window.dispatchEvent(new CustomEvent('vw-nowplaying', { detail: { cat: null, mov: null } })); } catch (_) {}
    var v = document.getElementById('vwBanditPlayer');
    if (v) {
      if (v.currentTime > 0 && currentKey) savePos(currentKey, v.currentTime);
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch (_) {}
    }
    spinnerOff();
    currentCtx = null;
    activeStream = null;
    currentKey = '';
    resumeApplied = false;
    if (sideKey || sideMovie) resetTvSidebar();
    hideBandit(true);
  };

  function registerSources() {
    if (!window.VWCore || !window.VWCore.sources) return false;
    window.VWCore.sources.register({
      id: 'embedbandit-movie',
      label: 'EmbedBandit',
      service: 'EmbedBandit',
      kind: 'movie',
      available: function (ctx) { return !!(ctx && ctx.tmdbId); },
      play: function (ctx) { vwBanditPlay(ctx); return true; },
      resolve: function (ctx) { return (ctx && ctx.url) || null; },
    });
    window.VWCore.sources.register({
      id: 'embedbandit-tv',
      label: 'EmbedBandit',
      service: 'EmbedBandit',
      kind: 'tv',
      available: function (ctx) { return !!(ctx && ctx.tmdbId); },
      play: function (ctx) { vwBanditPlay(ctx); return true; },
      resolve: function (ctx) { return (ctx && ctx.url) || null; },
    });
    return true;
  }

  registerSources();
  bindSideButtons();
  document.addEventListener('DOMContentLoaded', function () {
    bindSideButtons();
    registerSources();
  });
  window.addEventListener('load', function () {
    bindSideButtons();
    registerSources();
  });
})();
