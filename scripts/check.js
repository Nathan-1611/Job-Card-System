/* npm run check: the checks every change must pass.
   1. every .js file parses (node --check) and every inline <script> in the .html pages parses.
   2. the browser code that runs on the shop TABLETS (and the wall TV) stays Chrome 68 compatible: no optional chaining ?. ,
      no nullish ?? , no logical assignment, no newer array/string/promise helpers, no CSS inset/aspect-ratio/:is().
      scripts/browser-targets.json says which device each page/script runs on; office PC pages may use current features.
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
// 2. Chrome 68 rules for what the shop tablets (and the wall TV) load. Office PC pages may use current browser features.
//    scripts/browser-targets.json says which device each browser file runs on: every page and browser script must be listed.
var TARGETS = JSON.parse(fs.readFileSync(path.join(__dirname, 'browser-targets.json'), 'utf8')).files,
  KINDS = { tablet: 1, display: 1, pc: 1 },
  OLD = { tablet: 1, display: 1 }, // the Chrome 68 rules apply to these
  BROWSER = pages.concat(
    [
      'assist.js',
      'awake.js',
      'balloon.js',
      'calendar.js',
      'camplan.js',
      'gear.js',
      'methodview.js',
      'spec.js',
      'stlview.js'
    ].map(function (n) {
      return path.join(ROOT, n);
    })
  );
function rel(f) {
  return path.relative(ROOT, f).split(path.sep).join('/');
}
function targetOf(f) {
  var t = TARGETS[rel(f)];
  return t && t.target;
}
BROWSER.forEach(function (f) {
  var t = targetOf(f);
  if (!t)
    fail(
      rel(f) +
        ' is not in scripts/browser-targets.json (say whether it runs on a tablet, the wall display or a PC)'
    );
  else if (!KINDS[t]) fail(rel(f) + ': unknown target "' + t + '" in scripts/browser-targets.json');
});
// a tablet/display page may only load scripts that follow the Chrome 68 rules too
pages.forEach(function (f) {
  if (!OLD[targetOf(f)]) return;
  var h = fs.readFileSync(f, 'utf8'),
    re = /<script[^>]*\bsrc="\/([^"?]+)"/g,
    m;
  while ((m = re.exec(h)))
    if (!OLD[targetOf(path.join(ROOT, m[1]))])
      fail(rel(f) + ' (' + targetOf(f) + ') loads /' + m[1] + ', which is not marked tablet/display');
});
// [pattern, message, test the line with strings blanked out?]
var RULES = [
  [/[\w)\]]\?\.[\w[(]/, 'optional chaining ?.', true],
  [/[\w)\]] \?\? /, 'nullish ??', true],
  [/(\?\?|\|\||&&)=/, 'logical assignment ??= ||= &&=', true],
  [/\.flat(Map)?\(/, 'Array flat/flatMap', true],
  [/\bObject\.fromEntries\b/, 'Object.fromEntries', true],
  [/\.matchAll\(/, 'String matchAll', true],
  [/\.replaceAll\(/, 'String replaceAll', true],
  [/\.at\(/, 'Array/String at()', true],
  [/\bglobalThis\b/, 'globalThis', true],
  [/\bPromise\.(allSettled|any)\b/, 'Promise.allSettled/any', true],
  [/\bstructuredClone\b/, 'structuredClone', true],
  [/\bqueueMicrotask\b/, 'queueMicrotask', true],
  [/(^|[;{\s"'])inset\s*:/, 'CSS inset', false],
  [/(^|[;{\s"'])aspect-ratio\s*:/, 'CSS aspect-ratio', false],
  [/:(is|where)\(/, 'CSS :is()/:where()', false]
];
BROWSER.forEach(function (f) {
  if (!OLD[targetOf(f)]) return; // office PC file: current browsers
  fs.readFileSync(f, 'utf8')
    .split('\n')
    .forEach(function (l, i) {
      var t = l.replace(/\/\/.*$/, ''),
        s = t.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '""');
      RULES.forEach(function (r) {
        if (r[0].test(r[2] ? s : t))
          fail(
            rel(f) +
              ':' +
              (i + 1) +
              ' ' +
              r[1] +
              ' (not in Chrome 68; this file runs on the ' +
              targetOf(f) +
              ')'
          );
      });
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
