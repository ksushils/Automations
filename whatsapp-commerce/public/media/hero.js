// Home page hero video (src/site.js). The poster image paints first; the clip is only fetched after the window "load"
// event, and never when the visitor prefers reduced motion, has Save-Data on or is on a 2G connection. Under 760px wide
// it uses the smaller mobile cut. A same-origin file (no inline script), so it keeps working under a strict CSP.
(function () {
  var box = document.querySelector('.hero-media[data-video]');
  if (!box) return;
  var reduced = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  function start() {
    var c = navigator.connection || {};
    if (reduced || c.saveData || /(^|-)2g$/.test(c.effectiveType || '')) return;
    var src = innerWidth < 760 ? box.getAttribute('data-video-m') : box.getAttribute('data-video');
    if (!src) return;
    var v = document.createElement('video');
    v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true; v.preload = 'auto';
    v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.setAttribute('aria-hidden', 'true'); v.tabIndex = -1;
    v.poster = (box.querySelector('img') || {}).src || '';
    v.addEventListener('canplay', function () {
      var p = v.play(); if (p && p.catch) p.catch(function () {});
      requestAnimationFrame(function () { v.classList.add('on'); });
    }, { once: true });
    v.addEventListener('error', function () { v.remove(); }, { once: true });
    v.src = src;
    box.appendChild(v);
  }
  function later() { setTimeout(start, 600); }
  if (document.readyState === 'complete') later(); else addEventListener('load', later, { once: true });
})();
