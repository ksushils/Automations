// Header menus (src/site.js growthChrome): they are <details> and work without this file. It only closes an open
// menu when another opens, on a click elsewhere, or on Escape (same as growth.karatit.com's /assets/onesite.js).
(function () {
  var menus = [].slice.call(document.querySelectorAll('details[data-menu]'));
  menus.forEach(function (m) { m.addEventListener('toggle', function () { if (m.open) menus.forEach(function (o) { if (o !== m) o.open = false; }); }); });
  document.addEventListener('click', function (ev) { if (!ev.target.closest('details[data-menu]')) menus.forEach(function (m) { m.open = false; }); });
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') menus.forEach(function (m) { m.open = false; }); });
  var cur = document.querySelector('.secbar a[aria-current]');
  // on phones the bar scrolls sideways: bring the current page into view only when it starts off-screen
  if (cur && cur.offsetLeft + cur.offsetWidth > cur.parentNode.clientWidth) cur.parentNode.scrollLeft = cur.offsetLeft - 20;
})();
