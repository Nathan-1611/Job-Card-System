/* DEVICE TARGETS: tablet pages must keep working on Chrome 68; office PC pages may use current browser features.
   Runs `npm run check` (scripts/check.js) on a temp copy of the app with one deliberate change at a time. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  os = require('os'),
  path = require('path'),
  cp = require('child_process'),
  ROOT = path.join(__dirname, '..');

function copy() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jcs-targets-'));
  fs.cpSync(ROOT, dir, {
    recursive: true,
    filter: function (src) {
      return !/^(node_modules|\.git|tests|uploads|vault|backups|archive|models|videos|venv)$/.test(
        path.basename(src)
      );
    }
  });
  return dir;
}
function check(dir) {
  var r = cp.spawnSync(process.execPath, [path.join(dir, 'scripts', 'check.js')], {
    cwd: dir,
    encoding: 'utf8'
  });
  return { ok: r.status === 0, out: r.stdout + r.stderr };
}
function edit(dir, name, fn) {
  var p = path.join(dir, name),
    was = fs.readFileSync(p, 'utf8');
  fs.writeFileSync(p, fn(was));
  return function () {
    fs.writeFileSync(p, was);
  };
}
var MODERN = '<script>var a = window.x ?? 1; var b = [[1]].flat();</script>\n</body>';

test('targets: every page and browser script is classified as tablet, display or pc', function () {
  var t = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'browser-targets.json'), 'utf8')).files;
  fs.readdirSync(ROOT)
    .filter(function (n) {
      return /\.html$/.test(n);
    })
    .forEach(function (n) {
      assert.ok(t[n] && /^(tablet|display|pc)$/.test(t[n].target), n + ' is classified');
      assert.ok(t[n].why, n + ' says why');
    });
  ['index.html', 'qcentry.html', 'qcreport.html'].forEach(function (n) {
    assert.equal(t[n].target, 'tablet', n + ' is opened on the shop tablets');
  });
});

test('targets: the check stops Chrome 68-breaking code on tablet pages, allows it on PC pages, and catches unclassified pages', async function (t) {
  var dir = copy();
  t.after(function () {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(check(dir).ok, true, 'the unchanged copy passes:\n' + check(dir).out);

  var undo = edit(dir, 'qcentry.html', function (h) {
    return h.replace('</body>', MODERN);
  });
  var r = check(dir);
  assert.equal(r.ok, false, 'modern syntax on a QC tablet page is refused');
  assert.match(r.out, /qcentry\.html:\d+ nullish \?\?/);
  assert.match(r.out, /qcentry\.html:\d+ Array flat\/flatMap/);
  undo();

  undo = edit(dir, 'quote.html', function (h) {
    return h.replace('</body>', MODERN);
  });
  r = check(dir);
  assert.equal(r.ok, true, 'the same code is allowed on an office PC page:\n' + r.out);
  undo();

  undo = edit(dir, 'index.html', function (h) {
    return h.replace('</body>', '<script src="/gear.js"></script>\n</body>');
  });
  r = check(dir);
  assert.equal(r.ok, false, 'a tablet page may not load a PC-only script');
  assert.match(r.out, /index\.html \(tablet\) loads \/gear\.js/);
  undo();

  fs.writeFileSync(path.join(dir, 'newpage.html'), '<!doctype html><body></body>');
  r = check(dir);
  assert.equal(r.ok, false, 'a new page must be classified');
  assert.match(r.out, /newpage\.html is not in scripts\/browser-targets\.json/);
  fs.rmSync(path.join(dir, 'newpage.html'));
  assert.equal(check(dir).ok, true, 'back to passing after each change is undone');
});
