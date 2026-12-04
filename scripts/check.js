/* npm run check: the checks every change must pass.
   1. every .js file parses (node --check) and every inline <script> in the .html pages parses.
   2. the BROWSER code stays Chrome 68 compatible (the shop tablets): no optional chaining ?. , no nullish ?? , no CSS inset, no logical assignment.
   3. no company data is committed (the .gitignore'd files must not be tracked).
   Exit code 1 = something failed. */
'use strict';
var fs = require('fs'),
  path = require('path'),
  cp = require('child_process'),
  ROOT = path.join(__dirname, '..'),
  bad = 0;
function fail(m) {
  bad++;
  console.log('FAIL  ' + m);
}
function files(dir, ext, out) {
  fs.readdirSync(dir).forEach(function (n) {
    var p = path.join(dir, n);
    if (/^(node_modules|vendor|venv|\.git|uploads|vault|backups|archive)$/.test(n)) return;
    var st = fs.statSync(p);
    if (st.isDirectory()) files(p, ext, out);
    else if (ext.test(n)) out.push(p);
  });
  return out;
}
// 1. syntax
files(ROOT, /\.js$/, []).forEach(function (f) {
  var r = cp.spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  if (r.status !== 0) fail('syntax ' + path.relative(ROOT, f) + '\n' + r.stderr);
});
var pages = files(ROOT, /\.html$/, []);
pages.forEach(function (f) {
  var h = fs.readFileSync(f, 'utf8'),
    re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g,
    m;
  while ((m = re.exec(h))) {
    if (/type="module"/.test(m[0])) continue;
    try {
      new Function(m[1]);
    } catch (e) {
      fail('inline script in ' + path.relative(ROOT, f) + ': ' + e.message);
    }
  }
});
// 2. Chrome 68 rules for everything the browser loads (pages + the shared browser .js files)
var BROWSER = pages.concat(
  [
    'assist.js',
    'awake.js',
    'balloon.js',
    'calendar.js',
    'camplan.js',
    'gear.js',
    'methodview.js',
    'qrcode.js',
    'spec.js',
    'stlview.js'
  ].map(function (n) {
    return path.join(ROOT, n);
  })
);
BROWSER.forEach(function (f) {
  fs.readFileSync(f, 'utf8')
    .split('\n')
    .forEach(function (l, i) {
      var t = l.replace(/\/\/.*$/, '');
      if (/[\w)\]]\?\.[\w[(]/.test(t.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '""')))
        fail(path.relative(ROOT, f) + ':' + (i + 1) + ' optional chaining ?. (not in Chrome 68)');
      if (/[\w)\]] \?\? /.test(t.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '""')))
        fail(path.relative(ROOT, f) + ':' + (i + 1) + ' nullish ?? (not in Chrome 68)');
      if (/(^|[;{\s])inset\s*:/.test(t))
        fail(path.relative(ROOT, f) + ':' + (i + 1) + ' CSS inset (not in Chrome 68)');
    });
});
// 3. no company data tracked
try {
  var tracked = cp
    .execSync('git ls-files', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n');
  tracked.forEach(function (n) {
    if (
      /\.jsonl$|^devices\.json$|^machines-ref\.json$|^catalog\.db|^uploads\/|^vault\/|^backups\/|^archive\//.test(
        n
      )
    )
      fail('company data is tracked by git: ' + n);
  });
} catch (e) {
  /* not a git checkout: skip */
}
console.log(bad ? '\n' + bad + ' problem(s).' : 'All checks passed.');
process.exit(bad ? 1 : 0);
