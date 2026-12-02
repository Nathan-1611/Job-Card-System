/* Material pricing for quotes, with exact decimals (server side, Node built-ins only).
   Stock sends quantities and costs as decimal strings; this keeps them exact instead of using binary floating point.
   Rule (pricing 'markup-v1', agreed 2 Dec 2026):
     material cost / part    = required per part (in the cost basis unit) x landed unit cost
     material selling / part = material cost / part x (1 + markup % / 100)
   The quote's existing margin still applies to the other costs in quote-one.html; it is never applied to material that has its own markup.
   Units: MM and G are the Stock bases. M and KG are accepted as input and converted exactly (x 1000). MM <-> G is never converted. */
'use strict';

var SCALE = 16n,
  ONE = 10n ** SCALE;

/* decimal string or safe number -> scaled BigInt. Throws on anything that is not a plain finite decimal. */
function D(v) {
  if (typeof v === 'bigint') return v;
  var s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : String(v == null ? '' : v).trim();
  var m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error('not a decimal: ' + JSON.stringify(v));
  var frac = (m[3] || '').slice(0, Number(SCALE)),
    extra = (m[3] || '').slice(Number(SCALE)),
    n = BigInt(m[2]) * ONE + BigInt((frac + '0'.repeat(Number(SCALE))).slice(0, Number(SCALE)) || '0');
  if (extra && extra.charCodeAt(0) >= 53) n += 1n; /* half-up on digits beyond the scale */
  return m[1] ? -n : n;
}
function isDec(v) {
  try {
    D(v);
    return true;
  } catch (e) {
    return false;
  }
}
function mul(a, b) {
  var p = D(a) * D(b),
    q = p / ONE,
    r = p % ONE;
  if ((r < 0n ? -r : r) * 2n >= ONE) q += p < 0n ? -1n : 1n;
  return q;
}
function add(a, b) {
  return D(a) + D(b);
}
function times(a, k) {
  return D(a) * BigInt(k);
}
function divInt(a, k) {
  var n = D(a),
    d = BigInt(k),
    q = n / d,
    r = n % d;
  if ((r < 0n ? -r : r) * 2n >= d) q += n < 0n ? -1n : 1n;
  return q;
}
/* scaled BigInt -> decimal string with dp places, half-up */
function S(n, dp) {
  n = D(n);
  var neg = n < 0n,
    a = neg ? -n : n,
    k = SCALE - BigInt(dp),
    unit = 10n ** k,
    q = a / unit,
    r = a % unit;
  if (r * 2n >= unit) q += 1n;
  var s = q.toString().padStart(dp + 1, '0'),
    out = dp ? s.slice(0, -dp) + '.' + s.slice(-dp) : s;
  return (neg && q !== 0n ? '-' : '') + out;
}
function cmp(a, b) {
  var x = D(a),
    y = D(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

var BASE_OF = { MM: 'MM', M: 'MM', G: 'G', KG: 'G' },
  FACTOR = { MM: 1, M: 1000, G: 1, KG: 1000 };

/* required amount in the cost basis unit, or an error when the units do not match */
function toBasis(amount, unit, basis) {
  unit = String(unit || '').toUpperCase();
  basis = String(basis || '').toUpperCase();
  if (!BASE_OF[unit]) return { err: 'UNKNOWN_UNIT' };
  if (BASE_OF[unit] !== basis) return { err: 'UNIT_MISMATCH' }; /* mm and grams are never converted */
  return { value: times(amount, FACTOR[unit]) };
}
/* landed cost per basis unit: a per-metre or per-kg price becomes per mm / per g exactly */
function landedPerBasis(unitCost, perUnit) {
  perUnit = String(perUnit || '').toUpperCase();
  if (perUnit === 'MM' || perUnit === 'G') return { value: D(unitCost), basis: perUnit };
  if (perUnit === 'M') return { value: divExact(unitCost, 1000), basis: 'MM' };
  if (perUnit === 'KG') return { value: divExact(unitCost, 1000), basis: 'G' };
  return { err: 'UNKNOWN_BASIS' };
}
function divExact(a, k) {
  return divInt(a, k); /* 16 places: R/metre with 10 places divided by 1000 stays exact */
}

/* Compute a quote part's stock material block for each quantity. Returns strings only.
   block: { required:{amount,unit}, landed:{unitCost,currency,basis}, markupPct, piece:{onHand:{amount,unit}} }
   zarPerUnit: rand per one unit of landed.currency (1 for ZAR). */
function compute(block, qtys, zarPerUnit) {
  var out = { rule: 'markup-v1', ok: false, perQty: [] };
  if (!block || !block.landed) return Object.assign(out, { err: 'NO_MATERIAL' });
  var L = block.landed,
    R = block.required || {};
  if (L.unitCost == null || L.unitCost === '') return Object.assign(out, { err: 'NO_COST' });
  if (!isDec(L.unitCost) || D(L.unitCost) < 0n) return Object.assign(out, { err: 'BAD_COST' });
  if (!isDec(R.amount) || D(R.amount) <= 0n) return Object.assign(out, { err: 'NO_REQUIRED' });
  var mk = block.markupPct == null || block.markupPct === '' ? '0' : block.markupPct;
  if (!isDec(mk) || D(mk) < 0n || D(mk) > D(1000)) return Object.assign(out, { err: 'BAD_MARKUP' });
  var lp = landedPerBasis(L.unitCost, L.basis);
  if (lp.err) return Object.assign(out, { err: lp.err });
  var req = toBasis(R.amount, R.unit, lp.basis);
  if (req.err) return Object.assign(out, { err: req.err });
  var rate = zarPerUnit == null ? '1' : zarPerUnit;
  if (!isDec(rate) || D(rate) <= 0n) return Object.assign(out, { err: 'NO_RATE' });
  var unitZar = mul(lp.value, rate),
    cost = mul(req.value, unitZar),
    selling = mul(cost, add('1', divInt(mk, 100))),
    avail =
      block.piece &&
      block.piece.onHand &&
      block.piece.onHand.unit === lp.basis &&
      isDec(block.piece.onHand.amount)
        ? D(block.piece.onHand.amount)
        : null;
  out.ok = true;
  out.basis = lp.basis;
  out.requiredPerPart = S(req.value, 3);
  out.unitCostZarPerBasis = S(unitZar, 10);
  out.costPerPart = S(cost, 10); /* full precision: a tiny per-mm price must not round away */
  out.sellingPerPart = S(selling, 10);
  out.markupPct = S(mk, 4);
  (qtys || []).forEach(function (q) {
    q = Math.round(Number(q));
    if (!(q > 0)) return;
    var need = times(req.value, q),
      row = {
        q: q,
        required: S(need, 3),
        cost: S(times(cost, q), 2),
        selling: S(times(selling, q), 2),
        shortage: avail == null ? null : need > avail ? S(need - avail, 3) : '0.000'
      };
    out.perQty.push(row);
  });
  return out;
}

/* On save: recompute every stock material block on the server, and stamp selection / landed-cost changes with server time and the station. */
function applyToRecord(rec, prev, who, now) {
  var prevParts = {};
  ((prev && prev.parts) || []).forEach(function (p) {
    if (p && p.uid) prevParts[p.uid] = p;
  });
  (rec.parts || []).forEach(function (p) {
    var m = p && p.material;
    if (!m || m.mode !== 'stock') return;
    var old = (prevParts[p.uid] || {}).material || {},
      oldPiece = (old.piece && old.piece.id) || '',
      newPiece = (m.piece && m.piece.id) || '';
    if (newPiece !== oldPiece) {
      m.selectedAt = newPiece ? now : '';
      m.selectedBy = newPiece ? who : '';
    } else {
      m.selectedAt = old.selectedAt || m.selectedAt || '';
      m.selectedBy = old.selectedBy || m.selectedBy || '';
    }
    var L = m.landed || {},
      OL = old.landed || {};
    if (String(L.unitCost) !== String(OL.unitCost) || L.source !== OL.source || L.basis !== OL.basis) {
      L.changedAt = now;
      L.changedBy = who;
    } else {
      L.changedAt = OL.changedAt || '';
      L.changedBy = OL.changedBy || '';
    }
    /* rand per 1 unit of the landed currency: a price used from Bradley's reply keeps the rate snapshot taken when it
       was used (landed.fx, written by the server); otherwise the quote's own rate when the currencies match */
    var rate =
      !L.currency || L.currency === 'ZAR'
        ? '1'
        : L.fx && L.fx.currency === L.currency && L.fx.zarPerUnit
          ? String(L.fx.zarPerUnit)
          : rec.ccy === L.currency && rec.fxRate
            ? String(rec.fxRate)
            : null;
    var qs = Array.isArray(p.qtys) ? p.qtys : [];
    m.computed = compute(m, qs, rate);
    m.computed.at = now;
  });
  return rec;
}

module.exports = {
  D: D,
  S: S,
  mul: mul,
  add: add,
  cmp: cmp,
  isDec: isDec,
  toBasis: toBasis,
  landedPerBasis: landedPerBasis,
  compute: compute,
  applyToRecord: applyToRecord
};
