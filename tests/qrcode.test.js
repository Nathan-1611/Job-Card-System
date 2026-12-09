/* QR CODE (qrcode.js): the offline generator behind the PCC + PO code on the job pack cover. See docs/QRCODE.md.
   Node has no QR reader built in, so these tests check the structure a reader relies on (size, finder and timing
   patterns, format information with its error check) plus one golden code that was read back with a real decoder. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  crypto = require('crypto'),
  QR = require('../qrcode.js'),
  H = require('./helpers');

function bits(m) {
  return m.modules
    .map(function (r) {
      return r
        .map(function (b) {
          return b ? 1 : 0;
        })
        .join('');
    })
    .join('\n');
}
// format information: 15 bits, BCH(15,5) with generator 0x537, XOR mask 0x5412 (ISO/IEC 18004 7.9)
function readFormat(m, copy) {
  var M = m.modules,
    n = m.size,
    v = 0,
    i;
  function at(x, y) {
    return M[y][x] ? 1 : 0;
  }
  var pos = [];
  if (copy === 1) {
    for (i = 0; i <= 5; i++) pos.push([8, i]);
    pos.push([8, 7], [8, 8], [7, 8]);
    for (i = 9; i < 15; i++) pos.push([14 - i, 8]);
  } else {
    for (i = 0; i < 8; i++) pos.push([n - 1 - i, 8]);
    for (i = 8; i < 15; i++) pos.push([8, n - 15 + i]);
  }
  pos.forEach(function (p, k) {
    v |= at(p[0], p[1]) << k;
  });
  return v;
}

test('qrcode: PCC + PO text and reading it back from a scanner', function () {
  assert.equal(QR.jobText('24036', '4500123456'), 'PCC:24036;PO:4500123456');
  assert.equal(QR.jobText('24036', ''), 'PCC:24036;PO:');
  assert.equal(
    QR.jobText(' 24036 ', 'PO 1;2\n3'),
    'PCC:24036;PO:PO 1 2 3',
    'separators in a value are taken out'
  );
  assert.deepEqual(QR.parseJob('PCC:24036;PO:4500123456'), { pcc: '24036', po: '4500123456' });
  assert.deepEqual(QR.parseJob('PCC:24036;PO:'), { pcc: '24036', po: '' });
  assert.deepEqual(QR.parseJob('pccÖ24036ÜpoÖ12'), { pcc: '24036', po: '12' }, 'other keyboard layouts');
  assert.deepEqual(QR.parseJob('PCC 24036 PO 45 00'), { pcc: '24036', po: '45 00' });
  assert.equal(QR.parseJob('BIN-0412'), null, 'a bin label is not a PCC code');
  assert.equal(QR.parseJob(''), null);
});

test('qrcode: grid structure, format information and version choice', function () {
  ['L', 'M', 'Q', 'H'].forEach(function (ecl) {
    [1, 30, 60, 110].forEach(function (len) {
      var m = QR.matrix('x'.repeat(len), ecl); /* 110 bytes fits every level (limit at H is 119) */
      assert.equal(m.size, m.version * 4 + 17, 'size follows the version');
      assert.equal(m.modules.length, m.size);
      // finder pattern centres are dark, ring 2 is light, ring 4 (separator) is light
      [
        [3, 3],
        [m.size - 4, 3],
        [3, m.size - 4]
      ].forEach(function (c) {
        assert.equal(m.modules[c[1]][c[0]], true);
        assert.equal(m.modules[c[1]][c[0] + 2], false);
        assert.equal(m.modules[c[1]][c[0] - 3], true);
      });
      for (var i = 8; i < m.size - 8; i++) {
        assert.equal(m.modules[6][i], i % 2 === 0, 'timing row');
        assert.equal(m.modules[i][6], i % 2 === 0, 'timing column');
      }
      assert.equal(m.modules[m.size - 8][8], true, 'dark module');
      var f1 = readFormat(m, 1),
        f2 = readFormat(m, 2);
      assert.equal(f1, f2, 'both format copies agree');
      var raw = f1 ^ 0x5412,
        r = raw;
      for (var k = 14; k >= 10; k--) if ((r >>> k) & 1) r ^= 0x537 << (k - 10);
      assert.equal(r, 0, 'format bits carry a valid BCH check');
      assert.equal(raw >>> 13, { L: 1, M: 0, Q: 3, H: 2 }[ecl], 'error level in the format bits');
      assert.equal((raw >>> 10) & 7, m.mask, 'mask in the format bits');
    });
  });
  assert.equal(
    QR.matrix('PCC:24036;PO:4500123456', 'Q').version,
    3,
    'a PCC + PO code is small (version 3 at level Q)'
  );
  assert.throws(function () {
    QR.matrix('z'.repeat(200), 'Q');
  }, /too long/);
});

test('qrcode: golden code (decoded with OpenCV when it was made) stays the same', function () {
  var m = QR.matrix('PCC:24036;PO:4500123456', 'Q');
  assert.equal(m.mask, 2);
  assert.equal(
    crypto.createHash('sha256').update(bits(m)).digest('hex'),
    'dfcefa58e8e5c12d8b33d86204ea29bdde3c120d2ed8bcf6e4dadd2c22b7c7fb',
    'the encoder output changed: re-check the new output with a real QR reader before updating this hash'
  );
  var svg = QR.svg('PCC:1;PO:2', { ecl: 'Q', border: 4 });
  assert.match(svg, /^<svg [^>]*viewBox="0 0 29 29"/, 'version 1 + 4-module quiet zone = 29');
  assert.doesNotMatch(svg, /https?:\/\/(?!www\.w3\.org\/2000\/svg)/, 'nothing is fetched from outside');
});

test('qrcode: the server sends /qrcode.js to every browser (the job pack loads it)', async function (t) {
  var app = await H.start({ open: false });
  t.after(function () {
    return app.clean();
  });
  var r = await app.get('/qrcode.js');
  assert.equal(r.status, 200);
  assert.match(String(r.headers['content-type']), /javascript/);
  assert.match(r.text, /jobText/);
});

test('qrcode: without qrcode.js the server answers 404 at once (the pack page must not hang on its script tag)', async function (t) {
  var app = await H.start({ open: false });
  t.after(function () {
    return app.clean();
  });
  require('fs').unlinkSync(app.file('qrcode.js'));
  var r = await app.get('/qrcode.js');
  assert.equal(r.status, 404);
});
