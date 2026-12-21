/* Viro style custom dropdown for every native <select> element. */
(function () {
  "use strict";
  if (window.__vwSelectReady) return;
  window.__vwSelectReady = true;

  var menu = null;
  var active = null; // { sel, wrap, btn, sync }
  var uid = 0;

  function ensureMenu() {
    if (menu) return menu;
    menu = document.createElement("div");
    menu.className = "vw-select-menu";
    menu.setAttribute("role", "listbox");
    menu.hidden = true;
    document.body.appendChild(menu);
    menu.addEventListener("mousedown", function (e) { e.preventDefault(); });
    document.addEventListener("mousedown", function (e) {
      if (!active) return;
      if (menu.contains(e.target) || active.wrap.contains(e.target)) return;
      closeMenu();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && active) { e.preventDefault(); closeMenu(); active.btn.focus(); }
    }, true);
    window.addEventListener("resize", function () { if (active) closeMenu(); });
    window.addEventListener("scroll", function (e) {
      if (active && !menu.contains(e.target)) closeMenu();
    }, true);
    return menu;
  }

  function closeMenu() {
    if (!active) return;
    active.wrap.classList.remove("is-open");
    active.btn.setAttribute("aria-expanded", "false");
    menu.hidden = true;
    active = null;
  }

  function positionMenu(btn) {
    var r = btn.getBoundingClientRect();
    var mw = menu.offsetWidth || 190;
    var mh = menu.offsetHeight || 220;
    var left = r.left;
    if (left + mw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - mw - 8);
    if (left < 8) left = 8;
    var top = r.bottom + 6;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
    menu.style.left = Math.round(left) + "px";
    menu.style.top = Math.round(top) + "px";
    menu.style.minWidth = Math.max(150, Math.round(r.width)) + "px";
  }

  function openMenu(sel, wrap, btn, sync) {
    ensureMenu();
    if (active && active.sel === sel) { closeMenu(); return; }
    if (active) closeMenu();
    sync();
    menu.innerHTML = "";
    var options = Array.prototype.slice.call(sel.options || []);
    var selectedIndex = sel.selectedIndex;
    options.forEach(function (opt, idx) {
      var item = document.createElement("button");
      item.type = "button";
      item.className = "vw-select-opt" + (idx === selectedIndex ? " on" : "");
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", idx === selectedIndex ? "true" : "false");
      item.textContent = opt.textContent;
      if (opt.disabled) item.disabled = true;
      item.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (opt.disabled) return;
        sel.selectedIndex = idx;
        try { sel.value = opt.value; } catch (_) {}
        sync();
        closeMenu();
        try { sel.dispatchEvent(new Event("change", { bubbles: true })); } catch (_) {}
        try { sel.dispatchEvent(new Event("input", { bubbles: true })); } catch (_) {}
        try { btn.focus(); } catch (_) {}
      });
      menu.appendChild(item);
    });
    active = { sel: sel, wrap: wrap, btn: btn, sync: sync };
    wrap.classList.add("is-open");
    btn.setAttribute("aria-expanded", "true");
    menu.hidden = false;
    positionMenu(btn);
    var on = menu.querySelector(".vw-select-opt.on");
    if (on && on.scrollIntoView) {
      try { on.scrollIntoView({ block: "nearest" }); } catch (_) {}
    }
  }

  function enhance(sel) {
    if (!sel || sel.dataset.vwSelect === "1") return;
    if (sel.multiple || (sel.size && sel.size > 1)) return;
    if (!sel.parentNode) return;
    sel.dataset.vwSelect = "1";
    var wrap = document.createElement("span");
    wrap.className = "vw-select" + (sel.className ? " " + sel.className : "");
    if (sel.id) wrap.dataset.selectId = sel.id;
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    sel._vwWrap = wrap;
    sel.classList.add("vw-select-native");
    sel.tabIndex = -1;
    sel.setAttribute("aria-hidden", "true");

    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "vw-select-btn";
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML = '<span class="vw-select-label"></span><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
    wrap.appendChild(btn);
    var labelEl = btn.querySelector(".vw-select-label");

    function sync() {
      var opt = sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
      var text = opt ? opt.textContent : "";
      if (labelEl.textContent !== text) labelEl.textContent = text;
      btn.disabled = !!sel.disabled;
      var title = sel.title || sel.getAttribute("aria-label") || "";
      if (title) { btn.title = title; btn.setAttribute("aria-label", title + ": " + text); }
      else btn.removeAttribute("aria-label");
      wrap.classList.toggle("is-disabled", !!sel.disabled);
    }
    sync();

    // Keep the custom label in sync when app code assigns select.value.
    try {
      var desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
      if (desc && desc.get && desc.set) {
        Object.defineProperty(sel, "value", {
          configurable: true,
          get: function () { return desc.get.call(this); },
          set: function (v) { desc.set.call(this, v); sync(); },
        });
      }
    } catch (_) {}
    sel.addEventListener("change", sync);
    try {
      new MutationObserver(sync).observe(sel, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ["disabled", "title", "aria-label"],
      });
    } catch (_) {}

    btn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (sel.disabled) return;
      if (active && active.sel === sel) closeMenu();
      else openMenu(sel, wrap, btn, sync);
    });
    btn.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === " ") {
        e.preventDefault();
        if (active && active.sel === sel) closeMenu();
        else openMenu(sel, wrap, btn, sync);
      }
    });
  }

  function scan(root) {
    var scope = root || document;
    if (scope.querySelectorAll) {
      Array.prototype.forEach.call(scope.querySelectorAll("select:not([data-vw-select])"), enhance);
    }
    if (scope.tagName === "SELECT" && !scope.dataset.vwSelect) enhance(scope);
  }

  function boot() {
    scan(document);
    try {
      new MutationObserver(function (muts) {
        muts.forEach(function (m) {
          if (m.type === "childList") {
            m.addedNodes.forEach(function (n) {
              if (n && n.nodeType === 1) scan(n);
            });
            m.removedNodes.forEach(function (n) {
              if (!n || n.nodeType !== 1) return;
              var sels = n.tagName === "SELECT" ? [n] : Array.prototype.slice.call(n.querySelectorAll ? n.querySelectorAll("select[data-vw-select]") : []);
              sels.forEach(function (sel) {
                var w = sel._vwWrap;
                if (w && w.parentNode && !w.querySelector("select")) w.remove();
              });
            });
          }
        });
      }).observe(document.body || document.documentElement, { childList: true, subtree: true });
    } catch (_) {}
  }

  window.vwUpgradeSelects = scan;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
