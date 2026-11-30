/* Estitrack importer (READ-ONLY). Reads the FoxPro .DBF tables and writes plain JSON files; it never writes to the Estitrack folder.
   Zero dependencies.  Use it on a COPY of C:\NVN\DATA.

   node tools/estitrack-import.js machines <DATA folder> [--out machines-ref.json]

   machines : reads MACH_TYP.DBF -> machines-ref.json (code, description, group, axes, hourly rate, outside-supplier flag, tracker name)
              and prints a report of anything that looks wrong or does not map to the tracker's machine names.
   Never reads EMPLOYEE.DBF or q_cust.dbf (payroll / passwords). */
'use strict';
var fs = require('fs'),
  path = require('path');

function findFile(dir, base) {
  var hit = null;
  fs.readdirSync(dir).forEach(function (n) {
    if (n.toLowerCase() === base.toLowerCase()) hit = path.join(dir, n);
  });
  return hit;
}
function readTable(file) {
  var buf = fs.readFileSync(file),
    recs = buf.readUInt32LE(4),
    hl = buf.readUInt16LE(8),
    rl = buf.readUInt16LE(10),
    f = [],
    p = 32;
  while (buf[p] !== 0x0d && p < hl) {
    var nm = buf.toString('latin1', p, p + 11).replace(/\0.*$/, '');
    f.push({ n: nm, t: String.fromCharCode(buf[p + 11]), l: buf[p + 16] });
    p += 32;
  }
  var mf = findFile(path.dirname(file), path.basename(file).replace(/\.dbf$/i, '.fpt')),
    mb = mf ? fs.readFileSync(mf) : null,
    rows = [];
  for (var i = 0; i < recs; i++) {
    var o = hl + i * rl;
    if (buf[o] === 0x2a) continue;
    var q = o + 1,
      row = {};
    f.forEach(function (x) {
      var raw = buf.slice(q, q + x.l),
        v = '';
      if (x.t === 'C') v = raw.toString('latin1').replace(/\0/g, '').trim();
      else if (x.t === 'N' || x.t === 'F') v = raw.toString('latin1').trim();
      else if (x.t === 'L') {
        var c = raw.toString('latin1').toUpperCase();
        v = c === 'T' || c === 'Y';
      } else if (x.t === 'D') {
        var d = raw.toString('latin1').trim();
        v = d.length === 8 ? d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6) : '';
      } else if (x.t === 'I') v = raw.readInt32LE(0);
      else if (x.t === 'Y') v = Number(raw.readBigInt64LE(0)) / 10000;
      else if (x.t === 'M' && mb) {
        var blk = x.l === 4 ? raw.readUInt32LE(0) : parseInt(raw.toString('latin1'), 10) || 0,
          bs = mb.readUInt16BE(6) || 64;
        if (blk) {
          var s = blk * bs,
            len = mb.readUInt32BE(s + 4);
          v = mb
            .toString('latin1', s + 8, s + 8 + Math.min(len, 200000))
            .replace(/\0/g, '')
            .replace(/\r\n?/g, '\n')
            .trim();
        }
      }
      row[x.n] = v;
      q += x.l;
    });
    rows.push(row);
  }
  return rows;
}
function num(v) {
  var n = parseFloat(v);
  return isFinite(n) ? n : null;
}

/* Estitrack code -> the name this tracker uses (index.html / server.js BUILTIN list). Anything not listed keeps its Estitrack code. */
function trackerName(c) {
  var m;
  if (/^M\d\d$/.test(c)) return c;
  if ((m = /^L(\d\d)$/.exec(c))) return 'L' + m[1];
  if ((m = /^WC0?(\d)$/.exec(c))) return 'WC0' + m[1];
  if ((m = /^HT-(0\d)$/.exec(c))) return 'HT-' + m[1];
  return c;
}
function axes(g, feat) {
  var m = /^CM-(\d)A$/.exec(g || '');
  if (m) return +m[1];
  m = /(\d)\s*axis/i.exec(feat || '');
  return m ? +m[1] : null;
}
function kind(r, g) {
  // physical machines are recognised by their code first, then outside work, then the group
  var c = r.MT_MACH_CO;
  if (/^M\d\d$/.test(c)) return 'mill';
  if (/^L\d\d$/.test(c)) return 'lathe';
  if (/^WC\d\d?$/.test(c)) return 'wire';
  if (/^HT-0\d$/.test(c)) return 'ht';
  if (g === 'SUB' || r.MT_SUPP_CO || (/^Z[A-Z0-9]/.test(c) && c !== 'Z')) return 'outside';
  if (g === 'INSPECTION') return 'inspection';
  return 'workcentre';
}
function machines(dir, out) {
  var f = findFile(dir, 'MACH_TYP.DBF');
  if (!f) throw new Error('MACH_TYP.DBF not found in ' + dir);
  var rows = readTable(f),
    res = [],
    warn = [];
  rows.forEach(function (r) {
    var g = r.MT_MACH_GR === 'None' ? '' : r.MT_MACH_GR,
      rate = num(r.MT_RATE),
      setup = num(r.MT_SETUP_R),
      k = kind(r, g);
    var o = {
      code: r.MT_MACH_CO,
      tracker: trackerName(r.MT_MACH_CO),
      description: r.MT_MACH_DE,
      group: g,
      kind: k,
      axes: axes(g, r.MT_FEATURE),
      feature: r.MT_FEATURE || '',
      ratePerHour: rate,
      setupRatePerHour: setup,
      outsideSupplier: r.MT_SUPP_CO || '',
      queueDays: num(r.MT_QUEUE),
      scheduled: r.MT_SCHED === true,
      note: (r.MT_NOTES || '').slice(0, 300)
    };
    res.push(o);
    if (rate != null && setup != null && Math.abs(rate - setup) > 0.005)
      warn.push(o.code + ': run rate ' + rate + ' differs from setup rate ' + setup);
    var cb = num(r.MT_CB_RATE);
    if (rate != null && cb != null && Math.abs(rate - cb) > 0.005)
      warn.push(o.code + ': cost-basis rate ' + cb + ' differs from run rate ' + rate);
    if (k === 'mill' && o.axes == null) warn.push(o.code + ': mill with no axis count');
  });
  fs.writeFileSync(
    out,
    JSON.stringify({ source: 'MACH_TYP.DBF', read: new Date().toISOString(), machines: res }, null, 1)
  );
  var by = {};
  res.forEach(function (o) {
    by[o.kind] = (by[o.kind] || 0) + 1;
  });
  console.log('Read ' + res.length + ' work centres -> ' + out);
  console.log(
    'By kind: ' +
      Object.keys(by)
        .map(function (k) {
          return k + ' ' + by[k];
        })
        .join(', ')
  );
  var ax = {};
  res.forEach(function (o) {
    if (o.kind === 'mill') ax[o.axes + '-axis'] = (ax[o.axes + '-axis'] || []).concat(o.code);
  });
  Object.keys(ax).forEach(function (k) {
    console.log('  ' + k + ': ' + ax[k].join(', '));
  });
  console.log(
    'Lathes: ' +
      res
        .filter(function (o) {
          return o.kind === 'lathe';
        })
        .map(function (o) {
          return o.code;
        })
        .join(', ')
  );
  console.log(
    'Outside suppliers: ' +
      res
        .filter(function (o) {
          return o.kind === 'outside';
        })
        .map(function (o) {
          return o.code + '(' + o.outsideSupplier + ')';
        })
        .join(', ')
  );
  if (warn.length) {
    console.log('\nThings to check in Estitrack:');
    warn.forEach(function (w) {
      console.log('  - ' + w);
    });
  }
}

// ---- history: every Estitrack order, written as plain text lines into master.jsonl (append-only: a line already there is never changed) ----
// Reads order.dbf, aoperate.dbf, jcardman.dbf, ajcard.dbf and MACH_TYP.DBF. Never opens EMPLOYEE.DBF or q_cust.dbf, and writes no employee ids.
function d10(v) {
  return /^\d{4}-\d{2}-\d{2}/.test(v || '') ? String(v).slice(0, 10) : '';
}
function r2(v) {
  v = num(v);
  return v == null ? 0 : Math.round(v * 100) / 100;
}
function history(dir, out) {
  function T(n) {
    var f = findFile(dir, n);
    if (!f) throw new Error(n + ' not found in ' + dir);
    return readTable(f);
  }
  var O = T('order.dbf'),
    A = T('aoperate.dbf'),
    J = T('jcardman.dbf'),
    K = [];
  try {
    K = T('ajcard.dbf');
  } catch (e) {
    console.log('ajcard.dbf not found - using jcardman.dbf only');
  }
  var MT = {};
  T('MACH_TYP.DBF').forEach(function (r) {
    MT[r.MT_MACH_CO] = r.MT_MACH_DE || '';
  });
  var cards = {}; // order|op -> {mach:{code:hours}, first, last}
  function card(o, op, mc, date, h) {
    if (!o || !op) return;
    var k = o + '|' + +op,
      c = (cards[k] = cards[k] || { m: {}, first: '', last: '' });
    if (mc) c.m[mc] = (c.m[mc] || 0) + (h || 0.001);
    if (date) {
      if (!c.first || date < c.first) c.first = date;
      if (!c.last || date > c.last) c.last = date;
    }
  }
  J.forEach(function (r) {
    card(
      r.JC_ORDER_N,
      r.JC_OPERATI,
      r.JC_MACH_CO,
      d10(r.JC_RUN_DAT),
      (num(r.JC_HRS_PRO) || 0) + (num(r.JC_HRS_SET) || 0)
    );
  });
  K.forEach(function (r) {
    card(
      r.AJ_ORDER_N,
      r.AJ_OPERATI,
      r.AJ_MACH_CO,
      d10(r.AJ_RUN_DAT),
      (num(r.AJ_HRS_PRO) || 0) + (num(r.AJ_HRS_SET) || 0)
    );
  });
  var ops = {};
  A.forEach(function (r) {
    (ops[r.AO_ORDER_N] = ops[r.AO_ORDER_N] || []).push(r);
  });
  if (process.argv.indexOf('--fresh') > -1 && fs.existsSync(out)) {
    // REDO the import: the old file is kept as master.before-fresh-<date>.jsonl; every line that is not an Estitrack order (setup notes, part facts) is carried over
    var keep = [],
      oldn = 0;
    fs.readFileSync(out, 'utf8')
      .split('\n')
      .forEach(function (l) {
        if (!l) return;
        var isLeg = false;
        try {
          isLeg = JSON.parse(l).t === 'legacy_pcc';
        } catch (e) {}
        if (isLeg) oldn++;
        else keep.push(l);
      });
    var bk =
      out.replace(/\.jsonl$/, '') +
      '.before-fresh-' +
      new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16) +
      '.jsonl';
    fs.copyFileSync(out, bk);
    fs.writeFileSync(out, keep.length ? keep.join('\n') + '\n' : '');
    console.log(
      'Fresh import: ' +
        oldn +
        ' old Estitrack orders removed from ' +
        out +
        ' (' +
        keep.length +
        ' other lines kept). Old file saved as ' +
        bk
    );
  }
  var have = {};
  if (fs.existsSync(out))
    fs.readFileSync(out, 'utf8')
      .split('\n')
      .forEach(function (l) {
        try {
          var j = JSON.parse(l);
          if (j.t === 'legacy_pcc') have[j.pcc] = 1;
        } catch (e) {}
      });
  var lines = [],
    skipVoid = 0,
    skipHave = 0,
    noOps = 0,
    nOps = 0,
    moved = 0,
    st = { C: 0, O: 0 };
  O.sort(function (a, b) {
    return +a.OR_ORDER_N - +b.OR_ORDER_N;
  }).forEach(function (r) {
    if (r.OR_ORD_STA === 'V') {
      skipVoid++;
      return;
    }
    var no = String(r.OR_ORDER_N || '').trim();
    if (!no) return;
    if (have[no]) {
      skipHave++;
      return;
    }
    var list = (ops[no] || []).slice().sort(function (a, b) {
        return +a.AO_OP_NUM - +b.AO_OP_NUM;
      }),
      qty = Math.round(num(r.OR_QTY_ORD) || 0),
      res = [];
    list.forEach(function (a) {
      var c = cards[no + '|' + +a.AO_OP_NUM],
        mc = a.AO_MACH_CO,
        act = mc;
      if (c) {
        var best = 0;
        Object.keys(c.m).forEach(function (k) {
          if (c.m[k] > best) {
            best = c.m[k];
            act = k;
          }
        });
      }
      if (act !== mc) moved++;
      res.push({
        n: +a.AO_OP_NUM,
        type: a.AO_TYPE,
        planned_mc: trackerName(mc),
        mc: trackerName(act),
        name: MT[act] || MT[mc] || '',
        est_setup_h: r2(a.AO_SUHR),
        est_unit_h: Math.round((num(a.AO_HPU) || 0) * 10000) / 10000,
        act_setup_h: r2(a.AO_HRS_SET),
        act_run_h: r2(a.AO_HRS_PRO),
        good: Math.round(num(a.AO_P_GOOD) || 0),
        scrap: Math.round(num(a.AO_SCRAP) || 0),
        first: c ? c.first : '',
        last: c ? c.last : ''
      });
    });
    if (!res.length) noOps++;
    nOps += res.length;
    st[r.OR_ORD_STA] = (st[r.OR_ORD_STA] || 0) + 1;
    lines.push(
      JSON.stringify({
        t: 'legacy_pcc',
        src: 'estitrack',
        pcc: no,
        po: String(r.OR_PO_NUM || '').trim(),
        cust: String(r.OR_CUST_CO || '').trim(),
        pn: String(r.OR_PART_NU || '').trim(),
        rev: String(r.OR_REV_NUM || '').trim() || '-',
        part: String(r.OR_PART_DE || '').trim(),
        qty: qty,
        ordered: d10(r.OR_ORD_DAT),
        required: d10(r.OR_REQUIRE),
        updated: d10(r.OR_UP_DATE),
        status: r.OR_ORD_STA,
        qty_made: Math.round(num(r.OR_QTY_PRO) || 0),
        ops: res
      })
    );
  });
  if (lines.length) fs.appendFileSync(out, lines.join('\n') + '\n');
  console.log(
    'Estitrack history -> ' +
      out +
      '\n  added ' +
      lines.length +
      ' orders (' +
      (st.C || 0) +
      ' completed, ' +
      (st.O || 0) +
      ' still open), ' +
      nOps +
      ' operations\n  skipped ' +
      skipVoid +
      ' void, ' +
      skipHave +
      ' already in the file, ' +
      noOps +
      ' with no operations\n  ' +
      moved +
      ' operations ran on a different machine than planned (the machine used is what is kept)'
  );
  console.log('Employee numbers, customer master and prices were not read.');
}

// ---- prices: Estitrack quotes + what was actually invoiced, as plain lines in pricebook.jsonl (append-only, a line already there is never changed) ----
// Reads quote.dbf, quote2.dbf, sord.dbf, sord_det.dbf. Never opens EMPLOYEE.DBF or q_cust.dbf. Quote lines: part, rev, customer, date, up to 10 quantity breaks with the total price of each.
// Sale lines: invoice date, customer, PO, part, rev, qty, unit price, the PCC (order no) it came from.
function prices(dir, out) {
  function T(n) {
    var f = findFile(dir, n);
    if (!f) throw new Error(n + ' not found in ' + dir);
    return readTable(f);
  }
  var Q = T('quote.dbf'),
    Q2 = {};
  T('quote2.dbf').forEach(function (r) {
    Q2[r.Q2_QUOTE_N] = r;
  });
  var SO = {};
  T('sord.dbf').forEach(function (r) {
    SO[r.SO_SORD_NU] = r;
  });
  var SD = T('sord_det.dbf');
  var have = {};
  if (fs.existsSync(out))
    fs.readFileSync(out, 'utf8')
      .split('\n')
      .forEach(function (l) {
        try {
          var j = JSON.parse(l);
          have[j.t + '|' + (j.id || j.inv + '|' + j.line)] = 1;
        } catch (e) {}
      });
  var lines = [],
    nq = 0,
    ns = 0,
    skip = 0;
  Q.forEach(function (r) {
    var id = String(r.Q1_QUOTE_N || '').trim();
    if (!id || !String(r.Q1_PART_NU || '').trim()) return;
    if (have['quote|' + id]) {
      skip++;
      return;
    }
    var q2 = Q2[id] || {},
      qty = [],
      tot = [],
      su = [];
    for (var k = 1; k <= 10; k++) {
      var n = num(r['Q1_QQ' + k]),
        g = num(q2['Q2_GT' + k]);
      if (n > 0 && g > 0) {
        qty.push(n);
        tot.push(r2(g));
        su.push(r2(r['Q1_SETUP' + k]));
      }
    }
    lines.push(
      JSON.stringify({
        t: 'quote',
        id: id,
        pn: String(r.Q1_PART_NU).trim(),
        rev: String(r.Q1_REV_NUM || '').trim(),
        cust: String(r.Q1_CUST_CO || '').trim(),
        custName: String(r.Q1_COMP_NA || '').trim(),
        date: d10(r.Q1_QUOTE_D),
        sent: d10(r.Q1_SENT_DA),
        status: String(r.Q1_STATUS || '').trim(),
        by: String(r.Q1_PREP_BY || '').trim(),
        desc: String(r.Q1_PART_DE || '').trim(),
        matCode: String(r.Q1_MAT_COD || '').trim(),
        shape: String(r.Q1_SHAPE_C || '').trim(),
        mat: r2(r.Q1_BOM_MAT),
        qty: qty,
        total: tot,
        setupH: su,
        tsu: r2(q2.Q2_TSU),
        valid: String(r.Q1_VALID_D || '').trim()
      })
    );
    nq++;
  });
  SD.forEach(function (r) {
    var inv = String(r.SD_INV_NUM || r.SD_SORD_NU || '').trim(),
      ln = +r.SD_LINE_NU || 0,
      pn = String(r.SD_PART_NU || r.SD_INVENT_ || '').trim();
    if (!inv || !pn) return;
    var qs = num(r.SD_QTY_SHI),
      up = num(r.SD_UNIT_PR);
    if (!(up > 0)) return;
    if (have['sale|' + inv + '|' + ln]) {
      skip++;
      return;
    }
    var h = SO[r.SD_SORD_NU] || {};
    lines.push(
      JSON.stringify({
        t: 'sale',
        inv: inv,
        line: ln,
        date: d10(h.SO_INV_DAT) || d10(h.SO_SHIP_DA),
        cust: String(h.SO_CUST_CO || '').trim(),
        custName: String(h.SO_COMP_NA || '').trim(),
        po: String(r.SD_PO_NUM || h.SO_PO_NUM || '').trim(),
        pn: pn,
        rev: String(r.SD_REV_NUM || '').trim(),
        qtyOrd: num(r.SD_QTY_ORD) || 0,
        qty: qs || num(r.SD_QTY_ORD) || 0,
        unit: Math.round(up * 10000) / 10000,
        ext: r2(r.SD_EXT_PRI),
        quote: String(r.SD_QUOTE_N || '').trim(),
        pcc: String(r.SD_ORDER_N || '').trim(),
        desc: String(r.SD_DESC || '').trim()
      })
    );
    ns++;
  });
  if (lines.length) fs.appendFileSync(out, lines.join('\n') + '\n');
  console.log(
    'Estitrack prices -> ' +
      out +
      '\n  added ' +
      nq +
      ' quotes and ' +
      ns +
      ' invoiced lines (' +
      skip +
      ' already in the file)'
  );
}

// ---- materials: raw stock priced per mm, from INVENTOR.DBF into materials.json (the quote builder reads it; the new inventory page can write the same file shape later) ----
// Only items bought by the millimetre are listed (round bar, tube, flat). Plate blocks priced per gram or per piece are not guessed at: type their cost in the quote.
function materials(dir, out) {
  var f = findFile(dir, 'INVENTOR.DBF');
  if (!f) throw new Error('INVENTOR.DBF not found in ' + dir);
  var items = [],
    skip = 0;
  readTable(f).forEach(function (r) {
    var c = num(r.IV_COST_UN),
      id = String(r.IV_INVENT_ || '').trim();
    if (!id) return;
    if (
      String(r.IV_PURCH_U || '')
        .trim()
        .toLowerCase() !== 'mm' ||
      !(c > 0)
    ) {
      skip++;
      return;
    }
    items.push({
      id: id,
      desc: String(r.IV_INVENT2 || '').trim(),
      code: String(r.IV_MAT_COD || '').trim(),
      shape: String(r.IV_SHAPE_C || '').trim(),
      size: num(r.IV_CHT_SIZ) || 0,
      wide: num(r.IV_WIDE) || 0,
      costPerMm: Math.round(c * 1e6) / 1e6,
      barLen: num(r.IV_MAT_LEN) || 0,
      supplier: String(r.IV_SUPP_CO || '').trim(),
      costDate: d10(r.IV_CUPDATE)
    });
  });
  fs.writeFileSync(
    out,
    JSON.stringify({ source: 'INVENTOR.DBF', read: new Date().toISOString(), items: items })
  );
  console.log(
    'Estitrack materials -> ' +
      out +
      '\n  ' +
      items.length +
      ' items priced per mm (' +
      skip +
      ' other stock items left out)'
  );
}

var a = process.argv.slice(2),
  cmd = a[0],
  dir = a[1],
  out = 'machines-ref.json';
for (var i = 2; i < a.length; i++) if (a[i] === '--out') out = a[++i];
if (cmd === 'history' && dir) {
  try {
    history(dir, out === 'machines-ref.json' ? 'master.jsonl' : out);
  } catch (e) {
    console.error('Failed: ' + e.message);
    process.exit(1);
  }
} else if (cmd === 'prices' && dir) {
  try {
    prices(dir, out === 'machines-ref.json' ? 'pricebook.jsonl' : out);
  } catch (e) {
    console.error('Failed: ' + e.message);
    process.exit(1);
  }
} else if (cmd === 'materials' && dir) {
  try {
    materials(dir, out === 'machines-ref.json' ? 'materials.json' : out);
  } catch (e) {
    console.error('Failed: ' + e.message);
    process.exit(1);
  }
} else if (cmd === 'machines' && dir) {
  try {
    machines(dir, out);
  } catch (e) {
    console.error('Failed: ' + e.message);
    process.exit(1);
  }
} else
  console.log(
    'Usage: node tools/estitrack-import.js machines <DATA folder> [--out machines-ref.json]\n       node tools/estitrack-import.js history  <DATA folder> [--out master.jsonl]\n       node tools/estitrack-import.js prices   <DATA folder> [--out pricebook.jsonl]\n       node tools/estitrack-import.js materials <DATA folder> [--out materials.json]'
  );
