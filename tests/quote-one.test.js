/* ONE-PAGE QUOTE BUILDER (quote-one.html): its calculations, and that what it saves still works for the quotations board,
   release to floor (upload.html) and quote matching. The calculation code is read from the page itself (PURE:BEGIN..PURE:END).
   Fictional data only, in temp folders made by tests/helpers.js. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  path = require('path'),
  vm = require('vm'),
  H = require('./helpers');

function pageContext() {
  var src = fs.readFileSync(path.join(H.ROOT, 'quote-one.html'), 'utf8'),
    a = src.indexOf('/* PURE:BEGIN'),
    b = src.indexOf('/* PURE:END */');
  assert.ok(a > 0 && b > a, 'pure block found in quote-one.html');
  var ctx = {};
  vm.runInNewContext(src.slice(a, b), ctx);
  return ctx;
}
function plain(x) {
  return JSON.parse(JSON.stringify(x)); /* copy out of the vm context */
}
var MACH = [
  { code: 'PRO', desc: 'Programming', kind: 'workcentre', rate: 650, setupRate: 650 },
  { code: 'Mat-S', desc: 'Material', kind: 'workcentre', rate: 450, setupRate: 450 },
  { code: 'L09', desc: 'Turn-mill', kind: 'lathe', rate: 1100, setupRate: 1100 },
  { code: 'M06', desc: '5-axis mill', kind: 'mill', rate: 1250, setupRate: 1250 },
  { code: 'M07', desc: '3-axis mill', kind: 'mill', rate: 820, setupRate: 820 },
  { code: 'FINIS', desc: 'Finishing', kind: 'workcentre', rate: 450, setupRate: 450 },
  { code: 'INSP', desc: 'Inspection', kind: 'inspection', rate: 520, setupRate: 520 },
  { code: 'ZAN1', desc: 'Anodise', kind: 'outside', rate: 0, setupRate: 0, supplier: 'CAP01' }
];
function setup(ctx) {
  ctx.M = MACH;
  ctx.HTC = [{ id: '17-4-h900', label: '17-4PH H900', tempC: 480, rampCph: 150, holdH: 1, coolH: 2 }];
  ctx.FXR = { USD: 17.45, EUR: 20.31 };
  ctx.Q = ctx.blankQuote();
  return ctx;
}
function turnbuckle(ctx) {
  var p = ctx.blankPart({ pn: 'SYN-300-01001', rev: 'NC', desc: 'Fictional turnbuckle eye', qtys: '2' });
  p.material =
    ctx.newMaterial('manual'); /* "Enter by hand": the material calc priced inside the quote margin */
  p.mat = {
    name: 'Ti 6Al-4V',
    matSize: 'ø45mm',
    partSize: 'ø42mm',
    ccy: 'USD',
    per1ft: 0,
    freight: 0,
    per1mm: 0.8,
    mmPerPart: 160
  };
  p.extras = 12;
  p.ops = [
    ctx.opFor('PRO'),
    ctx.opFor('Mat-S', { runMin: 3 }),
    ctx.opFor('L09', { setupH: 2.5, runMin: 38 }),
    ctx.opFor('M06', { setupH: 1.5, runMin: 22 }),
    ctx.opFor('FINIS', { runMin: 12 }),
    ctx.opFor('INSP', { setupH: 0.5, runMin: 6 })
  ];
  p.dispatch = '2030-01-10';
  return p;
}

test('ONE-PAGE pricing: routing + material calc + extras, margin, rounding and forex as in the previous builder', function () {
  var ctx = setup(pageContext());
  ctx.Q.margin = 35;
  ctx.Q.round = 1;
  ctx.Q.ccy = 'USD';
  ctx.Q.fxRate = 17.45;
  ctx.Q.fxBuf = 2;
  var p = turnbuckle(ctx),
    c = ctx.priceOf(p, 2);
  assert.equal(ctx.matCalc(p).cost.toFixed(2), '128.00', '160 mm x 0.80 per mm');
  assert.equal(c.mat.toFixed(2), '2233.60', 'USD material converted at the quote rate');
  assert.equal(
    c.r.setup.toFixed(2),
    '2442.50',
    'set-up spread over 2; programming and material carry no set-up'
  );
  assert.equal(c.r.run.toFixed(2), '1319.50');
  assert.equal(c.cost.toFixed(2), '6205.00');
  assert.equal(c.price, 9547, 'cost / (1 - 35%) rounded up to R1');
  assert.equal(ctx.toQuote(c.price).toFixed(2), '558.27', 'rand / (rate x (1 - 2% buffer))');
  var plate = ctx.blankPart({ pn: 'SYN-PLATE', qtys: '20, 50' });
  plate.material = ctx.newMaterial('manual');
  plate.mat = { name: '6082', ccy: 'ZAR', per1ft: 310, freight: 8, per1mm: 0, mmPerPart: 64 };
  assert.equal(ctx.matCalc(plate).cost.toFixed(2), '70.30', 'per 1 ft + 8% freight -> per mm x 64 mm');
  plate.ops = [ctx.opFor('ZAN1', { cost: 1800, per: 'batch' })];
  assert.equal(ctx.routeCost(plate, 20).out, 90, 'outside cost per batch spread over 20');
  assert.equal(ctx.routeCost(plate, 50).out, 36);
  var ht = ctx.opFor('HT-01', { kind: 'ht', htId: '17-4-h900', rate: 600, loadQty: 25, handling: 0.25 });
  assert.equal(ctx.htCycle(ht), 6.07, '(480-20)/150 + 1 h hold + 2 h cool');
  assert.equal(
    ctx.routeCost({ ops: [ht] }, 30).ht.toFixed(2),
    ((2 * (6.07 + 0.25) * 600) / 30).toFixed(2),
    '30 parts = 2 furnace loads'
  );
});

test('ONE-PAGE parts from drawings and from the client list: file names and pasted email lists', function () {
  var ctx = setup(pageContext());
  assert.deepEqual(plain(ctx.fileMeta('086002-10-MK2_HEAT_SINK_SUPPORT.pdf')), {
    pn: '086002',
    rev: '10',
    desc: 'MK2 Heat Sink Support'
  });
  assert.equal(ctx.fileMeta('SWS-111-00092330_BOBSTAY_LOCK_BULLET.pdf').pn, 'SWS-111-00092330');
  assert.equal(
    ctx.fileMeta('Customer drawing.pdf').pn,
    'Customer drawing',
    'unknown pattern: the whole name, to correct by hand'
  );
  var lines = plain(
    ctx.parsePaste('027887-5 Fictional Main Body Lower x 10\n029576-12  Fictional Sensor Plate x 10')
  );
  assert.deepEqual(
    lines.map(function (r) {
      return [r.pn, r.rev, r.qtys, r.desc];
    }),
    [
      ['027887', '5', '10', 'Fictional Main Body Lower'],
      ['029576', '12', '10', 'Fictional Sensor Plate']
    ]
  );
  var table = plain(
    ctx.parsePaste(
      'Part #\tRev\tQty\tDescription\tFinish\tUnit Price\nSYN-256-0214\tNC\t2\tFictional body\tPolished\t'
    )
  );
  assert.deepEqual(
    [table[0].pn, table[0].rev, table[0].qtys, table[0].finish],
    ['SYN-256-0214', 'NC', '2', 'Polished']
  );
  var q = plain(ctx.parsePaste('Quantity\tPart Description\tMaterial\n20\tFictional stemball\tNitronic HS'));
  assert.deepEqual([q[0].qtys, q[0].desc, q[0].mat], ['20', 'Fictional stemball', 'Nitronic HS']);
  assert.deepEqual(plain(ctx.qtyList('20, 50, 20')), [20, 50], 'several quantities, duplicates dropped');
  var np = ctx.blankPart(lines[0]);
  assert.deepEqual(
    plain(np.ops).map(function (o) {
      return o.mc;
    }),
    ['PRO', 'Mat-S', 'FINIS', 'INSP'],
    'a new part starts with the basic routing'
  );
  assert.equal(np.material.mode, 'stock', 'a new part starts with material from stock');
  assert.deepEqual(plain(ctx.partNeeds(np)), [
    'material',
    'material markup %',
    'machining in the routing',
    'dispatch date'
  ]);
});

test('ONE-PAGE opens quotes saved by the previous builder without changing their material cost', function () {
  var ctx = setup(pageContext());
  var old = {
    id: 'Q-2030-0001',
    status: 'sent',
    cust: 'Fictional Co',
    margin: 30,
    pn: 'SYN-OLD-1',
    orderQty: 4,
    qtys: [1, 5, 10, 25],
    mat: { mode: 'mm', desc: '6082 bar', costPerMm: 2.5, partLen: 100, allow: 3, waste: 5 },
    ops: [{ mc: 'M07', setupH: 1, runMin: 10, rate: 820 }],
    parts: []
  };
  var Qn = ctx.normQuote(old);
  assert.equal(Qn.parts.length, 1, 'a single-part quote becomes one part');
  assert.deepEqual(plain(Qn.parts[0].qtys), [4], 'the ordered quantity is kept');
  assert.equal(
    ctx.matCalc(Qn.parts[0]).cost.toFixed(3),
    (103 * 2.5 * 1.05).toFixed(3),
    '(length + allowance) x cost/mm x (1 + waste)'
  );
  assert.equal(Qn.parts[0].ops[0].setupRate, 820, 'missing set-up rate falls back to the rate, as before');
  var piece = ctx.normQuote({
    parts: [{ pn: 'SYN-OLD-2', mat: { mode: 'piece', pieceCost: 80, waste: 10 } }]
  });
  assert.equal(ctx.matCalc(piece.parts[0]).cost.toFixed(2), '88.00', 'piece cost x (1 + waste)');
});

test('ONE-PAGE saves a record the board, quote matching and release to floor still read', async function (t) {
  var ctx = setup(pageContext());
  ctx.Q.cust = 'Fictional Rigging Co';
  ctx.Q.ref = 'Job SYN-41870';
  ctx.Q.req = '2030-01-15';
  var a1 = turnbuckle(ctx);
  a1.draw = { file: '0123456789abcdef', name: 'SYN-300-01001-NC.pdf' };
  var a2 = ctx.blankPart({ pn: 'SYN-027-90001', rev: '3', desc: 'Fictional sensor plate', qtys: '20, 50' });
  a2.material = ctx.newMaterial('manual');
  a2.mat = { name: '6082', ccy: 'ZAR', per1ft: 310, freight: 8, per1mm: 0, mmPerPart: 64 };
  a2.ops = [
    ctx.opFor('PRO'),
    ctx.opFor('M07', { setupH: 1, runMin: 9 }),
    ctx.opFor('ZAN1', { cost: 1800, per: 'batch' }),
    ctx.opFor('INSP', { runMin: 2 })
  ];
  ctx.Q.parts = [a1, a2];
  var rec = plain(ctx.toRecord(ctx.Q, '2030-01-01'));
  assert.equal(rec.nParts, 2);
  assert.equal(rec.pn, 'SYN-300-01001', 'part 1 also at the top level, as the previous builder saved it');
  assert.equal(rec.parts[1].orderQty, 0, 'several quantities asked: no single order quantity yet');
  assert.equal(rec.parts[1].qtyAsked, '20, 50');
  assert.equal(rec.parts[0].qc.on, false, 'inspection is not priced from the drawing');
  assert.equal(rec.parts[0].mat.costPerMm, 13.96, 'cost per mm in rand for the job pack (0.80 USD x 17.45)');
  assert.equal(
    rec.summary[0].wd,
    7,
    'working days after Tue 1 Jan 2030 up to the promised dispatch on Thu 10 Jan (2-4 and 7-10 Jan); release turns this into the due date'
  );

  var app = await H.start({ open: false });
  t.after(function () {
    return app.clean();
  });
  var now = Date.now();
  fs.writeFileSync(
    app.file('devices.json'),
    JSON.stringify({
      QS: { did: 'QS', machine: 'Quote 1', ip: '127.0.0.1', updated: now },
      MG: { did: 'MG', machine: 'Management 1', ip: '127.0.0.1', updated: now },
      OP: { did: 'OP', machine: 'M05', ip: '127.0.0.1', updated: now }
    })
  );
  var QS = { Cookie: 'did=QS' },
    MG = { Cookie: 'did=MG' };
  assert.equal((await app.get('/quote-one', QS)).status, 200);
  assert.equal((await app.get('/quote-one', MG)).status, 200, 'Management opens it (read-only in the page)');
  assert.equal((await app.get('/quote-one', { Cookie: 'did=OP' })).status, 403, 'machine tablet refused');
  assert.equal((await app.get('/quote-one')).status, 403, 'unknown browser refused');

  var saved = await app.post('/api/quote-save', rec, QS);
  assert.equal(saved.json.ok, true, saved.text);
  var list = (await app.get('/api/quote-list', MG)).json;
  assert.equal(list[0].nParts, 2, 'board: two parts');
  assert.deepEqual(
    list[0].parts.map(function (p) {
      return p.pn + ':' + p.qty;
    }),
    ['SYN-300-01001:2', 'SYN-027-90001:0'],
    'board: part numbers and order quantities'
  );
  assert.equal(list[0].value, rec.value, 'board: value');
  var m2 = (await app.get('/api/quote-match?pn=SYN-027-90001', MG)).json.quote;
  assert.ok(m2 && m2.id === saved.json.id, 'quote matching finds the second part');
  assert.deepEqual(
    m2.ops.map(function (o) {
      return o.mc + ':' + o.mkind;
    }),
    ['PRO:workcentre', 'M07:mill', 'ZAN1:outside', 'INSP:inspection'],
    'matched part carries its own routing with machine kinds'
  );
  var src = fs.readFileSync(path.join(H.ROOT, 'upload.html'), 'utf8'),
    s = src.indexOf('function routeOf('),
    e = src.indexOf('\n        function render()', s),
    rctx = { window: { ML: { Mill: ['M07'], Lathe: ['L09'], Wire: [], 'Heat treat': [] } }, ML: {} };
  vm.runInNewContext(src.slice(s, e) + '\nthis.routeOf = routeOf;', rctx);
  assert.deepEqual(
    plain(rctx.routeOf(m2, 20)).map(function (r) {
      return r.wc + ':' + r.mc + ':' + r.h;
    }),
    ['Mill:M07:4'],
    'release to floor builds the job routing from it (machining only, as before)'
  );
  var back = ctx.normQuote((await app.get('/api/quote-get?id=' + saved.json.id, QS)).json);
  assert.deepEqual(plain(back.parts[1].qtys), [20, 50], 'reopening keeps both quantities');
  assert.equal(back.parts[0].draw.file, '0123456789abcdef', 'and each part keeps its drawing');
  assert.equal(back.parts[0].dispatch, '2030-01-10');
  assert.equal(ctx.matCalc(back.parts[0]).cost.toFixed(2), '128.00', 'and its material calc');
});
