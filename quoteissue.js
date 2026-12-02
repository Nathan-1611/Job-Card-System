/* Issue controls for the one-page builder. Older builders remain readable.
   Issued documents live in append-only quote versions, never in a separate mutable file. */
'use strict';

function prepare(rec, previous, now) {
  // Status changes cannot rewrite commercial content on an issued quote.
  // Reopening as a draft is the explicit path to a new revision.
  if (previous && previous.builder === 'one-page' && previous.status !== 'draft' && rec.status !== 'draft') {
    var allowed = {};
    ['status', 'po', 'sent', 'followUp', 'lostWhy', 'saved', 'by', 'pcc'].forEach(function (k) {
      if (rec[k] !== undefined) allowed[k] = rec[k];
    });
    var incoming = rec.parts || [];
    var preserved = JSON.parse(JSON.stringify(previous));
    Object.keys(rec).forEach(function (k) {
      delete rec[k];
    });
    Object.assign(rec, preserved, allowed);
    (rec.parts || []).forEach(function (p, i) {
      var input = incoming[i];
      if (!input || (input.uid && input.uid !== p.uid)) return;
      ['orderQty', 'orderSelected', 'pcc'].forEach(function (k) {
        if (input[k] !== undefined) p[k] = input[k];
      });
    });
  }
  // A browser cannot replace an already issued document or its revision number.
  delete rec.issued;
  if (previous && previous.issued) rec.issued = previous.issued;
  if (rec.builder !== 'one-page') return rec;
  var issuing = ['sent', 'won'].indexOf(rec.status) >= 0;
  if (issuing && (!previous || previous.status === 'draft')) {
    if (!String(rec.cust || '').trim() || !rec.parts || !rec.parts.length)
      throw new Error('Enter the customer and at least one part before issuing.');
    if (Array.isArray(rec.readiness) && rec.readiness.length)
      throw new Error('Quote incomplete: ' + rec.readiness.join('; '));
    rec.parts.forEach(function (p) {
      if (
        !p.pn ||
        !p.dispatch ||
        !Array.isArray(p.qtys) ||
        !p.qtys.length ||
        p.qtys.some(function (n) {
          return !Number.isSafeInteger(n) || n <= 0;
        })
      )
        throw new Error('Every part needs a number, positive whole quantities and a dispatch date.');
      if (p.material && p.material.mode === 'stock' && (!p.material.computed || !p.material.computed.ok))
        throw new Error('Material cost is incomplete for ' + p.pn + '.');
      if (p.material && p.material.mode === 'stock') {
        var m = p.material,
          landed = m.landed || {};
        if (
          m.markupPct === '' ||
          m.markupPct == null ||
          !Number.isFinite(Number(m.markupPct)) ||
          Number(m.markupPct) < 0
        )
          throw new Error('Enter the material markup for ' + p.pn + '.');
        if (m.piece && m.piece.available === false)
          throw new Error('The chosen material is unavailable for ' + p.pn + '.');
        if (
          m.recorded &&
          m.recorded.costStatus === 'ZERO' &&
          Number(landed.unitCost) === 0 &&
          !m.zeroConfirmed
        )
          throw new Error('Confirm the zero material cost for ' + p.pn + '.');
        if (landed.source === 'MANUAL_OVERRIDE' && !String(landed.reason || '').trim())
          throw new Error('Explain the material cost change for ' + p.pn + '.');
      }
      if (p.adj && Object.keys(p.adj).length && !p.legacyPricesReviewed)
        throw new Error('Review the older price overrides for ' + p.pn + '.');
    });
    var doc = rec.customerSnapshot;
    if (!doc || !Array.isArray(doc.parts) || doc.parts.length !== rec.parts.length)
      throw new Error('Review and save the customer quotation before issuing.');
    doc.parts.forEach(function (p, i) {
      if (
        p.uid !== rec.parts[i].uid ||
        !Array.isArray(p.prices) ||
        p.prices.length !== rec.parts[i].qtys.length
      )
        throw new Error('Customer quotation does not match the parts.');
      p.prices.forEach(function (c, j) {
        if (
          c.qty !== rec.parts[i].qtys[j] ||
          !Number.isFinite(c.unit) ||
          c.unit < 0 ||
          !Number.isFinite(c.total) ||
          c.total < 0
        )
          throw new Error('Customer quotation contains an invalid price or quantity.');
      });
    });
    if (doc.ccy !== rec.ccy || (rec.ccy !== 'ZAR' && !(Number(rec.fxRate) > 0)))
      throw new Error('Check the quotation currency and exchange rate.');
    rec.issued = {
      revision: previous && previous.issued ? previous.issued.revision + 1 : 1,
      at: now,
      document: JSON.parse(JSON.stringify(doc))
    };
    rec.issued.document.date = String(rec.sent || now).slice(0, 10);
  }
  if (rec.status === 'won') {
    if (
      !(rec.parts || []).some(function (p) {
        return p.orderSelected !== false;
      })
    )
      throw new Error('Select at least one ordered part.');
    (rec.parts || [])
      .filter(function (p) {
        return p.orderSelected !== false;
      })
      .forEach(function (p) {
        if (!Number.isSafeInteger(p.orderQty) || p.orderQty <= 0 || p.qtys.indexOf(p.orderQty) < 0)
          throw new Error('Select the accepted quantity for ' + p.pn + ' before acceptance.');
      });
    if (rec.parts[0]) rec.orderQty = rec.parts[0].orderQty || 0;
  }
  if (rec.status !== 'draft') {
    delete rec.customerSnapshot;
    delete rec.readiness;
  }
  return rec;
}

module.exports = { prepare: prepare };
