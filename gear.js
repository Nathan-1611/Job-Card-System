/* Settings wheel for every standalone page. Inside the Monitor (an iframe) the Monitor's own wheel is used. It opens the same PIN-locked settings menu as everywhere else. */
(function () {
  if (window.top !== window) return;
  var b = document.createElement('button');
  b.setAttribute('aria-label', 'Settings');
  b.title = 'Settings';
  b.style.cssText =
    'position:fixed;right:14px;bottom:14px;z-index:99999;width:48px;height:48px;border-radius:50%;border:2px solid rgba(255,255,255,.5);background:#101a2c;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0;box-shadow:0 2px 10px rgba(0,0,0,.5)';
  b.innerHTML =
    '<svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="4" stroke-dasharray="3.14 3.14"/><circle cx="12" cy="12" r="6.2" fill="currentColor"/><circle cx="12" cy="12" r="2.6" fill="#101a2c"/></svg>';
  b.onclick = function () {
    location.href = '/#settings';
  };
  function add() {
    document.body.appendChild(b);
  }
  if (document.body) add();
  else document.addEventListener('DOMContentLoaded', add);
})();
