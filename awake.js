/* awake.js (v0.65): standalone "keep the screen on" and "screen saver" for every page. No licence, no outside service.
   1. Keeps the screen awake: the browser Wake Lock where it exists, otherwise a tiny hidden looping video (the trick Fully Kiosk and NoSleep use; it works on old Chrome / Android 4.4).
   2. Optional screen saver: a black screen with the clock after N idle minutes, and/or while the shop is closed (calendar.js). Touch, mouse or a keyboard/RFID key press wakes it.
   A web page cannot switch a screen that Android already turned OFF back on, and cannot use the camera to see someone walk up (the browser only allows that on https).
   So also set the tablet itself: Settings > Display > Sleep = longest (or 'never'), and keep it on its charger.
   Settings are kept per device in this browser (localStorage 'awakeCfg'); the settings menu has the switches. */
(function () {
  if (window.top !== window) return; // the Monitor's inner frames are covered by the Monitor page itself
  var MP4 =
      'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAM2bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAmB0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHYbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAKABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABg21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAUNzdGJsAAAAt3N0c2QAAAAAAAAAAQAAAKdhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFUxhdmM2MC4zMS4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAALWF2Y0MBQsAK/+EAFmdCwAraEJsBEAAAAwAQAAADAKDxImoBAARozg/IAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAFbgAABW4AAAAGHN0dHMAAAAAAAAAAQAAAAUAAAgAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAUAAAABAAAAKHN0c3oAAAAAAAAAAAAAAAUAAAKPAAAACgAAAAoAAAAKAAAACgAAABRzdGNvAAAAAAAAAAEAAANmAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2MC4xNi4xMDAAAAAIZnJlZQAAAr9tZGF0AAACbQYF//9p3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NCByMzEwOCAzMWUxOWY5IC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyMyAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTAgcmVmPTEgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MToweDEgbWU9aGV4IHN1Ym1lPTIgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MCBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTAgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9MCB0aHJlYWRzPTIgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUwIGtleWludF9taW49NSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTEwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAABpliIQEf///D0UAASq/JycnXXXXXXXXXXXXgAAAAAZBmiAR8IwAAAAGQZpAEfCMAAAABkGaYBDwjAAAAAZBmoA/wjA=',
    WEBM =
      'data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAJKEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggI07AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECPQAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYgDjBrHM9nd7ZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgibCBQLqBQJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYgDjBrHM9nd7WfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDEuMDAwMDAwMDAwAB9DtnVAj+eBAKOqgQAAgPACAJ0BKkAAQAAARwiFhYiFhIgCAgAGcDxCYAqyIPcwAP7/q1CAo5aBAMgA0QEAARAQABgAGFgv9AAIjoAAo5aBAZAA0QEAARAQABgAGFgv9AAIjoAAo5aBAlgA0QEAARAQABgAGFgv9AAIjoAAo5aBAyAA0QEAARAQABgAGFgv9AAIjoAAHFO7a5G7j7OBALeK94EB8YIBn/CBAw==';
  var cfg = { on: true, idle: 0, closed: false, rest: 0 };
  try {
    var c = JSON.parse(localStorage.getItem('awakeCfg') || '{}');
    if (c.on === false) cfg.on = false;
    cfg.idle = +c.idle || 0;
    cfg.closed = !!c.closed;
    cfg.rest = +c.rest || 0;
  } catch (e) {}
  var lock = null,
    vid = null,
    how = 'not started',
    last = Date.now(),
    saver = null,
    clk = null,
    idleMs = null;
  function save() {
    try {
      localStorage.setItem('awakeCfg', JSON.stringify(cfg));
    } catch (e) {}
  }

  function startVideo() {
    if (vid) {
      try {
        var p = vid.play();
        if (p && p.catch) p.catch(function () {});
      } catch (e) {}
      return;
    }
    vid = document.createElement('video');
    vid.setAttribute('playsinline', '');
    vid.setAttribute('muted', '');
    vid.muted = true;
    vid.loop = true;
    vid.setAttribute('loop', '');
    vid.setAttribute('aria-hidden', 'true');
    vid.style.cssText =
      'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:.02;pointer-events:none;z-index:0';
    var a = document.createElement('source');
    a.src = WEBM;
    a.type = 'video/webm';
    var b = document.createElement('source');
    b.src = MP4;
    b.type = 'video/mp4';
    vid.appendChild(a);
    vid.appendChild(b);
    document.body.appendChild(vid);
    try {
      var p2 = vid.play();
      if (p2 && p2.catch) p2.catch(function () {});
    } catch (e) {}
  }
  function stopVideo() {
    if (vid) {
      try {
        vid.pause();
      } catch (e) {}
      if (vid.parentNode) vid.parentNode.removeChild(vid);
      vid = null;
    }
  }
  function getLock() {
    if (!(navigator.wakeLock && navigator.wakeLock.request) || lock) return;
    navigator.wakeLock
      .request('screen')
      .then(function (l) {
        lock = l;
        how = 'Wake Lock';
        l.addEventListener('release', function () {
          lock = null;
        });
      })
      .catch(function () {
        lock = null;
      });
  }
  function drop() {
    if (lock) {
      try {
        lock.release();
      } catch (e) {}
      lock = null;
    }
    stopVideo();
    how = cfg.on ? how : 'off';
  }
  function keep() {
    if (rest) return;
    if (!cfg.on) {
      drop();
      how = 'off';
      return;
    }
    getLock();
    startVideo(); // always run the video as well: a belt and braces for old browsers
    var playing = vid && !vid.paused && !vid.ended;
    how = lock ? 'Wake Lock' : playing ? 'hidden video' : 'waiting for a touch';
  }
  // browsers may block the first video start until the page is touched; retry on the first touch / key / click
  ['touchstart', 'mousedown', 'keydown', 'click'].forEach(function (ev) {
    document.addEventListener(
      ev,
      function () {
        if (cfg.on) keep();
      },
      { passive: true, capture: true }
    );
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) {
      lock = null;
      keep();
    }
  });
  setInterval(function () {
    if (cfg.on && (!vid || vid.paused)) keep();
  }, 30000);

  // ---- screen saver ----
  function shopOpen() {
    try {
      var w = calWin(new Date()),
        n = Date.now();
      return !!w && n >= w[0] && n < w[1];
    } catch (e) {
      return true;
    }
  }
  /* Fun for the people next to the screen all day: jokes, quizzes, shop facts, nudges to stretch and drink water. Offline, no sales pitch.
     Types: j = joke (answer shown after a few seconds), q = quiz (same), f = fact, n = nudge. Add your own lines here. */
  var SLIDES = [
    { t: 'j', a: 'Why did the machinist bring a ladder?', b: 'To reach the tight tolerances.' },
    { t: 'j', a: 'What is a machinist’s favourite music?', b: 'Heavy metal.' },
    { t: 'j', a: 'Why did the CNC machine miss the braai?', b: 'It was stuck in a loop.' },
    {
      t: 'j',
      a: 'How does a machinist apologise?',
      b: 'I was out of tolerance. It will not happen again. Probably.'
    },
    { t: 'j', a: 'What did the lathe say to the bar stock?', b: 'I will turn you into something great.' },
    { t: 'j', a: 'Why are end mills bad at secrets?', b: 'They always spill the chips.' },
    { t: 'j', a: 'What do you call a drill that never gets any work?', b: 'Bored.' },
    { t: 'j', a: 'Why did the part go to the gym?', b: 'It wanted to cut down on weight.' },
    { t: 'j', a: 'Why was the wire EDM so calm?', b: 'It never lets anything touch it.' },
    {
      t: 'j',
      a: 'Measure twice, cut once.',
      b: 'Then measure again, just to be sure it is still the same size.'
    },
    {
      t: 'j',
      a: 'What is the difference between a machinist and a mechanic?',
      b: 'About three decimal places.'
    },
    { t: 'q', a: 'How many microns is 0.01 mm?', b: '10 microns. A human hair is roughly 70.' },
    { t: 'q', a: 'What does CNC stand for?', b: 'Computer Numerical Control.' },
    { t: 'q', a: 'What does EDM stand for?', b: 'Electrical Discharge Machining. Cutting with sparks.' },
    { t: 'q', a: 'How many millimetres in an inch?', b: '25.4 exactly.' },
    {
      t: 'q',
      a: 'Heavier: a block of titanium or the same size block of aluminium?',
      b: 'Titanium. About 4.5 g/cm³ against 2.7.'
    },
    {
      t: 'q',
      a: 'At what temperature are parts meant to be measured?',
      b: '20 °C. That is the world standard.'
    },
    { t: 'q', a: 'Which expands more when it warms up: aluminium or steel?', b: 'Aluminium. About double.' },
    { t: 'q', a: 'Which scale is used for hardened steel?', b: 'Rockwell C (HRC).' },
    { t: 'q', a: 'Where does the name titanium come from?', b: 'The Titans of Greek mythology.' },
    {
      t: 'f',
      a: 'Did you know?',
      b: 'Bone grows onto titanium. That is why it is used for implants. (Found by accident, in the 1950s.)'
    },
    {
      t: 'f',
      a: 'Did you know?',
      b: 'Gauge blocks stick together so well they “wring” on with no glue. Clean ones can hold a heavy weight.'
    },
    { t: 'f', a: 'Did you know?', b: 'The first CNC milling machine was built at MIT in the early 1950s.' },
    {
      t: 'f',
      a: 'Did you know?',
      b: 'Most of the heat of cutting leaves in the chip, which is why a good chip is a happy chip.'
    },
    {
      t: 'f',
      a: 'Did you know?',
      b: 'Wire EDM cuts hardened steel as easily as soft steel. Sparks do not care how hard it is.'
    },
    {
      t: 'f',
      a: 'Did you know?',
      b: 'Titanium is about 40% lighter than steel and just as strong, which is why aircraft love it.'
    },
    {
      t: 'f',
      a: 'Did you know?',
      b: 'Henry Maudslay built a screw-cutting lathe around 1800. Nearly every machine shop descends from it.'
    },
    {
      t: 'f',
      a: 'Did you know?',
      b: 'Inconel work-hardens as you cut it. Keep the tool moving and never let it dwell.'
    },
    {
      t: 'n',
      a: 'Stretch break',
      b: 'Stand up, roll your shoulders, look at something far away for 20 seconds.'
    },
    { t: 'n', a: 'Water check', b: 'Have you had some water in the last hour?' },
    {
      t: 'n',
      a: 'Safety first',
      b: 'Glasses on. Hair tied back. No loose sleeves near anything that spins.'
    },
    {
      t: 'n',
      a: 'Nice work',
      b: 'Every part leaving this floor started as somebody’s careful work. Thank you.'
    },
    { t: 'n', a: 'Look after your back', b: 'Lift with your legs, and get a hand with anything heavy.' },
    {
      t: 'n',
      a: 'Team',
      b: 'If someone has been stuck on a job for a while, ask if they want a second pair of eyes.'
    },
    {
      t: 'n',
      a: 'Tidy bench, tidy mind',
      b: 'Two minutes of cleaning now saves twenty minutes of searching later.'
    }
  ];
  function greet() {
    var d = new Date(),
      h = d.getHours(),
      g =
        h < 5
          ? 'Burning the midnight oil'
          : h < 12
            ? 'Good morning'
            : h < 17
              ? 'Good afternoon'
              : 'Good evening';
    return { t: 'g', a: g, b: 'Howzit, team.' };
  }
  function weekendLeft() {
    // days and hours until Friday 13:00, only Monday to Friday before then
    var d = new Date(),
      w = d.getDay();
    if (w === 0 || w === 6 || (w === 5 && d.getHours() >= 13)) return null;
    var f = new Date(d);
    f.setDate(d.getDate() + (5 - w));
    f.setHours(13, 0, 0, 0);
    var h = Math.round((f - d) / 36e5);
    return {
      t: 'g',
      a: w === 5 ? 'Almost there' : 'Week countdown',
      b:
        h < 24
          ? 'Friday 13:00 is ' + h + ' hours away.'
          : 'Friday 13:00 is ' + Math.floor(h / 24) + ' days and ' + (h % 24) + ' hours away.'
    };
  }
  var deck = [],
    rvT = null;
  function shuffle(a) {
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1)),
        t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a;
  }
  var pics = [],
    picsAt = 0,
    rest = false,
    slide = 0,
    box = null,
    slideT = null,
    restT = null,
    busyFn = null;
  /* what management put on the Screen messages page: notices (shown 3x as often as a joke), jokes, quizzes, facts and motivation. Edits reach a resting screen within a few minutes. If the server cannot be reached the built-in lines above are used. */
  var COMMS = [],
    cVer = '',
    cAt = 0;
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function loadContent(force) {
    if (!force && Date.now() - cAt < 240000) return;
    cAt = Date.now();
    try {
      var x = new XMLHttpRequest();
      x.open('GET', '/api/saver-content');
      x.onload = function () {
        try {
          var j = JSON.parse(x.responseText);
          if (!j || !j.slides || j.v === cVer) return;
          cVer = j.v;
          SLIDES = j.slides;
          COMMS = j.comms || [];
          deck = [];
        } catch (e) {}
      };
      x.send();
    } catch (e) {}
  }
  function loadPics() {
    if (Date.now() - picsAt < 600000) return;
    picsAt = Date.now();
    try {
      var x = new XMLHttpRequest();
      x.open('GET', '/api/saver');
      x.onload = function () {
        try {
          pics = JSON.parse(x.responseText) || [];
        } catch (e) {}
      };
      x.send();
    } catch (e) {}
  }
  function isBusy() {
    try {
      return !!(busyFn && busyFn());
    } catch (e) {
      return false;
    }
  }
  function tick() {
    var now = Date.now(),
      ms = idleMs != null ? idleMs : cfg.idle * 60000,
      needSave = false;
    if (cfg.idle > 0 || idleMs != null) needSave = now - last >= ms;
    if (cfg.closed && !shopOpen() && now - last >= 60000) needSave = true; // closed: dim after one idle minute
    if (needSave) showSaver();
    else if (saver) hideSaver();
    // battery rest: long idle and nothing running -> stop keeping the screen awake so Android's own sleep can switch it off. The power button or a touch wakes it.
    if (saver && !rest && cfg.rest > 0 && now - last >= cfg.rest * 60000 && !isBusy()) goRest();
    if (saver && rest && clk) {
      var d = new Date();
      clk.textContent = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    }
  }
  function goRest() {
    rest = true;
    try {
      if (window.AWAKE && AWAKE.onRest) AWAKE.onRest();
    } catch (e) {}
    if (slideT) {
      clearInterval(slideT);
      slideT = null;
    }
    drop();
    how = 'resting (battery)';
    saver.style.background = '#000';
    saver.innerHTML = '';
    clk = document.createElement('div');
    clk.style.cssText = 'font-size:7vmin;font-weight:700;color:#1f2a3b';
    saver.appendChild(clk);
    var d = new Date();
    clk.textContent = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    restT = setInterval(function () {
      if (saver) saver.style.paddingTop = Math.floor(Math.random() * 12) + 'vmin';
    }, 300000);
  }
  function showSlide() {
    if (!box) return;
    loadPics();
    loadContent();
    if (!deck.length) {
      deck = shuffle(
        SLIDES.map(function (x, i) {
          return i;
        }).concat(
          pics.map(function (x, i) {
            return 'p' + i;
          }),
          pics.map(function (x, i) {
            return 'p' + i;
          }),
          [].concat.apply(
            [],
            COMMS.map(function (x, i) {
              return ['c' + i, 'c' + i, 'c' + i];
            })
          )
        )
      );
      var wl = weekendLeft();
      if (wl) deck.splice(Math.floor(Math.random() * 6), 0, 'w');
      deck.unshift('g');
    }
    var k = deck.shift();
    box.style.opacity = 0;
    if (rvT) {
      clearTimeout(rvT);
      rvT = null;
    }
    setTimeout(function () {
      if (!box) return;
      var tc = { j: '#ffd27a', q: '#7fd6ff', f: '#9ee6a8', n: '#e8b4ff', g: '#8fb4e8' };
      if (typeof k === 'string' && k.charAt(0) === 'c' && k.length > 1 && COMMS[+k.slice(1)]) {
        var cm = COMMS[+k.slice(1)];
        box.innerHTML =
          '<div style="font-size:2.4vmin;letter-spacing:.4em;color:#ff9f6b;opacity:.8;margin-bottom:3vmin">NOTICE</div>' +
          (cm.title
            ? '<div style="font-size:' +
              (cm.title.length > 50 ? 5.5 : 8) +
              'vmin;font-weight:700;color:#ffd27a">' +
              esc(cm.title) +
              '</div>'
            : '') +
          (cm.text
            ? '<div style="font-size:4.4vmin;margin-top:3vmin;color:#dbe5f5;white-space:pre-line;max-width:84vw">' +
              esc(cm.text) +
              '</div>'
            : '') +
          (cm.img
            ? '<img src="/saver/' +
              encodeURIComponent(cm.img) +
              '" style="display:block;margin:3vmin auto 0;max-width:80vw;max-height:' +
              (cm.text ? 42 : 68) +
              'vh;opacity:.92;border-radius:1vmin">'
            : '');
      } else if (typeof k === 'string' && k.charAt(0) === 'p' && pics[+k.slice(1)] !== undefined) {
        box.innerHTML =
          '<img src="/saver/' +
          encodeURIComponent(pics[+k.slice(1)]) +
          '" style="max-width:80vw;max-height:70vh;opacity:.8">';
      } else {
        var t = k === 'g' ? greet() : k === 'w' ? weekendLeft() || greet() : SLIDES[k] || greet(),
          col = tc[t.t] || '#8fb4e8',
          rev = t.t === 'j' || t.t === 'q';
        var lab = t.t === 'j' ? 'JOKE' : t.t === 'q' ? 'QUIZ' : '';
        box.innerHTML =
          (lab
            ? '<div style="font-size:2.4vmin;letter-spacing:.4em;color:' +
              col +
              ';opacity:.7;margin-bottom:3vmin">' +
              lab +
              '</div>'
            : '') +
          '<div style="font-size:' +
          (t.a.length > 50 ? 5 : 7) +
          'vmin;font-weight:700;color:' +
          col +
          '">' +
          esc(t.a) +
          '</div>' +
          '<div id="aw_b" style="font-size:4.2vmin;margin-top:3vmin;color:#c3d0e4;transition:opacity .8s;opacity:' +
          (rev ? 0 : 1) +
          '">' +
          esc(t.b) +
          '</div>';
        if (rev)
          rvT = setTimeout(function () {
            var e = document.getElementById('aw_b');
            if (e) e.style.opacity = 1;
          }, 6000);
      }
      box.style.margin = Math.random() * 8 - 4 + 'vmin ' + (Math.random() * 8 - 4) + 'vmin 0'; // moves a little each slide: no burn-in
      box.style.opacity = 1;
    }, 900);
  }
  function showSaver() {
    if (saver) return;
    rest = false;
    saver = document.createElement('div');
    saver.style.cssText =
      'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;background:#03060c;color:#3a4a63;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:sans-serif;text-align:center';
    box = document.createElement('div');
    box.style.cssText = 'transition:opacity .9s;opacity:0;padding:0 6vmin';
    clk = document.createElement('div');
    clk.style.cssText =
      'position:absolute;right:3vmin;bottom:2vmin;font-size:4vmin;font-weight:700;color:#2a3850';
    var hint = document.createElement('div');
    hint.style.cssText = 'position:absolute;left:3vmin;bottom:2vmin;font-size:2.2vmin;color:#2a3850';
    hint.textContent = 'Touch the screen to wake';
    saver.appendChild(box);
    saver.appendChild(clk);
    saver.appendChild(hint);
    document.body.appendChild(saver);
    var d = new Date();
    clk.textContent = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    deck = [];
    showSlide();
    slideT = setInterval(showSlide, 16000);
  }
  function hideSaver() {
    if (!saver) return;
    clearInterval(slideT);
    clearInterval(restT);
    slideT = restT = null;
    box = null;
    var wasRest = rest;
    rest = false;
    if (wasRest) {
      how = 'waking';
      keep();
    }
    if (saver.parentNode) saver.parentNode.removeChild(saver);
    saver = null;
    clk = null;
  }
  function activity(e) {
    var was = !!saver;
    last = Date.now();
    if (was) {
      hideSaver();
      if (e && e.stopPropagation) {
        e.stopPropagation();
        if (e.type !== 'keydown') e.preventDefault();
      }
    }
  }
  ['touchstart', 'mousedown', 'mousemove', 'keydown', 'wheel', 'pointerdown'].forEach(function (ev) {
    document.addEventListener(ev, activity, { capture: true, passive: false });
  });
  setInterval(tick, 5000);

  window.AWAKE = {
    get: function () {
      return {
        on: cfg.on,
        idle: cfg.idle,
        closed: cfg.closed,
        rest: cfg.rest,
        how: how,
        saver: !!saver,
        resting: rest,
        has: !!localStorage.getItem('awakeCfg')
      };
    },
    set: function (o) {
      if (o.on != null) cfg.on = !!o.on;
      if (o.idle != null) cfg.idle = +o.idle || 0;
      if (o.closed != null) cfg.closed = !!o.closed;
      if (o.rest != null) cfg.rest = +o.rest || 0;
      save();
      last = Date.now();
      keep();
      tick();
    },
    busy: function (f) {
      busyFn = f;
    },
    onRest: null,
    _test: function (ms) {
      idleMs = ms;
    }
  };
  function init() {
    keep();
    tick();
    loadContent(true);
  }
  if (document.body) init();
  else document.addEventListener('DOMContentLoaded', init);
})();
