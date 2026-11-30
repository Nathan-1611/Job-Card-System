/* Quote page add-on: plan the routing from the customer's 3D model, with no questions asked.
   Drop the STEP with the drawing (step 1). The server runs step3d/quoteplan.py on it (see quotemodel.js), using the
   material read from the drawing and the order quantity, and the routing and stock are filled in. When the material or
   the quantity changes later, the model is re-planned. A routing you changed by hand is never overwritten.
   The detail (setups, tools, minutes per machine) is only in the "planned process" sheet, opened from a small link.
   Needs in quote.html, just before </body>:   <script src="/camplan.js"></script>
   and in server.js:  if (url === '/camplan.js') return send(res, 200, fs.readFileSync(path.join(DIR, 'camplan.js')), 'application/javascript; charset=utf-8');
   Plain ES5 (works in Chrome 68). */
(function () {
  var OFF = false,
    IN = {}; // IN: parts with a request on its way
  function isStep(f) {
    return /\.(step|stp)$/i.test(f.name || '');
  }
  function norm(s) {
    return String(s || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
  }
  function stemOf(n) {
    return String(n || '').replace(/\.[^.]+$/, '');
  }
  function plain(err) {
    // the planner's technical messages, said the way a quoter wants to read them
    var t = String(err || '');
    if (/not installed|No module named/i.test(t))
      return 'the 3D reader is not installed on the server yet (see step3d/README-JOBTRACKER.txt)';
    if (/not a STEP/i.test(t)) return 'that file is not a STEP model';
    if (/too long/i.test(t)) return 'the model took too long to read';
    if (/Material .* not known/i.test(t))
      return 'the material is not one the planner knows (type it as e.g. 6061, 316, 17-4, EN8, Ti-6Al-4V)';
    if (/does not fit any machine/i.test(t)) return 'the stock is too big for every machine in camdata.json';
    if (/did not run/i.test(t)) return 'the planner could not run on the server';
    return t.replace(/\s+/g, ' ').slice(0, 140);
  }
  window.CamPlanPlain = plain;
  function f1(x) {
    return (Math.round((+x || 0) * 10) / 10).toFixed(1);
  }
  function matOf(p) {
    var m = p.mat || {};
    return String(
      (m.desc && m.desc !== m.modelDesc ? m.desc : m.hint) || (p.draw && p.draw.mats && p.draw.mats[0]) || ''
    ).trim();
  }
  function qtyOf(p) {
    return +p.orderQty > 0 ? +p.orderQty : Math.max.apply(null, p.qtys && p.qtys.length ? p.qtys : [1]);
  }
  function untouched(o) {
    return o.base && !o.setupH && !o.runMin && !o.cost;
  } // the blank default lines of a new quote
  function owns(p) {
    return (
      !p.ops ||
      !p.ops.length ||
      p.ops.every(function (o) {
        return o.fromModel || untouched(o);
      })
    );
  }
  /* run fn with part i loaded as Q, then put everything back */
  function withPart(i, fn) {
    stash();
    var o = Q.cur || 0;
    if (i !== o) loadPart(i);
    fn();
    stash();
    if (i !== o) loadPart(o);
  }
  function pickPart(name, used) {
    stash();
    var s = norm(stemOf(name)),
      best = -1,
      bs = 0;
    Q.parts.forEach(function (p, i) {
      [norm(p.pn), norm(stemOf(p.draw && p.draw.name))].forEach(function (k) {
        if (k.length < 4) return;
        var n = 0;
        while (n < k.length && n < s.length && k[n] === s[n]) n++;
        if (s.indexOf(k) > -1) n = Math.max(n, k.length);
        if (n >= 4 && n > bs) {
          bs = n;
          best = i;
        }
      });
    });
    if (best > -1) return best;
    for (var i = 0; i < Q.parts.length; i++)
      if (!(Q.parts[i].auto && Q.parts[i].auto.model) && used.indexOf(i) < 0) return i;
    return Q.cur || 0;
  }
  function apply(i, R, mat, qty) {
    withPart(i, function () {
      if (!Q.auto) Q.auto = {};
      var m = (Q.auto.model = {
        id: R.id || (Q.auto.model && Q.auto.model.id) || '',
        file: R.file || (Q.auto.model && Q.auto.model.file) || '',
        mat: mat,
        qty: qty,
        ok: !!R.ok,
        err: R.err || '',
        off: !!R.off
      });
      if (!R.ok) return;
      m.label = R.plan.label;
      m.setups = R.plan.setups.length;
      m.cycle = R.plan.cycleMin;
      m.setupH = R.plan.setupH;
      m.progH = R.plan.progH;
      m.notes = (R.flags || []).length;
      m.flags = R.flags || [];
      m.stock = R.stock.text;
      m.stockKg = R.stock.massKg;
      m.stockCost = R.stock.cost;
      m.rPerKg = R.stock.rPerKg;
      if (owns(Q)) {
        Q.ops = R.ops.map(function (o) {
          var mc = mach(o.mc) || { rate: 0, setupRate: 0, kind: '' };
          if (o.mc === 'PRO')
            return {
              mc: 'PRO',
              name: o.name,
              kind: 'outside',
              cost: Math.round(o.progH * (mc.rate || 0) * 100) / 100,
              per: 'batch',
              days: Math.max(1, Math.ceil(o.progH / 8)),
              rate: mc.rate || 0,
              setupRate: 0,
              setupH: 0,
              runMin: 0,
              from: '',
              fromModel: true
            }; // one-off, spread over the batch
          return {
            mc: o.mc,
            name: o.name,
            kind: mc.kind === 'outside' ? 'outside' : '',
            setupH: o.setupH || 0,
            runMin: o.runMin || 0,
            rate: mc.rate || 0,
            setupRate: mc.setupRate || mc.rate || 0,
            from: '',
            cost: 0,
            per: 'part',
            days: 5,
            fromModel: true
          };
        });
        ensureBase(Q.ops); // keep the standard start / end lines (material store, finishing, inspection)
        Q.from = '3D model, ' + R.plan.label.toLowerCase();
      }
      if ((Q.mat.modelDesc && Q.mat.desc === Q.mat.modelDesc) || !(+Q.mat.pieceCost || +Q.mat.costPerMm)) {
        // never over a stock item you picked
        Q.mat.mode = 'piece';
        Q.mat.desc = Q.mat.modelDesc = (R.material.text || R.material.key) + ' ' + R.stock.text;
        Q.mat.pieceCost = R.stock.cost;
      }
    });
    render();
  }
  function ask(i, req) {
    var p = Q.parts[i],
      mat = matOf(p),
      qty = qtyOf(p);
    IN[i] = 1;
    withPart(i, function () {
      if (!Q.auto) Q.auto = {};
      Q.auto.model = Object.assign({}, Q.auto.model || {}, {
        busy: true,
        file: req.file || (Q.auto.model || {}).file
      });
    });
    render();
    var u =
      '/api/quote-model?material=' +
      encodeURIComponent(mat) +
      '&qty=' +
      qty +
      (req.id ? '&id=' + req.id : '&name=' + encodeURIComponent(req.file));
    return fetch(u, req.body ? { method: 'POST', body: req.body } : undefined)
      .then(function (r) {
        return r.json();
      })
      .catch(function () {
        return { ok: false, err: 'Could not reach the server.' };
      })
      .then(function (R) {
        delete IN[i];
        if (R.off) OFF = true;
        if (!R.id && req.id) R.id = req.id;
        if (!R.file) R.file = req.file;
        apply(i, R, mat, qty);
      });
  }
  /* STEP files dropped on the drawing step: drawings first (they give the material), then the models */
  var base = window.analyseMany;
  window.analyseMany = function (fl) {
    var all = [].slice.call(fl || []),
      steps = all.filter(isStep),
      rest = all.filter(function (f) {
        return !isStep(f);
      });
    var pr = rest.length ? base(rest) : Promise.resolve();
    return Promise.resolve(pr).then(function () {
      if (!steps.length) return;
      if (!Q.parts || !Q.parts.length) stash();
      var used = [];
      return steps.reduce(function (p, f) {
        return p.then(function () {
          var i = pickPart(f.name, used);
          used.push(i);
          return ask(i, { file: f.name, body: f });
        });
      }, Promise.resolve());
    });
  };
  /* re-plan when the material or quantity changed since the last plan (moving between steps) */
  function recheck() {
    stash();
    Q.parts.forEach(function (p, i) {
      var m = p.auto && p.auto.model;
      if (!m || !m.id || IN[i] || m.off) return;
      var mat = matOf(p),
        qty = qtyOf(p);
      if (mat && (m.busy || mat !== m.mat || (m.ok && qty !== m.qty))) ask(i, { id: m.id, file: m.file });
    });
  }
  var baseGo = window.go;
  window.go = function (n) {
    baseGo(n);
    try {
      recheck();
    } catch (e) {}
  };
  /* one quiet line on the drawing step, one small link on the routing step */
  function line() {
    var m = Q.auto && Q.auto.model;
    if (!m)
      return OFF
        ? ''
        : '<div class="mut" style="margin:-6px 0 14px;font-size:13px">Drop the STEP model together with the drawing: the routing and stock are planned from it.</div>';
    var h =
      '<div class="card" style="padding:10px 16px"><b>3D model</b> <span class="mut">' +
      e(m.file) +
      '</span> &middot; ';
    if (m.busy && IN[Q.cur || 0]) h += '<span class="warn">reading and planning…</span>';
    else if (m.ok)
      h +=
        e(m.label) +
        ', ' +
        m.setups +
        ' setup' +
        (m.setups > 1 ? 's' : '') +
        ', <b>' +
        f1(m.cycle) +
        ' min</b> per part, set-up ' +
        m.setupH.toFixed(2) +
        ' h, from ' +
        e(m.stock) +
        (owns(Q)
          ? ' <span class="good">&middot; routing filled</span>'
          : ' <span class="mut">&middot; your routing kept</span>') +
        ' ' +
        sheet(m);
    else if (/No material/i.test(m.err))
      h += '<span class="mut">read; planning waits for the material (fill it in below)</span>';
    else
      h += '<span class="mut">no automatic plan: ' + e(plain(m.err)) + '. Build the routing by hand.</span>';
    return h + '</div>';
  }
  function sheet(m) {
    return m.id
      ? '<a href="/api/quote-model-sheet?id=' +
          e(m.id) +
          '" target="_blank" style="font-size:13px">planned process' +
          (m.notes ? ' (' + m.notes + ' note' + (m.notes > 1 ? 's' : '') + ')' : '') +
          '</a>'
      : '';
  }
  var baseDraw = window.drawStep;
  window.drawStep = function () {
    var h = baseDraw(),
      k = h.indexOf('<div class="card"><h2>What the drawing gave us');
    return k > -1 ? h.slice(0, k) + line() + h.slice(k) : line() + h;
  };
  var baseRender = window.render;
  window.render = function () {
    baseRender();
    var df = document.getElementById('df');
    if (df) df.setAttribute('accept', '.pdf,application/pdf,.step,.stp');
    var m = Q.auto && Q.auto.model;
    if (window.POV === '' && K() === 'route' && m && m.ok && owns(Q)) {
      var h2 = document.querySelector('#step .card h2');
      if (h2) h2.insertAdjacentHTML('beforeend', ' ' + sheet(m));
    }
  };
})();
