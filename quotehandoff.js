/* One production request per issued line. The single writer records the validated job
   before publishing it, so a retry after either append uses the same PCC and event. */
'use strict';
const PC = require('./partcalc');
function plan(p) {
  const calc = PC.make(p.pricingInputs || {}),
    route = [],
    manual = [],
    errors = [];
  for (const [i, o] of (p.ops || []).entries()) {
    const kind = o.kind || (calc.mach(o.mc) || {}).kind,
      wc = { mill: 'Mill', lathe: 'Lathe', wire: 'Wire', ht: 'Heat treat' }[kind];
    const name = o.name || o.mc || 'Step ' + (i + 1);
    if (!wc) {
      manual.push(name);
      continue;
    }
    const h =
      o.kind === 'ht'
        ? calc.htLoads(o, p.orderQty) * (calc.htCycle(o) + PC.num(o.handling))
        : (calc.noSetup(o) ? 0 : PC.num(o.setupH)) + (PC.num(o.runMin) * p.orderQty) / 60;
    if (!(h > 0) || !Number.isFinite(h) || (o.kind === 'ht' && !calc.htCycle(o)))
      errors.push('Check hours for ' + name);
    route.push({ n: (i + 1) * 10, wc, mc: o.mc || '', name, h: Math.max(0.01, h) });
  }
  if (!route.length) errors.push('Needs a supported floor operation');
  if (!p.draw) manual.push('Supply or check the drawing separately');
  else if (!p.balloon) manual.push('Prepare or check the ballooned drawing in Order intake');
  return { route, manual, errors };
}
function status(q, p, floor) {
  const h = p.handoff;
  if (h) {
    const live = h.state === 'released' && floor && floor(h.pcc);
    return {
      state: live || h.state,
      label: {
        pending: 'Finish release',
        released: 'Released to floor',
        withdrawn: 'Withdrawn from floor',
        closed: 'Closed',
        missing: 'Check missing floor record'
      }[live || h.state],
      pcc: h.pcc,
      due: h.job.dueDate,
      manual: h.job.source.manual
    };
  }
  if (p.pcc) return { state: 'legacy', label: 'Existing PCC', pcc: p.pcc };
  if (q.status !== 'won')
    return {
      state: q.status,
      label: { draft: 'Draft', sent: 'Awaiting customer', lost: 'Rejected' }[q.status]
    };
  if (p.orderSelected === false) return { state: 'excluded', label: 'Not ordered' };
  if (!q.pricingVersion || !q.issued || !p.orderQty || q.pcc)
    return { state: 'review', label: 'Older order. Check existing PCCs and release through order intake.' };
  const a = plan(p);
  if (a.errors.length) return { state: 'blocked', label: a.errors.join('. '), manual: a.manual };
  return { state: 'ready', label: q.po ? 'Ready for release' : 'Awaiting PO', manual: a.manual };
}
function view(q, floor) {
  if (!q || q.kind !== 'library') return q;
  return { ...q, parts: q.parts.map((p) => ({ ...p, production: status(q, p, floor) })) };
}
function release(q, b, io) {
  if (!q || q.kind !== 'library' || q.status !== 'won' || !q.issued || q.issued.revision !== b.revision)
    throw Error('Open the accepted revision before release.');
  const p = q.parts.find((x) => x.uid === b.uid),
    d = q.issued.document.parts.find((x) => x.uid === b.uid);
  if (!p || !d || p.orderSelected === false || !d.prices.some((x) => x.qty === p.orderQty))
    throw Error('Choose an ordered part and issued quantity.');
  let h = p.handoff;
  const key = ['quote', q.id, b.revision, p.uid].join(':');
  if (h && h.key !== key) throw Error('Check the existing production link.');
  if (h && h.state === 'released') return h;
  if (!h) {
    if (!b.base || q.saved !== b.base) throw Error('Quotation changed. Reload before release.');
    const s = status(q, p);
    if (s.state !== 'ready') throw Error(s.label);
    const po = String(b.po || q.po || '').trim();
    if (!po || po.length > 40) throw Error('Enter a client PO of up to 40 characters.');
    if (q.parts.some((x) => x.handoff) && po !== q.po) throw Error('This order already has a different PO.');
    if (p.pn.length > 40 || (p.rev || '').length > 8 || q.cust.length > 60)
      throw Error('Part, revision or client is too long for the floor card. Review before release.');
    const due = b.due || d.dispatch;
    if (
      !/^\d{4}-\d\d-\d\d$/.test(due) ||
      !Number.isFinite(Date.parse(due)) ||
      new Date(due).toISOString().slice(0, 10) !== due
    )
      throw Error('Confirm the dispatch date.');
    const a = plan(p);
    if (a.manual.length && b.confirmManual !== true)
      throw Error('Confirm separate handling of ' + a.manual.join(', ') + '.');
    for (const r of a.route) if (!(io.machines[r.wc] || []).includes(r.mc)) r.mc = '';
    const result = io.clean({
      pcc: 'pending',
      po,
      cust: q.cust,
      pn: p.pn,
      rev: p.rev,
      part: p.desc,
      qty: p.orderQty,
      dueDate: due,
      route: a.route
    });
    if (result.err) throw Error(result.err);
    const job = result.job;
    // Include production requirements without exposing the commercial calculation on the floor.
    const m = p.material || {},
      piece = m.piece || {},
      mat = p.mat || {};
    job.source = {
      requestId: key,
      drawing: (p.draw && p.draw.file) || null,
      material:
        m.mode === 'stock'
          ? { pieceId: piece.id || null, mid: piece.mid || '', perPart: m.required }
          : { description: mat.desc || '', perPart: { amount: mat.mmPerPart || '', unit: 'MM' } },
      finish: p.finish || '',
      steps: (p.ops || []).map((o, i) => ({
        n: (i + 1) * 10,
        mc: o.mc,
        name: o.name || o.mc,
        procedure: o.htId || '',
        onCard: job.route.some((r) => r.n === (i + 1) * 10)
      })),
      schema: 1,
      quoteId: q.id,
      revision: b.revision,
      partUid: p.uid,
      lib: p.lib,
      manual: a.manual,
      quotedDispatch: d.dispatch
    };
    io.checkFiles(p);
    job.no = io.reserve(key);
    q.po = po;
    h = p.handoff = { state: 'pending', key, pcc: job.no, job, by: io.by, at: new Date().toISOString() };
    io.save(q);
  }
  io.publish(h, p);
  h.state = 'released';
  h.releasedAt = new Date().toISOString();
  p.pcc = h.pcc;
  io.save(q);
  return h;
}
module.exports = { view, status, release };
