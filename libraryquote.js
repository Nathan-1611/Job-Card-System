/* Library quotation application service. Resolve immutable versions, then build the
   compatibility record and customer document using the same pricing as the preview. */
'use strict';
var PC = require('./partcalc'),
  QMAT = require('./quotemat'),
  issue = require('./quoteissue');
function copy(x) {
  return JSON.parse(JSON.stringify(x));
}
function validDate(v) {
  return (
    /^\d{4}-\d\d-\d\d$/.test(v) &&
    Number.isFinite(Date.parse(v)) &&
    new Date(v).toISOString().slice(0, 10) === v
  );
}
function build(input, previous, store, ctx) {
  var q = {
    id: input.id,
    saved: input.saved,
    by: input.by,
    status: input.status || 'draft',
    parts: [],
    pricingVersion: 1
  };
  ['cust', 'contact', 'email', 'phone', 'ref', 'req', 'notes', 'ccy', 'po', 'lostWhy', 'followUp'].forEach(
    function (k) {
      q[k] = String(input[k] || '').slice(0, k === 'notes' ? 10000 : 256);
    }
  );
  q.ccy = q.ccy || 'ZAR';
  q.round = Number(input.round || 0);
  q.fxRate = Number(input.fxRate || 0);
  q.fxBuf = Number(input.fxBuf || 0);
  q.validDays = Number(input.validDays || 30);
  if (
    !/^[A-Z]{3}$/.test(q.ccy) ||
    !Number.isFinite(q.round) ||
    q.round < 0 ||
    !Number.isFinite(q.fxRate) ||
    !(q.fxBuf >= 0 && q.fxBuf < 100) ||
    !Number.isInteger(q.validDays) ||
    q.validDays < 1 ||
    q.validDays > 3650
  )
    throw Error('Check currency, exchange settings, rounding and validity.');
  var day = new Date(Date.parse(q.saved) + 7200000).toISOString().slice(0, 10);
  q.sent = q.status === 'sent' || q.status === 'won' ? day : '';
  var calc = PC.quotation(q, PC.make(ctx), day),
    seen = new Set();
  if (!Array.isArray(input.parts)) throw Error('Provide the quotation lines.');
  input.parts.forEach(function (line) {
    var ref = line.lib || {},
      part = Number.isSafeInteger(ref.v) && store.version(ref.id, ref.v);
    if (!part || part.id !== ref.id)
      throw Error('Library version missing. Reopen the draft and select the intended part version.');
    if (seen.has(part.uid))
      throw Error('Use one line per library part and enter its quantity breaks together.');
    seen.add(part.uid);
    if (line.uid !== part.uid) throw Error('Part identity changed. Reload before saving.');
    var qtys = line.qtys;
    if (!Array.isArray(qtys) || !PC.quantities(qtys) || qtys.some((n) => !Number.isSafeInteger(n)))
      throw Error('Use up to 12 distinct whole quantities from 1 to 100000.');
    var l = calc.lineFrom(part, { qtys: qtys, dispatch: String(line.dispatch || '') });
    if (l.dispatch && !validDate(l.dispatch)) throw Error('Check the dispatch date for ' + part.pn + '.');
    var prior =
      previous &&
      previous.pricingVersion &&
      previous.parts.find((p) => p.lib && p.lib.id === ref.id && p.lib.v === ref.v);
    // L1 versions predate input snapshots. Pin their reference data on first server pricing.
    l.pricingInputs = copy(part.pricingInputs || (prior && prior.pricingInputs) || PC.inputs(part, ctx));
    if (q.status === 'won') {
      l.orderSelected = line.orderSelected !== false;
      l.orderQty = l.orderSelected ? Number(line.orderQty) : 0;
      if (l.orderSelected && !qtys.includes(l.orderQty))
        throw Error('Choose an offered quantity for ' + part.pn + '.');
    }
    if (l.material.mode === 'stock') {
      var L = l.material.landed || {},
        cur = L.currency || 'ZAR';
      QMAT.applyToRecord(
        { parts: [l], ccy: cur, fxRate: l.pricingInputs.fx[cur] },
        { parts: [part] },
        q.by,
        q.saved
      );
    }
    q.parts.push(l);
  });
  var rec = calc.toRecord();
  rec.parts.forEach(function (p, i) {
    p.zarTotals = p.qtys.map((n) => ({
      qty: n,
      total:
        Math.round(
          (q.ccy === 'ZAR' ? calc.unitPrice(q.parts[i], n) : calc.zarPrice(q.parts[i], n)) * n * 100
        ) / 100
    }));
    if (p.material.mode === 'stock' && !p.material.computed.ok)
      rec.readiness.push(p.pn + ' needs a valid material cost.');
  });
  if (rec.readiness.length) rec.value = 0;
  return rec;
}
function save(input, prev, store, ctx) {
  var status = input.status || 'draft',
    locked = prev && prev.status !== 'draft';
  if (!['draft', 'sent', 'lost', 'won'].includes(status)) throw Error('Unknown quotation status.');
  if ((prev && prev.parts.some((p) => p.pcc || p.handoff)) || (prev && prev.pcc))
    throw Error('A job has already been started from this quote. Copy it for a new enquiry.');
  if (locked && status !== 'draft' && !(prev.status === 'sent' && ['won', 'lost'].includes(status)))
    throw Error('Reopen this quote as a draft before changing it.');
  var rec;
  if (locked && status !== 'draft') {
    rec = copy(prev);
    rec.status = status;
    rec.saved = input.saved;
    rec.by = input.by;
    rec.po = String(input.po || prev.po || '').slice(0, 60);
    rec.lostWhy = String(input.lostWhy || '').slice(0, 120);
    if (status === 'won') {
      if (!prev.issued) throw Error('Review and issue a revision before accepting this older quote.');
      if (!Array.isArray(input.parts) || input.parts.length !== rec.parts.length)
        throw Error('Confirm each ordered line.');
      rec.parts.forEach(function (p, i) {
        var choice = input.parts && input.parts[i];
        if (!choice || choice.uid !== p.uid) throw Error('Reload and confirm each ordered line.');
        p.orderSelected = choice.orderSelected !== false;
        p.orderQty = p.orderSelected ? Number(choice.orderQty) : 0;
      });
    }
  } else rec = build(input, prev, store, ctx);
  if (!locked && (status === 'sent' || status === 'won')) {
    const offered = input.preview || (input.customerSnapshot && input.customerSnapshot.parts);
    if (offered && !require('node:util').isDeepStrictEqual(offered, rec.customerSnapshot.parts))
      throw Error(
        'Prices or line details changed. Save the draft and review the refreshed quotation before issuing.'
      );
  }
  issue.prepare(rec, prev, rec.saved);
  if (status === 'won') {
    rec.accepted = { at: rec.saved, by: rec.by, revision: rec.issued.revision };
    var total = 0,
      known = true;
    rec.parts.forEach(function (p) {
      if (p.orderSelected === false) {
        p.orderQty = 0;
        return;
      }
      var doc = rec.issued.document.parts.find((x) => x.uid === p.uid);
      if (!doc || !doc.prices.some((c) => c.qty === p.orderQty))
        throw Error('Select an issued quantity for ' + p.pn + '.');
      var amount = (p.zarTotals || []).find((c) => c.qty === p.orderQty);
      if (amount) total += amount.total;
      else known = false;
    });
    rec.orderQty = rec.parts[0].orderQty;
    rec.value = known ? Math.round(total) : null;
  }
  return rec;
}
module.exports = { save: save };
