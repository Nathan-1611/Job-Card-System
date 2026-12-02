/* QUOTING CHARACTERISATION: what the ORIGINAL quoting does today (server rules, storage, roles, release routing).
   OBSERVED marks current behaviour that may later be judged a defect; see docs/quoting/QUOTING-AUDIT.md. Do not "fix" an
   OBSERVED assertion without a recorded decision. Fictional data only, in temp folders made by tests/helpers.js. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  path = require('path'),
  vm = require('vm'),
  H = require('./helpers');

var QS = { Cookie: 'did=QS' },
  MG = { Cookie: 'did=MG' },
  AD = { Cookie: 'did=AD' },
  OP = { Cookie: 'did=OP' };
async function app(t) {
  var a = await H.start({ open: false });
  t.after(function () {
    return a.clean();
  });
  var now = Date.now();
  fs.writeFileSync(
    a.file('devices.json'),
    JSON.stringify({
      QS: { did: 'QS', machine: 'Quote 1', ip: '127.0.0.1', updated: now },
      MG: { did: 'MG', machine: 'Management 1', ip: '127.0.0.1', updated: now },
      AD: { did: 'AD', machine: 'Admin 1', ip: '127.0.0.1', updated: now },
      OP: { did: 'OP', machine: 'M05', ip: '127.0.0.1', updated: now }
    })
  );
  return a;
}
function quote(over) {
  return Object.assign(
    {
      status: 'draft',
      pn: 'SYN-Q-1',
      rev: 'A',
      desc: 'Fictional bracket',
      cust: 'Fictional Customer',
      ref: 'RFQ-SYN-7',
      validDays: 30,
      qtys: [1, 5, 10],
      orderQty: 5,
      ccy: 'ZAR',
      ops: [{ mc: 'M07', kind: '', setupH: 1, runMin: 12, rate: 900, setupRate: 900 }],
      parts: [],
      value: 1234,
      summary: [{ n: 5, price: 246.8, total: 1234, wd: 9 }]
    },
    over || {}
  );
}
function lines(a) {
  return a.lines('quotes.jsonl').map(function (l) {
    return JSON.parse(l);
  });
}

test('QUOTE save: Quote station creates Q-<year>-0001; server stamps id, time and station; record stored as sent', async function (t) {
  var a = await app(t);
  var r = await a.post('/api/quote-save', quote(), QS);
  var yr = new Date().getFullYear();
  assert.equal(r.json.ok, true, r.text);
  assert.equal(r.json.id, 'Q-' + yr + '-0001');
  var L = lines(a);
  assert.equal(L.length, 1);
  assert.equal(L[0].by, 'Quote 1', 'saved by the station name, not a person');
  assert.ok(Date.parse(L[0].saved) > 0, 'server time');
  assert.equal(L[0].value, 1234, 'OBSERVED: the browser-calculated value is stored as sent');
  var r2 = await a.post('/api/quote-save', quote({ pn: 'SYN-Q-2' }), QS);
  assert.equal(r2.json.id, 'Q-' + yr + '-0002', 'next number in the year');
  var list = (await a.get('/api/quote-list', QS)).json;
  assert.equal(list.length, 2);
  var got = (await a.get('/api/quote-get?id=' + r.json.id, QS)).json;
  assert.equal(got.cust, 'Fictional Customer');
  assert.equal(got.ref, 'RFQ-SYN-7', 'customer RFQ reference is free text');
});

test('QUOTE edit: re-saving appends a new line; the last line is the current version; OBSERVED no conflict check', async function (t) {
  var a = await app(t);
  var id = (await a.post('/api/quote-save', quote(), QS)).json.id;
  await a.post('/api/quote-save', quote({ id: id, desc: 'Edit by station A' }), QS);
  await a.post('/api/quote-save', quote({ id: id, desc: 'Edit by station B' }), QS);
  assert.equal(lines(a).length, 3, 'append-only history');
  var got = (await a.get('/api/quote-get?id=' + id, QS)).json;
  assert.equal(
    got.desc,
    'Edit by station B',
    'OBSERVED: last save wins; an earlier editor is silently overwritten'
  );
  assert.equal((await a.get('/api/quote-list', QS)).json.length, 1, 'one quote');
});

test('QUOTE validation: only a completely empty quote is refused; OBSERVED prices/values are not checked', async function (t) {
  var a = await app(t);
  var e = await a.post('/api/quote-save', {}, QS);
  assert.equal(e.status, 400);
  assert.match(e.json.err, /empty/);
  var neg = await a.post('/api/quote-save', quote({ value: -500, qtys: ['abc'], ccy: 'XXX' }), QS);
  assert.equal(
    neg.json.ok,
    true,
    'OBSERVED: negative value, nonsense quantity and unknown currency are accepted'
  );
  var big = await a.post('/api/quote-save', quote({ notes: 'x'.repeat(210000) }), QS).catch(function (err) {
    return { error: err.code || err.message };
  });
  assert.ok(
    big.error || big.status !== 200,
    'OBSERVED: a quote over 200 KB is cut off (connection dropped), not saved'
  );
  assert.equal(lines(a).length, 1, 'only the accepted save is stored');
});

test('QUOTE roles: Management/Admin may only mark Sent/Accepted/Rejected; content from their browser is ignored', async function (t) {
  var a = await app(t);
  var id = (await a.post('/api/quote-save', quote(), QS)).json.id;
  var mNew = await a.post('/api/quote-save', quote(), MG);
  assert.equal(mNew.status, 403, 'Management cannot create a quotation');
  var mDraft = await a.post('/api/quote-save', { id: id, status: 'draft' }, MG);
  assert.equal(mDraft.status, 403, 'Management cannot move a quote back to draft');
  var sent = await a.post('/api/quote-save', { id: id, status: 'sent', value: 1, desc: 'hacked' }, MG);
  assert.equal(sent.json.ok, true);
  var g = (await a.get('/api/quote-get?id=' + id, MG)).json;
  assert.equal(g.status, 'sent');
  assert.equal(g.value, 1234, 'value from the Management browser ignored');
  assert.equal(g.desc, 'Fictional bracket', 'content from the Management browser ignored');
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(g.sent), 'sent date recorded');
  await a.post('/api/quote-save', { id: id, status: 'won', po: 'SYN-PO-42' }, AD);
  g = (await a.get('/api/quote-get?id=' + id, AD)).json;
  assert.equal(g.status, 'won', 'Admin may also accept');
  assert.equal(g.po, 'SYN-PO-42', 'customer PO is captured on acceptance (optional, free text)');
  assert.equal(g.by, 'Admin 1');
  var id2 = (await a.post('/api/quote-save', quote({ pn: 'SYN-Q-2' }), QS)).json.id;
  await a.post('/api/quote-save', { id: id2, status: 'lost', lostWhy: 'Price too high' }, MG);
  assert.equal((await a.get('/api/quote-get?id=' + id2, MG)).json.lostWhy, 'Price too high');
});

test('QUOTE roles: OBSERVED a Quote station can set any status itself (won without Management, won back to draft)', async function (t) {
  var a = await app(t);
  var id = (await a.post('/api/quote-save', quote(), QS)).json.id;
  await a.post('/api/quote-save', quote({ id: id, status: 'won', po: 'SYN-PO-1' }), QS);
  assert.equal((await a.get('/api/quote-get?id=' + id, QS)).json.status, 'won');
  await a.post('/api/quote-save', quote({ id: id, status: 'draft', po: '' }), QS);
  var g = (await a.get('/api/quote-get?id=' + id, QS)).json;
  assert.equal(g.status, 'draft', 'a won quote can be moved back to draft');
  assert.equal(g.po, '', 'and its PO cleared');
});

test('QUOTE access: machine tablets and unknown browsers are refused; release and PCC numbers need a Management/Admin desk', async function (t) {
  var a = await app(t);
  for (var u of ['/api/quote-list', '/api/quote-init', '/quote']) {
    assert.equal((await a.get(u)).status, 403, 'anonymous ' + u);
    assert.equal((await a.get(u, OP)).status, 403, 'tablet ' + u);
  }
  assert.equal((await a.post('/api/quote-save', quote(), OP)).status, 403);
  assert.equal(
    (await a.get('/api/pcc-next?peek=1', QS)).status,
    403,
    'Quote station cannot hand out PCC numbers'
  );
  assert.equal((await a.get('/api/pcc-next?peek=1', AD)).json.ok, true, 'Admin can');
  var init = (await a.get('/api/quote-init', MG)).json;
  assert.ok(
    Array.isArray(init.machines) && init.machines.length > 0,
    'machine list with rates is sent to quote viewers'
  );
  assert.ok('rate' in init.machines[0], 'hourly rates are part of quote-init (Management view included)');
  var role = (await a.get('/api/quote-role', MG)).json;
  assert.deepEqual([role.edit, role.view], [false, true]);
});

test('QUOTE drawing: PDF stored once by content hash; non-PDF refused; Management may read, tablet may not', async function (t) {
  var a = await app(t);
  var pdf = Buffer.from('%PDF-1.4\n% fictional drawing\n%%EOF\n');
  var bad = await a.post(
    '/api/quote-pdf',
    Buffer.from('not a pdf'),
    Object.assign({ 'Content-Type': 'application/pdf' }, QS)
  );
  assert.equal(bad.status, 400);
  var up = await a.post('/api/quote-pdf', pdf, Object.assign({ 'Content-Type': 'application/pdf' }, QS));
  assert.match(up.json.id, /^[a-f0-9]{16}$/);
  var again = await a.post('/api/quote-pdf', pdf, Object.assign({ 'Content-Type': 'application/pdf' }, QS));
  assert.equal(again.json.id, up.json.id, 'same file, same id, stored once');
  assert.equal(fs.readdirSync(a.file('uploads/quote-pdf')).length, 1);
  assert.equal((await a.get('/api/quote-pdf?id=' + up.json.id, MG)).status, 200);
  assert.equal((await a.get('/api/quote-pdf?id=' + up.json.id, OP)).status, 403);
  var mgUp = await a.post('/api/quote-pdf', pdf, Object.assign({ 'Content-Type': 'application/pdf' }, MG));
  assert.equal(mgUp.status, 403, 'only a Quote station uploads drawings');
});

test('RELEASE routing (upload.html routeOf): OBSERVED only machining/heat-treat steps reach the floor; quote op numbers are replaced', function () {
  var src = fs.readFileSync(path.join(H.ROOT, 'upload.html'), 'utf8'),
    start = src.indexOf('function routeOf('),
    end = src.indexOf('\n        function render()', start);
  assert.ok(start > 0 && end > start, 'routeOf found in upload.html');
  var ctx = { window: { ML: { Mill: ['M07'], Lathe: [], Wire: [], 'Heat treat': [] } }, ML: {} };
  vm.runInNewContext(src.slice(start, end) + '\nthis.routeOf = routeOf;', ctx);
  var route = JSON.parse(
    JSON.stringify(
      ctx.routeOf(
        {
          ops: [
            { mc: 'PRO', mkind: 'workcentre', name: 'Programming', setupH: 2 },
            { mc: 'Mat-S', mkind: 'workcentre', name: 'Material' },
            { mc: 'M07', mkind: 'mill', name: 'Mill op 1', setupH: 1, runMin: 12 },
            { mc: 'HT-01', mkind: 'ht', kind: 'ht', name: 'Stress relief', setupH: 0, runMin: 0 },
            { mc: 'ZAN1', mkind: 'outside', kind: 'outside', name: 'Anodise' },
            { mc: 'M99', mkind: 'mill', name: 'Mill op 2', setupH: 0.5, runMin: 6 },
            { mc: 'INSP', mkind: 'inspection', name: 'Final inspection', setupH: 1, runMin: 3 }
          ]
        },
        10
      )
    )
  ); /* copy out of the vm context so deepEqual compares plain arrays */
  assert.deepEqual(
    route.map(function (r) {
      return r.n + ':' + r.wc + ':' + (r.mc || '-') + ':' + r.h;
    }),
    ['10:Mill:M07:3', '20:Heat treat:-:0.1', '30:Mill:-:1.5'],
    'programming, material, outside processes and inspection are dropped; hours = set-up + run x qty; unknown machine left blank; zero-hour step becomes 0.1 h'
  );
});
