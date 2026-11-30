#!/usr/bin/env node
/* Read-only scanner for .DBF files (FoxPro / dBase). It only OPENS files for reading and never writes anything.
   RUN IT ON A COPY of the data folder, not on the live Estitrack folder.
   node tools/dbf-scan.js <folder> [--sample 2] [--out report.txt]
   Prints, for every .dbf: file, records, size, last changed, and the field names with types.
   Then a "likely tables" list: tables whose fields look like parts / routings / quotes / customers / work centres.
   --sample N also prints N records of each table (can contain prices and customer names: do not share them if that is a problem).
   node tools/dbf-scan.js <folder> --find 25721 --tables order,aoperate,orelease,jcardman --out pcc.txt
   prints every record in those tables where a text field equals the value (e.g. one PCC number), with dates, money and MEMO text decoded.
   --limit N shows up to N records per table (default 40, unlimited with "*"). Add --contains to match part of a field. --find "*" lists every record of the named tables.  Only the tables you name are searched. */
'use strict';
var fs = require('fs'),
  path = require('path');
var dir = process.argv[2],
  N = 0,
  OUT = '',
  FIND = '',
  TABLES = null,
  CONT = false,
  LIMIT = 0;
for (var i = 3; i < process.argv.length; i++) {
  if (process.argv[i] === '--sample') N = +process.argv[++i] || 2;
  else if (process.argv[i] === '--out') OUT = process.argv[++i];
  else if (process.argv[i] === '--find') FIND = String(process.argv[++i] || '').toLowerCase();
  else if (process.argv[i] === '--tables')
    TABLES = String(process.argv[++i] || '')
      .toLowerCase()
      .split(',')
      .map(function (x) {
        return x.trim().replace(/\.dbf$/, '');
      });
  else if (process.argv[i] === '--contains') CONT = true;
  else if (process.argv[i] === '--limit') LIMIT = parseInt(process.argv[++i], 10) || 0;
}
if (!dir || !fs.existsSync(dir)) {
  console.log('Usage: node tools/dbf-scan.js <folder with .dbf files> [--sample 2] [--out report.txt]');
  process.exit(1);
}
function walk(d, L) {
  fs.readdirSync(d).forEach(function (n) {
    var p = path.join(d, n),
      s;
    try {
      s = fs.statSync(p);
    } catch (e) {
      return;
    }
    if (s.isDirectory()) walk(p, L);
    else if (/\.dbf$/i.test(n)) L.push(p);
  });
  return L;
}
function readHead(file) {
  var fd = fs.openSync(file, 'r'),
    h = Buffer.alloc(32);
  try {
    if (fs.readSync(fd, h, 0, 32, 0) < 32) return null;
    var recs = h.readUInt32LE(4),
      hl = h.readUInt16LE(8),
      rl = h.readUInt16LE(10),
      buf = Buffer.alloc(Math.min(hl, 65536)),
      f = [],
      o = 32;
    fs.readSync(fd, buf, 0, buf.length, 0);
    while (o + 32 <= buf.length && buf[o] !== 0x0d) {
      var nm = buf.toString('latin1', o, o + 11).replace(/\0.*$/, ''),
        ty = String.fromCharCode(buf[o + 11]),
        ln = buf[o + 16],
        dc = buf[o + 17];
      f.push({ n: nm, t: ty, l: ln, d: dc });
      o += 32;
    }
    return { ver: h[0], recs: recs, hl: hl, rl: rl, f: f };
  } finally {
    fs.closeSync(fd);
  }
}
function sample(file, hd, k) {
  var fd = fs.openSync(file, 'r'),
    out = [],
    rec = Buffer.alloc(hd.rl);
  try {
    for (var r = 0; r < Math.min(k, hd.recs); r++) {
      fs.readSync(fd, rec, 0, hd.rl, hd.hl + r * hd.rl);
      if (rec[0] === 0x2a) continue;
      var p = 1,
        row = {};
      hd.f.forEach(function (x) {
        var v = rec
          .toString('latin1', p, p + x.l)
          .replace(/\0/g, '')
          .trim();
        p += x.l;
        if (x.t !== 'M' && x.t !== 'G' && x.t !== 'P' && v) row[x.n] = v.slice(0, 40);
      });
      out.push(row);
    }
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

/* ---- record decoding (FoxPro field types) and memo files ---- */
function memoFile(file) {
  var b = file.replace(/\.dbf$/i, ''),
    d = path.dirname(file),
    base = path.basename(b).toLowerCase(),
    hit = null;
  fs.readdirSync(d).forEach(function (n) {
    var l = n.toLowerCase();
    if (l === base + '.fpt' || l === base + '.dbt') hit = path.join(d, n);
  });
  return hit;
}
function readMemo(mf, blk) {
  if (!mf || !blk) return '';
  var fd = fs.openSync(mf, 'r');
  try {
    var h = Buffer.alloc(8);
    fs.readSync(fd, h, 0, 8, 0);
    var bs = h.readUInt16BE(6) || 64,
      pos = blk * bs,
      hh = Buffer.alloc(8);
    if (fs.readSync(fd, hh, 0, 8, pos) < 8) return '';
    var len = hh.readUInt32BE(4);
    if (len <= 0 || len > 2000000) return '';
    var data = Buffer.alloc(len);
    fs.readSync(fd, data, 0, len, pos + 8);
    return data.toString('latin1').replace(/\0/g, '').replace(/\r\n?/g, '\n').trim();
  } finally {
    fs.closeSync(fd);
  }
}
function decode(rec, p, x, mf) {
  var raw = rec.slice(p, p + x.l);
  switch (x.t) {
    case 'C':
      return raw.toString('latin1').replace(/\0/g, '').trim();
    case 'N':
    case 'F':
      return raw.toString('latin1').trim();
    case 'D': {
      var v = raw.toString('latin1').trim();
      return v.length === 8 ? v.slice(0, 4) + '-' + v.slice(4, 6) + '-' + v.slice(6) : '';
    }
    case 'L': {
      var c = raw.toString('latin1').trim().toUpperCase();
      return c === 'T' || c === 'Y' ? 'true' : c === 'F' || c === 'N' ? 'false' : '';
    }
    case 'I':
      return String(raw.readInt32LE(0));
    case 'Y':
      return String(Number(raw.readBigInt64LE(0)) / 10000);
    case 'B':
      return String(raw.readDoubleLE(0));
    case 'T': {
      var jd = raw.readInt32LE(0),
        ms = raw.readInt32LE(4);
      if (!jd) return '';
      var dt = new Date(Date.UTC(1970, 0, 1) + (jd - 2440588) * 864e5 + ms);
      return dt.toISOString().replace('T', ' ').slice(0, 19);
    }
    case 'M': {
      var blk = x.l === 4 ? raw.readUInt32LE(0) : parseInt(raw.toString('latin1').trim(), 10) || 0;
      return readMemo(mf, blk);
    }
    default:
      return '';
  }
}
function findRecords(file, hd, needle, cont) {
  var fd = fs.openSync(file, 'r'),
    mf = memoFile(file),
    out = [],
    CH = 2000,
    buf = Buffer.alloc(CH * hd.rl);
  try {
    for (var r0 = 0; r0 < hd.recs; r0 += CH) {
      var n = Math.min(CH, hd.recs - r0),
        got = (fs.readSync(fd, buf, 0, n * hd.rl, hd.hl + r0 * hd.rl) / hd.rl) | 0;
      for (var i = 0; i < got; i++) {
        var rec = buf.slice(i * hd.rl, (i + 1) * hd.rl);
        if (rec[0] === 0x2a) continue;
        var p = 1,
          hit = false;
        for (var k = 0; k < hd.f.length && !hit; k++) {
          var x = hd.f[k];
          if (x.t === 'C') {
            var v = rec
              .toString('latin1', p, p + x.l)
              .replace(/\0/g, '')
              .trim()
              .toLowerCase();
            if (v && (needle === '*' || (cont ? v.indexOf(needle) > -1 : v === needle))) hit = true;
          }
          p += x.l;
        }
        if (!hit) continue;
        p = 1;
        var row = {};
        hd.f.forEach(function (x) {
          var v = decode(rec, p, x, mf);
          p += x.l;
          if (v !== '' && v !== '0' && v !== '0.00' && v !== 'false') row[x.n] = v;
        });
        out.push(row);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return out;
}
var KEYS = {
  parts: /part|item|drawing|revis|descr/i,
  routing: /^op|oper|workc|wc|route|setup|cycle|gross|inv_op/i,
  quote: /quote|ucost|tot_cost/i,
  customer: /cust|client/i,
  order: /shop|pcc|po_|sales/i,
  rates: /rate|cost_c|dept|machine/i
};

if (FIND) {
  var fl = [
      'FIND "' + FIND + '" in ' + dir + (TABLES ? ' (tables: ' + TABLES.join(', ') + ')' : ' (ALL tables)')
    ],
    allf = walk(dir, []).sort();
  allf.forEach(function (f) {
    var nm = path
      .basename(f)
      .toLowerCase()
      .replace(/\.dbf$/, '');
    if (TABLES && TABLES.indexOf(nm) < 0) return;
    var hd;
    try {
      hd = readHead(f);
    } catch (e) {
      return;
    }
    if (!hd || !hd.recs) return;
    var rows;
    try {
      rows = findRecords(f, hd, FIND, CONT);
    } catch (e) {
      fl.push('\n' + path.relative(dir, f) + ': ' + e.message);
      return;
    }
    if (!rows.length) return;
    fl.push('\n=== ' + path.relative(dir, f) + ': ' + rows.length + ' record' + (rows.length > 1 ? 's' : ''));
    var LM = LIMIT || (FIND === '*' ? 100000 : 40);
    rows.slice(0, LM).forEach(function (r, i) {
      fl.push('-- record ' + (i + 1));
      Object.keys(r).forEach(function (k) {
        fl.push('  ' + k + ' = ' + String(r[k]).replace(/\n/g, '\n      '));
      });
    });
    if (rows.length > LM) fl.push('  ... ' + (rows.length - LM) + ' more records not shown');
  });
  var ft = fl.join('\n') + '\n';
  if (OUT) {
    fs.writeFileSync(OUT, ft);
    console.log('Written to ' + OUT);
  } else console.log(ft);
  process.exit(0);
}
var lines = [],
  found = [],
  files = walk(dir, []).sort();
lines.push('Scanned ' + dir + ': ' + files.length + ' .dbf files');
files.forEach(function (f) {
  var hd;
  try {
    hd = readHead(f);
  } catch (e) {
    lines.push('\n' + f + ': cannot read (' + e.message + ')');
    return;
  }
  if (!hd) {
    lines.push('\n' + f + ': not a table');
    return;
  }
  var st = fs.statSync(f),
    names = hd.f.map(function (x) {
      return x.n.toLowerCase();
    }),
    tags = [];
  Object.keys(KEYS).forEach(function (k) {
    var n = names.filter(function (x) {
      return KEYS[k].test(x);
    }).length;
    if (n >= 2) tags.push(k + '(' + n + ')');
  });
  lines.push(
    '\n' +
      path.relative(dir, f) +
      '   ' +
      hd.recs +
      ' records   ' +
      Math.round(st.size / 1024) +
      ' KB   changed ' +
      st.mtime.toISOString().slice(0, 10) +
      (tags.length ? '   LOOKS LIKE: ' + tags.join(', ') : '')
  );
  lines.push(
    '  fields: ' +
      hd.f
        .map(function (x) {
          return x.n + ':' + x.t + x.l + (x.d ? '.' + x.d : '');
        })
        .join('  ')
  );
  if (tags.length) found.push({ f: path.relative(dir, f), recs: hd.recs, tags: tags });
  if (N)
    sample(f, hd, N).forEach(function (r, i) {
      lines.push('  sample ' + (i + 1) + ': ' + JSON.stringify(r));
    });
});
lines.push('\n=== likely tables ===');
found
  .sort(function (a, b) {
    return b.tags.length - a.tags.length || b.recs - a.recs;
  })
  .forEach(function (x) {
    lines.push(x.f + '  ' + x.recs + ' records  ' + x.tags.join(', '));
  });
var txt = lines.join('\n') + '\n';
if (OUT) {
  fs.writeFileSync(OUT, txt);
  console.log('Report written to ' + OUT + ' (' + files.length + ' tables)');
} else console.log(txt);
