/* STOCK LINK FOR QUOTING: exact material pricing (quotemat.js), the read-only Stock client and routes (quotestock.js),
   the material-markup rule in quote-one.html, and what the server does with stock material on save.
   Stock is a FAKE HTTP server in this test with fictional pieces; it records every request so the test can prove only reads happen.
   A mocked Stock is not proof of the real connection: that is checked separately against the test copy. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  os = require('os'),
  path = require('path'),
  http = require('http'),
  vm = require('vm'),
  H = require('./helpers'),
  QM = require('../quotemat.js');

var KEY = 'fictional-test-key-not-a-secret',
  P1 = '11111111-1111-4111-8111-111111111111',
  P2 = '22222222-2222-4222-8222-222222222222',
  P3 = '33333333-3333-4333-8333-333333333333';
function piece(id, mid, extra) {
  return Object.assign(
    {
      id: id,
      version: 3,
      mid: mid,
      batch: 'SYN-BATCH',
      heat: null,
      material: {
        id: '99999999-9999-4999-8999-999999999999',
        description: 'Fictional 6082 round bar',
        category: 'COMMERCIAL',
        form: 'BAR',
        categoryScope: 'LOCAL'
      },
      dimensions: { text: 'OD 12 mm', unit: null, structured: false },
      sourceScope: 'INTERNATIONAL',
      status: 'AVAILABLE',
      available: true,
      onHand: { amount: '2000.000000', unit: 'MM' },
      checkedOut: { amount: null, unit: 'MM' },
      valuation: {
        currency: 'ZAR',
        unitCost: '0.1200000000',
        costPerUnit: 'MM',
        value: '240.00',
        costStatus: 'RECORDED',
        purpose: 'STOCK_VALUATION_NOT_SELLING_PRICE',
        warnings: []
      },
      lastMovementAt: null
    },
    extra || {}
  );
}
function fakeStock() {
  var seen = [];
  var srv = http.createServer(function (req, res) {
    seen.push({ method: req.method, url: req.url, key: req.headers['x-stock-api-key'] });
    function json(st, o) {
      res.writeHead(st, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(o));
    }
    if (req.headers['x-stock-api-key'] !== KEY) return json(401, { error: 'unauthorised' });
    var u = new URL(req.url, 'http://x'),
      base = '/api/stock/integrations/quoting/v1';
    if (u.pathname === base + '/pieces') {
      var mid = u.searchParams.get('mid');
      if (mid === 'HTML') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<html>sign in</html>');
      }
      if (mid === 'MOVED') {
        res.writeHead(302, { location: 'http://elsewhere.example/' });
        return res.end();
      }
      var items =
        mid === '0042'
          ? [piece(P1, '0042'), piece(P2, '0042', { batch: 'SYN-OTHER' })]
          : mid
            ? []
            : [piece(P1, '0042')];
      return json(200, {
        apiVersion: '1',
        retrievedAt: '2030-01-01T08:00:00Z',
        items: items,
        nextCursor: null
      });
    }
    if (u.pathname === base + '/pieces/' + P1)
      return json(200, { apiVersion: '1', retrievedAt: '2030-01-01T08:01:00Z', piece: piece(P1, '0042') });
    if (u.pathname === base + '/pieces/' + P3)
      return json(200, {
        apiVersion: '1',
        retrievedAt: '2030-01-01T08:01:00Z',
        piece: piece(P3, 'SYN-USED', {
          status: 'USED',
          available: false,
          onHand: { amount: '0.000000', unit: 'MM' }
        })
      });
    return json(404, { error: 'not found' });
  });
  return new Promise(function (ok) {
    srv.listen(0, '127.0.0.1', function () {
      ok({ srv: srv, port: srv.address().port, seen: seen });
    });
  });
}
function pageContext() {
  var src = fs.readFileSync(path.join(H.ROOT, 'quote-one.html'), 'utf8'),
    ctx = {};
  vm.runInNewContext(src.slice(src.indexOf('/* PURE:BEGIN'), src.indexOf('/* PURE:END */')), ctx);
  ctx.M = [{ code: 'M07', desc: '3-axis mill', kind: 'mill', rate: 480, setupRate: 480 }];
  ctx.HTC = [];
  ctx.FXR = {};
  ctx.Q = ctx.blankQuote();
  return ctx;
}
function stockPart(ctx, over) {
  var p = ctx.blankPart({ pn: 'SYN-STOCK-1', qtys: '1' });
  p.material.piece = {
    id: P1,
    mid: '0042',
    description: 'Fictional 6082 round bar',
    size: 'OD 12 mm',
    available: true,
    onHand: { amount: '2000.000000', unit: 'MM' }
  };
  p.material.recorded = { unitCost: '0.1200000000', currency: 'ZAR', basis: 'MM', costStatus: 'RECORDED' };
  p.material.landed = {
    unitCost: '0.1200000000',
    currency: 'ZAR',
    basis: 'MM',
    source: 'STOCK_RECORDED',
    reason: ''
  };
  p.material.required = { amount: '250', unit: 'MM' };
  p.material.markupPct = '20';
  p.ops = [ctx.opFor('M07', { runMin: 10 })]; /* 10 min at R480/h = R80 other cost per part */
  return Object.assign(p, over || {});
}

test('STOCK pricing (exact decimals): per mm, per metre, grams never mixed with mm, tiny prices, zero vs unknown, shortage', function () {
  var b = {
    required: { amount: '250', unit: 'MM' },
    landed: { unitCost: '0.12', basis: 'MM' },
    markupPct: '20',
    piece: { onHand: { amount: '2000.000', unit: 'MM' } }
  };
  var c = QM.compute(b, [1, 10], '1');
  assert.equal(c.costPerPart, '30.0000000000', '250 mm x R0.12/mm');
  assert.equal(c.sellingPerPart, '36.0000000000', '+ 20% markup');
  assert.deepEqual(
    c.perQty.map(function (r) {
      return [r.q, r.required, r.selling, r.shortage];
    }),
    [
      [1, '250.000', '36.00', '0.000'],
      [10, '2500.000', '360.00', '500.000']
    ],
    'ten parts need 2,500 mm and are 500 mm short of this piece'
  );
  assert.equal(
    QM.compute(Object.assign({}, b, { landed: { unitCost: '120', basis: 'M' } }), [1], '1').sellingPerPart,
    '36.0000000000',
    'R120/m is the same basis'
  );
  assert.equal(
    QM.compute(Object.assign({}, b, { required: { amount: '0.25', unit: 'M' } }), [1], '1').costPerPart,
    '30.0000000000',
    '0.25 m = 250 mm'
  );
  assert.equal(
    QM.compute(Object.assign({}, b, { landed: { unitCost: '0.5', basis: 'G' } }), [1], '1').err,
    'UNIT_MISMATCH',
    'a per-gram price never enters a mm formula'
  );
  assert.equal(
    QM.compute(
      {
        required: { amount: '3', unit: 'MM' },
        landed: { unitCost: '0.0000000123', basis: 'MM' },
        markupPct: '0'
      },
      [1]
    ).costPerPart,
    '0.0000000369',
    'tiny per-mm price keeps its precision'
  );
  assert.equal(
    QM.compute(
      { required: { amount: '1', unit: 'MM' }, landed: { unitCost: '0', basis: 'MM' }, markupPct: '0' },
      [1]
    ).costPerPart,
    '0.0000000000',
    'known zero is a value'
  );
  assert.equal(
    QM.compute({ required: { amount: '1', unit: 'MM' }, landed: { unitCost: '', basis: 'MM' } }, [1]).err,
    'NO_COST',
    'unknown is not zero'
  );
  assert.equal(QM.compute(Object.assign({}, b, { markupPct: '-5' }), [1], '1').err, 'BAD_MARKUP');
  assert.equal(QM.S(QM.mul('0.1', '0.2'), 2), '0.02', 'no binary floating-point error');
});

test('STOCK pricing rule in the page: material has its own markup, the quote margin applies to the other costs; by-hand material unchanged', function () {
  var ctx = pageContext();
  ctx.Q.margin = 20;
  ctx.Q.round = 0;
  var p = stockPart(ctx),
    c = ctx.priceOf(p, 1);
  assert.equal(c.rule, 'markup-v1');
  assert.equal(c.mat.toFixed(2), '30.00');
  assert.equal(c.matSelling.toFixed(2), '36.00');
  assert.equal(c.price.toFixed(2), '136.00', 'R30 x 1.20 + R80 / (1 - 20%) = R36 + R100');
  assert.equal(c.cost.toFixed(2), '110.00', 'actual cost stays R30 + R80');
  var manual = ctx.blankPart({ pn: 'SYN-HAND', qtys: '1' });
  manual.material = ctx.newMaterial('manual');
  manual.mat = { name: '6082', ccy: 'ZAR', per1ft: 0, freight: 0, per1mm: 0.12, mmPerPart: 250 };
  manual.ops = p.ops;
  assert.equal(
    ctx.priceOf(manual, 1).price.toFixed(2),
    '137.50',
    'by hand: (R30 + R80) / (1 - 20%), as before'
  );
  var saved = ctx.normQuote({
    parts: [{ pn: 'SYN-OLD', mat: { mode: 'mm', costPerMm: 0.12, partLen: 250 }, ops: p.ops }]
  });
  assert.equal(
    saved.parts[0].material.mode,
    'manual',
    'quotes saved before the stock link keep the by-hand pricing'
  );
  assert.equal(ctx.priceOf(saved.parts[0], 1).price.toFixed(2), '137.50');
});

test('STOCK needs before a part is ready: unknown cost, confirmed zero, override reason, markup, unavailable piece, matching units', function () {
  var ctx = pageContext();
  function needs(over, m) {
    var p = stockPart(ctx, over);
    if (m) m(p.material);
    p.dispatch = '2030-01-10';
    return ctx.partNeeds(p);
  }
  assert.deepEqual(plain(needs()), [], 'a priced stock part is ready');
  assert.ok(
    needs(null, function (m) {
      m.recorded.costStatus = 'UNKNOWN';
      m.landed.unitCost = '';
    }).indexOf('material cost (unknown in Stock)') >= 0
  );
  var zero = function (m) {
    m.recorded = { unitCost: '0.0000000000', currency: 'ZAR', basis: 'MM', costStatus: 'ZERO' };
    m.landed.unitCost = '0.0000000000';
  };
  assert.ok(
    needs(null, zero).indexOf('confirm the zero material cost') >= 0,
    'written-off stock is not quoted free without a decision'
  );
  assert.deepEqual(
    plain(
      needs(null, function (m) {
        zero(m);
        m.zeroConfirmed = true;
      })
    ),
    [],
    'a confirmed zero is accepted'
  );
  assert.ok(
    needs(null, function (m) {
      m.landed.unitCost = '0.15';
      m.landed.source = 'MANUAL_OVERRIDE';
    }).indexOf('reason for the changed material cost') >= 0
  );
  assert.ok(
    needs(null, function (m) {
      m.markupPct = '';
    }).indexOf('material markup %') >= 0
  );
  assert.ok(
    needs(null, function (m) {
      m.piece.available = false;
    }).indexOf('available material (this piece is not available)') >= 0
  );
  assert.ok(
    needs(null, function (m) {
      m.required.unit = 'G';
    }).indexOf('material amount in the unit Stock prices it in') >= 0
  );
});
function plain(x) {
  return JSON.parse(JSON.stringify(x));
}

test('STOCK record: stock parts save their snapshot and a per-part cost for older readers, never an invented per-mm price', function () {
  var ctx = pageContext();
  ctx.Q.margin = 20;
  var p = stockPart(ctx);
  ctx.Q.parts = [p];
  var rec = plain(ctx.toRecord(ctx.Q, '2030-01-01'));
  assert.equal(rec.parts[0].pricing, 'markup-v1');
  assert.equal(rec.parts[0].mat.mode, 'piece');
  assert.equal(rec.parts[0].mat.pieceCost, 30);
  assert.match(rec.parts[0].mat.desc, /MID 0042/, 'the job pack shows the stock material');
  assert.equal(rec.parts[0].mat.costPerMm, undefined, 'no per-mm price made up for stock material');
  assert.equal(rec.parts[0].material.piece.id, P1, 'piece UUID is the link, not the MID');
  assert.equal(rec.parts[0].pn, 'SYN-STOCK-1', 'the finished part number is untouched by the MID');
  assert.ok(rec.parts[0].uid, 'stable part id');
  var g = stockPart(ctx);
  g.material.landed = { unitCost: '0.5', currency: 'ZAR', basis: 'G', source: 'STOCK_RECORDED' };
  g.material.required = { amount: '40', unit: 'G' };
  ctx.Q.parts = [g];
  var rg = plain(ctx.toRecord(ctx.Q, '2030-01-01'));
  assert.equal(rg.parts[0].mat.pieceCost, 20, '40 g x R0.50/g');
  assert.equal(rg.parts[0].mat.costPerMm, undefined, 'gram stock is never turned into mm');
});

test('STOCK routes: read-only lookups through this server, key kept server-side, errors told apart, save works values out itself', async function (t) {
  var fake = await fakeStock();
  t.after(function () {
    fake.srv.close();
  });
  var keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jcs-key-')), 'key');
  fs.writeFileSync(keyFile, KEY + '\n');
  var app = await H.start({
    open: false,
    env: { STOCK_API_BASE: 'http://127.0.0.1:' + fake.port, STOCK_API_KEY_FILE: keyFile }
  });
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
  var QS = { Cookie: 'did=QS' };
  assert.equal((await app.get('/api/quote-stock/status', QS)).json.configured, true);
  assert.equal(
    (await app.get('/api/quote-stock/pieces?mid=0042', { Cookie: 'did=OP' })).status,
    403,
    'machine tablet refused'
  );
  var two = await app.get('/api/quote-stock/pieces?mid=0042&availability=ACTIVE', QS);
  assert.equal(two.json.items.length, 2, 'two pieces share this MID: the page asks which one');
  assert.ok(two.text.indexOf(KEY) < 0, 'the integration key never reaches the browser');
  var last = fake.seen[fake.seen.length - 1];
  assert.match(last.url, /mid=0042&/, 'MID sent as typed, leading zeros kept');
  assert.equal(last.key, KEY, 'the server adds the key');
  var none = await app.get('/api/quote-stock/pieces?mid=NOPE', QS);
  assert.deepEqual(
    [none.status, none.json.items.length],
    [200, 0],
    'no match is an empty answer, not an error'
  );
  var bad = await app.get('/api/quote-stock/pieces?categoryScope=SOMEWHERE', QS);
  assert.equal(bad.status, 400, 'bad filter refused before calling Stock');
  var html = await app.get('/api/quote-stock/pieces?mid=HTML', QS);
  assert.equal(html.json.code, 'NOT_JSON', 'a sign-in page is not mistaken for data');
  var moved = await app.get('/api/quote-stock/pieces?mid=MOVED', QS);
  assert.equal(moved.json.code, 'REDIRECT', 'redirects are not followed with the key');
  var used = await app.get('/api/quote-stock/pieces/' + P3, QS);
  assert.equal(used.json.piece.available, false, 'a used piece can still be looked up by its UUID');
  assert.equal((await app.get('/api/quote-stock/pieces/' + P2, QS)).status, 404);
  assert.ok(
    fake.seen.every(function (r) {
      return r.method === 'GET';
    }),
    'nothing but reads reached Stock'
  );

  /* save: the server works out the material values exactly and stamps the choice; browser numbers are ignored */
  var ctx = pageContext();
  ctx.Q.margin = 20;
  var p = stockPart(ctx);
  p.material.computed = { costPerPart: '1.00', sellingPerPart: '999.00' }; /* forged by a browser */
  p.material.selectedBy = 'Viktor (typed by a browser)';
  ctx.Q.parts = [p];
  ctx.Q.cust = 'Fictional Co';
  var rec = plain(ctx.toRecord(ctx.Q, '2030-01-01'));
  var s1 = await app.post('/api/quote-save', rec, QS);
  assert.equal(s1.json.ok, true, s1.text);
  var g1 = (await app.get('/api/quote-get?id=' + s1.json.id, QS)).json;
  var m1 = g1.parts[0].material;
  assert.equal(m1.computed.costPerPart, '30.0000000000');
  assert.equal(m1.computed.sellingPerPart, '36.0000000000');
  assert.equal(
    m1.selectedBy,
    'Quote 1',
    'who chose it comes from the server (station until personal Stock sign-in exists)'
  );
  assert.ok(m1.selectedAt && m1.landed.changedAt, 'server time stamps');
  var stale = Object.assign({}, g1, { base: '2000-01-01T00:00:00.000Z', notes: 'second editor' });
  assert.equal(
    (await app.post('/api/quote-save', stale, QS)).json.code,
    'CHANGED',
    'a save based on an older version is refused'
  );
  var s2 = await app.post('/api/quote-save', Object.assign({}, g1, { base: g1.saved, notes: 'edit' }), QS);
  assert.equal(s2.json.ok, true, 'a save based on the current version goes through');
  var g2 = (await app.get('/api/quote-get?id=' + s1.json.id, QS)).json;
  assert.equal(
    g2.parts[0].material.selectedAt,
    m1.selectedAt,
    'choosing the same piece again keeps the original choice time'
  );

  var recent = (await app.get('/api/quote-stock/recent', QS)).json;
  assert.equal(recent.items[0].id, P1, 'recently used on quotes');
  assert.equal(recent.items[0].current.mid, '0042', 'refreshed from Stock');
});

test('STOCK not set up, wrong key, or unreachable: the quote page is told which, nothing breaks', async function (t) {
  var off = await H.start({ open: false });
  t.after(function () {
    return off.clean();
  });
  fs.writeFileSync(
    off.file('devices.json'),
    JSON.stringify({ QS: { did: 'QS', machine: 'Quote 1', ip: '127.0.0.1', updated: Date.now() } })
  );
  var QS = { Cookie: 'did=QS' };
  assert.equal((await off.get('/api/quote-stock/status', QS)).json.configured, false);
  assert.equal((await off.get('/api/quote-stock/pieces?mid=1', QS)).json.code, 'NOT_CONFIGURED');
  assert.equal(
    (await off.get('/api/quote-stock/recent', QS)).json.ok,
    true,
    'recent list still answers (not refreshed)'
  );

  var fake = await fakeStock();
  t.after(function () {
    fake.srv.close();
  });
  var wrong = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jcs-key-')), 'key');
  fs.writeFileSync(wrong, 'not-the-key');
  var w = await H.start({
    open: false,
    env: { STOCK_API_BASE: 'http://127.0.0.1:' + fake.port, STOCK_API_KEY_FILE: wrong }
  });
  t.after(function () {
    return w.clean();
  });
  fs.writeFileSync(
    w.file('devices.json'),
    JSON.stringify({ QS: { did: 'QS', machine: 'Quote 1', ip: '127.0.0.1', updated: Date.now() } })
  );
  assert.equal((await w.get('/api/quote-stock/pieces?mid=0042', QS)).json.code, 'AUTH');

  var dead = await H.start({
    open: false,
    env: { STOCK_API_BASE: 'http://127.0.0.1:9', STOCK_API_KEY_FILE: wrong, STOCK_API_TIMEOUT_MS: '1500' }
  });
  t.after(function () {
    return dead.clean();
  });
  fs.writeFileSync(
    dead.file('devices.json'),
    JSON.stringify({ QS: { did: 'QS', machine: 'Quote 1', ip: '127.0.0.1', updated: Date.now() } })
  );
  assert.equal(
    (await dead.get('/api/quote-stock/pieces?mid=0042', QS)).json.code,
    'UNREACHABLE',
    '"Stock could not be checked" is not "no stock found"'
  );

  var remote = await H.start({
    open: false,
    env: { STOCK_API_BASE: 'http://stock.example.com:12205', STOCK_API_KEY_FILE: wrong }
  });
  t.after(function () {
    return remote.clean();
  });
  fs.writeFileSync(
    remote.file('devices.json'),
    JSON.stringify({ QS: { did: 'QS', machine: 'Quote 1', ip: '127.0.0.1', updated: Date.now() } })
  );
  assert.equal(
    (await remote.get('/api/quote-stock/status', QS)).json.configured,
    false,
    'plain HTTP to another machine is refused: remote Stock must be HTTPS'
  );
});
