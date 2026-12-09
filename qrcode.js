// qrcode.js - QR code generator for the job tracker. Runs fully offline: no outside library, no internet, no image download.
// The code is drawn as an SVG (sharp on screen and in print at any size). Plain ES5, so it also runs on the old Chrome 68 tablets.
//
//   QR.svg(text, {ecl:'M', border:4, size:120})   -> '<svg ...>' string
//   QR.matrix(text, 'M')                          -> {size, version, ecl, mask, modules: [[true/false,...],...]}  (row by row, true = black)
//   QR.jobText(pcc, po)                           -> 'PCC:24036;PO:4500123'  (what goes into the PCC pack code)
//   QR.empText(emp)                               -> 'EMP:1042'  (what goes into an employee badge)
//   QR.parseJob(scanned)                          -> {pcc:'24036', po:'4500123'} or null  (for TiTaVEND and any page that reads a scan)
//   QR.parseEmp(scanned)                          -> '1042' or null
//
// Byte mode (UTF-8), versions 1 to 10 (up to 213 bytes at level M; a PCC + PO uses about 30), error correction L / M / Q / H.
// Default level is Q (25% of the code can be dirty or torn and it still scans): job cards live on the shop floor.
// The payload formats are a contract with other programs (TiTaVEND): see docs/QR-CODES.md before changing them.
(function (root) {
  'use strict';
  // error correction per version 1..10: [EC codewords per block, blocks in group 1, data codewords per block in group 1, blocks in group 2, data codewords per block in group 2]
  var EC = {
    L: [
      [7, 1, 19],
      [10, 1, 34],
      [15, 1, 55],
      [20, 1, 80],
      [26, 1, 108],
      [18, 2, 68],
      [20, 2, 78],
      [24, 2, 97],
      [30, 2, 116],
      [18, 2, 68, 2, 69]
    ],
    M: [
      [10, 1, 16],
      [16, 1, 28],
      [26, 1, 44],
      [18, 2, 32],
      [24, 2, 43],
      [16, 4, 27],
      [18, 4, 31],
      [22, 2, 38, 2, 39],
      [22, 3, 36, 2, 37],
      [26, 4, 43, 1, 44]
    ],
    Q: [
      [13, 1, 13],
      [22, 1, 22],
      [18, 2, 17],
      [26, 2, 24],
      [18, 2, 15, 2, 16],
      [24, 4, 19],
      [18, 2, 14, 4, 15],
      [22, 4, 18, 2, 19],
      [20, 4, 16, 4, 17],
      [24, 6, 19, 2, 20]
    ],
    H: [
      [17, 1, 9],
      [28, 1, 16],
      [22, 2, 13],
      [16, 4, 9],
      [22, 2, 11, 2, 12],
      [28, 4, 15],
      [26, 4, 13, 1, 14],
      [26, 4, 14, 2, 15],
      [24, 4, 12, 4, 13],
      [28, 6, 15, 2, 16]
    ]
  };
  var FMT = { L: 1, M: 0, Q: 3, H: 2 };
  var ALIGN = [
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50]
  ];

  function utf8(s) {
    var out = [],
      i,
      c;
    s = String(s == null ? '' : s);
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        var d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }
  // Reed-Solomon over GF(256), polynomial 0x11D
  function gmul(x, y) {
    var z = 0;
    for (var i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z & 255;
  }
  function rsDivisor(deg) {
    var r = [],
      i,
      j,
      root = 1;
    for (i = 0; i < deg - 1; i++) r.push(0);
    r.push(1);
    for (i = 0; i < deg; i++) {
      for (j = 0; j < r.length; j++) {
        r[j] = gmul(r[j], root);
        if (j + 1 < r.length) r[j] ^= r[j + 1];
      }
      root = gmul(root, 2);
    }
    return r;
  }
  function rsRemainder(data, div) {
    var r = [],
      i,
      j,
      f;
    for (i = 0; i < div.length; i++) r.push(0);
    for (i = 0; i < data.length; i++) {
      f = data[i] ^ r.shift();
      r.push(0);
      for (j = 0; j < div.length; j++) r[j] ^= gmul(div[j], f);
    }
    return r;
  }
  function dataCw(v, ecl) {
    var e = EC[ecl][v - 1];
    return e[1] * e[2] + (e[3] || 0) * (e[4] || 0);
  }

  function matrix(text, ecl) {
    ecl = String(ecl || 'Q').toUpperCase();
    if (!EC[ecl]) ecl = 'Q';
    var bytes = utf8(text),
      v,
      cap,
      i,
      j;
    for (v = 1; v <= 10; v++) {
      cap = dataCw(v, ecl) * 8;
      if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= cap) break;
    }
    if (v > 10)
      throw new Error(
        'Text too long for the QR code (' +
          bytes.length +
          ' bytes, the limit at level ' +
          ecl +
          ' is ' +
          Math.floor((dataCw(10, ecl) * 8 - 20) / 8) +
          ').'
      );
    // 1. bit stream: mode 0100 (byte), length, data, terminator, padding
    var bits = [];
    function put(val, n) {
      for (var k = n - 1; k >= 0; k--) bits.push((val >>> k) & 1);
    }
    put(4, 4);
    put(bytes.length, v < 10 ? 8 : 16);
    for (i = 0; i < bytes.length; i++) put(bytes[i], 8);
    put(0, Math.min(4, cap - bits.length));
    while (bits.length % 8) bits.push(0);
    var data = [];
    for (i = 0; i < bits.length; i += 8) {
      var b = 0;
      for (j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      data.push(b);
    }
    for (i = 0; data.length < cap / 8; i++) data.push(i % 2 ? 0x11 : 0xec);
    // 2. split into blocks, add error correction, interleave
    var e = EC[ecl][v - 1],
      div = rsDivisor(e[0]),
      blocks = [],
      ecs = [],
      pos = 0,
      g,
      n,
      len;
    for (g = 0; g < 2; g++) {
      n = g ? e[3] || 0 : e[1];
      len = g ? e[4] : e[2];
      for (i = 0; i < n; i++) {
        var blk = data.slice(pos, pos + len);
        pos += len;
        blocks.push(blk);
        ecs.push(rsRemainder(blk, div));
      }
    }
    var cw = [],
      maxLen = 0;
    blocks.forEach(function (bk) {
      if (bk.length > maxLen) maxLen = bk.length;
    });
    for (i = 0; i < maxLen; i++)
      for (j = 0; j < blocks.length; j++) if (i < blocks[j].length) cw.push(blocks[j][i]);
    for (i = 0; i < e[0]; i++) for (j = 0; j < ecs.length; j++) cw.push(ecs[j][i]);
    // 3. the grid with its fixed patterns
    var size = v * 4 + 17,
      M = [],
      F = [];
    for (i = 0; i < size; i++) {
      M.push([]);
      F.push([]);
      for (j = 0; j < size; j++) {
        M[i].push(false);
        F[i].push(false);
      }
    }
    function fn(x, y, dark) {
      M[y][x] = !!dark;
      F[y][x] = true;
    }
    for (i = 0; i < size; i++) {
      fn(6, i, i % 2 === 0);
      fn(i, 6, i % 2 === 0);
    }
    [
      [3, 3],
      [size - 4, 3],
      [3, size - 4]
    ].forEach(function (c) {
      for (var dy = -4; dy <= 4; dy++)
        for (var dx = -4; dx <= 4; dx++) {
          var x = c[0] + dx,
            y = c[1] + dy,
            d = Math.max(Math.abs(dx), Math.abs(dy));
          if (x >= 0 && x < size && y >= 0 && y < size) fn(x, y, d !== 2 && d !== 4);
        }
    });
    var al = ALIGN[v - 1],
      last = al.length - 1;
    for (i = 0; i <= last; i++)
      for (j = 0; j <= last; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
        for (var ay = -2; ay <= 2; ay++)
          for (var ax = -2; ax <= 2; ax++)
            fn(al[i] + ax, al[j] + ay, Math.max(Math.abs(ax), Math.abs(ay)) !== 1);
      }
    function format(mask) {
      var d = (FMT[ecl] << 3) | mask,
        r = d,
        k;
      for (k = 0; k < 10; k++) r = (r << 1) ^ ((r >>> 9) * 0x537);
      var fb = ((d << 10) | r) ^ 0x5412;
      function bit(q) {
        return (fb >>> q) & 1;
      }
      for (k = 0; k <= 5; k++) fn(8, k, bit(k));
      fn(8, 7, bit(6));
      fn(8, 8, bit(7));
      fn(7, 8, bit(8));
      for (k = 9; k < 15; k++) fn(14 - k, 8, bit(k));
      for (k = 0; k < 8; k++) fn(size - 1 - k, 8, bit(k));
      for (k = 8; k < 15; k++) fn(8, size - 15 + k, bit(k));
      fn(8, size - 8, 1); // the dark module
    }
    format(0); // reserve the format areas now, the real bits go in once the mask is chosen
    if (v >= 7) {
      var r7 = v,
        k7;
      for (k7 = 0; k7 < 12; k7++) r7 = (r7 << 1) ^ ((r7 >>> 11) * 0x1f25);
      var vb = (v << 12) | r7;
      for (k7 = 0; k7 < 18; k7++) {
        var bt = (vb >>> k7) & 1,
          a = size - 11 + (k7 % 3),
          c2 = Math.floor(k7 / 3);
        fn(a, c2, bt);
        fn(c2, a, bt);
      }
    }
    // 4. the codewords, in the up-and-down zigzag from the bottom right
    var bi = 0,
      total = cw.length * 8;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++)
        for (j = 0; j < 2; j++) {
          var x = right - j,
            up = ((right + 1) & 2) === 0,
            y = up ? size - 1 - vert : vert;
          if (!F[y][x] && bi < total) {
            M[y][x] = ((cw[bi >>> 3] >>> (7 - (bi & 7))) & 1) === 1;
            bi++;
          }
        }
    }
    // 5. try the 8 masks, keep the one with the lowest penalty
    function masked(m, x, y) {
      switch (m) {
        case 0:
          return (x + y) % 2 === 0;
        case 1:
          return y % 2 === 0;
        case 2:
          return x % 3 === 0;
        case 3:
          return (x + y) % 3 === 0;
        case 4:
          return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
        case 5:
          return ((x * y) % 2) + ((x * y) % 3) === 0;
        case 6:
          return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
        default:
          return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
      }
    }
    function applyMask(m) {
      for (var yy = 0; yy < size; yy++)
        for (var xx = 0; xx < size; xx++) if (!F[yy][xx] && masked(m, xx, yy)) M[yy][xx] = !M[yy][xx];
    }
    function penalty() {
      var p = 0,
        x,
        y,
        run,
        col,
        dark = 0;
      function lines(get) {
        for (var a = 0; a < size; a++) {
          run = 1;
          col = get(a, 0);
          for (var b = 1; b <= size; b++) {
            var cur = b < size ? get(a, b) : null;
            if (cur === col) run++;
            else {
              if (run >= 5) p += 3 + run - 5;
              run = 1;
              col = cur;
            }
          }
          for (b = 0; b + 10 < size + 4; b++) {
            // finder-like 1:1:3:1:1 with 4 light modules on one side (light outside the grid counts)
            var s = '',
              t;
            for (t = b - 4; t < b + 11 - 4; t++) s += t >= 0 && t < size && get(a, t) ? '1' : '0';
            if (s === '00001011101' || s === '10111010000') p += 40;
          }
        }
      }
      lines(function (a, b) {
        return M[a][b];
      });
      lines(function (a, b) {
        return M[b][a];
      });
      for (y = 0; y < size - 1; y++)
        for (x = 0; x < size - 1; x++) {
          var c0 = M[y][x];
          if (c0 === M[y][x + 1] && c0 === M[y + 1][x] && c0 === M[y + 1][x + 1]) p += 3;
        }
      for (y = 0; y < size; y++) for (x = 0; x < size; x++) if (M[y][x]) dark++;
      p += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
      return p;
    }
    var best = 0,
      bestP = Infinity;
    for (var m = 0; m < 8; m++) {
      applyMask(m);
      format(m);
      var pn = penalty();
      if (pn < bestP) {
        bestP = pn;
        best = m;
      }
      applyMask(m);
    }
    applyMask(best);
    format(best);
    return { size: size, version: v, ecl: ecl, mask: best, modules: M };
  }

  function svg(text, o) {
    o = o || {};
    var q = matrix(text, o.ecl),
      b = o.border == null ? 4 : o.border,
      n = q.size + 2 * b,
      d = '',
      y,
      x;
    for (y = 0; y < q.size; y++)
      for (x = 0; x < q.size; x++) if (q.modules[y][x]) d += 'M' + (x + b) + ' ' + (y + b) + 'h1v1h-1z';
    var sz = o.size ? ' width="' + o.size + '" height="' + o.size + '"' : '';
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
      n +
      ' ' +
      n +
      '"' +
      sz +
      ' shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="' +
      n +
      '" height="' +
      n +
      '" fill="#fff"/><path d="' +
      d +
      '" fill="#000"/></svg>'
    );
  }

  // what a PCC pack code holds. ';' and line breaks are taken out of the values so the text always splits cleanly.
  function clean(s) {
    return String(s == null ? '' : s)
      .replace(/[;\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function jobText(pcc, po) {
    return 'PCC:' + clean(pcc) + ';PO:' + clean(po);
  }
  function empText(emp) {
    return 'EMP:' + clean(emp);
  }
  // reads a scan back. A USB/Bluetooth scanner types like a keyboard; on a non-US keyboard layout ':' and ';' can come out as other
  // characters, so any non-letter/number between the label and the value is accepted ('PCC:24036;PO:45', 'PCC 24036 PO 45', 'PCCÖ24036...').
  function parseJob(s) {
    s = String(s == null ? '' : s).trim();
    if (!s) return null;
    var m = /PCC[^A-Za-z0-9]{0,3}([A-Za-z0-9._-]+)/i.exec(s);
    if (!m) return null;
    var p = /[^A-Za-z0-9]PO[^A-Za-z0-9]{1,3}(.*)$/i.exec(s.slice(m.index + m[0].length));
    return { pcc: m[1], po: p ? p[1].trim() : '' };
  }
  function parseEmp(s) {
    var m = /^\s*EMP[^A-Za-z0-9]{0,3}([A-Za-z0-9._-]{1,12})\s*$/i.exec(String(s == null ? '' : s));
    return m ? m[1] : null;
  }

  var QR = {
    matrix: matrix,
    svg: svg,
    jobText: jobText,
    empText: empText,
    parseJob: parseJob,
    parseEmp: parseEmp
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = QR;
  else root.QR = QR;
})(this);
