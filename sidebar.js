/* Virowatch Settings popup — open/close (replaces the old slide-in sidebar) */
(function () {
  var overlay = document.getElementById('vwSettings');
  if (!overlay) return;

  function open() {
    overlay.classList.add('vws-open');
    overlay.setAttribute('aria-hidden', 'false');
    var search = document.getElementById('sgSearch');
    if (search) search.value = '';
    // TV mode can change from the first-run popup — re-sync the toggle
    var tvT = document.getElementById('tvModeToggle');
    if (tvT) {
      try { tvT.checked = localStorage.getItem('vw_tv') === '1'; } catch (_) {}
    }
  }

  function close() {
    overlay.classList.remove('vws-open');
    // Move focus out first: aria-hidden on an ancestor of the focused close
    // button is blocked by Chrome and leaves assistive tech pointing inside.
    try {
      var ae = document.activeElement;
      if (ae && overlay.contains(ae) && ae.blur) ae.blur();
    } catch (_) {}
    overlay.setAttribute('aria-hidden', 'true');
  }

  function toggle() {
    if (overlay.classList.contains('vws-open')) close();
    else open();
  }

  /* Exposed so other scripts (e.g. content.js when the player opens) can close it */
  window.vwSettingsClose = close;

  var railBtn = document.getElementById('railSettingsBtn');
  if (railBtn) railBtn.addEventListener('click', toggle);

  var legacyToggle = document.querySelector('.app-sidebar-toggle');
  if (legacyToggle) legacyToggle.addEventListener('click', toggle);

  var closeBtn = document.getElementById('vwSettingsClose');
  if (closeBtn) closeBtn.addEventListener('click', close);

  /* Click on the dimmed backdrop (not the modal itself) closes */
  overlay.addEventListener('mousedown', function (e) {
    if (e.target === overlay) close();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && overlay.classList.contains('vws-open')) close();
  });

  /* ── PitSport auto-load toggle (pitsport-live.js reads this at startup) ── */
  var pitToggle = document.getElementById('pitsportAutoToggle');
  if (pitToggle) {
    try {
      pitToggle.checked = localStorage.getItem('vw_pitsport_auto') !== '0';
    } catch (_) {}
    pitToggle.addEventListener('change', function () {
      try {
        localStorage.setItem('vw_pitsport_auto', pitToggle.checked ? '1' : '0');
      } catch (_) {}
      // Turning it on fetches right away so the sports strip fills this session
      if (
        pitToggle.checked &&
        !window._pitsportLoaded &&
        !window._pitsportLoading &&
        typeof window.reloadPitSport === 'function'
      ) {
        window.reloadPitSport();
      }
    });
  }

  /* ── Continue-watching count (virohome.js renderCW reads this) ── */
  var cwCount = document.getElementById('cwCountInput');
  if (cwCount) {
    try {
      cwCount.value = localStorage.getItem('vw_cw_count') || '3';
    } catch (_) {}
    cwCount.addEventListener('change', function () {
      var n = parseInt(cwCount.value, 10);
      if (!(n >= 1)) n = 3;
      cwCount.value = String(n);
      try {
        localStorage.setItem('vw_cw_count', String(n));
      } catch (_) {}
      // virohome.js listens for this and re-renders the rail immediately
      window.dispatchEvent(new CustomEvent('vw-cw-updated'));
    });
  }
  /* ── Experimental: episode block grid (content.js reads this) ── */
  var epGrid = document.getElementById('epGridToggle');
  if (epGrid) {
    try {
      epGrid.checked = localStorage.getItem('vw_ep_grid') !== '0';
    } catch (_) {}
    epGrid.addEventListener('change', function () {
      try {
        localStorage.setItem('vw_ep_grid', epGrid.checked ? '1' : '0');
      } catch (_) {}
      // Re-render an open episode list immediately
      window.dispatchEvent(new CustomEvent('vw-ep-grid-updated'));
    });
  }
  /* ── Auto-resume last episode (content.js selectMovie reads this) ── */
  var autoRes = document.getElementById('autoResumeToggle');
  if (autoRes) {
    try {
      autoRes.checked = localStorage.getItem('vw_auto_resume') !== '0';
    } catch (_) {}
    autoRes.addEventListener('change', function () {
      try {
        localStorage.setItem('vw_auto_resume', autoRes.checked ? '1' : '0');
      } catch (_) {}
    });
  }
  /* ── TV mode toggle (tv-nav.js vwTvSet owns state + persistence) ── */
  var tvToggle = document.getElementById('tvModeToggle');
  if (tvToggle) {
    try {
      tvToggle.checked = localStorage.getItem('vw_tv') === '1';
    } catch (_) {}
    tvToggle.addEventListener('change', function () {
      if (typeof window.vwTvSet === 'function') window.vwTvSet(tvToggle.checked);
    });
  }
})();
