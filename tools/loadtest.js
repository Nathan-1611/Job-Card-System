#!/usr/bin/env node
/* Load test for the job tracker server: pretends to be a floor full of tablets, Monitors and Scheduler screens, all polling the way the real pages do.
   Zero dependencies.   Use it on a COPY of the data (it registers fake stations and writes a few hundred "tick" events):

     node tools/loadtest.js --url http://localhost:3000 --stations 35 --monitors 3 --seconds 60

   Options:  --stations N   tablets on machines / QC / programming (default 32)
             --monitors N   Monitor screens (default 3: each also polls the Scheduler and Plan pages like a real Monitor)
             --seconds N    how long to run (default 60)         --events N   events each tablet posts per minute (default 4)
             --quote N      N quoting stations each dropping a STEP model every 25 s (the Python CAM planner runs on the server)
             --burst        at the start, all stations load the app at once (shift start): page + jobs + library
             --pin 1234     the station set-up PIN
   Prints, per request kind: count, errors, average / p95 / p99 / max milliseconds, bytes per answer, and the server's own health numbers
   (event-loop delay, CPU, memory) if /api/serverstats is available (Monitor / Admin stations or JOB_OPEN_UPLOAD=1). */
'use strict';
var http = require('http'),
  url = require('url');
function arg(n, d) {
  var i = process.argv.indexOf('--' + n);
  if (i < 0) return d;
  var v = process.argv[i + 1];
  return v === undefined || /^--/.test(v) ? true : v;
}
var BASE = String(arg('url', 'http://localhost:3000')),
  ST = +arg('stations', 32),
  MON = +arg('monitors', 3),
  SECS = +arg('seconds', 60),
  EVPM = +arg('events', 4),
  PIN = String(arg('pin', '1234')),
  BURST = !!arg('burst', false),
  QN = +arg('quote', 0);
var U = url.parse(BASE),
  stats = {},
  t0 = Date.now(),
  live = true;
function rec(k, ms, bytes, err) {
  var s = stats[k] || (stats[k] = { n: 0, err: 0, ms: [], bytes: 0 });
  s.n++;
  if (err) s.err++;
  else {
    s.ms.push(ms);
    s.bytes += bytes;
  }
}
function req(kind, method, path, did, body, cb) {
  var data = body ? (typeof body === 'string' ? body : JSON.stringify(body)) : null,
    ts = Date.now();
  var r = http.request(
    {
      host: U.hostname,
      port: U.port || 80,
      path: path,
      method: method,
      agent: did.agent,
      timeout: /^quote: STEP/.test(kind) ? 240000 : 15000,
      headers: Object.assign(
        { Cookie: 'did=' + encodeURIComponent(did.id), 'Accept-Encoding': 'gzip' },
        data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
      )
    },
    function (res) {
      var n = 0,
        chunks = [];
      res.on('data', function (c) {
        n += c.length;
        chunks.push(c);
      });
      res.on('end', function () {
        rec(kind, Date.now() - ts, n, res.statusCode >= 400 && res.statusCode !== 304);
        cb && cb(res.statusCode, Buffer.concat(chunks).toString('utf8'));
      });
    }
  );
  r.on('timeout', function () {
    r.destroy();
  });
  r.on('error', function () {
    rec(kind, 0, 0, true);
    cb && cb(0, '');
  });
  if (data) r.write(data);
  r.end();
}
function every(ms, fn) {
  var jitter = Math.random() * ms;
  setTimeout(function loop() {
    if (!live) return;
    fn();
    setTimeout(loop, ms);
  }, jitter);
}
var MACH = [];
['M05', 'M06', 'M07', 'M08', 'M09', 'M10', 'M11', 'M12', 'M13', 'M14'].forEach(function (m) {
  MACH.push(m);
});
for (var i = 1; i <= 16; i++) MACH.push('L' + ('0' + i).slice(-2));
MACH.push('WC04', 'WC05', 'QC 01', 'QC 02', 'QC 03', 'PM1', 'PM2', 'PT1', 'PW1');
var JOBS = [],
  seq = 0;
function tablet(i) {
  var did = {
      id: 'LT' + i + 'x' + Date.now().toString(36),
      agent: new http.Agent({ keepAlive: true, maxSockets: 3 })
    },
    st = MACH[i % MACH.length],
    last = 0;
  var isMach = !/^(QC|P)/.test(st);
  req('register', 'POST', '/api/device', did, { did: did.id, machine: st, pin: PIN }, function () {
    if (BURST) {
      req('page index.html', 'GET', '/', did);
      req('jobs (first load)', 'GET', '/api/jobs', did);
    }
    every(3000, function () {
      req(
        'events (3 s)',
        'GET',
        '/api/events?station=' + encodeURIComponent(st) + '&did=' + did.id + '&after=' + last,
        did,
        null,
        function (c, b) {
          try {
            var a = JSON.parse(b);
            if (a.length) last = a[a.length - 1].seq;
          } catch (e) {}
        }
      );
    });
    every(6000, function () {
      req('jobs (6 s)', 'GET', '/api/jobs', did);
    });
    if (isMach) {
      every(5000, function () {
        req('tickets (5 s)', 'GET', '/api/tickets?station=' + encodeURIComponent(st), did);
      });
      every(15000, function () {
        var j = JOBS[i % (JOBS.length || 1)];
        if (j)
          req('status (15 s)', 'POST', '/api/status', did, {
            station: st,
            pcc: j.no,
            op: 20,
            k: 'run',
            since: Date.now() - 60000
          });
      });
    }
    every(5000, function () {
      req('prio (5 s)', 'GET', '/api/prio', did);
    });
    if (EVPM > 0)
      every(60000 / EVPM, function () {
        var j = JOBS[i % (JOBS.length || 1)];
        if (!j) return;
        var now = Date.now();
        req('event POST', 'POST', '/api/event', did, {
          eid: 'lt-' + did.id + '-' + ++seq + '-' + now,
          cid: 'lt',
          did: did.id,
          ver: 'lt',
          station: st,
          pcc: j.no,
          pn: j.pn,
          rev: j.rev || '',
          type: 'tick',
          d: { s: 's', i: 0, on: true, t: 'Load test' },
          oi: 0,
          opNo: 20,
          opName: 'Load test',
          by: '2001',
          byName: 'Load test',
          clientTime: now
        });
      });
  });
}
function monitor(i) {
  var did = {
      id: 'LM' + i + 'x' + Date.now().toString(36),
      agent: new http.Agent({ keepAlive: true, maxSockets: 4 })
    },
    last = 0;
  req(
    'register',
    'POST',
    '/api/device',
    did,
    { did: did.id, machine: 'Monitor' + (i ? ' ' + (i + 1) : ''), pin: PIN },
    function () {
      every(3000, function () {
        req(
          'monitor: events (3 s)',
          'GET',
          '/api/events?station=&did=' + did.id + '&after=' + last,
          did,
          null,
          function (c, b) {
            try {
              var a = JSON.parse(b);
              if (a.length) last = a[a.length - 1].seq;
            } catch (e) {}
          }
        );
      });
      every(6000, function () {
        req('jobs (6 s)', 'GET', '/api/jobs', did);
      });
      every(3000, function () {
        req('monitor: /api/monitor', 'GET', '/api/monitor', did);
        req('monitor: /api/flow', 'GET', '/api/flow', did);
      });
      every(5000, function () {
        ['mill', 'lathe', 'wire'].forEach(function (w) {
          req('scheduler: /api/sched (5 s)', 'GET', '/api/sched?wc=' + w, did);
        });
      });
      every(10000, function () {
        req('plan page: /api/monitor', 'GET', '/api/monitor', did);
      });
      every(10000, function () {
        req('quotes list', 'GET', '/api/quote-list', did);
      });
    }
  );
}
function quoter(i) {
  // a quoting station dropping a customer STEP model for CAM planning (the Python planner runs on the server); the server queues them one at a time
  var did = {
    id: 'LQ' + i + 'x' + Date.now().toString(36),
    agent: new http.Agent({ keepAlive: true, maxSockets: 2 })
  };
  var step =
    'ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n' +
    new Array(20000).join("#1=CARTESIAN_POINT('',(0.,0.,0.));\n") +
    'ENDSEC;\nEND-ISO-10303-21;\n';
  req(
    'register',
    'POST',
    '/api/device',
    did,
    { did: did.id, machine: 'Quote ' + (i + 1), pin: PIN },
    function () {
      every(25000, function () {
        req(
          'quote: STEP planning (python)',
          'POST',
          '/api/quote-model?name=t.step&material=Al6082&qty=10',
          did,
          step,
          null
        );
      });
      every(8000, function () {
        req('quote: list', 'GET', '/api/quote-list', did);
      });
    }
  );
}
function pct(a, p) {
  if (!a.length) return 0;
  a = a.slice().sort(function (x, y) {
    return x - y;
  });
  return a[Math.min(a.length - 1, Math.floor(a.length * p))];
}
function report() {
  var secs = (Date.now() - t0) / 1000,
    tot = 0,
    bytes = 0,
    errs = 0,
    rows = Object.keys(stats).sort();
  console.log(
    '\n' +
      [
        'request'.padEnd(34),
        'count'.padStart(6),
        'err'.padStart(4),
        'avg ms'.padStart(7),
        'p95'.padStart(6),
        'p99'.padStart(6),
        'max'.padStart(6),
        'KB/answer'.padStart(10)
      ].join(' ')
  );
  rows.forEach(function (k) {
    var s = stats[k],
      avg = s.ms.length
        ? s.ms.reduce(function (a, b) {
            return a + b;
          }, 0) / s.ms.length
        : 0;
    tot += s.n;
    bytes += s.bytes;
    errs += s.err;
    console.log(
      [
        k.padEnd(34),
        String(s.n).padStart(6),
        String(s.err).padStart(4),
        avg.toFixed(1).padStart(7),
        String(pct(s.ms, 0.95)).padStart(6),
        String(pct(s.ms, 0.99)).padStart(6),
        String(pct(s.ms, 1)).padStart(6),
        (s.ms.length ? s.bytes / s.ms.length / 1024 : 0).toFixed(1).padStart(10)
      ].join(' ')
    );
  });
  console.log(
    '\n' +
      tot +
      ' requests in ' +
      secs.toFixed(0) +
      ' s = ' +
      (tot / secs).toFixed(1) +
      ' per second, ' +
      errs +
      ' errors, ' +
      (bytes / secs / 1024).toFixed(0) +
      ' KB/s to the stations (' +
      ((bytes * 8) / secs / 1e6).toFixed(2) +
      ' Mbit/s)'
  );
}
function health(cb) {
  var did = { id: 'LH', agent: false };
  req('health', 'GET', '/api/serverstats', did, null, function (c, b) {
    var o = null;
    try {
      o = JSON.parse(b);
    } catch (e) {}
    cb(c, o);
  });
}
console.log(
  'Load test: ' +
    ST +
    ' tablets + ' +
    MON +
    ' monitors against ' +
    BASE +
    ' for ' +
    SECS +
    ' s' +
    (BURST ? ' (with a shift-start burst)' : '')
);
req('jobs (first load)', 'GET', '/api/jobs', { id: 'LJ', agent: false }, null, function (c, b) {
  try {
    JOBS = JSON.parse(b);
  } catch (e) {}
  if (!JOBS.length) console.log('Warning: the server has no jobs, the status / event requests are skipped.');
  for (var i = 0; i < ST; i++)
    (function (i) {
      setTimeout(function () {
        tablet(i);
      }, i * 40);
    })(i);
  for (var m = 0; m < MON; m++) monitor(m);
  for (var qi = 0; qi < QN; qi++) quoter(qi);
  setTimeout(function () {
    live = false;
    setTimeout(function () {
      report();
      health(function (c, o) {
        if (o) {
          console.log('\nServer health (' + (o.window || '') + '):');
          console.log(JSON.stringify(o, null, 1));
        } else console.log('\n(/api/serverstats not available: ' + c + ')');
        process.exit(0);
      });
    }, 1500);
  }, SECS * 1000);
});
