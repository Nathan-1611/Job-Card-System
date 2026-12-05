/* QR CODES (docs/QR-CODES.md): the job card code on the pack cover (PCC:<pcc>;PO:<po>) and the printed employee badge (EMP:<number>).
   Node has no QR reader, so these tests check what a reader relies on (size, finder patterns, dark module, format bits) plus two golden
   matrices. The golden hashes were taken from codes that a real reader (OpenCV) decoded: if you change the encoder and they fail,
   check the new output with a real reader before updating them. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  crypto = require('crypto'),
  QR = require('../qrcode.js'),
  H = require('./helpers');

function hash(m) {
  return crypto
    .createHash('sha256')
    .update(
      m.modules
        .map(function (r) {
          return r
            .map(function (x) {
              return x ? 1 : 0;
            })
            .join('');
        })
        .join('|')
    )
    .digest('hex')
    .slice(0, 16);
}

test('qr payloads: job card and employee badge round-trip, tolerant of other keyboard layouts', function () {
  assert.equal(QR.jobText('24036', '4500123'), 'PCC:24036;PO:4500123');
  assert.equal(QR.jobText('90124', 'A;B\nC'), 'PCC:90124;PO:A B C', 'separators are taken out of values');
  assert.deepEqual(QR.parseJob('PCC:24036;PO:4500123'), { pcc: '24036', po: '4500123' });
  assert.deepEqual(QR.parseJob('PCCÖ24036ÖPOÖ45'), { pcc: '24036', po: '45' }, 'another keyboard layout');
  assert.deepEqual(QR.parseJob('PCC:90124;PO:'), { pcc: '90124', po: '' });
  assert.equal(QR.parseJob('EMP:1042'), null);
  assert.equal(QR.empText('1042'), 'EMP:1042');
  assert.equal(QR.parseEmp('EMP:1042'), '1042');
  assert.equal(QR.parseEmp('empÖ7'), '7');
  assert.equal(QR.parseEmp('PCC:24036;PO:1'), null);
  assert.equal(QR.parseEmp('1042'), null, 'a bare number is not a badge');
});

test('qr matrix: structure a reader relies on, and golden codes', function () {
  var m = QR.matrix('PCC:24036;PO:4500123456', 'Q');
  assert.equal(m.size, 4 * m.version + 17);
  // finder pattern corners are dark, their separators light
  [
    [0, 0],
    [m.size - 7, 0],
    [0, m.size - 7]
  ].forEach(function (c) {
    assert.equal(m.modules[c[1]][c[0]], true);
    assert.equal(m.modules[c[1] + 3][c[0] + 3], true, 'finder centre');
    assert.equal(m.modules[c[1] + 1][c[0] + 1], false, 'finder ring');
  });
  assert.equal(m.modules[m.size - 8][8], true, 'dark module');
  // both copies of the format information agree and carry level Q (11) and the chosen mask
  var a = 0,
    b = 0,
    k;
  for (k = 0; k <= 5; k++) a |= (m.modules[k][8] ? 1 : 0) << k;
  a |= (m.modules[7][8] ? 1 : 0) << 6;
  a |= (m.modules[8][8] ? 1 : 0) << 7;
  a |= (m.modules[8][7] ? 1 : 0) << 8;
  for (k = 9; k < 15; k++) a |= (m.modules[8][14 - k] ? 1 : 0) << k;
  for (k = 0; k < 8; k++) b |= (m.modules[8][m.size - 1 - k] ? 1 : 0) << k;
  for (k = 8; k < 15; k++) b |= (m.modules[m.size - 15 + k][8] ? 1 : 0) << k;
  assert.equal(a, b, 'format copies agree');
  var d = (a ^ 0x5412) >> 10;
  assert.equal(d >> 3, 3, 'level Q');
  assert.equal(d & 7, m.mask);
  assert.equal(hash(m), '9390545e8a251c72', 'golden job card code (v3)');
  assert.equal(hash(QR.matrix('EMP:1042', 'Q')), '127e1a53436f9c6d', 'golden badge code (v1)');
  assert.ok(/^<svg[^>]+viewBox="0 0 29 29"/.test(QR.svg('PCC:1;PO:2', { ecl: 'Q', border: 4 })));
  assert.throws(function () {
    QR.matrix(new Array(300).join('x'), 'H');
  }, /too long/);
});

test('server: /qrcode.js is served, and a printed badge (EMP: taken off) is checked against the cards', async function (t) {
  var app = await H.start();
  t.after(function () {
    return app.clean();
  });
  var js = await app.get('/qrcode.js');
  assert.equal(js.status, 200);
  assert.ok(/jobText/.test(js.text));
  var r = await app.post('/api/badges', { uid: 'A1B2C3D4', emp: '1042', name: 'Test Person', role: 'mgmt' });
  assert.equal(r.json.ok, true);
  var b = await app.get('/api/badge?emp=1042');
  assert.equal(b.json.ok, true);
  assert.equal(b.json.name, 'Test Person');
  assert.equal(b.json.role, '', 'a printed badge never carries a sign-off role');
  var c = await app.get('/api/badge?uid=A1B2C3D4');
  assert.equal(c.json.role, 'mgmt', 'the card still does');
  assert.equal((await app.get('/api/badge?emp=9999')).json.err, 'unknown');
  await app.post('/api/badges', { uid: 'A1B2C3D4', active: false });
  assert.equal(
    (await app.get('/api/badge?emp=1042')).json.err,
    'inactive',
    'switching the card off stops the badge'
  );
  await app.post('/api/badges', { uid: '0F0E0D0C', emp: '1042', name: 'Test Person' });
  assert.equal((await app.get('/api/badge?emp=1042')).json.ok, true, 'a new active card brings it back');
});
