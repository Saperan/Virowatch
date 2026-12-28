/**
 * custom-player-ui.js — Virowatch custom video player chrome  v1.0
 *
 * Native-Chrome-style control bar (play/pause, seek+buffered, time, volume,
 * captions, fullscreen) plus a "⋮" overflow menu (Quality / Subtitles /
 * Seek amount / Download subtitles / Download video) and mobile double-tap
 * seek zones — ported from the approved test-custom-player-medaka.html
 * prototype, generalized so both megaplay-backup.js's Cloudflare player and
 * vidnest-loader.js's Vidnest player can attach to it instead of native
 * <video controls> + their own separate floating overlay.
 *
 * Usage: window.VWPlayerUI.attach(videoEl, playerContainerEl) returns:
 *   { setQualityOptions(options, currentValue, onChange),
 *     setSubtitleTracks(tracks),      // [{label, file}] raw metadata
 *     setDownloadHandler(fn),         // async (setStatus) => {blob,filename} | {direct:true}
 *     destroy() }
 *
 * Deliberately does NOT touch the surrounding modal chrome (header/title/
 * dubbed toggle/episode sidebar) — that's already built and working in
 * content.js/virohome.js. This module owns only the video control bar.
 *
 * Reuses the site's existing #videoSpinner (shared by every source already)
 * rather than creating its own — same convention megaplay-backup.js and
 * vidnest-loader.js already follow.
 */
(function () {
  "use strict";

  const CHECK_SVG = '<svg class="vw-player-check" viewBox="0 0 24 24"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>';
  const SEEK_STEP_KEY = "vw_player_seek_step"; // shared across both players — it's a user preference, not per-source

  function fmtTime(s) {
    if (!isFinite(s) || s < 0) s = 0;
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
    return h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
      : `${m}:${String(sec).padStart(2, "0")}`;
  }

  // WebVTT → SRT, needed for the subtitle-download row (same conversion
  // megaplay-backup.js exports via window.vwHlsUtils — duplicated here too
  // so this module has no load-order dependency on that file).
  function vttToSrt(vtt) {
    const lines = vtt.replace(/\r/g, "").split("\n");
    const norm = (t) => { t = t.replace(".", ","); return t.split(":").length === 2 ? "00:" + t : t; };
    const out = [];
    let idx = 1;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})/);
      if (!m) continue;
      const text = [];
      i++;
      while (i < lines.length && lines[i].trim() !== "") {
        const s = lines[i].replace(/<[^>]+>/g, "");
        if (s.trim() !== "") text.push(s);
        i++;
      }
      out.push(String(idx++), `${norm(m[1])} --> ${norm(m[2])}`, text.join("\n"), "");
    }
    return out.join("\n");
  }

  function fileBase() {
    const t = document.getElementById("nowPlayingTitle");
    const ep = document.querySelector(".episode.active");
    const base = (t && t.textContent ? t.textContent : "video").trim();
    const epn = (ep && ep.textContent ? ep.textContent : "").trim();
    const name = [base, epn].filter(Boolean).join(" - ") || "video";
    return name.replace(/[\\/:*?"<>|]+/g, "_");
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function escHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function el(tag, className, html) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (html != null) e.innerHTML = html;
    return e;
  }

  function attach(video, playerEl) {
    const spinner = document.getElementById("videoSpinner");

    // ── Build DOM ────────────────────────────────────────────────
    const root = el("div", "vw-player-root");

    const tapLeft = el("div", "vw-player-tap-zone left");
    const tapRight = el("div", "vw-player-tap-zone right");
    const flashLeft = el("div", "vw-player-seek-flash left",
      '<svg viewBox="0 0 24 24"><path d="M11.99 5V1l-5 5 5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6h-2c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/></svg><span></span>');
    const flashRight = el("div", "vw-player-seek-flash right",
      '<svg viewBox="0 0 24 24"><path d="M12.01 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z" transform="scale(-1,1) translate(-24,0)"/></svg><span></span>');
    const flashLeftLabel = flashLeft.querySelector("span");
    const flashRightLabel = flashRight.querySelector("span");

    const controls = el("div", "vw-player-controls");
    const seekRow = el("div", "vw-player-seek-row");
    const curTimeEl = el("span", "vw-player-time", "0:00");
    const seekWrap = el("div", "vw-player-seek-wrap");
    const seek = el("input", "vw-player-seek");
    seek.type = "range"; seek.min = "0"; seek.max = "100"; seek.value = "0"; seek.step = "0.1";
    const introMarker = el("div", "vw-player-seek-intro");
    introMarker.style.display = "none";
    seekWrap.append(seek, introMarker);
    const durTimeEl = el("span", "vw-player-time", "0:00");
    seekRow.append(curTimeEl, seekWrap, durTimeEl);

    // Skip Intro pill (Cloudflare resolve intro segment)
    const skipBtn = el("button", "vw-player-skip-intro", "Skip Intro");
    skipBtn.type = "button";
    skipBtn.setAttribute("aria-label", "Skip intro");
    skipBtn.style.display = "none";

    const btnRow = el("div", "vw-player-btn-row");
    const playBtn = el("button", "vw-player-icon-btn",
      '<svg class="vw-player-play-icon" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>' +
      '<svg class="vw-player-pause-icon" viewBox="0 0 24 24" style="display:none"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>');
    playBtn.type = "button"; playBtn.title = "Play/Pause";
    const playIcon = playBtn.querySelector(".vw-player-play-icon");
    const pauseIcon = playBtn.querySelector(".vw-player-pause-icon");

    const volGroup = el("div", "vw-player-vol-group");
    const muteBtn = el("button", "vw-player-icon-btn",
      '<svg class="vw-player-vol-high-icon" viewBox="0 0 24 24"><path d="M3 10v4h4l5 5V5L7 10H3zm13.5 2A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>' +
      '<svg class="vw-player-vol-mute-icon" viewBox="0 0 24 24" style="display:none"><path d="M16.5 12A4.5 4.5 0 0 0 14 7.97v1.79l2.48 2.48c.01-.08.02-.16.02-.24zM19 12c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4l-1.88 1.88L12 7.76V4z"/></svg>');
    muteBtn.type = "button"; muteBtn.title = "Mute";
    const volHighIcon = muteBtn.querySelector(".vw-player-vol-high-icon");
    const volMuteIcon = muteBtn.querySelector(".vw-player-vol-mute-icon");
    const volume = el("input", "vw-player-volume");
    volume.type = "range"; volume.min = "0"; volume.max = "1"; volume.value = "1"; volume.step = "0.01";
    volGroup.append(muteBtn, volume);

    const spacer = el("div", "vw-player-spacer");

    const ccBtn = el("button", "vw-player-icon-btn",
      '<svg viewBox="0 0 24 24"><path d="M19 4H5c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1c0 .55-.45 1-1 1H7c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1c0 .55-.45 1-1 1h-3c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1z"/></svg>');
    ccBtn.type = "button"; ccBtn.title = "Captions";

    const fsBtn = el("button", "vw-player-icon-btn",
      '<svg class="vw-player-fs-enter-icon" viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>' +
      '<svg class="vw-player-fs-exit-icon" viewBox="0 0 24 24" style="display:none"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>');
    fsBtn.type = "button"; fsBtn.title = "Fullscreen";
    const fsEnterIcon = fsBtn.querySelector(".vw-player-fs-enter-icon");
    const fsExitIcon = fsBtn.querySelector(".vw-player-fs-exit-icon");

    const moreBtn = el("button", "vw-player-icon-btn",
      '<svg viewBox="0 0 24 24"><path d="M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm0 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>');
    moreBtn.type = "button"; moreBtn.title = "More options";

    btnRow.append(playBtn, volGroup, spacer, ccBtn, fsBtn, moreBtn);

    // ── TV-mode shortcut row: Back / Episodes / Prev / Dubbed / Next /
    // Source — hidden unless .vw-tv is on <body> (vitv.css). Acts on the
    // page's own buttons via window.vwTvInvoke (tv-nav.js) so every
    // existing event handler keeps working — these are just remote-friendly
    // duplicates. Sits AFTER play/volume, before the ⋮ group.
    const tvBtns = el("div", "vw-player-tvbtns");
    [
      ["back", "← Back"],
      ["episodes", "Episodes"],
      ["prev", "Prev"],
      ["dubbed", "Dubbed"],
      ["source", "⇄ Source"],
      ["next", "Next"],
    ].forEach((pair) => {
      const b = el("button", "vw-player-tvbtn", pair[1]);
      b.type = "button";
      b.dataset.tv = pair[0];
      tvBtns.appendChild(b);
    });
    tvBtns.addEventListener("click", (e) => {
      const b = e.target.closest("[data-tv]");
      if (b && window.vwTvInvoke) window.vwTvInvoke(b.dataset.tv);
    });
    // No source picker for this title (anime sources only) — drop the button
    if (!document.getElementById("vwSrcBtn")) {
      const srcBtn = tvBtns.querySelector('[data-tv="source"]');
      if (srcBtn) srcBtn.style.display = "none";
    }
    btnRow.insertBefore(tvBtns, spacer);

    controls.append(seekRow, btnRow);

    // ── Menus ──────────────────────────────────────────────────────
    function menuRow(label, valueId) {
      const row = el("div", "vw-player-menu-row");
      const valSpan = valueId ? `<span><span class="vw-player-menu-value">${valueId}</span> <span class="vw-player-menu-arrow">›</span></span>` : "";
      row.innerHTML = `<span>${escHtml(label)}</span>${valSpan}`;
      return row;
    }
    const menuRoot_ = el("div", "vw-player-menu-panel");
    const rowQuality = menuRow("Quality", "Auto");
    const rowSource = menuRow("Source", "—");
    rowSource.style.display = "none"; // shown only when sources are registered
    const rowSubtitles = menuRow("Subtitles", "Off");
    const rowSeekAmount = menuRow("Seek amount", "10s");
    const rowSpeed = menuRow("Playback speed", "1×");
    const rowSubDownload = el("div", "vw-player-menu-row", "<span>Download subtitles</span>");
    const rowSubFetch = el("div", "vw-player-menu-row", '<span>Fetch subtitles</span><span class="vw-player-menu-value"></span>');
    rowSubFetch.style.display = "none"; // shown only when a fetch handler is registered
    const rowSubImport = el("div", "vw-player-menu-row", '<span>Import subtitle…</span><span class="vw-player-menu-value"></span>');
    const rowSubTranslate = el("div", "vw-player-menu-row", '<span>Auto-translate…</span><span class="vw-player-menu-value"></span>');
    rowSubTranslate.style.display = "none"; // shown only when translate options registered
    const rowVidDownload = el("div", "vw-player-menu-row", '<span>Download video</span><span class="vw-player-menu-value"></span>');
    menuRoot_.append(rowQuality, rowSource, rowSubtitles, rowSubFetch, rowSubTranslate, rowSubImport, rowSeekAmount, rowSpeed, rowSubDownload, rowVidDownload);
    const qualityValueLabel = rowQuality.querySelector(".vw-player-menu-value");
    const sourceValueLabel = rowSource.querySelector(".vw-player-menu-value");
    const subValueLabel = rowSubtitles.querySelector(".vw-player-menu-value");
    const seekValueLabel = rowSeekAmount.querySelector(".vw-player-menu-value");
    const speedValueLabel = rowSpeed.querySelector(".vw-player-menu-value");
    const downloadStatusLabel = rowVidDownload.querySelector(".vw-player-menu-value");

    function submenu(title) {
      const panel = el("div", "vw-player-menu-panel");
      const header = el("div", "vw-player-menu-header",
        '<span class="vw-player-back-btn"><svg viewBox="0 0 24 24"><path d="M15.4 7.4 14 6l-6 6 6 6 1.4-1.4L10.8 12z"/></svg></span>' +
        `<span>${title}</span>`);
      const list = el("div", "vw-player-option-list");
      panel.append(header, list);
      return { panel, list, backBtn: header.querySelector(".vw-player-back-btn") };
    }
    const quality = submenu("Quality");
    const source = submenu("Source");
    const subtitles = submenu("Subtitles");
    const translateMenu = submenu("Auto-translate");
    const seekMenu = submenu("Seek amount");
    const speedMenu = submenu("Playback speed");

    root.append(
      tapLeft, tapRight, flashLeft, flashRight, controls, skipBtn,
      menuRoot_, quality.panel, source.panel, subtitles.panel, translateMenu.panel, seekMenu.panel, speedMenu.panel,
    );
    // playerEl is a small wrapper the caller creates around just the video
    // (not the whole .player column, which also holds the Prev/Next bar
    // below it — anchoring to that would push this bottom-aligned control
    // bar down past the video into that row). root lives as video's sibling
    // inside that wrapper, so hiding the wrapper hides both together with
    // plain CSS — no visibility-sync JS needed.
    playerEl.appendChild(root);

    // ── State ────────────────────────────────────────────────────
    let seekStep = Number(localStorage.getItem(SEEK_STEP_KEY)) || 10;
    let captionTracks = [];
    let trackBlobUrls = [];
    let activeSubIndex = -1;
    let downloadHandler = null;
    let downloading = false;
    let subFetchHandler = null; // () => Promise<[{label, file}]> — external subtitle catalog (SubSource)
    let subFetching = false;
    let qualityOnChange = null;
    let subOnChange = null; // callback subtitle mode (hls.js-managed tracks)
    let skipSegments = { intro: null, outro: null };
    let introSkipped = false;

    function setSeekStep(v) {
      seekStep = v;
      localStorage.setItem(SEEK_STEP_KEY, String(v));
      seekValueLabel.textContent = v + "s";
      flashLeftLabel.textContent = v + "s";
      flashRightLabel.textContent = v + "s";
    }
    function buildSeekMenu() {
      seekMenu.list.innerHTML = "";
      [5, 10, 15].forEach((v) => {
        const row = el("div", "vw-player-menu-option" + (v === seekStep ? " selected" : ""), `<span>${v} seconds</span>${CHECK_SVG}`);
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          setSeekStep(v);
          [...seekMenu.list.children].forEach((c) => c.classList.remove("selected"));
          row.classList.add("selected");
          closeAllMenus();
        });
        seekMenu.list.appendChild(row);
      });
    }

    // ── Playback speed ───────────────────────────────────────────
    const SPEED_KEY = "vw_player_speed";
    const DEFAULT_SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
    let speedOptions = DEFAULT_SPEEDS;
    function speedLabel(r) { return r + "×"; }
    function setPlaybackRate(r) {
      video.playbackRate = r;
      speedValueLabel.textContent = speedLabel(r);
      localStorage.setItem(SPEED_KEY, String(r));
    }
    function buildSpeedMenu() {
      speedMenu.list.innerHTML = "";
      const current = video.playbackRate || 1;
      speedOptions.forEach((r) => {
        const row = el("div", "vw-player-menu-option" + (r === current ? " selected" : ""), `<span>${speedLabel(r)}</span>${CHECK_SVG}`);
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          setPlaybackRate(r);
          [...speedMenu.list.children].forEach((c) => c.classList.remove("selected"));
          row.classList.add("selected");
          closeAllMenus();
        });
        speedMenu.list.appendChild(row);
      });
    }
    function setPlaybackRateOptions(options) {
      speedOptions = Array.isArray(options) && options.length ? options : DEFAULT_SPEEDS;
    }

    // ── Play/Pause ───────────────────────────────────────────────
    function togglePlay() { if (video.paused) video.play().catch(function () {}); else video.pause(); }
    playBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); });
    video.addEventListener("play", () => { playIcon.style.display = "none"; pauseIcon.style.display = ""; });
    video.addEventListener("pause", () => { playIcon.style.display = ""; pauseIcon.style.display = "none"; });

    // ── Tap zones: single tap/click = play/pause; double tap = seek
    // on touch, double click = fullscreen on desktop (YouTube behaviour)
    const isTouchDevice = () =>
      !window.matchMedia("(hover: hover) and (pointer: fine)").matches;
    const DOUBLE_TAP_MS = 280;
    const tapState = { left: { count: 0, tid: null }, right: { count: 0, tid: null } };
    function flashSeek(side) {
      const f = side === "left" ? flashLeft : flashRight;
      f.classList.remove("fade");
      void f.offsetWidth;
      f.classList.add("pop");
      clearTimeout(f._fadeTid);
      f._fadeTid = setTimeout(() => { f.classList.remove("pop"); f.classList.add("fade"); }, 500);
    }
    function seekBy(delta) {
      if (delta < 0) video.currentTime = Math.max(0, video.currentTime + delta);
      else if (video.duration) video.currentTime = Math.min(video.duration, video.currentTime + delta);
    }
    function handleZoneTap(side) {
      const st = tapState[side];
      st.count++;
      if (st.count === 1) {
        st.tid = setTimeout(() => { st.count = 0; togglePlay(); }, DOUBLE_TAP_MS);
      } else {
        clearTimeout(st.tid);
        st.count = 0;
        if (isTouchDevice()) {
          seekBy(side === "left" ? -seekStep : seekStep);
          flashSeek(side);
          showControls();
        } else {
          fsBtn.click(); // desktop double-click = fullscreen, like YouTube
        }
      }
    }
    tapLeft.addEventListener("click", () => handleZoneTap("left"));
    tapRight.addEventListener("click", () => handleZoneTap("right"));

    // ── Seek bar + buffered range ──────────────────────────────────
    video.addEventListener("timeupdate", () => {
      if (!video.duration) return;
      const pct = (video.currentTime / video.duration) * 100;
      seek.value = pct;
      seek.style.setProperty("--pct", pct + "%");
      curTimeEl.textContent = fmtTime(video.currentTime);
    });
    video.addEventListener("loadedmetadata", () => { durTimeEl.textContent = fmtTime(video.duration); });
    seek.addEventListener("input", (e) => { e.stopPropagation(); if (video.duration) video.currentTime = (seek.value / 100) * video.duration; });
    seek.addEventListener("click", (e) => e.stopPropagation());

    function updateBuffered() {
      if (!video.duration || !video.buffered.length) return;
      let end = 0;
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= video.currentTime + 0.5) end = Math.max(end, video.buffered.end(i));
      }
      seek.style.setProperty("--bufpct", (end / video.duration) * 100 + "%");
    }
    video.addEventListener("progress", updateBuffered);
    video.addEventListener("timeupdate", updateBuffered);

    // ── Skip intro (Cloudflare resolve intro segment) ──────────────
    function validSeg(s) {
      if (!s) return null;
      const a = Number(s.start), b = Number(s.end);
      return Number.isFinite(a) && Number.isFinite(b) && b - a >= 3 ? { start: a, end: b } : null;
    }
    function updateSkipUI() {
      const intro = skipSegments.intro;
      const dur = video.duration;
      if (!intro || !Number.isFinite(dur) || dur <= 0) {
        introMarker.style.display = "none";
        skipBtn.style.display = "none";
        return;
      }
      const startPct = Math.max(0, Math.min(100, (intro.start / dur) * 100));
      const endPct = Math.max(startPct, Math.min(100, (intro.end / dur) * 100));
      introMarker.style.left = startPct + "%";
      introMarker.style.width = (endPct - startPct) + "%";
      introMarker.style.display = "block";
      if (video.currentTime < intro.start - 1) introSkipped = false;
      const inWindow = video.currentTime >= intro.start && video.currentTime < intro.end - 0.5;
      skipBtn.style.display = inWindow && !introSkipped ? "" : "none";
    }
    function setSkipSegments(segments) {
      skipSegments = {
        intro: validSeg(segments && segments.intro),
        outro: validSeg(segments && segments.outro),
      };
      introSkipped = false;
      updateSkipUI();
    }
    skipBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!skipSegments.intro) return;
      try { video.currentTime = skipSegments.intro.end; } catch (_) {}
      introSkipped = true;
      updateSkipUI();
    });
    ["timeupdate", "loadedmetadata", "durationchange", "seeked"].forEach((ev) =>
      video.addEventListener(ev, updateSkipUI),
    );

    // ── Resume position ("continue where you left off") ────────────
    // content.js exposes window.vwCurrentEpisodeKey() (cat|mov|season|ep|dub).
    // Position saved every few seconds; finishing an episode (>95%) clears
    // it so a rewatch starts clean. Live streams (Infinity duration) skip.
    const RESUME_KEY = "vw_resume_t";
    function loadResumeMap() {
      try { return JSON.parse(localStorage.getItem(RESUME_KEY) || "{}") || {}; }
      catch (_) { return {}; }
    }
    function saveResumeMap(map) {
      const keys = Object.keys(map);
      if (keys.length > 500) {
        keys.sort((a, b) => (map[a].ts || 0) - (map[b].ts || 0));
        keys.slice(0, keys.length - 500).forEach((k) => delete map[k]);
      }
      try { localStorage.setItem(RESUME_KEY, JSON.stringify(map)); } catch (_) {}
    }
    // Position is tracked in a variable on EVERY timeupdate and flushed to
    // storage on a 3s throttle PLUS immediately on pause / source teardown
    // (back button, episode switch = "emptied") / tab hide / pagehide — so
    // an abrupt exit never loses more than a frame.
    let lastPos = null; // { key, t, d } from the most recent timeupdate
    let lastFlushT = 0;
    function flushResume() {
      if (!lastPos) return;
      const map = loadResumeMap();
      if (lastPos.t > 10 && lastPos.t < lastPos.d * 0.95) {
        map[lastPos.key] = { t: Math.floor(lastPos.t), d: Math.floor(lastPos.d), ts: Date.now() };
        saveResumeMap(map);
      } else if (lastPos.t >= lastPos.d * 0.95 && map[lastPos.key]) {
        delete map[lastPos.key]; // finished — a rewatch starts clean
        saveResumeMap(map);
      }
    }
    video.addEventListener("timeupdate", () => {
      if (!isFinite(video.duration) || !video.duration || video.currentTime <= 0) return;
      const key = typeof window.vwCurrentEpisodeKey === "function" && window.vwCurrentEpisodeKey();
      if (!key) return;
      lastPos = { key, t: video.currentTime, d: video.duration };
      const now = Date.now();
      if (now - lastFlushT < 3000) return;
      lastFlushT = now;
      flushResume();
    });
    const onHidden = () => { if (document.visibilityState === "hidden") flushResume(); };
    video.addEventListener("pause", flushResume);
    video.addEventListener("emptied", flushResume);
    window.addEventListener("pagehide", flushResume);
    document.addEventListener("visibilitychange", onHidden);

    // ── "Continue watching?" pill (center of the player) ───────────
    // Shown instead of silently auto-seeking, so an accidental reopen
    // doesn't yank the playhead around without asking.
    const resumeBar = el("div", "vw-player-resume");
    const resumeBtn = el("button", "vw-player-resume-btn");
    resumeBtn.type = "button";
    const restartBtn = el("button", "vw-player-resume-alt", "↺ Start over");
    restartBtn.type = "button";
    resumeBar.append(resumeBtn, restartBtn);
    root.appendChild(resumeBar);
    let resumeTid = null;
    let promptKey = null; // episode the visible pill belongs to
    function hideResumePill() {
      resumeBar.classList.remove("show");
      clearTimeout(resumeTid);
    }
    resumeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const t = Number(resumeBtn.dataset.t || 0);
      if (t > 0) { try { video.currentTime = t; } catch (_) {} }
      hideResumePill();
    });
    restartBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      // Starting over — drop the stale position so it doesn't re-prompt
      if (promptKey) {
        const map = loadResumeMap();
        if (map[promptKey]) { delete map[promptKey]; saveResumeMap(map); }
      }
      hideResumePill();
    });

    // Offered on every fresh load (also after an automatic source/worker
    // failover reloads the stream — the pill must survive that, never a
    // silent auto-seek). The 400ms delay lets legitimate restore seeks
    // (worker failover / quality swap keeping the playhead) land first;
    // if the playhead is already mid-episode the prompt is moot.
    let pillDelayTid = null;
    video.addEventListener("loadedmetadata", () => {
      // Source changed — bank the previous episode's position first
      const key = typeof window.vwCurrentEpisodeKey === "function" && window.vwCurrentEpisodeKey();
      if (lastPos && lastPos.key !== key) flushResume();
      lastPos = null;
      hideResumePill();
      clearTimeout(pillDelayTid);
      if (!isFinite(video.duration) || !video.duration || !key) return;
      const saved = loadResumeMap()[key];
      if (saved && saved.t > 10 && saved.t < video.duration * 0.95) {
        pillDelayTid = setTimeout(() => {
          if (video.currentTime >= 5) return; // already playing mid-episode
          promptKey = key;
          resumeBtn.textContent = "▶ Resume from " + fmtTime(saved.t);
          resumeBtn.dataset.t = String(saved.t);
          resumeBar.classList.add("show");
          clearTimeout(resumeTid);
          resumeTid = setTimeout(hideResumePill, 9000);
        }, 400);
      }
    });
    // Watching past the intro with the pill still up = they ignored it
    video.addEventListener("timeupdate", () => {
      if (resumeBar.classList.contains("show") && video.currentTime > 15) hideResumePill();
    });

    // ── Seek-bar hover preview thumbnail ───────────────────────────
    // A second muted <video> in a tooltip above the bar, seeked to the
    // hovered time. Direct URLs (mp4/m3u8) come from video.currentSrc;
    // hls.js blob sources can't be reused, so the players stash the real
    // manifest URL on video.dataset.vwPreviewSrc and we spin up a tiny
    // lowest-quality Hls instance for the tooltip.
    const tip = el("div", "vw-player-preview");
    const pv = document.createElement("video");
    pv.muted = true;
    pv.preload = "metadata";
    pv.playsInline = true;
    pv.tabIndex = -1;
    const tipTime = el("div", "vw-player-preview-time", "0:00");
    tip.append(pv, tipTime);
    controls.appendChild(tip);

    let pvHls = null;
    let pvSrc = null; // source the preview element is currently fed with
    let pvSeekTid = null;
    let pvWantT = null;

    function playPreview() {
      if (!pvSrc) return;
      const p = pv.play();
      if (p && p.catch) p.catch(() => {});
    }
    function applyPreviewSeek() {
      if (!pvSrc || pvWantT == null) return;
      if (pv.readyState < 1 || !isFinite(pv.duration)) {
        playPreview();
        return;
      }
      const t = Math.max(0, Math.min(pv.duration - 0.1, pvWantT));
      pvWantT = null;
      try { pv.currentTime = t; } catch (_) {}
      playPreview();
    }
    pv.addEventListener("loadedmetadata", applyPreviewSeek);
    pv.addEventListener("durationchange", applyPreviewSeek);
    function teardownPreview() {
      if (pvHls) { try { pvHls.destroy(); } catch (_) {} pvHls = null; }
      clearTimeout(pvSeekTid);
      pvSeekTid = null;
      pvWantT = null;
      pv.removeAttribute("src");
      try { pv.load(); } catch (_) {}
      pvSrc = null;
    }
    function ensurePreview() {
      const direct =
        video.currentSrc && video.currentSrc.indexOf("blob:") !== 0
          ? video.currentSrc
          : video.dataset.vwPreviewSrc || "";
      if (!direct) return false;
      if (pvSrc === direct) return true;
      teardownPreview();
      pvSrc = direct;
      const fromManifest = video.dataset.vwPreviewSrc === direct;
      const isHls =
        /\.m3u8($|\?)/i.test(direct) ||
        /\/pptv\/hls(\?|$)/i.test(direct) ||
        (fromManifest && !/\.(mp4|webm|mkv|mov)(\?|$)/i.test(direct));
      if (isHls && window.Hls && window.Hls.isSupported()) {
        pvHls = new window.Hls({
          startLevel: 0,
          autoLevelEnabled: false,
          maxBufferLength: 2,
          maxMaxBufferLength: 4,
          backBufferLength: 0,
          fragLoadingMaxRetry: 2, // don't hammer the same CDN the main player needs
          xhrSetup: (xhr, requestUrl) => {
            if (!requestUrl || requestUrl.indexOf('/api/vw/') === -1) return;
            let tok = '';
            try {
              const v = JSON.parse(sessionStorage.getItem('vw_api_token') || 'null');
              if (v && v.token && v.exp > Date.now() + 60000) tok = v.token;
            } catch (_) {}
            if (!tok) return;
            const origOpen = xhr.open.bind(xhr);
            xhr.open = function () {
              const r = origOpen.apply(xhr, arguments);
              try { xhr.setRequestHeader('Authorization', 'VWToken ' + tok); } catch (_) {}
              return r;
            };
          },
          // Live PNG-disguised segments (PitSport/PPTV) need pit's decoder;
          // it passes plain TS through untouched for other sources.
          ...(typeof window._vwPitImageLoader === "function"
            ? { loader: window._vwPitImageLoader(window.Hls) }
            : {}),
        });
        pvHls.loadSource(direct);
        pvHls.attachMedia(pv);
        // MSE needs a play() to start buffering some live variants; seek
        // alone left the thumbnail black (readyState stayed 0).
        pvHls.on(window.Hls.Events.MANIFEST_PARSED, () => {
          if (pvWantT != null) applyPreviewSeek();
          else playPreview();
        });
      } else {
        pv.src = direct;
      }
      return true;
    }
    function previewSeek(t) {
      pvWantT = t;
      if (pvSeekTid) return;
      pvSeekTid = setTimeout(() => {
        pvSeekTid = null;
        if (pvWantT == null || !pvSrc) return;
        // Seeking an MSE element before its manifest lands poisons the
        // start position (live previews stayed black forever). Keep the
        // requested time until metadata/duration is ready, then seek once.
        applyPreviewSeek();
      }, 180);
    }
    seek.addEventListener("mousemove", (e) => {
      if (!video.duration || !isFinite(video.duration)) return;
      const rect = seek.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const t = frac * video.duration;
      tipTime.textContent = fmtTime(t);
      // Clamp so the tooltip never pokes outside the control bar
      const cRect = controls.getBoundingClientRect();
      const half = tip.offsetWidth / 2 || 90;
      const x = Math.min(cRect.width - half - 6, Math.max(half + 6, e.clientX - cRect.left));
      tip.style.left = x + "px";
      tip.classList.add("show");
      tip.classList.toggle("noframe", !ensurePreview());
      if (pvSrc) previewSeek(t);
    });
    seek.addEventListener("mouseleave", () => {
      tip.classList.remove("show");
      try { pv.pause(); } catch (_) {}
    });
    // New episode/source: rebuild the preview lazily on next hover
    video.addEventListener("loadedmetadata", teardownPreview);
    // Sources (HLS swaps, reloads) can reset playbackRate — reapply the
    // saved preference so the chosen speed survives a source change.
    video.addEventListener("loadedmetadata", () =>
      setPlaybackRate(Number(localStorage.getItem(SPEED_KEY)) || 1));

    // ── Volume ───────────────────────────────────────────────────
    function updateVolIcon() {
      const off = video.muted || video.volume === 0;
      volHighIcon.style.display = off ? "none" : "";
      volMuteIcon.style.display = off ? "" : "none";
      volume.style.setProperty("--volpct", (off ? 0 : video.volume * 100) + "%");
    }
    muteBtn.addEventListener("click", (e) => { e.stopPropagation(); video.muted = !video.muted; updateVolIcon(); });
    volume.addEventListener("input", (e) => { e.stopPropagation(); video.volume = Number(volume.value); video.muted = false; updateVolIcon(); });
    volume.addEventListener("click", (e) => e.stopPropagation());
    function setVolume(v) {
      video.volume = Math.min(1, Math.max(0, v));
      video.muted = false;
      volume.value = video.volume;
      updateVolIcon();
    }

    // ── Buffering spinner (shared #videoSpinner) ──────────────────
    function showSpinner() { if (spinner) spinner.style.display = "block"; }
    function hideSpinner() { if (spinner) spinner.style.display = "none"; }
    // Delayed hint: every player toggles #videoSpinner directly, so watch
    // its inline display and show "Sit still…" after 2s of continuous load.
    let spinnerTextEl = null, spinnerTextTid = null;
    function armSpinnerText() {
      if (!spinner || !spinner.parentElement) return;
      if (!spinnerTextEl) {
        spinnerTextEl = document.querySelector(".vw-spinner-text");
        if (!spinnerTextEl) {
          spinnerTextEl = document.createElement("div");
          spinnerTextEl.className = "vw-spinner-text";
          spinnerTextEl.textContent = "Sit still, this might take a bit…";
          const p = spinner.parentElement;
          if (getComputedStyle(p).position === "static") p.style.position = "relative";
          p.appendChild(spinnerTextEl);
        }
      }
      clearTimeout(spinnerTextTid);
      spinnerTextEl.style.display = "none";
      spinnerTextTid = setTimeout(() => { spinnerTextEl.style.display = ""; }, 2000);
    }
    function disarmSpinnerText() {
      clearTimeout(spinnerTextTid);
      if (spinnerTextEl) spinnerTextEl.style.display = "none";
    }
    if (spinner) {
      new MutationObserver(() => {
        const d = spinner.style.display;
        if (d && d !== "none") armSpinnerText();
        else disarmSpinnerText();
      }).observe(spinner, { attributes: true, attributeFilter: ["style"] });
    }
    video.addEventListener("waiting", showSpinner);
    video.addEventListener("playing", hideSpinner);
    video.addEventListener("canplay", hideSpinner);
    video.addEventListener("seeking", showSpinner);
    video.addEventListener("seeked", () => { if (!video.paused) hideSpinner(); });

    // ── Fullscreen ───────────────────────────────────────────────
    fsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (document.fullscreenElement) document.exitFullscreen();
      else playerEl.requestFullscreen().catch(() => {});
    });
    function onFsChange() {
      const on = document.fullscreenElement === playerEl;
      fsEnterIcon.style.display = on ? "none" : "";
      fsExitIcon.style.display = on ? "" : "none";
    }
    document.addEventListener("fullscreenchange", onFsChange);

    // ── Auto-hide controls while playing + idle ───────────────────
    let idleTid;
    function showControls() {
      root.classList.remove("vw-player-controls-hidden");
      clearTimeout(idleTid);
      if (!video.paused) idleTid = setTimeout(() => { if (!anyMenuOpen()) root.classList.add("vw-player-controls-hidden"); }, 2600);
    }
    root.addEventListener("mousemove", showControls);
    root.addEventListener("mouseleave", () => { if (!video.paused && !anyMenuOpen()) root.classList.add("vw-player-controls-hidden"); });
    video.addEventListener("play", showControls);
    // TV/remote: no mouse to wake the bar — any key press brings it back
    // (and restarts the idle hide). Guarded by the play state inside
    // showControls, so a paused video keeps its bar on screen.
    document.addEventListener("keydown", showControls);
    // Exposed for tv-nav.js: selection moves (gamepad, scope re-anchors)
    // produce no keydown, so they wake the bar through this instead.
    window.vwPlayerWake = showControls;

    // ── Keyboard shortcuts ─────────────────────────────────────────
    const VOL_STEP = 0.05;
    // Hold Space = temporary 2× (YouTube-style); a quick tap still toggles
    // play/pause. rate is restored on release and never persisted.
    const SPACE_HOLD_MS = 250;
    let spaceHoldTid = null;
    let spaceHeld = false;
    let spacePrevRate = 1;
    function restorePlaybackRate() {
      video.playbackRate = spacePrevRate;
      speedValueLabel.textContent = speedLabel(spacePrevRate);
      buildSpeedMenu();
    }
    function onKeydown(e) {
      if (root.offsetParent === null) return; // hidden (ancestor display:none) — not the active player
      const tag = (document.activeElement && document.activeElement.tagName) || "";
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.code === "Space" || e.key === " ") {
        e.preventDefault();
        if (e.repeat || spaceHoldTid || spaceHeld) return; // ignore auto-repeat / while engaged
        spaceHoldTid = setTimeout(() => {
          spaceHoldTid = null;
          spaceHeld = true;
          spacePrevRate = video.playbackRate;
          video.playbackRate = 2;
          speedValueLabel.textContent = speedLabel(2);
        }, SPACE_HOLD_MS);
        showControls();
        return;
      }
      let handled = true;
      switch (e.key.toLowerCase()) {
        case "k": togglePlay(); break;
        case "f": fsBtn.click(); break;
        case "m": video.muted = !video.muted; updateVolIcon(); break;
        case "c": ccBtn.click(); break;
        case "arrowleft": video.currentTime = Math.max(0, video.currentTime - seekStep); break;
        case "arrowright": if (video.duration) video.currentTime = Math.min(video.duration, video.currentTime + seekStep); break;
        case "arrowup": setVolume(video.volume + VOL_STEP); break;
        case "arrowdown": setVolume(video.volume - VOL_STEP); break;
        default: handled = false;
      }
      if (handled) { e.preventDefault(); showControls(); }
    }
    function onKeyup(e) {
      if (e.code !== "Space" && e.key !== " ") return;
      e.preventDefault();
      if (spaceHoldTid) { clearTimeout(spaceHoldTid); spaceHoldTid = null; }
      if (spaceHeld) { spaceHeld = false; restorePlaybackRate(); }
      else { togglePlay(); } // quick tap = play/pause
    }
    document.addEventListener("keydown", onKeydown);
    document.addEventListener("keyup", onKeyup);

    // ── ⋮ overflow menu ────────────────────────────────────────────
    function anyMenuOpen() {
      return menuRoot_.classList.contains("open") || quality.panel.classList.contains("open") ||
        source.panel.classList.contains("open") ||
        subtitles.panel.classList.contains("open") || translateMenu.panel.classList.contains("open") ||
        seekMenu.panel.classList.contains("open") ||
        speedMenu.panel.classList.contains("open");
    }
    function closeAllMenus() {
      menuRoot_.classList.remove("open");
      quality.panel.classList.remove("open");
      source.panel.classList.remove("open");
      subtitles.panel.classList.remove("open");
      translateMenu.panel.classList.remove("open");
      seekMenu.panel.classList.remove("open");
      speedMenu.panel.classList.remove("open");
    }
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (anyMenuOpen()) closeAllMenus();
      else { menuRoot_.classList.add("open"); showControls(); }
    });
    function onDocClick(e) {
      if (!root.contains(e.target)) closeAllMenus();
    }
    document.addEventListener("click", onDocClick);
    function slideTo(fromPanel, toPanel, enterClass) {
      fromPanel.classList.remove("open");
      toPanel.classList.add(enterClass, "open");
      requestAnimationFrame(() => requestAnimationFrame(() => toPanel.classList.remove(enterClass)));
    }
    rowQuality.addEventListener("click", (e) => { e.stopPropagation(); slideTo(menuRoot_, quality.panel, "enter-from-right"); });
    rowSource.addEventListener("click", (e) => { e.stopPropagation(); slideTo(menuRoot_, source.panel, "enter-from-right"); });
    rowSubTranslate.addEventListener("click", (e) => { e.stopPropagation(); slideTo(menuRoot_, translateMenu.panel, "enter-from-right"); });
    rowSubtitles.addEventListener("click", (e) => { e.stopPropagation(); slideTo(menuRoot_, subtitles.panel, "enter-from-right"); });
    rowSeekAmount.addEventListener("click", (e) => { e.stopPropagation(); slideTo(menuRoot_, seekMenu.panel, "enter-from-right"); });
    rowSpeed.addEventListener("click", (e) => { e.stopPropagation(); slideTo(menuRoot_, speedMenu.panel, "enter-from-right"); });
    [quality, source, subtitles, translateMenu, seekMenu, speedMenu].forEach(({ panel }) => {
      panel.querySelector(".vw-player-back-btn").addEventListener("click", (e) => {
        e.stopPropagation();
        slideTo(panel, menuRoot_, "enter-from-left");
      });
    });

    // ── Quality ──────────────────────────────────────────────────
    function setQualityOptions(options, currentValue, onChange) {
      qualityOnChange = onChange;
      quality.list.innerHTML = "";
      if (!options || !options.length) { qualityValueLabel.textContent = "—"; return; }
      const current = options.find((o) => o.value === currentValue) || options[0];
      qualityValueLabel.textContent = current.label;
      options.forEach((opt) => {
        const row = el("div", "vw-player-menu-option" + (opt.value === currentValue ? " selected" : ""), `<span>${escHtml(opt.label)}</span>${CHECK_SVG}`);
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          qualityValueLabel.textContent = opt.label;
          [...quality.list.children].forEach((c) => c.classList.remove("selected"));
          row.classList.add("selected");
          quality.panel.classList.remove("open");
          if (qualityOnChange) qualityOnChange(opt.value);
        });
        quality.list.appendChild(row);
      });
    }

    // ── Source (which backend/server this title plays from) ────────
    let sourceOnChange = null;
    let activeSourceIndex = -1;
    function setSourceOptions(options, currentIndex, onChange) {
      sourceOnChange = typeof onChange === "function" ? onChange : null;
      const opts = Array.isArray(options) ? options : [];
      source.list.innerHTML = "";
      if (!opts.length || !sourceOnChange) {
        rowSource.style.display = "none";
        activeSourceIndex = -1;
        return;
      }
      activeSourceIndex =
        Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < opts.length
          ? currentIndex : 0;
      rowSource.style.display = "";
      sourceValueLabel.textContent = opts[activeSourceIndex].label;
      opts.forEach((opt, i) => {
        const disabled = !!opt.disabled;
        const row = el("div", "vw-player-menu-option" + (i === activeSourceIndex ? " selected" : "") + (disabled ? " disabled" : ""), `<span>${escHtml(opt.label)}</span>${CHECK_SVG}`);
        if (disabled) row.setAttribute("aria-disabled", "true");
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          if (disabled) return;
          if (i === activeSourceIndex) { source.panel.classList.remove("open"); return; }
          activeSourceIndex = i;
          sourceValueLabel.textContent = opt.label;
          [...source.list.children].forEach((c, j) => c.classList.toggle("selected", j === i));
          source.panel.classList.remove("open");
          if (sourceOnChange) sourceOnChange(i);
        });
        source.list.appendChild(row);
      });
    }

    // ── Subtitles (blob-url workaround — file:// blocks cross-origin
    // <track> loads outright, unlike plain fetch()) ─────────────────
    function revokeTrackBlobs() {
      trackBlobUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (_) {} });
      trackBlobUrls = [];
    }
    function setActiveSub(index) {
      activeSubIndex = index;
      subValueLabel.textContent = index === -1 ? "Off" : (captionTracks[index].label || `Track ${index + 1}`);
      if (subOnChange) {
        // Callback mode: the source (hls.js) owns the text tracks — just
        // tell it which one was picked, don't touch video.textTracks here.
        subOnChange(index);
      } else {
        const tt = video.textTracks;
        for (let i = 0; i < tt.length; i++) tt[i].mode = i === index ? "showing" : "disabled";
        if (index >= 0 && tt[index]) {
          // Chrome quirk: a blob <track> set showing once often never
          // activates cues (activeCues stays empty) until the mode is
          // re-triggered. Toggle it back through disabled next frame.
          const tr = tt[index];
          requestAnimationFrame(() => {
            if (tr.mode !== "showing") return;
            tr.mode = "disabled";
            requestAnimationFrame(() => { if (tr.mode === "disabled") tr.mode = "showing"; });
          });
        }
      }
      ccBtn.style.color = index === -1 ? "" : "#6cf";
    }
    function buildSubtitlesMenu() {
      subtitles.list.innerHTML = "";
      const offRow = el("div", "vw-player-menu-option" + (activeSubIndex === -1 ? " selected" : ""), `<span>Off</span>${CHECK_SVG}`);
      offRow.addEventListener("click", (e) => { e.stopPropagation(); setActiveSub(-1); refreshSubSelection(); subtitles.panel.classList.remove("open"); });
      subtitles.list.appendChild(offRow);
      captionTracks.forEach((t, i) => {
        const row = el("div", "vw-player-menu-option" + (activeSubIndex === i ? " selected" : ""), `<span>${escHtml(t.label || "Track " + (i + 1))}</span>${CHECK_SVG}`);
        row.addEventListener("click", (e) => { e.stopPropagation(); setActiveSub(i); refreshSubSelection(); subtitles.panel.classList.remove("open"); });
        subtitles.list.appendChild(row);
      });
    }
    function refreshSubSelection() {
      [...subtitles.list.children].forEach((c, i) => c.classList.toggle("selected", (i === 0 && activeSubIndex === -1) || (i - 1 === activeSubIndex)));
    }
    ccBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!captionTracks.length) return;
      setActiveSub(activeSubIndex === -1 ? 0 : -1);
    });

    /* Callback-mode subtitles: for sources whose tracks live inside the
       stream (hls.js live subs / embedded captions) rather than standalone
       VTT files. options = [{label}], onChange(index) with -1 = off.
       Menu + CC button reuse the same UI; subtitle download is disabled
       (no file to fetch). */
    function setSubtitleOptions(options, currentIndex, onChange) {
      subOnChange = typeof onChange === "function" ? onChange : null;
      captionTracks = (Array.isArray(options) ? options : []).map((o, i) => ({
        label: (o && o.label) || `Track ${i + 1}`,
      }));
      video.querySelectorAll("track").forEach((t) => t.remove());
      revokeTrackBlobs();
      activeSubIndex =
        Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < captionTracks.length
          ? currentIndex
          : -1;
      buildSubtitlesMenu();
      subValueLabel.textContent =
        activeSubIndex === -1 ? "Off" : captionTracks[activeSubIndex].label;
      ccBtn.style.color = activeSubIndex === -1 ? "" : "#6cf";
      rowSubDownload.classList.add("disabled");
    }

    async function loadTrackBlobs(list, offset, guard) {
      const results = await Promise.all(list.map(async (t) => {
        try {
          const opts = t && t.headers ? { headers: t.headers } : undefined;
          return URL.createObjectURL(new Blob([await (await fetch(t.file, opts)).text()], { type: "text/vtt" }));
        } catch (_) { return null; }
      }));
      if (guard && captionTracks !== guard) return; // superseded while fetching
      results.forEach((blobUrl, i) => {
        if (!blobUrl) return;
        trackBlobUrls.push(blobUrl);
        const tr = document.createElement("track");
        tr.kind = "subtitles";
        tr.label = list[i].label || `Track ${offset + i + 1}`;
        tr.srclang = (list[i].label || "en").slice(0, 2).toLowerCase();
        tr.src = blobUrl;
        video.appendChild(tr);
      });
    }

    async function setSubtitleTracks(tracks) {
      subOnChange = null; // file-based mode — leave callback mode
      captionTracks = (Array.isArray(tracks) ? tracks : []).filter((t) => t && t.file);
      const myTracks = captionTracks;
      video.querySelectorAll("track").forEach((t) => t.remove());
      activeSubIndex = -1;
      buildSubtitlesMenu();
      subValueLabel.textContent = "Off";
      rowSubDownload.classList.toggle("disabled", !myTracks.length);
      if (!myTracks.length) return;
      revokeTrackBlobs();
      await loadTrackBlobs(myTracks, 0, myTracks);
      if (captionTracks !== myTracks) return; // a newer set arrived meanwhile
      const tt = video.textTracks;
      for (let i = 0; i < tt.length; i++) tt[i].mode = "disabled"; // off by default, matches native players
    }

    // Append externally fetched tracks (SubSource via the Fetch subtitles
    // row) to the current set instead of replacing it.
    async function addSubtitleTracks(tracks) {
      subOnChange = null;
      const fresh = (Array.isArray(tracks) ? tracks : []).filter(
        (t) => t && t.file && !captionTracks.some((c) => c.file === t.file));
      if (!fresh.length) return 0;
      const base = captionTracks.slice();
      captionTracks = base.concat(fresh);
      const myTracks = captionTracks;
      buildSubtitlesMenu();
      rowSubDownload.classList.toggle("disabled", !myTracks.length);
      await loadTrackBlobs(fresh, base.length, myTracks);
      if (captionTracks !== myTracks) return fresh.length; // superseded meanwhile
      const tt = video.textTracks;
      for (let i = base.length; i < tt.length; i++) tt[i].mode = "disabled";
      return fresh.length;
    }

    function setSubtitleFetchHandler(fn) {
      subFetchHandler = typeof fn === "function" ? fn : null;
      rowSubFetch.style.display = subFetchHandler ? "" : "none";
      if (!subFetchHandler) subFetching = false;
    }

    // ── Auto-translate: pick a target language, handler returns tracks ──
    let translateOpts = null;
    let translating = false;
    function setTranslateOptions(opts) {
      translateOpts = opts && opts.onPick ? opts : null;
      const langs = translateOpts && Array.isArray(translateOpts.languages) ? translateOpts.languages : [];
      rowSubTranslate.style.display = langs.length ? "" : "none";
      translateMenu.list.innerHTML = "";
      if (!langs.length) return;
      langs.forEach((lang) => {
        const row = el("div", "vw-player-menu-option", `<span>${escHtml(lang.label)}</span>`);
        row.addEventListener("click", async (e) => {
          e.stopPropagation();
          if (translating || !translateOpts) return;
          translating = true;
          const status = rowSubTranslate.querySelector(".vw-player-menu-value");
          status.textContent = "Translating…";
          // Back to the main menu immediately, with the language already
          // shown as the Subtitles selection — translation progress stays
          // visible without reopening anything.
          subValueLabel.textContent = lang.label + " (auto)";
          slideTo(translateMenu.panel, menuRoot_, "enter-from-left");
          try {
            const tracks = await translateOpts.onPick(lang.code);
            const added = await addSubtitleTracks(tracks);
            status.textContent = added ? lang.label : "";
            if (added) setActiveSub(captionTracks.length - 1);
          } catch (_) {
            status.textContent = "";
            subValueLabel.textContent =
              activeSubIndex >= 0 ? (captionTracks[activeSubIndex].label || "Off") : "Off";
          } finally {
            translating = false;
            setTimeout(() => { if (status.textContent === "Translating…") status.textContent = ""; }, 2500);
          }
        });
        translateMenu.list.appendChild(row);
      });
    }

    rowSubFetch.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!subFetchHandler || subFetching) return;
      subFetching = true;
      const status = rowSubFetch.querySelector(".vw-player-menu-value");
      status.textContent = "Searching…";
      try {
        const tracks = await subFetchHandler();
        const added = await addSubtitleTracks(tracks);
        status.textContent = added ? `+${added}` : "";
        if (added) closeAllMenus();
      } catch (_) {
        status.textContent = "";
      } finally {
        subFetching = false;
        setTimeout(() => { if (status.textContent === "Searching…") status.textContent = ""; }, 2500);
      }
    });

    // ── Import a local subtitle file (temporary, this playback only) ──
    const subImportInput = el("input");
    subImportInput.type = "file";
    subImportInput.accept = ".srt,.vtt,.ass,.ssa,text/plain";
    subImportInput.style.display = "none";
    root.appendChild(subImportInput);

    function srtTextToVtt(text) {
      text = text.replace(/^﻿/, "");
      if (/^\s*WEBVTT/.test(text)) return text;
      return "WEBVTT\n\n" + text.split(/\r?\n/).map((line) =>
        line.replace(/^(\d{1,2}:\d{2}:\d{2}),(\d{3})(\s*-->\s*\d{1,2}:\d{2}:\d{2}),(\d{3})/, "$1.$2$3.$4")
      ).join("\n");
    }

    function assTextToVtt(text) {
      const ts = (s) => {
        const m = s.trim().match(/^(\d+):(\d{2}):(\d{2})\.(\d{1,2})$/);
        if (!m) return null;
        return `${m[1].padStart(2, "0")}:${m[2]}:${m[3]}.${m[4].padEnd(3, "0")}`;
      };
      const out = ["WEBVTT", ""];
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("Dialogue:")) continue;
        const parts = line.slice(9).split(",");
        if (parts.length < 10) continue;
        const a = ts(parts[1]), b = ts(parts[2]);
        if (!a || !b) continue;
        const txt = parts.slice(9).join(",")
          .replace(/\{[^}]*\}/g, "")
          .replace(/\\N/g, "\n").replace(/\\h/g, " ").trim();
        if (!txt) continue;
        out.push(`${a} --> ${b}`, txt, "");
      }
      return out.length > 2 ? out.join("\n") : null;
    }

    rowSubImport.addEventListener("click", (e) => {
      e.stopPropagation();
      subImportInput.click();
    });

    subImportInput.addEventListener("change", async () => {
      const file = subImportInput.files && subImportInput.files[0];
      subImportInput.value = ""; // allow re-picking the same file later
      if (!file) return;
      const status = rowSubImport.querySelector(".vw-player-menu-value");
      status.textContent = "Reading…";
      try {
        const raw = await file.text();
        const name = file.name.replace(/\.[^.]+$/, "") || "Imported";
        const lower = file.name.toLowerCase();
        const vtt = (lower.endsWith(".ass") || lower.endsWith(".ssa"))
          ? assTextToVtt(raw) : srtTextToVtt(raw);
        if (!vtt || !vtt.includes("-->")) throw new Error("no cues");
        const url = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
        trackBlobUrls.push(url);
        const added = await addSubtitleTracks([{ label: name, file: url }]);
        if (added) {
          setActiveSub(captionTracks.length - 1);
          status.textContent = "Imported";
          closeAllMenus();
        } else {
          status.textContent = "";
        }
      } catch (_) {
        status.textContent = "Failed";
      } finally {
        setTimeout(() => { status.textContent = ""; }, 2500);
      }
    });

    rowSubDownload.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!captionTracks.length || subOnChange) return; // callback mode has no file to download
      const track = captionTracks[activeSubIndex === -1 ? 0 : activeSubIndex];
      try {
        const opts = track && track.headers ? { headers: track.headers } : undefined;
        const srt = vttToSrt(await (await fetch(track.file, opts)).text());
        const lang = (track.label || "sub").replace(/[^\w]+/g, "") || "sub";
        triggerBlobDownload(new Blob([srt], { type: "application/x-subrip" }), `${fileBase()}.${lang}.srt`);
      } catch (_) { console.error("Subtitle download failed"); }
      closeAllMenus();
    });

    // ── Download video ─────────────────────────────────────────────
    function setDownloadHandler(fn) { downloadHandler = fn; }
    rowVidDownload.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (downloading || !downloadHandler) return;
      downloading = true;
      const setStatus = (t) => { downloadStatusLabel.textContent = t; };
      setStatus("Preparing…");
      try {
        const result = await downloadHandler(setStatus);
        if (result && result.blob) {
          triggerBlobDownload(result.blob, result.filename || (fileBase() + ".mp4"));
          setStatus("✓ Saved");
        } else {
          setStatus("↓ Started"); // e.g. a direct <a download> click — browser owns the rest
        }
      } catch (err) {
        setStatus("⚠ Failed");
        console.error("Download failed:", err);
      } finally {
        downloading = false;
        setTimeout(() => setStatus(""), 2500);
      }
    });

    // ── Init ─────────────────────────────────────────────────────
    updateVolIcon();
    buildSeekMenu();
    setSeekStep(seekStep);
    buildSpeedMenu();
    setPlaybackRate(Number(localStorage.getItem(SPEED_KEY)) || 1);

    function destroy() {
      flushResume();
      teardownPreview();
      window.removeEventListener("pagehide", flushResume);
      document.removeEventListener("visibilitychange", onHidden);
      document.removeEventListener("keydown", onKeydown);
      document.removeEventListener("keyup", onKeyup);
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("fullscreenchange", onFsChange);
      revokeTrackBlobs();
      skipBtn.remove();
      introMarker.remove();
      root.remove();
    }

    return { setQualityOptions, setSourceOptions, setSubtitleTracks, addSubtitleTracks, setSubtitleOptions, setSubtitleFetchHandler, setTranslateOptions, setDownloadHandler, setPlaybackRateOptions, setSkipSegments, destroy };
  }

  window.VWPlayerUI = { attach };
})();
