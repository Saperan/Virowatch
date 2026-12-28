/**
 * Virowatch Watchlist — v1.1
 * Requires window.viroPlay (exposed by content.js)
 */
(function () {
  'use strict';

  /* ─────────────────────────────────────────────────────
     Storage
  ───────────────────────────────────────────────────── */
  var STORE_KEY = 'vwl_watchlist';

  // Gradient + initial placeholder for items with no/broken poster
  // (same treatment as search cards — never an empty grey box).
  function wlPlaceholderURI(title) {
    var t = String(title || '?');
    var h = 0;
    for (var i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) % 360;
    var letter = (t.replace(/^(the|a|an)\s+/i, '').charAt(0) || '?').toUpperCase();
    var svg = "<svg xmlns='http://www.w3.org/2000/svg' width='300' height='450'>"
      + "<defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'>"
      + "<stop offset='0' stop-color='hsl(" + h + ",26%,27%)'/>"
      + "<stop offset='1' stop-color='hsl(" + ((h + 40) % 360) + ",30%,15%)'/>"
      + "</linearGradient></defs><rect width='300' height='450' fill='url(#g)'/>"
      + "<text x='50%' y='56%' font-family='Kanit,Arial,sans-serif' font-size='150' font-weight='300' fill='rgba(255,255,255,.72)' text-anchor='middle'>" + letter + "</text></svg>";
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  }

  // Stored title may be a raw key (VDM_969681) when added from a
  // title-less play — resolve from injected mediaData at render time.
  function wlDisplayTitle(item) {
    var t = (item && item.title) || '';
    if (t && !/^(VDM_|VDT_|ANI_)/.test(t)) return t;
    var md = window.mediaData || {};
    var info = (md.movies && md.movies[item.key]) || (md.shows && md.shows[item.key]) || (md.anime && md.anime[item.key]);
    if (info && info.title) return info.title;
    return t || item.key;
  }

  var listKeySet = null;
  var wlMem = null; // in-memory source of truth after quota fallback
  var WL_DB = 'vw-watchlist';
  var wlDbPromise = null;
  function wlClone(list) {
    try { return JSON.parse(JSON.stringify(list)); } catch (_) { return list; }
  }
  function wlDb() {
    if (wlDbPromise) return wlDbPromise;
    wlDbPromise = new Promise(function (resolve) {
      if (!window.indexedDB) return resolve(null);
      try {
        var req = indexedDB.open(WL_DB, 1);
        req.onupgradeneeded = function () {
          if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = req.onblocked = function () { resolve(null); };
      } catch (_) { resolve(null); }
    });
    return wlDbPromise;
  }
  function wlDbRead() {
    return wlDb().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction('kv', 'readonly');
          var r = tx.objectStore('kv').get('list');
          r.onsuccess = function () { resolve(r.result || null); };
          r.onerror = function () { resolve(null); };
        } catch (_) { resolve(null); }
      });
    }).catch(function () { return null; });
  }
  function wlDbWrite(value) {
    wlDb().then(function (db) {
      if (!db) return;
      try {
        db.transaction('kv', 'readwrite').objectStore('kv').put(value, 'list');
      } catch (_) {}
    }).catch(function () {});
  }
  function wlMaxUpdated(list) {
    var m = 0;
    (list || []).forEach(function (it) {
      var u = Number(it && it.updatedAt) || 0;
      if (u > m) m = u;
    });
    return m;
  }
  var WL_CACHE_PREFIX = /^(anikotoIndex_|aniSeries_v1_|anikotoRecent_v1|vw_banner_cache_|vw_newest_mixed_|vw_newest_cache_|vw_streams_v3_|vw_airing_|vw_ani_meta_|vw_age_persist_|vw_lib_v1_)/;
  function wlEvictCaches() {
    var out = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k === STORE_KEY || !WL_CACHE_PREFIX.test(k)) continue;
        out.push([k, (localStorage.getItem(k) || '').length]);
      }
    } catch (_) {}
    out.sort(function (a, b) { return b[1] - a[1]; });
    return out;
  }
  function wlStoreRaw(raw) {
    try { localStorage.setItem(STORE_KEY, raw); return true; } catch (_) {}
    var caches = wlEvictCaches();
    for (var i = 0; i < caches.length; i++) {
      try { localStorage.removeItem(caches[i][0]); } catch (_) {}
      try { localStorage.setItem(STORE_KEY, raw); return true; } catch (_) {}
    }
    return false;
  }
  function keysOf(list) {
    var s = new Set();
    for (var i = 0; i < (list || []).length; i++) {
      var k = list[i] && list[i].key;
      if (k) s.add(k);
    }
    return s;
  }
  function getList() {
    if (!wlMem) {
      try {
        var parsed = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
        wlMem = Array.isArray(parsed) ? parsed : [];
      } catch (_) { wlMem = []; }
    }
    return wlClone(wlMem) || [];
  }

  function setList(list) {
    list = Array.isArray(list) ? list : [];
    var raw = JSON.stringify(list);
    wlMem = wlClone(list) || [];
    var saved = wlStoreRaw(raw);
    if (!saved) wlDbWrite(wlMem);
    listKeySet = keysOf(list);
    wlScheduleFlush();
  }

  function wlRestoreQuotaBackup() {
    wlDbRead().then(function (saved) {
      if (!Array.isArray(saved) || !saved.length) return;
      var local = getList();
      if (wlMaxUpdated(saved) <= wlMaxUpdated(local)) return;
      wlMem = wlClone(saved) || [];
      var raw = JSON.stringify(saved);
      if (wlStoreRaw(raw)) wlDbWrite(wlMem);
      listKeySet = keysOf(saved);
      refreshSidebar();
    });
  }

  /* ── Viro account sync (WATCHLIST-PLAN §3) ──────────────────────────
     localStorage stays the working cache; every mutation flushes
     (debounced) to /api/vc-watchlist when logged in, pulls merge LWW.
     Guests: local only, untouched. */
  var wlApplyingRemote = false;
  var wlFlushTid = null;
  var wlSynced = {}; // key -> updated_at last confirmed by server
  var wlPendingDel = {}; // key -> delete started locally; ignore pulls until ack
  var wlLastPullAt = 0;
  function wlSyncedStoreKey(uid) { return 'vwl_synced_' + uid; }
  function wlSyncedLoad(uid) {
    if (!uid) return;
    try {
      var o = JSON.parse(localStorage.getItem(wlSyncedStoreKey(uid)) || 'null');
      if (o && typeof o === 'object') wlSynced = o;
    } catch (_) {}
  }
  function wlSyncedSave(uid) {
    if (!uid) return;
    try { localStorage.setItem(wlSyncedStoreKey(uid), JSON.stringify(wlSynced)); } catch (_) {}
  }

  function wlBase() {
    try {
      var o = localStorage.getItem("vw_auth_base");
      if (o) return String(o).replace(/\/+$/, "");
    } catch (_) {}
    return "https://virobox.cc/api";
  }
  function wlSession() {
    try { return (window.vwAccount && window.vwAccount.session()) || ""; } catch (_) { return ""; }
  }
  function wlUserId() {
    try {
      var u = window.vwAccount && window.vwAccount.user();
      return u ? String(u.id || u.username || "") : "";
    } catch (_) { return ""; }
  }
  function wlToServer(it) {
    return {
      key: it.key, cat: it.cat, title: it.title || "", image: it.image || "",
      backdrop: it.backdrop || "", genres: it.genres || [],
      status: it.status || 'planning', rating: it.rating == null ? null : it.rating,
      started_at: it.startedAt || null, finished_at: it.completedAt || null,
      progress: it.progress || {}, watched_s: it.watched_s || 0,
      age: it.age || null, updated_at: it.updatedAt || Date.now(), deleted: 0,
    };
  }
  function wlFromServer(s) {
    return {
      key: s.key, cat: s.cat, title: s.title, image: s.image, backdrop: s.backdrop || "",
      aniId: /^ANI_\d+$/.test(s.key || "") ? Number(s.key.slice(4)) : undefined,
      genres: s.genres || [], status: s.status,
      rating: s.rating == null ? undefined : s.rating,
      startedAt: s.started_at || undefined, completedAt: s.finished_at || undefined,
      progress: s.progress || {}, watched_s: s.watched_s || 0,
      age: s.age || undefined, updatedAt: s.updated_at,
    };
  }
  function wlScheduleFlush() {
    if (wlApplyingRemote) return;
    clearTimeout(wlFlushTid);
    wlFlushTid = setTimeout(wlFlush, 500);
  }
  function wlFlush() {
    var sess = wlSession();
    if (!sess) return;
    var uid = wlUserId();
    var list = getList();
    var have = keysOf(list);
    var entries = list.filter(function (it) {
      return (wlSynced[it.key] || 0) < (it.updatedAt || 0);
    }).map(wlToServer);
    var now = Date.now();
    var deleting = {};
    Object.keys(wlSynced).forEach(function (k) {
      if (have.has(k)) return;
      deleting[k] = true;
    });
    Object.keys(wlPendingDel).forEach(function (k) {
      if (!have.has(k)) deleting[k] = true;
    });
    Object.keys(deleting).forEach(function (k) {
      // Bulk tombstones replace one DELETE per removed title; slow serial
      // deletes made bulk removals crawl and hammered the auth bridge.
      entries.push({ key: k, deleted: 1, updated_at: Math.max(now, (wlSynced[k] || 0) + 1, wlPendingDel[k] || 0) });
    });
    if (!entries.length) return Promise.resolve();
    var chain = Promise.resolve();
    for (var off = 0; off < entries.length; off += 400) {
      (function (chunk) {
        chain = chain.then(function () {
          return fetch(wlBase() + '/vc-watchlist/bulk', {
            method: 'POST', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sess },
            body: JSON.stringify({ entries: chunk }),
          }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
            ((d && d.entries) || []).forEach(function (e) {
              if (!e) return;
              if (e.deleted) { delete wlSynced[e.key]; delete wlPendingDel[e.key]; }
              else { wlSynced[e.key] = e.updated_at; delete wlPendingDel[e.key]; }
            });
            if (d && d.entries && d.entries.length) wlSyncedSave(uid);
          }).catch(function () {});
        });
      })(entries.slice(off, off + 400));
    }
    return chain;
  }
  function wlPull() {
    var sess = wlSession();
    if (!sess) return Promise.resolve();
    if (Date.now() - wlLastPullAt < 5000) return Promise.resolve();
    var uid = wlUserId();
    wlSyncedLoad(uid);
    var since = 0;
    try { since = parseInt(localStorage.getItem('vwl_last_sync_' + uid) || '0', 10) || 0; } catch (_) {}
    wlLastPullAt = Date.now();
    return fetch(wlBase() + '/vc-watchlist?since=' + since, {
      headers: { Authorization: 'Bearer ' + sess }, cache: 'no-store',
    }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d || !Array.isArray(d.entries)) return;
      wlApplyingRemote = true;
      try {
        var list = getList();
        var changed = false;
        var indexByKey = {};
        list.forEach(function (i, n) { indexByKey[i.key] = n; });
        d.entries.forEach(function (s) {
          if (!s.deleted && wlPendingDel[s.key]) return;
          var idx = indexByKey[s.key] == null ? -1 : indexByKey[s.key];
          var local = idx >= 0 ? list[idx] : null;
          if (s.deleted) {
            if (local && s.updated_at >= (local.updatedAt || 0)) { list.splice(idx, 1); changed = true; }
          } else if (!local) {
            list.unshift(wlFromServer(s));
            for (var ik in indexByKey) indexByKey[ik]++;
            indexByKey[s.key] = 0;
            changed = true;
          } else if (s.updated_at >= (local.updatedAt || 0)) {
            var merged = wlFromServer(s);
            merged.watched_s = Math.max(local.watched_s || 0, merged.watched_s || 0);
            list[idx] = merged;
            changed = true;
          }
          if (s.deleted) { delete wlSynced[s.key]; delete wlPendingDel[s.key]; }
          else wlSynced[s.key] = Math.max(wlSynced[s.key] || 0, s.updated_at);
        });
        if (changed) {
          setList(list);
          refreshSidebar();
        }
        wlSyncedSave(uid);
        try { localStorage.setItem('vwl_last_sync_' + uid, String(d.now || Date.now())); } catch (_) {}
      } finally { wlApplyingRemote = false; }
      wlFlush(); // migration: server-empty + local-full flushes everything
    }).catch(function () {});
  }

  function isInList(key) {
    if (!listKeySet) listKeySet = keysOf(getList());
    return listKeySet.has(key);
  }

  function addItem(item) {
    var list = getList();
    if (list.some(function (i) { return i.key === item.key; })) return;
    if (!item.status) item.status = 'planning'; // watching | planning | watched
    item.updatedAt = Date.now(); // recency for two-way syncs
    // fetch age rating for every added item so randomizer can filter
    (function () {
      var kind = null, id = null;
      if (item.key && item.key.indexOf("VDM_") === 0) { kind = "movie-id"; id = item.key.slice(4); }
      else if (item.key && item.key.indexOf("VDT_") === 0) { kind = "tv-id"; id = item.key.slice(4); }
      else if (item.aniId) { kind = "ani-id"; id = String(item.aniId); }
      else if (item.key && item.key.indexOf("ANI_") === 0) { kind = "ani-id"; id = item.key.slice(4); }
      else if (item.cat === "anime") kind = "ani-q";
      else if (item.cat === "movies") kind = "movie-q";
      else if (item.cat === "shows") kind = "tv-q";
      if (kind && window.vwGetAgeRating) {
        window.vwGetAgeRating(kind, id, item.title || "").then(function (r) {
          if (r) { item.age = r; var lst = getList(); var f = lst.find(function (x) { return x.key === item.key; }); if (f && !f.age) { f.age = r; setList(lst); refreshSidebar(); } }
        });
      }
    })();
    list.unshift(item);
    setList(list);
    refreshSidebar();
    if (window.vwAniListPush) window.vwAniListPush('add', item); // sync to AniList
  }

  /* Status change from the watchlist view — pushes to AniList (anime).
     Stamps startedAt/completedAt (YYYY-MM-DD) so AniList gets its
     start/finish dates; existing stamps are never overwritten. */
  function todayIso() {
    var t = new Date();
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate());
  }
  window.vwlSetStatus = function (key, status) {
    var list = getList();
    var it = null;
    list.forEach(function (i) { if (i.key === key) it = i; });
    if (!it) return;
    var prev = it.status;
    var changed = false;
    if (prev !== status) { it.status = status; changed = true; }
    // Dates are implied by the status clicks: picking Watching stamps
    // startedAt, picking Watched stamps completedAt (and backfills both
    // when clicking Watched on an entry with missing dates).
    var stamp = todayIso();
    if (status === 'watching') {
      if (prev === 'watched') {
        // Rewatch: new start date, clear the old finish date.
        it.startedAt = stamp;
        changed = true;
      } else if (!it.startedAt) {
        it.startedAt = stamp;
        changed = true;
      }
    } else if (status === 'watched') {
      if (!it.completedAt) { it.completedAt = stamp; changed = true; }
      if (!it.startedAt) { it.startedAt = it.completedAt || stamp; changed = true; }
    }
    // Only a watched entry has a finish date; dropping back to plan/watching
    // must not leave (or push) a stale completedAt that marks it complete.
    if (status !== 'watched' && it.completedAt) {
      delete it.completedAt;
      changed = true;
    }
    if (!changed) return;
    it.updatedAt = Date.now();
    setList(list);
    syncMetaStatus(key, status);
    refreshSidebar();
    if (window.vwAniListPush) window.vwAniListPush('status', it);
  };

  /* User-editable start/finish dates (WATCHLIST-PLAN §4). Null clears.
     Syncs via setList → wlScheduleFlush. */
  window.vwlSetDates = function (key, startedAt, finishedAt) {
    var list = getList();
    var it = null;
    list.forEach(function (i) { if (i.key === key) it = i; });
    if (!it) return false;
    if (startedAt) it.startedAt = startedAt; else delete it.startedAt;
    if (finishedAt) it.completedAt = finishedAt; else delete it.completedAt;
    it.updatedAt = Date.now();
    setList(list);
    refreshSidebar();
    if (window.vwAniListPush) window.vwAniListPush('status', it);
    return true;
  };

  /* Playback progress + accumulated watch seconds (stats + CW cards).
     deltaS is clamped by the caller (seek jumps excluded there). */
  window.vwlSetProgress = function (key, progress, deltaS) {
    var list = getList();
    var it = null;
    list.forEach(function (i) { if (i.key === key) it = i; });
    if (!it) return false;
    it.progress = progress || it.progress || {};
    var d = Math.round(Number(deltaS) || 0);
    if (d > 0) it.watched_s = (it.watched_s || 0) + Math.min(d, 30);
    it.updatedAt = Date.now();
    setList(list);
    return true;
  };

  /* Genre backfill/patch (TMDB genres for VD keys) — synced like edits. */
  window.vwlSetGenres = function (key, genres) {
    var list = getList();
    var it = null;
    list.forEach(function (i) { if (i.key === key) it = i; });
    if (!it || !Array.isArray(genres) || !genres.length) return false;
    it.genres = genres.slice(0, 12);
    it.updatedAt = Date.now();
    setList(list);
    return true;
  };

  /* Additive local grouping for the profile Watchlist tab.
     vw_watchlist_meta = { entryKey: {s: "watching"|"watched"|"favorite"|"plan", r: number} }
     It never replaces the real watchlist status; the three non-favorite
     states are mirrored through vwlSetStatus so AniList pushes still work. */
  var META_KEY = 'vw_watchlist_meta';

  function readMeta() {
    try {
      var m = JSON.parse(localStorage.getItem(META_KEY) || '{}');
      return m && typeof m === 'object' ? m : {};
    } catch (_) { return {}; }
  }

  function writeMeta(m) {
    try { localStorage.setItem(META_KEY, JSON.stringify(m)); } catch (_) {}
  }

  // Profile grouping mirrors the real status for watching/watched/plan, but
  // sync can change status behind its back. Keep the two in step; favorites
  // stay favorites.
  function syncMetaStatus(key, status) {
    var m = readMeta();
    var e = m[key];
    if (!e || e.s === 'favorite' || !/^(watching|watched|plan)$/.test(String(e.s || ''))) return false;
    var mapped = status === 'watching' ? 'watching' : status === 'watched' ? 'watched' : 'plan';
    if (e.s === mapped) return false;
    e.s = mapped;
    writeMeta(m);
    return true;
  }

  function watchState(item) {
    var e = item && readMeta()[item.key];
    if (e && /^(favorite|watching|watched|plan)$/.test(String(e.s || ''))) return e.s;
    if (item && item.status === 'watching') return 'watching';
    if (item && item.status === 'watched') return 'watched';
    return 'plan';
  }

  function favTitle(it) { return String((it && (it.title || it.name)) || ''); }

  window.vwlMeta = readMeta;
  window.vwlWatchState = watchState;
  window.vwlSetWatchState = function (key, state) {
    if (!key) return;
    var m = readMeta();
    var e = m[key] || {};
    e.s = state;
    if (state === 'favorite') {
      var max = 0;
      Object.keys(m).forEach(function (k) {
        if (m[k] && m[k].s === 'favorite' && typeof m[k].r === 'number') max = Math.max(max, m[k].r);
      });
      e.r = e.r || max + 1;
    } else {
      delete e.r;
    }
    m[key] = e;
    writeMeta(m);
    var mapped = state === 'watching' ? 'watching' : state === 'watched' ? 'watched' : state === 'plan' ? 'planning' : '';
    if (mapped) window.vwlSetStatus(key, mapped);
    else window.dispatchEvent(new CustomEvent('vwl-updated'));
  };
  window.vwlFavorites = function (items) {
    var m = readMeta();
    return (items || []).filter(function (it) { return watchState(it) === 'favorite'; })
      .sort(function (a, b) {
        var ra = m[a.key] && typeof m[a.key].r === 'number' ? m[a.key].r : Infinity;
        var rb = m[b.key] && typeof m[b.key].r === 'number' ? m[b.key].r : Infinity;
        if (ra !== rb) return ra < rb ? -1 : 1;
        return favTitle(a).localeCompare(favTitle(b));
      });
  };
  window.vwlMoveFavorite = function (items, key, dir) {
    var m = readMeta();
    var favs = window.vwlFavorites(items);
    var i = -1;
    for (var n = 0; n < favs.length; n++) if (favs[n].key === key) i = n;
    var j = i + dir;
    if (i < 0 || j < 0 || j >= favs.length) return;
    var tmp = favs[i]; favs[i] = favs[j]; favs[j] = tmp;
    favs.forEach(function (it, idx) {
      var e = m[it.key] || {};
      e.s = 'favorite';
      e.r = idx + 1;
      m[it.key] = e;
    });
    writeMeta(m);
    window.dispatchEvent(new CustomEvent('vwl-updated'));
  };

  /* Bulk date update without AniList pushes — pull-sync companion to
     vwlBulkSetStatus. byKey = { key: { startedAt, completedAt } } */
  window.vwlBulkSetDates = function (byKey) {
    var list = getList();
    var changed = 0;
    list.forEach(function (i) {
      var d = byKey && byKey[i.key];
      if (!d) return;
      var touched = false;
      if ('startedAt' in d) {
        var ns = d.startedAt || '';
        if ((i.startedAt || '') !== ns) {
          if (ns) i.startedAt = ns; else delete i.startedAt;
          changed++; touched = true;
        }
      }
      // null clears (non-watched AniList entries must drop stale finish dates)
      if ('completedAt' in d) {
        var nc = d.completedAt || '';
        if ((i.completedAt || '') !== nc) {
          if (nc) i.completedAt = nc; else delete i.completedAt;
          changed++; touched = true;
        }
      }
      if (touched) i.updatedAt = Date.now();
    });
    if (changed) { setList(list); refreshSidebar(); }
    return changed;
  };

  /* Star rating (0–5, halves) for the detail-card widget + AniList sync.
     Same value the widget shows; KQ stores it 1–10 (×2). Fires vwl-updated
     so the KQ live push picks it up — no AniList op (scores differ per user). */
  window.vwlSetRating = function (key, rating, meta) {
    var list = getList();
    var it = null;
    list.forEach(function (i) { if (i.key === key) it = i; });
    if (!it) {
      // Rating implies tracking: create the entry (was a silent no-op).
      it = {
        key: key,
        cat: (meta && meta.cat) || (key.indexOf('ANI_') === 0 ? 'anime' : key.indexOf('VDT_') === 0 ? 'shows' : 'movies'),
        title: (meta && meta.title) || key,
        image: (meta && meta.image) || "",
        genres: (meta && meta.genres) || [],
        status: 'watching',
        startedAt: todayIso(),
      };
      list.unshift(it);
    }
    if (rating == null || rating <= 0) delete it.rating;
    else it.rating = Math.min(5, Math.round(rating * 2) / 2);
    it.updatedAt = Date.now();
    setList(list);
    window.dispatchEvent(new CustomEvent('vwl-updated'));
    return true;
  };

  /* Bulk remove without AniList/KQ pushes — sync dedup cleanup. keys = [key] */
  window.vwlRemoveSilent = function (keys) {
    if (!keys || !keys.length) return 0;
    var drop = {};
    keys.forEach(function (k) { drop[k] = true; });
    var list = getList();
    var next = list.filter(function (i) { return !drop[i.key]; });
    if (next.length === list.length) return 0;
    var removedKeys = list.filter(function (i) { return drop[i.key]; }).map(function (i) { return i.key; });
    markPendingDelMany(removedKeys);
    setList(next);
    refreshSidebar();
    return list.length - next.length;
  };

  /* Bulk rating apply without pushes — pull-sync companion. byKey = { key: stars } */
  window.vwlBulkSetRatings = function (byKey) {
    var list = getList();
    var changed = 0;
    list.forEach(function (i) {
      var r = byKey && byKey[i.key];
      if (r == null) return;
      r = Math.min(5, Math.round(r * 2) / 2);
      if (i.rating !== r) { i.rating = r; i.updatedAt = Date.now(); changed++; }
    });
    if (changed) setList(list);
    return changed;
  };

  /* Bulk genre apply without pushes — AniList pull-sync companion.
     byKey = { key: [genre, ...] } */
  window.vwlBulkSetGenres = function (byKey) {
    var list = getList();
    var changed = 0;
    list.forEach(function (i) {
      var gs = byKey && byKey[i.key];
      if (!gs || !gs.length) return;
      if (JSON.stringify(i.genres || []) !== JSON.stringify(gs)) {
        i.genres = gs.slice(0, 12);
        i.updatedAt = Date.now();
        changed++;
      }
    });
    if (changed) setList(list);
    return changed;
  };

  /* Bulk episode-progress apply without pushes — AniList pull-sync.
     byKey = { key: {ep} }; merges ep only, keeps playback pos/dur. */
  window.vwlBulkSetProgress = function (byKey) {
    var list = getList();
    var changed = 0;
    list.forEach(function (i) {
      var p = byKey && byKey[i.key];
      if (!p || !p.ep) return;
      i.progress = i.progress || {};
      if (i.progress.ep !== p.ep) {
        i.progress.ep = p.ep;
        i.updatedAt = Date.now();
        changed++;
      }
    });
    if (changed) setList(list);
    return changed;
  };

  /* Bulk status update without AniList pushes — used by the pull-sync so
     imported statuses don't echo back. byKey = { key: status } */
  window.vwlBulkSetStatus = function (byKey) {
    var list = getList();
    var changed = 0;
    var metaChanged = false;
    list.forEach(function (i) {
      var s = byKey && byKey[i.key];
      if (s && i.status !== s) {
        i.status = s;
        if (s !== 'watched' && i.completedAt) delete i.completedAt;
        i.updatedAt = Date.now();
        changed++;
      }
      if (s && syncMetaStatus(i.key, s)) metaChanged = true;
    });
    if (changed) { setList(list); refreshSidebar(); }
    if (metaChanged) window.dispatchEvent(new CustomEvent('vwl-updated'));
    return changed;
  };

  function markPendingDel(key) {
    if (wlSynced[key] && !wlPendingDel[key]) wlPendingDel[key] = Date.now();
  }
  function markPendingDelMany(keys) {
    (keys || []).forEach(markPendingDel);
  }
  function removeItem(key) {
    var removed = getList().find(function (i) { return i.key === key; });
    markPendingDel(key);
    setList(getList().filter(function (i) { return i.key !== key; }));
    refreshSidebar();
    if (removed && window.vwAniListPush) window.vwAniListPush('remove', removed);
  }

  /* Bulk add without AniList pushes — used by the AniList pull-sync
     (anilist.js) so imported entries don't echo back to AniList. */
  window.vwlBulkAdd = function (items) {
    var list = getList();
    var added = 0;
    (items || []).forEach(function (it) {
      if (!it || !it.key) return;
      if (list.some(function (i) { return i.key === it.key; })) return;
      if (!it.status) it.status = 'planning';
      if (!it.updatedAt) it.updatedAt = Date.now();
      list.push(it);
      added++;
    });
    if (added) { setList(list); refreshSidebar(); }
    return added;
  };

  /* Keep every +/✓ card button (movie grid, Anikoto grid, home posters)
     in step with the list, no matter where the change came from. */
  function syncAddButtons() {
    document.querySelectorAll('.vwl-add-btn[data-key]').forEach(function (btn) {
      if (btn.classList.contains('vwl-spinning')) return; // mid add-animation
      var active = isInList(btn.dataset.key);
      btn.classList.toggle('vwl-checked', active);
      btn.innerHTML = active ? SVG_CHECK : SVG_PLUS;
      btn.title = active ? 'In watchlist' : 'Add to watchlist';
    });
  }

  /* Exposed for the home UI (hero + newest-added + watchlist view) */
  window.vwlHas = isInList;
  window.vwlGet = getList;
  window.vwlToggle = function (item) {
    if (isInList(item.key)) { removeItem(item.key); return false; }
    addItem(item);
    return true;
  };
  window.vwlAttachButton = attachButton;

  /* ─────────────────────────────────────────────────────
     SVG icons
  ───────────────────────────────────────────────────── */
  var SVG_PLUS  = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><line x1="12" y1="4" x2="12" y2="20"/><line x1="4" y1="12" x2="20" y2="12"/></svg>';
  var SVG_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 13 9 18 20 7"/></svg>';
  var SVG_TRASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4h6v2"/></svg>';
  var SVG_DL    = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:12px;height:12px;flex-shrink:0"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
  var SVG_UL    = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:12px;height:12px;flex-shrink:0"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 5 17 10"/><line x1="12" y1="5" x2="12" y2="17"/></svg>';

  /* Shared icons for external modules (virohome.js continue-watching rows) */
  window.vwlIcons = { plus: SVG_PLUS, check: SVG_CHECK };

  /* ─────────────────────────────────────────────────────
     Export / Import
  ───────────────────────────────────────────────────── */
  function exportList() {
    var list = getList();
    if (!list.length) { showToast('Watchlist is empty'); return; }
    var blob = new Blob([JSON.stringify(list, null, 2)], { type: 'application/json' });
    var url  = URL.createObjectURL(blob);
    var a    = document.createElement('a');
    a.href = url; a.download = 'virowatch-watchlist.json';
    document.body.appendChild(a); a.click();
    document.body.removeChild(a); URL.revokeObjectURL(url);
  }

  function importList(file) {
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var imported = JSON.parse(e.target.result);
        if (!Array.isArray(imported)) throw new Error();
        var existing = getList();
        var added = 0;
        imported.forEach(function (item) {
          if (item && item.key && item.title && item.cat) {
            if (!existing.some(function (i) { return i.key === item.key; })) {
              existing.push(item); added++;
            }
          }
        });
        setList(existing);
        refreshSidebar();
        showToast(added + ' item' + (added !== 1 ? 's' : '') + ' imported');
      } catch (_) {
        showToast('Invalid watchlist file');
      }
    };
    reader.readAsText(file);
  }

  /* ─────────────────────────────────────────────────────
     Toast
  ───────────────────────────────────────────────────── */
  function showToast(msg) {
    var t = document.getElementById('vwl-toast');
    if (!t) { t = document.createElement('div'); t.id = 'vwl-toast'; document.body.appendChild(t); }
    t.textContent = msg;
    t.className = 'vwl-show';
    clearTimeout(t._tid);
    t._tid = setTimeout(function () { t.className = ''; }, 2400);
  }

  /* ─────────────────────────────────────────────────────
     Load item into player — uses window.viroPlay from content.js
  ───────────────────────────────────────────────────── */
  function loadItem(item) {
    if (window.vwSettingsClose) window.vwSettingsClose(); // close settings popup

    // Anikoto items must be fetched + injected before playing.
    var aniId = item.aniId ||
      (item.key && item.key.indexOf('ANI_') === 0 ? item.key.slice(4) : null);
    if (aniId && typeof window.openAnikotoById === 'function') {
      showToast('Loading…');
      window.openAnikotoById(aniId).then(function (ok) {
        if (!ok) showToast('Could not load — not available yet');
      }).catch(function () { showToast('Failed to load item'); });
      return;
    }

    // Vidnest items (movies/shows/anime) are injected on demand too.
    // bandit-player owns the failure toast for VD keys; caller stays silent.
    if (item.key && /^VD[MTA]_/.test(item.key) && typeof window.openVidnestById === 'function') {
      window.openVidnestById(item.key).catch(function () { showToast('Failed to load item'); });
      return;
    }

    if (typeof window.viroPlay !== 'function') {
      showToast('Player not ready — try again');
      return;
    }
    window.viroPlay(item.cat, item.key).then(function (ok) {
      if (!ok) showToast('Could not load — content may have been removed');
    }).catch(function () {
      showToast('Failed to load item');
    });
  }

  /* ─────────────────────────────────────────────────────
     Sidebar section
  ───────────────────────────────────────────────────── */
  var sidebarDirty = false;
  function sidebarOpenNow() {
    var ov = document.getElementById('vwSettings');
    if (ov) return ov.classList.contains('vws-open');
    return true;
  }
  function refreshSidebar() {
    syncAddButtons();
    window.dispatchEvent(new CustomEvent('vwl-updated'));
    if (!sidebarOpenNow()) { sidebarDirty = true; return; }
    renderSidebarRows();
  }
  function renderSidebarRows() {
    sidebarDirty = false;
    var countEl = document.getElementById('vwlSummaryCount');
    if (!countEl) return;
    var list = getList();
    countEl.textContent = String(list.length);
    var title = document.querySelector('#vwl-section .vwl-summary-title');
    if (title) title.textContent = list.length === 1 ? 'watchlist title saved' : 'watchlist titles saved';
  }

  function buildSidebarSection() {
    var nav = document.querySelector('#vwSettingsNav, .app-sidebar nav');
    if (!nav || document.getElementById('vwl-section')) return;

    var section = document.createElement('div');
    section.id = 'vwl-section';
    section.className = 'app-sidebar-custom-section';

    var head = document.createElement('div');
    head.className = 'vwa-sethead';
    var h = document.createElement('h3');
    h.className = 'vwa-set-title';
    h.textContent = 'Saved titles';
    var hint = document.createElement('div');
    hint.className = 'vwa-set-hint';
    hint.textContent = 'Manage individual titles on the Watchlist page; this is your account summary.';
    head.append(h, hint);
    section.appendChild(head);

    var summary = document.createElement('div');
    summary.className = 'vwl-summary';
    var num = document.createElement('span');
    num.className = 'vwl-summary-num';
    num.id = 'vwlSummaryCount';
    num.textContent = '0';
    var copy = document.createElement('div');
    copy.className = 'vwl-summary-copy';
    var title = document.createElement('div');
    title.className = 'vwl-summary-title';
    title.textContent = 'watchlist titles saved';
    var sub = document.createElement('div');
    sub.className = 'vwl-summary-sub';
    sub.textContent = 'Synced with ViroBox · Movies, TV shows and anime';
    copy.append(title, sub);
    var pill = document.createElement('span');
    pill.className = 'vwl-summary-pill';
    pill.textContent = 'Synced';
    summary.append(num, copy, pill);
    section.appendChild(summary);

    var importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = '.json,application/json';
    importInput.hidden = true;
    importInput.addEventListener('change', function () {
      if (importInput.files && importInput.files[0]) {
        importList(importInput.files[0]);
        importInput.value = '';
      }
    });

    var btnRow = document.createElement('div');
    btnRow.className = 'vwl-btn-row vwl-settings-actions';

    var openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'app-sidebar-import-btn vwl-open-btn vws-primary-btn';
    openBtn.textContent = 'Open Watchlist';
    openBtn.addEventListener('click', function () {
      if (window.vwSettingsClose) window.vwSettingsClose();
      var rail = document.getElementById('railWatchlistBtn');
      if (rail) rail.click();
    });

    var exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'app-sidebar-import-btn vwl-half-btn';
    exportBtn.textContent = 'Export JSON';
    exportBtn.addEventListener('click', exportList);

    var importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.className = 'app-sidebar-import-btn vwl-half-btn';
    importBtn.textContent = 'Import JSON';
    importBtn.addEventListener('click', function () { importInput.click(); });

    btnRow.appendChild(openBtn);
    btnRow.appendChild(exportBtn);
    btnRow.appendChild(importBtn);

    section.appendChild(importInput);
    section.appendChild(btnRow);
    nav.appendChild(section);

    refreshSidebar();
  }

  /* ─────────────────────────────────────────────────────
     Add (+) button on each movie-item card
  ───────────────────────────────────────────────────── */
  function attachButton(mi) {
    if (mi.querySelector('.vwl-add-btn')) return;

    // Anikoto cards carry data-ani-id; native cards carry data-movie.
    var aniId = mi.dataset.aniId;
    var key   = aniId ? ('ANI_' + aniId) : mi.dataset.movie;
    if (!key) return;

    var p   = mi.querySelector('p, .title'); // .title = home poster cards
    var img = mi.querySelector('img');
    if (!p || !img) return;

    var title  = p.textContent.trim();
    var image  = img.src || '';
    var cat    = aniId ? 'anime' : (mi.dataset.cat || window._vwlCurrentCat || 'shows');
    var active = isInList(key);

    var btn = document.createElement('button');
    btn.className = 'vwl-add-btn' + (active ? ' vwl-checked' : '');
    btn.dataset.key = key;
    btn.title = active ? 'In watchlist' : 'Add to watchlist';
    btn.setAttribute('aria-label', 'Watchlist');
    btn.innerHTML = active ? SVG_CHECK : SVG_PLUS;

    btn.addEventListener('click', function (e) {
      e.stopPropagation();

      if (isInList(key)) {
        removeItem(key);
        btn.classList.remove('vwl-checked', 'vwl-spinning');
        btn.innerHTML = SVG_PLUS;
        btn.title = 'Add to watchlist';
      } else {
        btn.classList.add('vwl-spinning');
        var item = { key: key, title: title, image: image, cat: cat };
        if (aniId) item.aniId = Number(aniId);
        addItem(item);
        setTimeout(function () {
          btn.classList.remove('vwl-spinning');
          btn.classList.add('vwl-checked');
          btn.innerHTML = SVG_CHECK;
          btn.title = 'In watchlist';
        }, 430);
      }
    });

    mi.appendChild(btn);
  }

  /* ─────────────────────────────────────────────────────
     "＋ Watchlist" button in the player controls (next to 💬 Community)
  ───────────────────────────────────────────────────── */
  var playerWlBtn = null;
  var nowPlaying = null;

  window.addEventListener("vw-nowplaying", function (e) {
    nowPlaying = e.detail || null;
    syncPlayerBtn();
  });

  function playerBtn() {
    if (playerWlBtn) return playerWlBtn;
    var controls = document.querySelector(".player-controls");
    if (!controls) return null;
    var b = document.createElement("button");
    b.type = "button";
    b.id = "vwPlayerWlBtn";
    b.className = "button";
    b.style.display = "none";
    b.textContent = "＋ Watchlist";
    b.addEventListener("click", function () {
      if (!b._item) return;
      var added = window.vwlToggle(b._item);
      syncPlayerBtn();
      showToast(added ? "Added to watchlist" : "Removed from watchlist");
    });
    controls.appendChild(b); // moved next to Community when it appears
    playerWlBtn = b;
    return b;
  }

  function syncPlayerBtn() {
    var b = playerBtn();
    if (!b) return;
    var ok =
      nowPlaying && nowPlaying.cat && nowPlaying.mov &&
      nowPlaying.mov !== "PITSORT" && nowPlaying.mov !== "IPTV";
    b.style.display = ok ? "" : "none";
    if (!ok) return;
    var key = nowPlaying.mov;
    var info =
      window.mediaData && window.mediaData[nowPlaying.cat] &&
      window.mediaData[nowPlaying.cat][key];
    b._item = {
      key: key,
      cat: nowPlaying.cat,
      title: (info && info.title) || nowPlaying.title || (document.getElementById("nowPlayingTitle") || {}).textContent || key,
      image: nowPlaying.image || (info && info.image) || (info && info.img) || "",
    };
    if (key.indexOf("ANI_") === 0) b._item.aniId = Number(key.slice(4));
    // No poster in mediaData for this key: fill from TMDB once (also
    // patches the stored entry so the watchlist card gets its art).
    if (!b._item.image && /^(VDM_|VDT_)/.test(key) && typeof window.vidnestTmdb === "function") {
      var m = key.match(/^(VDM|VDT)_(\d+)$/);
      if (m) {
        Promise.resolve(window.vidnestTmdb((m[1] === "VDT" ? "/tv/" : "/movie/") + m[2], {})).then(function (d) {
          var poster = d && d.poster_path ? "https://image.tmdb.org/t/p/w342" + d.poster_path : "";
          if (!poster) return;
          b._item.image = poster;
          var lst = getList();
          var f = lst.find(function (x) { return x.key === key; });
          if (f && !f.image) { f.image = poster; setList(lst); }
        }).catch(function () {});
      }
    }
    var inList = isInList(key);
    b.textContent = inList ? "✓ In watchlist" : "＋ Watchlist";
    b.title = inList ? "In watchlist" : "Add to watchlist";
    placeNextToCommunity();
  }

  // Keep this button docked right after Next (before the full-width
  // downloadContainer, which would otherwise wrap it onto its own line).
  function placeNextToCommunity() {
    if (!playerWlBtn) return;
    var anchor = document.getElementById("nextEpisode");
    if (!anchor || anchor.parentNode !== playerWlBtn.parentNode) return;
    if (playerWlBtn.previousSibling === anchor) return;
    anchor.parentNode.insertBefore(playerWlBtn, anchor.nextSibling);
  }

  function watchPlayerControls() {
    var controls = document.querySelector(".player-controls");
    if (!controls) return;
    new MutationObserver(placeNextToCommunity).observe(controls, {
      childList: true,
    });
  }

  // Page may restore a playing state before the first vw-nowplaying
  // event reaches this listener (content.js's DOMContentLoaded runs first)
  function initFromSaved() {
    var last = null;
    try { last = JSON.parse(localStorage.getItem("lastState") || "null"); } catch (_) {}
    if (last && last.cat && last.mov) {
      nowPlaying = last;
      syncPlayerBtn();
    }
  }

  /* ─────────────────────────────────────────────────────
     Observe #movieList
  ───────────────────────────────────────────────────── */
  function observeContainer(el) {
    if (!el) return;
    el.querySelectorAll('.movie-item').forEach(attachButton);
    new MutationObserver(function (mutations) {
      mutations.forEach(function (m) {
        m.addedNodes.forEach(function (node) {
          if (node.nodeType === 1 && node.classList.contains('movie-item')) attachButton(node);
        });
      });
    }).observe(el, { childList: true });
  }

  function observeMovieList() {
    observeContainer(document.getElementById('movieList'));
    // These grids are built a moment after load (Anikoto's own catalog
    // index) - wait for each to appear.
    ['anikoto-grid'].forEach(function (id) {
      var tries = 0;
      (function waitGrid() {
        var g = document.getElementById(id);
        if (g) observeContainer(g);
        else if (tries++ < 15) setTimeout(waitGrid, 700);
      })();
    });
  }

  /* ─────────────────────────────────────────────────────
     Track active category for add button context
  ───────────────────────────────────────────────────── */
  function trackCategory() {
    document.querySelectorAll('.movie-item-banner[data-category]').forEach(function (b) {
      b.addEventListener('click', function () { window._vwlCurrentCat = b.dataset.category; });
    });
  }

  /* ─────────────────────────────────────────────────────
     Styles
  ───────────────────────────────────────────────────── */
  function injectCSS() {
    if (document.getElementById('vwl-styles')) return;
    var s = document.createElement('style');
    s.id = 'vwl-styles';
    s.textContent =
      /* + button on card */
      '.vwl-add-btn{position:absolute;top:5px;left:5px;width:22px;height:22px;padding:0;border:none;border-radius:50%;background:transparent;color:rgba(255,255,255,0.92);display:flex;align-items:center;justify-content:center;cursor:pointer;z-index:10;transition:background .18s,transform .15s;filter:drop-shadow(0 1px 3px rgba(0,0,0,.75));}' +
      '.vwl-add-btn svg{width:12px;height:12px;pointer-events:none;}' +
      '.movie-item:hover .vwl-add-btn,.poster:hover .vwl-add-btn{background:rgba(0,0,0,.52);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);}' +
      /* home posters keep their badge top-left, so the + sits top-right */
      '.poster .vwl-add-btn{left:auto;right:5px;}' +
      '.vwl-add-btn:hover{transform:scale(1.18);}' +
      '.vwl-add-btn.vwl-checked{background:rgba(255,255,255,.16);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);color:#fff;}' +
      '.vwl-add-btn.vwl-checked:hover{background:rgba(200,55,55,.52);}' +
      '@keyframes vwl-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}' +
      '.vwl-add-btn.vwl-spinning{animation:vwl-spin .42s ease-out forwards;background:rgba(0,0,0,.52);}' +

      /* watchlist section (inside the settings popup — uses theme tokens) */
      '.vwl-list{display:flex;flex-direction:column;gap:5px;max-height:250px;overflow-y:auto;margin:8px 0;}' +
      '.vwl-list::-webkit-scrollbar{width:3px;}' +
      '.vwl-list::-webkit-scrollbar-thumb{background:var(--vw-border-strong,rgba(255,255,255,.14));border-radius:2px;}' +
      '.vwl-item{display:flex;align-items:center;gap:8px;padding:6px 7px;background:var(--vw-chip-bg,rgba(255,255,255,.06));border:1px solid var(--vw-border,rgba(255,255,255,.09));border-radius:8px;cursor:pointer;transition:background .18s,border-color .18s;min-width:0;}' +
      '.vwl-item:hover{background:var(--vw-hover-strong,rgba(255,255,255,.12));border-color:var(--vw-active-border,rgba(255,255,255,.2));}' +
      '.vwl-item-img{width:30px;height:44px;object-fit:cover;border-radius:4px;flex-shrink:0;}' +
      '.vwl-item-title{flex:1;font-size:.78rem;font-weight:500;color:var(--vw-text,rgba(255,255,255,.88));line-height:1.25;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;min-width:0;}' +
      '.vwl-item-remove{flex-shrink:0;width:26px;height:26px;padding:5px;border:none;border-radius:5px;background:rgba(255,60,60,.14);color:rgba(255,110,110,.85);cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .18s,color .18s;}' +
      '.vwl-item-remove:hover{background:rgba(255,60,60,.4);color:#fff;}' +
      '.vwl-item-remove svg{width:13px;height:13px;}' +
      '.vwl-empty{font-size:.76rem;color:var(--vw-faint,rgba(255,255,255,.3));text-align:center;padding:12px 0 4px;}' +

      /* export/import row */
      '.vwl-btn-row{display:flex;gap:6px;margin-top:4px;}' +
      '.vwl-half-btn{flex:1;padding:8px 4px!important;margin-bottom:0!important;font-size:.78rem!important;display:flex!important;align-items:center;justify-content:center;gap:4px;}' +

      /* toast */
      '#vwl-toast{position:fixed;bottom:80px;left:50%;transform:translateX(-50%) translateY(8px);background:rgba(20,20,20,.92);color:rgba(255,255,255,.93);padding:7px 18px;border-radius:18px;font-size:.82rem;font-family:"Kanit",sans-serif;opacity:0;pointer-events:none;z-index:99999;white-space:nowrap;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.08);transition:opacity .22s,transform .22s;}' +
      '#vwl-toast.vwl-show{opacity:1;transform:translateX(-50%) translateY(0);}';
    document.head.appendChild(s);
  }

  /* ─────────────────────────────────────────────────────
     Init
  ───────────────────────────────────────────────────── */
  function init() {
    injectCSS();
    buildSidebarSection();
    (function watchSettingsOpen() {
      var ov = document.getElementById('vwSettings');
      if (!ov || !window.MutationObserver) return;
      new MutationObserver(function () {
        if (ov.classList.contains('vws-open') && sidebarDirty) renderSidebarRows();
      }).observe(ov, { attributes: true, attributeFilter: ['class'] });
    })();
    trackCategory();
    observeMovieList();
    watchPlayerControls();
    initFromSaved();
    window.addEventListener("vwl-updated", syncPlayerBtn);
    window.addEventListener("vwl-updated", function () { listKeySet = null; });
    window.addEventListener("storage", function (e) {
      if (e.key === STORE_KEY || e.key === null) { wlMem = null; listKeySet = null; }
    });
    wlRestoreQuotaBackup();
    // Viro account sync triggers (WATCHLIST-PLAN §3)
    function wlPullSoon() {
      var run = function () { setTimeout(wlPull, 300); };
      if (document.readyState === 'complete') run();
      else window.addEventListener('load', run, { once: true });
    }
    window.addEventListener("vw-account-changed", function () { wlSynced = {}; wlPullSoon(); });
    window.addEventListener("online", function () { wlPull(); wlFlush(); });
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && Date.now() - wlLastPullAt > 60000) wlPull();
    });
    setTimeout(function () { if (wlSession()) wlPullSoon(); }, 2500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
