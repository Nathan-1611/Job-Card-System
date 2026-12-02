'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  vm = require('vm'),
  path = require('path'),
  issue = require('../quoteissue'),
  H = require('./helpers');

function draft() {
  return {
    builder: 'one-page',
    status: 'sent',
    cust: 'Fictional customer',
    ccy: 'ZAR',
    readiness: [],
    parts: [{ uid: 'fictional-part', pn: 'SYN-1', dispatch: '2030-01-10', qtys: [10, 20], orderQty: 0 }],
    customerSnapshot: {
      cust: 'Fictional customer',
      ccy: 'ZAR',
      date: '2030-01-01',
      parts: [
        {
          uid: 'fictional-part',
          pn: 'SYN-1',
          prices: [
            { qty: 10, unit: 30, total: 300 },
            { qty: 20, unit: 25, total: 500 }
          ]
        }
      ]
    }
  };
}

test('ISSUE freezes prices, preserves them through status changes and numbers revisions', function () {
  var first = issue.prepare(draft(), { status: 'draft' }, '2030-01-01T10:00:00Z');
  assert.equal(first.issued.revision, 1);
  var accepted = JSON.parse(JSON.stringify(first));
  accepted.status = 'won';
  accepted.parts[0].orderQty = 20;
  accepted.issued.document.parts[0].prices[0].unit = 999;
  issue.prepare(accepted, first, '2030-01-02T10:00:00Z');
  assert.equal(accepted.issued.document.parts[0].prices[0].unit, 30);
  accepted.cust = 'Should not replace the issued customer';
  issue.prepare(accepted, first, '2030-01-02T10:00:00Z');
  assert.equal(accepted.cust, 'Fictional customer');
  var revision = draft();
  revision.customerSnapshot.parts[0].prices[0].unit = 31;
  issue.prepare(revision, { status: 'draft', issued: first.issued }, '2030-01-03T10:00:00Z');
  assert.equal(revision.issued.revision, 2);
  assert.equal(first.issued.document.parts[0].prices[0].unit, 30);
});

test('ISSUE refuses incomplete, mismatched and invalid prices and ambiguous acceptance', function () {
  var rec = draft();
  rec.readiness = ['Missing material'];
  assert.throws(function () {
    issue.prepare(rec, null, '2030-01-01');
  }, /incomplete/);
  rec = draft();
  rec.customerSnapshot.parts[0].prices[0].unit = NaN;
  assert.throws(function () {
    issue.prepare(rec, null, '2030-01-01');
  }, /invalid price/);
  rec = draft();
  rec.customerSnapshot.parts[0].uid = 'wrong';
  assert.throws(function () {
    issue.prepare(rec, null, '2030-01-01');
  }, /match/);
  rec = draft();
  rec.status = 'won';
  assert.throws(function () {
    issue.prepare(rec, null, '2030-01-01');
  }, /accepted quantity/);
  rec = draft();
  rec.parts[0].adj = { 10: { price: 42 } };
  assert.throws(function () {
    issue.prepare(rec, null, '2030-01-01');
  }, /older price/);
});

test('ONE-PAGE batch extras and accepted quantities keep original quantity breaks', function () {
  var src = fs.readFileSync(path.join(H.ROOT, 'quote-one.html'), 'utf8'),
    ctx = {};
  vm.runInNewContext(src.slice(src.indexOf('/* PURE:BEGIN'), src.indexOf('/* PURE:END */')), ctx);
  ctx.Q = ctx.blankQuote();
  var p = ctx.blankPart({ pn: 'SYN-1', qtys: '10, 20' });
  p.material = ctx.newMaterial('manual');
  p.mat.per1mm = 1;
  p.mat.mmPerPart = 1;
  p.ops = [];
  p.extras = 100;
  p.extrasPer = 'batch';
  p.orderQty = 20;
  ctx.Q.parts = [p];
  assert.equal(ctx.priceOf(p, 10).extras, 10);
  assert.equal(ctx.priceOf(p, 20).extras, 5);
  var rec = ctx.toRecord(ctx.Q);
  assert.equal(rec.parts[0].orderQty, 20);
  assert.deepEqual(Array.from(ctx.normQuote(rec).parts[0].qtys), [10, 20]);
  p.extrasPer = 'part';
  assert.equal(ctx.priceOf(p, 10).extras, 100);
});

test('ISSUE server refuses incomplete issue, freezes document and accepts explicit quantity', async function (t) {
  var app = await H.start({ open: false });
  t.after(function () {
    return app.clean();
  });
  fs.writeFileSync(
    app.file('devices.json'),
    JSON.stringify({
      QS: { did: 'QS', machine: 'Quote 1', updated: Date.now() },
      MG: { did: 'MG', machine: 'Management 1', updated: Date.now() }
    })
  );
  var qs = { Cookie: 'did=QS' },
    mg = { Cookie: 'did=MG' },
    rec = draft();
  rec.status = 'draft';
  rec.readiness = ['Missing routing'];
  var saved = await app.post('/api/quote-save', rec, qs);
  assert.equal(saved.json.ok, true);
  var id = saved.json.id;
  var refused = await app.post('/api/quote-save', { id: id, status: 'sent' }, mg);
  assert.equal(refused.status, 400);
  rec = draft();
  rec.id = id;
  rec.status = 'draft';
  assert.equal((await app.post('/api/quote-save', rec, qs)).json.ok, true);
  var sent = await app.post('/api/quote-save', { id: id, status: 'sent' }, mg);
  assert.equal(sent.json.ok, true, sent.text);
  assert.equal(sent.json.issued.document.parts[0].prices[0].unit, 30);
  assert.equal((await app.post('/api/quote-save', { id: id, status: 'won' }, mg)).status, 400);
  var accepted = await app.post('/api/quote-save', { id: id, status: 'won', parts: [{ orderQty: 20 }] }, mg);
  assert.equal(accepted.json.ok, true, accepted.text);
  var back = (await app.get('/api/quote-get?id=' + id, qs)).json;
  assert.equal(back.parts[0].orderQty, 20);
  assert.equal(back.issued.revision, 1);
  assert.equal(
    (await app.get('/api/quote-match?pn=SYN-1&id=' + id, mg)).json.quote.orderQty,
    20,
    'release matching uses the accepted quantity for part one'
  );
});
