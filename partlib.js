/* partlib.js: the part library (stage L1, 2 Dec 2026). Parts are made once on the Part page (part-edit.html), listed on
   /part-library, and pulled into quotes with their price. Zero dependencies.

   Storage: part-library.jsonl (env JOBPARTLIB), append-only; the last line per id is the current part. Each save is a
   new line with a version number, so a quote can say which version it priced and offer "Update" when the part changes.
   A part is identified by part number + revision (one library part per pair, case-insensitive). That is the same key
   the ballooned-drawing library and the critical dimensions already use (uploads/ballooned-lib/<pn>__<rev>.pdf,
   uploads/crit/<pn>__<rev>.json), so a part ballooned here is reused when its job is released to the floor.

   Prices are never taken from the browser: every save is priced again here with partcalc.js (rule part-v2), and the
   Stock material block exactly with quotemat.js. Drawings are the quote drawings (uploads/quote-pdf/<sha1>.pdf via
   /api/quote-pdf), so release to floor finds them as before. Thumbnails: uploads/part-thumbs/<drawing id>.jpg.

   Routes (Quote station edits; Management/Admin view):
     GET  /part-library, /part-edit                       pages
     GET  /api/partlib/list?q=                            all parts, newest first, with their price summary
     GET  /api/partlib/get?id=                            one part (current version)
     POST /api/partlib/save   {part, base}                create (no id) or update; base = the version opened
     GET|POST /api/partlib/thumb?draw=<id>                small drawing preview (JPEG made in the browser)
     GET|POST /api/partlib/balloon?id=<part>[&replace=1]  the part's ballooned drawing (PDF made in the browser)
     GET|POST /api/partlib/crit?id=<part>                 the part's critical dimensions (same file the floor uses) */
'use strict';
var fs = require('fs'),
  path = require('path'),
  PC = require('./partcalc.js'),
  QMAT = require('./quotemat.js');

var MAX_OPS = 60;

function Store(file) {
  var cache = null,
    versions = new Map(),
    stamp = '';
  function load() {
    var st = null;
    try {
      st = fs.statSync(file);
    } catch (e) {}
    var k = st ? st.mtimeMs + ':' + st.size : 'none';
    if (cache && k === stamp) return cache;
    versions.clear();
    var all = {};
    if (st) {
      var lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach(function (l, i) {
        if (!l.trim()) return;
        try {
          var r = JSON.parse(l);
          if (r && r.id) {
            all[r.id] = r;
            versions.set(r.id + '@' + r.v, r);
          }
        } catch (e) {
          if (i < lines.length - 1)
            console.log('part-library.jsonl: unreadable line ' + (i + 1) + ' skipped');
        }
      });
    }
    cache = all;
    stamp = k;
    return all;
  }
  function append(rec) {
    var fd = fs.openSync(file, 'a');
    try {
      fs.writeSync(fd, JSON.stringify(rec) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    cache = null;
  }
  function nextId() {
    var mx = 0;
    Object.keys(load()).forEach(function (k) {
      var m = /^P-(\d+)$/.exec(k);
      if (m) mx = Math.max(mx, +m[1]);
    });
    return 'P-' + String(mx + 1).padStart(5, '0');
  }
  function byKey(pn, rev) {
    var k = idKey(pn, rev),
      all = load(),
      hit = null;
    Object.keys(all).forEach(function (id) {
      if (idKey(all[id].pn, all[id].rev) === k) hit = all[id];
    });
    return hit;
  }
  return {
    version: function (id, v) {
      load();
      return versions.get(id + '@' + v);
    },
    all: load,
    append: append,
    nextId: nextId,
    byKey: byKey,
    file: file
  };
}
function idKey(pn, rev) {
  return (
    String(pn || '')
      .trim()
      .toUpperCase() +
    '|' +
    (String(rev || '')
      .trim()
      .toUpperCase() || '-')
  );
}

/* ---------- what the browser may send (everything else is dropped) ---------- */
function str(v, n) {
  return String(v == null ? '' : v).slice(0, n || 200);
}
function dec(v) {
  /* a stored number: plain decimal string, or '' when empty */
  if (v === '' || v == null) return '';
  var p = PC.parseNum(v);
  return p.ok && !p.empty ? PC.store(p.value) : '';
}
function cleanOp(o) {
  o = o || {};
  var out = {
    mc: str(o.mc, 40),
    name: str(o.name, 120),
    kind: o.kind === 'outside' || o.kind === 'ht' ? o.kind : '',
    setupH: dec(o.setupH) || '0',
    runMin: dec(o.runMin) || '0',
    rate: dec(o.rate) || '0',
    setupRate: dec(o.setupRate) || '0',
    cost: dec(o.cost) || '0',
    per: o.per === 'batch' ? 'batch' : 'part',
    supplier: str(o.supplier, 80),
    htId: str(o.htId, 60),
    loadQty: dec(o.loadQty) || '25',
    handling: dec(o.handling) || '0.25'
  };
  if (o.holdH != null && o.holdH !== '') out.holdH = dec(o.holdH);
  return out;
}
function cleanPart(b) {
  b = b || {};
  var m = b.mat || {},
    out = {
      pn: str(b.pn, 60).trim(),
      rev: str(b.rev, 20).trim(),
      name: str(b.name, 160).trim(),
      finish: str(b.finish, 120),
      notes: str(b.notes, 2000),
      qtys: PC.qtyList(b.qtys).slice(0, 12),
      demoQtys: PC.qtyList(b.demoQtys).slice(0, 8),
      draw:
        b.draw && /^[a-f0-9]{16}$/.test(String(b.draw.file || ''))
          ? { file: String(b.draw.file), name: str(b.draw.name, 200) }
          : null,
      uid: /^[A-Za-z0-9-]{4,60}$/.test(String(b.uid || '')) ? String(b.uid) : '',
      mat: {
        name: str(m.name, 120),
        matSize: str(m.matSize, 60),
        partSize: str(m.partSize, 60),
        ccy: /^[A-Z]{3}$/.test(String(m.ccy || '')) ? m.ccy : 'ZAR',
        per1ft: dec(m.per1ft) || '0',
        freight: dec(m.freight) || '0',
        per1mm: dec(m.per1mm) || '0',
        mmPerPart: dec(m.mmPerPart) || '0'
      },
      coat: dec(b.coat) || '0',
      extras: dec(b.extras) || '0',
      extrasPer: b.extrasPer === 'batch' ? 'batch' : 'part',
      routingMarkupPct: dec(b.routingMarkupPct),
      ops: (Array.isArray(b.ops) ? b.ops : []).slice(0, MAX_OPS).map(cleanOp),
      material: cleanMaterial(b.material)
    };
  if (!out.demoQtys.length) out.demoQtys = PC.DEMO_QTYS.slice();
  return out;
}
/* the material block (version 1, as quotes use it): Stock piece snapshot + recorded / landed cost + amount + markup */
function cleanMaterial(B) {
  B = B && typeof B === 'object' ? B : {};
  var L = B.landed || {},
    R = B.required || {},
    out = {
      v: 1,
      mode: B.mode === 'stock' ? 'stock' : 'manual',
      piece: B.piece && typeof B.piece === 'object' ? JSON.parse(JSON.stringify(B.piece)) : null,
      recorded: B.recorded && typeof B.recorded === 'object' ? JSON.parse(JSON.stringify(B.recorded)) : null,
      landed: {
        unitCost: L.unitCost === '' || L.unitCost == null ? '' : dec(L.unitCost),
        currency: /^[A-Z]{3}$/.test(String(L.currency || '')) ? L.currency : 'ZAR',
        basis: { MM: 1, M: 1, G: 1, KG: 1 }[L.basis] ? L.basis : 'MM',
        source: { STOCK_RECORDED: 1, MANUAL_OVERRIDE: 1, BRADLEY_REPLY: 1 }[L.source] ? L.source : '',
        reason: str(L.reason, 300)
      },
      required: {
        amount: R.amount === '' || R.amount == null ? '' : dec(R.amount),
        unit: { MM: 1, M: 1, G: 1, KG: 1 }[R.unit] ? R.unit : 'MM'
      },
      markupPct: dec(B.markupPct),
      zeroConfirmed: !!B.zeroConfirmed
    };
  /* reply details travel with a Bradley price; quoteenq.guardSave keeps them only when the server approved that price */
  if (L.reply && typeof L.reply === 'object') out.landed.reply = JSON.parse(JSON.stringify(L.reply));
  if (L.fx && typeof L.fx === 'object') out.landed.fx = JSON.parse(JSON.stringify(L.fx));
  if (L.acceptedExpired) out.landed.acceptedExpired = true;
  return out;
}

/* price the part again on the server: partcalc for the whole part, quotemat for the exact Stock material block */
function recompute(part, prev, ctx, who, now) {
  var calc = PC.make(ctx),
    L = part.material.landed,
    cur = L.currency || 'ZAR',
    holder = {
      id: part.id,
      ccy: cur,
      fxRate: cur !== 'ZAR' && ctx.fx && +ctx.fx[cur] > 0 ? String(ctx.fx[cur]) : 0,
      parts: [part]
    };
  if (part.material.mode === 'stock')
    QMAT.applyToRecord(
      holder,
      prev ? { parts: [prev] } : null,
      who,
      now
    ); /* stamps changedAt / selectedAt, exact computed */
  part.pricingInputs = PC.inputs(part, ctx);
  part.computed = calc.summary(part);
  part.computed.at = now;
  part.computed.demo = part.demoQtys.map(function (q) {
    var c = calc.price(part, q);
    return {
      q: q,
      routing: Math.round(c.routing.cost * 100) / 100,
      price: Math.round(c.price * 100) / 100
    };
  });
  return part;
}

/* one row of the library list: the figures at the part's first quantity */
function listRow(p) {
  var c = p.computed || {},
    r = (c.perQty || [])[0] || {};
  return {
    id: p.id,
    v: p.v,
    pn: p.pn,
    rev: p.rev,
    name: p.name,
    qtys: p.qtys,
    q: r.q || 1,
    material: r.material || 0,
    routing: r.routing || 0,
    boughtIn: r.boughtIn || 0,
    cost: r.cost || 0,
    price: r.price || 0,
    marginPct: r.marginPct || 0,
    needs: c.needs || [],
    draw: p.draw,
    ballooned: !!(p.balloon && p.balloon.at),
    saved: p.saved,
    by: p.by
  };
}

function handles(url) {
  return url === '/part-library' || url === '/part-edit' || url.indexOf('/api/partlib/') === 0;
}

/* h = {isQuote, isView, devName, readBody, send, store, ctx() -> {machines, ht, fx}, dir, upd, ballib, crit, safe2,
        enqStore, guardSave} */
function route(req, res, url, q, h) {
  function out(code, obj) {
    h.send(res, code, JSON.stringify(obj));
  }
  if (!h.isView) {
    if (url === '/part-library' || url === '/part-edit')
      return h.send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>The part library opens from the Quote station (Management stations can view it)</h2>',
        'text/html; charset=utf-8'
      );
    return out(403, { ok: false, err: 'The part library opens from the Quote station.' });
  }
  if (url === '/part-library' || url === '/part-edit') {
    try {
      return h.send(
        res,
        200,
        fs.readFileSync(
          path.join(h.dir, url === '/part-library' ? 'part-library.html' : 'part-edit.html'),
          'utf8'
        ),
        'text/html; charset=utf-8'
      );
    } catch (e) {
      return h.send(res, 404, 'page missing');
    }
  }
  var S = h.store;
  if (url === '/api/partlib/list') {
    var words = String(q.q || '')
        .toUpperCase()
        .split(/\s+/)
        .filter(Boolean),
      all = S.all();
    var rows = Object.keys(all)
      .map(function (k) {
        return all[k];
      })
      .filter(function (p) {
        if (p.deleted) return false;
        var t = (p.pn + ' ' + p.rev + ' ' + p.name + ' ' + p.id).toUpperCase();
        return words.every(function (w) {
          return t.indexOf(w) >= 0;
        });
      })
      .sort(function (a, b) {
        return a.saved < b.saved ? 1 : -1;
      })
      .slice(0, 1000)
      .map(listRow);
    return out(200, { ok: true, edit: !!h.isQuote, items: rows });
  }
  if (url === '/api/partlib/get') {
    var g = S.all()[String(q.id || '')];
    if (!g || g.deleted) return out(404, { ok: false, err: 'That part is not in the library.' });
    return out(200, { ok: true, edit: !!h.isQuote, part: g });
  }
  if (url === '/api/partlib/save' && req.method === 'POST') {
    if (!h.isQuote) return out(403, { ok: false, err: 'Parts are made at the Quote station.' });
    return h.readBody(req, res, function (b) {
      var p = cleanPart(b.part),
        id = String((b.part || {}).id || '').replace(/[^A-Za-z0-9-]/g, ''),
        all = S.all(),
        prev = id ? all[id] : null;
      if (b.part && !PC.quantities(b.part.qtys))
        return out(400, { ok: false, err: 'Use up to 12 distinct whole quantities from 1 to 100000.' });
      if (id && !prev) return out(404, { ok: false, err: 'That part is not in the library any more.' });
      if (!p.pn) return out(400, { ok: false, code: 'NO_PN', err: 'Give the part number.' });
      var dup = S.byKey(p.pn, p.rev);
      if (dup && dup.id !== id)
        return out(409, {
          ok: false,
          code: 'DUPLICATE',
          id: dup.id,
          err:
            'Part ' +
            p.pn +
            (p.rev ? ' rev ' + p.rev : '') +
            ' is already in the library (' +
            dup.id +
            '). Open that one.'
        });
      if (prev && String(b.base) !== String(prev.v))
        return out(409, {
          ok: false,
          code: 'CHANGED',
          err: 'Someone saved this part after you opened it. Reload it to see their changes, then make yours again.'
        });
      if (prev && idKey(prev.pn, prev.rev) !== idKey(p.pn, p.rev) && prev.balloon && prev.balloon.at)
        return out(409, {
          ok: false,
          code: 'KEY_LOCKED',
          err:
            'This part already has a ballooned drawing stored under ' +
            prev.pn +
            (prev.rev ? ' rev ' + prev.rev : '') +
            '. Make a new part for a different number or revision.'
        });
      var now = new Date().toISOString(),
        who = h.devName(req) || 'station';
      p.id = id || S.nextId();
      p.v = prev ? (+prev.v || 1) + 1 : 1;
      p.uid =
        (prev && prev.uid) ||
        p.uid ||
        'pl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      if (
        Object.keys(all).some(function (k) {
          return k !== p.id && all[k].uid === p.uid;
        })
      )
        return out(409, {
          ok: false,
          err: 'This part identity already exists. Reopen the original or create a new part.'
        });
      p.created = prev ? prev.created : now;
      p.createdBy = prev ? prev.createdBy : who;
      p.balloon = prev ? prev.balloon || null : null;
      p.saved = now;
      p.by = who;
      try {
        /* a Bradley price on a library part must come from Use this price for this part (quoteenq approval) */
        if (h.guardSave)
          h.guardSave({ id: p.id, parts: [p] }, prev ? { id: p.id, parts: [prev] } : null, h.enqStore);
        recompute(p, prev, h.ctx(), who, now);
      } catch (e) {
        return out(400, { ok: false, err: 'The part could not be priced: ' + e.message });
      }
      try {
        S.append(p);
      } catch (e) {
        return out(500, { ok: false, err: 'Could not save the part.' });
      }
      out(200, { ok: true, id: p.id, v: p.v, part: p });
    });
  }
  if (url === '/api/partlib/thumb') {
    var dr = String(q.draw || '');
    if (!/^[a-f0-9]{16}$/.test(dr)) return out(400, { ok: false, err: 'Bad drawing id' });
    var td = path.join(h.upd, 'part-thumbs'),
      tf = path.join(td, dr + '.jpg');
    if (req.method === 'POST') {
      if (!h.isQuote) return out(403, { ok: false });
      return readRaw(req, 400e3, function (err, buf) {
        if (err) return out(413, { ok: false, err: err });
        if (!(buf[0] === 0xff && buf[1] === 0xd8)) return out(400, { ok: false, err: 'Not a JPEG.' });
        try {
          fs.mkdirSync(td, { recursive: true });
          fs.writeFileSync(tf + '.tmp', buf);
          fs.renameSync(tf + '.tmp', tf);
        } catch (e) {
          return out(500, { ok: false, err: e.message });
        }
        out(200, { ok: true });
      });
    }
    if (!fs.existsSync(tf)) return out(404, { ok: false });
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' });
    return fs.createReadStream(tf).pipe(res);
  }
  if (url === '/api/partlib/balloon' || url === '/api/partlib/crit') {
    var bp = S.all()[String(q.id || '')];
    if (!bp || bp.deleted) return out(404, { ok: false, err: 'That part is not in the library.' });
    var key = h.safe2(bp.pn) + '__' + h.safe2(bp.rev || '-');
    if (url === '/api/partlib/crit') return critRoute(req, res, q, h, bp, key, out);
    var bf = path.join(h.ballib, key + '.pdf'),
      bmf = path.join(h.ballib, key + '.json');
    if (req.method === 'GET') {
      var meta = null;
      try {
        meta = JSON.parse(fs.readFileSync(bmf, 'utf8'));
      } catch (e) {}
      if (q.meta) return out(200, { ok: true, found: !!meta && fs.existsSync(bf), meta: meta, key: key });
      if (!fs.existsSync(bf)) return out(404, { ok: false, err: 'No ballooned drawing yet.' });
      res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'no-store' });
      return fs.createReadStream(bf).pipe(res);
    }
    if (req.method !== 'POST') return out(405, { ok: false });
    if (!h.isQuote) return out(403, { ok: false, err: 'Parts are ballooned at the Quote station.' });
    return readRaw(req, 100e6, function (err, buf) {
      if (err) return out(413, { ok: false, err: err });
      if (buf.slice(0, 5).toString() !== '%PDF-') return out(400, { ok: false, err: 'Not a PDF.' });
      if (S.all()[bp.id].v !== bp.v || (q.base != null && Number(q.base) !== bp.v))
        return out(409, { ok: false, err: 'Part changed. Reload before saving the ballooned drawing.' });
      if (fs.existsSync(bf) && !q.replace)
        return out(409, {
          ok: false,
          code: 'EXISTS',
          err: 'This part and revision already has a ballooned drawing. Balloon numbers are used by inspection and CMM records: replace it only if the drawing changed.'
        });
      var now = new Date().toISOString(),
        who = h.devName(req) || 'station',
        name =
          String(q.name || (bp.draw && bp.draw.name) || bp.pn + '.pdf').replace(/\.pdf$/i, '') + '_FO.pdf';
      try {
        fs.mkdirSync(h.ballib, { recursive: true });
        if (fs.existsSync(bf)) fs.renameSync(bf, bf + '.replaced-' + Date.now());
        fs.writeFileSync(bf + '.tmp', buf);
        fs.renameSync(bf + '.tmp', bf);
        /* the same meta the floor's balloon library writes; pcc = the library part id (release shows "part library") */
        fs.writeFileSync(
          bmf,
          JSON.stringify({
            pn: bp.pn,
            rev: bp.rev || '',
            pcc: bp.id,
            po: '',
            name: name,
            t: Date.now(),
            part: bp.id
          })
        );
      } catch (e) {
        return out(500, { ok: false, err: 'Could not store the ballooned drawing: ' + e.message });
      }
      /* note it on the part (a new version line, prices unchanged) */
      var np = JSON.parse(JSON.stringify(bp));
      np.v = (+bp.v || 1) + 1;
      np.balloon = {
        sha256: require('crypto').createHash('sha256').update(buf).digest('hex'),
        drawing: (bp.draw || {}).file || '',
        at: now,
        by: who,
        name: name,
        count: Math.max(0, Math.round(+q.count || 0))
      };
      np.saved = now;
      np.by = who;
      try {
        S.append(np);
      } catch (e) {
        return out(500, { ok: false, err: 'Stored, but the part could not be updated.' });
      }
      out(200, { ok: true, name: name, v: np.v, balloon: np.balloon });
    });
  }
  out(404, { ok: false, err: 'Unknown part library route.' });
}

/* critical dimensions of the part + revision: the same file and format the floor's balloon editor and QC use */
function critRoute(req, res, q, h, bp, key, out) {
  var f = path.join(h.crit, key + '.json'),
    cur = { items: [], assign: {} };
  try {
    cur = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {}
  if (req.method === 'GET')
    return out(200, { ok: true, key: key, items: cur.items || [], t: cur.t || 0, by: cur.by || '' });
  if (req.method !== 'POST') return out(405, { ok: false });
  if (!h.isQuote) return out(403, { ok: false, err: 'Parts are ballooned at the Quote station.' });
  return h.readBody(req, res, function (b) {
    var items = (Array.isArray(b.items) ? b.items : [])
      .slice(0, 1500)
      .map(function (i) {
        return {
          no: Math.round(+i.no),
          pg: Math.round(+i.pg) || 1,
          fx: Math.max(0, Math.min(1, +i.fx || 0)),
          fy: Math.max(0, Math.min(1, +i.fy || 0)),
          ar: Math.round((+i.ar || 0.7071) * 1000) / 1000,
          crit: !!i.crit,
          txt: String(i.txt || '').slice(0, 80)
        };
      })
      .filter(function (i) {
        return i.no > 0;
      });
    var keep = {},
      A = cur.assign || {};
    items.forEach(function (i) {
      if (i.crit) keep[i.no] = 1;
    });
    Object.keys(A).forEach(function (op) {
      A[op] = (A[op] || []).filter(function (n) {
        return keep[n];
      });
      if (!A[op].length) delete A[op];
    });
    var rec = { items: items, assign: A, t: Date.now(), by: str(b.by || h.devName(req), 40) };
    try {
      fs.mkdirSync(h.crit, { recursive: true });
      fs.writeFileSync(f + '.tmp', JSON.stringify(rec));
      fs.renameSync(f + '.tmp', f);
    } catch (e) {
      return out(500, { ok: false, err: 'Could not save: ' + e.message });
    }
    out(200, { ok: true, key: key, count: items.length, crit: Object.keys(keep).length });
  });
}

function readRaw(req, max, cb) {
  var ch = [],
    n = 0,
    bad = false;
  req.on('data', function (c) {
    n += c.length;
    if (n > max) {
      bad = true;
      return;
    }
    ch.push(c);
  });
  req.on('end', function () {
    if (bad) return cb('Too large.');
    cb(null, Buffer.concat(ch));
  });
}

/* the library as quote-shaped holders for the price-enquiry routes (quoteenq.js): a library part is always editable */
function holders(store) {
  var all = store.all(),
    out = {};
  Object.keys(all).forEach(function (id) {
    var p = all[id];
    if (p.deleted) return;
    out[id] = { id: id, status: 'draft', ccy: 'ZAR', fxRate: 0, parts: [p] };
  });
  return out;
}

module.exports = {
  Store: Store,
  handles: handles,
  route: route,
  cleanPart: cleanPart,
  recompute: recompute,
  holders: holders,
  idKey: idKey
};
