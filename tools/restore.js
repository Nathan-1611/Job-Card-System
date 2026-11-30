#!/usr/bin/env node
/* Backup check and restore for the job tracker.  STOP THE SERVER FIRST for a restore.
   node tools/restore.js list                 show the backups and whether each one is healthy
   node tools/restore.js verify [file]        check one backup (or the live log) line by line
   node tools/restore.js restore [YYYY-MM-DD] put that day's backup back (newest healthy one if no date)
   Uses the same folders as the server (JOBLOG, JOBBACKUP, JOBDEVICES, JOBSTATIONS, JOBARCHIVE), so set the same variables. */
'use strict';
var fs = require('fs'),
  path = require('path'),
  net = require('net'),
  crypto = require('crypto');
var DIR = path.join(__dirname, '..');
var LOG = process.env.JOBLOG || path.join(DIR, 'events.jsonl'),
  BK = process.env.JOBBACKUP || path.join(DIR, 'backups');
var DEV = process.env.JOBDEVICES || path.join(DIR, 'devices.json'),
  STA = process.env.JOBSTATIONS || path.join(DIR, 'stations.json'),
  ARCH = process.env.JOBARCHIVE || path.join(DIR, 'archive');
var PORT = +process.env.PORT || 3000;

function verify(file) {
  // every line must be valid JSON with a seq that goes up; returns {ok, lines, last, bad}
  var r = { ok: true, lines: 0, last: 0, bad: 0, why: '' };
  if (!fs.existsSync(file)) return { ok: false, lines: 0, last: 0, bad: 0, why: 'file missing' };
  var txt = fs.readFileSync(file, 'utf8'),
    parts = txt.split('\n'),
    i,
    prev = 0;
  for (i = 0; i < parts.length; i++) {
    var l = parts[i];
    if (!l) continue;
    try {
      var e = JSON.parse(l);
      if (typeof e.seq === 'number') {
        if (e.seq <= prev) {
          r.bad++;
          r.why = r.why || 'seq goes backwards at line ' + (i + 1);
        }
        prev = e.seq;
      }
      r.lines++;
    } catch (x) {
      r.bad++;
      r.why =
        r.why ||
        (i === parts.length - 1 || (i === parts.length - 2 && !parts[i + 1])
          ? 'last line cut short'
          : 'unreadable line ' + (i + 1));
    }
  }
  r.last = prev;
  r.ok = r.bad === 0;
  r.sha = crypto.createHash('sha256').update(txt).digest('hex').slice(0, 12);
  return r;
}
function backups() {
  try {
    return fs
      .readdirSync(BK)
      .map(function (n) {
        var m = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n);
        return m ? { day: m[1], file: path.join(BK, n) } : null;
      })
      .filter(Boolean)
      .sort(function (a, b) {
        return a.day < b.day ? 1 : -1;
      });
  } catch (e) {
    return [];
  }
}
function serverUp(cb) {
  var s = net.connect(PORT, '127.0.0.1');
  s.on('connect', function () {
    s.destroy();
    cb(true);
  });
  s.on('error', function () {
    cb(false);
  });
  s.setTimeout(1500, function () {
    s.destroy();
    cb(false);
  });
}
function cp(src, dst) {
  if (fs.existsSync(src)) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    return true;
  }
  return false;
}
function copyDir(src, dst) {
  if (!fs.existsSync(src)) return 0;
  fs.mkdirSync(dst, { recursive: true });
  var n = 0;
  fs.readdirSync(src).forEach(function (f) {
    var a = path.join(src, f),
      b = path.join(dst, f);
    if (fs.statSync(a).isFile()) {
      fs.copyFileSync(a, b);
      n++;
    }
  });
  return n;
}

var cmd = process.argv[2] || 'list';
if (cmd === 'list') {
  var live = verify(LOG);
  console.log(
    'Live log   ' +
      LOG +
      '  ' +
      (live.ok ? 'OK' : 'PROBLEM: ' + live.why) +
      '  (' +
      live.lines +
      ' events, last seq ' +
      live.last +
      ')'
  );
  var L = backups();
  if (!L.length) console.log('No backups in ' + BK);
  L.forEach(function (b) {
    var v = verify(b.file);
    console.log(
      b.day +
        '  ' +
        (v.ok ? 'OK     ' : 'PROBLEM') +
        '  ' +
        v.lines +
        ' events, last seq ' +
        v.last +
        (v.ok ? '' : '  (' + v.why + ')')
    );
  });
} else if (cmd === 'verify') {
  var f = process.argv[3] || LOG,
    v = verify(f);
  console.log(
    f +
      ': ' +
      (v.ok ? 'OK' : 'PROBLEM: ' + v.why) +
      ', ' +
      v.lines +
      ' events, last seq ' +
      v.last +
      ', sha ' +
      v.sha
  );
  process.exit(v.ok ? 0 : 1);
} else if (cmd === 'restore') {
  serverUp(function (up) {
    if (up && !process.env.FORCE) {
      console.log('The server is still running on port ' + PORT + '. Stop it first, then run this again.');
      process.exit(2);
    }
    var L = backups(),
      want = process.argv[3],
      pick = null,
      i;
    for (i = 0; i < L.length && !pick; i++) {
      if (want && L[i].day !== want) continue;
      var v = verify(L[i].file);
      if (v.ok) pick = L[i];
      else if (want) {
        console.log('That backup is damaged: ' + v.why);
        process.exit(1);
      }
    }
    if (!pick) {
      console.log(want ? 'No backup for ' + want : 'No healthy backup found in ' + BK);
      process.exit(1);
    }
    var stampNow = new Date().toISOString().replace(/[:.]/g, '-'),
      keep = path.join(BK, 'before-restore-' + stampNow);
    fs.mkdirSync(keep, { recursive: true });
    cp(LOG, path.join(keep, path.basename(LOG)));
    cp(LOG + '.meta', path.join(keep, path.basename(LOG) + '.meta'));
    cp(DEV, path.join(keep, path.basename(DEV)));
    cp(STA, path.join(keep, path.basename(STA)));
    console.log('Current data saved first in ' + keep);
    var bv = verify(pick.file);
    fs.copyFileSync(pick.file, LOG);
    fs.writeFileSync(LOG + '.meta', JSON.stringify({ last: bv.last }));
    cp(path.join(BK, 'devices-' + pick.day + '.json'), DEV);
    cp(path.join(BK, 'stations-' + pick.day + '.json'), STA);
    var na = copyDir(path.join(BK, 'archive'), ARCH);
    var cat = process.env.JOBCATALOG || path.join(DIR, 'catalog.db');
    ['', '-wal', '-shm', '-journal'].forEach(function (x) {
      try {
        fs.unlinkSync(cat + x);
      } catch (e) {}
    }); // the part-history catalogue is rebuilt from the log on start
    console.log(
      'Restored ' +
        pick.day +
        ': ' +
        bv.lines +
        ' events (last seq ' +
        bv.last +
        '), ' +
        na +
        ' archive files. The part-history catalogue rebuilds when the server starts. Start the server now.'
    );
  });
} else console.log('Use: list | verify [file] | restore [YYYY-MM-DD]');
