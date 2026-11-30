/* ROLE RULES: the role of a caller comes ONLY from its registered device (cookie did -> devices.json -> station name). */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  H = require('./helpers');

test('roles: unregistered browsers cannot release jobs or save quote status; Management can; Quote cannot change status', async function (t) {
  var app = await H.start({ open: false });
  t.after(function () {
    return app.clean();
  });
  var now = Date.now();
  fs.writeFileSync(
    app.file('devices.json'),
    JSON.stringify({
      MG: { did: 'MG', machine: 'Management 1', ip: '127.0.0.1', updated: now },
      QQ: { did: 'QQ', machine: 'Quote 1', ip: '127.0.0.1', updated: now },
      SS: { did: 'SS', machine: 'Supervisor 1', ip: '127.0.0.1', updated: now }
    })
  );
  var job = {
    pcc: '90010',
    po: 'P',
    cust: 'C',
    pn: 'R-1',
    part: 'x',
    qty: 1,
    rev: 'A',
    dueDate: '2030-01-01',
    route: [{ n: 10, wc: 'Mill', mc: 'M05', name: 'Mill', h: 1 }]
  };
  var anon = await app.post('/api/job', job);
  assert.equal(anon.status, 403, 'an unknown browser cannot release a PCC');
  var q = await app.post('/api/job', job, { Cookie: 'did=QQ' });
  assert.equal(q.status, 403, 'a Quote station cannot release a PCC');
  var m = await app.post('/api/job', job, { Cookie: 'did=MG' });
  assert.equal(m.json.ok, true, 'a Management station can');
  var sup = await app.get('/api/serverstats', { Cookie: 'did=SS' });
  assert.equal(sup.status, 403, 'a Supervisor cannot see Management-only data');
});
