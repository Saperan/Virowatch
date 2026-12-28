/**
 * virohome.js — Virowatch 3a Home UI wiring
 *
 * Drives the parts of the new home layout that content.js doesn't own:
 *  - rail active state + Home / Watchlist buttons
 *  - Continue watching list in the rail (localStorage "vw_continue",
 *    written by content.js saveState, resumed via window.viroResume)
 *  - Top live/upcoming panel (#vwLivePanel) from PitSport + airing.js
 *  - Watchlist grid view rendered into #movieList
 */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };

  var watchlistViewOpen = false;

  /* ── Rail active state (called by content.js on renderList/resetView) ── */
  window.setRailActive = function (name) {
    if (name !== "watchlist") {
      watchlistViewOpen = false;
      hideWlToolbar();
    }
    document.querySelectorAll(".rail-item").forEach(function (b) {
      b.classList.toggle(
        "active",
        b.dataset.cat === name || b.dataset.railId === name,
      );
    });
  };

  function goHome() {
    watchlistViewOpen = false;
    if (typeof window.viroHome === "function") window.viroHome();
  }

  /* ── Watchlist view (grid in the main column) ───────────────────── */
  var WL_PREFS_KEY = "vw_watchlist_prefs";
  var WL_STATUSES = [
    ["watching", "Watching"],
    ["planning", "Plan to watch"],
    ["watched", "Watched"],
  ];
  function wlStatusLabel(s) {
    for (var i = 0; i < WL_STATUSES.length; i++) {
      if (WL_STATUSES[i][0] === s) return WL_STATUSES[i][1];
    }
    return "Plan to watch";
  }
  function getWlPrefs() {
    var d = { sort: "recent", group: false, show: "all", view: "grid", cardSize: 200 };
    try {
      return Object.assign(d, JSON.parse(localStorage.getItem(WL_PREFS_KEY) || "{}"));
    } catch (_) {
      return d;
    }
  }
  function saveWlPrefs(p) {
    localStorage.setItem(WL_PREFS_KEY, JSON.stringify(p));
  }

  function wlBucket(item) {
    if (item.cat === "anime") return "Anime";
    if (item.cat === "shows") return "TV Shows";
    return "Movies"; // "movies" (Vidnest) and "lunora" (native) both live here
  }

  function sortWlList(list, mode) {
    var arr = list.slice();
    if (mode === "az") {
      arr.sort(function (a, b) {
        return (a.title || a.key || "").localeCompare(b.title || b.key || "");
      });
    } else if (mode === "za") {
      arr.sort(function (a, b) {
        return (b.title || b.key || "").localeCompare(a.title || a.key || "");
      });
    } else if (mode === "status") {
      // Watching first, then plan-to-watch, watched last; stable sort
      // keeps recently-added first inside each bucket
      var ORD = { watching: 0, planning: 1, watched: 2 };
      arr.sort(function (a, b) {
        var oa = ORD[a.status] != null ? ORD[a.status] : 1;
        var ob = ORD[b.status] != null ? ORD[b.status] : 1;
        return oa - ob;
      });
    } else if (mode === "rating") {
      arr.sort(function (a, b) { return (b.rating || 0) - (a.rating || 0); });
    } else if (mode === "finished") {
      arr.sort(function (a, b) {
        return String(b.completedAt || "").localeCompare(String(a.completedAt || ""));
      });
    } else if (mode === "watchedtime") {
      arr.sort(function (a, b) { return (b.watched_s || 0) - (a.watched_s || 0); });
    }
    // "recent" = keep vwlGet()'s order as-is (newest added first already)
    return arr;
  }

  function filterWlList(list, show) {
    if (!show || show === "all") return list;
    return list.filter(function (i) {
      return (i.status || "planning") === show;
    });
  }

  /* Hide TV-show entries shadowed by a same-named anime entry (KQ imports
     the TV version of anime that's already watchlisted). View-only —
     nothing is deleted, the entry is just not shown under TV Shows. */
  function normTitle(t) {
    return (t || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  }
  function hideShadowed(list) {
    var anime = {};
    list.forEach(function (i) {
      if (wlBucket(i) === "Anime") anime[normTitle(i.title || i.key)] = true;
    });
    var names = Object.keys(anime);
    if (!names.length) return list;
    return list.filter(function (i) {
      if (wlBucket(i) !== "TV Shows") return true;
      var t = normTitle(i.title || i.key);
      if (!t) return true;
      if (anime[t]) return false;
      for (var k = 0; k < names.length; k++) {
        var a = names[k];
        var short = t.length < a.length ? t : a;
        if (short.length >= 6 && (t.indexOf(a) !== -1 || a.indexOf(t) !== -1)) return false;
      }
      return true;
    });
  }

  /* ── Watch-status menu (one shared element, portaled to <body>) ── */
  var wlMenu = null;
  var wlMenuKey = null;
  var wlMenuItem = null;

  function wlRating(key) {
    var list = typeof window.vwlGet === "function" ? window.vwlGet() : [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].key === key) return Number(list[i].rating) || 0;
    }
    return 0;
  }

  function ensureWlMenu() {
    if (wlMenu) return;
    wlMenu = document.createElement("div");
    wlMenu.id = "wlStatusMenu";
    wlMenu.className = "wl-status-menu";
    var head = document.createElement("div");
    head.className = "wl-status-menu-label";
    head.textContent = "Watch status";
    wlMenu.appendChild(head);
    WL_STATUSES.forEach(function (pair) {
      var opt = document.createElement("button");
      opt.type = "button";
      opt.className = "wl-status-opt";
      opt.dataset.st = pair[0];
      opt.textContent = pair[1];
      opt.addEventListener("click", function (e) {
        e.stopPropagation();
        var key = wlMenuKey;
        closeWlMenu();
        if (key && typeof window.vwlSetStatus === "function") {
          window.vwlSetStatus(key, pair[0]);
        }
      });
      wlMenu.appendChild(opt);
    });
    var rateRow = document.createElement("div");
    rateRow.className = "wl-rate-row";
    var rateLabel = document.createElement("span");
    rateLabel.className = "vw-rate-label";
    var rateStars = document.createElement("div");
    rateStars.className = "vw-rate-stars";
    rateStars.setAttribute("role", "radiogroup");
    rateStars.setAttribute("aria-label", "Your rating");
    var rateBase = document.createElement("div");
    rateBase.className = "vw-rate-base";
    rateBase.textContent = "★★★★★";
    rateBase.setAttribute("aria-hidden", "true");
    var rateFill = document.createElement("div");
    rateFill.className = "vw-rate-fill";
    rateFill.textContent = "★★★★★";
    rateFill.setAttribute("aria-hidden", "true");
    var rateHit = document.createElement("div");
    rateHit.className = "vw-rate-hit";
    var wlShowRate = function (v) {
      v = Math.round(v * 2) / 2;
      rateFill.style.width = (v / 5 * 100) + "%";
      rateLabel.textContent = v > 0 ? "Your rating: " + v : "Rate it";
    };
    for (var ri = 0; ri < 5; ri++) {
      (function (idx) {
        var b = document.createElement("button");
        b.type = "button";
        b.setAttribute("aria-label", (idx + 1) + " star" + (idx ? "s" : ""));
        function valFrom(e) {
          var r = b.getBoundingClientRect();
          if (e.detail === 0) return idx + 1;
          var x = (e.clientX != null ? e.clientX : r.left + r.width / 2) - r.left;
          return idx + (x >= r.width / 2 ? 1 : 0.5);
        }
        b.addEventListener("mousemove", function (e) { wlShowRate(valFrom(e)); });
        b.addEventListener("click", function (e) {
          e.stopPropagation();
          var v = valFrom(e);
          var key = wlMenuKey;
          if (!key) return;
          var cur = wlRating(key);
          if (window.vwlHas && !window.vwlHas(key) && window.vwlToggle) {
            window.vwlToggle(wlMenuItem || { key: key });
          }
          if (v === cur) window.vwlSetRating(key, 0, wlMenuItem || { key: key });
          else window.vwlSetRating(key, v, wlMenuItem || { key: key });
          rateStars.classList.remove("pop");
          void rateStars.offsetWidth;
          rateStars.classList.add("pop");
          wlShowRate(wlRating(key));
        });
        rateHit.appendChild(b);
      })(ri);
    }
    rateStars.addEventListener("mouseleave", function () { wlShowRate(wlRating(wlMenuKey)); });
    rateStars.appendChild(rateBase);
    rateStars.appendChild(rateFill);
    rateStars.appendChild(rateHit);
    rateRow.appendChild(rateLabel);
    rateRow.appendChild(rateStars);
    wlMenu.appendChild(rateRow);
    wlMenu._rateShow = wlShowRate;
    var dHead = document.createElement("div");
    dHead.className = "wl-status-menu-label wl-dates-head";
    dHead.textContent = "Dates watched";
    wlMenu.appendChild(dHead);
    [["start", "Started"], ["finish", "Finished"]].forEach(function (pair) {
      var row = document.createElement("div");
      row.className = "wl-date-row";
      var lab = document.createElement("span");
      lab.textContent = pair[1];
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "wl-date-btn";
      btn.id = pair[0] === "start" ? "wlDateStartBtn" : "wlDateFinishBtn";
      btn.dataset.target = pair[0];
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        wlCalOpen(pair[0]);
      });
      row.appendChild(lab);
      row.appendChild(btn);
      wlMenu.appendChild(row);
    });
    var cal = document.createElement("div");
    cal.id = "wlCal";
    cal.className = "wl-cal";
    cal.hidden = true;
    var calTop = document.createElement("div");
    calTop.className = "wl-cal-top";
    var backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "wl-cal-back";
    backBtn.textContent = "‹ Back";
    backBtn.setAttribute("aria-label", "Back to watch status");
    backBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      wlCalClose();
    });
    var calCtx = document.createElement("span");
    calCtx.id = "wlCalCtx";
    calCtx.className = "wl-cal-ctx";
    calTop.appendChild(backBtn);
    calTop.appendChild(calCtx);
    cal.appendChild(calTop);
    var calHead = document.createElement("div");
    calHead.className = "wl-cal-head";
    var prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "wl-cal-nav";
    prevBtn.textContent = "‹";
    prevBtn.setAttribute("aria-label", "Previous month");
    prevBtn.addEventListener("click", function (e) { e.stopPropagation(); wlCalShift(-1); });
    var calTitle = document.createElement("div");
    calTitle.id = "wlCalTitle";
    calTitle.className = "wl-cal-picks";
    var monthBtn = document.createElement("button");
    monthBtn.type = "button";
    monthBtn.id = "wlCalMonthBtn";
    monthBtn.className = "wl-cal-pick";
    monthBtn.setAttribute("aria-haspopup", "listbox");
    monthBtn.setAttribute("aria-label", "Choose month");
    monthBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      wlCalPickerToggle("months");
    });
    var yearBtn = document.createElement("button");
    yearBtn.type = "button";
    yearBtn.id = "wlCalYearBtn";
    yearBtn.className = "wl-cal-pick";
    yearBtn.setAttribute("aria-haspopup", "listbox");
    yearBtn.setAttribute("aria-label", "Choose year");
    yearBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      wlCalPickerToggle("years");
    });
    calTitle.appendChild(monthBtn);
    calTitle.appendChild(yearBtn);
    var nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "wl-cal-nav";
    nextBtn.textContent = "›";
    nextBtn.setAttribute("aria-label", "Next month");
    nextBtn.addEventListener("click", function (e) { e.stopPropagation(); wlCalShift(1); });
    calHead.appendChild(prevBtn);
    calHead.appendChild(calTitle);
    calHead.appendChild(nextBtn);
    cal.appendChild(calHead);
    var picker = document.createElement("div");
    picker.id = "wlCalPicker";
    picker.className = "wl-cal-picker";
    picker.setAttribute("role", "listbox");
    picker.hidden = true;
    cal.appendChild(picker);
    var week = document.createElement("div");
    week.className = "wl-cal-week";
    ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].forEach(function (d) {
      var s = document.createElement("span");
      s.textContent = d;
      week.appendChild(s);
    });
    cal.appendChild(week);
    var grid = document.createElement("div");
    grid.id = "wlCalGrid";
    grid.className = "wl-cal-grid";
    cal.appendChild(grid);
    var foot = document.createElement("div");
    foot.className = "wl-cal-foot";
    var clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "wl-cal-act";
    clearBtn.textContent = "Clear";
    clearBtn.addEventListener("click", function (e) { e.stopPropagation(); wlCalPick(null); });
    var todayBtn = document.createElement("button");
    todayBtn.type = "button";
    todayBtn.className = "wl-cal-act";
    todayBtn.textContent = "Today";
    todayBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      var n = new Date();
      wlCalPick(wlIsoOf(n.getFullYear(), n.getMonth(), n.getDate()));
    });
    foot.appendChild(clearBtn);
    foot.appendChild(todayBtn);
    cal.appendChild(foot);
    wlMenu.appendChild(cal);
    document.body.appendChild(wlMenu);
  }

  /* ── Custom date calendar (auto-saves on pick; no OS picker) ── */
  var wlDateStartVal = null, wlDateFinishVal = null;
  var wlCalTarget = "start";
  var wlCalCursor = new Date();

  function wlIsoOf(y, m, d) {
    var p = function (n) { return String(n).padStart(2, "0"); };
    return y + "-" + p(m + 1) + "-" + p(d);
  }
  function wlParseIso(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function wlDateBtnLabel(v) { return v ? wlFmtDate(v) : "Not set"; }
  function wlSyncDateBtns() {
    var sb = document.getElementById("wlDateStartBtn");
    var fb = document.getElementById("wlDateFinishBtn");
    if (sb) sb.textContent = wlDateBtnLabel(wlDateStartVal);
    if (fb) fb.textContent = wlDateBtnLabel(wlDateFinishVal);
  }
  function wlCalSave() {
    if (wlMenuKey && typeof window.vwlSetDates === "function") {
      window.vwlSetDates(wlMenuKey, wlDateStartVal, wlDateFinishVal);
    }
  }
  function wlOverlapArea(a, b) {
    var x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    var y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return x > 0 && y > 0 ? x * y : 0;
  }
  function wlPlaceMenu(anchor, hOverride) {
    if (!wlMenu || !anchor) return;
    var r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : anchor;
    var card = anchor.closest ? anchor.closest(".movie-item") : null;
    var cr = card ? card.getBoundingClientRect() : r;
    var w = wlMenu.offsetWidth || 248;
    var h = hOverride || wlMenu.offsetHeight || 360;
    var gap = 8, pad = 8, vw = window.innerWidth, vh = window.innerHeight;
    var clamp = function (v, lo, hi) { return Math.max(lo, Math.min(hi, v)); };
    var maxX = Math.max(pad, vw - w - pad);
    var maxY = Math.max(pad, vh - h - pad);
    // Vertical side placement is clamped to keep the calendar-open
    // height onscreen (so opening the calendar never moves the menu);
    // below/above are only candidates when they fit without clamping.
    var sideY = clamp(cr.top, pad, maxY);
    var aboveY = cr.top - gap - h;
    var belowY = cr.bottom + gap;
    var cands = [];
    // Side candidates must fully fit horizontally — clamping them would
    // slide the menu back over the clicked card at the viewport edges.
    if (cr.right + gap <= maxX) cands.push({ x: cr.right + gap, y: sideY });
    if (cr.left - w - gap >= pad) cands.push({ x: cr.left - w - gap, y: sideY });
    if (belowY >= pad && belowY <= maxY) {
      cands.push({ x: clamp(r.right - w, pad, maxX), y: belowY }); // below card
    }
    if (aboveY >= pad && aboveY <= maxY) {
      cands.push({ x: clamp(r.right - w, pad, maxX), y: aboveY }); // above card
    }
    if (!cands.length) cands.push({ x: maxX, y: sideY });
    var obstacles = [];
    document
      .querySelectorAll(".movie-item, .wl-cw-card, .al-row, #wlToolbar > *")
      .forEach(function (el) {
        var b = el.getBoundingClientRect();
        if (b.width > 0 && b.height > 0 && b.bottom > 0 && b.top < vh) {
          obstacles.push({ left: b.left, right: b.right, top: b.top, bottom: b.bottom });
        }
      });
    var ccx = (cr.left + cr.right) / 2, ccy = (cr.top + cr.bottom) / 2;
    var best = null;
    cands.forEach(function (c, idx) {
      var x = clamp(c.x, pad, maxX);
      var y = clamp(c.y, pad, maxY);
      var rect = { left: x, right: x + w, top: y, bottom: y + h };
      var overlap = 0;
      for (var i = 0; i < obstacles.length; i++) overlap += wlOverlapArea(rect, obstacles[i]);
      // free (0 overlap) beats any overlap; among equals, nearest to
      // the clicked card wins (then preference order).
      var dx = x + w / 2 - ccx, dy = y + h / 2 - ccy;
      var score = overlap * 1e6 + Math.hypot(dx, dy) + idx;
      if (!best || score < best.score) best = { x: x, y: y, score: score };
    });
    if (best) {
      wlMenu.style.left = best.x + "px";
      wlMenu.style.top = best.y + "px";
    }
  }

  var wlCalPickerMode = null;
  function wlCalPickerClose() {
    var p = document.getElementById("wlCalPicker");
    if (p) { p.hidden = true; p.innerHTML = ""; p.className = "wl-cal-picker"; }
    var mb = document.getElementById("wlCalMonthBtn");
    var yb = document.getElementById("wlCalYearBtn");
    if (mb) mb.setAttribute("aria-expanded", "false");
    if (yb) yb.setAttribute("aria-expanded", "false");
    wlCalPickerMode = null;
  }
  function wlCalPickerToggle(mode) {
    if (wlCalPickerMode === mode) { wlCalPickerClose(); return; }
    wlCalPickerOpen(mode);
  }
  function wlCalPickerOpen(mode) {
    var p = document.getElementById("wlCalPicker");
    if (!p) return;
    wlCalPickerMode = mode;
    var y = wlCalCursor.getFullYear(), mo = wlCalCursor.getMonth();
    p.innerHTML = "";
    p.hidden = false;
    p.className = "wl-cal-picker pick-" + mode;
    p.setAttribute("aria-label", mode === "months" ? "Choose month" : "Choose year");
    var mb = document.getElementById("wlCalMonthBtn");
    var yb = document.getElementById("wlCalYearBtn");
    if (mb) mb.setAttribute("aria-expanded", mode === "months" ? "true" : "false");
    if (yb) yb.setAttribute("aria-expanded", mode === "years" ? "true" : "false");
    if (mode === "months") {
      for (var m = 0; m < 12; m++) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "wl-cal-opt" + (m === mo ? " active" : "");
        b.textContent = new Date(2000, m, 1).toLocaleDateString([], { month: "long" });
        b.setAttribute("role", "option");
        b.setAttribute("aria-selected", m === mo ? "true" : "false");
        (function (month) {
          b.addEventListener("click", function (e) {
            e.stopPropagation();
            wlCalCursor = new Date(wlCalCursor.getFullYear(), month, 1);
            wlCalPickerClose();
            wlCalRender();
          });
        })(m);
        p.appendChild(b);
      }
    } else {
      var nowYear = new Date().getFullYear();
      var maxYear = nowYear + 10;
      for (var yr = 1900; yr <= maxYear; yr++) {
        var b2 = document.createElement("button");
        b2.type = "button";
        b2.className = "wl-cal-opt" + (yr === y ? " active" : "");
        b2.textContent = String(yr);
        b2.setAttribute("role", "option");
        b2.setAttribute("aria-selected", yr === y ? "true" : "false");
        (function (year) {
          b2.addEventListener("click", function (e) {
            e.stopPropagation();
            wlCalCursor = new Date(year, wlCalCursor.getMonth(), 1);
            wlCalPickerClose();
            wlCalRender();
          });
        })(yr);
        p.appendChild(b2);
      }
      // Center the selected year inside the scrollable picker.
      requestAnimationFrame(function () {
        var sel = p.querySelector(".wl-cal-opt.active");
        if (sel) p.scrollTop = Math.max(0, sel.offsetTop - p.clientHeight / 2 + sel.offsetHeight / 2);
      });
    }
  }
  function wlCalRender() {
    var cal = document.getElementById("wlCal");
    var grid = document.getElementById("wlCalGrid");
    var title = document.getElementById("wlCalTitle");
    if (!cal || !grid || !title) return;
    var y = wlCalCursor.getFullYear(), mo = wlCalCursor.getMonth();
    var mb = document.getElementById("wlCalMonthBtn");
    var yb = document.getElementById("wlCalYearBtn");
    if (mb) mb.textContent = wlCalCursor.toLocaleDateString([], { month: "long" });
    if (yb) yb.textContent = String(y);
    var sel = wlCalTarget === "start" ? wlDateStartVal : wlDateFinishVal;
    var now = new Date();
    var todayIso = wlIsoOf(now.getFullYear(), now.getMonth(), now.getDate());
    var first = new Date(y, mo, 1);
    var lead = (first.getDay() + 6) % 7; // Monday-first offset
    var daysInMonth = new Date(y, mo + 1, 0).getDate();
    var daysPrev = new Date(y, mo, 0).getDate();
    grid.innerHTML = "";
    var total = lead + daysInMonth;
    var rows = Math.ceil(total / 7) * 7;
    for (var i = 0; i < rows; i++) {
      var dayNum, inMonth = true, dY = y, dM = mo;
      if (i < lead) { dayNum = daysPrev - lead + 1 + i; inMonth = false; dM = mo - 1; if (dM < 0) { dM = 11; dY--; } }
      else if (i >= total) { dayNum = i - total + 1; inMonth = false; dM = mo + 1; if (dM > 11) { dM = 0; dY++; } }
      else dayNum = i - lead + 1;
      var iso = wlIsoOf(dY, dM, dayNum);
      var inRange = wlDateStartVal && wlDateFinishVal && iso > wlDateStartVal && iso < wlDateFinishVal;
      var cell = document.createElement("button");
      cell.type = "button";
      cell.className = "wl-cal-day" + (inMonth ? "" : " is-out") + (iso === sel ? " is-sel" : "") + (iso === todayIso ? " is-today" : "") + (inRange ? " is-range" : "");
      cell.textContent = dayNum;
      (function (isoVal) {
        cell.addEventListener("click", function (e) { e.stopPropagation(); wlCalPick(isoVal); });
      })(iso);
      grid.appendChild(cell);
    }
  }
  function wlCalOpen(target) {
    wlCalTarget = target;
    var cur = target === "start" ? wlDateStartVal : wlDateFinishVal;
    wlCalCursor = wlParseIso(cur) || new Date();
    var ctx = document.getElementById("wlCalCtx");
    if (ctx) ctx.textContent = target === "start" ? "Started date" : "Finished date";
    var cal = document.getElementById("wlCal");
    if (cal) cal.hidden = false;
    // Calendar view replaces the status/date list while open, so the
    // menu height stays the same and placement never has to jump.
    if (wlMenu) wlMenu.classList.add("wl-cal-active");
    wlCalPickerClose();
    wlCalRender();
  }
  function wlCalClose() {
    wlCalPickerClose();
    var cal = document.getElementById("wlCal");
    if (cal) cal.hidden = true;
    if (wlMenu) wlMenu.classList.remove("wl-cal-active");
  }
  function wlCalShift(dir) {
    wlCalPickerClose();
    wlCalCursor = new Date(wlCalCursor.getFullYear(), wlCalCursor.getMonth() + dir, 1);
    wlCalRender();
  }
  function wlCalPick(iso) {
    if (wlCalTarget === "start") wlDateStartVal = iso;
    else wlDateFinishVal = iso;
    wlSyncDateBtns();
    wlCalSave();
    wlCalClose();
  }

  function openWlMenu(pill, item) {
    ensureWlMenu();
    wlMenuKey = item.key;
    wlMenuItem = item;
    if (wlMenu._rateShow) wlMenu._rateShow(wlRating(item.key));
    wlDateStartVal = item.startedAt || null;
    wlDateFinishVal = item.completedAt || null;
    wlSyncDateBtns();
    var cal = document.getElementById("wlCal");
    if (cal) cal.hidden = true;
    wlCalPickerClose();
    wlMenu.classList.remove("wl-cal-active");
    var cur = item.status || "planning";
    wlMenu.querySelectorAll(".wl-status-opt").forEach(function (o) {
      o.classList.toggle("active", o.dataset.st === cur);
      o.setAttribute("aria-pressed", o.dataset.st === cur ? "true" : "false");
    });
    // Never two popups at once: opening this menu kills the hover card.
    if (typeof window.vwHoverHide === "function") window.vwHoverHide();
    // Free space around the grid beats any candidate that covers a card;
    // nearest spot wins among equals. Reserve the taller of the two
    // views (list vs calendar) so opening the calendar never moves the
    // menu, without pushing it far up from cards near the bottom.
    // (Mobile: bottom sheet.)
    var collapsedH = wlMenu.offsetHeight || 300;
    var fullH = collapsedH;
    if (cal) {
      // Measure the calendar view with a rendered 6-row month (wlCalOpen
      // resets the cursor anyway). Calendar view replaces the list, so
      // this is about the same height as the collapsed menu.
      wlCalCursor = new Date(2026, 7, 1);
      wlCalRender();
      wlMenu.classList.add("wl-cal-active");
      cal.hidden = false;
      fullH = Math.max(collapsedH, wlMenu.offsetHeight || collapsedH);
      cal.hidden = true;
      wlMenu.classList.remove("wl-cal-active");
    }
    wlPlaceMenu(pill, fullH);
    wlMenu.classList.add("open");
  }

  function closeWlMenu() {
    if (wlMenu) wlMenu.classList.remove("open");
    wlMenuKey = null;
    wlMenuItem = null;
  }

  function wlProgressPct(item) {
    var p = item && item.progress;
    if (!p || !(Number(p.dur_s) > 0) || p.pos_s == null) return 0;
    var frac = Math.max(0, Math.min(1, Number(p.pos_s) / Number(p.dur_s)));
    // Multi-episode anime: the bar tracks episode position across the series
    // (EP 1 is a tiny dot, the final episode fills the bar). Single-episode /
    // movie progress stays purely time-based.
    var total = Number(p.total_eps) || 1;
    if (total > 1 && p.ep != null) {
      return ((Number(p.ep) + frac) / total) * 100;
    }
    return frac * 100;
  }
  function buildWlCard(item) {
    var div = document.createElement("div");
    div.className = "movie-item";
    if (item.aniId != null) div.dataset.aniId = String(item.aniId);
    else {
      div.dataset.movie = item.key;
      div.dataset.cat = item.cat;
    }
    var img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", function () {
      if (!img.dataset.ph) { img.dataset.ph = "1"; img.src = wlPhURI(item.title || item.key); }
    });
    img.src = item.image || wlPhURI(item.title || item.key);
    div.appendChild(img);
    // Title + rating/dates/progress share one bottom panel (positioned
    // absolutely so the meta is visible instead of clipped below the
    // poster; the poster's <img> is height:100%).
    var info = document.createElement("div");
    info.className = "wl-card-info";
    var p = document.createElement("p");
    p.className = "kanit-extralight";
    p.textContent = cwDisplayTitle(item);
    info.appendChild(p);
    if (item.rating > 0) info.appendChild(wlStarsEl(item.rating));
    var datesLine = wlDatesLine(item);
    if (datesLine) {
      var dEl = document.createElement("div");
      dEl.className = "wl-card-dates";
      dEl.textContent = datesLine;
      info.appendChild(dEl);
    }
    var progPct = wlProgressPct(item);
    if (progPct > 0) {
      var pbar = document.createElement("div");
      pbar.className = "wl-card-bar";
      var pfill = document.createElement("i");
      pfill.style.width = Math.max(2, Math.round(progPct)) + "%";
      pbar.appendChild(pfill);
      info.appendChild(pbar);
    }
    div.appendChild(info);

    // Type badge (top-left, beside the +/✓ button) + ⋮ menu (top-right):
    // status + dates live in the shared portaled menu (openWlMenu).
    var badge = document.createElement("span");
    badge.className = "wl-type-badge";
    badge.textContent = item.cat === "anime" ? "Anime" : item.cat === "shows" ? "TV" : "Movie";
    div.appendChild(badge);
    var menuBtn = document.createElement("button");
    menuBtn.type = "button";
    menuBtn.className = "wl-card-menu-btn";
    menuBtn.textContent = "⋮";
    menuBtn.title = "Status, dates & more";
    menuBtn.setAttribute("aria-label", "Title options: " + (item.title || item.key));
    menuBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (wlMenu && wlMenu.classList.contains("open") && wlMenuKey === item.key) {
        closeWlMenu();
      } else {
        openWlMenu(menuBtn, item);
      }
    });
    div.appendChild(menuBtn);
    div.addEventListener("click", function () { wlOpenItem(item); });
    ["pointerenter", "pointerdown"].forEach(function (ev) {
      div.addEventListener(ev, function () { wlPrefetchItem(item); }, { passive: true });
    });
    return div;
  }
  function wlPrefetchItem(item) {
    if (!item || !item.key) return;
    var m = /^(VDM|VDT)_(\d+)$/.exec(item.key);
    if (m && typeof window.vwPrefetchStreams === "function") {
      window.vwPrefetchStreams(m[1] === "VDM"
        ? { tmdbId: Number(m[2]), kind: "movie" }
        : { tmdbId: Number(m[2]), kind: "tv", season: 1, episode: 1 });
      return;
    }
    var aniId = item.aniId || (/^ANI_(\d+)$/.exec(item.key || "") || [])[1];
    if (aniId && typeof window.anikotoPrefetchById === "function") {
      window.anikotoPrefetchById(Number(aniId));
    }
  }
  var wlPrefetchTimer = 0;
  function scheduleWlIdlePrefetch() {
    clearTimeout(wlPrefetchTimer);
    wlPrefetchTimer = setTimeout(function () {
      if (!watchlistViewOpen || document.hidden) return;
      try {
        if (navigator.connection && navigator.connection.saveData) return;
      } catch (_) {}
      var list = typeof window.vwlGet === "function" ? window.vwlGet() : [];
      var byKey = Object.create(null);
      for (var i = 0; i < list.length; i++) if (list[i] && list[i].key) byKey[list[i].key] = list[i];
      var picks = [], seen = Object.create(null);
      function addPick(key) {
        if (!key || seen[key]) return;
        seen[key] = 1;
        picks.push(byKey[key] || { key: key });
      }
      // Continue-watching cards sit above the grid and are the likeliest click.
      var cw = (typeof getCW === "function" ? getCW() : []).filter(function (e) { return e && !e.live && e.mov; });
      if (cw.length) addPick(cw[0].mov);
      // First visible grid video + anime cards, capped at two video resolves
      // so the sidecar's two capture slots are not flooded.
      var videoN = 0, animeN = 0;
      var cards = document.querySelectorAll("#movieList .movie-item, #movieList .al-row");
      for (var j = 0; j < cards.length && (videoN < 2 || !animeN); j++) {
        var c = cards[j];
        if (c.offsetParent === null) continue;
        var r = c.getBoundingClientRect();
        if (r.bottom < -200 || r.top > (window.innerHeight || 900) + 200) continue;
        if (c.dataset.movie && /^(VDM|VDT)_\d+$/.test(c.dataset.movie)) {
          if (videoN < 2) { addPick(c.dataset.movie); videoN++; }
        } else if (c.dataset.aniId && !animeN) {
          addPick("ANI_" + c.dataset.aniId); animeN++;
        }
      }
      // Fallback when the watchlist has not rendered cards yet.
      if (!picks.length) {
        for (var k = 0; k < list.length; k++) {
          var it = list[k];
          if (!it || !it.key || !it.image) continue;
          if (addPick(it.key), picks.length >= 2) break;
        }
      }
      // Keep one anime warm too when a real entry exists.
      if (!animeN) {
        for (var a = 0; a < list.length; a++) {
          var ai = list[a];
          if (ai && ai.image && (ai.aniId || /^ANI_\d+$/.test(ai.key || ""))) {
            addPick(ai.key || ("ANI_" + ai.aniId));
            break;
          }
        }
      }
      for (var p = 0; p < picks.length; p++) wlPrefetchItem(picks[p]);
    }, 900);
  }

  var wlSearchQ = "";
  var wlHeroIdx = 0;
  var wlGenreSel = new Set();
  var wlBackfilling = false;

  function wlPhURI(title) {
    var t = String(title || "?");
    var h = 0;
    for (var i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) % 360;
    var letter = (t.replace(/^(the|a|an)\s+/i, "").charAt(0) || "?").toUpperCase();
    var svg = "<svg xmlns='http://www.w3.org/2000/svg' width='300' height='450'>"
      + "<defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'>"
      + "<stop offset='0' stop-color='hsl(" + h + ",26%,27%)'/>"
      + "<stop offset='1' stop-color='hsl(" + ((h + 40) % 360) + ",30%,15%)'/>"
      + "</linearGradient></defs><rect width='300' height='450' fill='url(#g)'/>"
      + "<text x='50%' y='56%' font-family='Kanit,Arial,sans-serif' font-size='150' font-weight='300' fill='rgba(255,255,255,.72)' text-anchor='middle'>" + letter + "</text></svg>";
    return "data:image/svg+xml," + encodeURIComponent(svg);
  }

  function wlHeroPhURI(title) {
    var t = String(title || "?");
    var h = 0;
    for (var i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) % 360;
    var letter = (t.replace(/^(the|a|an)\s+/i, "").charAt(0) || "?").toUpperCase();
    var svg = "<svg xmlns='http://www.w3.org/2000/svg' width='2400' height='320'>"
      + "<defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'>"
      + "<stop offset='0' stop-color='hsl(" + h + ",26%,27%)'/>"
      + "<stop offset='1' stop-color='hsl(" + ((h + 40) % 360) + ",30%,15%)'/>"
      + "</linearGradient></defs><rect width='2400' height='320' fill='url(#g)'/>"
      + "<text x='84%' y='72%' font-family='Kanit,Arial,sans-serif' font-size='210' font-weight='300' fill='rgba(255,255,255,.45)' text-anchor='middle'>"
      + letter + "</text></svg>";
    return "data:image/svg+xml," + encodeURIComponent(svg);
  }

  function wlFmtDate(s) {
    if (!s) return "";
    var d = new Date(s + "T12:00:00");
    if (isNaN(d.getTime())) return s;
    return d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  }

  function wlDatesLine(item) {
    var a = wlFmtDate(item.startedAt), b = wlFmtDate(item.completedAt);
    if (a && b) return a + " – " + b;
    if (a) return "Started " + a;
    if (b) return "Finished " + b;
    return "";
  }

  function wlStarsEl(rating) {
    var wrap = document.createElement("span");
    wrap.className = "wl-stars";
    wrap.setAttribute("aria-label", "Your rating: " + rating);
    var base = document.createElement("span");
    base.className = "wl-stars-base";
    base.textContent = "★★★★★";
    var fill = document.createElement("span");
    fill.className = "wl-stars-fill";
    fill.textContent = "★★★★★";
    fill.style.width = (Number(rating) / 5 * 100) + "%";
    wrap.appendChild(base);
    wrap.appendChild(fill);
    return wrap;
  }

  function wlOpenItem(item) {
    var aniId =
      item.aniId ||
      (item.key && item.key.indexOf("ANI_") === 0 ? item.key.slice(4) : null);
    if (aniId && typeof window.openAnikotoById === "function") {
      window.openAnikotoById(aniId);
    } else if (
      item.key &&
      /^VD[MT]_/.test(item.key) &&
      typeof window.openVidnestById === "function"
    ) {
      window.openVidnestById(item.key);
    } else if (
      item.key &&
      item.key.indexOf("IPTVCH_") === 0 &&
      typeof window.openIptvChannel === "function"
    ) {
      window.openIptvChannel(item.key);
    } else if (typeof window.viroPlay === "function") {
      window.viroPlay(item.cat, item.key);
    }
  }

  var wlGenreAttempted = new Set();
  function wlBackfillGenres(list) {
    if (wlBackfilling || typeof window.vwlSetGenres !== "function") return;
    var missing = list.filter(function (i) {
      return (!i.genres || !i.genres.length) && !wlGenreAttempted.has(i.key) &&
        (/^(VDM|VDT)_\d+$/.test(i.key || "") || /^ANI_\d+$/.test(i.key || ""));
    }).slice(0, 5);
    if (!missing.length) return;
    wlBackfilling = true;
    // Mark attempted up front: a lookup that finds no genres must never
    // be retried by the re-render this triggers (that loop froze the tab).
    missing.forEach(function (it) { wlGenreAttempted.add(it.key); });
    var changed = 0;
    Promise.all(missing.map(function (it) {
      var m = it.key.match(/^(VDM|VDT)_(\d+)$/);
      if (m && typeof window.vidnestTmdb === "function") {
        var p = (m[1] === "VDT" ? "/tv/" : "/movie/") + m[2];
        return Promise.resolve().then(function () { return window.vidnestTmdb(p, {}); }).then(function (d) {
          var gs = ((d && d.genres) || []).map(function (g) { return g.name; }).filter(Boolean);
          if (gs.length && window.vwlSetGenres(it.key, gs)) changed++;
        }).catch(function () {});
      }
      // Anime: snapshot genres via anikotoId → AniList id → catalog hit.
      if (typeof window.anikotoGetAniListId === "function" &&
          typeof window.anikotoFindByAniList === "function" &&
          (typeof window.anikotoIndexReady !== "function" || window.anikotoIndexReady())) {
        var anikotoId = it.key.slice(4);
        return Promise.resolve().then(function () { return window.anikotoGetAniListId(anikotoId); }).then(function (ali) {
          var hit = ali && window.anikotoFindByAniList(ali);
          var gs = (hit && hit.genres) || [];
          if (gs.length && window.vwlSetGenres(it.key, gs)) changed++;
        }).catch(function () {});
      }
      return Promise.resolve();
    })).then(function () {
      wlBackfilling = false;
      if (changed && watchlistViewOpen) renderWatchlistView();
    });
  }

  function wlFmtDur(s) {
    s = Math.round(Number(s) || 0);
    if (s < 60) return s + "s";
    if (s < 3600) return Math.floor(s / 60) + "m";
    var h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
    return h + "h" + (m ? " " + m + "m" : "");
  }

  function wlRenderStats(list, prefs) {
    var countEl = $("wlCount");
    if (countEl) countEl.textContent = list.length + (list.length === 1 ? " title" : " titles");
    var statsEl = $("wlStats");
    if (statsEl) {
      var watching = list.filter(function (i) { return i.status === "watching"; }).length;
      var watched = list.filter(function (i) { return i.status === "watched"; }).length;
      var rated = list.filter(function (i) { return i.rating > 0; });
      var avg = rated.length ? (rated.reduce(function (a, i) { return a + i.rating; }, 0) / rated.length) : 0;
      var top = rated.slice().sort(function (a, b) { return b.rating - a.rating; })[0];
      var most = list.slice().sort(function (a, b) { return (b.watched_s || 0) - (a.watched_s || 0); })[0];
      var ICO = {
        total: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:5px;opacity:.75"><path d="M6 3h12v18l-6-4-6 4z"/></svg>',
        watching: '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" style="vertical-align:-2px;margin-right:5px;opacity:.75"><path d="M7 4l13 8-13 8z"/></svg>',
        watched: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:5px;opacity:.75"><path d="M4 12.5l5 5L20 6.5"/></svg>',
        star: '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" style="vertical-align:-2px;margin-right:5px;opacity:.75"><path d="M12 2l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.3 5.9 20.6l1.4-6.8L2.2 9.1l6.9-.8z"/></svg>',
        clock: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" style="vertical-align:-2px;margin-right:5px;opacity:.75"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
        spark: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:5px;opacity:.8"><path d="M12 3l1.7 4.7L18 9.5l-4.3 1.8L12 16l-1.7-4.7L6 9.5l4.3-1.8L12 3z"/><path d="M18.5 15l.8 2.1 2.2.9-2.2.9-.8 2.1-.8-2.1-2.2-.9 2.2-.9.8-2.1z"/></svg>',
        genre: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:5px;opacity:.75"><path d="M4 5h10l6 7-6 7H4z"/><circle cx="8" cy="12" r="1.2"/></svg>',
      };
      var byWatched = list.slice().sort(function (a, b) { return (b.watched_s || 0) - (a.watched_s || 0); });
      var byHi = rated.slice().sort(function (a, b) { return b.rating - a.rating; });
      var byLo = rated.slice().sort(function (a, b) { return a.rating - b.rating; });
      var byFin = list.filter(function (i) { return i.completedAt; })
        .sort(function (a, b) { return String(b.completedAt).localeCompare(String(a.completedAt)); });
      var watchingItems = list.filter(function (i) { return i.status === "watching"; });
      var planningCount = list.filter(function (i) { return !i.status || i.status === "planning"; }).length;
      var slides = [];
      function addSlide(cat, item, metric, icon) { if (item) slides.push({ cat: cat, item: item, metric: metric, icon: icon }); }
      // Monthly Wrapped-style recap: recalculates automatically on each visit
      // so the hero reflects the current month and the user's current list.
      var nowD = new Date();
      var monthName = nowD.toLocaleDateString([], { month: "long", year: "numeric" });
      var monthStart = new Date(nowD.getFullYear(), nowD.getMonth(), 1).getTime();
      var touchedMonth = list.filter(function (i) {
        var t = Number(i.updatedAt || 0);
        if (i.completedAt) {
          var cd = Date.parse(String(i.completedAt).length <= 10 ? i.completedAt + "T12:00:00" : i.completedAt);
          if (isFinite(cd) && cd > t) t = cd;
        }
        return t >= monthStart;
      }).length;
      var watchedTotalS = list.reduce(function (a, i) { return a + (Number(i.watched_s) || 0); }, 0);
      var catCounts = { Anime: 0, Movies: 0, "TV Shows": 0 };
      var genreCounts = Object.create(null);
      list.forEach(function (i) {
        catCounts[wlBucket(i)] = (catCounts[wlBucket(i)] || 0) + 1;
        (i.genres || []).forEach(function (g) {
          if (!g) return;
          genreCounts[g] = (genreCounts[g] || 0) + 1;
        });
      });
      var catTop = Object.keys(catCounts).sort(function (a, b) { return catCounts[b] - catCounts[a]; })[0];
      var catShare = list.length && catTop ? Math.round(catCounts[catTop] / list.length * 100) : 0;
      var genreTop = Object.keys(genreCounts).sort(function (a, b) { return genreCounts[b] - genreCounts[a]; })[0];
      var finishPct = list.length ? Math.round(watched / list.length * 100) : 0;
      slides.push({
        cat: monthName + " Wrapped", item: null, icon: ICO.spark,
        title: genreTop ? ("You are in your " + genreTop + " era") : "Your monthly watchlist recap",
        metric: touchedMonth + " title" + (touchedMonth === 1 ? "" : "s") + " updated this month" +
          (watchedTotalS > 0 ? " · " + wlFmtDur(watchedTotalS) + " watched overall" : ""),
      });
      if (genreTop) {
        slides.push({
          cat: "Your top genre", item: null, icon: ICO.genre,
          title: genreTop,
          metric: genreCounts[genreTop] + " title" + (genreCounts[genreTop] === 1 ? "" : "s") + " in your watchlist · your comfort zone",
        });
      }
      if (catTop && list.length) {
        slides.push({
          cat: "Your watchlist mix", item: null, icon: ICO.total,
          title: catTop + " · " + catShare + "%",
          metric: catCounts.Anime + " anime · " + catCounts.Movies + " movies · " + catCounts["TV Shows"] + " TV shows",
        });
      }
      slides.push({
        cat: "Completion score", item: null, icon: ICO.watched,
        title: finishPct + "% finished",
        metric: watched + " watched · " + watching + " watching · " + planningCount + " to watch" +
          (rated.length ? " · " + avg.toFixed(1) + " avg rating" : ""),
      });
      addSlide("Most watched", byWatched[0] && byWatched[0].watched_s > 0 ? byWatched[0] : null,
        byWatched[0] ? wlFmtDur(byWatched[0].watched_s) + " watched" : "", ICO.clock);
      addSlide("Highest rated", byHi[0], byHi[0] ? byHi[0].rating.toFixed(1) + " / 5 · your rating" : "", ICO.star);
      addSlide("Recently finished", byFin[0], byFin[0] ? "Finished " + wlFmtDate(byFin[0].completedAt) : "", ICO.watched);
      addSlide("Watching now", watchingItems[0],
        watchingItems[0] ? wlFmtDur(watchingItems[0].watched_s || 0) + " watched so far" : "", ICO.watching);
      statsEl.innerHTML = "";
      statsEl.classList.add("wl-hero");
      var track = document.createElement("div");
      track.className = "wl-hero-track";
      slides.forEach(function (s) {
        var slide = document.createElement("button");
        slide.type = "button";
        slide.className = "wl-hero-slide" + (s.item ? "" : " is-stats");
        if (s.item) {
          ["pointerenter", "pointerdown"].forEach(function (ev) {
            slide.addEventListener(ev, function () { wlPrefetchItem(s.item); }, { passive: true });
          });
        }
        var bgItem = s.item || byHi[0] || byWatched[0];
        if (bgItem) {
          var bg = document.createElement("img");
          bg.className = "wl-hero-img";
          bg.src = bgItem.image || wlHeroPhURI(cwDisplayTitle(bgItem));
          bg.alt = "";
          bg.loading = "lazy";
          bg.addEventListener("error", function () { bg.src = wlHeroPhURI(cwDisplayTitle(bgItem)); });
          slide.appendChild(bg);
        }
        var grad = document.createElement("div");
        grad.className = "wl-hero-grad";
        slide.appendChild(grad);
        var body = document.createElement("div");
        body.className = "wl-hero-body";
        var chip = document.createElement("div");
        chip.className = "wl-hero-chip";
        chip.innerHTML = (s.icon || "") + s.cat;
        body.appendChild(chip);
        var ht = document.createElement("div");
        ht.className = "wl-hero-title";
        ht.textContent = s.title || (s.item ? cwDisplayTitle(s.item) : "");
        body.appendChild(ht);
        if (s.metric) {
          var hm = document.createElement("div");
          hm.className = "wl-hero-metric";
          hm.textContent = s.metric;
          body.appendChild(hm);
        }
        slide.appendChild(body);
        if (s.item) {
          (function (it) {
            slide.addEventListener("click", function () { wlOpenItem(it); });
          })(s.item);
        }
        track.appendChild(slide);
      });
      statsEl.appendChild(track);
      if (slides.length > 1) {
        var mkArrow = function (dir, label) {
          var b = document.createElement("button");
          b.type = "button";
          b.className = "wl-hero-arrow wl-hero-arrow-" + dir;
          b.textContent = dir === "prev" ? "‹" : "›";
          b.setAttribute("aria-label", label);
          b.addEventListener("click", function (e) {
            e.stopPropagation();
            track.scrollBy({ left: (dir === "next" ? 1 : -1) * track.clientWidth, behavior: "smooth" });
          });
          return b;
        };
        statsEl.appendChild(mkArrow("prev", "Previous highlight"));
        statsEl.appendChild(mkArrow("next", "Next highlight"));
        var dots = document.createElement("div");
        dots.className = "wl-hero-dots";
        slides.forEach(function (_, i) {
          var d = document.createElement("button");
          d.type = "button";
          d.className = "wl-hero-dot";
          d.setAttribute("aria-label", "Highlight " + (i + 1) + ": " + slides[i].cat);
          (function (idx) {
            d.addEventListener("click", function (e) {
              e.stopPropagation();
              track.scrollTo({ left: idx * track.clientWidth, behavior: "smooth" });
            });
          })(i);
          dots.appendChild(d);
        });
        statsEl.appendChild(dots);
        var syncDots = function () {
          var idx = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
          wlHeroIdx = idx;
          dots.querySelectorAll(".wl-hero-dot").forEach(function (d, i) {
            d.classList.toggle("active", i === idx);
          });
        };
        track.addEventListener("scroll", function () { requestAnimationFrame(syncDots); }, { passive: true });
        requestAnimationFrame(function () {
          track.scrollLeft = Math.min(wlHeroIdx, slides.length - 1) * track.clientWidth;
          syncDots();
        });
      }
    }
    var tabs = $("wlTabs");
    if (tabs) {
      var counts = { all: list.length, watching: 0, planning: 0, watched: 0 };
      list.forEach(function (i) {
        var s = i.status || "planning";
        if (counts[s] != null) counts[s]++;
      });
      tabs.querySelectorAll("[data-show]").forEach(function (btn) {
        var k = btn.dataset.show;
        btn.classList.toggle("active", (prefs.show || "all") === k);
        var lbl = btn.querySelector(".wl-tab-n");
        if (lbl) lbl.textContent = counts[k] || 0;
      });
    }
    var gwrap = $("wlGenres");
    if (gwrap) {
      var counts2 = {};
      list.forEach(function (i) {
        (i.genres || []).forEach(function (g) { counts2[g] = (counts2[g] || 0) + 1; });
      });
      var names = Object.keys(counts2).sort(function (a, b) { return counts2[b] - counts2[a]; });
      gwrap.innerHTML = "";
      if (names.length) {
        names.slice(0, 24).forEach(function (g) {
          var chip = document.createElement("button");
          chip.type = "button";
          chip.className = "wl-genre-chip" + (wlGenreSel.has(g) ? " active" : "");
          chip.textContent = g + " " + counts2[g];
          chip.addEventListener("click", function () {
            if (wlGenreSel.has(g)) wlGenreSel.delete(g); else wlGenreSel.add(g);
            renderWatchlistView();
          });
          gwrap.appendChild(chip);
        });
      }
    }
    var gb = $("wlViewGrid"), lb = $("wlViewList");
    if (gb && lb) {
      gb.classList.toggle("active", prefs.view !== "list");
      lb.classList.toggle("active", prefs.view === "list");
    }
    var sr = $("wlSizeRange");
    if (sr && document.activeElement !== sr) {
      sr.value = String(Math.max(120, Math.min(280, Number(prefs.cardSize) || 200)));
      var sv = $("wlSizeVal");
      if (sv) sv.textContent = Math.round(Number(sr.value) / 200 * 100) + "%";
    }
  }

  function wlRenderContinueWatching(ml) {
    var cw = (typeof getCW === "function" ? getCW() : []).filter(function (e) { return e && !e.live; }).slice(0, 6);
    if (!cw.length) return;
    var head = document.createElement("div");
    head.className = "wl-group-header";
    var headTitle = document.createElement("span");
    headTitle.textContent = "Continue Watching";
    head.appendChild(headTitle);
    var seeAll = document.createElement("button");
    seeAll.type = "button";
    seeAll.className = "wl-seeall";
    seeAll.textContent = "See all →";
    seeAll.addEventListener("click", function () {
      var rail = ml.querySelector(".wl-cw-rail");
      if (rail) rail.scrollBy({ left: 640, behavior: "smooth" });
    });
    head.appendChild(seeAll);
    ml.appendChild(head);
    var rail = document.createElement("div");
    rail.className = "wl-cw-rail";
    cw.forEach(function (it) {
      var card = document.createElement("button");
      card.type = "button";
      card.className = "wl-cw-card";
      var img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      img.addEventListener("error", function () {
        if (!img.dataset.ph) { img.dataset.ph = "1"; img.src = wlPhURI(it.title || it.mov); }
      });
      img.src = it.image || wlPhURI(it.title || it.mov);
      card.appendChild(img);
      var grad = document.createElement("div");
      grad.className = "wl-cw-grad";
      card.appendChild(grad);
      var meta = document.createElement("div");
      meta.className = "wl-cw-meta";
      var tt = document.createElement("div");
      tt.className = "wl-cw-title";
      tt.textContent = cwDisplayTitle(it);
      meta.appendChild(tt);
      var sub = document.createElement("div");
      sub.className = "wl-cw-sub";
      var bits = [];
      if (it.seasonLabel) bits.push(it.seasonLabel);
      if (it.total > 1) bits.push("EP " + ((it.ep || 0) + 1));
      if (it.dur_s > 0 && it.pos_s != null) bits.push(wlFmtDur(Math.max(0, it.dur_s - it.pos_s)) + " left");
      if (!bits.length) bits.push(it.cat === "anime" ? "Anime" : it.cat === "shows" ? "TV" : "Movie");
      sub.textContent = bits.join(" · ");
      meta.appendChild(sub);
      if (it.dur_s > 0 && it.pos_s != null) {
        var bar = document.createElement("div");
        bar.className = "wl-cw-bar";
        var fill = document.createElement("i");
        fill.style.width = Math.min(100, Math.round(it.pos_s / it.dur_s * 100)) + "%";
        bar.appendChild(fill);
        meta.appendChild(bar);
      }
      card.appendChild(meta);
      ["pointerenter", "pointerdown"].forEach(function (ev) {
        card.addEventListener(ev, function () { wlPrefetchItem({ key: it.mov }); }, { passive: true });
      });
      card.addEventListener("click", function () {
        if (typeof window.viroResume === "function") {
          window.viroResume(it.cat, it.mov, it.season, it.ep, it.dubbed);
        }
      });
      rail.appendChild(card);
    });
    ml.appendChild(rail);
  }

  function buildWlRow(item) {
    var row = document.createElement("div");
    row.className = "al-row";
    if (item.aniId != null) row.dataset.aniId = String(item.aniId);
    else { row.dataset.movie = item.key; row.dataset.cat = item.cat; }
    var img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", function () {
      if (!img.dataset.ph) { img.dataset.ph = "1"; img.src = wlPhURI(item.title || item.key); }
    });
    img.src = item.image || wlPhURI(item.title || item.key);
    row.appendChild(img);
    var info = document.createElement("div");
    info.className = "al-row-info";
    var t = document.createElement("p");
    t.className = "al-row-title";
    t.textContent = cwDisplayTitle(item);
    info.appendChild(t);
    var bits = [wlStatusLabel(item.status || "planning")];
    var dl = wlDatesLine(item);
    if (dl) bits.push(dl);
    if (item.progress && item.progress.ep) bits.push("EP " + item.progress.ep);
    if (item.genres && item.genres.length) bits.push(item.genres.slice(0, 3).join(" · "));
    var sub = document.createElement("span");
    sub.className = "al-row-sub";
    sub.textContent = bits.join(" · ");
    info.appendChild(sub);
    row.appendChild(info);
    if (item.rating > 0) row.appendChild(wlStarsEl(item.rating));
    var rate = document.createElement("span");
    rate.className = "al-row-rating";
    rate.textContent = item.rating > 0 ? Number(item.rating).toFixed(1) : "";
    row.appendChild(rate);
    row.addEventListener("click", function () { wlOpenItem(item); });
    ["pointerenter", "pointerdown"].forEach(function (ev) {
      row.addEventListener(ev, function () { wlPrefetchItem(item); }, { passive: true });
    });
    return row;
  }

  function renderWatchlistView() {
    var ml = $("movieList");
    if (!ml) return;
    var prefs = getWlPrefs();
    var list = typeof window.vwlGet === "function" ? window.vwlGet() : [];
    var cardSize = Math.max(120, Math.min(280, Number(prefs.cardSize) || 200));
    ml.classList.add("wl-sized");
    ml.style.setProperty("--wl-card", cardSize + "px");
    $("wlToolbar")?.classList.toggle("wl-empty", !list.length);
    wlRenderStats(list, prefs);
    ml.innerHTML = "";
    if (!list.length) {
      ml.innerHTML =
        '<div class="wl-start"><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M6 3h12v18l-6-4-6 4z"/></svg>' +
        '<h3>Save something for later</h3><p>Use + on a poster to add it to your watchlist.</p>' +
        '<button type="button" class="btn-primary">Browse movies &amp; series</button></div>';
      ml.querySelector(".wl-start button").onclick = () => document.querySelector('.rail-item[data-cat="movies"]')?.click();
      return;
    }
    var filtered = filterWlList(list, prefs.show);
    filtered = hideShadowed(filtered);
    if (wlSearchQ) {
      var q = wlSearchQ.toLowerCase();
      filtered = filtered.filter(function (i) {
        return (i.title || i.key || "").toLowerCase().indexOf(q) !== -1;
      });
    }
    if (wlGenreSel.size) {
      filtered = filtered.filter(function (i) {
        var g = i.genres || [];
        var ok = true;
        wlGenreSel.forEach(function (x) { if (g.indexOf(x) === -1) ok = false; });
        return ok;
      });
    }
    scheduleWlIdlePrefetch();
    wlBackfillGenres(list);
    var defaultView = prefs.show === "all" && !wlSearchQ && !wlGenreSel.size;
    if (defaultView) wlRenderContinueWatching(ml);
    if (!filtered.length) {
      ml.innerHTML =
        '<p style="grid-column:1/-1;text-align:center;padding:40px 0;opacity:.55;">' +
        "Nothing matches those filters yet.</p>";
      return;
    }
    if (prefs.view === "list") {
      var wrap = document.createElement("div");
      wrap.className = "al-list wl-list";
      sortWlList(filtered, prefs.sort).forEach(function (item) {
        wrap.appendChild(buildWlRow(item));
      });
      ml.appendChild(wrap);
    } else if (!prefs.group) {
      sortWlList(filtered, prefs.sort).forEach(function (item) {
        ml.appendChild(buildWlCard(item));
      });
    } else {
      var groups = { Movies: [], "TV Shows": [], Anime: [] };
      filtered.forEach(function (item) {
        groups[wlBucket(item)].push(item);
      });
      ["Movies", "TV Shows", "Anime"].forEach(function (name) {
        if (!groups[name].length) return;
        var head = document.createElement("div");
        head.className = "wl-group-header";
        head.textContent = name + " (" + groups[name].length + ")";
        ml.appendChild(head);
        sortWlList(groups[name], prefs.sort).forEach(function (item) {
          ml.appendChild(buildWlCard(item));
        });
      });
    }
  }

  /* ── Watchlist toolbar (header/stats/tabs/search/genres/sort/view) ── */
  function ensureWlToolbar() {
    if ($("wlToolbar")) return;
    var wrapper = $("movieListWrapper");
    if (!wrapper) return;

    var bar = document.createElement("div");
    bar.id = "wlToolbar";
    bar.className = "wl-toolbar wl-toolbar-v2";

    var head = document.createElement("div");
    head.className = "wl-head";
    var titleBox = document.createElement("div");
    var h = document.createElement("h2");
    h.className = "wl-title";
    h.textContent = "My Watchlist";
    var count = document.createElement("div");
    count.className = "wl-count";
    count.id = "wlCount";
    titleBox.appendChild(h);
    titleBox.appendChild(count);

    var actions = document.createElement("div");
    actions.className = "wl-head-actions";
    var searchWrap = document.createElement("div");
    searchWrap.className = "wl-search-wrap";
    var search = document.createElement("input");
    search.id = "wlSearch";
    search.type = "text";
    search.className = "wl-search";
    search.placeholder = "Search your watchlist…";
    search.setAttribute("aria-label", "Search your watchlist");
    search.autocomplete = "off";
    var clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "wl-search-clear";
    clearBtn.title = "Clear search";
    clearBtn.setAttribute("aria-label", "Clear search");
    clearBtn.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/></svg>';
    clearBtn.addEventListener("click", function () {
      search.value = "";
      wlSearchQ = "";
      searchWrap.classList.remove("has-value");
      renderWatchlistView();
      search.focus();
    });
    search.addEventListener("input", function () {
      wlSearchQ = search.value.trim().toLowerCase();
      searchWrap.classList.toggle("has-value", !!search.value);
      renderWatchlistView();
    });
    searchWrap.appendChild(search);
    searchWrap.appendChild(clearBtn);
    var viewBox = document.createElement("div");
    viewBox.className = "wl-view-toggle";
    var gridBtn = document.createElement("button");
    gridBtn.type = "button";
    gridBtn.id = "wlViewGrid";
    gridBtn.className = "wl-view-btn";
    gridBtn.title = "Grid view";
    gridBtn.setAttribute("aria-label", "Grid view");
    gridBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/></svg>';
    var listBtn = document.createElement("button");
    listBtn.type = "button";
    listBtn.id = "wlViewList";
    listBtn.className = "wl-view-btn";
    listBtn.title = "List view";
    listBtn.setAttribute("aria-label", "List view");
    listBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></svg>';
    gridBtn.addEventListener("click", function () {
      var p = getWlPrefs(); p.view = "grid"; saveWlPrefs(p); renderWatchlistView();
    });
    listBtn.addEventListener("click", function () {
      var p = getWlPrefs(); p.view = "list"; saveWlPrefs(p); renderWatchlistView();
    });
    viewBox.appendChild(gridBtn);
    viewBox.appendChild(listBtn);
    actions.appendChild(searchWrap);
    actions.appendChild(viewBox);
    head.appendChild(titleBox);
    head.appendChild(actions);

    var stats = document.createElement("div");
    stats.id = "wlStats";
    stats.className = "wl-stats wl-hero";

    var tabs = document.createElement("div");
    tabs.id = "wlTabs";
    tabs.className = "wl-tabs";
    [["all", "All"], ["watching", "Watching"], ["planning", "To Watch"], ["watched", "Watched"]].forEach(function (pair) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "wl-tab";
      b.dataset.show = pair[0];
      b.innerHTML = pair[1] + ' <span class="wl-tab-n">0</span>';
      b.addEventListener("click", function () {
        var p = getWlPrefs();
        p.show = pair[0];
        saveWlPrefs(p);
        renderWatchlistView();
      });
      tabs.appendChild(b);
    });

    var controls = document.createElement("div");
    controls.className = "wl-controls-row";
    var genres = document.createElement("div");
    genres.id = "wlGenres";
    genres.className = "wl-genres";
    var sortLabel = document.createElement("label");
    sortLabel.className = "wl-sort-label";
    sortLabel.appendChild(document.createTextNode("Sort "));
    var sortSelect = document.createElement("select");
    sortSelect.id = "wlSortSelect";
    [
      ["recent", "Recently added"],
      ["status", "Watching first"],
      ["az", "Title A → Z"],
      ["za", "Title Z → A"],
      ["rating", "My rating"],
      ["finished", "Finished date"],
      ["watchedtime", "Most watched"],
    ].forEach(function (pair) {
      var o = document.createElement("option");
      o.value = pair[0];
      o.textContent = pair[1];
      sortSelect.appendChild(o);
    });
    sortLabel.appendChild(sortSelect);
    var sizeLabel = document.createElement("label");
    sizeLabel.className = "wl-size-label";
    sizeLabel.appendChild(document.createTextNode("Size "));
    var sizeRange = document.createElement("input");
    sizeRange.type = "range";
    sizeRange.id = "wlSizeRange";
    sizeRange.className = "wl-size-range";
    sizeRange.min = "120";
    sizeRange.max = "280";
    sizeRange.step = "5";
    sizeRange.setAttribute("aria-label", "Poster size");
    sizeRange.title = "Poster size";
    sizeLabel.appendChild(sizeRange);
    var sizeVal = document.createElement("span");
    sizeVal.id = "wlSizeVal";
    sizeVal.className = "wl-size-val";
    sizeVal.textContent = "100%";
    sizeLabel.appendChild(sizeVal);
    var groupLabel = document.createElement("label");
    groupLabel.className = "wl-group-check";
    var groupCheck = document.createElement("input");
    groupCheck.type = "checkbox";
    groupCheck.id = "wlGroupCheck";
    groupLabel.appendChild(groupCheck);
    groupLabel.appendChild(document.createTextNode("Group by type"));
    var toolsWrap = document.createElement("div");
    toolsWrap.className = "wl-controls-tools";
    toolsWrap.appendChild(sortLabel);
    toolsWrap.appendChild(sizeLabel);
    toolsWrap.appendChild(groupLabel);
    controls.appendChild(genres);
    controls.appendChild(toolsWrap);

    bar.appendChild(head);
    bar.appendChild(stats);
    bar.appendChild(tabs);
    bar.appendChild(controls);
    wrapper.insertAdjacentElement("beforebegin", bar);

    var prefs = getWlPrefs();
    sortSelect.value = prefs.sort;
    sizeRange.value = String(Math.max(120, Math.min(280, Number(prefs.cardSize) || 200)));
    sizeVal.textContent = Math.round(Number(sizeRange.value) / 200 * 100) + "%";
    groupCheck.checked = !!prefs.group;
    sizeRange.addEventListener("input", function () {
      sizeVal.textContent = Math.round(Number(sizeRange.value) / 200 * 100) + "%";
      var p = getWlPrefs();
      p.cardSize = Number(sizeRange.value);
      saveWlPrefs(p);
      var mlEl = $("movieList");
      if (mlEl) {
        mlEl.classList.add("wl-sized");
        mlEl.style.setProperty("--wl-card", sizeRange.value + "px");
      }
    });
    sortSelect.addEventListener("change", function () {
      var p = getWlPrefs();
      p.sort = sortSelect.value;
      saveWlPrefs(p);
      renderWatchlistView();
    });
    groupCheck.addEventListener("change", function () {
      var p = getWlPrefs();
      p.group = groupCheck.checked;
      saveWlPrefs(p);
      renderWatchlistView();
    });
  }


  function showWlToolbar() {
    ensureWlToolbar();
    var bar = $("wlToolbar");
    if (bar) bar.style.display = "flex";
  }
  function hideWlToolbar() {
    var bar = $("wlToolbar");
    if (bar) {
      bar.style.display = "none";
      var panel = $("wlSortPanel");
      if (panel) panel.classList.remove("wl-sort-open");
    }
  }

  function showWatchlist() {
    // The anime library page renders above #movieList; hide it or the
    // watchlist stays buried under it until a reload.
    if (window.animelibHide) window.animelibHide();
    var hero = $("hero"),
      wrapper = $("movieListWrapper"),
      nav = $("categoryNavBar");
    if (hero) hero.style.display = "none";
    if (nav) nav.style.display = "none";
    if (wrapper) wrapper.style.display = "block";
    window._vwlCurrentCat = null; // keeps the Anikoto section hidden
    showWlToolbar();
    renderWatchlistView();
    window.setRailActive("watchlist");
    watchlistViewOpen = true;
  }

  /* ── Continue watching (rail) ───────────────────────────────────── */
  function getCW() {
    try {
      return JSON.parse(localStorage.getItem("vw_continue") || "[]");
    } catch (_) {
      return [];
    }
  }

  // How many entries the rail shows — user-set in Settings (sidebar.js)
  function cwLimit() {
    var n = parseInt(localStorage.getItem("vw_cw_count") || "3", 10);
    return n >= 1 ? n : 3;
  }

  // Display title for a CW entry: stored title wins unless it's a raw key
  // (VDM_2330 saved when playback started title-less via deeplink/search).
  // Falls back to injected mediaData, then a one-shot TMDB patch (below).
  var cwPatching = false;
  function cwDisplayTitle(it) {
    var t = it.title || "";
    if (t && !/^(VDM_|VDT_|ANI_)/.test(t)) return t;
    var md = window.mediaData || {};
    var info = (md.movies && md.movies[it.mov]) || (md.shows && md.shows[it.mov]) || (md.anime && md.anime[it.mov]);
    if (info && info.title) return info.title;
    return t || it.mov;
  }

  function cwPatchTitles(list) {
    if (cwPatching || typeof window.vidnestTmdb !== "function") return;
    var pending = list.filter(function (it) {
      return it && it.mov && /^(VDM_|VDT_)/.test(it.mov) &&
        (!it.title || /^(VDM_|VDT_|ANI_)/.test(it.title)) &&
        cwDisplayTitle(it) === it.mov;
    });
    if (!pending.length) return;
    cwPatching = true;
    Promise.all(pending.map(function (it) {
      var m = String(it.mov).match(/^(VDM|VDT)_(\d+)$/);
      if (!m) return Promise.resolve();
      var path = (m[1] === "VDT" ? "/tv/" : "/movie/") + m[2];
      return Promise.resolve(window.vidnestTmdb(path, {})).then(function (d) {
        var title = d && (d.title || d.name);
        if (!title) return;
        try {
          var cur = getCW();
          var changed = false;
          cur.forEach(function (e) {
            if (e && e.mov === it.mov && (!e.title || /^(VDM_|VDT_|ANI_)/.test(e.title))) {
              e.title = title;
              changed = true;
            }
          });
          if (changed) localStorage.setItem("vw_continue", JSON.stringify(cur.slice(0, 100)));
        } catch (_) {}
      }).catch(function () {});
    })).then(function () {
      cwPatching = false;
      renderCW();
    }, function () { cwPatching = false; });
  }

  function renderCW() {
    var wrap = $("railCw"),
      holder = $("railCwItems");
    if (!wrap || !holder) return;
    var list = getCW();
    if (!list.length) {
      wrap.style.display = "none";
      return;
    }
    wrap.style.display = "";
    holder.innerHTML = "";
    list.slice(0, cwLimit()).forEach(function (it) {
      var row = document.createElement("div");
      row.className = "cw-row";

      var btn = document.createElement("button");
      btn.className = "cw-item";
      btn.type = "button";

      var metaBits = [];
      if (it.seasonLabel) metaBits.push(it.seasonLabel);
      metaBits.push(it.live ? "LIVE" : it.total > 1 ? "E" + ((it.ep || 0) + 1) : "Movie");
      var meta = metaBits.join(" · ");
      btn.title = cwDisplayTitle(it) + " — " + meta;

      var thumb = document.createElement("span");
      thumb.className = "cw-thumb";
      var img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      img.onerror = function () {
        img.style.display = "none";
      };
      // Old saves point at pitsport.xyz/favicon.ico, which no longer resolves
      if (it.image && it.image.indexOf("pitsport.xyz/favicon") !== -1) {
        it.image = window.shows?.PITSORT?.image || "";
      }
      if (it.image) img.src = it.image;
      else img.style.display = "none";
      var bar = document.createElement("i");
      bar.style.width =
        (it.total > 1
          ? Math.min(100, Math.round((((it.ep || 0) + 1) / it.total) * 100))
          : 100) + "%";
      thumb.appendChild(img);
      thumb.appendChild(bar);

      var text = document.createElement("span");
      text.className = "cw-text";
      var t = document.createElement("span");
      t.className = "t";
      t.textContent = cwDisplayTitle(it);
      var m = document.createElement("span");
      m.className = "m";
      m.textContent = meta;
      text.appendChild(t);
      text.appendChild(m);

      btn.appendChild(thumb);
      btn.appendChild(text);
      btn.addEventListener("click", function () {
        if (typeof window.viroResume === "function") {
          window.viroResume(it.cat, it.mov, it.season, it.ep, it.dubbed);
        }
      });
      row.appendChild(btn);

      // Slick add-to-watchlist toggle — skips live IPTV channels
      if (!it.live && it.mov) {
        var wl = document.createElement("button");
        wl.type = "button";
        wl.className = "cw-wl";
        wl.setAttribute("aria-label", "Watchlist");
        var inList =
          typeof window.vwlHas === "function" && window.vwlHas(it.mov);
        wl.classList.toggle("vwl-checked", inList);
        wl.innerHTML =
          window.vwlIcons
            ? inList ? window.vwlIcons.check : window.vwlIcons.plus
            : inList ? "✓" : "+";
        wl.title = inList ? "In watchlist" : "Add to watchlist";
        wl.addEventListener("click", function (e) {
          e.stopPropagation();
          if (typeof window.vwlToggle !== "function") return;
          var item = {
            key: it.mov,
            cat: it.cat,
            title: cwDisplayTitle(it),
            image: it.image || "",
          };
          if (it.mov.indexOf("ANI_") === 0) item.aniId = Number(it.mov.slice(4));
          var added = window.vwlToggle(item);
          wl.classList.toggle("vwl-checked", added);
          wl.innerHTML = window.vwlIcons
            ? added ? window.vwlIcons.check : window.vwlIcons.plus
            : added ? "✓" : "+";
          wl.title = added ? "In watchlist" : "Add to watchlist";
        });
        row.appendChild(wl);
      }

      holder.appendChild(row);
    });
    cwPatchTitles(list);
  }

  /* Bottom PitSport marquee retired — #vwLivePanel (below) replaces it. */

  function renderSports() {
    var strip = $("sportsStrip");
    if (strip) {
      strip.innerHTML = "";
      strip.style.display = "none";
    }
    renderLivePanel();
  }

  /* ── Home live/upcoming panel (#vwLivePanel, top of home) ───────
     One collapsible place replacing the retired bottom PitSport pill
     and Airing soon marquee. Data: pitsportEvents/shows.PITSORT
     (pitsport-live.js) + vwAiringItems (airing.js). */
  var LP_KEY = "vw_live_panel_open";
  var livePanel = null, lpBar = null, lpBody = null, lpOpen = false;
  try { lpOpen = localStorage.getItem(LP_KEY) === "1"; } catch (_) {}

  function lpEl(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function lpWhen(ts) {
    if (!ts) return { label: "just aired", isNew: true };
    var diff = ts * 1000 - Date.now();
    if (diff <= 0) return { label: "just aired", isNew: true };
    if (diff < 3600e3) return { label: "in " + Math.max(1, Math.round(diff / 60000)) + "m", isNew: false };
    if (diff < 86400e3) return { label: "in " + Math.round(diff / 3600e3) + "h", isNew: false };
    return { label: "In " + Math.round(diff / 86400e3) + "d", isNew: false };
  }
  var LP_DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var LP_MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function lpDate(ts) {
    if (!ts) return "";
    var d = new Date(ts * 1000);
    var h = d.getHours(), m = d.getMinutes();
    var mm = m < 10 ? "0" + m : String(m);
    var us = /^en-US/i.test(navigator.language || "");
    var time = us ? ((h % 12) || 12) + ":" + mm + " " + (h < 12 ? "AM" : "PM")
      : h + ":" + mm;
    return LP_DOW[d.getDay()] + " " + d.getDate() + " " + LP_MON[d.getMonth()] + ", " + time;
  }
  function lpSports() {
    var ev = window.pitsportEvents || {};
    var d = (window.shows && window.shows.PITSORT) || null;
    function fromShows(key) {
      var s = d && d[key];
      return s ? (s.episodeTitles || []).map(function (t, i) { return { title: t, season: key, index: i }; }) : [];
    }
    return {
      live: (ev.live && ev.live.length) ? ev.live : fromShows("PSLiveNow"),
      upcoming: (ev.upcoming && ev.upcoming.length) ? ev.upcoming : fromShows("PSUpcoming"),
      logo: (d && d.image) || window.pitsportLogo || "",
    };
  }
  function lpWatch(ev) {
    if (typeof window.viroResume !== "function") return;
    window.viroResume("shows", "PITSORT", ev.season || "PSLiveNow", ev.index || 0);
  }
  function lpOpenItem(it) {
    if (window.vwAiringOpenItem) window.vwAiringOpenItem(it);
  }
  function ensureLivePanel() {
    if (livePanel) return livePanel;
    var hero = $("hero");
    if (!hero) return null;
    livePanel = lpEl("section", null);
    livePanel.id = "vwLivePanel";
    livePanel.setAttribute("aria-label", "Live sports and upcoming episodes");
    lpBar = lpEl("div", "vwLive-bar");
    lpBody = lpEl("div", "vwLive-body");
    livePanel.appendChild(lpBar);
    livePanel.appendChild(lpBody);
    hero.insertBefore(livePanel, hero.firstElementChild);
    // Click outside (screen corner, footer disclaimer, page body) or
    // Escape closes the expanded panel — chevron inside still toggles.
    document.addEventListener("click", function (e) {
      if (lpOpen && livePanel && !livePanel.contains(e.target)) lpSetOpen(false);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && lpOpen) lpSetOpen(false);
    });
    return livePanel;
  }
  function lpSetOpen(open) {
    lpOpen = open;
    try { localStorage.setItem(LP_KEY, open ? "1" : "0"); } catch (_) {}
    if (!livePanel) return;
    livePanel.classList.toggle("is-open", open);
    if (lpBody) lpBody.style.display = open ? "" : "none";
    var chev = livePanel.querySelector(".vwLive-chev");
    if (chev) {
      chev.classList.toggle("is-open", open);
      chev.setAttribute("aria-expanded", String(open));
    }
  }

  function renderLivePanel() {
    if (!ensureLivePanel()) return;
    var heroHost = $("hero");
    function markStrip(on) {
      if (heroHost) heroHost.classList.toggle("has-live-strip", !!on);
    }
    // Settings toggle: "0" hides the whole bar; anything else shows it.
    var barHidden = false;
    try { barHidden = localStorage.getItem("vw_show_home_bar") === "0"; } catch (_) {}
    if (barHidden) { livePanel.style.display = "none"; markStrip(false); return; }
    var sports = lpSports();
    var leadLive = !!sports.live.length;
    var lead = sports.live[0] || sports.upcoming[0] || null;
    var items = window.vwAiringItems || [];
    if (!lead && !items.length) { livePanel.style.display = "none"; markStrip(false); return; }
    livePanel.style.display = "";
    markStrip(true);
    lpBar.innerHTML = "";
    lpBody.innerHTML = "";

    if (lead) {
      var slot = lpEl("div", "vwLive-slot");
      slot.appendChild(lpEl("span", "vwLive-dot" + (leadLive ? "" : " is-soon")));
      slot.appendChild(lpEl("span", "vwLive-kind" + (leadLive ? "" : " is-soon"), leadLive ? "LIVE" : "SOON"));
      var lt = lpEl("span", "vwLive-title", lead.title || "");
      lt.title = lead.title || "";
      slot.appendChild(lt);
      var watch = lpEl("button", "btn-primary vwLive-watch", "▶ Watch");
      watch.type = "button";
      watch.addEventListener("click", function () { lpWatch(lead); });
      slot.appendChild(watch);
      lpBar.appendChild(slot);
    }

    var nextNew = null, nextUp = null, firstIdx = -1, i;
    for (i = 0; i < items.length; i++) {
      if (lpWhen(items[i].airingAt).isNew) { nextNew = items[i]; firstIdx = i; break; }
    }
    if (!nextNew && items.length) { nextNew = items[0]; firstIdx = 0; }
    for (i = 0; i < items.length; i++) {
      if (i !== firstIdx && items[i].airingAt * 1000 > Date.now()) { nextUp = items[i]; break; }
    }
    if (!nextUp && items.length > 1) nextUp = items[firstIdx === 0 ? 1 : 0];

    function airSlot(it) {
      if (!it) return;
      var ww = lpWhen(it.airingAt);
      var s = lpEl("div", "vwLive-slot is-link");
      s.appendChild(lpEl("span", "vwLive-badge " + (ww.isNew ? "is-new" : "is-soon"), ww.isNew ? "New" : "Soon"));
      var tt = lpEl("span", "vwLive-title", it.title || "");
      tt.title = it.title || "";
      s.appendChild(tt);
      s.appendChild(lpEl("span", "vwLive-meta", (it.ep ? "EP " + it.ep + " · " : "") + ww.label));
      s.addEventListener("click", function () { lpOpenItem(it); });
      lpBar.appendChild(s);
    }
    airSlot(nextNew);
    airSlot(nextUp);

    var chev = lpEl("button", "vwLive-chev", "");
    chev.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9l7 7 7-7"/></svg>';
    if (lpOpen) chev.classList.add("is-open");
    chev.type = "button";
    chev.title = lpOpen ? "Collapse" : "Expand";
    chev.setAttribute("aria-label", "Toggle live and upcoming panel");
    chev.setAttribute("aria-expanded", String(lpOpen));
    chev.addEventListener("click", function () { lpSetOpen(!lpOpen); });
    lpBar.appendChild(chev);

    var nowCol = lpEl("div", "vwLive-now");
    var nowHead = lpEl("div", "vwLive-h");
    nowHead.appendChild(lpEl("span", null, leadLive ? "Live now" : lead ? "Up next · live sports" : "Live sports"));
    var seeSport = lpEl("button", "vwLive-seeall", "See all →");
    seeSport.type = "button";
    seeSport.addEventListener("click", openLiveView);
    nowHead.appendChild(seeSport);
    nowCol.appendChild(nowHead);
    if (lead) {
      var logoUrl = lead.logo || sports.logo;
      if (logoUrl) {
        var lg = lpEl("img", "vwLive-logo");
        lg.src = logoUrl;
        lg.alt = "";
        lg.loading = "lazy";
        lg.addEventListener("error", function () { lg.remove(); });
        nowCol.appendChild(lg);
      }
      nowCol.appendChild(lpEl("div", "vwLive-now-title", lead.title || ""));
      var bits = [];
      if (lead.league) bits.push(lead.league);
      if (lead.session) bits.push(lead.session);
      if (lead.time) bits.push(lpDate(lead.time));
      if (sports.live.length > 1) bits.push("+" + (sports.live.length - 1) + " more live");
      if (bits.length) nowCol.appendChild(lpEl("div", "vwLive-meta", bits.join(" · ")));
      var bigWatch = lpEl("button", "btn-primary vwLive-watch-big", leadLive ? "▶ Watch live" : "▶ Watch");
      bigWatch.type = "button";
      bigWatch.addEventListener("click", function () { lpWatch(lead); });
      nowCol.appendChild(bigWatch);
    } else {
      nowCol.appendChild(lpEl("p", "vwLive-empty", "No live sports right now."));
    }
    lpBody.appendChild(nowCol);

    var upCol = lpEl("div", "vwLive-up");
    var upHead = lpEl("div", "vwLive-h");
    upHead.appendChild(lpEl("span", null, "Upcoming releases"));
    var seeAir = lpEl("button", "vwLive-seeall", "See all →");
    seeAir.type = "button";
    seeAir.addEventListener("click", function () { if (window.vwAiringOpen) window.vwAiringOpen(); });
    upHead.appendChild(seeAir);
    upCol.appendChild(upHead);
    if (items.length) {
      items.slice(0, 6).forEach(function (it) {
        var row = lpEl("button", "vwLive-row");
        row.type = "button";
        if (it.img) {
          var im = lpEl("img", "vwLive-thumb");
          im.src = it.img;
          im.alt = "";
          im.loading = "lazy";
          row.appendChild(im);
        } else {
          row.appendChild(lpEl("span", "vwLive-thumb"));
        }
        var info = lpEl("span", "vwLive-row-info");
        info.appendChild(lpEl("span", "vwLive-row-title", it.title || ""));
        var ww2 = lpWhen(it.airingAt);
        info.appendChild(lpEl("span", "vwLive-meta", (it.ep ? "EP " + it.ep + " · " : "") + ww2.label + (it.airingAt ? " · " + lpDate(it.airingAt) : "")));
        row.appendChild(info);
        row.appendChild(lpEl("span", "vwLive-badge " + (ww2.isNew ? "is-new" : "is-soon"), ww2.isNew ? "New" : "Soon"));
        row.addEventListener("click", function () { lpOpenItem(it); });
        upCol.appendChild(row);
      });
    } else {
      upCol.appendChild(lpEl("p", "vwLive-empty", "No upcoming episodes right now."));
    }
    lpBody.appendChild(upCol);
    lpSetOpen(lpOpen);
  }

  /* ── "See all" (live sports) → existing Live player view ─────────
     Same handler the rail "Live" item uses (content.js renderList("shows")),
     so no separate sports popup exists. */
  function openLiveView() {
    var liveBtn = document.querySelector('.rail-item[data-cat="shows"]');
    if (liveBtn) liveBtn.click();
  }

  /* ── Watchlist state sync (hero + view) ─────────────────────────
     Poster +/✓ buttons are .vwl-add-btn now; watchlist.js syncs them. */
  function syncWatchlistButtons() {
    if (typeof window.vwlHas !== "function") return;
    var heroWl = $("heroWlBtn");
    if (heroWl && heroWl.dataset.key) {
      heroWl.textContent = window.vwlHas(heroWl.dataset.key)
        ? "✓ In watchlist"
        : "+ Watchlist";
    }
    if (watchlistViewOpen) renderWatchlistView();
  }

  /* ── Init ───────────────────────────────────────────────────────── */
  function init() {
    var brand = $("railBrand");
    if (brand) brand.addEventListener("click", goHome);
    var home = $("railHomeBtn");
    if (home) home.addEventListener("click", goHome);
    // Warm the Anime catalog index on a deliberate hover (not on load) so
    // opening the Anime tab paints from memory instead of waiting on the fetch.
    (function () {
      var animeRail = document.querySelector('.rail-item[data-cat="anime"]');
      if (!animeRail) return;
      var warmTid = 0;
      animeRail.addEventListener("pointerenter", function () {
        clearTimeout(warmTid);
        warmTid = setTimeout(function () {
          if (typeof window.anikotoEnsureIndex === "function") {
            try { window.anikotoEnsureIndex(); } catch (_) {}
          }
        }, 180);
      }, { passive: true });
      animeRail.addEventListener("pointerleave", function () { clearTimeout(warmTid); }, { passive: true });
    })();
    var headerBrand = $("headerBrand");
    if (headerBrand) headerBrand.addEventListener("click", goHome);
    var wlBtn = $("railWatchlistBtn");
    if (wlBtn) wlBtn.addEventListener("click", showWatchlist);

    // Home toggle: Newest ↔ Recommended — slide, grayed unfocused, white line on active
    (function () {
      var slider = $("homeSlider");
      var tabs = document.querySelectorAll("#homeToggle .home-tab");
      var seeAll = $("newestSeeAll");
      if (!slider || !tabs.length) return;
      function updateSeeAll(tab) {
        if (!seeAll) return;
        seeAll.style.display = tab === "newest" ? "" : "none";
        seeAll.style.opacity = tab === "newest" ? "" : "0";
        seeAll.style.pointerEvents = tab === "newest" ? "" : "none";
      }
      slider.setAttribute("data-active", "newest");
      updateSeeAll("newest");
      tabs.forEach(function (btn) {
        btn.addEventListener("click", function () {
          var tab = btn.getAttribute("data-tab");
          if (!tab || slider.getAttribute("data-active") === tab) return;
          // slide: old panel goes behind sidebar (30% left), new comes from right
          slider.setAttribute("data-active", tab);
          tabs.forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-tab") === tab); });
          updateSeeAll(tab);
          try { localStorage.setItem("vw_home_tab", tab); } catch (_) {}
        });
      });
      try {
        var saved = localStorage.getItem("vw_home_tab");
        if (saved === "recommended" || saved === "newest") {
          slider.setAttribute("data-active", saved);
          tabs.forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-tab") === saved); });
          updateSeeAll(saved);
        }
      } catch (_) {}
    })();

    // "see all →" under Newest added → open the Anime catalog
    var seeAll = $("newestSeeAll");
    if (seeAll) {
      seeAll.addEventListener("click", function (e) {
        e.preventDefault();
        var animeBtn = document.querySelector('.rail-item[data-cat="anime"]');
        if (animeBtn) animeBtn.click();
      });
    }

    // Typing a search replaces the watchlist grid — drop the flag
    var si = $("searchInput");
    if (si) {
      si.addEventListener("input", function () {
        if (si.value) watchlistViewOpen = false;
      });
    }

    // Click/tap outside the status menu (or page scrolling) closes it.
    // The ⋮ button itself is left to its click handler so it can toggle.
    document.addEventListener("mousedown", function (e) {
      if (!wlMenu || !wlMenu.classList.contains("open")) return;
      if (wlMenu.contains(e.target)) return;
      if (e.target.closest && e.target.closest(".wl-card-menu-btn")) return;
      closeWlMenu();
    });
    document.addEventListener("mousedown", function (e) {
      if (!wlCalPickerMode) return;
      var p = document.getElementById("wlCalPicker");
      if (p && p.contains(e.target)) return;
      if (e.target.closest && e.target.closest("#wlCalMonthBtn, #wlCalYearBtn")) return;
      wlCalPickerClose();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && wlMenu && wlMenu.classList.contains("open")) {
        closeWlMenu();
      }
    });
    window.addEventListener("scroll", function (e) {
      if (wlMenu && e.target && wlMenu.contains(e.target)) return; // inner menu/calendar scroll
      closeWlMenu();
    }, {
      passive: true,
      capture: true,
    });

    renderCW();
    renderSports();
    window.addEventListener("vw-cw-updated", renderCW);
    window.addEventListener("pitsportReady", renderSports);
    window.addEventListener("vw-airing-updated", renderLivePanel);
    window.addEventListener("vw-home-bar-changed", renderLivePanel);
    window.addEventListener("storage", function (e) {
      if (e.key === "vw_show_home_bar" || e.key === null) renderLivePanel();
    });
    setInterval(renderLivePanel, 60 * 1000); // countdown labels tick over
    window.addEventListener("vwl-updated", syncWatchlistButtons);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
