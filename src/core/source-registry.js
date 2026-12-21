/**
 * src/core/source-registry.js — one list of playback sources.
 *
 * Required source fields: { id, label, service, kind, available, play, resolve }.
 * Two optional adapter hooks keep the existing localStorage keys authoritative:
 *   isActive() -> bool   — reads the module's own key(s)
 *   activate()           — writes the module's own key(s), no playback change
 * Sources without the hooks fall back to the single `vw_source_active` key.
 */
(function () {
  "use strict";

  var ns = (window.VWCore = window.VWCore || {});
  if (ns.sources) return;

  var items = [];
  var listeners = [];

  function store() {
    return (ns.storage) || {
      get: function (key, def) {
        try {
          var v = localStorage.getItem(key);
          return v === null ? def : v;
        } catch (_) {
          return def;
        }
      },
      set: function (key, val) {
        try {
          localStorage.setItem(key, String(val));
          return true;
        } catch (_) {
          return false;
        }
      },
    };
  }

  function available(src, ctx) {
    if (!src || typeof src.available !== "function") return true;
    try {
      return !!src.available(ctx);
    } catch (_) {
      return false;
    }
  }

  function byId(id) {
    for (var i = 0; i < items.length; i++) {
      if (items[i].id === id) return items[i];
    }
    return null;
  }

  function register(src) {
    if (!src || !src.id || !src.kind) return null;
    var existing = byId(src.id);
    if (existing) items[items.indexOf(existing)] = src;
    else items.push(src);
    return src;
  }

  function get(id) {
    return byId(id);
  }

  function list(kind, ctx) {
    return items.filter(function (src) {
      if (kind && src.kind !== kind) return false;
      return available(src, ctx);
    });
  }

  function grouped(kind, ctx) {
    var groups = [];
    list(kind, ctx).forEach(function (src) {
      var name = src.service || "Other";
      var group = null;
      for (var i = 0; i < groups.length; i++) {
        if (groups[i].service === name) {
          group = groups[i];
          break;
        }
      }
      if (!group) {
        group = { service: name, items: [] };
        groups.push(group);
      }
      group.items.push(src);
    });
    return groups;
  }

  function isActive(src) {
    if (typeof src.isActive === "function") {
      try {
        return !!src.isActive();
      } catch (_) {
        return false;
      }
    }
    return store().get("vw_source_active", null) === src.id;
  }

  function active(kind) {
    var pool = kind
      ? items.filter(function (src) {
          return src.kind === kind;
        })
      : items;
    for (var i = 0; i < pool.length; i++) {
      if (isActive(pool[i])) return pool[i];
    }
    return null;
  }

  function emit(detail) {
    listeners.slice().forEach(function (fn) {
      try {
        fn(detail);
      } catch (err) {
        console.error("[VWCore] source change listener failed", err);
      }
    });
  }

  function setActive(id) {
    var src = byId(id);
    if (!src || !available(src, null)) return false;
    if (typeof src.activate === "function") {
      try {
        src.activate();
      } catch (err) {
        console.error("[VWCore] could not activate source", id, err);
        return false;
      }
    } else {
      store().set("vw_source_active", id);
    }
    var detail = { id: id, kind: src.kind, source: src };
    // The vw-source-changed listener below re-emits to onChange subscribers;
    // emitting here too would fire every subscriber twice.
    window.dispatchEvent(new CustomEvent("vw-source-changed", { detail: detail }));
    return true;
  }

  function onChange(fn) {
    if (typeof fn !== "function") return function () {};
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  window.addEventListener("vw-anime-api-changed", function (e) {
    emit(e.detail || {});
  });
  window.addEventListener("vw-mega-server-changed", function (e) {
    emit(e.detail || {});
  });
  window.addEventListener("vw-source-changed", function (e) {
    emit(e.detail || {});
  });

  ns.sources = {
    register: register,
    get: get,
    list: list,
    grouped: grouped,
    setActive: setActive,
    active: active,
    onChange: onChange,
  };
})();
