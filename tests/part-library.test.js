/* PART LIBRARY (stage L1, 2 Dec 2026): number entry and pricing (partcalc.js, rule part-v2), the library routes and
   their roles (partlib.js), and the customer quote made from library parts (quote-new.html) still working for the
   quotations board, issuing and release to floor. The shared quote calculation is exercised with fictional data. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  path = require('path'),
  vm = require('vm'),
  H = require('./helpers'),
  PC = require('../partcalc.js'),
  QENQ = require('../quoteenq.js');

var MACH = [
  { code: 'PRO', kind: 'workcentre' },
  { code: 'MM1', kind: 'workcentre' },
  { code: 'FINIS', kind: 'workcentre' },
  { code: 'INSP', kind: 'inspection' },
  { code: 'M05', kind: 'mill' },
  { code: 'ZAN1', kind: 'outside' },
  { code: 'HT-01', kind: 'ht' }
];
var HTC = [{ id: '17-4-h900', label: '17-4PH H900', tempC: 480, rampCph: 150, holdH: 1, coolH: 2 }];
function op(mc, o) {
  return Object.assign(
    { mc: mc, name: mc, kind: '', setupH: '0', runMin: '0', rate: '500', setupRate: '500' },
    o || {}
  );
}
/* the part checked by hand in the browser: by-hand material, minutes typed as 45 / 7 1/2 / 1h30 / 12,5 */
function bracket() {
  return {
    pn: 'SYN-100234',
    rev: '2',
    name: 'Fictional bracket',
    qtys: [1, 10, 25],
    mat: {
      name: 'Fictional 6082',
      ccy: 'ZAR',
      per1ft: '0',
      freight: '0',
      per1mm: '0.15',
      mmPerPart: '120.5'
    },
    material: { v: 1, mode: 'manual', markupPct: '20' },
    routingMarkupPct: '25',
    coat: '0',
    extras: '0',
    extrasPer: 'part',
    ops: [
      op('PRO', { setupH: '1' }) /* programming carries no set-up: this hour must not be charged */,
      op('MM1', { setupH: '0.75', runMin: '7.5' }),
      op('FINIS', { setupH: '1.5', runMin: '12.5' }),
      op('INSP', { rate: '365', setupRate: '365' })
    ]
  };
}
/* a Stock-material part with outside work per batch, heat treatment per furnace load and bought-in per batch */
function spacer() {
  return {
    pn: 'SYN-100567',
    rev: 'A',
    name: 'Fictional spacer',
    qtys: [10],
    mat: { ccy: 'ZAR' },
    material: {
      v: 1,
      mode: 'stock',
      piece: {
        mid: 'SYN-0042',
        description: 'Fictional 6082 round bar',
        size: 'OD 12 mm',
        onHand: { amount: '1000', unit: 'MM' }
      },
      landed: {
        unitCost: '0.1234567890',
        currency: 'ZAR',
        basis: 'MM',
        source: 'STOCK_RECORDED',
        reason: ''
      },
      required: { amount: '30', unit: 'MM' },
      markupPct: '15'
    },
    routingMarkupPct: '10',
    coat: '5',
    extras: '100',
    extrasPer: 'batch',
    ops: [
      op('M05', { setupH: '0.5', runMin: '4', rate: '650', setupRate: '650' }),
      op('ZAN1', { kind: 'outside', cost: '300', per: 'batch' }),
      op('HT-01', { kind: 'ht', htId: '17-4-h900', rate: '400', loadQty: '25', handling: '0.25' })
    ]
  };
}

test('PART number entry: dot or comma decimals, fractions, mixed numbers; minutes with hours or seconds', function () {
  function v(t) {
    var r = PC.parseNum(t);
    return r.ok ? r.value : 'bad';
  }
  assert.equal(v('2.5'), 2.5);
  assert.equal(v('2,5'), 2.5, 'a lone comma is the decimal mark');
  assert.equal(v('.5'), 0.5);
  assert.equal(v('1/2'), 0.5);
  assert.equal(v('3/8'), 0.375);
  assert.equal(v('1 1/2'), 1.5);
  assert.equal(v('1-1/2'), 1.5);
  assert.equal(v('1 234,5'), 1234.5, 'spaces between thousands');
  assert.equal(v('1,234.5'), 1234.5, 'comma thousands only when a dot decimal follows');
  assert.equal(v('-2,5'), -2.5);
  assert.equal(v('1/0'), 'bad');
  assert.equal(v('abc'), 'bad');
  assert.equal(v('12 5'), 'bad', 'two numbers are not read as one');
  assert.deepEqual(PC.parseNum('  '), { ok: true, empty: true, value: 0 });
  function m(t) {
    var r = PC.parseMinutes(t);
    return r.ok ? r.value : 'bad';
  }
  assert.equal(m('45'), 45);
  assert.equal(m('12,5'), 12.5);
  assert.equal(m('7 1/2'), 7.5);
  assert.equal(m('1h30'), 90);
  assert.equal(m('1h 30m'), 90);
  assert.equal(m('1.5h'), 90);
  assert.equal(m('2 h'), 120);
  assert.equal(m('90s'), 1.5);
  assert.equal(m('20 min'), 20);
  assert.equal(m('soon'), 'bad');
  assert.equal(PC.store(1.5), '1.5');
  assert.equal(PC.store(1 / 3), '0.3333333333');
  assert.equal(PC.store(100), '100');
  assert.equal(PC.store(-1e-12), '0');
  assert.equal(PC.store(90 / 60), '1.5', 'set-up minutes are stored as hours for the floor (90 min = 1.5 h)');
  assert.deepEqual(PC.qtyList('1, 10, 25'), [1, 10, 25]);
  assert.deepEqual(PC.qtyList('10; 10 5'), [10, 5], 'duplicates dropped, order kept');
  assert.deepEqual(PC.qtyList([0, -3, 2.4]), [2]);
});

test('PART pricing (part-v2): material and routing each with their own markup, bought-in at cost, no quote margin', function () {
  var C = PC.make({ machines: MACH, ht: HTC, fx: { USD: 18 } }),
    p = bracket();
  var r1 = C.price(p, 1);
  assert.equal(r1.rule, 'part-v2');
  assert.equal(r1.routing.detail.setupMin, 135, 'set-up 45 + 90 min; programming set-up not charged');
  assert.equal(r1.routing.cost.toFixed(2), '1291.67', '135 min x R500/h + 20 min run x R500/h');
  assert.equal(r1.material.cost.toFixed(3), '18.075', 'R0.15/mm x 120.5 mm');
  assert.equal(r1.material.selling.toFixed(2), '21.69', '+ 20% material markup');
  assert.equal(r1.routing.selling.toFixed(2), '1614.58', '+ 25% routing markup');
  assert.equal(r1.price.toFixed(2), '1636.27');
  assert.equal(r1.marginPct.toFixed(1), '20.0', 'margin is shown, not entered');
  assert.equal(C.price(p, 10).price.toFixed(2), '370.65', 'set-up shared by the batch');
  assert.equal(C.price(p, 34).routing.cost.toFixed(2), '199.75', 'any batch size, e.g. 34');
  var s = C.summary(p);
  assert.deepEqual(
    s.perQty.map(function (r) {
      return r.q + ':' + r.price;
    }),
    ['1:1636.27', '10:370.65', '25:286.27'],
    'the quantities at the top are what the part is priced at'
  );
  assert.deepEqual(s.needs, []);

  var b = C.price(spacer(), 10);
  assert.equal(C.htCycle(spacer().ops[2]), 6.07, 'furnace cycle from the heat-treat catalogue');
  assert.equal(
    b.routing.cost.toFixed(2),
    '358.63',
    'set-up/10 + run + outside per batch/10 + one furnace load/10'
  );
  assert.equal(b.material.cost.toFixed(4), '3.7037', 'Stock recorded cost x 30 mm');
  assert.equal(b.boughtIn.cost, 15, 'coating 5 per part + extras 100 per batch of 10');
  assert.equal(
    (b.price - b.material.selling - b.routing.selling).toFixed(6),
    '15.000000',
    'bought-in carries no markup'
  );
  assert.equal(b.price.toFixed(2), '413.76');

  var usd = bracket();
  usd.mat = { ccy: 'USD', per1ft: '10', freight: '10', per1mm: '0', mmPerPart: '100' };
  assert.equal(
    C.price(usd, 1).material.cost.toFixed(2),
    '64.96',
    'by hand: USD 10/ft + 10% freight, per mm x 100 mm x 18'
  );
  usd.mat.ccy = 'GBP';
  assert.deepEqual(C.needs(usd), ['exchange rate for the material currency']);
});

test('PART needs: what stops a part being priced is named, a 0% markup is a valid entry', function () {
  var C = PC.make({ machines: MACH, ht: HTC, fx: {} });
  assert.deepEqual(C.needs({}), [
    'part number',
    'quantity',
    'material',
    'material markup %',
    'routing markup %',
    'machine time in the routing'
  ]);
  var p = bracket();
  p.material.markupPct = '0';
  p.routingMarkupPct = '0';
  assert.deepEqual(C.needs(p), []);
  p.ops = [op('PRO', { setupH: '2', runMin: '30' })];
  assert.deepEqual(C.needs(p), ['machine time in the routing'], 'programming alone is not machine time');
  var s = spacer();
  s.material.landed.unitCost = '';
  assert.deepEqual(C.needs(s), ['our material cost']);
  s = spacer();
  s.material.required.unit = 'G';
  assert.deepEqual(C.needs(s), ['material per part in the unit the cost is in']);
  s = spacer();
  s.material.landed.source = 'MANUAL_OVERRIDE';
  assert.deepEqual(C.needs(s), ['reason for the changed material cost']);
});

test('PART LIBRARY routes: Quote station makes parts, Management views, prices worked out on the server', async function (t) {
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
    MG = { Cookie: 'did=MG' },
    OP = { Cookie: 'did=OP' };
  for (var pg of ['/part-library', '/part-edit', '/quote-new']) {
    assert.equal((await app.get(pg, QS)).status, 200, pg + ' at the Quote station');
    assert.equal((await app.get(pg, MG)).status, 200, pg + ' viewed by Management');
    assert.equal((await app.get(pg, OP)).status, 403, pg + ' refused on a machine tablet');
    assert.equal((await app.get(pg)).status, 403, pg + ' refused for an unknown browser');
  }
  assert.equal((await app.get('/api/partlib/list', OP)).status, 403);
  assert.equal((await app.get('/partcalc.js')).status, 200);
  assert.match((await app.get('/quote-logo.png', QS)).headers['content-type'], /image\/png/);

  var body = bracket();
  body.ops[1].setupH = '0,75'; /* the server reads typed numbers the same way */
  body.ops[1].runMin = '7 1/2';
  body.computed = { perQty: [{ q: 1, price: 1 }] }; /* totals from the browser are never trusted */
  assert.equal(
    (await app.post('/api/partlib/save', { part: body }, MG)).status,
    403,
    'Management cannot make parts'
  );
  var nopn = await app.post('/api/partlib/save', { part: { name: 'x' } }, QS);
  assert.equal(nopn.json.code, 'NO_PN');
  var s1 = await app.post('/api/partlib/save', { part: body }, QS);
  assert.equal(s1.json.ok, true, s1.text);
  assert.equal(s1.json.id, 'P-00001');
  assert.equal(s1.json.v, 1);
  var part = s1.json.part;
  assert.equal(part.ops[1].setupH, '0.75');
  assert.equal(part.ops[1].runMin, '7.5');
  assert.match(part.uid, /^pl-/);
  assert.equal(part.computed.perQty[0].price, 1636.27, 'priced again on the server');
  assert.deepEqual(part.demoQtys, [1, 5, 10, 20, 50, 100], 'standard batch sizes when none are given');

  var list = (await app.get('/api/partlib/list', MG)).json;
  assert.equal(list.edit, false, 'Management view is read-only');
  assert.equal(list.items[0].price, 1636.27);
  assert.equal(list.items[0].routing, 1291.67);
  assert.equal(list.items[0].material, 18.08);
  assert.equal((await app.get('/api/partlib/list', QS)).json.edit, true);
  assert.equal(
    (await app.get('/api/partlib/list?q=bracket%201002', QS)).json.items.length,
    1,
    'search by name and number'
  );
  assert.equal((await app.get('/api/partlib/list?q=spacer', QS)).json.items.length, 0);

  var dup = bracket();
  dup.pn = 'syn-100234 ';
  var d1 = await app.post('/api/partlib/save', { part: dup }, QS);
  assert.equal(d1.status, 409);
  assert.equal(d1.json.code, 'DUPLICATE', 'one library part per number + revision, any case');
  assert.equal(d1.json.id, 'P-00001');
  var upd = JSON.parse(JSON.stringify(part));
  upd.routingMarkupPct = '30';
  var stale = await app.post('/api/partlib/save', { part: upd, base: 0 }, QS);
  assert.equal(stale.json.code, 'CHANGED', 'a save over someone else’s later save is refused');
  var s2 = await app.post('/api/partlib/save', { part: upd, base: 1 }, QS);
  assert.equal(s2.json.v, 2);
  assert.equal(s2.json.part.uid, part.uid, 'the part keeps its uid across versions');
  assert.equal(s2.json.part.computed.perQty[0].price, 1700.86);

  /* drawing preview */
  var jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  assert.equal((await app.post('/api/partlib/thumb?draw=0123456789abcdef', jpg, MG)).status, 403);
  assert.equal(
    (await app.post('/api/partlib/thumb?draw=0123456789abcdef', Buffer.from('nope'), QS)).status,
    400
  );
  assert.equal((await app.post('/api/partlib/thumb?draw=../../x', jpg, QS)).status, 400);
  assert.equal((await app.post('/api/partlib/thumb?draw=0123456789abcdef', jpg, QS)).json.ok, true);
  var th = await app.get('/api/partlib/thumb?draw=0123456789abcdef', MG);
  assert.equal(th.status, 200);
  assert.match(th.headers['content-type'], /image\/jpeg/);

  /* ballooned drawing: stored under part number + revision, the key the floor's balloon library uses */
  var pdf = Buffer.from('%PDF-1.4 fictional ballooned drawing');
  assert.equal((await app.get('/api/partlib/balloon?id=P-00001&meta=1', QS)).json.found, false);
  assert.equal((await app.post('/api/partlib/balloon?id=P-00001', pdf, MG)).status, 403);
  assert.equal((await app.post('/api/partlib/balloon?id=P-00001', Buffer.from('nope'), QS)).status, 400);
  var b1 = await app.post('/api/partlib/balloon?id=P-00001&count=9', pdf, QS);
  assert.equal(b1.json.ok, true, b1.text);
  assert.equal(b1.json.v, 3, 'noted on the part as a new version');
  assert.equal(b1.json.balloon.count, 9);
  assert.ok(fs.existsSync(app.file('uploads/ballooned-lib/SYN-100234__2.pdf')));
  var meta = JSON.parse(fs.readFileSync(app.file('uploads/ballooned-lib/SYN-100234__2.json'), 'utf8'));
  assert.equal(meta.part, 'P-00001');
  assert.equal(
    (await app.post('/api/partlib/balloon?id=P-00001', pdf, QS)).json.code,
    'EXISTS',
    'not replaced by accident'
  );
  assert.equal((await app.post('/api/partlib/balloon?id=P-00001&replace=1', pdf, QS)).json.ok, true);
  assert.equal((await app.get('/api/partlib/balloon?id=P-00001', MG)).text, pdf.toString());
  var cur = (await app.get('/api/partlib/get?id=P-00001', QS)).json.part;
  var rekey = JSON.parse(JSON.stringify(cur));
  rekey.rev = '3';
  assert.equal(
    (await app.post('/api/partlib/save', { part: rekey, base: cur.v }, QS)).json.code,
    'KEY_LOCKED',
    'a ballooned part keeps its number and revision'
  );

  /* critical dimensions: the same file the floor's balloon editor and QC read */
  var items = [
    { no: 1, pg: 1, fx: 0.2, fy: 0.3, crit: true, txt: 'Ø25 H7' },
    { no: 2, pg: 1, fx: 0.4, fy: 0.3, crit: false, txt: '80' },
    { no: 0, txt: 'dropped' }
  ];
  assert.equal((await app.post('/api/partlib/crit?id=P-00001', { items: items }, MG)).status, 403);
  var c1 = await app.post('/api/partlib/crit?id=P-00001', { items: items, by: 'test' }, QS);
  assert.equal(c1.json.count, 2);
  assert.equal(c1.json.crit, 1);
  var cf = JSON.parse(fs.readFileSync(app.file('uploads/crit/SYN-100234__2.json'), 'utf8'));
  assert.deepEqual(
    cf.items.map(function (i) {
      return i.no + ':' + i.crit;
    }),
    ['1:true', '2:false']
  );
  assert.equal((await app.get('/api/partlib/crit?id=P-00001', MG)).json.items.length, 2);

  /* a Bradley price can only come from Use this price: a typed one is kept as a by-hand override */
  var forged = spacer();
  forged.material.landed = {
    unitCost: '0.01',
    currency: 'ZAR',
    basis: 'MM',
    source: 'BRADLEY_REPLY',
    reason: 'typed',
    reply: { replyId: 'forged-reply', unitPrice: '0.01' }
  };
  var f1 = await app.post('/api/partlib/save', { part: forged }, QS);
  assert.equal(f1.json.ok, true, f1.text);
  assert.equal(f1.json.part.material.landed.source, 'MANUAL_OVERRIDE');
  assert.equal(f1.json.part.material.landed.reply, undefined);
  assert.equal(f1.json.part.material.landed.unitCost, '0.01');

  var lines = app.lines('part-library.jsonl');
  assert.equal(lines.length, 5, 'append-only: every save and balloon is a new line');
});

/* ---------- the customer quote (quote-new.html) ---------- */
function quotePage() {
  var ctx = {},
    calc = PC.make({ machines: MACH, ht: HTC, fx: {} });
  ctx.Q = {
    status: 'draft',
    cust: 'Fictional Rigging Co',
    contact: 'A. Tester',
    email: 'buyer@example.test',
    phone: '',
    ref: 'RFQ-SYN-1',
    req: '',
    notes: 'Fictional message to the client.',
    ccy: 'ZAR',
    fxRate: 0,
    fxBuf: 0,
    round: 1,
    validDays: 30,
    parts: []
  };
  return Object.assign(ctx, PC.quotation(ctx.Q, calc));
}
function plain(x) {
  return JSON.parse(JSON.stringify(x));
}

test('QUOTE from library parts: lines are copies with their source, prices rounded once, no quote margin', function () {
  var ctx = quotePage(),
    part = Object.assign(bracket(), {
      id: 'P-00001',
      v: 2,
      uid: 'pl-fictional-1',
      draw: { file: '0123456789abcdef', name: 'x.pdf' }
    });
  var l = ctx.lineFrom(part);
  assert.deepEqual(plain(l.lib), { id: 'P-00001', v: 2 });
  assert.equal(l.uid, 'pl-fictional-1', 'the line keeps the library uid (Bradley approvals are made on it)');
  assert.deepEqual(plain(l.qtys), [1, 10, 25], 'quantities start as the part’s');
  part.ops[1].runMin = '99';
  assert.equal(l.ops[1].runMin, '7.5', 'a copy: later library changes do not reach the line');
  assert.equal(ctx.zarPrice(l, 1), 1637, 'R1 636,27 rounded up to whole rand');
  ctx.Q.round = 0;
  assert.equal(ctx.unitPrice(l, 1), 1636.27);
  ctx.Q.ccy = 'USD';
  ctx.Q.fxRate = 18;
  ctx.Q.fxBuf = 2;
  assert.equal(ctx.unitPrice(l, 1), 92.76, 'currency: price / (rate x (1 - buffer)) = 1636.27 / 17.64');
  ctx.Q.ccy = 'ZAR';
  ctx.Q.round = 1;
  l.dispatch = '';
  ctx.Q.parts = [l];
  assert.deepEqual(plain(ctx.quoteNeeds()), ['SYN-100234: dispatch date']);
  var kept = ctx.lineFrom(Object.assign(bracket(), { id: 'P-00001', v: 3, uid: 'pl-fictional-1' }), {
    qtys: [5],
    dispatch: '2030-02-01',
    orderQty: 5
  });
  assert.deepEqual(plain(kept.qtys), [5], 'Update keeps the client’s quantities');
  assert.equal(kept.dispatch, '2030-02-01');
  assert.equal(kept.lib.v, 3);
});

test('QUOTE from library parts saves a record the board, issuing, quote matching and release still read', async function (t) {
  var app = await H.start({ open: false });
  t.after(function () {
    return app.clean();
  });
  var now = Date.now();
  fs.writeFileSync(
    app.file('devices.json'),
    JSON.stringify({
      QS: { did: 'QS', machine: 'Quote 1', ip: '127.0.0.1', updated: now },
      MG: { did: 'MG', machine: 'Management 1', ip: '127.0.0.1', updated: now }
    })
  );
  var QS = { Cookie: 'did=QS' },
    MG = { Cookie: 'did=MG' };
  var sp = spacer();
  sp.qtys = [5, 10];
  var saved = (await app.post('/api/partlib/save', { part: sp }, QS)).json;
  assert.equal(saved.ok, true);
  var part = saved.part;

  var ctx = quotePage(),
    l = ctx.lineFrom(part);
  l.dispatch = '2030-01-10';
  ctx.Q.parts = [l];
  var rec = plain(ctx.toRecord());
  assert.equal(rec.builder, 'one-page');
  assert.equal(rec.kind, 'library');
  assert.equal(rec.margin, 0, 'no quote margin');
  assert.deepEqual(rec.readiness, []);
  assert.equal(rec.parts[0].pricing, 'part-v2');
  assert.equal(rec.parts[0].orderQty, 0, 'two quantities: none ordered yet');
  assert.equal(
    rec.parts[0].mat.mode,
    'piece',
    'job pack: stock material as a description and a per-part cost'
  );
  assert.equal(rec.parts[0].mat.desc, 'MID SYN-0042 · Fictional 6082 round bar · OD 12 mm');
  assert.equal(rec.pn, 'SYN-100567', 'part one also at the top level, as older readers expect');
  var unit5 = rec.customerSnapshot.parts[0].prices[0].unit;
  assert.equal(
    unit5,
    Math.ceil(part.computed.perQty[0].price),
    'the client sees the library price, rounded up'
  );

  var s = await app.post('/api/quote-save', rec, QS);
  assert.equal(s.json.ok, true, s.text);
  var id = s.json.id;
  var row = (await app.get('/api/quote-list', MG)).json.filter(function (q) {
    return q.id === id;
  })[0];
  assert.equal(row.value, unit5 * 5, 'board value at the first quantity');

  var sent = await app.post('/api/quote-save', { id: id, base: s.json.saved, status: 'sent' }, MG);
  assert.equal(sent.json.ok, true, sent.text);
  assert.equal(
    sent.json.issued.document.parts[0].prices[0].unit,
    unit5,
    'issued document frozen with the shown price'
  );
  assert.equal(sent.json.issued.document.notes, 'Fictional message to the client.');

  /* the library part changes afterwards: the sent quote keeps its prices */
  var up = JSON.parse(JSON.stringify(part));
  up.routingMarkupPct = '50';
  assert.equal((await app.post('/api/partlib/save', { part: up, base: part.v }, QS)).json.ok, true);
  var back = (await app.get('/api/quote-get?id=' + id, QS)).json;
  assert.equal(
    back.issued.document.parts[0].prices[0].unit,
    unit5,
    'the page shows this frozen document once issued'
  );
  assert.equal(back.parts[0].routingMarkupPct, '10');

  var won = await app.post(
    '/api/quote-save',
    { id: id, base: sent.json.saved, status: 'won', parts: [{ uid: l.uid, orderQty: 10 }], po: 'PO-SYN-1' },
    MG
  );
  assert.equal(won.json.ok, true, won.text);
  var m = (await app.get('/api/quote-match?pn=SYN-100567&id=' + id, MG)).json.quote;
  assert.equal(m.orderQty, 10, 'release uses the accepted quantity');
  assert.ok(m.summary[0].wd > 0, 'and the promised dispatch as working days');
  var src = fs.readFileSync(path.join(H.ROOT, 'upload.html'), 'utf8'),
    a = src.indexOf('function routeOf('),
    e = src.indexOf('\n        function render()', a),
    rctx = { window: { ML: { Mill: ['M05'], Lathe: [], Wire: [], 'Heat treat': ['HT-01'] } }, ML: {} };
  vm.runInNewContext(src.slice(a, e) + '\nthis.routeOf = routeOf;', rctx);
  assert.deepEqual(
    plain(rctx.routeOf(m, 10)).map(function (r) {
      return r.wc + ':' + r.mc + ':' + r.h;
    }),
    ['Mill:M05:1.17', 'Heat treat:HT-01:0.1'],
    'the job routing comes from the library routing (30 min set-up + 10 x 4 min run; outside work not on the floor)'
  );
});

test('QUOTE line from the library: a Bradley price approved on the library part stays a Bradley price', function () {
  var landed = {
    unitCost: '0.25',
    currency: 'ZAR',
    basis: 'MM',
    reason: 'Bradley reply #1',
    reply: { replyId: 'r-1' },
    fx: null
  };
  var store = {
    approval: function (holder, uid, rid) {
      return holder === 'P-00007' && uid === 'pl-u1' && rid === 'r-1' ? { landed: landed } : null;
    }
  };
  function line(libId, cost) {
    return {
      id: 'Q-2030-0001',
      parts: [
        {
          uid: 'pl-u1',
          lib: libId ? { id: libId, v: 3 } : undefined,
          material: {
            landed: {
              unitCost: cost || '0.25',
              currency: 'ZAR',
              basis: 'MM',
              source: 'BRADLEY_REPLY',
              reply: { replyId: 'r-1' }
            }
          }
        }
      ]
    };
  }
  var ok = line('P-00007');
  QENQ.guardSave(ok, null, store);
  assert.equal(ok.parts[0].material.landed.source, 'BRADLEY_REPLY');
  assert.equal(ok.parts[0].material.landed.reply.replyId, 'r-1');
  var other = line('P-00008');
  QENQ.guardSave(other, null, store);
  assert.equal(
    other.parts[0].material.landed.source,
    'MANUAL_OVERRIDE',
    'approval on another part does not count'
  );
  var none = line(null);
  QENQ.guardSave(none, null, store);
  assert.equal(none.parts[0].material.landed.source, 'MANUAL_OVERRIDE');
  var changed = line('P-00007', '0.20');
  QENQ.guardSave(changed, null, store);
  assert.equal(
    changed.parts[0].material.landed.source,
    'MANUAL_OVERRIDE',
    'a changed price is not Bradley’s'
  );
});

test('Server prices pinned revisions and releases only accepted lines to jobs and scheduling', async function (t) {
  let app = await H.start({ open: false });
  t.after(() => app.clean());
  const qs = { Cookie: 'did=QS' },
    mg = { Cookie: 'did=MG' };
  fs.writeFileSync(
    app.file('devices.json'),
    JSON.stringify({ QS: { machine: 'Quote 1' }, MG: { machine: 'Management 1' } })
  );
  async function post(url, data, role = qs) {
    const r = await app.post(url, data, role);
    assert.equal(r.json && r.json.ok, true, r.text);
    return r.json;
  }
  const pdf = '%PDF-1.4\nfictional test drawing\n',
    file = (await post('/api/quote-pdf', pdf)).id;
  const a = (await post('/api/partlib/save', { part: { ...spacer(), draw: { file, name: 'A.pdf' } } })).part;
  const b = (await post('/api/partlib/save', { part: { ...spacer(), rev: 'B' } })).part;
  const c = (await post('/api/partlib/save', { part: { ...spacer(), rev: 'C' } })).part;
  await post('/api/partlib/save', { part: { ...a, routingMarkupPct: '70' }, base: a.v });
  app = await app.restart();
  const parts = [a, b, c].map((p, i) => ({
    lib: { id: p.id, v: p.v },
    uid: p.uid,
    qtys: [5, 10],
    dispatch: '2030-02-0' + (i + 1),
    ops: [],
    pn: 'ignore',
    pcc: 'ignore',
    handoff: {},
    pricingInputs: {}
  }));
  const input = {
    kind: 'library',
    parts,
    cust: 'Example',
    round: 1,
    value: 4,
    customerSnapshot: { parts: [] }
  };
  const save = '/api/quote-save',
    rel = '/api/quote-release';
  const draft = await post(save, input),
    id = draft.id;
  assert.equal(draft.quote.parts[0].pn, a.pn);
  assert.equal(draft.quote.parts[0].pcc, undefined);
  assert.equal(draft.quote.customerSnapshot.parts[0].prices[1].unit, Math.ceil(a.computed.perQty[0].price));
  assert.equal(
    (await app.post(save, { ...input, parts: [{ ...parts[0], lib: { id: a.id, v: 99 } }] }, qs)).status,
    400
  );
  assert.equal((await app.post(save, { ...input, parts: [{ ...parts[0], qtys: [1.5] }] }, qs)).status, 400);
  assert.equal(
    (await app.post(save, { ...input, id, base: draft.saved, status: 'sent', preview: [] }, qs)).status,
    400
  );
  const sent = await post(save, { id, base: draft.saved, status: 'sent' }, mg);
  const choices = parts.map((p, i) => ({ uid: p.uid, orderSelected: i < 2, orderQty: i === 0 ? 10 : 5 }));
  const accept = { id, base: sent.saved, status: 'won', parts: choices };
  assert.equal((await app.post(save, { ...accept, base: draft.saved }, mg)).status, 409);
  assert.equal((await app.post(save, { ...accept, parts: choices.slice().reverse() }, mg)).status, 400);
  const won = await post(save, accept, mg);
  assert.equal(
    won.quote.value,
    sent.issued.document.parts[0].prices[1].total + sent.issued.document.parts[1].prices[0].total
  );
  assert.equal(won.quote.parts[2].production.state, 'excluded');
  assert.equal(won.quote.parts[0].production.label, 'Awaiting PO');
  const cmd = {
    id,
    base: won.saved,
    uid: a.uid,
    revision: 1,
    confirmManual: true,
    po: 'ORDER-1',
    due: '2030-02-09'
  };
  assert.equal((await app.post(rel, cmd, qs)).status, 403);
  for (const change of [
    { uid: c.uid },
    { revision: 2 },
    { po: '' },
    { confirmManual: false },
    { base: draft.saved },
    { due: '2030-02-30' }
  ]) {
    assert.equal((await app.post(rel, { ...cmd, ...change }, mg)).status, 400);
  }
  let first = await post(rel, cmd, mg);
  // Recreate the state after the event append but before the final quote append.
  const pending = app
    .lines('quotes.jsonl')
    .map(JSON.parse)
    .find((x) => x.id === id && x.parts[0].handoff && x.parts[0].handoff.state === 'pending');
  fs.appendFileSync(app.file('quotes.jsonl'), JSON.stringify(pending) + '\n');
  app = await app.restart();
  const recovered = await post(rel, cmd, mg);
  assert.equal(recovered.pcc, first.pcc);
  first = recovered;
  assert.equal((await post(rel, cmd, mg)).pcc, first.pcc);
  assert.equal(fs.readFileSync(app.file('uploads/drawings/' + first.pcc + '.pdf'), 'utf8'), pdf);
  assert.equal(
    (await app.post(save, { ...input, id, base: first.quote.saved, status: 'draft' }, qs)).status,
    400
  );
  const second = await post(rel, { ...cmd, base: first.quote.saved, uid: b.uid, due: '' }, mg);
  assert.notEqual(first.pcc, second.pcc);
  const jobs = (await app.get('/api/jobs', mg)).json,
    one = jobs.find((j) => j.no === first.pcc),
    two = jobs.find((j) => j.no === second.pcc);
  assert.deepEqual(
    [one.rev, one.qty, one.dueDate, two.rev, two.qty, two.dueDate],
    ['A', 10, cmd.due, 'B', 5, parts[1].dispatch]
  );
  assert.deepEqual(
    one.route.map((r) => r.h),
    [1.17, 6.32]
  );
  assert.equal(one.source.partUid, a.uid);
  assert.equal(one.source.steps[1].onCard, false);
  assert.equal(one.source.material.perPart.unit, 'MM');
  assert.equal(one.source.material.unitCost, undefined);
  assert.equal(
    app
      .lines('events.jsonl')
      .map(JSON.parse)
      .filter((e) => e.type === 'job_release').length,
    2
  );
  const board = (await app.get('/api/sched?wc=mill', mg)).json;
  const items = board.machines.concat([board.unassigned]).flatMap((col) => col.items);
  assert.ok(items.some((x) => x.pcc === first.pcc));
  assert.ok(items.some((x) => x.pcc === second.pcc));
  assert.equal((await app.get('/api/won', mg)).json.pending.length, 0);
  await post('/api/job?withdraw=1', { pcc: first.pcc }, mg);
  assert.equal((await app.get('/api/quote-get?id=' + id, mg)).json.parts[0].production.state, 'withdrawn');
});
test('A stopped release resumes the reserved PCC after either write', function () {
  const hand = require('../quotehandoff'),
    p = {
      pn: 'TEST',
      uid: 'line',
      orderQty: 2,
      ops: [{ mc: 'M', runMin: 4 }],
      pricingInputs: { machines: [{ code: 'M', kind: 'mill' }] }
    };
  let q = {
    id: 'Q',
    kind: 'library',
    pricingVersion: 1,
    status: 'won',
    cust: 'Example',
    saved: 'base',
    parts: [p],
    issued: {
      revision: 1,
      document: { parts: [{ uid: p.uid, dispatch: '2030-01-01', prices: [{ qty: 2 }] }] }
    }
  };
  const cmd = { uid: p.uid, revision: 1, base: q.saved, po: 'PO', confirmManual: true };
  let stored,
    count = 0,
    attempt = 0;
  const events = new Set();
  const io = {
    machines: {},
    clean: (job) => ({ job }),
    checkFiles() {},
    reserve: () => String(++count),
    save(x) {
      stored = plain(x);
    },
    publish(h) {
      if (++attempt === 1) throw Error('before event');
      events.add(h.key);
      if (attempt === 2) throw Error('after event');
    }
  };
  assert.throws(() => hand.release(q, cmd, io), /before event/);
  assert.equal(stored.parts[0].handoff.state, 'pending');
  assert.throws(() => hand.release(plain(stored), cmd, io), /after event/);
  assert.equal(hand.release(plain(stored), cmd, io).pcc, '1');
  assert.equal(count, 1);
  assert.equal(events.size, 1);
  assert.equal(stored.parts[0].handoff.state, 'released');
});

test('Saved inputs hold material FX and heat cycles stable, including a direct acceptance and revision', function () {
  const L = require('../libraryquote'),
    ctx = { machines: MACH, ht: HTC, fx: { USD: 18 } },
    p = { ...spacer(), uid: 'line', id: 'P-1', v: 1 };
  p.material.landed.currency = 'USD';
  p.pricingInputs = plain(PC.inputs(p, ctx));
  const store = { version: () => p },
    input = {
      kind: 'library',
      id: 'Q',
      cust: 'Example',
      saved: '2030-01-02T22:30:00Z',
      parts: [{ uid: p.uid, lib: { id: p.id, v: 1 }, dispatch: '2030-02-03', qtys: [10], orderQty: 10 }]
    };
  const draft = L.save(input, null, store, ctx),
    changed = { machines: [], ht: [], fx: { USD: 29 } };
  const won = L.save({ ...input, status: 'won' }, draft, store, changed);
  assert.deepEqual(won.issued.document.parts, draft.customerSnapshot.parts);
  assert.equal(won.issued.document.date, '2030-01-03');
  assert.equal(won.parts[0].pricingInputs.fx.USD, 18);
  const reopened = L.save(input, won, store, changed);
  assert.equal(L.save({ ...input, status: 'sent' }, reopened, store, changed).issued.revision, 2);
});
test('Part quantities never silently round, truncate or deduplicate', function () {
  assert.deepEqual(PC.quantities('1, 10; 50'), [1, 10, 50]);
  for (const value of [
    '1.5',
    '-1',
    '2,2',
    '1e3',
    '100001',
    'one',
    Array.from({ length: 13 }, (_, i) => i + 1)
  ])
    assert.equal(PC.quantities(value), null);
});
