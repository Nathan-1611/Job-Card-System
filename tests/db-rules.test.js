/* DATABASE RULES, as tests. Every rule in docs/DATABASE.md that can break data is checked here against a real server. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  path = require('path'),
  H = require('./helpers');

function ev(o) {
  return Object.assign(
    {
      eid: 'e-' + Math.random().toString(36).slice(2),
      station: 'M05',
      byName: 'Test',
      type: 'note',
      pcc: '90001',
      pn: 'T-1',
      rev: 'A',
      opNo: 10,
      d: { text: 'hello' }
    },
    o || {}
  );
}
var JOB = {
  pcc: '90001',
  po: 'PO-1',
  cust: 'ACME',
  pn: 'T-1',
  part: 'Test part',
  qty: 5,
  rev: 'A',
  dueDate: '2030-01-31',
  route: [{ n: 10, wc: 'Mill', mc: 'M05', name: 'Mill operation', h: 2 }]
};

test('EVENT LOG: append-only, server stamps time and seq, duplicates ignored, serial set once', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  var a = ev({ clientTime: Date.now() - 5000, seq: 999999, serverTime: 1 });
  var r1 = await app.post('/api/event', a);
  assert.equal(r1.json.ok, true);
  var L = app.lines('events.jsonl'),
    first = JSON.parse(L[L.length - 1]);
  assert.notEqual(first.seq, 999999, 'the tablet can never choose the seq');
  assert.ok(first.serverTime > 1e12, 'the server stamps the time, never the tablet');
  assert.ok(first.lateBy >= 4000, 'lateBy shows how long the event waited offline');
  var n = app.lines('events.jsonl').length;
  var r2 = await app.post('/api/event', a);
  assert.equal(r2.json.dup, true, 'a retry with the same eid is recognised');
  assert.equal(app.lines('events.jsonl').length, n, 'and adds no line');
  await app.post('/api/event', ev({ type: 'serial_set', d: { start: 1, qty: 5 } }));
  var m = app.lines('events.jsonl').length;
  var r3 = await app.post('/api/event', ev({ type: 'serial_set', d: { start: 100, qty: 5 } }));
  assert.ok(r3.json.ignored, 'serial numbers are set once per PCC');
  assert.equal(app.lines('events.jsonl').length, m);
  var seqs = app.lines('events.jsonl').map(function (l) {
    return JSON.parse(l).seq;
  });
  for (var i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'seq strictly rises');
});

test('EVENT LOG: survives a restart; seq continues and is never reused; half-written last line waits', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  for (var i = 0; i < 3; i++) await app.post('/api/event', ev());
  var before = app.lines('events.jsonl'),
    lastSeq = JSON.parse(before[before.length - 1]).seq;
  // a half-written line (power cut / still being written) is not read until the line is complete
  fs.appendFileSync(
    app.file('events.jsonl'),
    '{"eid":"half","type":"note","station":"M05","pcc":"90001","seq":' + (lastSeq + 1)
  );
  var all = await app.get('/api/events?after=1&n=1');
  assert.equal(
    (all.json || []).filter(function (e) {
      return e.eid === 'half';
    }).length,
    0,
    'a half-written line is not read yet'
  );
  fs.appendFileSync(app.file('events.jsonl'), ',"serverTime":' + Date.now() + '}\n');
  all = await app.get('/api/events?after=1&n=2');
  assert.equal(
    (all.json || []).filter(function (e) {
      return e.eid === 'half';
    }).length,
    1,
    'once the line is complete it is read'
  );
  app = await app.restart();
  var again = await app.get('/api/events?after=0');
  assert.equal(again.json.length, before.length + 1, 'every event is still there after a restart');
  await app.post('/api/event', ev());
  var L = app.lines('events.jsonl'),
    s2 = JSON.parse(L[L.length - 1]).seq;
  assert.ok(s2 > lastSeq + 1, 'seq continues after the restart');
});

test('CLOSE-OFF: closed PCC leaves the live log for archive/, seq is never reused, late events are kept but do not reopen', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  var rel = await app.post('/api/job', JOB);
  assert.equal(rel.json.ok, true, JSON.stringify(rel.json));
  await app.post('/api/event', ev({ pcc: '90001' }));
  await app.post('/api/event', ev({ pcc: '90002', pn: 'OTHER' }));
  var topSeq = Math.max.apply(
    null,
    app.lines('events.jsonl').map(function (l) {
      return JSON.parse(l).seq;
    })
  );
  var c = await app.post('/api/closeout/close', {
    pccs: ['90001'],
    force: true,
    reason: 'test',
    by: 'Tester'
  });
  assert.equal(c.json.ok, true, JSON.stringify(c.json));
  var live = app.lines('events.jsonl').map(function (l) {
    return JSON.parse(l);
  });
  assert.ok(
    !live.some(function (e) {
      return e.pcc === '90001';
    }),
    '90001 is out of the live log'
  );
  assert.ok(
    live.some(function (e) {
      return e.pcc === '90002';
    }),
    'other open work stays'
  );
  var year = new Date().getFullYear(),
    arch = app.lines('archive/events-' + year + '.jsonl').map(function (l) {
      return JSON.parse(l);
    });
  assert.ok(
    arch.some(function (e) {
      return e.pcc === '90001' && e.type === 'job_release';
    }),
    'the archive has the PCC history'
  );
  var led = app.lines('archive/closed-pccs.jsonl').map(function (l) {
    return JSON.parse(l);
  });
  assert.ok(
    led.some(function (r) {
      return r.pcc === '90001';
    }),
    'the ledger records the closing'
  );
  assert.ok(
    fs.readdirSync(app.file('backups')).some(function (n) {
      return /^events-before-close-/.test(n);
    }),
    'a safety copy of the log is taken first'
  );
  var meta = JSON.parse(fs.readFileSync(app.file('events.jsonl.meta'), 'utf8'));
  assert.ok(meta.last >= topSeq, '.meta remembers the highest seq ever used');
  var late = await app.post('/api/event', ev({ pcc: '90001' }));
  assert.equal(late.json.late, true);
  assert.ok(
    app.lines('archive/late-events.jsonl').length >= 1,
    'a late event from an offline tablet is kept in late-events.jsonl'
  );
  assert.ok(
    !app.lines('events.jsonl').some(function (l) {
      return JSON.parse(l).pcc === '90001';
    }),
    'and does not reopen the job'
  );
  var nx = await app.post('/api/event', ev({ pcc: '90002' }));
  var L = app.lines('events.jsonl');
  assert.ok(JSON.parse(L[L.length - 1]).seq > topSeq, 'seq numbers are never reused after an archive');
});

test('CATALOG: catalog.db is only an index: delete it and it is rebuilt from the log and the archive', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  await app.post('/api/job', JOB);
  var p1 = await app.get('/api/part?pn=T-1');
  assert.ok(p1.json && !p1.json.none, 'part history knows the part');
  await app.stop();
  for (var f of fs.readdirSync(app.dir).filter(function (n) {
    return /^catalog\.db/.test(n);
  }))
    fs.rmSync(path.join(app.dir, f));
  var again = await H.start({ dir: app.dir, port: app.port });
  var p2 = await again.get('/api/part?pn=T-1');
  assert.ok(p2.json && !p2.json.none, 'rebuilt from events.jsonl without any data loss');
  await again.stop();
  fs.rmSync(app.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('MASTER LOG: append-only; a new note adds a line, existing lines are untouched', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  fs.writeFileSync(
    app.file('master.jsonl'),
    JSON.stringify({ t: 'part_info', pn: 'T-1', note: 'keep me' }) + '\n'
  );
  var before = fs.readFileSync(app.file('master.jsonl'), 'utf8');
  var r = await app.post('/api/setup-note', { pn: 'T-1', rev: 'A', op: 10, text: 'Use soft jaws' });
  assert.equal(r.json.ok, true);
  var after = fs.readFileSync(app.file('master.jsonl'), 'utf8');
  assert.ok(after.startsWith(before), 'the old lines are byte-for-byte unchanged');
  assert.equal(app.lines('master.jsonl').length, 2);
  assert.equal(JSON.parse(app.lines('master.jsonl')[1]).t, 'setup_note');
});

test('QUOTES: quotes.jsonl is append-only and the LAST line of an id is its current version', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  var q = {
    cust: 'ACME',
    pn: 'T-1',
    rev: 'A',
    qty: 5,
    ops: [{ mc: 'M05', name: 'Milling', setupH: 1, runMin: 10 }],
    status: 'draft'
  };
  var s1 = await app.post('/api/quote-save', q);
  assert.equal(s1.json.ok, true, JSON.stringify(s1.json));
  var id = s1.json.id;
  var s2 = await app.post('/api/quote-save?id=' + id, Object.assign({}, q, { id: id, qty: 9 }));
  assert.equal(s2.json.id, id);
  assert.equal(app.lines('quotes.jsonl').length, 2, 'two lines: nothing is rewritten');
  var g = await app.get('/api/quote-get?id=' + id);
  assert.equal(g.json.qty, 9, 'the newest line wins');
});

test('VAULT: one stored copy per file content (SHA-256), every use is a link line in the manifest', function () {
  var os = require('os'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-')),
    V = require('../vault')({ dir: path.join(dir, 'vault') }),
    f = path.join(dir, 'a.pdf');
  fs.writeFileSync(f, 'same bytes');
  return new Promise(function (ok, no) {
    V.put(f, { kind: 'drawing', pn: 'X', rev: 'A', pcc: '1', name: 'a.pdf' }, function (e1, r1) {
      if (e1) return no(e1);
      V.put(f, { kind: 'drawing', pn: 'X', rev: 'A', pcc: '2', name: 'a.pdf' }, function (e2, r2) {
        if (e2) return no(e2);
        try {
          assert.equal(r1.hash, r2.hash);
          assert.equal(r1.isNew, true);
          assert.equal(r2.isNew, false, 'the second put stores nothing new');
          assert.equal(V.list('X', 'A').length, 2, 'but both uses are listed');
          V.verify(function (v) {
            assert.deepEqual(v.damaged, []);
            assert.deepEqual(v.missing, []);
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
            ok();
          });
        } catch (e) {
          no(e);
        }
      });
    });
  });
});

test('GENERAL TOLERANCE: set per PCC as an event, newest wins, bad input refused, specs follow it', async function (t) {
  var fs = require('fs'),
    path = require('path');
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  await app.post('/api/job', JOB);
  await app.post('/api/event', {
    eid: 'gt-s1',
    type: 'serial_set',
    station: 'QC1',
    pcc: '90001',
    pn: 'T-1',
    rev: 'A',
    d: { start: 1, qty: 2 }
  });
  fs.mkdirSync(path.join(app.dir, 'uploads', 'crit'), { recursive: true });
  fs.writeFileSync(
    path.join(app.dir, 'uploads', 'crit', 'T-1__A.json'),
    JSON.stringify({ items: [{ no: 1, pg: 1, fx: 0.5, fy: 0.5, ar: 1, txt: '42.59' }], assign: {} })
  );
  var a = await app.get('/api/meas?pcc=90001');
  assert.equal(a.json.rec.gen, '0.1', 'the in-house standard is the default');
  assert.equal(a.json.items[0].spec.gt, 0.1);
  await app.post('/api/gentol?pcc=90001', { tol: 'm' });
  var m1 = await app.post('/api/meas?pcc=90001', {
    pcc: '90001',
    sn: 1,
    no: 1,
    val: '42.45',
    by: 'T',
    src: 'entry'
  });
  assert.equal(m1.json.pass, true, 'inside the ISO 2768-m limit when entered (ISO m set for this PCC)');
  var r = await app.post('/api/gentol?pcc=90001', { tol: '±0.1' });
  assert.equal(r.json.gen, '0.1');
  var b = await app.get('/api/meas?pcc=90001&x=1');
  assert.equal(b.json.rec.gen, '0.1');
  assert.equal(b.json.items[0].spec.gt, 0.1);
  assert.equal(
    b.json.res['1']['1'].ok,
    false,
    'a value entered earlier is re-checked against the new tolerance'
  );
  var bad = await app.post('/api/gentol?pcc=90001', { tol: 'abc' });
  assert.equal(bad.status, 400);
  var ev = app.lines('events.jsonl').filter(function (l) {
    return JSON.parse(l).type === 'gen_tol';
  });
  assert.equal(ev.length, 2, 'each change is stored as its own append-only event');
});
