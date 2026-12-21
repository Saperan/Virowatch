/**
 * src/core/resolver.js — pick the source for a playback context.
 *
 * Keeps the current fallback semantics: the active source wins when it can
 * play this context, otherwise the first available source of that kind.
 */
(function () {
  "use strict";

  var ns = (window.VWCore = window.VWCore || {});
  if (ns.resolve) return;

  function playable(src, ctx) {
    if (!src) return false;
    if (typeof src.available !== "function") return true;
    try {
      return !!src.available(ctx);
    } catch (_) {
      return false;
    }
  }

  ns.resolve = function (opts) {
    opts = opts || {};
    var registry = ns.sources;
    if (!registry) return null;

    var chosen = registry.active(opts.kind);
    if (chosen && playable(chosen, opts.ctx)) return chosen;

    var fallback = registry.list(opts.kind, opts.ctx);
    return fallback.length ? fallback[0] : null;
  };
})();
