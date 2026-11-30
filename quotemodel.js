// Quote page: plan a customer STEP model with step3d/quoteplan.py, headless. Zero dependencies.
// In server.js, once near the top:   var QM = require('./quotemodel')({ dir: path.join(UPD, 'quote-models') });
// and first thing in the request handler:   if (QM(req, res, url)) return;
//   POST /api/quote-model?name=&material=&qty=   body = the STEP file   -> plan JSON (+ id)
//   GET  /api/quote-model?id=&material=&qty=     re-plan the saved model (material or quantity changed)
//   GET  /api/quote-model-sheet?id=              the planned process sheet (HTML), for anyone who wants the detail
// Settings: QUOTEPLAN = path to quoteplan.py (default ../step3d/quoteplan.py or ./step3d/quoteplan.py), PYTHON = python command.
var fs = require('fs'),
  path = require('path'),
  cp = require('child_process'),
  crypto = require('crypto');
module.exports = function (opt) {
  opt = opt || {};
  var DIR = opt.dir || path.join(__dirname, 'uploads', 'quote-models');
  var TOOL =
    process.env.QUOTEPLAN ||
    opt.tool ||
    [
      path.join(__dirname, '..', 'step3d', 'quoteplan.py'),
      path.join(__dirname, 'step3d', 'quoteplan.py')
    ].filter(function (f) {
      return fs.existsSync(f);
    })[0] ||
    '';
  var PY = process.env.PYTHON || opt.python || (process.platform === 'win32' ? 'python' : 'python3');
  var queue = [],
    busy = false;
  console.log(
    'Model planning : ' +
      (TOOL && fs.existsSync(TOOL)
        ? TOOL + ' (' + PY + ')'
        : 'OFF (set QUOTEPLAN to the path of step3d\\quoteplan.py)')
  );
  function next() {
    if (busy || !queue.length) return;
    busy = true;
    var j = queue.shift();
    cp.execFile(
      PY,
      [TOOL].concat(j.args, ['--quiet']),
      { timeout: 300000, windowsHide: true, cwd: path.dirname(TOOL) },
      function (er, so, se) {
        busy = false;
        j.cb(er, String(se || ''));
        next();
      }
    );
  }
  function run(args, cb) {
    queue.push({ args: args, cb: cb });
    next();
  }
  function json(res, o) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(o));
  }
  function lastLine(t) {
    var L = String(t || '')
      .trim()
      .split(/\r?\n/);
    return L[L.length - 1] || '';
  }
  function answer(res, id, stem, er, se) {
    var R;
    try {
      R = JSON.parse(fs.readFileSync(stem + '_plan.json', 'utf8'));
    } catch (e) {
      R = {
        ok: false,
        err:
          er && er.killed
            ? 'Planning took too long.'
            : lastLine(se) || 'The planner did not run (is Python with cadquery-ocp installed?).'
      };
    }
    R.id = id;
    delete R.routes;
    try {
      R.file = fs.readFileSync(path.join(DIR, id, 'name.txt'), 'utf8');
    } catch (e) {}
    json(res, R); // the per-machine detail stays in the sheet, not on the quote page
  }
  function plan(res, id, src, mat, qty) {
    var stem = path.join(DIR, id, 'model');
    run(
      [
        src,
        '--material',
        String(mat || ''),
        '--qty',
        String(Math.max(1, Math.round(+qty) || 1)),
        '--out',
        stem
      ],
      function (er, se) {
        answer(res, id, stem, er, se);
      }
    );
  }
  return function (req, res, url) {
    if (url !== '/api/quote-model' && url !== '/api/quote-model-sheet') return false;
    var u = new URL(req.url, 'http://x'),
      g = function (k) {
        return u.searchParams.get(k) || '';
      };
    var id = g('id');
    if (id && !/^[a-z0-9]{6,40}$/.test(id)) {
      json(res, { ok: false, err: 'bad id' });
      return true;
    }
    if (url === '/api/quote-model-sheet') {
      fs.readFile(path.join(DIR, id, 'model_plan.html'), function (er, b) {
        if (er) {
          res.writeHead(404);
          return res.end('No planned process for this model.');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(b);
      });
      return true;
    }
    if (!TOOL || !fs.existsSync(TOOL)) {
      json(res, { ok: false, off: true, err: 'Model planning is not set up on the server.' });
      return true;
    }
    if (req.method === 'POST') {
      var name = path.basename(g('name') || 'model.step'),
        ext = /\.stp$/i.test(name) ? '.stp' : '.step',
        chunks = [],
        size = 0,
        dead = false;
      id = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
      req.on('data', function (c) {
        size += c.length;
        if (size > 200e6) {
          dead = true;
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', function () {
        if (dead) return;
        var b = Buffer.concat(chunks);
        if (!/ISO-10303-21/.test(b.slice(0, 200).toString('latin1')))
          return json(res, { ok: false, err: 'This is not a STEP file.' });
        var d = path.join(DIR, id);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'model' + ext), b);
        fs.writeFileSync(path.join(d, 'name.txt'), name);
        plan(res, id, path.join(d, 'model' + ext), g('material'), g('qty'));
      });
      return true;
    }
    var feat = path.join(DIR, id, 'model_features.json');
    if (!id || !fs.existsSync(feat)) {
      json(res, { ok: false, err: 'Model not found: drop the STEP again.' });
      return true;
    }
    plan(res, id, feat, g('material'), g('qty')); // re-plan from the saved measurements: a second or two
    return true;
  };
};
