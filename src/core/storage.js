/**
 * src/core/storage.js — thin localStorage helpers shared by Virowatch.
 *
 * Keys are used exactly as given: every existing key already starts with
 * "vw_" and this layer never prefixes or migrates anything.
 */
(function () {
  "use strict";

  var ns = (window.VWCore = window.VWCore || {});

  function get(key, def) {
    try {
      var v = localStorage.getItem(key);
      return v === null ? def : v;
    } catch (_) {
      return def;
    }
  }

  function set(key, val) {
    try {
      localStorage.setItem(key, String(val));
      return true;
    } catch (_) {
      return false;
    }
  }

  function remove(key) {
    try {
      localStorage.removeItem(key);
      return true;
    } catch (_) {
      return false;
    }
  }

  function json(key, def) {
    var raw = get(key, null);
    if (raw === null) return def;
    try {
      var val = JSON.parse(raw);
      return val === null ? def : val;
    } catch (_) {
      return def;
    }
  }

  function setJson(key, val) {
    try {
      return set(key, JSON.stringify(val));
    } catch (_) {
      return false;
    }
  }

  ns.storage = { get: get, set: set, remove: remove, json: json, setJson: setJson };
})();
