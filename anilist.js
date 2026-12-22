/**
 * Virowatch × AniList — account login + watchlist sync  v2.0
 *
 * Rail button (above Settings) opens the AniList modal:
 *  - Logged out: "Continue with AniList" opens AniList's approve page in a
 *    new tab (you log in there with your normal email/password); the code
 *    AniList shows is pasted below and login happens automatically —
 *    no Save button, and a first sync runs right away.
 *  - Logged in: avatar + name, "Sync now", "Log out".
 *  - While logged in, adding/removing anime on the watchlist is pushed to
 *    the AniList list automatically (watchlist.js calls vwAniListPush),
 *    including start/finish dates: Watching stamps startedAt, Watched
 *    stamps completedAt, and Sync now pulls both back down.
 *
 * SETUP (site owner, one time — makes the button one-click for everyone):
 *  1. anilist.co → Settings → Apps → Developer → "Create New Client"
 *  2. Redirect URL: https://anilist.co/api/v2/oauth/pin
 *  3. Put the client ID in CLIENT_ID below.
 */
(function () {
  'use strict';

  var CLIENT_ID = '45267'; // AniList API client "virowatch"
  var LS_KEY = 'vw_anilist';
  var API = 'https://graphql.anilist.co';
  var AUTH_URL =
    'https://anilist.co/api/v2/oauth/authorize?response_type=token&client_id=';

  var Q_VIEWER = 'query{Viewer{id name avatar{medium}}}';
  var Q_LIST =
    'query($userId:Int){MediaListCollection(userId:$userId,type:ANIME,' +
    'status_in:[CURRENT,REPEATING,PLANNING,PAUSED,COMPLETED]){lists{entries{status progress score ' +
    'startedAt{year month day}completedAt{year month day}media{id genres ' +
    'title{romaji english}coverImage{large}}}}}}';
  var Q_SCORE_FMT = 'query{Viewer{mediaListOptions{scoreFormat}}}';
  var Q_ENTRY = 'query($mediaId:Int,$userId:Int){MediaList(mediaId:$mediaId,userId:$userId){id}}';
  var Q_FIND =
    'query($q:String){Page(perPage:8){media(search:$q,type:ANIME){id format ' +
    'title{romaji english}synonyms}}}';
  var M_SAVE =
    'mutation($mediaId:Int,$status:MediaListStatus,' +
    '$startedAt:FuzzyDateInput,$completedAt:FuzzyDateInput){' +
    'SaveMediaListEntry(mediaId:$mediaId,status:$status,' +
    'startedAt:$startedAt,completedAt:$completedAt){id}}';
  var M_DEL   = 'mutation($id:Int){DeleteMediaListEntry(id:$id){deleted}}';

  /* Local YYYY-MM-DD ↔ AniList FuzzyDateInput. Missing side stays
     undefined so JSON.stringify drops it and the remote date is kept. */
  function fuzzyDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    if (!m) return undefined;
    return { year: +m[1], month: +m[2], day: +m[3] };
  }
  function isoDate(f) {
    if (!f || !f.year || !f.month || !f.day) return null;
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return f.year + '-' + p(f.month) + '-' + p(f.day);
  }
  /* completedAt only means something on a COMPLETED entry — a stale finish
     date must not ride along with PLANNING/CURRENT and flip it to watched. */
  function dateVars(item, aniStatus) {
    return {
      startedAt: fuzzyDate(item && item.startedAt),
      completedAt: aniStatus === 'COMPLETED' ? fuzzyDate(item && item.completedAt) : undefined,
    };
  }

  /* Local watchlist statuses ↔ AniList list statuses */
  var TO_ANILIST = { watching: 'CURRENT', planning: 'PLANNING', watched: 'COMPLETED' };
  var FROM_ANILIST = { CURRENT: 'watching', REPEATING: 'watching', PLANNING: 'planning', PAUSED: 'planning', COMPLETED: 'watched' };
  function aniStatusOf(item) {
    return TO_ANILIST[item && item.status] || 'PLANNING';
  }

  /* ─────────────────────────────────────────────────────
     Auth state
  ───────────────────────────────────────────────────── */
  var auth = null;
  try { auth = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (_) {}

  function saveAuth(a) {
    auth = a;
    if (a) localStorage.setItem(LS_KEY, JSON.stringify(a));
    else localStorage.removeItem(LS_KEY);
    try { window.dispatchEvent(new CustomEvent('vw-anilist-changed')); } catch (_) {}
  }

  /* ─────────────────────────────────────────────────────
     GraphQL helper
  ───────────────────────────────────────────────────── */
  function gql(query, variables) {
    var headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
    if (auth && auth.token) headers['Authorization'] = 'Bearer ' + auth.token;
    return fetch(API, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify({ query: query, variables: variables || {} }),
    }).then(function (r) {
      if (r.status === 429) throw new Error('Rate limited — try again in a minute');
      return r.json();
    }).then(function (j) {
      if (j.errors && j.errors.length) {
        var msg = j.errors[0].message || 'AniList error';
        if (/invalid token|unauthorized/i.test(msg)) {
          saveAuth(null);
          updateRail();
          renderModal();
          throw new Error('AniList token expired — please log in again');
        }
        throw new Error(msg);
      }
      return j.data;
    });
  }

  function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

  /* ─────────────────────────────────────────────────────
     Login / logout
  ───────────────────────────────────────────────────── */
  async function loginWithToken(token) {
    token = (token || '').trim().replace(/^Bearer\s+/i, '');
    if (!token) return false;
    var prev = auth;
    auth = { token: token };
    try {
      var d = await gql(Q_VIEWER);
      var v = d && d.Viewer;
      if (!v || !v.id) throw new Error('no viewer');
      saveAuth({
        token: token,
        userId: v.id,
        name: v.name || 'AniList user',
        avatar: (v.avatar && v.avatar.medium) || '',
      });
      return true;
    } catch (_) {
      auth = prev;
      return false;
    }
  }

  function logout() {
    saveAuth(null);
    updateRail();
    renderModal();
    toast('Logged out of AniList');
  }

  /* ─────────────────────────────────────────────────────
     Live push (called by watchlist.js on add/remove)
  ───────────────────────────────────────────────────── */
  var MAP_KEY = 'vw_anilist_map'; // watchlist key → AniList media id (title matches)

  function mapGet(key) {
    try { return JSON.parse(localStorage.getItem(MAP_KEY) || '{}')[key] || null; }
    catch (_) { return null; }
  }
  function mapSet(key, id) {
    try {
      var m = JSON.parse(localStorage.getItem(MAP_KEY) || '{}');
      m[key] = id;
      localStorage.setItem(MAP_KEY, JSON.stringify(m));
    } catch (_) {}
  }

  var NOISE_WORDS = { and: 1, und: 1 }; // "Girls & Panzer" ⇔ "Girls und Panzer"
  function titleTokens(s) {
    return (s || '')
      .replace(/['’ʼ´`]/g, '') // "JoJo's" ⇔ "JoJos"
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter(function (w) { return w && !NOISE_WORDS[w]; });
  }

  // Prefer the series over one-off cuts: specials/music/announced go last.
  var FMT_PENALTY = { TV: 0, TV_SHORT: 2, MOVIE: 3, OVA: 4, ONA: 4, SPECIAL: 20, MUSIC: 30 };
  function fmtPenalty(f) { return FMT_PENALTY[f] != null ? FMT_PENALTY[f] : 25; }

  /* AniList's fuzzy search often ranks a sequel/OVA/special above the
     series the title actually names — re-rank the result page: exact
     title (or synonym) match first, then fewest extra words, with the
     format weighting above (so "Evangelion" lands on the TV series, not
     an anniversary special whose synonym also matches). */
  function pickMedia(list, title) {
    var want = titleTokens(title);
    if (!want.length || !list.length) return list[0] || null;
    var wantKey = want.join(' ');
    var best = null, bestScore = Infinity;
    list.forEach(function (m) {
      var names = [m.title && m.title.romaji, m.title && m.title.english]
        .concat(m.synonyms || []);
      var nameScore = Infinity;
      names.forEach(function (n) {
        var have = titleTokens(n);
        if (!have.length) return;
        var s;
        if (have.join(' ') === wantKey) {
          s = 0; // exact title/synonym match
        } else {
          var allThere = want.every(function (w) { return have.indexOf(w) !== -1; });
          if (!allThere) return;
          s = 10 + (have.length - want.length) * 2;
        }
        if (s < nameScore) nameScore = s;
      });
      if (nameScore === Infinity) return;
      var score = nameScore + fmtPenalty(m.format);
      if (score < bestScore) { bestScore = score; best = m; }
    });
    return best || list[0];
  }

  /* Native Virowatch anime carry no AniList id — find the media by title
     search, cached per watchlist key so add and remove hit the same entry. */
  async function findByTitle(item) {
    var title = ((item.title || item.key) + '').trim();
    if (!title) return null;
    if (item.key) {
      var hit = mapGet(item.key);
      if (hit) return hit;
    }
    try {
      var clean = title.replace(/["“”]/g, '');
      var d = await gql(Q_FIND, { q: clean });
      var media = (d && d.Page && d.Page.media) || [];
      if (!media.length && /[a-rt-z]s\b/i.test(clean)) {
        // AniList search returns nothing for possessives missing their
        // apostrophe ("JoJos Bizarre Adventure") — retry without the s.
        d = await gql(Q_FIND, { q: clean.replace(/([a-rt-z])s\b/gi, '$1') });
        media = (d && d.Page && d.Page.media) || [];
      }
      // Still nothing (abbreviations, extra words) — shorten from the end:
      // "Miss Kuroitsu From MDD" → "Miss Kuroitsu From" (first hit wins).
      var words = clean.split(/\s+/);
      while (!media.length && words.length > 2) {
        words.pop();
        await sleep(350); // stay friendly with AniList rate limits
        d = await gql(Q_FIND, { q: words.join(' ') });
        media = (d && d.Page && d.Page.media) || [];
      }
      var m = pickMedia(media, title);
      if (m && m.id && item.key) mapSet(item.key, m.id);
      return (m && m.id) || null;
    } catch (_) { return null; } // "Not Found" = no AniList match for the title
  }

  async function resolveAniListId(item) {
    if (!item) return null;
    var aniId = item.aniId ||
      (item.key && item.key.indexOf('ANI_') === 0 ? item.key.slice(4) : null);
    if (aniId && typeof window.anikotoGetAniListId === 'function') {
      try {
        var id = await window.anikotoGetAniListId(aniId);
        if (id) return id;
      } catch (_) {}
    }
    // Shows/movies stay local — AniList is anime-only.
    if (item.cat !== 'anime' && !aniId) return null;
    return findByTitle(item);
  }

  window.vwAniListPush = async function (op, item) {
    if (!auth || !auth.userId) return;
    var mediaId = await resolveAniListId(item);
    if (!mediaId) return;
    try {
      if (op === 'add') {
        var addStatus = aniStatusOf(item);
        var addVars = { mediaId: mediaId, status: addStatus };
        if (item.startedAt || item.completedAt) {
          var ad = dateVars(item, addStatus);
          if (ad.startedAt) addVars.startedAt = ad.startedAt;
          if (ad.completedAt) addVars.completedAt = ad.completedAt;
        }
        await gql(M_SAVE, addVars);
        toast('Added to AniList: ' + (item.title || ''));
      } else if (op === 'status') {
        var stStatus = aniStatusOf(item);
        var stVars = { mediaId: mediaId, status: stStatus };
        var sd = dateVars(item, stStatus);
        if (sd.startedAt) stVars.startedAt = sd.startedAt;
        if (sd.completedAt) stVars.completedAt = sd.completedAt;
        await gql(M_SAVE, stVars);
        toast('AniList: ' + (item.title || '') + ' → ' + stStatus.toLowerCase());
      } else if (op === 'remove') {
        var d = await gql(Q_ENTRY, { mediaId: mediaId, userId: auth.userId });
        var entryId = d && d.MediaList && d.MediaList.id;
        if (entryId) {
          await gql(M_DEL, { id: entryId });
          toast('Removed from AniList: ' + (item.title || ''));
        }
      }
    } catch (e) {
      // "Not Found" on remove = wasn't on the AniList list; stay quiet.
      if (op !== 'remove') toast('AniList sync failed — try Sync now later', true);
    }
  };

  /* ─────────────────────────────────────────────────────
     Full two-way sync
  ───────────────────────────────────────────────────── */
  var syncing = false;

  async function syncNow() {
    if (!auth || !auth.userId || syncing) return;
    syncing = true;
    renderModal();
    try {
      toast('Syncing with AniList…');

      /* 1. Pull — AniList → local watchlist */
      var d = await gql(Q_LIST, { userId: auth.userId });
      var lists = (d && d.MediaListCollection && d.MediaListCollection.lists) || [];
      var entries = [];
      lists.forEach(function (l) {
        (l.entries || []).forEach(function (e) {
          if (e.media) entries.push({
            media: e.media, status: e.status,
            startedAt: e.startedAt, completedAt: e.completedAt,
            progress: e.progress, score: e.score,
          });
        });
      });
      var scoreDiv = 20; // AniList default POINT_100 → 5-star scale
      try {
        var sf = await gql(Q_SCORE_FMT);
        var fmt = sf && sf.Viewer && sf.Viewer.mediaListOptions &&
          sf.Viewer.mediaListOptions.scoreFormat;
        if (fmt === 'POINT_10' || fmt === 'POINT_10_DECIMAL') scoreDiv = 2;
        else if (fmt === 'POINT_5') scoreDiv = 1;
        else if (fmt === 'RATIO') scoreDiv = -5; // score is 0..1 → ×5
      } catch (_) {}

      if (window.anikotoEnsureIndex) await window.anikotoEnsureIndex();
      var canMatch = typeof window.anikotoFindByAniList === 'function';

      var remoteIds = new Set();
      var toAdd = [];
      var statusByKey = {}; // pull statuses onto items we already have
      var datesByKey = {}; // pull start/finish dates the same way
      var genresByKey = {}; // pull genres the same way (existing entries)
      var progressByKey = {}; // pull episode progress the same way
      var ratingsByKey = {}; // pull AniList score → 5-star rating
      var missing = 0;
      entries.forEach(function (en) {
        var m = en.media;
        remoteIds.add(Number(m.id));
        if (!canMatch) return;
        var c = window.anikotoFindByAniList(m.id);
        if (!c) { missing++; return; }
        var key = 'ANI_' + c.id;
        var status = FROM_ANILIST[en.status] || 'planning';
        statusByKey[key] = status;
        var startedAt = isoDate(en.startedAt);
        // A Plan to Watch / current entry can keep a stale finish date on
        // AniList (re-planned after a watch); only pull completion for watched.
        var completedAt = status === 'watched' ? isoDate(en.completedAt) : null;
        if (startedAt || completedAt) {
          datesByKey[key] = {};
          if (startedAt) datesByKey[key].startedAt = startedAt;
          if (completedAt) datesByKey[key].completedAt = completedAt;
        }
        if (status !== 'watched') {
          datesByKey[key] = datesByKey[key] || {};
          datesByKey[key].completedAt = null; // clears a stale local finish date
        }
        var genres = (m.genres && m.genres.length ? m.genres : c.genres) || [];
        if (genres.length) genresByKey[key] = genres;
        var ep = Number(en.progress) || 0;
        if (ep > 0) progressByKey[key] = { ep: ep };
        var rawScore = Number(en.score) || 0;
        if (rawScore > 0) {
          var stars = scoreDiv < 0 ? rawScore * 5 : rawScore / scoreDiv;
          ratingsByKey[key] = Math.min(5, Math.max(0.5, Math.round(stars * 2) / 2));
        }
        toAdd.push({
          key: key,
          title: c.title || (m.title && (m.title.english || m.title.romaji)) || '',
          image: c.poster || (m.coverImage && m.coverImage.large) || '',
          cat: 'anime',
          aniId: c.id,
          status: status,
          startedAt: startedAt,
          completedAt: completedAt,
          genres: genres,
          progress: ep > 0 ? { ep: ep } : {},
          rating: ratingsByKey[key],
        });
      });
      var added = window.vwlBulkAdd ? window.vwlBulkAdd(toAdd) : 0;
      if (window.vwlBulkSetStatus) window.vwlBulkSetStatus(statusByKey);
      if (window.vwlBulkSetDates) window.vwlBulkSetDates(datesByKey);
      if (window.vwlBulkSetGenres) window.vwlBulkSetGenres(genresByKey);
      if (window.vwlBulkSetProgress) window.vwlBulkSetProgress(progressByKey);
      if (window.vwlBulkSetRatings) window.vwlBulkSetRatings(ratingsByKey);

      /* 2. Push — local anime entries missing on AniList (as PLANNING).
         Anikoto entries map by id; native Virowatch anime match by title. */
      var local = (typeof window.vwlGet === 'function' ? window.vwlGet() : [])
        .filter(function (i) {
          return i && (i.cat === 'anime' || i.aniId ||
            (i.key && i.key.indexOf('ANI_') === 0));
        });
      var pushed = 0;
      for (var i = 0; i < local.length; i++) {
        var mediaId = await resolveAniListId(local[i]);
        if (!mediaId || remoteIds.has(Number(mediaId))) continue;
        try {
          var pushStatus = aniStatusOf(local[i]);
          var pushVars = { mediaId: mediaId, status: pushStatus };
          var pd = dateVars(local[i], pushStatus);
          if (pd.startedAt) pushVars.startedAt = pd.startedAt;
          if (pd.completedAt) pushVars.completedAt = pd.completedAt;
          await gql(M_SAVE, pushVars);
          pushed++;
          await sleep(400); // stay well under AniList rate limits
        } catch (_) {}
      }

      try { localStorage.setItem('vw_anilist_last_sync', String(Date.now())); } catch (_) {}
      toast(
        'Synced — pulled ' + added + ', pushed ' + pushed +
        (missing ? ' (' + missing + ' not on Anikoto)' : '')
      );
    } catch (e) {
      toast(e && e.message ? e.message : 'AniList sync failed — check connection', true);
    } finally {
      syncing = false;
      renderModal();
      try { window.dispatchEvent(new CustomEvent('vw-anilist-changed')); } catch (_) {}
    }
  }

  /* ─────────────────────────────────────────────────────
     Rail button (above Settings)
  ───────────────────────────────────────────────────── */
  function updateRail() {
    var icon = document.getElementById('railAniListIcon');
    var label = document.getElementById('railAniListLabel');
    var btn = document.getElementById('railAniListBtn');
    if (!icon || !label) return;
    var vu = window.vwAccount && window.vwAccount.user && window.vwAccount.user();
    if (vu && vu.username) {
      label.textContent = vu.username;
      // Viro owns this icon while signed in: its applyRail has the full
      // vc-avatar -> vc-media -> legacy -> initials chain and marks its image.
      // Only replace a stale non-Viro avatar (e.g. an AniList image from
      // before Viro login); keep marked Viro images and text fallbacks.
      var railImg = icon.querySelector ? icon.querySelector('img.rail-avatar') : null;
      if (railImg && railImg.getAttribute('data-vwa') !== '1') {
        var vAvatar = window.vwAccount.avatarUrl ? window.vwAccount.avatarUrl() : '';
        if (vAvatar) {
          icon.innerHTML = '';
          var vImg = document.createElement('img');
          vImg.className = 'rail-avatar';
          vImg.src = vAvatar;
          vImg.alt = '';
          icon.appendChild(vImg);
        } else {
          icon.textContent = '◍';
        }
      }
      if (btn) btn.title = 'Viro account — ' + vu.username;
      return;
    }
    if (auth && auth.userId) {
      label.textContent = auth.name;
      if (btn) btn.title = 'AniList — ' + auth.name;
      if (auth.avatar) {
        icon.innerHTML = '';
        var img = document.createElement('img');
        img.className = 'rail-avatar';
        img.src = auth.avatar;
        img.alt = '';
        icon.appendChild(img);
      } else {
        icon.textContent = '◍';
      }
    } else {
      label.textContent = 'Account';
      icon.textContent = '◍';
      if (btn) btn.title = 'Account';
    }
  }

  /* ─────────────────────────────────────────────────────
     Login modal
  ───────────────────────────────────────────────────── */
  var overlay = null;
  var checking = false;

  function ensureModal() {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'anlOverlay';
    overlay.className = 'vws-overlay anl-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML =
      '<div class="vws-modal anl-modal" role="dialog" aria-modal="true" aria-label="AniList">' +
        '<div class="vws-header">' +
          '<span class="anl-logo">◍</span>' +
          '<div><div class="vws-title">AniList</div>' +
          '<div class="vws-sub">Watchlist sync</div></div>' +
          '<button type="button" class="vws-close" id="anlClose" aria-label="Close">×</button>' +
        '</div>' +
        '<div class="vws-body" id="anlBody"></div>' +
      '</div>';
    document.body.appendChild(overlay);

    overlay.addEventListener('mousedown', function (e) {
      if (e.target === overlay) closeModal();
    });
    overlay.querySelector('#anlClose').addEventListener('click', closeModal);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && overlay.classList.contains('vws-open')) closeModal();
    });
    return overlay;
  }

  function openModal(opts) {
    ensureModal();
    renderModal();
    overlay.classList.add('vws-open');
    overlay.setAttribute('aria-hidden', 'false');
    if (!(opts && opts.keepSettings) && window.vwSettingsClose) {
      window.vwSettingsClose(); // one popup at a time
    }
  }
  function closeModal() {
    if (!overlay) return;
    overlay.classList.remove('vws-open');
    overlay.setAttribute('aria-hidden', 'true');
  }
  function toggleModal() {
    // One entry point: the Viro account popup hosts AniList/KazoQueue imports.
    if (window.vwAccount && typeof window.vwAccount.open === 'function') {
      window.vwAccount.open();
      return;
    }
    if (overlay && overlay.classList.contains('vws-open')) closeModal();
    else openModal();
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function renderModal() {
    if (!overlay) return;
    var body = overlay.querySelector('#anlBody');
    if (!body) return;
    body.innerHTML = '';

    /* ── Logged in ─────────────────────────────────── */
    if (auth && auth.userId) {
      var acc = el('div', 'anilist-account');
      var av = el('img', 'anilist-avatar');
      av.alt = '';
      if (auth.avatar) av.src = auth.avatar;
      else av.style.display = 'none';
      acc.appendChild(av);
      acc.appendChild(el('span', 'anilist-name', auth.name));
      acc.appendChild(el('span', 'anilist-badge', 'Connected'));
      body.appendChild(acc);

      var syncBtn = el('button', 'app-sidebar-import-btn',
        syncing ? 'Syncing…' : '⇅ Sync now');
      syncBtn.type = 'button';
      syncBtn.disabled = syncing;
      syncBtn.addEventListener('click', syncNow);
      body.appendChild(syncBtn);

      var outBtn = el('button', 'app-sidebar-import-btn anl-logout', 'Log out');
      outBtn.type = 'button';
      outBtn.addEventListener('click', logout);
      body.appendChild(outBtn);

      body.appendChild(el('div', 'anilist-hint',
        'Anime you add or remove on the watchlist is synced to your AniList list automatically.'));
      renderKqSection(body);
      return;
    }

    /* ── Logged out ────────────────────────────────── */
    body.appendChild(el('div', 'anl-step',
      'Log in on AniList (normal email + password) and press Authorize. ' +
      'AniList then shows a code — paste it below and you’re in.'));

    var goBtn = el('button', 'app-sidebar-import-btn anl-go', 'Continue with AniList ↗');
    goBtn.type = 'button';
    body.appendChild(goBtn);

    var hint = el('div', 'anilist-hint');
    body.appendChild(hint);

    var input = el('input', 'anilist-token-input');
    input.type = 'password';
    input.placeholder = 'Paste the code from AniList here…';
    input.autocomplete = 'off';
    input.spellcheck = false;
    body.appendChild(input);

    var status = el('div', 'anl-status');
    body.appendChild(status);

    // Direct login helper for APK and web — native code calls this with the token
    window.vwAnilistSetToken = async function (tok) {
      if (!tok || checking) return;
      tok = String(tok).trim().replace(/^Bearer\s+/i, '');
      if (!/^eyJ/.test(tok) || tok.length < 100) return;
      checking = true;
      status.textContent = 'Checking…';
      input.value = tok;
      input.disabled = true;
      var ok = await loginWithToken(tok);
      checking = false;
      input.disabled = false;
      if (ok) {
        updateRail();
        renderModal();
        toast('Logged in as ' + auth.name);
        syncNow();
      } else {
        status.textContent = 'That code didn’t work — try again.';
      }
    };

    goBtn.addEventListener('click', function () {
      if (CLIENT_ID) {
        // Try direct in-app flow first (APK will intercept and auto-capture)
        // For web, open in new tab and let user paste — but also check for token in URL
        // Phase 7: window.open is hard-blocked; app flows go through the guard.
        var guard = window.vwPopupGuard;
        var authUrl = AUTH_URL + encodeURIComponent(CLIENT_ID);
        if (guard && guard.open) guard.open(authUrl, '_blank', 'noopener');
        else window.open(authUrl, '_blank', 'noopener');
        status.textContent = 'After Authorize, copy the code from AniList and paste below — or if you are on the APK, it will log in automatically.';
        // For APK WebView, the native code will auto-capture the pin page token and call vwAnilistSetToken
      } else {
        hint.innerHTML =
          'This site isn’t registered with AniList yet — open ' +
          '<a href="https://anilist.co/settings/developer" target="_blank" rel="noopener">' +
          'AniList Developer settings</a>, create a client with redirect URL ' +
          '<code>https://anilist.co/api/v2/oauth/pin</code> and copy a token from the ' +
          'authorize page. Paste it below.';
      }
      input.focus();
    });

    // Auto-capture token if page was redirected back with access_token in URL (web direct flow)
    (function checkUrlToken() {
      try {
        var hash = location.hash || location.search || '';
        var m = hash.match(/access_token=([^&]+)/);
        if (m) {
          var tok = decodeURIComponent(m[1]);
          if (/^eyJ/.test(tok) && tok.length > 100) {
            setTimeout(function () { window.vwAnilistSetToken(tok); }, 300);
            // clean URL
            try { history.replaceState(null, '', location.pathname); } catch (_) {}
          }
        }
      } catch (_) {}
    })();

    /* Auto-login: as soon as a plausible token lands in the field.
       Real AniList access tokens are long JWTs starting with "eyJ" —
       anything short is usually the client ID/secret pasted by mistake. */
    async function attempt() {
      var v = input.value.trim().replace(/^Bearer\s+/i, '');
      if (!v || checking) return;
      if (!/^eyJ/.test(v) || v.length < 100) {
        if (v.length >= 20) {
          status.textContent =
            'That looks like the client ID/secret — you need the code AniList ' +
            'shows AFTER you press Authorize (it starts with "eyJ").';
        }
        return;
      }
      checking = true;
      status.textContent = 'Checking…';
      input.disabled = true;
      var ok = await loginWithToken(v);
      checking = false;
      input.disabled = false;
      if (ok) {
        updateRail();
        renderModal();
        toast('Logged in as ' + auth.name);
        syncNow(); // first sync right away — no extra clicks
      } else {
        status.textContent = 'That code didn’t work — copy it again from AniList.';
        input.value = '';
        input.focus();
      }
    }
    input.addEventListener('paste', function () { setTimeout(attempt, 50); });
    input.addEventListener('input', function () { setTimeout(attempt, 300); });
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') attempt(); });
    renderKqSection(body);
  }

  /* ── KazoQueue section (logic lives in kazoqueue-sync.js) ── */
  function renderKqSection(body) {
    if (typeof window.vwKq === 'undefined' || !window.vwKq) return;
    var kq = window.vwKq;
    var sep = el('div', 'anilist-hint');
    sep.style.cssText = 'border-top:1px solid var(--vw-border,rgba(255,255,255,.1));padding-top:12px;margin-top:6px;font-weight:600;';
    sep.textContent = 'KazoQueue sync';
    body.appendChild(sep);
    if (kq.connected()) {
      var acc = el('div', 'anilist-account');
      if (kq.avatar()) {
        var img = el('img', 'anilist-avatar');
        img.alt = '';
        img.src = kq.avatar();
        acc.appendChild(img);
      }
      acc.appendChild(el('span', 'anilist-name', kq.name() || 'KazoQueue user'));
      acc.appendChild(el('span', 'anilist-badge', 'Connected'));
      body.appendChild(acc);
      var syncBtn = el('button', 'app-sidebar-import-btn', kq.syncing() ? 'Syncing…' : '⇅ Sync KazoQueue');
      syncBtn.type = 'button';
      syncBtn.disabled = kq.syncing();
      syncBtn.addEventListener('click', function () { kq.syncNow(); });
      body.appendChild(syncBtn);
      var outBtn = el('button', 'app-sidebar-import-btn anl-logout', 'Disconnect KazoQueue');
      outBtn.type = 'button';
      outBtn.addEventListener('click', function () { kq.logout(); });
      body.appendChild(outBtn);
    } else {
      body.appendChild(el('div', 'anilist-hint',
        'Same Google account as KazoQueue — movies, shows and anime sync both ways.'));
      var goBtn = el('button', 'app-sidebar-import-btn', 'Continue with KazoQueue ↗');
      goBtn.type = 'button';
      goBtn.addEventListener('click', function () { kq.login(); });
      body.appendChild(goBtn);
    }
  }

  /* ─────────────────────────────────────────────────────
     Toast (shared #vwl-toast)
  ───────────────────────────────────────────────────── */
  function toast(msg, isError) {
    var t = document.getElementById('vwl-toast');
    if (!t) { t = document.createElement('div'); t.id = 'vwl-toast'; document.body.appendChild(t); }
    t.textContent = msg;
    t.style.borderColor = isError ? 'rgba(255,80,80,.4)' : '';
    t.className = 'vwl-show';
    clearTimeout(t._tid);
    t._tid = setTimeout(function () { t.className = ''; t.style.borderColor = ''; }, 3200);
  }

  /* ─────────────────────────────────────────────────────
     Init
  ───────────────────────────────────────────────────── */
  function init() {
    var btn = document.getElementById('railAniListBtn');
    if (btn) btn.addEventListener('click', toggleModal);
    window.vwAniListOpen = openModal;
    window.vwAniListClose = closeModal;
    window.vwAniListState = function () {
      return (auth && auth.userId) ? {
        userId: auth.userId,
        name: auth.name || 'AniList user',
        avatar: auth.avatar || '',
      } : null;
    };
    window.vwAniListSync = function () { return syncNow(); };
    window.vwAniListLogout = function () { logout(); };
    updateRail();
    window.addEventListener('vw-kq-changed', function () { renderModal(); });
    window.addEventListener('vw-account-changed', updateRail);
    if (auth && auth.userId) {
      var last = parseInt(localStorage.getItem('vw_anilist_last_sync') || '0', 10);
      if (Date.now() - last > 30 * 60 * 1000) {
        setTimeout(function () { syncNow().catch(function () {}); }, 2500);
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
