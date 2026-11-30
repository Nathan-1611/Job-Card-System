/* NOTE the time part: material rates in CFG.dens are for a Ø12 cutter; see time().
   assist.js: the quote's "Part assistant". Turns what the STEP model (or a typed size) tells us into: the minimum billet, how to machine it
   (lathe / mill / which machine group, how many set-ups), watch-outs, and a rough time to start the quote from.
   Everything it knows is in CFG below (or assist.json next to server.js, which overrides it): change a number there, not in the code.
   The SAME file runs in the browser (quote.html) and in node (tests).   All lengths mm, masses kg, times minutes. These are ESTIMATES. */
(function (root) {
  var CFG = {
    round: [
      6, 8, 10, 12, 14, 16, 18, 20, 22, 25, 28, 30, 32, 35, 38, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90,
      95, 100, 110, 120, 130, 140, 150, 160, 180, 200, 220, 250, 280, 300
    ],
    plate: [
      3, 4, 5, 6, 8, 10, 12, 15, 16, 20, 25, 30, 32, 35, 40, 45, 50, 60, 70, 80, 90, 100, 120, 150, 200
    ],
    flatW: [12, 16, 20, 25, 30, 32, 40, 50, 60, 70, 80, 90, 100, 120, 150, 200, 250, 300],
    radial: 1.5,
    sawFace: 2,
    kerf: 3,
    faceEnd: 2 /* machining stock per side on a bar, per sawn face, saw/parting kerf, facing per end */,
    minToolR: 1.0 /* inside corner radius below this = needs a small cutter or EDM */,
    deepRatio: 5,
    gunRatio: 10,
    heavyKg: 25,
    barFeedQty: 50,
    smallTurnDia: 20,
    setupMin: 30,
    firstOffMin: 20,
    perHoleMin: 0.35,
    tapMin: 0.35,
    finishMinPerCm2: 0.04,
    dens: [
      ['ti-?6|ti6al4v|grade ?5|titan', 4.43, 'Ti-6Al-4V', 2.5],
      ['inconel|718|625|hastelloy', 8.2, 'Inconel', 1.5],
      ['17-?4|630|15-?5', 7.78, '17-4PH', 5],
      ['316|304|303|stainless|1\\.43|1\\.44|a2|a4', 7.9, 'Stainless', 5],
      ['7075', 2.81, '7075', 25],
      ['6082|6061|alu|alum|aw-?60', 2.7, 'Aluminium', 25],
      ['brass|cz1|c36000|c360', 8.5, 'Brass', 20],
      ['copper|c110|c101|cu-?etp|bronze', 8.9, 'Copper/bronze', 12],
      ['delrin|acetal|pom', 1.41, 'Acetal', 40],
      ['peek', 1.32, 'PEEK', 30],
      ['nylon|pa6|ptfe|teflon|uhmw|pe-?hd|plastic', 1.15, 'Plastic', 40],
      ['4140|4340|en ?19|en ?24|en ?8|1045|mild|ms|s355|steel|1\\.7|1\\.0', 7.85, 'Steel', 8]
    ],
    mrrDefault: 6,
    densDefault: 7.85,
    maxTool: 20
  };
  var TAP = {
    2.5: 'M3',
    3.3: 'M4',
    4.2: 'M5',
    5.0: 'M6',
    6.8: 'M8',
    8.5: 'M10',
    10.2: 'M12',
    12.0: 'M14',
    14.0: 'M16',
    17.5: 'M20',
    21.0: 'M24'
  };
  function cfg(over) {
    var c = {};
    Object.keys(CFG).forEach(function (k) {
      c[k] = CFG[k];
    });
    if (over)
      Object.keys(over).forEach(function (k) {
        if (over[k] != null && k.charAt(0) !== '_') c[k] = over[k];
      });
    return c;
  }
  function matInfo(text, c) {
    var t = String(text || '').toLowerCase();
    for (var i = 0; i < c.dens.length; i++)
      if (new RegExp(c.dens[i][0], 'i').test(t))
        return { dens: c.dens[i][1], name: c.dens[i][2], mrr: c.dens[i][3], known: true };
    return {
      dens: c.densDefault,
      name: 'unknown material (steel density used)',
      mrr: c.mrrDefault,
      known: false
    };
  }
  function up(list, v) {
    for (var i = 0; i < list.length; i++) if (list[i] >= v - 1e-9) return list[i];
    return null;
  }
  function r1(x) {
    return Math.round(x * 10) / 10;
  }
  function r2(x) {
    return Math.round(x * 100) / 100;
  }
  function kg(vmm3, dens) {
    return (vmm3 / 1e6) * dens;
  } /* mm3 -> kg (g/cm3) */

  /* ---- what the analysis (jt_report.py --analyse) or typed size says about the part ---- */
  function describe(A) {
    var sz = A.size || [0, 0, 0],
      ax = ['X', 'Y', 'Z'],
      p = {
        size: sz.slice(),
        vol: A.volume || 0,
        area: A.area || 0,
        holes: [],
        axes: { X: 0, Y: 0, Z: 0, skew: 0 },
        turned: null,
        minInsideR: null,
        minHole: null,
        maxDeepRatio: 0,
        threads: 0,
        levels: A.levels || {},
        typed: !!A.typed
      };
    (A.holes || []).forEach(function (h) {
      var last = h.steps[h.steps.length - 1],
        d = last.dia,
        dp = h.thru ? Math.max(last.depth, last.len || 0) : last.depth,
        tap = false;
      Object.keys(TAP).forEach(function (k) {
        if (Math.abs(d - +k) < 0.06) tap = true;
      });
      p.holes.push({
        n: h.n,
        axis: h.axis,
        dia: d,
        depth: dp,
        thru: h.thru,
        tap: tap,
        ratio: d > 0 ? dp / d : 0
      });
      p.axes[h.axis] = (p.axes[h.axis] || 0) + h.n;
      if (tap) p.threads += h.n;
      if (p.minHole == null || d < p.minHole) p.minHole = d;
      if (d > 0 && dp / d > p.maxDeepRatio) p.maxDeepRatio = dp / d;
    });
    (A.arcs || []).forEach(function (a) {
      if (a.concave === true && a.r > 0 && (p.minInsideR == null || a.r < p.minInsideR)) p.minInsideR = a.r;
    });
    /* turned part: a round body whose diameter is the part's envelope in the other two directions, running most of the length */
    var best = null;
    (A.bosses || []).forEach(function (b) {
      var i = ax.indexOf(b.axis);
      if (i < 0) return;
      var perp = Math.max(sz[(i + 1) % 3], sz[(i + 2) % 3]);
      if (b.dia >= 0.9 * perp && b.len >= 0.5 * sz[i] && (!best || b.dia > best.dia))
        best = { axis: b.axis, i: i, dia: Math.max(b.dia, perp), len: sz[i] };
    });
    if (A.typed && A.typed.round) best = { axis: 'Z', i: 2, dia: A.typed.dia, len: A.typed.len };
    p.turned = best;
    return p;
  }
  /* ---- minimum billet ---- */
  function billet(p, matText, over) {
    var c = cfg(over),
      m = matInfo(matText, c),
      out = { mat: m, partKg: r2(kg(p.vol, m.dens)), options: [] },
      sz = p.size.slice();
    if (p.turned) {
      var D = p.turned.dia,
        L = p.turned.len,
        bar = up(c.round, D + 2 * c.radial);
      if (bar) {
        var per = L + c.faceEnd * 2 + c.kerf,
          v = (Math.PI / 4) * bar * bar * per;
        out.options.push({
          kind: 'round',
          label: 'Round bar Ø' + bar,
          stock: 'Ø' + bar,
          dia: bar,
          partLen: r1(L),
          allow: r1(c.faceEnd * 2 + c.kerf),
          barPerPart: r1(per),
          buyKg: r2(kg(v, m.dens)),
          search: m.name + ' ' + bar,
          note:
            'part Ø' +
            r1(D) +
            ' x ' +
            r1(L) +
            ' long; ' +
            c.radial +
            ' mm per side on the diameter, ' +
            c.faceEnd +
            ' mm facing each end, ' +
            c.kerf +
            ' mm parting'
        });
      } else
        out.options.push({
          kind: 'none',
          label:
            'Larger than the bar list (' +
            c.round[c.round.length - 1] +
            ' mm): use a forging or a plate disc',
          buyKg: null
        });
    }
    var s = sz.slice().sort(function (a, b) {
        return b - a;
      }),
      X = s[0],
      Y = s[1],
      Z = s[2],
      a = c.sawFace;
    /* flat bar: thickness and width from the standard lists, sawn to length */
    var t = up(c.plate, Z + 2 * a),
      w = up(c.flatW, Y + 2 * a);
    if (t && w) {
      var len = X + 2 * a + c.kerf;
      out.options.push({
        kind: 'flat',
        label: 'Flat bar ' + w + ' x ' + t,
        stock: w + ' x ' + t,
        w: w,
        t: t,
        partLen: r1(X),
        allow: r1(2 * a + c.kerf),
        barPerPart: r1(len),
        buyKg: r2(kg(w * t * len, m.dens)),
        search: m.name + ' flat ' + w + ' x ' + t,
        note: 'part ' + r1(X) + ' x ' + r1(Y) + ' x ' + r1(Z) + '; ' + a + ' mm per sawn face'
      });
    }
    /* plate piece: thickness from the list, cut to size */
    if (t) {
      var pl = (X + 2 * a + c.kerf) * (Y + 2 * a + c.kerf) * t;
      out.options.push({
        kind: 'plate',
        label: 'Plate ' + t + ' mm, cut ' + r1(X + 2 * a) + ' x ' + r1(Y + 2 * a),
        stock: r1(X + 2 * a) + ' x ' + r1(Y + 2 * a) + ' x ' + t,
        t: t,
        buyKg: r2(kg(pl, m.dens)),
        search: m.name + ' plate ' + t,
        note: 'a block cut from plate (priced per piece)'
      });
    }
    /* round bar for a prismatic part only when it is lighter (long, slim parts) */
    if (!p.turned) {
      var dg = Math.sqrt(Y * Y + Z * Z),
        rb = up(c.round, dg + 2 * c.radial);
      if (rb) {
        var rv = (Math.PI / 4) * rb * rb * (X + 2 * a + c.kerf);
        out.options.push({
          kind: 'round',
          label: 'Round bar Ø' + rb + ' (slim part)',
          stock: 'Ø' + rb,
          dia: rb,
          partLen: r1(X),
          allow: r1(2 * a + c.kerf),
          barPerPart: r1(X + 2 * a + c.kerf),
          buyKg: r2(kg(rv, m.dens)),
          search: m.name + ' ' + rb,
          note: 'diagonal ' + r1(dg) + ' mm fits this bar'
        });
      }
    }
    out.options = out.options
      .filter(function (o) {
        return o.buyKg != null;
      })
      .sort(function (x, y) {
        return x.buyKg - y.buyKg;
      });
    out.options.forEach(function (o) {
      o.ratio = out.partKg > 0 ? r1(o.buyKg / out.partKg) : null;
      o.removedPct = o.buyKg > 0 ? Math.round((1 - out.partKg / o.buyKg) * 100) : null;
    });
    out.best = out.options[0] || null;
    out.removeCm3 = out.best ? Math.max(0, ((out.best.buyKg - out.partKg) / m.dens) * 1000) : 0;
    return out;
  }
  /* ---- how to machine it ---- */
  function plan(p, qty, over) {
    var c = cfg(over),
      n = [],
      groups = [],
      setups = 1,
      proc,
      why;
    var holesOn = function (a) {
      return p.holes
        .filter(function (h) {
          return h.axis === a;
        })
        .reduce(function (s, h) {
          return s + h.n;
        }, 0);
    };
    if (p.turned) {
      var tA = p.turned.axis,
        off = 0;
      p.holes.forEach(function (h) {
        if (h.axis !== tA) off += h.n;
      });
      var small = p.turned.dia <= c.smallTurnDia;
      if (off > 0) {
        proc = 'Turn-mill';
        why = 'round body with ' + off + ' hole' + (off > 1 ? 's' : '') + ' across the axis';
        groups = [
          ['CL-TM', 'turn-mill: finished in one clamping with live tooling'],
          ['CM-4A', 'or turn, then the cross holes on a 4-axis mill']
        ];
        setups = 1;
      } else {
        proc = 'Turning';
        why = 'a round part with no cross features';
        groups = small
          ? [
              ['ML', 'small precision lathe (Ø' + r1(p.turned.dia) + ')'],
              ['CL-ST', 'standard lathe']
            ]
          : qty >= c.barFeedQty
            ? [
                ['CL-BF', 'bar feed: ' + qty + ' off'],
                ['CL-ST', 'standard lathe']
              ]
            : [
                ['CL-ST', 'standard lathe'],
                ['CL-BF', 'bar feed if the batch grows']
              ];
        setups = 2;
        n.push('2 chuckings (front, then back) unless the part is parted off complete');
      }
    } else {
      var dirs = ['X', 'Y', 'Z'].filter(function (a) {
          return holesOn(a) > 0;
        }),
        sk = p.axes.skew || 0,
        mi = p.size.indexOf(Math.min.apply(null, p.size)),
        top = ['X', 'Y', 'Z'][mi];
      var others = dirs.filter(function (a) {
          return a !== top;
        }).length,
        lv = ['X', 'Y', 'Z'].reduce(function (s, a) {
          return s + ((p.levels[a] || []).length ? 1 : 0);
        }, 0);
      var flip =
        p.holes.some(function (h) {
          return h.axis === top && h.thru;
        }) || lv >= 2;
      proc = 'Milling';
      if (sk > 0 || others >= 2) {
        why = sk > 0 ? sk + ' inclined hole(s)' : 'features on ' + (others + 1) + ' faces';
        groups = [
          ['CM-5A', '5-axis: all faces in one or two clampings'],
          ['CM-4A', '4-axis with indexing']
        ];
        setups = Math.min(2, 1 + (flip ? 1 : 0));
      } else if (others === 1) {
        why = 'features on two faces';
        groups = [
          ['CM-4A', '4-axis: both faces in one clamping'],
          ['CM-3A', '3-axis, two clampings']
        ];
        setups = 1;
      } else {
        why = 'features on one face' + (flip ? ' and the back' : '');
        groups = [['CM-3A', '3-axis']];
        setups = flip ? 2 : 1;
      }
      if (setups > 1) n.push(setups + ' clampings (top, then flip)');
    }
    if (p.minInsideR != null && p.minInsideR < c.minToolR)
      n.push(
        'Inside corner radius R' +
          r2(p.minInsideR) +
          ' is smaller than a Ø' +
          c.minToolR * 2 +
          ' cutter: confirm the radius with the customer, or EDM / a very small cutter'
      );
    if (p.maxDeepRatio >= c.gunRatio)
      n.push(
        'Deepest hole is ' + r1(p.maxDeepRatio) + ' x its diameter: gun drill or EDM, not a normal drill'
      );
    else if (p.maxDeepRatio >= c.deepRatio)
      n.push('Deep hole (' + r1(p.maxDeepRatio) + ' x diameter): peck drilling, slower');
    if (p.minHole != null && p.minHole < 1)
      n.push('Smallest hole Ø' + r2(p.minHole) + ': micro drill, fragile, add scrap allowance');
    if (p.threads > 0)
      n.push(
        p.threads +
          ' hole' +
          (p.threads > 1 ? 's are' : ' is') +
          ' at tap-drill size: confirm the thread on the drawing'
      );
    return { process: proc, why: why, groups: groups, setups: setups, notes: n };
  }
  /* ---- rough time ----
     Removal rate depends on the cutter, not just the metal: a Ø0.5 end mill removes almost nothing, a Ø20 sticking out 175 mm chatters.
     So the rate is: the material's rate for a Ø12 cutter, scaled by (cutter dia / 12)^2, then cut by the stick-out ratio (length / dia).
     Cutter dia and stick-out come from the model (smallest inside radius, deepest pocket) unless the quoter types them in (opt.tool, opt.reach).
     opt.factor = the shop's own speed factor (1 = as set, 0.5 = twice as slow). */
  function ldFactor(r) {
    return r <= 3 ? 1 : r <= 5 ? 0.6 : r <= 8 ? 0.35 : r <= 12 ? 0.18 : 0.08;
  }
  function depthOf(p) {
    var d = 0;
    ['X', 'Y', 'Z'].forEach(function (a, i) {
      (p.levels[a] || []).forEach(function (v) {
        var dd = Math.min(v, p.size[i] - v);
        if (dd > d) d = dd;
      });
    });
    return d;
  }
  function time(p, bil, pl, over, opt) {
    var c = cfg(over),
      o = opt || {},
      m = bil.mat,
      turned = !!p.turned,
      tool =
        +o.tool > 0
          ? +o.tool
          : p.minInsideR != null
            ? Math.min(c.maxTool, 2 * p.minInsideR * 0.9)
            : turned
              ? c.maxTool
              : 16;
    var reach = +o.reach > 0 ? +o.reach : turned ? 0 : depthOf(p),
      ld = tool > 0 ? reach / tool : 0,
      lf = turned ? 1 : ldFactor(ld),
      sz = Math.pow(Math.min(tool, c.maxTool) / 12, 2);
    var mrr = Math.max(0.02, m.mrr * (turned ? 1 : sz) * lf * (+o.factor > 0 ? +o.factor : 1)),
      rough = bil.removeCm3 / mrr,
      hole = 0,
      limited = [];
    p.holes.forEach(function (h) {
      hole += h.n * (c.perHoleMin + h.ratio * 0.15 + (h.tap ? c.tapMin : 0));
    });
    var fin =
        (p.area / 100) *
        c.finishMinPerCm2 *
        (m.mrr < 3 ? 2 : 1) *
        (turned ? 1 : Math.max(1, 12 / Math.max(2, Math.min(tool, 12)))),
      run = rough + hole + fin,
      su = pl.setups * c.setupMin + c.firstOffMin;
    if (!turned && tool < 3)
      limited.push('Smallest cutter about Ø' + r1(tool) + ': removal is very slow, the estimate is a floor');
    if (!turned && ld > 5)
      limited.push(
        'Reach ' +
          r1(reach) +
          ' mm with a Ø' +
          r1(tool) +
          ' cutter (' +
          r1(ld) +
          ' x): light cuts only, long cycle' +
          (ld > 8 ? ', consider a different approach or splitting the roughing' : '')
      );
    var hi = limited.length ? 2.5 : 1.6;
    return {
      roughMin: r1(rough),
      holeMin: r1(hole),
      finishMin: r1(fin),
      runMin: r1(run),
      runLow: r1(run * 0.7),
      runHigh: r1(run * hi),
      setupMin: su,
      setupH: r2(su / 60),
      tool: r1(tool),
      reach: r1(reach),
      mrr: r2(mrr),
      limited: limited
    };
  }
  var API = {
    CFG: CFG,
    cfg: cfg,
    matInfo: matInfo,
    describe: describe,
    billet: billet,
    plan: plan,
    time: time
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.Assist = API;
})(typeof window !== 'undefined' ? window : this);
