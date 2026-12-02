/* Test helper: runs a REAL copy of the server in a temp folder (its own events.jsonl, catalog.db, uploads, vault ...) on a free port.
   JOB_OPEN_UPLOAD=1 makes every caller a Management station with the PIN unlocked, so the data rules can be tested without role plumbing.
   (The role rules have their own test: tests/roles.test.js, which does NOT set it.) */
'use strict';
var fs = require('fs'),
  os = require('os'),
  path = require('path'),
  cp = require('child_process'),
  http = require('http'),
  ROOT = path.join(__dirname, '..');
var SKIP = /^(node_modules|\.git|tests|uploads|vault|backups|archive|models|videos|demo|venv|__pycache__)$/;
function copyApp(dest) {
  fs.cpSync(ROOT, dest, {
    recursive: true,
    filter: function (src) {
      return !SKIP.test(path.basename(src)) && !/\.jsonl$/.test(src);
    }
  });
  var ex = path.join(dest, 'examples', 'machines-ref.example.json');
  if (!fs.existsSync(path.join(dest, 'machines-ref.json')))
    fs.copyFileSync(ex, path.join(dest, 'machines-ref.json'));
}
function freePort() {
  return new Promise(function (ok) {
    var s = require('net')
      .createServer()
      .listen(0, function () {
        var p = s.address().port;
        s.close(function () {
          ok(p);
        });
      });
  });
}
function request(port, method, url, body, headers) {
  return new Promise(function (ok, no) {
    var data =
      body == null
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    var r = http.request(
      {
        host: '127.0.0.1',
        port: port,
        method: method,
        path: url,
        headers: Object.assign({ 'Content-Length': data ? data.length : 0 }, headers || {})
      },
      function (res) {
        var b = [];
        res.on('data', function (c) {
          b.push(c);
        });
        res.on('end', function () {
          var t = Buffer.concat(b).toString('utf8'),
            j = null;
          try {
            j = JSON.parse(t);
          } catch (e) {}
          ok({ status: res.statusCode, text: t, json: j, headers: res.headers });
        });
      }
    );
    r.on('error', no);
    if (data) r.write(data);
    r.end();
  });
}
async function start(opt) {
  opt = opt || {};
  var dir = opt.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'jcs-')),
    port = opt.port || (await freePort());
  if (!opt.dir) copyApp(dir);
  var env = Object.assign(
    {},
    process.env,
    { PORT: String(port), JOB_NO_SAMPLES: '1', SETUP_PIN: '1234' },
    opt.open === false ? {} : { JOB_OPEN_UPLOAD: '1' },
    opt.env || {}
  );
  if (opt.open === false) delete env.JOB_OPEN_UPLOAD;
  var proc = cp.spawn(process.execPath, ['server.js'].concat(opt.args || []), {
      cwd: dir,
      env: env,
      stdio: ['ignore', 'pipe', 'pipe']
    }),
    out = '';
  proc.stdout.on('data', function (c) {
    out += c;
  });
  proc.stderr.on('data', function (c) {
    out += c;
  });
  for (var i = 0; i < 100; i++) {
    try {
      var r = await request(port, 'GET', '/api/version');
      if (r.status === 200) break;
    } catch (e) {}
    await new Promise(function (ok) {
      setTimeout(ok, 100);
    });
  }
  var app = {
    dir: dir,
    port: port,
    proc: proc,
    log: function () {
      return out;
    },
    get: function (u, h) {
      return request(port, 'GET', u, null, h);
    },
    post: function (u, b, h) {
      return request(port, 'POST', u, b, Object.assign({ 'Content-Type': 'application/json' }, h || {}));
    },
    file: function (n) {
      return path.join(dir, n);
    },
    lines: function (n) {
      try {
        return fs.readFileSync(path.join(dir, n), 'utf8').split('\n').filter(Boolean);
      } catch (e) {
        return [];
      }
    },
    stop: function () {
      return new Promise(function (ok) {
        if (proc.exitCode !== null || proc.signalCode !== null) return ok();
        proc.on('exit', ok);
        proc.kill();
      });
    },
    restart: async function () {
      await app.stop();
      var n = await start(Object.assign({}, opt, { dir: dir, port: port }));
      return n;
    },
    clean: async function () {
      await app.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };
  return app;
}
module.exports = { start: start, request: request, ROOT: ROOT };
