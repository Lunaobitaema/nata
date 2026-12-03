/* Meta Pixel із запитом згоди на cookie.
   Піксель завантажується лише після натискання «Прийняти» (аудиторія курсу — переважно в ЄС).
   Вибір зберігається в браузері відвідувача; змінити його можна, очистивши дані сайту. */
(function () {
  var PIXEL_ID = '1624644415826344';
  var KEY = 'nk_consent';

  function load() {
    if (window.fbq) return;
    !function (f, b, e, v, n, t, s) {
      if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
      if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0'; n.queue = [];
      t = b.createElement(e); t.async = !0; t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
    }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
    window.fbq('init', PIXEL_ID);
    window.fbq('track', 'PageView');
  }

  // Подія для інших скриптів сторінки: спрацьовує лише за наявності згоди
  window.nkTrack = function (event, params, opts) {
    if (window.fbq) window.fbq('track', event, params || {}, opts || {});
  };

  // власний лічильник сайту (див. скрипт у <head> сторінки): показ банера й вибір відвідувача
  function hit(ev) { if (window.nkHit) window.nkHit(ev); }

  function get() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function set(v) { try { localStorage.setItem(KEY, v); } catch (e) {} }

  function banner() {
    var css = document.createElement('style');
    css.textContent =
      '.nk-cookie{position:fixed;left:0;right:0;bottom:0;z-index:9999;background:#1B1C14;color:#F2ECE2;border-top:1px solid rgba(242,236,226,.18);' +
      'padding:10px 14px calc(10px + env(safe-area-inset-bottom));font:12.5px/1.4 Montserrat,system-ui,sans-serif;display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;justify-content:center;' +
      'box-shadow:0 -6px 24px rgba(0,0,0,.25);transform:translateY(110%);transition:transform .35s ease}' +
      '.nk-cookie.on{transform:none}' +
      '.nk-cookie p{margin:0;flex:1 1 260px;max-width:620px}.nk-cookie a{color:#CFBBA2}' +
      '.nk-cookie .b{display:flex;gap:8px;flex:0 0 auto}' +
      '.nk-cookie button{font:inherit;font-weight:700;border-radius:999px;padding:7px 16px;cursor:pointer;border:1px solid #F4EFE7;min-width:104px}' +
      '.nk-cookie .y{background:#F4EFE7;color:#27281F}.nk-cookie .n{background:transparent;color:#F2ECE2}';
    document.head.appendChild(css);
    var box = document.createElement('div');
    box.className = 'nk-cookie';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Згода на cookie');
    box.innerHTML = '<p>Дозволите cookie Meta Pixel? Так ми бачимо, яка реклама працює. ' +
      '<a href="/privacy.html">Детальніше</a></p>' +
      '<div class="b"><button type="button" class="y">Прийняти</button><button type="button" class="n">Відхилити</button></div>';
    box.querySelector('.y').onclick = function () { set('yes'); box.remove(); load(); hit('yes'); };
    box.querySelector('.n').onclick = function () { set('no'); box.remove(); hit('no'); };
    (document.body || document.documentElement).appendChild(box);
    // зʼявляється не одразу: спершу людина бачить сам перший екран (через 4 с або після першого гортання)
    var shown = false;
    function show() { if (shown) return; shown = true; box.classList.add('on'); hit('banner'); removeEventListener('scroll', show); }
    setTimeout(show, 4000);
    addEventListener('scroll', show, { passive: true, once: true });
  }

  var c = get();
  if (c === 'yes') load();
  else if (c !== 'no') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', banner); else banner();
  }
})();
