/**
 * src/core/player.js — thin player helpers shared by source adapters.
 *
 * No playback logic lives here: the existing loaders keep owning that.
 */
(function () {
  "use strict";

  var ns = (window.VWCore = window.VWCore || {});
  if (ns.player) return;

  function iframe() {
    return document.getElementById("videoPlayer");
  }

  function src() {
    var f = iframe();
    return f ? f.getAttribute("src") || f.src || "" : "";
  }

  function setSrc(url) {
    var f = iframe();
    if (!f || !url) return false;
    if (window.vwSetEmbedSrc) {
      window.vwSetEmbedSrc(f, url);
      return true;
    }
    f.removeAttribute("sandbox");
    f.src = url;
    return true;
  }

  function dispatchSourceChanged(detail) {
    window.dispatchEvent(
      new CustomEvent("vw-source-changed", { detail: detail || {} }),
    );
  }

  ns.player = {
    iframe: iframe,
    src: src,
    setSrc: setSrc,
    dispatchSourceChanged: dispatchSourceChanged,
  };
})();
