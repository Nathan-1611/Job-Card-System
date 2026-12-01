/* STAGE A CHARACTERISATION: records what the ORIGINAL system does today, chain by chain, so a later refactor can prove it kept it.
   These tests describe current behaviour, including behaviour that may later be judged a defect (those are marked OBSERVED and are
   listed in docs/stage-a/ACCEPTANCE-CHECKLIST.md as open rules). Do not "fix" an OBSERVED assertion without a recorded decision.
   All data is fictional and lives only in the temp folder that tests/helpers.js creates. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  H = require('./helpers');

var EN = 0;
function job(over) {
  return Object.assign(
    {
      pcc: '79001',
      po: 'SYNTHETIC-PO',
      cust: 'Fictional Customer',
      pn: 'SYN-PART-1',
      part: 'Fictional bracket',
      qty: 10,
      rev: 'A',
      dueDate: '2030-01-04',
      route: [
        { n: 30, wc: 'Heat treat', name: 'Heating', h: 2 },
        { n: 10, wc: 'Heat treat', name: 'Heating', h: 2 },
        { n: 20, wc: 'Mill', mc: 'M05', name: 'Cutting', h: 1.5 },
        { n: 40, wc: 'Lathe', name: 'Cooling', h: 1 }
      ]
    },
    over || {}
  );
}
function ev(type, op, d, over) {
  return Object.assign(
    {
      eid: 'stage-a-' + Date.now() + '-' + ++EN,
      station: 'M05',
      pcc: '79001',
      pn: 'SYN-PART-1',
      rev: 'A',
      type: type,
      opNo: op,
      opName: 'op ' + op,
      by: 'F1',
      byName: 'Fictional Operator',
      d: d || {},
      clientTime: Date.now()
    },
    over || {}
  );
}
async function post(app, list) {
  for (var i = 0; i < list.length; i++) {
    var r = await app.post('/api/event', list[i]);
    assert.equal(r.status, 200, list[i].type + ': ' + r.text);
  }
}
function events(app, file) {
  return app.lines(file || 'events.jsonl').map(function (l) {
    return JSON.parse(l);
  });
}
function jobIn(list, pcc) {
  return (list || []).filter(function (j) {
    return j.no === pcc;
  })[0];
}
/* OBSERVED: /api/jobs and /api/flow answers are cached for about 3 s, so a change can take that long to show.
   Poll the same way a tablet does (it re-reads every ~3 s) instead of asserting on the very next read. */
async function eventually(fn, what) {
  var last;
  for (var i = 0; i < 20; i++) {
    last = await fn();
    if (last) return last;
    await new Promise(function (ok) {
      setTimeout(ok, 250);
    });
  }
  assert.fail('not seen within 5 s: ' + what);
}

test('CHAIN release: a valid release appends one job_release; route sorted by op number; repeated work centre kept as separate steps', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  var r = await app.post('/api/job', job());
  assert.equal(r.json.ok, true, r.text);
  var log = events(app);
  assert.equal(log.length, 1);
  assert.equal(log[0].type, 'job_release');
  assert.equal(log[0].station, 'RELEASE');
  assert.ok(log[0].serverTime > 0 && log[0].seq === 1, 'server stamps time and seq');
  var j = jobIn((await app.get('/api/jobs')).json, '79001');
  assert.ok(j && j.released, 'released job is listed for the floor');
  assert.deepEqual(
    j.route.map(function (s) {
      return s.n + ':' + s.wc;
    }),
    ['10:Heat treat', '20:Mill', '30:Heat treat', '40:Lathe'],
    'route is sorted by operation number; two Heat treat steps keep their own numbers'
  );
  assert.equal(j.h, 6.5, 'planned hours are the sum of the route');
  assert.equal(j.due, 'Fri', 'weekday is derived from the due date');
});

test('CHAIN release validation: bad releases are refused and append nothing', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  var bad = [
    [{ pcc: '79 001' }, /PCC number/],
    [{ pn: '' }, /Part number/],
    [{ qty: 0 }, /Quantity/],
    [{ dueDate: '' }, /due date/],
    [{ route: [] }, /at least one operation/],
    [{ route: [{ n: 10, wc: 'Paint', h: 1 }] }, /Mill, Lathe, Wire or Heat treat/],
    [
      {
        route: [
          { n: 10, wc: 'Mill', h: 1 },
          { n: 10, wc: 'Lathe', h: 1 }
        ]
      },
      /used twice/
    ],
    [{ route: [{ n: 10, wc: 'Mill', h: 0 }] }, /estimated hours/],
    [{ route: [{ n: 10, wc: 'Mill', mc: 'L02', h: 1 }] }, /not a Mill machine/]
  ];
  for (var i = 0; i < bad.length; i++) {
    var r = await app.post('/api/job', job(bad[i][0]));
    assert.equal(r.status, 400, JSON.stringify(bad[i][0]));
    assert.match(r.json.err, bad[i][1]);
  }
  assert.equal(events(app).length, 0, 'nothing reached the log');
  var frac = await app.post('/api/job', job({ qty: 2.6 }));
  assert.equal(frac.json.ok, true, 'OBSERVED: a fractional quantity is rounded, not refused');
  assert.equal(jobIn((await app.get('/api/jobs')).json, '79001').qty, 3);
});

test('CHAIN amendment and withdraw: OBSERVED re-release replaces the route (latest wins, both lines kept); withdraw hides the job', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  await app.post('/api/job', job());
  var r2 = await app.post(
    '/api/job',
    job({ qty: 12, route: [{ n: 10, wc: 'Wire', h: 3, name: 'Wire cut' }] })
  );
  assert.equal(
    r2.json.ok,
    true,
    'OBSERVED: releasing the same PCC again is accepted (no amendment record or reason)'
  );
  var j = jobIn((await app.get('/api/jobs')).json, '79001');
  assert.equal(j.qty, 12);
  assert.equal(j.route.length, 1, 'the newest release is the job everyone sees');
  assert.equal(
    events(app).filter(function (e) {
      return e.type === 'job_release';
    }).length,
    2,
    'the earlier release stays in the log'
  );
  var w = await app.post('/api/job?withdraw=1', { pcc: '79001' });
  assert.equal(w.json.ok, true);
  assert.equal(events(app).slice(-1)[0].type, 'job_withdraw', 'withdraw is a new event, nothing is deleted');
  await eventually(async function () {
    return !jobIn((await app.get('/api/jobs')).json, '79001');
  }, 'a withdrawn job leaves the floor list');
});

test('CHAIN floor execution: shift, start, setup sign, first article, counts, scrap, complete -> flow and monitor', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  await app.post('/api/job', job());
  await post(app, [
    ev('shift_start', null, { id: 'F1', name: 'Fictional Operator' }, { pcc: '' }),
    ev('pcc_start', 20),
    ev('timer_start', 20, { k: 'setup' }),
    ev('sign', 20, { k: 'setup', n: 'Fictional Operator', id: 'F1' }),
    ev('timer_start', 20, { k: 'fa' }),
    ev('fa_sent', 20),
    ev('timer_start', 20, { k: 'running' }),
    ev('count', 20, { n: 4, q: 10 }),
    ev('scrap', 20, { part: 'Fictional bracket', qty: 10 }),
    ev('count', 20, { n: 5, q: 10 }),
    ev('op_complete', 20)
  ]);
  var f = (await app.get('/api/flow')).json['79001']['20'];
  assert.equal(f.station, 'M05');
  assert.deepEqual(f.made, { M05: 9 }, 'good parts per station');
  assert.deepEqual(f.scr, { M05: 1 }, 'one scrap event = one scrapped part');
  assert.ok(f.started && f.done, 'op 20 started and done');
  var m = (await app.get('/api/monitor')).json.p['79001'].ops['20'];
  assert.equal(m.cnt, 9);
  assert.equal(m.scr, 1);
  assert.equal(m.qty, 10);
  /* OBSERVED (server): the route order and the batch quantity are enforced only by the tablet page.
     Op 20 ran before op 10 was touched, and op_complete was accepted at 9 good + 1 scrap of 10. */
  assert.equal((await app.get('/api/flow')).json['79001']['10'], undefined, 'op 10 never started');
  /* a correction count (negative n) is accepted as a new event */
  await post(app, [ev('count', 20, { n: -2, q: 10 })]);
  await eventually(async function () {
    return (await app.get('/api/flow')).json['79001']['20'].made.M05 === 7;
  }, 'a correction (negative count) is a new event that lowers the good count');
});

test('CHAIN scrap review: every scrap event opens a QC review item; QC disposition moves it to the nonconformance register', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  await app.post('/api/job', job({ route: [{ n: 10, wc: 'Mill', mc: 'M05', name: 'Cutting', h: 1 }] }));
  var sc = ev('scrap', 10, { part: 'Fictional bracket', qty: 10, sn: 4 });
  await post(app, [ev('timer_start', 10, { k: 'running' }), ev('count', 10, { n: 3, q: 10 }), sc]);
  var items = function (q) {
    return q.items.filter(function (i) {
      return i.pcc === '79001';
    });
  };
  var q1 = (await app.get('/api/qcqueue')).json;
  assert.equal(items(q1).length, 1, 'one review item per scrap event');
  assert.equal(items(q1)[0].kind, 'ar');
  assert.equal(items(q1)[0].rn, sc.eid, 'the review is keyed by the scrap event id');
  assert.equal(items(q1)[0].sn, 4, 'the scrapped serial is carried');
  await post(app, [
    ev(
      'qc_release',
      10,
      { rn: sc.eid, kind: 'ar', from: 'M05', cat: 'Dimension', cause: 'Fictional cause', action: 'Remake' },
      { station: 'QC1', byName: 'Fictional Inspector' }
    )
  ]);
  var q2 = (await app.get('/api/qcqueue')).json;
  assert.equal(items(q2).length, 0, 'disposed review leaves the queue');
  var reg = q2.regulatory.filter(function (r) {
    return r.pcc === '79001';
  });
  assert.equal(reg.length, 1, 'and is kept in the nonconformance register');
  assert.equal(reg[0].cause, 'Fictional cause');
  assert.equal(reg[0].by, 'Fictional Inspector');
});

test('CHAIN finals: a last-operation QC request waits for inspection; QC finals release marks close-out finals', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  await app.post('/api/job', job({ route: [{ n: 10, wc: 'Mill', mc: 'M05', name: 'Cutting', h: 1 }] }));
  await post(app, [
    ev('timer_start', 10, { k: 'running' }),
    ev('count', 10, { n: 10, q: 10 }),
    ev('op_complete', 10)
  ]);
  var before = (await app.get('/api/closeout')).json.pos[0].pccs[0];
  assert.equal(before.finals, null);
  assert.equal(before.ready, false);
  await post(app, [
    ev('qc_request', 10, { rn: 'r1', stage: 'deburring', qty: 10, from: 'M05', pn: 'SYN-PART-1', rev: 'A' })
  ]);
  var q = (await app.get('/api/qcqueue')).json,
    mine = q.items.concat(q.waiting).filter(function (i) {
      return i.pcc === '79001';
    });
  assert.ok(mine.length >= 1, 'the QC request is visible to inspection: ' + JSON.stringify(q));
  await post(app, [
    ev('qc_claim', 10, { rn: 'r1', kind: 'finals' }, { station: 'QC1', byName: 'Fictional Inspector' }),
    ev('qc_release', 10, { rn: 'r1', kind: 'finals' }, { station: 'QC1', byName: 'Fictional Inspector' })
  ]);
  var after = (await app.get('/api/closeout')).json.pos[0].pccs[0];
  assert.ok(
    after.finals && after.finals.by === 'Fictional Inspector',
    'finals recorded with who released them'
  );
  assert.equal(after.ready, false, 'finals alone do not make a PCC ready to close');
});

test('CHAIN close-out gate: a non-test PCC needs finals + documents + pack; then it closes, archives and can be reopened', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  await app.post('/api/job', job({ route: [{ n: 10, wc: 'Mill', name: 'Cutting', h: 1 }] }));
  await post(app, [ev('count', 10, { n: 10, q: 10 })]);
  var noName = await app.post('/api/closeout/close', { pccs: ['79001'] });
  assert.equal(noName.status, 400, 'the person closing must give a name');
  var refused = await app.post('/api/closeout/close', { pccs: ['79001'], by: 'Fictional Manager' });
  assert.deepEqual(refused.json.closed, []);
  assert.match(refused.json.failed[0].err, /QC finals, documents checked, pack complete/);
  await post(app, [ev('qc_release', 10, { kind: 'finals' }, { station: 'QC1' })]);
  for (var item of ['docs', 'pack']) {
    var s = await app.post('/api/closeout/set', {
      pcc: '79001',
      item: item,
      on: true,
      by: 'Fictional Manager'
    });
    assert.equal(s.json.ok, true, s.text);
  }
  var st = (await app.get('/api/closeout')).json.pos[0].pccs[0];
  assert.equal(st.ready, true, 'finals + docs + pack = ready');
  var c = await app.post('/api/closeout/close', { pccs: ['79001'], by: 'Fictional Manager' });
  assert.deepEqual(c.json.closed, ['79001'], c.text);
  assert.ok(
    !events(app).some(function (e) {
      return e.pcc === '79001';
    }),
    'the PCC left the live log'
  );
  assert.equal(jobIn((await app.get('/api/jobs')).json, '79001'), undefined, 'and the floor list');
  var ledger = events(app, 'archive/closed-pccs.jsonl');
  assert.equal(ledger.slice(-1)[0].pcc, '79001', 'the close is in the ledger');
  var re = await app.post('/api/closeout/reopen', { pcc: '79001', by: 'Fictional Manager' });
  assert.equal(re.json.ok, true, re.text);
  assert.ok(
    events(app).some(function (e) {
      return e.pcc === '79001' && e.type === 'job_release';
    }),
    'reopen moves the history back into the live log'
  );
  await eventually(async function () {
    return jobIn((await app.get('/api/jobs')).json, '79001');
  }, 'the reopened job is back on the floor');
});

test('CHAIN permissions: release and close-out need a Management device; OBSERVED the event endpoint accepts any type from any browser', async function (t) {
  var app = await H.start({ open: false });
  t.after(function () {
    return app.clean();
  });
  var now = Date.now();
  fs.writeFileSync(
    app.file('devices.json'),
    JSON.stringify({
      MG: { did: 'MG', machine: 'Management 1', ip: '127.0.0.1', updated: now },
      OP: { did: 'OP', machine: 'M05', ip: '127.0.0.1', updated: now }
    })
  );
  var anonRel = await app.post('/api/job', job());
  assert.equal(anonRel.status, 403);
  var opRel = await app.post('/api/job', job(), { Cookie: 'did=OP' });
  assert.equal(opRel.status, 403, 'a machine tablet cannot release');
  var mg = await app.post('/api/job', job(), { Cookie: 'did=MG' });
  assert.equal(mg.json.ok, true);
  var opClose = await app.post('/api/closeout/close', { pccs: ['79001'], by: 'x' }, { Cookie: 'did=OP' });
  assert.notEqual(opClose.status, 200, 'a machine tablet cannot close off');
  /* OBSERVED: no device check on /api/event. An unregistered browser can post a QC finals release
     under any station name, and the server keeps it. Recorded as open rule R-SEC-1. */
  var anonQc = await app.post('/api/event', ev('qc_release', 10, { kind: 'finals' }, { station: 'QC1' }));
  assert.equal(anonQc.json.ok, true);
  assert.equal(events(app).slice(-1)[0].type, 'qc_release');
});
