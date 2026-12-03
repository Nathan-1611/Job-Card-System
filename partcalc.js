/* partcalc.js: what one library part costs and sells for (pricing rule "part-v2", agreed 2 Dec 2026).
   One file, three users: the Part page (part-edit.html), the customer quote page (quote-new.html, whose lines are
   copies of library parts) and the server (partlib.js recomputes every saved part, so the list and quotes never trust
   browser totals).

   Per part, at a batch quantity q:
     material cost    = material per part x our cost per unit (Stock piece) or the per-ft / per-mm calculation (by hand)
     material selling = material cost x (1 + material markup %)
     routing cost     = set-up minutes x set-up rate / 60 / q  +  run minutes x run rate / 60
                        + heat treatment (furnace loads for q parts x (cycle + handling) x rate / q)
                        + outside work (per part, or per batch / q)
     routing selling  = routing cost x (1 + routing markup %)
     bought-in        = coatings + tools/jigs/extras, at cost (no markup), per part or per batch / q
     price per part   = material selling + routing selling + bought-in
   There is no quote margin on top (the quote only converts currency and rounds). Display figures are floats; the server
   also keeps the material block exact (quotemat.js).

   Number entry (parseNum / parseMinutes): "2.5", "2,5", "1/2", "1 1/2", "1-1/2", "1 234,5"; minutes also take "1h30",
   "1.5h", "90s". Values are stored as plain decimal strings ("2.5") so the exact server maths can read them.

   Plain ES5 (no modules): loaded with <script src="/partcalc.js"> on office PCs, and require()d by the server. */
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.PartCalc = make();
})(this, function () {
  'use strict';

  /* ---------- numbers people type ---------- */
  function clean(s) {
    return String(s == null ? '' : s)
      .replace(/[  ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  /* -> {ok, value, empty} ; ok false = could not read it (the caller shows "not a number") */
  function parseNum(text) {
    var s = clean(text),
      m;
    if (s === '') return { ok: true, empty: true, value: 0 };
    var neg = false;
    if (/^-/.test(s)) {
      neg = true;
      s = s.slice(1).trim();
    }
    var v = null;
    /* mixed number: 1 1/2, 1-1/2 */
    if ((m = /^(\d+)(?:\s+|-)(\d+)\s*\/\s*(\d+)$/.exec(s))) {
      if (+m[3] > 0) v = +m[1] + +m[2] / +m[3];
    } else if ((m = /^(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)$/.exec(s))) {
      /* fraction: 1/2, 2.5/4 */
      var a = decimal(m[1]),
        b = decimal(m[2]);
      if (a != null && b) v = a / b;
    } else v = decimal(s);
    if (v == null || !isFinite(v)) return { ok: false, value: 0 };
    return { ok: true, value: neg ? -v : v };
  }
  /* one decimal: "2.5" / "2,5" / "0,125" / "1 234,5" / "1,234.5" / ".5". A lone comma is the decimal mark (as the
     quote writes money: R 1 234,50); a comma is a thousands mark only when a dot decimal follows ("1,234.5"). */
  function decimal(s) {
    s = String(s).replace(/ (?=\d{3}(\D|$))/g, '');
    if (/^\d{1,3}(,\d{3})+\.\d+$/.test(s)) s = s.replace(/,/g, '');
    else if (/^\d*,\d+$/.test(s)) s = s.replace(',', '.');
    if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
    return parseFloat(s);
  }
  /* minutes: plain numbers are minutes; "1h30", "1.5h", "2 h", "90s", "1h 30m" also work */
  function parseMinutes(text) {
    var s = clean(text).toLowerCase(),
      m;
    if (s === '') return { ok: true, empty: true, value: 0 };
    if ((m = /^(\d+(?:[.,]\d+)?)\s*h(?:ours?|rs?)?\s*(?:(\d+(?:[.,]\d+)?)\s*m(?:in(?:utes?)?)?)?$/.exec(s)))
      return { ok: true, value: decimal(m[1]) * 60 + (m[2] ? decimal(m[2]) : 0) };
    if ((m = /^(\d+)\s*h\s*(\d+)$/.exec(s))) return { ok: true, value: +m[1] * 60 + +m[2] };
    if ((m = /^(\d+(?:[.,]\d+)?)\s*s(?:ec(?:onds?)?)?$/.exec(s)))
      return { ok: true, value: decimal(m[1]) / 60 };
    s = s.replace(/\s*m(?:in(?:utes?)?)?$/, '');
    return parseNum(s);
  }
  /* the stored form: shortest plain decimal, at most 10 places, no exponent ("0.3333333333", "2.5", "12") */
  function store(v) {
    if (!isFinite(v)) return '';
    var t = (Math.round(v * 1e10) / 1e10).toFixed(10).replace(/\.?0+$/, '');
    return t === '-0' ? '0' : t;
  }
  function num(v) {
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    var p = parseNum(v);
    return p.ok ? p.value : 0;
  }
  /* quantities: "1, 5, 10" or [1, 5, 10] -> unique whole numbers above 0, in the order given */
  function qtyList(v) {
    var a = Array.isArray(v) ? v : String(v == null ? '' : v).split(/[,;\s]+/),
      out = [];
    a.forEach(function (x) {
      var n = Math.round(num(x));
      if (n > 0 && out.indexOf(n) < 0) out.push(n);
    });
    return out;
  }
  function quantities(v) {
    var tokens = Array.isArray(v)
      ? v
      : String(v == null ? '' : v)
          .split(/[,;\s]+/)
          .filter(Boolean);
    if (
      tokens.length > 12 ||
      tokens.some(function (n) {
        return !/^\d+$/.test(String(n)) || Number(n) < 1 || Number(n) > 100000;
      })
    )
      return null;
    var values = tokens.map(Number);
    return values.some(function (n, i) {
      return values.indexOf(n) !== i;
    })
      ? null
      : values;
  }
  var DEMO_QTYS = [1, 5, 10, 20, 50, 100],
    UNIT_BASE = { MM: 'MM', M: 'MM', G: 'G', KG: 'G' },
    UNIT_X = { MM: 1, M: 1000, G: 1, KG: 1000 },
    MM_PER_FT = 304.8;

  /* ctx = {machines: [{code, kind, rate, setupRate, ...}], ht: [{id, tempC, rampCph, holdH, coolH}], fx: {USD: 18.5, ...}} */
  function make(ctx) {
    ctx = ctx || {};
    var M = ctx.machines || [],
      HTC = ctx.ht || [],
      FX = ctx.fx || {};
    function mach(code) {
      for (var i = 0; i < M.length; i++) if (M[i].code === code) return M[i];
      return null;
    }
    function rateOf(ccy) {
      if (!ccy || ccy === 'ZAR') return 1;
      return num(FX[ccy]);
    }
    /* programming, material, heat treatment and outside work carry no set-up */
    function noSetup(o) {
      var m = mach(o.mc) || {};
      return (
        o.kind === 'outside' ||
        o.kind === 'ht' ||
        m.kind === 'outside' ||
        m.kind === 'ht' ||
        /^(PRO|DES0|Data1|Mat-S|GEN-S|MED-S|HT)/.test(String(o.mc || ''))
      );
    }
    function htOf(id) {
      for (var i = 0; i < HTC.length; i++) if (HTC[i].id === id) return HTC[i];
      return null;
    }
    function htCycle(o) {
      var p = htOf(o.htId);
      if (!p) return 0;
      var hold = num(o.holdH) > 0 ? num(o.holdH) : num(p.holdH);
      return Math.round(((p.tempC - 20) / p.rampCph + hold + num(p.coolH)) * 100) / 100;
    }
    function htLoads(o, q) {
      return Math.max(1, Math.ceil(q / Math.max(1, num(o.loadQty) || 25)));
    }
    /* set-up is kept in hours on the record (the floor job card reads setupH); the Part page shows and takes minutes */
    function setupMin(o) {
      return num(o.setupH) * 60;
    }
    function routeCost(p, q) {
      var su = 0,
        run = 0,
        out = 0,
        ht = 0,
        mSet = 0,
        mRun = 0;
      q = Math.max(1, Math.round(q || 1));
      (p.ops || []).forEach(function (o) {
        if (o.kind === 'ht') ht += (htLoads(o, q) * (htCycle(o) + num(o.handling)) * num(o.rate)) / q;
        else if (o.kind === 'outside') out += o.per === 'batch' ? num(o.cost) / q : num(o.cost);
        else {
          if (!noSetup(o)) {
            su += num(o.setupH) * num(o.setupRate);
            mSet += setupMin(o);
          }
          run += (num(o.runMin) / 60) * num(o.rate);
          mRun += num(o.runMin);
        }
      });
      var setup = su / q;
      return {
        q: q,
        setup: setup,
        run: run,
        ht: ht,
        out: out,
        cost: setup + run + ht + out,
        setupMin: mSet,
        runMin: mRun
      };
    }
    /* material: Stock piece (our cost x material per part) or by hand (per 1 ft + freight -> per 1 mm, or a typed per 1 mm) */
    function material(p) {
      var B = p.material || {},
        o = { ok: false, cost: 0, mode: B.mode === 'stock' ? 'stock' : 'manual' };
      if (o.mode === 'stock') {
        var L = B.landed || {},
          R = B.required || {};
        if (L.unitCost === '' || L.unitCost == null) return ((o.err = 'NO_COST'), o);
        var basis = UNIT_BASE[L.basis] || 'MM',
          per = num(L.unitCost) / (UNIT_X[L.basis] || 1);
        if (!(num(R.amount) > 0)) return ((o.err = 'NO_REQUIRED'), o);
        if (UNIT_BASE[R.unit] !== basis) return ((o.err = 'UNIT_MISMATCH'), o);
        var cur = L.currency || 'ZAR',
          rate =
            cur === 'ZAR'
              ? 1
              : L.fx && L.fx.currency === cur && num(L.fx.zarPerUnit) > 0
                ? num(L.fx.zarPerUnit) /* rate saved when Bradley's price was used */
                : rateOf(cur);
        if (!(rate > 0)) return ((o.err = 'NO_RATE'), o);
        o.basis = basis;
        o.req = num(R.amount) * UNIT_X[R.unit];
        o.unitZar = per * rate;
        o.rate = rate;
        o.cost = o.req * o.unitZar;
        o.avail =
          B.piece && B.piece.onHand && B.piece.onHand.unit === basis && B.piece.onHand.amount != null
            ? num(B.piece.onHand.amount)
            : null;
      } else {
        var m = p.mat || {},
          incl = num(m.per1ft) * (1 + num(m.freight) / 100),
          typed = num(m.per1mm) > 0,
          per1mm = typed ? num(m.per1mm) : incl / MM_PER_FT,
          r2 = rateOf(m.ccy || 'ZAR');
        if (!(r2 > 0)) return ((o.err = 'NO_RATE'), o);
        o.incl = incl;
        o.per1mm = per1mm;
        o.per1m = per1mm * 1000;
        o.typed = typed;
        o.rate = r2;
        o.req = num(m.mmPerPart);
        o.cost = per1mm * o.req * r2;
        if (!(o.cost > 0)) return ((o.err = 'NO_MATERIAL'), o);
      }
      o.ok = true;
      return o;
    }
    function markups(p) {
      return {
        material: num((p.material || {}).markupPct),
        routing: num(p.routingMarkupPct)
      };
    }
    /* coatings and extras are entered in the bought-in currency (the by-hand material currency), at cost */
    function boughtIn(p, q) {
      var ccy = (p.mat && p.mat.ccy) || 'ZAR',
        r = rateOf(ccy) || (ccy === 'ZAR' ? 1 : 0),
        coat = num(p.coat) * r,
        extras = (num(p.extras) * r) / (p.extrasPer === 'batch' ? Math.max(1, q) : 1);
      return { coat: coat, extras: extras, cost: coat + extras, ccy: ccy };
    }
    /* the full breakdown for one batch quantity */
    function price(p, q) {
      q = Math.max(1, Math.round(q || 1));
      var mk = markups(p),
        mat = material(p),
        rt = routeCost(p, q),
        bi = boughtIn(p, q),
        mc = mat.ok ? mat.cost : 0,
        ms = mc * (1 + mk.material / 100),
        rs = rt.cost * (1 + mk.routing / 100),
        cost = mc + rt.cost + bi.cost,
        sell = ms + rs + bi.cost;
      return {
        q: q,
        rule: 'part-v2',
        material: { ok: mat.ok, err: mat.err, cost: mc, markupPct: mk.material, selling: ms, detail: mat },
        routing: { cost: rt.cost, markupPct: mk.routing, selling: rs, detail: rt },
        boughtIn: bi,
        cost: cost,
        price: sell,
        total: sell * q,
        profit: sell - cost,
        marginPct: sell > 0 ? ((sell - cost) / sell) * 100 : 0
      };
    }
    /* what still stops this part being priced (shown on the Part page and the quote) */
    function needs(p) {
      var w = [];
      if (!String(p.pn || '').trim()) w.push('part number');
      if (!qtyList(p.qtys).length) w.push('quantity');
      var mat = material(p);
      if (!mat.ok)
        w.push(
          {
            NO_COST: 'our material cost',
            NO_REQUIRED: 'material per part',
            UNIT_MISMATCH: 'material per part in the unit the cost is in',
            NO_RATE: 'exchange rate for the material currency',
            NO_MATERIAL: 'material'
          }[mat.err] || 'material'
        );
      (p.ops || []).forEach(function (o) {
        if (
          [o.setupH, o.runMin, o.rate, o.setupRate, o.cost, o.handling, o.holdH].some(function (v) {
            return num(v) < 0;
          })
        )
          w.push('non-negative operation costs and times');
        if (o.kind === 'outside' && !(num(o.cost) > 0))
          w.push('outside price for ' + (o.name || o.mc || 'operation'));
        if (o.kind === 'ht' && !(htCycle(o) > 0)) w.push('heat treatment cycle');
        if (o.kind !== 'outside' && (o.kind === 'ht' || num(o.runMin) > 0) && !(num(o.rate) > 0))
          w.push('hourly rate for ' + (o.mc || 'operation'));
        if (!noSetup(o) && num(o.setupH) > 0 && !(num(o.setupRate) > 0))
          w.push('setup rate for ' + (o.mc || 'operation'));
      });
      var B = p.material || {};
      if (
        [p.coat, p.extras, mat.cost].some(function (v) {
          return num(v) < 0;
        })
      )
        w.push('non-negative material and bought-in costs');
      if (B.mode === 'stock' && B.piece && B.piece.available === false) w.push('available material');
      if (
        B.mode === 'stock' &&
        B.recorded &&
        B.recorded.costStatus === 'ZERO' &&
        !num((B.landed || {}).unitCost) &&
        !B.zeroConfirmed
      )
        w.push('confirm zero material cost');
      if ((num(p.coat) || num(p.extras)) && !(rateOf((p.mat || {}).ccy) > 0))
        w.push('exchange rate for bought-in costs');
      if (
        [B.markupPct, p.routingMarkupPct].some(function (v) {
          return num(v) < 0;
        })
      )
        w.push('valid markups');
      if (B.markupPct === '' || B.markupPct == null) w.push('material markup %');
      if (p.routingMarkupPct === '' || p.routingMarkupPct == null) w.push('routing markup %');
      if (
        B.mode === 'stock' &&
        (B.landed || {}).source === 'MANUAL_OVERRIDE' &&
        !String(B.landed.reason || '').trim()
      )
        w.push('reason for the changed material cost');
      if (
        !(p.ops || []).some(function (o) {
          return !noSetup(o) && (num(o.setupH) > 0 || num(o.runMin) > 0);
        })
      )
        w.push('machine time in the routing');
      return w;
    }
    /* the figures the part library list and the quote show: per quantity, rounded to cents */
    function summary(p) {
      var qs = qtyList(p.qtys);
      if (!qs.length) qs = [1];
      var rows = qs.map(function (q) {
        var c = price(p, q);
        return {
          q: q,
          material: cents(c.material.cost),
          routing: cents(c.routing.cost),
          boughtIn: cents(c.boughtIn.cost),
          cost: cents(c.cost),
          price: cents(c.price),
          total: cents(c.total),
          marginPct: Math.round(c.marginPct * 10) / 10
        };
      });
      return { rule: 'part-v2', perQty: rows, needs: needs(p) };
    }
    return {
      mach: mach,
      rateOf: rateOf,
      noSetup: noSetup,
      htOf: htOf,
      htCycle: htCycle,
      htLoads: htLoads,
      setupMin: setupMin,
      routeCost: routeCost,
      material: material,
      markups: markups,
      boughtIn: boughtIn,
      price: price,
      needs: needs,
      summary: summary
    };
  }
  // Shared preview and server calculation. A line can only use the inputs of its selected version.
  function quotation(Q, CALC, day) {
    function forLine(l) {
      return l.pricingInputs ? make(l.pricingInputs) : CALC;
    }
    function today() {
      return day || new Date(Date.now() + 7200000).toISOString().slice(0, 10);
    }
    function addDays(d, k) {
      var x = new Date(d + 'T12:00:00');
      x.setDate(x.getDate() + k);
      return x.toISOString().slice(0, 10);
    }
    function workdaysTo(day, from) {
      if (!day) return 0;
      var d = new Date((from || today()) + 'T12:00:00'),
        end = new Date(day + 'T12:00:00'),
        n = 0;
      while (d < end) {
        d.setDate(d.getDate() + 1);
        if (d.getDay() !== 0 && d.getDay() !== 6) n++;
      }
      return n;
    }
    function dateTxt(d) {
      if (!d) return '–';
      var x = new Date(d + 'T12:00:00');
      return isNaN(x.getTime())
        ? d
        : x.toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric' });
    }

    /* ---------- money: library price -> rounding -> quote currency (no margin here) ---------- */
    function fxOn() {
      return Q.ccy !== 'ZAR' && num(Q.fxRate) > 0;
    }
    function toQuote(zar) {
      return fxOn() ? zar / (num(Q.fxRate) * (1 - num(Q.fxBuf) / 100)) : zar;
    }
    function zarPrice(l, q) {
      var p = forLine(l).price(l, q).price,
        st = num(Q.round);
      if (st > 0) p = Math.ceil(p / st - 1e-9) * st;
      return p;
    }
    function unitPrice(l, q) {
      return Math.round(toQuote(zarPrice(l, q)) * 100) / 100;
    }
    function money(v, ccy) {
      ccy = ccy || Q.ccy;
      return (
        (ccy === 'ZAR' ? 'R ' : ccy + ' ') +
        num(v).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      );
    }
    function lineNeeds(l) {
      var w = forLine(l)
        .needs(l)
        .filter(function (x) {
          return x !== 'quantity';
        });
      if (!l.qtys.length) w.push('quantity');
      if (!l.dispatch) w.push('dispatch date');
      if (l.invalidQty) w.push('whole quantities from 1 to 100000');
      return w;
    }
    function quoteNeeds() {
      var out = [];
      if (!String(Q.cust || '').trim()) out.push('Enter the client.');
      if (!Q.parts.length) out.push('Add at least one part.');
      if (!(Q.fxBuf >= 0 && Q.fxBuf < 100) || !(Q.round >= 0))
        out.push('Check rounding and the exchange buffer (0 to below 100%).');
      if (Q.ccy !== 'ZAR' && !(num(Q.fxRate) > 0)) out.push('Enter a positive exchange rate.');
      Q.parts.forEach(function (l, i) {
        var n = lineNeeds(l);
        if (n.length) out.push((l.pn || 'Part ' + (i + 1)) + ': ' + n.join(', '));
      });
      return out;
    }

    /* ---------- a library part becomes a quote line (a copy, with where it came from) ---------- */
    var SNAP = [
      'pn',
      'rev',
      'name',
      'finish',
      'draw',
      'mat',
      'coat',
      'extras',
      'extrasPer',
      'routingMarkupPct',
      'ops',
      'material',
      'balloon',
      'pricingInputs',
      'uid'
    ];
    function lineFrom(part, keep) {
      var l = {};
      SNAP.forEach(function (k) {
        if (part[k] !== undefined) l[k] = JSON.parse(JSON.stringify(part[k]));
      });
      l.lib = { id: part.id, v: part.v };
      l.desc = part.name || '';
      l.qtys = keep && keep.qtys ? keep.qtys.slice() : (part.qtys || []).slice();
      l.dispatch = (keep && keep.dispatch) || Q.dispatchAll || '';
      if (keep && keep.orderQty) l.orderQty = keep.orderQty;
      if (keep && keep.orderSelected === false) l.orderSelected = false;
      return l;
    }
    /* the record saved to quotes.jsonl: this page's fields plus those the board, issuing and release already read */
    function toRecord() {
      var parts = Q.parts.map(function (l) {
        var o = JSON.parse(JSON.stringify(l)),
          mat = forLine(l).material(l);
        o.desc = l.name || l.desc || '';
        o.qtyAsked = l.qtys.join(', ');
        o.qtys = l.qtys.slice();
        o.orderQty =
          num(l.orderQty) > 0 && l.qtys.indexOf(num(l.orderQty)) >= 0
            ? num(l.orderQty)
            : l.qtys.length === 1
              ? l.qtys[0]
              : 0;
        o.showBreaks = l.qtys.length > 1;
        o.margin = 0;
        o.round = Q.round;
        o.pricing = 'part-v2';
        o.qc = { on: false, dims: 0 };
        o.factors = [];
        o.mat = JSON.parse(JSON.stringify(l.mat || {}));
        if (l.material && l.material.mode === 'stock') {
          /* older readers (job pack): description and a per-part cost, never an invented per-mm price */
          var pc = l.material.piece || {};
          o.mat.mode = 'piece';
          o.mat.desc = [pc.mid ? 'MID ' + pc.mid : '', pc.description, pc.size].filter(Boolean).join(' · ');
          o.mat.pieceCost = mat.ok ? Math.round(mat.cost * 1e6) / 1e6 : 0;
          o.mat.waste = 0;
        } else {
          o.mat.mode = 'mm';
          o.mat.desc = [l.mat && l.mat.name, l.mat && l.mat.matSize].filter(Boolean).join(' ');
          o.mat.costPerMm = mat.ok ? Math.round(mat.per1mm * mat.rate * 1e6) / 1e6 : 0;
          o.mat.partLen = num(l.mat && l.mat.mmPerPart);
          o.mat.allow = 0;
          o.mat.waste = 0;
        }
        return o;
      });
      var rec = {};
      for (var k in Q) if (k !== 'dispatchAll') rec[k] = Q[k];
      rec.parts = parts;
      rec.cur = 0;
      rec.builder = 'one-page';
      rec.kind = 'library';
      rec.margin = 0;
      if (parts[0])
        [
          'pn',
          'rev',
          'desc',
          'qtys',
          'orderQty',
          'showBreaks',
          'ops',
          'mat',
          'margin',
          'round',
          'qc',
          'draw'
        ].forEach(function (f) {
          if (parts[0][f] !== undefined) rec[f] = parts[0][f];
        });
      var val = 0,
        ready = 0;
      Q.parts.forEach(function (l) {
        var q = l.qtys[0] || 1;
        val += zarPrice(l, q) * q;
        if (!lineNeeds(l).length) ready++;
      });
      rec.value = Math.round(val);
      rec.nParts = parts.length;
      rec.done = parts.length ? Math.round((ready / parts.length) * 100) : 0;
      var l0 = Q.parts[0];
      rec.summary = l0
        ? (l0.qtys.length ? l0.qtys : [1]).map(function (n) {
            var p = zarPrice(l0, n);
            return {
              n: n,
              price: Math.round(p * 100) / 100,
              total: Math.round(p * n),
              wd: workdaysTo(l0.dispatch)
            };
          })
        : null;
      rec.readiness = quoteNeeds();
      rec.customerSnapshot = doc();
      return rec;
    }
    /* what the client sees (frozen into the record when the quote is issued) */
    function doc() {
      return {
        cust: Q.cust,
        contact: Q.contact,
        email: Q.email,
        phone: Q.phone,
        ref: Q.ref,
        req: Q.req,
        notes: Q.notes,
        ccy: Q.ccy,
        dispatchTerms: 'We will confirm the proposed dispatch dates when we receive your order.',
        validDays: Q.validDays,
        date: (Q.sent || today()).slice(0, 10),
        parts: Q.parts.map(function (l) {
          return {
            uid: l.uid,
            pn: l.pn,
            rev: l.rev,
            desc: l.name || l.desc || '',
            finish: l.finish || '',
            dispatch: l.dispatch,
            prices: l.qtys.map(function (q) {
              var u = unitPrice(l, q);
              return { qty: q, unit: u, total: Math.round(u * q * 100) / 100 };
            })
          };
        })
      };
    }

    return {
      today,
      addDays,
      dateTxt,
      fxOn,
      toQuote,
      zarPrice,
      unitPrice,
      money,
      lineNeeds,
      quoteNeeds,
      lineFrom,
      toRecord,
      doc
    };
  }
  function inputs(p, ctx) {
    var ops = p.ops || [],
      fx = {},
      currencies = [(p.mat || {}).ccy, ((p.material || {}).landed || {}).currency];
    currencies.forEach(function (c) {
      if (c && c !== 'ZAR' && ctx.fx && ctx.fx[c]) fx[c] = ctx.fx[c];
    });
    return {
      fx: fx,
      machines: (ctx.machines || [])
        .filter(function (m) {
          return ops.some(function (o) {
            return o.mc === m.code;
          });
        })
        .map(function (m) {
          return { code: m.code, kind: m.kind };
        }),
      ht: (ctx.ht || []).filter(function (h) {
        return ops.some(function (o) {
          return o.htId === h.id;
        });
      })
    };
  }
  function cents(v) {
    return Math.round(v * 100) / 100;
  }
  return {
    parseNum: parseNum,
    parseMinutes: parseMinutes,
    store: store,
    num: num,
    qtyList: qtyList,
    quantities: quantities,
    DEMO_QTYS: DEMO_QTYS,
    UNIT_BASE: UNIT_BASE,
    UNIT_X: UNIT_X,
    quotation: quotation,
    inputs: inputs,
    make: make
  };
});
