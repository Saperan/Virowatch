/**
 * pitsport-live.js  —  Virowatch PitSport Live Integration
 *
 * PitSport's site is a client-rendered SvelteKit app, so the event
 * listings and embed links don't exist in the raw HTML anymore — only
 * after the page hydrates in a real browser. Scraping it is no longer
 * viable. Instead this calls PitSport's own public JSON API directly,
 * which is CORS-open, so no proxy is needed at all.
 *
 * Popup ads: the embdlol.st embed page unconditionally loads a popunder
 * ad script on mount (no referrer exemption — the same zone config is
 * served for every referrer), and its inline sandbox guard kills the
 * player if the iframe is sandboxed, so neither sandboxing nor a
 * referrer trick can fix it there. What works: api.embdlol.st/watch
 * turns an embed slug into a direct .m3u8 (CORS-open at every hop), so
 * embdlol entries play in our own <video> via sentinel URLs
 * (about:blank#vwpit-N), like iptv.js. The iframe embed remains only
 * as a last-resort fallback when the direct stream cannot play.
 *
 * PPTV (PPV) entries embed on taifood-blog.asia instead: same sentinel
 * pattern, but the slug resolves through our backend
 * (server/pptv-server.py: headless capture + HLS proxy, because the CDN
 * 403s any non-taifood Origin). Segments are PNG-disguised TS like
 * embdlol's, so the image loader below decodes both.
 *
 * Live segments arrive as PNGs with the MPEG-TS bytes stuffed in the
 * pixels ("KWP1" header); the decode lives in the custom hls.js loader
 * below. Stock hls.js would fatal on those fragments.
 */

(function () {
  'use strict';

  // API base is read from the live site's inline SvelteKit env
  // (__sveltekit_*.env.PUBLIC_API_BASE_URL). Currently:
  const API        = 'https://pitsport.st/api/v1';
  const SITE       = 'https://pitsport.st';
  // PPV mirrors the same stream list under two hosts; .st is primary.
  const PPV_APIS   = ['https://api.ppv.st/api/streams', 'https://api.ppv.cx/api/streams'];
  const WATCH_API  = 'https://api.embdlol.st/watch';
  const HLS_CDN    = 'https://cdn.jsdelivr.net/npm/hls.js@1.6.16/dist/hls.min.js';
  const EMBDLOL_RE = /^https?:\/\/embdlol\.st\/embed\/([^/?#]+)/i;
  // PPTV (PPV section below) embeds live on taifood-blog.asia; the slug is
  // everything after /embed/ (events carry date/team path segments).
  const TAIFOOD_RE = /^https?:\/\/taifood-blog\.asia\/embed\/(.+?)\/?(?:[?#].*)?$/i;
  // PPV moved off taifood: current iframe URLs are TikTok CDN embeds such as
  // https://p16-common-sign.tiktokcdn-eu.st/embed/nfl-network (slug may have /).
  const TIKTOK_PPV_RE = /^https?:\/\/(?:[a-z0-9-]+\.)*tiktokcdn-eu\.st\/embed\/(.+?)\/?(?:[?#].*)?$/i;
  const DEFAULT_BASE = 'https://virobox.cc/api/vw';
  const SENTINEL_RE = /^about:blank#vwpit-(\d+)$/;
  // pitsport.st/favicon is unreliable — use the same logo as shows.js
  const PITSPORT_LOGO =
    'https://styles.redditmedia.com/t5_gimzou/styles/profileIcon_xcbdmlpt1vgg1.png?frame=1&auto=webp&crop=256%3A256%2Csmart&s=a81a6627212a1de0d75a0e4381aa963812a1da5c';

  window._pitsportLoaded  = false;
  window._pitsportLoading = false;
  window.pitsportLogo     = PITSPORT_LOGO;

  // Structured mirror of PSLiveNow/PSUpcoming/PS247 for the Live page. Same
  // order, so a card's {season,index} opens the matching player entry.
  window.pitsportEvents = { live: [], upcoming: [], 247: [], loading: false, error: "" };

  // embdlol entries behind sentinel URLs, by sentinel index (iptv.js pattern)
  let pitEntries = [];
  let currentPit = -1; // index of the direct session already starting/playing

  // API returns http://pitsport.st/... which mixed-content-blocks on the
  // https build; same host is fine over https.
  function secureImg(u) {
    return u ? String(u).replace(/^http:\/\/pitsport\.st/i, "https://pitsport.st") : "";
  }

  // ─────────────────────────────────────────────────────────────────
  // 1.  Fetch helper
  // ─────────────────────────────────────────────────────────────────

  async function fetchJSON(url) {
    try {
      const ctrl = new AbortController();
      const tid  = setTimeout(() => ctrl.abort(), 8000);
      const r    = await fetch(url, { signal: ctrl.signal });
      clearTimeout(tid);
      if (!r.ok) return null;
      return await r.json();
    } catch (_) {
      return null;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // 2.  Turn the /live-now response into a flat event list
  // ─────────────────────────────────────────────────────────────────

  function flattenPrograms(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter(s => s && s.programId)
      .map(s => ({
        id        : s.programId,
        title     : s.footer ? `${s.footer} - ${s.titleText}` : (s.titleText || String(s.programId)),
        watchUrl  : `${SITE}${s.playHref || `/programs/${s.programId}/play`}`,
        timestamp : s.sessionStart || 0,
        eventTitle: s.titleText || String(s.programId),
        league    : s.footer || "",
        session   : s.subtitle || "",
        logo      : secureImg(s.logo),
        background: secureImg(s.background),
      }));
  }

  function safeBg(u) {
    const s = String(u || "").trim();
    if (!/^https?:\/\//i.test(s)) return "";
    try {
      // Dead legacy PPV poster host (ERR_NAME_NOT_RESOLVED on every Live open).
      if (/(^|\.)poocloud\.in$/i.test(new URL(s).hostname)) return "";
    } catch (_) { return ""; }
    return s;
  }

  // PPV list: categories -> streams. Buckets by the live window (all unix
  // seconds); always_live (or starts_at 0) means a permanent channel.
  function flattenPPV(cats, now) {
    const out = { live: [], upcoming: [], always: [] };
    (cats || []).forEach(cat => {
      const league = cat.category_name || cat.category || "";
      (cat.streams || []).forEach(s => {
        if (!s || !s.iframe) return;
        const start = Number(s.starts_at) || 0;
        const end   = Number(s.ends_at) || 0;
        const ev = {
          id        : "ppv-" + s.id,
          ppv       : true,
          title     : s.name || "Live event",
          league    : league || s.tag || "",
          session   : s.source_tag || "",
          // seconds, like PitSport's sessionStart (vwLiveWhen/lpDate do *1000)
          timestamp : start,
          logo      : "",
          background: safeBg(s.poster),
          embedUrl  : s.iframe,
        };
        if (Number(s.always_live) === 1 || start === 0) out.always.push(ev);
        else if (start > now) out.upcoming.push(ev);
        else if (!end || end > now) out.live.push(ev); // open-ended = still live
      });
    });
    out.live.sort((a, b) => a.timestamp - b.timestamp);
    out.upcoming.sort((a, b) => a.timestamp - b.timestamp);
    out.always.sort((a, b) => a.league.localeCompare(b.league) || a.title.localeCompare(b.title));
    return out;
  }

  async function fetchPPV() {
    for (const url of PPV_APIS) {
      const res = await fetchJSON(url);
      if (res && Array.isArray(res.streams)) return res.streams;
    }
    return null; // both mirrors down, PitSport alone still renders
  }

  // Cross-source duplicate guard by normalized title (PPV repeats some feeds).
  function normTitle(t) {
    return String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  }
  function dropDupTitles(primary, extra) {
    const seen = new Set(primary.map(e => normTitle(e.title)));
    return extra.filter(e => {
      const k = normTitle(e.title);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  function toEvent(ev, season, index) {
    return {
      season,
      index,
      id       : ev.id,
      title    : ev.eventTitle || ev.title,
      league   : ev.league || "",
      session  : ev.session || "",
      time     : ev.timestamp || 0,
      logo     : ev.logo || "",
      background: ev.background || "",
      embedUrl : ev.embedUrl || ev.watchUrl,
    };
  }

  function publishEvents(live, upcoming, always, loading, error) {
    window.pitsportEvents = {
      live    : (live || []).map((ev, i) => toEvent(ev, "PSLiveNow", i)),
      upcoming: (upcoming || []).map((ev, i) => toEvent(ev, "PSUpcoming", i)),
      247     : (always || []).map((ev, i) => toEvent(ev, "PS247", i)),
      loading : !!loading,
      error   : error || "",
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // 3.  Embed resolution — /programs/{id}/play returns the real embed
  // ─────────────────────────────────────────────────────────────────

  async function resolveEmbedUrl(ev) {
    const data = await fetchJSON(`${API}/programs/${ev.id}/play`);
    const d = data?.data || data;
    // ponytail: first allowed video wins, per-feed picker if users ask
    const vids = Array.isArray(d?.videos) ? d.videos.filter(v => v.allowed !== false && v.embedUrl) : [];
    return d?.video?.embedUrl || vids[0]?.embedUrl || ev.watchUrl;
  }

  // embdlol embeds become sentinel URLs played by the direct player below;
  // any other origin keeps its real URL and the normal iframe path.
  function pitVideoList(events) {
    // Source badge data for content.js episode tiles: sentinel idx -> label.
    window._pitSourceOf = window._pitSourceOf || {};
    return events.map(ev => {
      const url = ev.embedUrl || '';
      // Every PPV/PPTV event goes through the relay by full embed URL, never
      // by host-specific regex; a future iframe host change keeps working.
      if (ev.ppv && /^https?:\/\//i.test(url)) {
        pitEntries.push({ kind: 'taifood', slug: '', embedUrl: url, title: ev.title });
        window._pitSourceOf[pitEntries.length - 1] = 'PPTV';
        return 'about:blank#vwpit-' + (pitEntries.length - 1);
      }
      const m = TAIFOOD_RE.exec(url) || TIKTOK_PPV_RE.exec(url);
      if (m) {
        pitEntries.push({ kind: 'taifood', slug: m[1], embedUrl: url, title: ev.title });
        window._pitSourceOf[pitEntries.length - 1] = 'PPTV';
        return 'about:blank#vwpit-' + (pitEntries.length - 1);
      }
      const e = EMBDLOL_RE.exec(url);
      if (e) {
        pitEntries.push({ kind: 'embdlol', slug: e[1], embedUrl: url, title: ev.title });
        window._pitSourceOf[pitEntries.length - 1] = 'PIT';
        return 'about:blank#vwpit-' + (pitEntries.length - 1);
      }
      // PitSport program with no pre-resolved embed: resolve on play, not
      // for every card up front (30+ API calls per home load).
      if (!url && ev.id != null && ev.watchUrl) {
        pitEntries.push({
          kind: null, pending: true, id: ev.id, watchUrl: ev.watchUrl,
          title: ev.title, embedUrl: '',
        });
        window._pitSourceOf[pitEntries.length - 1] = 'PIT';
        return 'about:blank#vwpit-' + (pitEntries.length - 1);
      }
      // Never hand a live-stream URL to the shared iframe. Unknown hosts use
      // a sentinel + 'embed' kind and fail closed instead of loading an ad embed.
      if (url || ev.watchUrl) {
        pitEntries.push({ kind: 'embed', embedUrl: url || ev.watchUrl, title: ev.title });
        window._pitSourceOf[pitEntries.length - 1] = 'PPTV';
        return 'about:blank#vwpit-' + (pitEntries.length - 1);
      }
      return '';
    });
  }

  async function resolvePitEntry(entry) {
    if (!entry || !entry.pending) return entry;
    if (entry._resolving) return entry._resolving;
    entry._resolving = (async () => {
      const url = await resolveEmbedUrl({ id: entry.id, watchUrl: entry.watchUrl });
      entry.embedUrl = url || '';
      const tf = TAIFOOD_RE.exec(entry.embedUrl) || TIKTOK_PPV_RE.exec(entry.embedUrl);
      if (tf) {
        entry.kind = 'taifood';
        entry.slug = tf[1];
        const k = pitEntries.indexOf(entry);
        if (k >= 0) window._pitSourceOf[k] = 'PPTV';
      } else {
        const e = EMBDLOL_RE.exec(entry.embedUrl);
        entry.kind = e ? 'embdlol' : 'embed';
        entry.slug = e ? e[1] : '';
      }
      entry.pending = false;
      return entry;
    })().catch(e => { entry._resolving = null; throw e; });
    return entry._resolving;
  }

  // ─────────────────────────────────────────────────────────────────
  // 4.  Main loader & Fallback
  // ─────────────────────────────────────────────────────────────────

  function showFallback(reason) {
    if (!window.shows) window.shows = {};
    publishEvents([], [], [], false, reason);

    window.shows.PITSORT = {
      title : 'Live TV',
      image : PITSPORT_LOGO,
      PSFallback: {
        chapter       : 'PitSport unavailable',
        video         : ['https://pitsport.st/live-now'],
        episodeTitles : [`Open PitSport Live (${reason})`],
      },
    };

    if (window.mediaData?.shows) {
      window.mediaData.shows.PITSORT = window.shows.PITSORT;
    }

    window._pitsportLoaded  = true;
    window._pitsportLoading = false;
    window.dispatchEvent(new CustomEvent('pitsportReady', { detail: window.shows.PITSORT }));
  }

  async function buildPitSportData() {
    if (window._pitsportLoading) return;
    window._pitsportLoading = true;
    if (window.pitsportEvents) window.pitsportEvents.loading = true;

    const [res, ppvCats] = await Promise.all([fetchJSON(`${API}/live-now`), fetchPPV()]);
    const payload = res?.data || res;
    const nowSec  = Math.floor(Date.now() / 1000);

    const pitLiveRaw = payload ? flattenPrograms(payload.live) : [];
    const pitUpRaw   = payload ? flattenPrograms(payload.upcoming) : [];
    const ppv        = flattenPPV(ppvCats, nowSec);

    if (!pitLiveRaw.length && !pitUpRaw.length &&
        !ppv.live.length && !ppv.upcoming.length && !ppv.always.length) {
      showFallback(payload ? 'no live or upcoming events' : 'PitSport and PPV unreachable');
      return;
    }

    const pitLiveFinal = pitLiveRaw;
    const pitUp      = pitUpRaw;

    // PitSport first in Live now (home bar lead unchanged), then PPV by time.
    const liveNowFinal = pitLiveFinal.concat(dropDupTitles(pitLiveFinal, ppv.live)).slice(0, 30);
    const upcomingFinal = pitUp
      .concat(dropDupTitles(pitLiveFinal.concat(pitUp), ppv.upcoming))
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(0, 30);
    const alwaysFinal = ppv.always;

    pitEntries = [];
    publishEvents(liveNowFinal, upcomingFinal, alwaysFinal, false, "");

    if (!window.shows) window.shows = {};

    window.shows.PITSORT = {
      title : 'Live TV',
      image : PITSPORT_LOGO,
    };

    if (liveNowFinal.length) {
      window.shows.PITSORT.PSLiveNow = {
        chapter       : 'Live Now',
        video         : pitVideoList(liveNowFinal),
        episodeTitles : liveNowFinal.map(e => e.title),
      };
    }

    if (upcomingFinal.length) {
      window.shows.PITSORT.PSUpcoming = {
        chapter       : 'Upcoming Live',
        video         : pitVideoList(upcomingFinal),
        episodeTitles : upcomingFinal.map(e => e.title),
      };
    }

    if (alwaysFinal.length) {
      window.shows.PITSORT.PS247 = {
        chapter       : '24/7 Live',
        video         : pitVideoList(alwaysFinal),
        episodeTitles : alwaysFinal.map(e => e.title),
      };
    }

    if (window.mediaData?.shows) {
      window.mediaData.shows.PITSORT = window.shows.PITSORT;
    }

    window._pitsportLoaded  = true;
    window._pitsportLoading = false;

    window.dispatchEvent(new CustomEvent('pitsportReady', { detail: window.shows.PITSORT }));
  }

  window.reloadPitSport = buildPitSportData;

  // Phase 6: PitSport is the live group in the shared source registry.
  // play() is the same content.js path the Live cards use (viroResume).
  if (window.VWCore && window.VWCore.sources) {
    window.VWCore.sources.register({
      id: "pitsport",
      label: "PitSport",
      service: "PitSport",
      kind: "live",
      available: () => true,
      play: (ctx) => {
        if (!ctx || !ctx.season) return false;
        if (typeof window.viroResume !== "function") return false;
        window.viroResume("shows", "PITSORT", ctx.season, ctx.index);
        return true;
      },
      resolve: (ctx) => (ctx && (ctx.embedUrl || ctx.watchUrl)) || null,
    });
  }

  // ── Direct player for embdlol sentinel URLs ───────────────────
  // Mirrors iptv.js: watch the iframe src, hide it on a sentinel, and
  // play the stream resolved from api.embdlol.st/watch in our own
  // <video>. No embdlol page loads, so its popunder script never runs.

  let hls = null;
  let hlsLoading = null;
  let playToken = 0;
  let playerUI = null;
  // (embed fallback removed: direct playback or nothing, for every kind)

  function loadHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsLoading) return hlsLoading;
    hlsLoading = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = HLS_CDN;
      s.onload  = () => res(window.Hls);
      s.onerror = () => rej(new Error('hls.js failed to load'));
      document.head.appendChild(s);
    });
    return hlsLoading;
  }

  // ── Image-disguised segments ─────────────────────────────────
  // The live CDN serves each segment as a PNG whose pixels hold the
  // MPEG-TS bytes: "KWP1" + big-endian length + payload (or raw TS after
  // IEND). embdlol's custom hls.js decodes it in its loader; stock hls.js
  // cannot, which is why direct playback used to fatal on frag parse.
  // We decode in a custom loader so hls.js sees ordinary TS.

  const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const COLOR_NAME = { 0: 'gray', 2: 'rgb', 3: 'palette', 4: 'gray+alpha', 6: 'rgba' };
  let onDecodeError = null; // set by the current direct attempt

  function be32(b, o) {
    return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  }

  function inflateZlib(data) {
    if (typeof DecompressionStream !== 'function') {
      return Promise.reject(new Error('no DecompressionStream'));
    }
    return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate')))
      .arrayBuffer()
      .then(buf => new Uint8Array(buf));
  }

  function defilter(raw, width, height, ch) {
    const rowLen = width * ch;
    const stride = rowLen + 1;
    if (raw.length < stride * height) throw new Error('PNG pixel data too short');
    const out = new Uint8Array(rowLen * height);
    let prev = null;
    for (let y = 0; y < height; y++) {
      const f = raw[y * stride];
      const src = y * stride + 1;
      const dst = y * rowLen;
      for (let x = 0; x < rowLen; x++) {
        const a = x >= ch ? out[dst + x - ch] : 0;
        const b = prev ? prev[x] : 0;
        const c = prev && x >= ch ? prev[x - ch] : 0;
        let v = raw[src + x];
        if (f === 1) v += a;
        else if (f === 2) v += b;
        else if (f === 3) v += (a + b) >> 1;
        else if (f === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        } else if (f !== 0) throw new Error('bad PNG filter ' + f);
        out[dst + x] = v & 255;
      }
      prev = out.subarray(dst, dst + rowLen);
    }
    return out;
  }

  // Returns the TS bytes hidden in the image, or null when there are none.
  function tsFromPixels(px, ch) {
    ch = ch || 1;
    const envelope = (buf) => {
      if (buf.length >= 8 && buf[0] === 75 && buf[1] === 87 &&
          (buf[2] === 80 || buf[2] === 66) && buf[3] === 49) {
        const n = be32(buf, 4);
        if (n <= buf.length - 8) return buf.subarray(8, 8 + n);
      }
      return null;
    };
    // Legacy KWP1/KWB1 segments store the envelope bytes directly in pixels.
    let out = envelope(px);
    if (out) return out;
    if (px[0] === 0x47) {
      const end = px.length - (px.length % 188);
      return px.subarray(0, end); // trailing padding to a whole TS packet
    }
    // TikTok CDN image segments are 1-bit black/white bitmaps: pack each
    // pixel's luminance MSB-first into bytes, then read the KWB1 envelope.
    if (px.length >= ch * 64) {
      let binary = true;
      for (let k = 0; k < Math.min(px.length, ch * 16); k += ch) {
        if (px[k] !== 0 && px[k] !== 255) { binary = false; break; }
      }
      if (!binary) return null;
      const pixels = Math.floor(px.length / ch);
      const nBytes = Math.floor(pixels / 8);
      const packed = new Uint8Array(nBytes);
      let pi = 0;
      for (let i = 0; i < nBytes; i++) {
        let v = 0;
        for (let b = 0; b < 8; b++) {
          v = (v << 1) | (px[pi] > 127 ? 1 : 0);
          pi += ch;
        }
        packed[i] = v;
      }
      out = envelope(packed);
      if (out) return out;
      if (packed[0] === 0x47) {
        return packed.subarray(0, packed.length - (packed.length % 188));
      }
    }
    return null;
  }

  async function decodeSegment(data) {
    const b = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (b.length < 8 || b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4e || b[3] !== 0x47) {
      return b; // already plain TS (or whatever the server sent)
    }
    let off = 8;
    let width = 0, height = 0, depth = 0, color = 0, interlace = 0, kwLen = 0, iendEnd = 0;
    const idat = [];
    while (off + 8 <= b.length) {
      const len = be32(b, off);
      const type = String.fromCharCode(b[off + 4], b[off + 5], b[off + 6], b[off + 7]);
      const start = off + 8;
      const end = start + len;
      // taifood segments skip IEND: IHDR + one tiny IDAT, then raw TS glued
      // straight after the IDAT CRC. A non-letter chunk type at a sync byte
      // is that payload starting, not a corrupt PNG.
      if (!/^[A-Za-z]{4}$/.test(type)) {
        if (b[off] === 0x47) {
          const n = Math.floor((b.length - off) / 188) * 188;
          return b.subarray(off, off + n);
        }
        throw new Error('truncated PNG chunk ' + type);
      }
      if (end > b.length) throw new Error('truncated PNG chunk ' + type);
      if (type === 'IHDR') {
        width = be32(b, start);
        height = be32(b, start + 4);
        depth = b[start + 8];
        color = b[start + 9];
        interlace = b[start + 12];
      } else if (type === 'IDAT') {
        idat.push(b.subarray(start, end));
      } else if (type === 'kwLn') {
        kwLen = be32(b, start);
      } else if (type === 'IEND') {
        iendEnd = end + 4; // skip CRC
        break;
      }
      off = end + 4;
    }
    // Some segments append the TS payload after IEND; only use that path when
    // it really starts with a TS sync byte, or a padding chunk would win over
    // the KWP1 pixels.
    if (iendEnd && iendEnd + 1 < b.length && b[iendEnd] === 0x47) return b.subarray(iendEnd);

    const ch = CHANNELS[color];
    if (!ch || depth !== 8 || interlace !== 0) {
      throw new Error('unsupported PNG depth=' + depth + ' colour=' + (COLOR_NAME[color] || color) + ' interlace=' + interlace);
    }
    // Native fast path (embdlol KWP1 segments, RGB): the browser's own PNG
    // decoder does inflate+unfilter in ~20ms vs 100s of ms of JS defilter
    // per segment — at a 2.24s segment cadence that JS cost starved the
    // buffer. Canvas RGBA has a synthesized alpha=255 every 4th byte;
    // strip it to recover the packed RGB pixel bytes tsFromPixels expects.
    // Any failure falls through to the JS path below.
    if (color === 2 && typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(new Blob([b], { type: 'image/png' }));
        const cnv = document.createElement('canvas');
        cnv.width = bmp.width; cnv.height = bmp.height;
        const ctx = cnv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0);
        if (bmp.close) bmp.close();
        const rgba = ctx.getImageData(0, 0, cnv.width, cnv.height).data;
        const rgb = new Uint8Array((rgba.length / 4) * 3);
        for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
          rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2];
        }
        const ts = tsFromPixels(rgb, 3);
        if (ts) return ts;
        if (kwLen > 0 && kwLen <= rgb.length) return rgb.subarray(0, kwLen);
      } catch (_) { /* fall through to JS decode */ }
    }
    const z = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
    let p = 0;
    for (const c of idat) { z.set(c, p); p += c.length; }

    const pixels = defilter(await inflateZlib(z), width, height, ch);
    const ts = tsFromPixels(pixels, ch);
    if (ts) return ts;
    if (kwLen > 0 && kwLen <= pixels.length) return pixels.subarray(0, kwLen);
    throw new Error('no TS payload (colour=' + (COLOR_NAME[color] || color) + ', ' + pixels.length + ' bytes)');
  }

  // hls.js fragment loader: decode image segments before the demuxer sees them.
  function imageLoader(Hls) {
    const Base = Hls.DefaultConfig.loader;
    function ImageLoader(cfg) { Base.call(this, cfg); }
    ImageLoader.prototype = Object.create(Base.prototype);
    ImageLoader.prototype.constructor = ImageLoader;
    ImageLoader.prototype.load = function (ctx, cfg, callbacks) {
      const onSuccess = callbacks.onSuccess;
      const self = this;
      const wrapped = Object.assign({}, callbacks, {
        onSuccess(res, stats, context, net) {
          if (res && res.data && res.data.byteLength) {
            // A truncated PNG can leave DecompressionStream pending forever;
            // time the decode out so the attempt fails named instead of stalling.
            let tid = null;
            const timeout = new Promise((_, rej) => {
              tid = setTimeout(() => rej(new Error('segment decode timeout')), 8000);
            });
            Promise.race([decodeSegment(res.data), timeout]).then(
              data => { clearTimeout(tid); res.data = data; onSuccess.call(self, res, stats, context, net); },
              err => {
                clearTimeout(tid);
                const msg = String(err && err.message ? err.message : err);
                const tail = String((context && context.url) || '').split('/').pop().slice(0, 48);
                console.warn('[PitSport] segment decode failed (' + tail + '):', msg);
                // M3: a deterministic decode error kills the attempt at once
                // instead of burning hls.js frag retries on the same bytes.
                if (onDecodeError) onDecodeError(msg);
                else if (callbacks.onError) callbacks.onError.call(self, { code: 0, text: msg }, context, net);
              }
            );
            return;
          }
          onSuccess.call(self, res, stats, context, net);
        },
      });
      Base.prototype.load.call(this, ctx, cfg, wrapped);
    };
    return ImageLoader;
  }
  // Seek-hover preview (custom-player-ui) reuses this decoder for its
  // thumbnail stream; without it live previews stay black.
  window._vwPitImageLoader = imageLoader;

  function iframe()  { return document.getElementById('videoPlayer'); }
  function spinner() { return document.getElementById('videoSpinner'); }
  function frameEl() { return document.getElementById('vwPitFrame'); }

  function pitVideo() {
    let v = document.getElementById('vwPitPlayer');
    if (!v) {
      const frame = document.createElement('div');
      frame.id = 'vwPitFrame';
      frame.style.cssText =
        'flex:1;width:100%;min-width:0;min-height:200px;position:relative;display:none;';
      v = document.createElement('video');
      v.id = 'vwPitPlayer';
      v.playsInline = true;
      v.autoplay = true;
      v.style.cssText = 'width:100%;height:100%;display:block;background:#000;border:0;';
      frame.appendChild(v);
      const f = iframe();
      if (f && f.parentNode) f.parentNode.insertBefore(frame, f.nextSibling);
      if (window.VWPlayerUI) {
        playerUI = window.VWPlayerUI.attach(v, frame); // same control bar as Backup/IPTV
      } else {
        v.controls = true;
      }
    }
    return v;
  }

  function stopHls() {
    if (hls) { try { hls.destroy(); } catch (_) {} hls = null; }
    const v = document.getElementById('vwPitPlayer');
    if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (_) {} }
  }

  function showPit() {
    pitVideo();
    const f = iframe();
    if (f) f.style.display = 'none';
    const fr = frameEl();
    if (fr) fr.style.display = '';
    // megaplay-backup teardown may re-show the iframe right after our
    // sentinel lands in it — re-assert once the dust settles (iptv.js).
    setTimeout(() => {
      const f2 = iframe();
      if (f2 && frameEl() && frameEl().style.display !== 'none') f2.style.display = 'none';
    }, 50);
  }

  function hidePit() {
    stopHls();
    playToken++;
    currentPit = -1;
    const fr = frameEl();
    if (fr) fr.style.display = 'none';
    const f = iframe();
    if (f) f.style.display = '';
  }
  window.vwPitStop = hidePit;

  let toastTimer = null;
  function toast(msg) {
    let t = document.getElementById('vwPitToast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'vwPitToast';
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
    toastTimer = setTimeout(() => { t.style.opacity = '0'; }, 4000);
  }

  async function resolveWatch(slug) {
    try {
      const ctrl = new AbortController();
      const tid  = setTimeout(() => ctrl.abort(), 8000);
      const r = await fetch(WATCH_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ watchId: slug }),
        signal: ctrl.signal,
      });
      clearTimeout(tid);
      if (!r.ok) return null;
      const d = await r.json();
      return d && /^https?:\/\//i.test(d.url || '') && /\.m3u8(\?|$)/i.test(d.url) ? d.url : null;
    } catch (_) { return null; }
  }

  // PPTV/taifood: the sealed stream resolves server-side (server/pptv-server.py
  // — headless capture + HLS proxy; the CDN 403s our Origin direct). Returns
  // the proxy master URL, or null so the caller falls back to the embed iframe.
  function backendBase() {
    try {
      if (typeof window.viroBackendBase === 'function') {
        return Promise.resolve(window.viroBackendBase()).then(
          b => (b ? String(b).replace(/\/+$/, '') : DEFAULT_BASE),
          () => DEFAULT_BASE);
      }
    } catch (_) {}
    try {
      const s = localStorage.getItem('vw_search_server');
      if (s) return Promise.resolve(String(s).replace(/\/+$/, ''));
    } catch (_) {}
    return Promise.resolve(DEFAULT_BASE);
  }

  async function resolvePptv(entry) {
    const base = await backendBase();
    const query = entry.embedUrl
      ? 'embed=' + encodeURIComponent(entry.embedUrl)
      : 'slug=' + encodeURIComponent(entry.slug || '');
    const url = base + '/pptv/hls?' + query;
    for (let attempt = 0; attempt < 2; attempt++) {
      let headers = {};
      try { headers = (await Promise.resolve(window.viroApiHeaders ? window.viroApiHeaders() : {})) || {}; }
      catch (_) {}
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 45000);
        const r = await fetch(url, { headers, signal: ctrl.signal, cache: 'no-store' });
        clearTimeout(tid);
        if (r.status === 401 && attempt === 0) {
          try { if (window.viroClearApiToken) window.viroClearApiToken(); } catch (_) {}
          continue;
        }
        if (r.status >= 500 && attempt === 0) {
          await new Promise(res => setTimeout(res, 250));
          continue;
        }
        if (!r.ok) return null;
        const text = await r.text();
        return text.indexOf('#EXTM3U') !== -1 ? url : null;
      } catch (_) {
        if (attempt === 0) { await new Promise(res => setTimeout(res, 250)); continue; }
        return null;
      }
    }
    return null;
  }

  function hlsErrorText(d) {
    const bits = [d.type, d.details];
    const code = d.response && d.response.code;
    if (code) bits.push('HTTP ' + code);
    return bits.filter(Boolean).join('/') || 'unknown';
  }

  // One direct-start attempt. Resolves 'failed' before the first frame (retry
  // with a fresh token), 'fatal' after playback started (bounded restart), or
  // 'closed' when the player was torn down. The promise deliberately stays
  // pending while the stream plays so a later fatal error can be reported.
  function tryDirect(entry, token, v, label, onStarted, setWhy) {
    return new Promise(resolve => {
      let settled = false;
      let started = false;
      let timer = null;
      let nudge = null;
      let nudges = 0;
      let stallTimer = null;
      let lastTime = 0;
      let lastMoveAt = 0;
      let endedNudges = 0;
      const seenNonFatal = new Set();

      const decodeHandler = msg => fail('decode: ' + msg);
      const onPlaying = () => {
        if (settled || started) return;
        started = true;
        clearTimeout(timer);
        clearInterval(nudge);
        // Post-start stall guard: a starved stream can freeze without any
        // fatal hls error. If an unpaused video stops advancing for 15s,
        // restart through the bounded fresh-token path. A user pause sets
        // v.paused and is never touched.
        lastTime = v.currentTime;
        lastMoveAt = Date.now();
        stallTimer = setInterval(() => {
          if (settled) { clearInterval(stallTimer); return; }
          if (v.paused) { lastTime = v.currentTime; lastMoveAt = Date.now(); return; }
          if (Math.abs(v.currentTime - lastTime) > 0.25) {
            lastTime = v.currentTime;
            lastMoveAt = Date.now();
            return;
          }
          if (Date.now() - lastMoveAt >= 15000) {
            setWhy('stalled at ' + v.currentTime.toFixed(1) + 's (readyState ' + v.readyState + ')');
            console.warn('[PitSport] post-start stall: ' + v.currentTime.toFixed(1) + 's readyState=' + v.readyState + ' — restarting');
            settle('fatal');
          }
        }, 1000);
        onStarted();
      };
      const onEmptied = () => {
        // Tear-down only counts when the sentinel left the iframe (modal
        // closed / other provider); stopHls between retries fires it too.
        const f = iframe();
        const src = f ? f.getAttribute('src') : '';
        if (token !== playToken || !SENTINEL_RE.test(src || '')) settle('closed');
      };
      const onNativeError = () => { if (started) settle('fatal'); else fail('native HLS error'); };
      const onEnded = () => {
        if (settled || !started) return;
        // Live MSE duration grows with the buffer; playback that catches the
        // loaded end fires 'ended' and freezes while hls keeps buffering.
        // Step 1s back off the edge and resume; restart only if it recurs.
        endedNudges++;
        if (endedNudges > 2) {
          setWhy('stream ended at ' + v.currentTime.toFixed(1) + 's');
          console.warn('[PitSport] live stream keeps ending at ' + v.currentTime.toFixed(1) + 's — restarting');
          settle('fatal');
          return;
        }
        console.warn('[PitSport] live playback hit loaded end at ' + v.currentTime.toFixed(1) + 's — resuming (' + endedNudges + '/2)');
        try { if (isFinite(v.duration) && v.duration > 1) v.currentTime = v.duration - 1; } catch (_) {}
        // A rejected resume would leave the element paused with 'ended' never
        // refiring; take the bounded restart path instead of hanging.
        v.play().catch(() => settle('fatal'));
      };

      function cleanup() {
        clearTimeout(timer);
        clearInterval(nudge);
        clearInterval(stallTimer);
        v.removeEventListener('playing', onPlaying);
        v.removeEventListener('emptied', onEmptied);
        v.removeEventListener('error', onNativeError);
        v.removeEventListener('ended', onEnded);
        if (onDecodeError === decodeHandler) onDecodeError = null;
      }
      function settle(status) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(status);
      }
      function fail(why) {
        if (settled) return;
        entry._url = null; // next attempt re-resolves (expired token etc.)
        setWhy(why);
        console.warn('[PitSport] direct attempt ' + label + ' failed: ' + why);
        settle('failed');
      }

      v.addEventListener('playing', onPlaying);
      v.addEventListener('emptied', onEmptied);
      v.addEventListener('ended', onEnded);

      (async () => {
        // Restart attempts reuse the just-resolved URL (50s): a cold resolve
        // costs seconds-to-35s and was the visible "struggles to load" on
        // every reconnect. Signed URLs outlive this window; a CDN 403/404
        // still fails the attempt and the next one re-resolves fresh.
        let url = entry._url && Date.now() - entry._at < 50000 ? entry._url : null;
        if (!url) {
          url = entry.kind === 'taifood' ? await resolvePptv(entry) : await resolveWatch(entry.slug);
          if (url) { entry._url = url; entry._at = Date.now(); }
        }
        if (token !== playToken) return settle('closed');
        if (!url) return fail('no stream URL');
        v.dataset.vwPreviewSrc = url; // seek-hover preview thumbnail (custom-player-ui)
        onDecodeError = decodeHandler;

        let Hls = null;
        try {
          Hls = await Promise.race([
            loadHls(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('hls.js timeout')), 10000)),
          ]);
        } catch (_) { hlsLoading = null; }
        if (token !== playToken) return settle('closed');
        if (settled) return;

        // A stream that never reaches its first frame must not hang the loop.
        timer = setTimeout(() => { if (!started) fail('start timeout'); }, 45000);
        // Autoplay/duplicate-restart can pause a ready stream before its first
        // frame. Nudge only until 'playing' lands, never after playback began,
        // so a deliberate user pause is respected.
        nudge = setInterval(() => {
          if (settled || started) { clearInterval(nudge); return; }
          if (v.paused && v.readyState >= 3 && nudges < 14) {
            nudges++;
            v.play().catch(() => {});
          }
        }, 700);

        if (Hls && Hls.isSupported()) {
          const instance = new Hls({
            enableWorker: true,
            // No low-latency edge-hugging for either source: taifood DVR
            // windows are tiny and embdlol segments need PNG decode time;
            // measured buffer-ahead hit 0s repeatedly at the edge (stalls),
            // ~4s sitting back with zero waits. liveSyncDurationCount 4
            // keeps sports latency ~9s instead of ~13s at count 6.
            lowLatencyMode: false,
            liveSyncDurationCount: 4,
            maxBufferLength: 60,
            backBufferLength: 10,
            manifestLoadingTimeOut: 30000,
            fragLoadingMaxRetry: 6,
            loader: imageLoader(Hls),
            // PPTV plays through the token-gated virobox proxy; hls.js XHRs
            // don't carry the fetch headers resolvePptv used. Token was just
            // minted by resolvePptv (sessionStorage vw_api_token). Gated to
            // taifood entries + pptv paths so the token never leaks to a CDN.
            xhrSetup: entry.kind === 'taifood' ? (xhr, url) => {
              if (url && url.indexOf('/pptv/hls') === -1) return;
              let tok = '';
              try {
                const v = JSON.parse(sessionStorage.getItem('vw_api_token') || 'null');
                if (v && v.token && v.exp > Date.now() + 60000) tok = v.token;
              } catch (_) {}
              if (!tok) return;
              // hls.js 1.6 calls xhrSetup before xhr.open() on some loaders,
              // where setRequestHeader throws InvalidStateError. Hook open()
              // so the header lands after OPENED, before send().
              const origOpen = xhr.open.bind(xhr);
              xhr.open = function () {
                const r = origOpen.apply(xhr, arguments);
                try { xhr.setRequestHeader('Authorization', 'VWToken ' + tok); } catch (_) {}
                return r;
              };
            } : undefined,
          });
          hls = instance;
          instance.loadSource(url);
          instance.attachMedia(v);
          instance.on(Hls.Events.MANIFEST_PARSED, () => {
            if (token !== playToken || instance !== hls) return;
            v.play().catch(() => {});
            if (playerUI && playerUI.setQualityOptions && instance.levels?.length > 1) {
              const heights = [...new Set(instance.levels.map(l => l.height).filter(Boolean))].sort((a, b) => b - a);
              const opts = [{ value: 'auto', label: 'Auto' }]
                .concat(heights.map(h => ({ value: String(h), label: h + 'p' })));
              playerUI.setQualityOptions(opts, 'auto', (val) => {
                if (!hls || hls !== instance || !instance.levels) return;
                if (val === 'auto') { instance.autoLevelCapping = -1; instance.currentLevel = -1; return; }
                let idx = -1, best = -1;
                instance.levels.forEach((l, i) => { if (l.height <= Number(val) && l.height > best) { best = l.height; idx = i; } });
                if (idx === -1) idx = 0;
                instance.autoLevelCapping = idx;
                instance.currentLevel = idx;
              });
            }
          });
          instance.on(Hls.Events.ERROR, (_e, d) => {
            if (token !== playToken || !d) return;
            if (!d.fatal) {
              // Keep one line per error kind so a silent stall names itself
              // (buffer stalls, frag retries, playlist status codes).
              if (d.details && !seenNonFatal.has(d.details) && seenNonFatal.size < 8) {
                seenNonFatal.add(d.details);
                console.warn('[PitSport] hls non-fatal: ' + hlsErrorText(d));
              }
              return;
            }
            console.warn('[PitSport] ' + (started ? 'post-start fatal' : 'pre-play fatal') + ': ' + hlsErrorText(d));
            if (!started) return fail(hlsErrorText(d));
            setWhy(hlsErrorText(d));
            settle('fatal');
          });
        } else if (v.canPlayType('application/vnd.apple.mpegurl')) {
          v.src = url;
          v.addEventListener('error', onNativeError);
          v.play().catch(() => {});
        } else {
          fail('no HLS support');
        }
      })().catch(e => fail(String(e && e.message || e)));
    });
  }

  async function playPit(entry) {
    if (!entry || entry.kind === 'embed' || !entry.kind) {
      currentPit = -1;
      if (spinner()) spinner().style.display = 'none';
      hidePit();
      toast((entry && entry.kind === 'embed' ? 'PPTV' : 'PitSport') + ' stream unavailable (no direct source)');
      return;
    }
    const token = ++playToken;
    const MAX_ATTEMPTS = 3;
    const MAX_RESTARTS = 2;
    let attempt = 0;
    let restarts = 0;
    let startedOnce = false;
    let why = 'direct start failed';
    // (no embed fallback)
    stopHls();
    showPit();
    const v = pitVideo();
    if (playerUI && playerUI.setQualityOptions) {
      playerUI.setQualityOptions([{ value: 'auto', label: 'Auto' }], 'auto', () => {});
    }
    if (spinner()) spinner().style.display = 'block';
    const done = () => { if (token === playToken && spinner()) spinner().style.display = 'none'; };
    const restartUi = () => { stopHls(); showPit(); if (spinner()) spinner().style.display = 'block'; };

    while (token === playToken) {
      const res = await tryDirect(entry, token, v, attempt + restarts + 1, () => { startedOnce = true; done(); }, msg => { why = msg; });
      if (token !== playToken) return;
      if (res === 'closed') return;

      if (res === 'fatal' || (startedOnce && res === 'failed')) {
        restarts++;
        if (restarts > MAX_RESTARTS) {
          stopHls();
          currentPit = -1;
          done();
          toast('Stream interrupted');
          return;
        }
        toast('Reconnecting stream (' + restarts + '/' + MAX_RESTARTS + ')…');
        console.warn('[PitSport] stream restart ' + restarts + '/' + MAX_RESTARTS + ' after: ' + why);
        await new Promise(r => setTimeout(r, 600));
        if (token !== playToken) return;
        restartUi();
        continue;
      }

      attempt++;
      if (attempt >= MAX_ATTEMPTS) {
        done();
        // Direct or nothing for every kind — never fall back to the embed
        // iframe (its popunder ads are the whole reason for this system).
        stopHls();
        currentPit = -1;
        hidePit();
        toast((entry.kind === 'taifood' ? 'PPTV' : 'PitSport') + ' stream unavailable (' + why + ')');
        return;
      }
      toast('Reconnecting direct stream (' + (attempt + 1) + '/' + MAX_ATTEMPTS + ')…');
      await new Promise(r => setTimeout(r, 600));
      if (token !== playToken) return;
      restartUi();
    }
  }

  function onEmbedSrc(src) {
    const m = SENTINEL_RE.exec(src || '');
    if (!m) {
      // Bandit (movies/TV) owns the slot: stop our session silently and
      // NEVER hide the shared frame — hidePit here kills cold-deeplink
      // bandit playback (frame squeezed/hidden mid-attach = tiny video).
      if (/^about:blank#vwbandit-/.test(src || '')) {
        stopHls();
        playToken++;
        currentPit = -1;
        return;
      }
      // Modal closed or another provider took over the iframe
      if (frameEl() && frameEl().style.display !== 'none') hidePit();
      else { stopHls(); playToken++; currentPit = -1; }
      return;
    }
    const idx = Number(m[1]);
    // M4: content.js can rewrite the same sentinel while the stream is
    // starting/playing; restarting on that duplicate is what paused healthy
    // streams. One live session per sentinel index.
    if (idx === currentPit) { showPit(); return; }
    currentPit = idx;
    const entry = pitEntries[idx];
    if (!entry) {
      currentPit = -1;
      if (spinner()) spinner().style.display = 'none';
      toast('PitSport stream not found — reopen the Live tab');
      return;
    }
    if (entry.pending) {
      showPit();
      if (spinner()) spinner().style.display = 'block';
      resolvePitEntry(entry).then(() => {
        if (currentPit !== idx) return;
        if (entry.kind === 'embed' || !entry.kind) {
          currentPit = -1;
          if (spinner()) spinner().style.display = 'none';
          hidePit();
          toast('Stream unavailable');
          return;
        }
        playPit(entry);
      }).catch(() => {
        if (currentPit !== idx) return;
        currentPit = -1;
        if (spinner()) spinner().style.display = 'none';
        hidePit();
        toast('Stream unavailable');
      });
      return;
    }
    playPit(entry);
  }

  function watchPit() {
    const f = iframe();
    if (!f) return;
    const obs = new MutationObserver(() => onEmbedSrc(f.getAttribute('src')));
    obs.observe(f, { attributes: true, attributeFilter: ['src'] });
    if (f.getAttribute('src')) onEmbedSrc(f.getAttribute('src'));
  }

  function initPitWatch() {
    // After megaplay-backup registers its observer (400ms) so our
    // show/hide of the iframe runs last on sentinel loads (iptv.js).
    setTimeout(watchPit, 600);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPitWatch);
  } else {
    initPitWatch();
  }

  // Default ON: the home live panel shows live sports without a click. An
  // explicit off toggle (sidebar writes vw_pitsport_auto=0) is still honored.
  function autoLoadEnabled() {
    try { return localStorage.getItem('vw_pitsport_auto') !== '0'; } catch (_) { return true; }
  }

  if (autoLoadEnabled()) {
    // First paint and load matter more than the Live panel: fetch once the
    // page is loaded (or immediately if a Live page calls reloadPitSport).
    const startPit = () => setTimeout(buildPitSportData, 350);
    if (document.readyState === 'complete') startPit();
    else window.addEventListener('load', startPit, { once: true });
    // Keep live/upcoming fresh while the page is visible.
    setInterval(() => {
      if (!document.hidden && autoLoadEnabled() && window._pitsportLoaded) buildPitSportData();
    }, 10 * 60 * 1000);
  }

})();
