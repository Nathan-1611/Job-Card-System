// Zero-dependency server for the shop floor job tracker.
//  - serves the tablet app
//  - is the ONLY time source
//  - keeps an APPEND-ONLY event log (events.jsonl): nothing is ever edited or deleted by the app
//  - lets a refreshed tablet rebuild its screen from the log (GET /api/events)
//  - builds a per-PCC history report (/report)
// Run:  node server.js        Start a fresh demo: stop the server and rename events.jsonl
var http = require('http'),
  fs = require('fs'),
  path = require('path'),
  SPEC = require('./spec.js');
var PORT = process.env.PORT || 3000,
  DIR = __dirname;
var DEVFILE = process.env.JOBDEVICES || path.join(DIR, 'devices.json'),
  PIN = String(process.env.SETUP_PIN || '1234');
process.on('uncaughtException', function (e) {
  console.log('Error (server keeps running):', e && e.message);
});
var LOG = process.env.JOBLOG || path.join(DIR, 'events.jsonl'),
  PAGE = path.join(DIR, 'index.html');
var MODELS = process.env.JOBMODELS || path.join(DIR, 'models'),
  gzCache = {};

function pageVer() {
  try {
    var m = /const VER\s*=\s*["']([^"']*)["']/.exec(fs.readFileSync(PAGE, 'utf8'));
    return m ? m[1] : 'NO VERSION FOUND in index.html (old file?)';
  } catch (e) {
    return 'index.html NOT FOUND';
  }
}
// The log is only ever appended to, so it is read ONCE and after that only the new bytes are read (the old version
// re-read and re-parsed the whole file for every request: 25 tablets x every 3 seconds). seq = position in the log.
// seq numbers are written into every line, so they stay the same when closed PCCs are moved out of the live log (tablets keep their place).
// events.jsonl.meta remembers the highest number ever used, so numbers are never reused after an archive.
var META = LOG + '.meta';
function readMeta() {
  try {
    return JSON.parse(fs.readFileSync(META, 'utf8'));
  } catch (e) {
    return { last: 0 };
  }
}
function freshCache() {
  return { off: 0, ev: [], eids: new Set(), byPcc: new Map(), bySt: new Map(), last: readMeta().last || 0 };
}
var CACHE = freshCache();
// machine IDs are the Estitrack cost centre codes: L01..L16, WC04, WC05, HT-01, HT-02 (mills stay M05..M14). Old names (Lathe 09, WC 4, HT 01) are converted wherever they are read, so old logs, tablets and records keep working.
function canonSt(s) {
  var m;
  if (typeof s !== 'string' || s.length > 12) return s;
  if ((m = /^Lathe\s*0?(\d{1,2})$/i.exec(s))) return 'L' + ('0' + m[1]).slice(-2);
  if ((m = /^WC\s*0?(\d{1,2})$/i.exec(s))) return 'WC' + ('0' + m[1]).slice(-2);
  if ((m = /^HT[\s-]*0?(\d)$/i.exec(s))) return 'HT-0' + m[1];
  return s;
}
function cz(o, depth) {
  depth = depth || 0;
  if (depth > 8 || o == null) return o;
  if (typeof o === 'string') return canonSt(o);
  if (Array.isArray(o)) {
    for (var i = 0; i < o.length; i++) o[i] = cz(o[i], depth + 1);
    return o;
  }
  if (typeof o === 'object') {
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) o[k] = cz(o[k], depth + 1);
  }
  return o;
}
function readAll() {
  var st;
  try {
    st = fs.statSync(LOG);
  } catch (e) {
    if (CACHE.off) CACHE = freshCache();
    return CACHE.ev;
  }
  if (st.size < CACHE.off) CACHE = freshCache(); // the log was replaced (test reset): start again
  if (st.size > CACHE.off) {
    var fd = fs.openSync(LOG, 'r'),
      len = st.size - CACHE.off,
      buf = Buffer.alloc(len);
    try {
      fs.readSync(fd, buf, 0, len, CACHE.off);
    } finally {
      fs.closeSync(fd);
    }
    var end = buf.lastIndexOf(10); // only whole lines: a half-written last line waits for the next read
    if (end >= 0) {
      buf
        .toString('utf8', 0, end)
        .split('\n')
        .forEach(function (l) {
          if (!l.trim()) return;
          try {
            var e = cz(JSON.parse(l));
            if (typeof e.seq !== 'number') e.seq = CACHE.last + 1;
            if (e.seq > CACHE.last) CACHE.last = e.seq;
            CACHE.ev.push(e);
            if (e.eid) CACHE.eids.add(e.eid);
            if (e.pcc) {
              var a = CACHE.byPcc.get(e.pcc);
              if (!a) CACHE.byPcc.set(e.pcc, (a = []));
              a.push(e);
            }
            if (e.station) {
              var sa = CACHE.bySt.get(e.station);
              if (!sa) CACHE.bySt.set(e.station, (sa = []));
              sa.push(e);
            }
          } catch (x) {}
        });
      CACHE.off += end + 1;
    }
  }
  return CACHE.ev;
}
// ---- part history catalogue (catalog.js) + daily backups --------------------------------------------
var CAT = require('./catalog.js'),
  CATFILE = process.env.JOBCATALOG || path.join(DIR, 'catalog.db'),
  BACKUPS = process.env.JOBBACKUP || path.join(DIR, 'backups'),
  catSeq = 0,
  samplesMap = null;
function catStart() {
  if (!CAT.init(CATFILE)) {
    console.log(
      'Part history   : OFF (' +
        CAT.reason() +
        '). The shop floor works; part search and the export page need Node 22.13 or newer.'
    );
    return;
  }
  if (process.argv.indexOf('--rebuild-catalog') > -1)
    console.log('Part history   : rebuilding from the archive and the event log...');
  var t0 = Date.now();
  try {
    if (CAT.isFresh() || process.argv.indexOf('--rebuild-catalog') > -1) catRebuild();
    else catSync(true);
    legSync(null);
  } catch (e) {
    console.log('Part history error:', e.message);
  }
  var st = CAT.stats() || {};
  console.log(
    'Part history   : ' +
      CATFILE +
      ' - ' +
      st.parts +
      ' parts, ' +
      st.pccs +
      ' PCCs, ' +
      st.serials +
      ' serial records (' +
      (Date.now() - t0) +
      ' ms' +
      (st.fts ? '' : ', no full-text search') +
      ')'
  );
  setInterval(function () {
    try {
      catSync();
      legSync(null);
    } catch (e) {
      console.log('Part history sync:', e.message);
    }
  }, 15000).unref();
}
function catReset() {
  if (CAT.ok()) {
    try {
      CAT.wipe();
    } catch (e) {}
    catSeq = 0;
    legM = -1;
  }
}
function jobOf(pcc, evs) {
  // the job as it was released (stored in the log, so it never changes afterwards)
  for (var i = evs.length - 1; i >= 0; i--)
    if (evs[i].type === 'job_release' && evs[i].d && evs[i].d.job) return evs[i].d.job;
  if (!samplesMap) {
    samplesMap = {};
    try {
      loadJobs().forEach(function (j) {
        samplesMap[j.no] = j;
      });
    } catch (e) {}
  }
  return samplesMap[pcc] || null;
}
function catSync(full) {
  // brings the catalogue up to date with the log: only the PCCs that had new events are recomputed
  if (!CAT.ok()) return;
  var ev = readAll(),
    todo = {},
    i;
  if (full) {
    var have = CAT.lastSeqs();
    CACHE.byPcc.forEach(function (a, pcc) {
      if (!(pcc in have) || have[pcc] < a[a.length - 1].seq) todo[pcc] = 1;
    });
  } else for (i = catSeq; i < ev.length; i++) if (ev[i].pcc) todo[ev[i].pcc] = 1;
  catSeq = ev.length;
  var L = Object.keys(todo);
  if (!L.length) return;
  CAT.begin();
  try {
    L.forEach(function (pcc) {
      var a = CACHE.byPcc.get(pcc) || [];
      if (a.length) CAT.update(CAT.extract(pcc, a, jobOf(pcc, a), eff));
    });
    CAT.commit();
  } catch (e) {
    CAT.rollback();
    catSeq = 0;
    throw e;
  }
  var back = {};
  L.forEach(function (pcc) {
    back[pcc] = 1;
  });
  legSync(back); // a withdrawn PCC falls back to its Estitrack record
}

// ---- quoting helpers ----
var PBFILE = process.env.JOBPRICEBOOK || path.join(DIR, 'pricebook.jsonl'),
  PB = { q: [], s: [] },
  pbM = -1;
function pbLoad() {
  var m = 0;
  try {
    m = fs.statSync(PBFILE).mtimeMs;
  } catch (e) {
    PB = { q: [], s: [] };
    pbM = 0;
    return;
  }
  if (m === pbM) return;
  pbM = m;
  PB = { q: [], s: [] };
  fs.readFileSync(PBFILE, 'utf8')
    .split('\n')
    .forEach(function (l) {
      if (!l) return;
      try {
        var j = JSON.parse(l);
        if (j.t === 'quote') PB.q.push(j);
        else if (j.t === 'sale') PB.s.push(j);
      } catch (e) {}
    });
}
function pnKey(p) {
  return String(p || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}
function med(a) {
  a = a
    .filter(function (x) {
      return isFinite(x);
    })
    .sort(function (x, y) {
      return x - y;
    });
  if (!a.length) return null;
  var h = a.length >> 1;
  return a.length % 2 ? a[h] : (a[h - 1] + a[h]) / 2;
}
function words(t) {
  var o = {};
  String(t || '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .forEach(function (w) {
      if (w.length > 2) o[w] = 1;
    });
  return o;
}
function jac(a, b) {
  var i = 0,
    u = 0,
    k;
  for (k in a) {
    u++;
    if (b[k]) i++;
  }
  for (k in b) if (!a[k]) u++;
  return u ? i / u : 0;
}
function quoteSuggest(q) {
  pbLoad();
  try {
    legLoad();
  } catch (e) {}
  var pn = String(q.pn || '').trim(),
    rev = String(q.rev || '').trim(),
    qty = Math.max(1, +q.qty || 1),
    key = pnKey(pn);
  if (!key) return { ok: false, err: 'Type a part number.' };
  var rate = {};
  try {
    (JSON.parse(fs.readFileSync(REFFILE, 'utf8')).machines || []).forEach(function (m) {
      rate[m.tracker || m.code] = { r: m.ratePerHour || 0, s: m.setupRatePerHour || m.ratePerHour || 0 };
    });
  } catch (e) {}
  function cost(j) {
    // actual cost of a past job from its timers x machine rates; run cost per part, set-up per batch
    var su = 0,
      run = 0,
      hh = 0;
    (j.ops || []).forEach(function (o) {
      var r = rate[o.mc] || rate[o.planned_mc] || { r: 0, s: 0 };
      su += (o.act_setup_h || 0) * r.s;
      run += (o.act_run_h || 0) * r.r;
      hh += (o.act_setup_h || 0) + (o.act_run_h || 0);
    });
    var n = j.qty_made || j.qty || 1;
    return { setup: su, runPer: run / n, hours: hh, total: su + run, qty: n };
  }
  var jobs = LEG.filter(function (j) {
      return pnKey(j.pn) === key;
    }),
    sales = PB.s.filter(function (x) {
      return pnKey(x.pn) === key;
    }),
    quotes = PB.q.filter(function (x) {
      return pnKey(x.pn) === key;
    });
  var byPcc = {};
  jobs.forEach(function (j) {
    byPcc[j.pcc] = j;
  });
  // learned mark-up: invoiced value / actual cost, over every job that has both (whole shop, not only this part)
  var all = {};
  LEG.forEach(function (j) {
    all[j.pcc] = j;
  });
  var mk = [];
  PB.s.forEach(function (x) {
    var j = all[x.pcc];
    if (!j || !(x.ext > 0)) return;
    var c = cost(j);
    if (c.total > 50 && c.qty > 0) mk.push(x.ext / ((c.total * (x.qty || c.qty)) / c.qty));
  });
  var markup =
    med(
      mk.filter(function (v) {
        return v > 0.3 && v < 12;
      })
    ) || null;
  var hist = jobs
    .map(function (j) {
      var c = cost(j),
        sl = sales.filter(function (x) {
          return x.pcc === j.pcc;
        })[0];
      return {
        pcc: j.pcc,
        date: j.ordered,
        cust: j.cust,
        rev: j.rev,
        qty: c.qty,
        hours: Math.round(c.hours * 100) / 100,
        cost: Math.round(c.total),
        unitCost: Math.round((c.total / c.qty) * 100) / 100,
        charged: sl ? sl.unit : null,
        setupCost: Math.round(c.setup),
        runPer: Math.round(c.runPer * 100) / 100
      };
    })
    .sort(function (a, b) {
      return a.date < b.date ? 1 : -1;
    });
  var sug = null;
  if (jobs.length) {
    var cs = jobs.map(cost).filter(function (c) {
      return c.total > 0;
    });
    if (!cs.length) cs = jobs.map(cost);
    var S = med(
        cs.map(function (c) {
          return c.setup;
        })
      ),
      R = med(
        cs.map(function (c) {
          return c.runPer;
        })
      ),
      unit = (S || 0) / qty + (R || 0),
      mu = markup || 1.4;
    var near = sales.slice().sort(function (a, b) {
      return Math.abs(Math.log((a.qty || 1) / qty)) - Math.abs(Math.log((b.qty || 1) / qty));
    })[0];
    sug = {
      unitCost: Math.round(unit * 100) / 100,
      unitPrice: Math.round(unit * mu * 100) / 100,
      total: Math.round(unit * mu * qty),
      markup: Math.round(mu * 100) / 100,
      markupLearned: !!markup,
      lastCharged: near ? { unit: near.unit, qty: near.qty, date: near.date } : null,
      basis: jobs.length + ' past job' + (jobs.length > 1 ? 's' : '')
    };
  }
  var similar = [];
  if (!jobs.length) {
    // nothing of this part: closest parts by description words and part-number prefix
    var desc = (quotes[0] && quotes[0].desc) || String(q.desc || ''),
      w = words(desc),
      pre = key.slice(0, 5),
      seen = {};
    LEG.concat([]).forEach(function (j) {
      var k = pnKey(j.pn);
      if (seen[k] || k === key) return;
      var sc = jac(w, words(j.part)) + (pre.length >= 4 && k.indexOf(pre) === 0 ? 0.35 : 0);
      if (sc >= 0.35) {
        seen[k] = 1;
        var c = cost(j);
        similar.push({
          pn: j.pn,
          part: j.part,
          score: sc,
          qty: c.qty,
          hours: Math.round(c.hours * 100) / 100,
          unitCost: Math.round((c.total / c.qty) * 100) / 100,
          rev: j.rev
        });
      }
    });
    similar.sort(function (a, b) {
      return b.score - a.score;
    });
    similar = similar.slice(0, 6);
  }
  return {
    ok: true,
    pn: pn,
    rev: rev,
    qty: qty,
    revWarn:
      !!rev &&
      hist.some(function (h) {
        return h.rev && h.rev !== rev;
      }),
    haveBook: PB.q.length + PB.s.length > 0,
    history: hist.slice(0, 12),
    quotes: quotes
      .slice()
      .sort(function (a, b) {
        return a.date < b.date ? 1 : -1;
      })
      .slice(0, 8),
    sales: sales
      .slice()
      .sort(function (a, b) {
        return a.date < b.date ? 1 : -1;
      })
      .slice(0, 12),
    suggestion: sug,
    similar: similar
  };
}

// ---- quote builder: start from a similar job, edit the routing, add material, set the margin ----
var QFILE = path.join(DIR, 'quotes.jsonl'),
  MATFILE = path.join(DIR, 'materials.json'),
  MATXFILE = path.join(DIR, 'materials-extra.json');
function qAll() {
  var m = {};
  try {
    rtxt(QFILE)
      .split('\n')
      .forEach(function (l) {
        if (!l) return;
        try {
          var j = JSON.parse(l);
          m[j.id] = j;
        } catch (e) {}
      });
  } catch (e) {}
  return m;
} // the last line of an id is its current version
var HTC = null;
function htCatalog() {
  // heat treatment procedures (heattreat.json): the cycle time is worked out here so the quote and the PCC pack agree
  if (!HTC) {
    try {
      HTC = JSON.parse(fs.readFileSync(path.join(DIR, 'heattreat.json'), 'utf8')).procedures || [];
    } catch (e) {
      HTC = [];
    }
    HTC.forEach(function (p) {
      p.rampUpH = Math.round(((p.tempC - 20) / p.rampCph) * 100) / 100;
    });
  }
  return HTC;
}
var RMC = { sig: '', v: {} };
function rateMap() {
  // machines-ref.json: parsed again only when the file changes (read-only for the callers)
  var st;
  try {
    st = fs.statSync(REFFILE);
  } catch (e) {
    return {};
  }
  var sig = st.mtimeMs + ':' + st.size;
  if (RMC.sig === sig) return RMC.v;
  var r = {};
  try {
    (JSON.parse(fs.readFileSync(REFFILE, 'utf8')).machines || []).forEach(function (m) {
      r[m.tracker || m.code] = m;
    });
  } catch (e) {}
  RMC = { sig: sig, v: r };
  return r;
}
function opsOf(j, rm) {
  var n = j.qty_made || j.qty || 1;
  return (j.ops || []).map(function (o) {
    var m = rm[o.mc] || rm[o.planned_mc] || {},
      act = (o.act_setup_h || 0) + (o.act_run_h || 0) > 0;
    var su = act ? o.act_setup_h || 0 : o.est_setup_h || 0,
      run = act && n > 0 ? ((o.act_run_h || 0) * 60) / n : (o.est_unit_h || 0) * 60;
    return {
      mc: o.mc,
      name: m.description || o.name || o.mc,
      kind: m.kind || '',
      setupH: Math.round(su * 100) / 100,
      runMin: Math.round(run * 100) / 100,
      from: act ? 'actual' : 'estimate'
    };
  });
}
function similarJobs(q) {
  pbLoad();
  try {
    legLoad();
  } catch (e) {}
  var pn = String(q.pn || '').trim(),
    key = pnKey(pn),
    rm = rateMap(),
    qs = PB.q.filter(function (x) {
      return pnKey(x.pn) === key;
    }),
    desc = String(q.desc || '') || (qs[0] && qs[0].desc) || '',
    w = words(desc),
    pre = key.slice(0, 5);
  function pack(j, score) {
    var h = 0;
    (j.ops || []).forEach(function (o) {
      h += (o.act_setup_h || 0) + (o.act_run_h || 0);
    });
    return {
      pcc: j.pcc,
      pn: j.pn,
      rev: j.rev,
      part: j.part,
      cust: j.cust,
      date: j.ordered,
      qty: j.qty_made || j.qty || 0,
      hours: Math.round(h * 10) / 10,
      score: score,
      ops: opsOf(j, rm)
    };
  }
  var same = [],
    seen = {},
    like = [];
  LEG.forEach(function (j) {
    if (key && pnKey(j.pn) === key && (j.ops || []).length) same.push(pack(j, 1));
  });
  same.sort(function (a, b) {
    return (b.hours > 0) - (a.hours > 0) || (a.date < b.date ? 1 : -1);
  }); // jobs with real timer hours first, then newest
  LEG.slice()
    .sort(function (a, b) {
      return a.ordered < b.ordered ? 1 : -1;
    })
    .forEach(function (j) {
      var k = pnKey(j.pn);
      if (!k || k === key || seen[k] || !(j.ops || []).length) return;
      var sc = jac(w, words(j.part)) + (pre.length >= 4 && k.indexOf(pre) === 0 ? 0.35 : 0);
      if (sc >= 0.3 && (j.qty_made || j.qty)) {
        seen[k] = 1;
        like.push(pack(j, sc));
      }
    });
  like.sort(function (a, b) {
    return b.score - a.score;
  });
  return {
    ok: true,
    desc: desc,
    same: same.slice(0, 6),
    like: like.slice(0, 8),
    lastQuote:
      qs.sort(function (a, b) {
        return a.date < b.date ? 1 : -1;
      })[0] || null
  };
}
function learnedMargin() {
  // shop-wide: 1 - actual cost / invoiced value, from jobs that have both
  pbLoad();
  try {
    legLoad();
  } catch (e) {}
  var rm = rateMap(),
    all = {},
    mk = [];
  LEG.forEach(function (j) {
    all[j.pcc] = j;
  });
  PB.s.forEach(function (x) {
    var j = all[x.pcc];
    if (!j || !(x.ext > 0)) return;
    var c = 0;
    (j.ops || []).forEach(function (o) {
      var m = rm[o.mc] || {},
        r = m.ratePerHour || 0;
      c += (o.act_setup_h || 0) * (m.setupRatePerHour || r) + (o.act_run_h || 0) * r;
    });
    var n = j.qty_made || j.qty || 1;
    c = (c * (x.qty || n)) / n;
    if (c > 50) mk.push(1 - c / x.ext);
  });
  var v = med(
    mk.filter(function (m) {
      return m > -0.5 && m < 0.9;
    })
  );
  return v == null ? null : Math.round(v * 100);
}
function materialsAll() {
  var a = [];
  [MATFILE, MATXFILE].forEach(function (f) {
    try {
      a = a.concat(JSON.parse(fs.readFileSync(f, 'utf8')).items || []);
    } catch (e) {}
  });
  return a;
}

// ---- standard routings by type, built from the shop's own history (real timer hours only) ----
var TPL = { m: -1, v: null };
function pct(a, p) {
  a = a.slice().sort(function (x, y) {
    return x - y;
  });
  if (!a.length) return 0;
  var i = (a.length - 1) * p,
    lo = Math.floor(i),
    hi = Math.ceil(i);
  return a[lo] + (a[hi] - a[lo]) * (i - lo);
}
function mode(a) {
  var c = {},
    b = null,
    n = 0;
  a.forEach(function (x) {
    c[x] = (c[x] || 0) + 1;
    if (c[x] > n) {
      n = c[x];
      b = x;
    }
  });
  return b;
}
function templates() {
  try {
    legLoad();
  } catch (e) {}
  if (TPL.v && TPL.m === legM) return TPL.v;
  var rm = rateMap(),
    FAM = {
      turn: 'Turned part',
      turnmill: 'Turned + milled',
      mill3: '3-axis milled',
      mill4: '4-axis milled',
      mill5: '5-axis milled',
      wire: 'Wire cut'
    },
    by = {};
  LEG.forEach(function (j) {
    var n = j.qty_made || 0;
    if (n < 1 || !(j.ops || []).length) return;
    var mach = 0,
      lat = 0,
      mil = 0,
      ax = 0,
      wir = 0;
    (j.ops || []).forEach(function (o) {
      var m = rm[o.mc] || {},
        h = (o.act_setup_h || 0) + (o.act_run_h || 0);
      if (m.kind === 'lathe') {
        lat += h;
        mach += h;
      } else if (m.kind === 'mill') {
        mil += h;
        mach += h;
        ax = Math.max(ax, m.axes || 3);
      } else if (m.kind === 'wire') {
        wir += h;
        mach += h;
      }
    });
    if (mach <= 0) return;
    var f =
      lat > 0 && mil > 0
        ? 'turnmill'
        : lat > 0
          ? 'turn'
          : wir > mach * 0.5
            ? 'wire'
            : mil > 0
              ? 'mill' + Math.min(5, Math.max(3, ax))
              : 'wire'; // any lathe + any mill op = turned + milled; lathe only = turned; wire only when there is no turning
    var seq = 0,
      rows = (j.ops || [])
        .slice()
        .sort(function (a, b) {
          return a.n - b.n;
        })
        .map(function (o, i, arr) {
          var m = rm[o.mc] || {},
            mc = m.kind === 'lathe' || m.kind === 'mill' || m.kind === 'wire';
          var key = mc ? 'M' + ++seq : o.mc;
          return {
            key: key,
            mc: o.mc,
            mach: mc,
            pos: (i + 1) / arr.length,
            su: o.act_setup_h || 0,
            run: ((o.act_run_h || 0) * 60) / n
          };
        });
    (by[f] = by[f] || []).push(rows);
  });
  var out = [];
  Object.keys(FAM).forEach(function (f) {
    var L = by[f] || [];
    if (L.length < 3) return;
    var st = {};
    L.forEach(function (rows) {
      var seen = {};
      rows.forEach(function (r) {
        if (seen[r.key]) return;
        seen[r.key] = 1;
        var s = (st[r.key] = st[r.key] || {
          key: r.key,
          mach: r.mach,
          mcs: [],
          su: [],
          run: [],
          pos: [],
          n: 0
        });
        s.n++;
        s.mcs.push(r.mc);
        s.su.push(r.su);
        s.run.push(r.run);
        s.pos.push(r.pos);
      });
    });
    var ops = Object.keys(st)
      .map(function (k) {
        return st[k];
      })
      .filter(function (s) {
        return s.n / L.length >= 0.35;
      })
      .sort(function (a, b) {
        return pct(a.pos, 0.5) - pct(b.pos, 0.5);
      })
      .slice(0, 12)
      .map(function (s) {
        var mc = mode(s.mcs),
          m = rm[mc] || {};
        var fq = Math.round((s.n / L.length) * 100);
        return {
          mc: mc,
          name: m.description || mc,
          kind: m.kind || '',
          freq: fq,
          opt: fq < 60,
          setupH: [0.25, 0.5, 0.75].map(function (p) {
            return Math.round(pct(s.su, p) * 100) / 100;
          }),
          runMin: [0.25, 0.5, 0.75].map(function (p) {
            return Math.round(pct(s.run, p) * 100) / 100;
          })
        };
      });
    out.push({ key: f, name: FAM[f], jobs: L.length, ops: ops });
  });
  TPL = { m: legM, v: out };
  return out;
}

// ---- next open PCC number: highest numeric PCC ever seen (Estitrack history, released jobs, closed ledger, this counter) + 1. Numbers are RESERVED the moment they are handed out, so two people dropping POs never get the same one.
var PCCFILE = path.join(DIR, 'pcc-counter.json');
function pccTop() {
  var top = 0;
  function see(p) {
    if (/^\d{3,7}$/.test(String(p || ''))) top = Math.max(top, +p);
  }
  try {
    legLoad();
  } catch (e) {}
  LEG.forEach(function (j) {
    see(j.pcc);
  });
  try {
    allJobs().forEach(function (j) {
      see(j.no || j.pcc);
    });
  } catch (e) {}
  try {
    CLOSED.forEach(function (v, k) {
      see(k);
    });
  } catch (e) {}
  try {
    see(JSON.parse(fs.readFileSync(PCCFILE, 'utf8')).last);
  } catch (e) {}
  return top;
}
function pccReserve(n, why) {
  var top = pccTop(),
    out = [];
  for (var i = 1; i <= n; i++) out.push(String(top + i));
  try {
    fs.writeFileSync(
      PCCFILE,
      JSON.stringify({ last: top + n, at: new Date().toISOString(), why: String(why || '').slice(0, 80) })
    );
  } catch (e) {}
  return out;
}
function libList(pn, rev) {
  var d = path.join(LIB, safe2(pn) + '__' + safe2(rev || '-'));
  try {
    return fs
      .readdirSync(d)
      .filter(function (n) {
        return !/\.part$|\.replaced-/.test(n);
      })
      .map(function (n) {
        var st = fs.statSync(path.join(d, n));
        return { name: n, size: st.size };
      });
  } catch (e) {
    return [];
  }
}
function quoteMatch(pn, wantId) {
  var key = pnKey(pn),
    qa = qAll(),
    rank = { won: 3, sent: 2, draft: 1 },
    best = null;
  Object.keys(qa).forEach(function (k) {
    var x = qa[k],
      pp =
        pnKey(x.pn) === key
          ? null
          : (x.parts || []).filter(function (p) {
              return pnKey(p.pn) === key;
            })[0];
    if (pnKey(x.pn) !== key && !pp) return;
    if (pp) x = Object.assign({}, x, pp);
    var rx = x.id === wantId ? 9 : rank[x.status] || 0,
      rb = best ? (best.id === wantId ? 9 : rank[best.status] || 0) : -1;
    if (!best || rx > rb || (rx === rb && x.saved > best.saved)) best = x;
  });
  return best;
}

// ---- legacy history from Estitrack: master.jsonl (made by tools/estitrack-import.js; append-only, never edited) -------------------
var MASTER = process.env.JOBMASTER || path.join(DIR, 'master.jsonl'),
  LEG = [],
  legM = -1,
  legNeed = true;
function legLoad() {
  // re-read master.jsonl whenever the file changed; returns true when it did
  var m = 0;
  try {
    m = fs.statSync(MASTER).mtimeMs;
  } catch (e) {
    if (legM === 0) return false;
    LEG = [];
    legM = 0;
    return false;
  }
  if (m === legM) return false;
  legM = m;
  legNeed = true;
  LEG = [];
  fs.readFileSync(MASTER, 'utf8')
    .split('\n')
    .forEach(function (l) {
      if (!l) return;
      try {
        var j = cz(JSON.parse(l));
        if (j.t === 'legacy_pcc') LEG.push(j);
      } catch (e) {}
    });
  return true;
}
function legSync(only) {
  // legacy PCCs go into part history; a PCC that has floor events is never overwritten
  if (!CAT.ok()) return;
  var changed = false;
  try {
    changed = legLoad();
  } catch (e) {
    console.log('Legacy history:', e.message);
    return;
  }
  if (!LEG.length) return;
  if (!only && !legNeed) return;
  if (!only) legNeed = false;
  try {
    var n = CAT.legacyIngest(LEG, only);
    if (n && !only) console.log('Legacy history : ' + n + ' Estitrack orders added to part history');
  } catch (e) {
    console.log('Legacy history error:', e.message);
  }
}
var PILOT_DAYS = 92;
function daysAgo(n) {
  return new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
}
function legPilot(days) {
  // who is on the floor from the Estitrack pilot, and who could still be released
  legLoad();
  var act = {},
    tot = 0,
    touched = 0,
    back = {};
  CACHE.byPcc.forEach(function (a, pcc) {
    var rel = null,
      wd = false,
      other = 0;
    a.forEach(function (e) {
      if (e.type === 'job_release') {
        rel = e;
        wd = false;
      } else if (e.type === 'job_withdraw') wd = true;
      else other++;
    });
    if (rel && rel.d && rel.d.job && rel.d.job.legacy) {
      if (!wd) {
        act[pcc] = other;
        tot++;
        if (other) touched++;
      } else if (!other) back[pcc] = 1;
    }
  });
  var cut = new Date(Date.now() - PILOT_DAYS * 864e5).toISOString().slice(0, 10),
    nOpen = 0,
    nClosed = 0,
    nOldOpen = 0;
  // OPEN Estitrack orders stay open: every order Estitrack still has open (status not C) can be released to the floor, however old. CLOSED orders (C) are part history only and are never offered.
  var cand = LEG.filter(function (r) {
    var closed = r.status === 'C';
    if (closed) nClosed++;
    else {
      nOpen++;
      if (r.ordered < cut) nOldOpen++;
    }
    return (
      !closed &&
      r.status !== 'V' &&
      (!CACHE.byPcc.has(String(r.pcc)) || back[String(r.pcc)]) &&
      (!days || legLastAct(r) >= daysAgo(days)) &&
      legRemaining(r) > 0 &&
      r.qty >= 1 &&
      (+r.qty_made || 0) < r.qty &&
      (r.ops || []).some(function (o) {
        return /^(M\d\d|L\d\d|WC\d\d)$/.test(o.planned_mc);
      })
    );
  });
  return {
    act: act,
    active: tot,
    touched: touched,
    cand: cand,
    days: days || 0,
    cut: cut,
    records: LEG.length,
    open: nOpen,
    closed: nClosed,
    oldOpen: nOldOpen
  };
}
// Hours still to do on one Estitrack operation: planned (setup + per-piece x quantity) minus what was already booked on it. null = the operation is finished.
function legOpHours(o, qty) {
  var planned = (+o.est_setup_h || 0) + (+o.est_unit_h || 0) * qty,
    booked = (+o.act_setup_h || 0) + (+o.act_run_h || 0);
  if (qty > 0 && (+o.good || 0) >= qty) return null;
  var left = Math.round((planned - booked) * 100) / 100;
  return left > 0.1 ? left : 0.1;
}
function legRemaining(r) {
  var t = 0;
  (r.ops || []).forEach(function (o) {
    if (!/^(M\d\d|L\d\d|WC\d\d)$/.test(o.planned_mc)) return;
    var h = legOpHours(o, r.qty);
    if (h !== null) t += h;
  });
  return Math.round(t * 10) / 10;
}
function legLastAct(r) {
  // the last day anything happened on the order: the latest booking on any operation, else the order date
  var d = r.ordered || '';
  (r.ops || []).forEach(function (o) {
    if (o.last && o.last > d) d = o.last;
  });
  return d;
}
function legJob(r, dueOver) {
  // an Estitrack order as the order desk would have released it (floor machines only)
  var WC = { M: 'Mill', L: 'Lathe', W: 'Wire' },
    ml = machineList(),
    route = [];
  (r.ops || []).forEach(function (o) {
    var wc = WC[String(o.planned_mc || '').charAt(0)];
    if (!wc || !/^(M\d\d|L\d\d|WC\d\d)$/.test(o.planned_mc)) return;
    var h = legOpHours(o, r.qty);
    if (h === null) return; // this operation is finished in Estitrack: nothing left to schedule
    route.push({
      n: o.n,
      wc: wc,
      mc: (ml[wc] || []).indexOf(o.planned_mc) > -1 ? o.planned_mc : '',
      name: wc + ' operation',
      h: h > 0 ? h : 0.1,
      cam: +o.est_unit_h > 0 ? Math.round(+o.est_unit_h * 6000) / 100 : undefined
    });
  });
  var due =
    dueOver ||
    r.required ||
    new Date(new Date(r.ordered + 'T12:00:00').getTime() + 14 * 864e5).toISOString().slice(0, 10);
  var c = cleanJob({
    pcc: r.pcc,
    po: r.po,
    cust: r.cust,
    pn: r.pn,
    part: r.part,
    qty: r.qty,
    rev: r.rev === '-' ? '' : r.rev,
    dueDate: due,
    route: route
  });
  if (c.err) return c;
  c.job.legacy = 1;
  return c;
}
// ---- FILE VAULT (vault.js) + MASTER LOG writer ------------------------------------------------------------------------------------------
// vault/ is the one permanent copy of every file a part needs again (customer drawing, FO drawing, BOM, heat-treatment logs, customer model, 3D models, videos), named by hash and listed in vault/manifest.jsonl,
// so a repeat order pulls everything from this server. The sweep runs at start-up and every hour; files are HARD-LINKED (same disk blocks), so there are no extra copies on this server.
var VAULTDIR = process.env.JOBVAULT || path.join(DIR, 'vault'),
  VAULT = require('./vault')({ dir: VAULTDIR }),
  vaultBusy = false,
  vaultLast = null;
function vaultResolve(f, kind) {
  var base = path.basename(f),
    rel = path.relative(UPD, f).split(path.sep),
    pm = null,
    pc = CAT.ok() ? CAT.pccMap() : {},
    jobs = {};
  allJobs().forEach(function (j) {
    jobs[String(j.no)] = { pn: j.pn, rev: j.rev || '' };
  });
  LEG.forEach(function (r) {
    if (!jobs[String(r.pcc)]) jobs[String(r.pcc)] = { pn: r.pn, rev: r.rev === '-' ? '' : r.rev };
  });
  function ofPcc(p) {
    var j = jobs[String(p)] || pc[String(p)] || null;
    return j ? { pn: j.pn, rev: j.rev === '-' ? '' : j.rev, pcc: String(p) } : { pcc: String(p) };
  }
  if (kind === 'drawing') {
    var pcc = base.replace(/\.pdf$/i, ''),
      nm = '';
    try {
      nm = fs.readFileSync(path.join(UPD, 'drawings', pcc + '.name'), 'utf8').trim();
    } catch (e) {}
    return Object.assign({ kind: 'drawing', name: nm || base }, ofPcc(pcc));
  }
  if (kind === 'ballooned') {
    var bm = ballooned().filter(function (b) {
      return b.file === base;
    })[0];
    return Object.assign({ kind: 'ballooned', name: (bm && bm.name) || base }, bm ? ofPcc(bm.pcc) : {});
  }
  if (kind === 'htlog') {
    var h2 = base.indexOf('__');
    return Object.assign(
      { kind: 'htlog', name: h2 > 0 ? base.slice(h2 + 2) : base },
      h2 > 0 ? ofPcc(base.slice(0, h2)) : {}
    );
  }
  if (kind === 'bom') {
    var i2 = base.indexOf('__');
    return Object.assign(
      { kind: 'bom', name: i2 > 0 ? base.slice(i2 + 2) : base },
      i2 > 0 ? ofPcc(base.slice(0, i2)) : {}
    );
  }
  if (kind === 'model' || kind === 'video') {
    // models/ and videos/: PN_REV[_OPn].ext
    var m = /^(.*?)(?:_OP([A-Za-z0-9.-]+))?\.(stl|mp4|webm|m4v)$/i.exec(base),
      key = m ? m[1] : base,
      hit = SAFEMAP()[key];
    var o = hit
      ? { pn: hit.pn, rev: hit.rev }
      : { pn: key.replace(/_[^_]*$/, ''), rev: (key.match(/_([^_]*)$/) || [])[1] || '' };
    o.kind = kind === 'model' ? 'stl' : 'video';
    o.name = base;
    if (m && m[2]) o.op = m[2];
    return o;
  }
  if (kind === 'library') {
    var parts = rel.slice(rel.indexOf('library') + 1);
    var d = (parts[0] || '').split('__');
    return { kind: 'customer-model', pn: d[0] || '', rev: d[1] === '-' ? '' : d[1] || '', name: base };
  }
  if (kind === 'quote-drawing') {
    var qid = base.replace(/\.pdf$/i, ''),
      qa = qAll(),
      hit2 = null;
    Object.keys(qa).forEach(function (k) {
      var x = qa[k];
      [x].concat(x.parts || []).forEach(function (p) {
        if (p && p.draw && p.draw.file === qid)
          hit2 = { pn: p.pn || x.pn || '', rev: p.rev || x.rev || '', name: (p.draw && p.draw.name) || base };
      });
    });
    return Object.assign({ kind: 'quote-drawing', name: base }, hit2 || {});
  }
  return { kind: kind, name: base };
}
var SAFEM = null,
  SAFEMt = 0;
function SAFEMAP() {
  if (SAFEM && Date.now() - SAFEMt < 600000) return SAFEM;
  var m = {};
  function add(pn, rev) {
    if (pn) m[safe(pn) + '_' + safe(rev || '')] = { pn: pn, rev: rev || '' };
  }
  allJobs().forEach(function (j) {
    add(j.pn, j.rev);
  });
  LEG.forEach(function (r) {
    add(r.pn, r.rev === '-' ? '' : r.rev);
  });
  try {
    Object.keys(CAT.pccMap()).forEach(function (k) {});
  } catch (e) {}
  SAFEM = m;
  SAFEMt = Date.now();
  return m;
}
function vaultSweep(cb) {
  if (vaultBusy) return cb && cb(null);
  vaultBusy = true;
  try {
    legLoad();
  } catch (e) {}
  VAULT.sweep(
    [
      { dir: path.join(UPD, 'drawings'), kind: 'drawing' },
      { dir: path.join(UPD, 'ballooned'), kind: 'ballooned' },
      { dir: path.join(UPD, 'boms'), kind: 'bom' },
      { dir: path.join(UPD, 'htlogs'), kind: 'htlog' },
      { dir: MODELS, kind: 'model' },
      { dir: VIDS, kind: 'video' },
      { dir: LIB, kind: 'library', deep: true },
      { dir: path.join(UPD, 'quote-pdf'), kind: 'quote-drawing' }
    ],
    vaultResolve,
    function (r) {
      vaultBusy = false;
      vaultLast = Object.assign({ at: Date.now() }, r);
      if (r.added || r.linked)
        console.log(
          'File vault     : ' +
            r.added +
            ' new files stored, ' +
            r.linked +
            ' linked to parts (' +
            VAULT.stats().files +
            ' files in all)'
        );
      cb && cb(r);
    }
  );
}
// MASTER LOG: what the shop KNOWS (as opposed to what happened on the floor). Append-only master.jsonl, the same file the Estitrack import wrote; new record types:
//   setup_note  {pn, rev, op, text, by, at}      programmer's setup note for a part revision (and operation)
//   part_info   {pn, customer, material, drawing_no, note}    corrections of part facts: the latest line per part wins
// A correction is a new line that supersedes the old one; nothing is edited or deleted.
function masterAppend(rec) {
  rec.at = rec.at || Date.now();
  fs.appendFileSync(MASTER, JSON.stringify(rec) + '\n');
  legM = -1;
  return rec;
}
var MKN = { m: -1, notes: [], info: {} };
function masterKnow() {
  // setup notes and part facts from master.jsonl, re-read when the file changes
  var st;
  try {
    st = fs.statSync(MASTER);
  } catch (e) {
    return MKN;
  }
  if (st.mtimeMs === MKN.m) return MKN;
  var notes = [],
    info = {};
  fs.readFileSync(MASTER, 'utf8')
    .split('\n')
    .forEach(function (l) {
      if (!l || l.indexOf('"t":"legacy_pcc"') > -1 || l.indexOf('"t":"quote"') > -1) return;
      try {
        var j = JSON.parse(l);
        if (j.t === 'setup_note') notes.push(j);
        else if (j.t === 'part_info') info[CAT.key(j.pn)] = j;
      } catch (e) {}
    });
  MKN = { m: st.mtimeMs, notes: notes, info: info };
  return MKN;
}
var backupStat = null;
function backupTick() {
  // one copy of the log per day, 14 days of dailies kept, then the 1st of every month forever. Set JOBBACKUP to a folder on ANOTHER drive.
  try {
    fs.mkdirSync(BACKUPS, { recursive: true });
    var day = stamp(Date.now()).slice(0, 10);
    if (fs.existsSync(LOG)) {
      var bf = path.join(BACKUPS, 'events-' + day + '.jsonl');
      fs.copyFileSync(LOG, bf);
      var st = { at: Date.now(), day: day, ok: true, lines: 0, last: 0, why: '', dir: BACKUPS },
        prevS = 0; // check the copy that was just made: every line must read and seq must rise
      fs.readFileSync(bf, 'utf8')
        .split('\n')
        .forEach(function (l, i) {
          if (!l) return;
          try {
            var e = cz(JSON.parse(l));
            if (typeof e.seq === 'number') {
              if (e.seq <= prevS) {
                st.ok = false;
                st.why = st.why || 'seq goes backwards at line ' + (i + 1);
              }
              prevS = e.seq;
            }
            st.lines++;
          } catch (x) {
            st.ok = false;
            st.why = st.why || 'unreadable line ' + (i + 1);
          }
        });
      st.last = prevS;
      if (st.last !== CACHE.last && st.ok && CACHE.last - st.last > 50) {
        st.ok = false;
        st.why = 'backup is behind the live log';
      }
      backupStat = st;
      fs.writeFileSync(path.join(BACKUPS, 'backup-status.json'), JSON.stringify(st));
      if (!st.ok) console.log('BACKUP CHECK FAILED:', st.why);
    }
    if (fs.existsSync(DEVFILE)) fs.copyFileSync(DEVFILE, path.join(BACKUPS, 'devices-' + day + '.json'));
    try {
      // the archive and station list are copied too (only files that changed in size)
      var ad = path.join(BACKUPS, 'archive');
      fs.mkdirSync(ad, { recursive: true });
      if (fs.existsSync(ARCH))
        fs.readdirSync(ARCH).forEach(function (n) {
          var src = path.join(ARCH, n),
            dst = path.join(ad, n);
          if (!fs.existsSync(dst) || fs.statSync(dst).size !== fs.statSync(src).size)
            fs.copyFileSync(src, dst);
        });
      if (fs.existsSync(STAFILE)) fs.copyFileSync(STAFILE, path.join(BACKUPS, 'stations-' + day + '.json'));
      if (fs.existsSync(NAMEFILE))
        fs.copyFileSync(NAMEFILE, path.join(BACKUPS, 'machine-names-' + day + '.json'));
      if (fs.existsSync(POFILE)) fs.copyFileSync(POFILE, path.join(BACKUPS, 'po-colours-' + day + '.json'));
      if (fs.existsSync(CAMFILE))
        fs.copyFileSync(CAMFILE, path.join(BACKUPS, 'cam-factors-' + day + '.json'));
      var svf = process.env.JOBSAVER || path.join(DIR, 'saver-content.json');
      if (fs.existsSync(svf)) fs.copyFileSync(svf, path.join(BACKUPS, 'saver-content-' + day + '.json'));
      var dvf = process.env.JOBDELIV || path.join(DIR, 'deliveries.jsonl');
      if (fs.existsSync(dvf)) fs.copyFileSync(dvf, path.join(BACKUPS, 'deliveries-' + day + '.jsonl'));
      if (fs.existsSync(QFILE)) fs.copyFileSync(QFILE, path.join(BACKUPS, 'quotes-' + day + '.jsonl')); // quotations (only exists once a quote is saved)
      var pkf = process.env.JOBPACK || path.join(DIR, 'packdata.jsonl');
      if (fs.existsSync(pkf)) fs.copyFileSync(pkf, path.join(BACKUPS, 'packdata-' + day + '.jsonl')); // saved job-pack edits
    } catch (e) {}
    try {
      // the master log (Estitrack history, setup notes) and the file vault: the manifest every day, vault files once (they never change: named by hash)
      if (fs.existsSync(MASTER)) {
        var mb = path.join(BACKUPS, 'master-' + day + '.jsonl');
        fs.copyFileSync(MASTER, mb);
      }
      if (fs.existsSync(VAULT.manifest))
        fs.copyFileSync(VAULT.manifest, path.join(BACKUPS, 'vault-manifest-' + day + '.jsonl'));
      var vb = path.join(BACKUPS, 'vault');
      if (fs.existsSync(VAULTDIR))
        fs.readdirSync(VAULTDIR).forEach(function (h2) {
          var sd = path.join(VAULTDIR, h2);
          if (!/^[0-9a-f]{2}$/.test(h2) || !fs.statSync(sd).isDirectory()) return;
          var dd = path.join(vb, h2);
          fs.mkdirSync(dd, { recursive: true });
          fs.readdirSync(sd).forEach(function (n) {
            if (/\.tmp$/.test(n)) return;
            var dst = path.join(dd, n);
            if (!fs.existsSync(dst)) fs.copyFileSync(path.join(sd, n), dst);
          });
        });
    } catch (e) {
      console.log('Vault backup problem:', e.message);
    }
    try {
      // models, videos and uploaded drawings/BOMs: copied once, re-copied only when the size changes (page pictures are skipped, they are rebuilt from the PDF)
      var fb = path.join(BACKUPS, 'files');
      var mirror = function (src, dst, flat) {
        if (!fs.existsSync(src)) return;
        fs.mkdirSync(dst, { recursive: true });
        fs.readdirSync(src).forEach(function (n) {
          var x = path.join(src, n),
            y = path.join(dst, n),
            st = fs.statSync(x);
          if (st.isDirectory()) {
            if (!flat && n.charAt(0) !== '_') mirror(x, y, n === 'drawings');
          } else if (!/\.original-/.test(n) && (!fs.existsSync(y) || fs.statSync(y).size !== st.size))
            fs.copyFileSync(x, y);
        });
      };
      mirror(MODELS, path.join(fb, 'models'));
      mirror(VIDS, path.join(fb, 'videos'));
      mirror(UPD, path.join(fb, 'uploads'));
      mirror(path.join(DIR, 'saver'), path.join(fb, 'saver'));
    } catch (e) {
      console.log('File backup problem:', e.message);
    }
    var cutT = Date.now() - 14 * 864e5;
    fs.readdirSync(BACKUPS).forEach(function (n) {
      if (
        /^events-before-close-/.test(n) &&
        fs.statSync(path.join(BACKUPS, n)).mtimeMs < Date.now() - 30 * 864e5
      )
        fs.unlinkSync(path.join(BACKUPS, n));
    });
    fs.readdirSync(BACKUPS).forEach(function (n) {
      var m =
        /^(?:events|devices|quotes|packdata|saver-content|deliveries|master|vault-manifest)-(\d{4})-(\d{2})-(\d{2})\.(?:jsonl|json)$/.exec(
          n
        );
      if (m && m[3] !== '01' && new Date(m[1] + '-' + m[2] + '-' + m[3]).getTime() < cutT)
        fs.unlinkSync(path.join(BACKUPS, n));
    });
  } catch (e) {
    console.log('Backup problem:', e.message);
  }
}
// ---- export files (CSV opens in Excel; the final Estitrack format is still to be confirmed) ----
function csvCell(v) {
  if (v == null) return '';
  if (typeof v === 'number') return String(v);
  v = String(v);
  if (/^[=+@]/.test(v)) v = "'" + v;
  return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}
function toCsv(cols, rows) {
  return (
    '﻿' +
    [
      cols
        .map(function (c) {
          return csvCell(c[0]);
        })
        .join(',')
    ]
      .concat(
        rows.map(function (r) {
          return cols
            .map(function (c) {
              return csvCell(c[1](r));
            })
            .join(',');
        })
      )
      .join('\r\n') +
    '\r\n'
  );
}
function hrs(ms) {
  return Math.round((ms || 0) / 36000) / 100;
}
function tm(ms) {
  return ms ? stamp(ms) : '';
}
var JOBCOLS = [
  [
    'PO',
    function (r) {
      return r.po;
    }
  ],
  [
    'PCC',
    function (r) {
      return r.pcc;
    }
  ],
  [
    'Customer',
    function (r) {
      return r.customer;
    }
  ],
  [
    'Part number',
    function (r) {
      return r.part_no;
    }
  ],
  [
    'Rev',
    function (r) {
      return r.rev;
    }
  ],
  [
    'Description',
    function (r) {
      return r.description;
    }
  ]
];
function exportRows(kind, f) {
  if (kind === 'ops')
    return {
      cols: JOBCOLS.concat([
        [
          'Qty',
          function (r) {
            return r.qty;
          }
        ],
        [
          'Op',
          function (r) {
            return r.op_no;
          }
        ],
        [
          'Operation',
          function (r) {
            return r.op_name;
          }
        ],
        [
          'Machine',
          function (r) {
            return r.machine;
          }
        ],
        [
          'Planned hours',
          function (r) {
            return r.planned_h;
          }
        ],
        [
          'Setup hours',
          function (r) {
            return hrs(r.setup_ms);
          }
        ],
        [
          'First article hours',
          function (r) {
            return hrs(r.fa_ms);
          }
        ],
        [
          'Run hours',
          function (r) {
            return hrs(r.run_ms);
          }
        ],
        [
          'Total hours',
          function (r) {
            return hrs(r.setup_ms + r.fa_ms + r.run_ms);
          }
        ],
        [
          'Total hh:mm:ss',
          function (r) {
            return hms(r.setup_ms + r.fa_ms + r.run_ms);
          }
        ],
        [
          'Break hours',
          function (r) {
            return hrs(r.break_ms);
          }
        ],
        [
          'Parts good',
          function (r) {
            return r.good;
          }
        ],
        [
          'Scrap',
          function (r) {
            return r.scrap;
          }
        ],
        [
          'Operators',
          function (r) {
            return r.people;
          }
        ],
        [
          'First activity',
          function (r) {
            return tm(r.started_at);
          }
        ],
        [
          'Last activity',
          function (r) {
            return tm(r.ended_at);
          }
        ],
        [
          'PCC status',
          function (r) {
            return r.status;
          }
        ]
      ]),
      rows: CAT.exp('ops', f)
    };
  if (kind === 'segs')
    return {
      cols: JOBCOLS.concat([
        [
          'Op',
          function (r) {
            return r.op_no == null ? '' : r.op_no;
          }
        ],
        [
          'Machine',
          function (r) {
            return r.machine;
          }
        ],
        [
          'Work',
          function (r) {
            return r.kind === 'running' ? 'run' : r.kind === 'fa' ? 'first article' : r.kind;
          }
        ],
        [
          'Operator',
          function (r) {
            return r.who;
          }
        ],
        [
          'Start',
          function (r) {
            return tm(r.start_at);
          }
        ],
        [
          'End',
          function (r) {
            return tm(r.end_at);
          }
        ],
        [
          'Minutes',
          function (r) {
            return Math.round(r.ms / 600) / 100;
          }
        ],
        [
          'Hours',
          function (r) {
            return hrs(r.ms);
          }
        ]
      ]),
      rows: CAT.exp('segs', f)
    };
  if (kind === 'serials')
    return {
      cols: JOBCOLS.concat([
        [
          'Serial number',
          function (r) {
            return r.sn;
          }
        ],
        [
          'Op',
          function (r) {
            return r.op_no;
          }
        ],
        [
          'Machine',
          function (r) {
            return r.machine;
          }
        ],
        [
          'Made by',
          function (r) {
            return r.who;
          }
        ],
        [
          'When',
          function (r) {
            return tm(r.at);
          }
        ],
        [
          'Outcome',
          function (r) {
            return r.outcome === 'scrap' ? 'SCRAP' : 'made';
          }
        ]
      ]),
      rows: CAT.exp('serials', f)
    };
  if (kind === 'trace') {
    // one row per serial number, one column per operation: who made it where
    var raw = CAT.exp('trace', f),
      opsSeen = {},
      map = {},
      order = [];
    raw.forEach(function (r) {
      var k = r.pcc + '|' + r.sn,
        o = map[k];
      if (!o) {
        o = map[k] = {
          po: r.po,
          pcc: r.pcc,
          customer: r.customer,
          part_no: r.part_no,
          rev: r.rev,
          description: r.description,
          sn: r.sn,
          by: {},
          scrap: ''
        };
        order.push(k);
      }
      opsSeen[r.op_no] = r.machine;
      if (r.outcome === 'scrap') o.scrap = 'OP' + r.op_no + ' ' + r.who + ' ' + tm(r.at);
      else o.by[r.op_no] = r.who + ' (' + r.machine + ')';
    });
    var ops = Object.keys(opsSeen)
      .map(Number)
      .sort(function (a, b) {
        return a - b;
      });
    return {
      cols: JOBCOLS.concat([
        [
          'Serial number',
          function (r) {
            return r.sn;
          }
        ]
      ])
        .concat(
          ops.map(function (n) {
            return [
              'OP' + n + ' made by',
              function (r) {
                return r.by[n] || '';
              }
            ];
          })
        )
        .concat([
          [
            'Scrapped',
            function (r) {
              return r.scrap;
            }
          ]
        ]),
      rows: order.map(function (k) {
        return map[k];
      })
    };
  }
  return null;
}
function dayMs(s, endOfDay) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return 0;
  var t = new Date(s + 'T00:00:00').getTime();
  return isNaN(t) ? 0 : t + (endOfDay ? 864e5 : 0);
}
function since(after, st) {
  // events with seq > after (the list is in seq order); st = only that station's events (own index, so an idle tablet's poll costs nothing)
  var a = st ? (readAll(), CACHE.bySt.get(st) || []) : readAll(),
    lo = 0,
    hi = a.length;
  while (lo < hi) {
    var m = (lo + hi) >> 1;
    if (a[m].seq > after) hi = m;
    else lo = m + 1;
  }
  return a.slice(lo);
}
function appendEvent(o) {
  // the ONLY way a line is added to the live log
  readAll();
  o.seq = CACHE.last + 1;
  fs.appendFileSync(LOG, JSON.stringify(o) + '\n');
  readAll();
  return o;
}
var THRFILE = path.join(DIR, 'thresholds.json'); // alert limits (Monitor can change them): programmer check after a long first article, cycle time over the CAM time
function THR() {
  var d = { faMin: 60, cycPct: 25, cycN: 3 },
    j = {};
  try {
    j = JSON.parse(fs.readFileSync(THRFILE, 'utf8'));
  } catch (e) {}
  return {
    faMin: +j.faMin > 0 ? +j.faMin : d.faMin,
    cycPct: +j.cycPct >= 0 && j.cycPct !== undefined && j.cycPct !== '' ? +j.cycPct : d.cycPct,
    cycN: +j.cycN > 0 ? +j.cycN : d.cycN
  };
}
function camMsFor(pcc, op) {
  var n = +String(op || '').replace(/\D/g, ''),
    r = null;
  allJobs().forEach(function (j) {
    if (j.no === pcc)
      (j.route || []).forEach(function (x) {
        if (+x.n === n) r = x;
      });
  });
  return r && +r.cam > 0 ? r.cam * 60000 : 0;
}
function readBody(req, res, cb) {
  var b = '';
  req.on('data', function (c) {
    b += c;
    if (b.length > 2e5) req.destroy();
  });
  req.on('end', function () {
    var j;
    try {
      j = JSON.parse(b || '{}');
    } catch (x) {
      return send(res, 400, '{"ok":false,"err":"Bad request"}');
    }
    try {
      cb(j);
    } catch (x) {
      console.log('request error:', x.stack || x.message);
      send(res, 500, JSON.stringify({ ok: false, err: x.message }));
    }
  });
}
// ---- closing off: ONLY OPEN WORK lives in the live log (events.jsonl) ------------------------------------
// A PCC is closed by management once QC finals, the documents and the pack are done. Closing moves every event of that PCC
// into archive/events-<year>.jsonl (kept for ever, plain text) and it lives on in part history (catalog.db).
// archive/closed-pccs.jsonl is the ledger of what was closed, when, by whom and in which file.
var ARCH = process.env.JOBARCHIVE || path.join(DIR, 'archive'),
  LEDGER = path.join(ARCH, 'closed-pccs.jsonl'),
  CLOSED = new Map(),
  STAFILE = process.env.JOBSTATIONS || path.join(DIR, 'stations.json');
function loadLedger() {
  CLOSED = new Map();
  try {
    fs.readFileSync(LEDGER, 'utf8')
      .split('\n')
      .forEach(function (l) {
        if (!l.trim()) return;
        try {
          var r = JSON.parse(l);
          if (r.op === 'reopen') CLOSED.delete(r.pcc);
          else CLOSED.set(r.pcc, r);
        } catch (e) {}
      });
  } catch (e) {}
}
function ledger(o) {
  fs.mkdirSync(ARCH, { recursive: true });
  fs.appendFileSync(LEDGER, JSON.stringify(o) + '\n');
}
// which routing is the DEFAULT and which the ALTERNATE for a part revision: a plain-text log, newest line wins (kept for ever, next to the archive)
var ROUTEPREF = path.join(ARCH, 'routing-prefs.jsonl');
function routePref(pn, rev) {
  var pk = CAT.key(pn),
    rk = CAT.revKey(rev || ''),
    o = { labels: {} },
    any = !rev;
  try {
    fs.readFileSync(ROUTEPREF, 'utf8')
      .split('\n')
      .forEach(function (l) {
        if (!l.trim()) return;
        var e;
        try {
          e = JSON.parse(l);
        } catch (x) {
          return;
        }
        if (e.pk !== pk || (!any && e.rk !== rk)) return;
        if (e.role === 'label') o.labels[e.sig] = e.label;
        else if (e.role === 'clear') {
          if (o.default === e.sig) delete o.default;
          if (o.alt === e.sig) delete o.alt;
        } else {
          if (e.role === 'default') {
            if (o.alt === e.sig) delete o.alt;
            o.default = e.sig;
          } else {
            if (o.default === e.sig) delete o.default;
            o.alt = e.sig;
          }
          if (e.label) o.labels[e.sig] = e.label;
        }
      });
  } catch (e) {}
  return o;
}
var NONPCC_DAYS = 90; // events that belong to no PCC (shift start/end, breaks, tablet changes) are archived after 90 days
function compact(pccs) {
  // pccs: Set of PCC numbers that were just closed. Returns how many events left the live log.
  readAll();
  var now = Date.now(),
    cut = now - NONPCC_DAYS * 864e5,
    out = [],
    keep = [],
    year = new Date(now).getFullYear(),
    file = 'events-' + year + '.jsonl';
  CACHE.ev.forEach(function (e) {
    if (e.pcc ? pccs.has(e.pcc) : e.serverTime < cut && e.type !== 'device_set' && e.type !== 'badge_set')
      out.push(e);
    else keep.push(e);
  });
  if (!out.length) return { n: 0, file: file };
  fs.mkdirSync(ARCH, { recursive: true });
  fs.appendFileSync(
    path.join(ARCH, file),
    out
      .map(function (e) {
        return JSON.stringify(e);
      })
      .join('\n') + '\n'
  ); // 1. the archive is written first
  try {
    fs.mkdirSync(BACKUPS, { recursive: true });
    fs.copyFileSync(
      LOG,
      path.join(BACKUPS, 'events-before-close-' + stamp(now).replace(/[: ]/g, '-') + '.jsonl')
    );
  } catch (e) {} // 2. a safety copy of the whole log as it was
  var tmp = LOG + '.tmp';
  fs.writeFileSync(
    tmp,
    keep
      .map(function (e) {
        return JSON.stringify(e);
      })
      .join('\n') + (keep.length ? '\n' : '')
  ); // 3. the new, smaller live log
  fs.writeFileSync(META, JSON.stringify({ last: CACHE.last })); //    seq numbers are never reused
  fs.renameSync(tmp, LOG);
  CACHE = freshCache();
  readAll();
  catSeq = CACHE.ev.length;
  jobsCache.t = 0;
  return { n: out.length, file: file };
}
function closeState(pcc) {
  var st = { finals: null, docs: null, pack: null };
  (CACHE.byPcc.get(pcc) || []).forEach(function (e) {
    var d = e.d || {},
      w = { at: e.serverTime, by: e.byName || '' };
    if (e.type === 'qc_release' && d.kind === 'finals') st.finals = w;
    else if (e.type === 'docs_set') st.docs = d.on ? w : null;
    else if (e.type === 'pack_set') st.pack = d.on ? w : null;
  });
  st.ready = !!(st.finals && st.docs && st.pack);
  return st;
}
function closeoutList() {
  readAll();
  var pos = {},
    order = [];
  CACHE.byPcc.forEach(function (evs, pcc) {
    if (
      CLOSED.has(pcc) ||
      !evs.some(function (e) {
        return e.type === 'job_release';
      })
    )
      return;
    var job = jobOf(pcc, evs),
      x = CAT.extract(pcc, evs, job, eff),
      st = closeState(pcc);
    var o = pos[job.po || '(no PO)'];
    if (!o) {
      o = pos[job.po || '(no PO)'] = { po: job.po || '(no PO)', cust: job.cust || '', pccs: [] };
      order.push(o.po);
    }
    o.pccs.push({
      pcc: pcc,
      pn: job.pn,
      rev: job.rev,
      part: job.part,
      qty: job.qty,
      test: /^TEST-/i.test(pcc) || job.po === 'TEST',
      status: x.status,
      good: x.good,
      scrap: x.scrap,
      hours: Math.round(x.actual_ms / 36000) / 100,
      planned: x.planned_h,
      released_at: x.released_at,
      last_at: x.last_at,
      finals: st.finals,
      docs: st.docs,
      pack: st.pack,
      ready: st.ready
    });
  });
  order.sort(function (a, b) {
    return String(a).localeCompare(String(b), undefined, { numeric: true });
  });
  var recent = [];
  CLOSED.forEach(function (r) {
    recent.push(r);
  });
  recent.sort(function (a, b) {
    return b.at - a.at;
  });
  return {
    pos: order.map(function (k) {
      pos[k].pccs.sort(function (a, b) {
        return String(a.pcc).localeCompare(String(b.pcc), undefined, { numeric: true });
      });
      return pos[k];
    }),
    recent: recent.slice(0, 15),
    live: CACHE.ev.length
  };
}
function closePccs(list, by, force, reason, station) {
  if (!CAT.ok())
    return {
      closed: [],
      failed: list.map(function (p) {
        return {
          pcc: p,
          err: 'Part history is not running, so nothing can be closed yet (it would drop out of sight).'
        };
      })
    };
  readAll();
  var ok = [],
    failed = [];
  list.forEach(function (pcc) {
    var evs = CACHE.byPcc.get(pcc);
    if (!evs || !evs.length) return failed.push({ pcc: pcc, err: 'Not on the floor (already closed?)' });
    var st = closeState(pcc),
      test = /^TEST-/i.test(pcc);
    if (!st.ready && !force && !test)
      return failed.push({
        pcc: pcc,
        err:
          'Missing: ' +
          [!st.finals && 'QC finals', !st.docs && 'documents checked', !st.pack && 'pack complete']
            .filter(Boolean)
            .join(', ')
      });
    ok.push(pcc);
  });
  if (!ok.length) return { closed: [], failed: failed };
  ok.forEach(function (pcc) {
    var j = jobOf(pcc, CACHE.byPcc.get(pcc)),
      fo = !closeState(pcc).ready;
    appendEvent({
      eid: 'cl-' + Date.now() + '-' + pcc,
      type: 'pcc_closed',
      station: station,
      pcc: pcc,
      pn: j ? j.pn : '',
      rev: j ? j.rev : '',
      opNo: null,
      byName: by,
      d: { force: !!(force && fo), reason: reason || '' },
      serverTime: Date.now(),
      lateBy: 0
    });
  });
  catSync(); // part history now holds the finished PCC, with its closed status
  var po = {};
  ok.forEach(function (p) {
    var j = jobOf(p, CACHE.byPcc.get(p));
    po[p] = j ? j.po : '';
  });
  var r = compact(new Set(ok));
  ok.forEach(function (p) {
    ledger({ op: 'close', pcc: p, po: po[p], at: Date.now(), by: by, file: r.file });
  });
  loadLedger();
  return { closed: ok, failed: failed, moved: r.n };
}
function reopenPcc(pcc, by, station) {
  var led = CLOSED.get(pcc);
  if (!led) return { err: 'That PCC is not closed.' };
  var evs = [];
  try {
    fs.readFileSync(path.join(ARCH, led.file), 'utf8')
      .split('\n')
      .forEach(function (l) {
        if (!l.trim()) return;
        try {
          var e = cz(JSON.parse(l));
          if (e.pcc === pcc) evs.push(e);
        } catch (x) {}
      });
  } catch (e) {
    return { err: 'The archive file ' + led.file + ' could not be read.' };
  }
  if (!evs.length) return { err: 'No archived events were found for ' + pcc + '.' };
  var seen = {};
  evs.forEach(function (e) {
    delete e.seq;
  });
  evs = evs.filter(function (e) {
    if (e.eid && seen[e.eid]) return false;
    seen[e.eid] = 1;
    return true;
  });
  evs.forEach(function (e) {
    if (!CACHE.eids.has(e.eid)) appendEvent(e);
  }); // same events, new place in the live log
  appendEvent({
    eid: 'ro-' + Date.now() + '-' + pcc,
    type: 'pcc_reopened',
    station: station,
    pcc: pcc,
    opNo: null,
    byName: by,
    d: {},
    serverTime: Date.now(),
    lateBy: 0
  });
  ledger({ op: 'reopen', pcc: pcc, at: Date.now(), by: by });
  loadLedger();
  jobsCache.t = 0;
  try {
    catSync();
  } catch (e) {}
  return { ok: true, events: evs.length };
}
function catRebuild() {
  // catalog.db rebuilt from nothing: every archive file, then the live log
  CAT.wipe();
  legM = -1;
  var files = [];
  try {
    files = fs
      .readdirSync(ARCH)
      .filter(function (f) {
        return /^events-\d{4}\.jsonl$/.test(f);
      })
      .sort();
  } catch (e) {}
  files.forEach(function (f) {
    var by = {};
    fs.readFileSync(path.join(ARCH, f), 'utf8')
      .split('\n')
      .forEach(function (l) {
        if (!l.trim()) return;
        try {
          var e = cz(JSON.parse(l));
          if (e.pcc && CLOSED.has(e.pcc)) {
            var a = (by[e.pcc] = by[e.pcc] || {});
            a[e.eid || e.seq + ''] = e;
          }
        } catch (x) {}
      });
    CAT.begin();
    try {
      Object.keys(by).forEach(function (pcc) {
        var evs = Object.keys(by[pcc])
          .map(function (k) {
            return by[pcc][k];
          })
          .sort(function (a, b) {
            return a.seq - b.seq;
          });
        CAT.update(CAT.extract(pcc, evs, jobOf(pcc, evs), eff));
      });
      CAT.commit();
    } catch (x) {
      CAT.rollback();
      throw x;
    }
  });
  catSync(true);
}
function stationsLoad() {
  try {
    var s = JSON.parse(rtxt(STAFILE)),
      o = {};
    Object.keys(s).forEach(function (k) {
      if (s[k] && s[k].like) s[k].like = canonSt(s[k].like);
      o[canonSt(k)] = s[k];
    });
    return o;
  } catch (e) {
    return {};
  }
}
// the first two Monitors that were registered before the split keep their jobs: Monitor 1 = Management, Monitor 2 = Supervisor. New view-only wall screens are Monitor 3, 4...
function legacyMon(n) {
  n = String(n || '');
  return /^Monitor\s*1$/i.test(n) ? 'Management 1' : /^Monitor\s*2$/i.test(n) ? 'Supervisor 1' : n;
}
function likeOf(n) {
  var c = stationsLoad()[n];
  return legacyMon(c ? c.like : n);
}
var TEMPLATES = ['M05', 'L01', 'WC04', 'QC 01', 'PM1', 'PT1', 'PW1', 'Monitor 1', 'Quote 1', 'Admin 1']; // the disciplines a new machine can copy
/* ================= LOAD PROTECTION =================
   30+ tablets poll all day, and every Monitor / Scheduler screen asks for the big summaries every few seconds. Without protection each poll rebuilt its answer from the whole log.
   1. File cache: JSON / HTML files are re-read only when they change on disk.
   2. Answer cache (mc*): the heavy summaries are built once and handed to everyone who asks within a short window; compressed once (gzip) and tagged (ETag, so an unchanged answer is a tiny 304).
      A station that has just written something always gets a fresh answer (read-your-writes), so a tablet never shows its own old state.
   3. Python / video helper programs run at low priority (the analyse and quote-model queues are one-at-a-time already).
   4. /api/serverstats: event-loop delay, CPU, memory, requests per second, slowest routes; a warning is printed when the server is falling behind. */
var perf = require('perf_hooks'),
  zlibM = require('zlib');
var ELD = perf.monitorEventLoopDelay({ resolution: 10 });
ELD.enable();
var FTX = {},
  FBF = {};
function rtxt(p) {
  var st;
  try {
    st = fs.statSync(p);
  } catch (e) {
    delete FTX[p];
    return fs.readFileSync(p, 'utf8');
  }
  var c = FTX[p];
  if (c && c.m === st.mtimeMs && c.s === st.size) return c.t;
  var t = fs.readFileSync(p, 'utf8');
  FTX[p] = { m: st.mtimeMs, s: st.size, t: t };
  return t;
}
function rfc(p) {
  var st;
  try {
    st = fs.statSync(p);
  } catch (e) {
    delete FBF[p];
    return fs.readFileSync(p);
  }
  var c = FBF[p];
  if (c && c.m === st.mtimeMs && c.s === st.size) return c.b;
  var b = fs.readFileSync(p);
  if (b.length < 4e6) FBF[p] = { m: st.mtimeMs, s: st.size, b: b };
  return b;
}
var MC = {},
  MCN = 0,
  LASTW = {},
  MCS = { hit: 0, miss: 0, nm: 0, stale: 0 };
var MCWIN = {
  '/api/flow': 1500,
  '/api/monitor': 1500,
  '/api/sched': 1500,
  '/api/jobs': 600,
  '/api/prio': 600,
  '/api/tickets': 600,
  '/api/events': 400,
  '/api/quote-list': 3000
};
function LOGSCALE() {
  return Math.min(4, Math.max(1, CACHE.ev.length / 100000));
}
function mcVer() {
  return CACHE.last + '|' + CACHE.ev.length + '|' + resetEpoch;
}
function mcRoles(req) {
  try {
    return (
      (isMonitor(req) ? 'M' : '') +
      (isQuote(req) ? 'Q' : '') +
      (isSup(req) ? 'S' : '') +
      (isAdmin(req) ? 'A' : '') +
      (isProg(req) ? 'P' : '') +
      (isMonQA(req) ? 'K' : '')
    );
  } catch (e) {
    return '?';
  }
}
function mcTry(req, res, url, key) {
  // true = answered from the cache; false = build it, send() will store it (res._mc)
  if (req.method !== 'GET') {
    var w = cookieDid(req);
    if (w) LASTW[w] = Date.now();
    return false;
  }
  var win = MCWIN[url];
  if (!win) return false;
  win *= LOGSCALE(); // the bigger the live log, the longer the shared answer is reused (a rebuild costs more)
  readAll();
  var did = cookieDid(req),
    now = Date.now(),
    k = (key || req.url) + '|' + mcRoles(req),
    ver = mcVer(),
    c = MC[k];
  var mine = did && LASTW[did] && now - LASTW[did] < 2500; // this station wrote a moment ago: show it its own change
  if (c && (c.ver === ver || (!mine && now - c.t < win)) && now - c.t < 8000 * LOGSCALE()) {
    MCS.hit++;
    return mcSend(req, res, c);
  }
  res._mc = { k: k, ver: ver };
  MCS.miss++;
  return false;
}
function mcSend(req, res, c) {
  var h = { 'Content-Type': c.type, 'Cache-Control': 'no-store', ETag: c.etag, Vary: 'Accept-Encoding' };
  if (req.headers['if-none-match'] === c.etag) {
    res.writeHead(304, h);
    return (res.end(), true);
  }
  if (c.gz && /gzip/.test(req.headers['accept-encoding'] || '')) {
    h['Content-Encoding'] = 'gzip';
    h['Content-Length'] = c.gz.length;
    res.writeHead(200, h);
    return (res.end(c.gz), true);
  }
  h['Content-Length'] = c.buf.length;
  res.writeHead(200, h);
  return (res.end(c.buf), true);
}
function mcPut(req, res, code, body, type) {
  var buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'),
    m = res._mc;
  res._mc = null;
  var c = {
    ver: m.ver,
    t: Date.now(),
    type: type || 'application/json',
    buf: buf,
    gz: null,
    etag: '"' + (++MCN).toString(36) + '-' + buf.length.toString(36) + '"'
  };
  if (!MC[m.k] && Object.keys(MC).length > 400) MC = {};
  MC[m.k] = c;
  if (buf.length > 1200 && /gzip/.test(req.headers['accept-encoding'] || '')) {
    // compressed off the main thread; this request waits for it, later ones reuse it
    zlibM.gzip(buf, { level: 4 }, function (er, z) {
      if (!er) c.gz = z;
      if (res.writableEnded) return;
      if (er) {
        mcSend({ headers: {}, method: 'GET' }, res, c);
      } else mcSend(req, res, c);
    });
    return;
  }
  mcSend(req, res, c);
}
(function () {
  // every helper program (Python planner, ffmpeg) runs at low priority so the tablets are served first. The analyse and quote-model queues already run one job at a time.
  var CPm = require('child_process'),
    sp = CPm.spawn;
  CPm.spawn = function () {
    var c = sp.apply(this, arguments);
    try {
      if (c && c.pid) require('os').setPriority(c.pid, 10);
    } catch (e) {}
    return c;
  };
  var ef = CPm.execFile;
  CPm.execFile = function () {
    var c = ef.apply(this, arguments);
    try {
      if (c && c.pid) require('os').setPriority(c.pid, 10);
    } catch (e) {}
    return c;
  };
})();
var SS0 = { t: Date.now(), cpu: process.cpuUsage(), req: 0, bytes: 0 },
  RTS = {},
  SLOW = [],
  WARNT = 0,
  REQN = 0;
function routeStat(url, ms) {
  var r = RTS[url] || (RTS[url] = { n: 0, ms: 0, max: 0 });
  r.n++;
  r.ms += ms;
  if (ms > r.max) r.max = ms;
  if (ms > 800) {
    SLOW.push({ at: new Date().toISOString(), url: url, ms: ms });
    if (SLOW.length > 30) SLOW.shift();
  }
}
function serverStats() {
  var now = Date.now(),
    secs = (now - SS0.t) / 1000,
    cu = process.cpuUsage(SS0.cpu),
    mem = process.memoryUsage(),
    cores = require('os').cpus().length;
  var routes = Object.keys(RTS)
    .map(function (k) {
      var r = RTS[k];
      return { route: k, n: r.n, avgMs: Math.round((r.ms / r.n) * 10) / 10, maxMs: Math.round(r.max) };
    })
    .sort(function (a, b) {
      return b.n * b.avgMs - a.n * a.avgMs;
    })
    .slice(0, 12);
  var o = {
    window: Math.round(secs) + ' s since the last reading',
    requestsPerSec: Math.round((REQN / secs) * 10) / 10,
    serverCpuPercentOfOneCore: Math.round(((cu.user + cu.system) / 1000 / (secs * 10)) * 10) / 10,
    cores: cores,
    eventLoopDelayMs: {
      mean: Math.round(ELD.mean / 1e4) / 100,
      p99: Math.round(ELD.percentile(99) / 1e4) / 100,
      max: Math.round(ELD.max / 1e4) / 100
    },
    memoryMB: { rss: Math.round(mem.rss / 1048576), heap: Math.round(mem.heapUsed / 1048576) },
    liveEvents: CACHE.ev.length,
    advice:
      CACHE.ev.length > 150000
        ? 'The live log is large (over 150 000 events). Close finished PCCs on the Closeout page so they move to the archive: the screens get much faster.'
        : 'ok',
    answerCache: MCS,
    stationsOnline: Object.keys(stationSeen).filter(function (k) {
      return now - stationSeen[k].t < 30000;
    }).length,
    slowestRoutes: routes,
    slowRequests: SLOW.slice(-10)
  };
  SS0 = { t: now, cpu: process.cpuUsage(), req: 0 };
  REQN = 0;
  RTS = {};
  ELD.reset();
  return o;
}
setInterval(function () {
  // a quiet warning in the console when the server is falling behind (event loop late by more than 250 ms)
  var p99 = ELD.percentile(99) / 1e6;
  if (p99 > 250 && Date.now() - WARNT > 60000) {
    WARNT = Date.now();
    console.log(
      '[load] The server is falling behind: the event loop was ' +
        Math.round(p99) +
        ' ms late. Check /api/serverstats from a Monitor station.'
    );
  }
}, 10000).unref();
function send(res, code, body, type) {
  if (res._mc && code === 200) return mcPut(res.req, res, code, body, type);
  res.writeHead(code, { 'Content-Type': type || 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}
function qs(url) {
  var o = {},
    q = url.split('?')[1];
  if (q)
    q.split('&').forEach(function (p) {
      var kv = p.split('=');
      o[decodeURIComponent(kv[0])] = decodeURIComponent((kv[1] || '').replace(/\+/g, ' '));
    });
  return o;
}
function eff(e) {
  return e.lateBy > 15000 && e.clientTime ? e.clientTime : e.serverTime;
} // offline-queued events keep their real time
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}
function p2(n) {
  return (n < 10 ? '0' : '') + n;
}
function hms(ms) {
  var s = Math.max(0, Math.round(ms / 1000));
  return p2(Math.floor(s / 3600)) + ':' + p2(Math.floor(s / 60) % 60) + ':' + p2(s % 60);
}
function stamp(ms) {
  var d = new Date(ms);
  return (
    d.getFullYear() +
    '-' +
    p2(d.getMonth() + 1) +
    '-' +
    p2(d.getDate()) +
    ' ' +
    p2(d.getHours()) +
    ':' +
    p2(d.getMinutes()) +
    ':' +
    p2(d.getSeconds())
  );
}

// ---- tablet registry: which machine a tablet belongs to ------------------------------------
// Each tablet keeps a device ID (browser storage + cookie) and the server remembers which machine that ID is.
// (The old MAC-address back-up was removed in v0.50: a web page cannot read its MAC and the network lookup only worked on one subnet.)
var DISCS = [
  ['Mills', /^M\d+$/],
  ['Lathes', /^(Lathe|L\d)/i],
  ['Wire cut', /^WC/i],
  ['Heat treat', /^HT/i],
  ['Quality control', /^QC/i],
  ['Programming', /^P[MTW]\d/i],
  ['Management', /^Manage/i],
  ['Supervisors', /^Super/i],
  ['Monitors', /^Monitor/i],
  ['Quote', /^Quote/i],
  ['Admin', /^Admin/i]
];
function discOf(m) {
  m = likeOf(String(m || ''));
  for (var i = 0; i < DISCS.length; i++) if (DISCS[i][1].test(m)) return DISCS[i][0];
  return 'Other';
}
var BUILTIN = [
  'M05',
  'M06',
  'M07',
  'M08',
  'M09',
  'M10',
  'M11',
  'M12',
  'M13',
  'M14',
  'WC04',
  'WC05',
  'HT-01',
  'HT-02'
].concat(
  [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map(function (n) {
    return 'L' + (n < 10 ? '0' : '') + n;
  })
);
var WCDISC = { Mill: 'Mills', Lathe: 'Lathes', Wire: 'Wire cut', 'Heat treat': 'Heat treat' };
function machineList() {
  var o = { Mill: [], Lathe: [], Wire: [], 'Heat treat': [] },
    all = BUILTIN.concat(Object.keys(stationsLoad()));
  all.forEach(function (m) {
    Object.keys(WCDISC).forEach(function (w) {
      if (discOf(m) === WCDISC[w] && o[w].indexOf(m) < 0) o[w].push(m);
    });
  });
  Object.keys(o).forEach(function (w) {
    o[w].sort(byCap);
  });
  return o;
}
function capOf(code) {
  // capability group of a machine (from machines-ref.json): used to order and label machines on the Scheduler / Gantt
  var m = rateMap()[code] || {},
    k = m.kind,
    f = String(m.feature || ''),
    d = String(m.description || '');
  if (k === 'lathe')
    return /XYZC|XZC|Sub Spindl|Twin/i.test(f) || /Puma|PL45/i.test(d) ? [2, 'Turn-mill'] : [1, 'Turning'];
  if (k === 'mill') {
    var a = +m.axes || 3;
    return [10 + a, a + '-axis milling'];
  }
  if (k === 'wire') return [20, 'Wire cutting'];
  if (k === 'ht') return [50, 'Heat treatment'];
  return [90, ''];
}
function byCap(a, b) {
  return (
    capOf(a)[0] - capOf(b)[0] ||
    discRank(a) - discRank(b) ||
    String(a).localeCompare(String(b), undefined, { numeric: true })
  );
}
function discRank(m) {
  var d = discOf(m);
  for (var i = 0; i < DISCS.length; i++) if (DISCS[i][0] === d) return i;
  return 99;
}
function byDisc(a, b) {
  return discRank(a) - discRank(b) || String(a).localeCompare(String(b), undefined, { numeric: true });
}
// ---- machine display names (v0.63): the ID (Lathe 09) never changes, so history is safe; the display name is only a label.
// Defaults come from Estitrack's machine list (machines-ref.json, made by tools/estitrack-import.js); names typed in settings win.
var CAMFILE = process.env.JOBCAM || path.join(DIR, 'cam-factors.json'); // CAM correction factor per programming station: {PM01:{f:1.25,by,t}}
var NAMEFILE = process.env.JOBNAMES || path.join(DIR, 'machine-names.json'),
  REFFILE = process.env.JOBMACHREF || path.join(DIR, 'machines-ref.json');
function namesCustom() {
  try {
    var s = JSON.parse(fs.readFileSync(NAMEFILE, 'utf8')),
      o = {};
    Object.keys(s).forEach(function (k) {
      o[canonSt(k)] = s[k];
    });
    return o;
  } catch (e) {
    return {};
  }
}
function namesAll() {
  var o = {};
  try {
    JSON.parse(fs.readFileSync(REFFILE, 'utf8')).machines.forEach(function (m) {
      if (
        m.tracker &&
        m.description &&
        (m.kind === 'mill' || m.kind === 'lathe' || m.kind === 'wire' || m.kind === 'ht')
      )
        o[m.tracker] = m.description;
    });
  } catch (e) {}
  var c = namesCustom();
  Object.keys(c).forEach(function (k) {
    if (c[k]) o[k] = c[k];
    else delete o[k];
  });
  return o;
}
var stationSeen = {},
  statuses = {}; // statuses: what each machine currently has in progress (for the QC list)
var ONE = !!process.env.JOB_ONE_TABLET || process.argv.indexOf('--one-tablet') > -1; // test mode: with one registered machine, any unknown browser is that tablet
function clientIp(req) {
  return String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
}
function readDev() {
  try {
    var d = JSON.parse(rtxt(DEVFILE));
    Object.keys(d).forEach(function (k) {
      if (d[k] && d[k].machine) d[k].machine = canonSt(d[k].machine);
    });
    return d;
  } catch (e) {
    return {};
  }
}
function writeDev(d) {
  fs.writeFileSync(DEVFILE, JSON.stringify(d, null, 1));
  delete FTX[DEVFILE];
}
var pinFails = {},
  resetEpoch = 0;
function devicesHtml() {
  var d = readDev(),
    by = {};
  Object.keys(d).forEach(function (k) {
    (by[d[k].machine] = by[d[k].machine] || []).push(d[k]);
  });
  var h =
    '<!doctype html><meta charset="utf-8"><title>Tablets</title><style>body{font:15px Arial,sans-serif;margin:24px}table{border-collapse:collapse;width:100%;margin-bottom:6px}td,th{border:1px solid #cdd5db;padding:5px 8px;text-align:left}th{background:#e3ebf3}h2{margin:22px 0 6px}.on{color:#1a7f37;font-weight:700}.off{color:#b42318;font-weight:700}</style><h1>Tablets by discipline</h1>';
  var names = {};
  Object.keys(by).forEach(function (m) {
    names[m] = 1;
  });
  Object.keys(stationSeen).forEach(function (m) {
    names[m] = 1;
  });
  var list = Object.keys(names).sort(byDisc),
    cur = null;
  list.forEach(function (m) {
    var dc = discOf(m);
    if (dc !== cur) {
      if (cur) h += '</table>';
      cur = dc;
      h +=
        '<h2>' +
        esc(dc) +
        '</h2><table><tr><th>Machine</th><th>Status</th><th>Last contact</th><th>Tablet ID</th><th>Last IP</th><th>Registered</th></tr>';
    }
    var s = stationSeen[m],
      on = s && (Date.now() - s.t < 15000 || (s.rest && Date.now() - s.t < 43200000)),
      r = (by[m] || [])[0] || {};
    h +=
      '<tr><td><b>' +
      esc(m) +
      '</b></td><td class="' +
      (on ? 'on' : 'off') +
      '">' +
      (on ? 'Online' : s ? 'Not seen' : 'Not connected since server start') +
      '</td><td>' +
      (s ? stamp(s.t) : '-') +
      '</td><td>' +
      esc(
        (by[m] || [])
          .map(function (x) {
            return x.did;
          })
          .join(', ') || '-'
      ) +
      '</td><td>' +
      esc(r.ip || (s && s.ip) || '-') +
      '</td><td>' +
      (r.updated ? stamp(r.updated) : '-') +
      '</td></tr>';
  });
  return (
    h +
    (cur ? '</table>' : '') +
    '<p>This page refreshes every 10 seconds.</p><script>setTimeout(function(){location.reload()},10000)</script>'
  );
}

// ---- history report: what happened to a PCC, by whom, where --------------------------------
function summarise(evs) {
  var ops = {},
    order = [],
    open = null,
    brk = null,
    tl = [];
  function O(e) {
    var k = e.opNo;
    if (k == null) return null;
    if (e.station === 'SHARE' || e.station === 'SYSTEM' || e.station === 'SCHED') return ops[k] || null;
    if (!ops[k]) {
      ops[k] = {
        no: k,
        name: e.opName || '',
        machine: e.station,
        t: { setup: 0, fa: 0, running: 0 },
        tick: {},
        signs: [],
        count: {},
        scrap: 0,
        breaks: [],
        rechecks: []
      };
      order.push(k);
    }
    return ops[k];
  }
  function close(t) {
    if (open) {
      ops[open.op].t[open.k] += Math.max(0, t - open.t);
      open = null;
    }
  }
  evs.forEach(function (e) {
    var t = eff(e),
      d = e.d || {},
      o = O(e);
    if (
      [
        'timer_start',
        'timer_stop',
        'sign',
        'fa_sent',
        'break_start',
        'shift_end',
        'op_complete',
        'pcc_complete'
      ].indexOf(e.type) > -1 &&
      !(e.type === 'break_start' && d.run)
    )
      close(t); // lunch with the batch still running does not stop the timer
    if (e.type === 'timer_start' && o) open = { op: e.opNo, k: d.k, t: t };
    if (e.type === 'tick' && o) o.tick[d.s + ':' + d.i] = d.on ? { who: e.byName, s: d.s } : null;
    if (e.type === 'tick_all' && o)
      (d.items || []).forEach(function (x) {
        if (!o.tick[d.s + ':' + x.i]) o.tick[d.s + ':' + x.i] = { who: e.byName, s: d.s, bulk: 1 };
      });
    if (e.type === 'recheck' && o) o.rechecks.push({ who: e.byName, orig: d.orig, item: d.t, at: t });
    if (e.type === 'sign' && o) o.signs.push({ k: d.k, who: d.n, t: t });
    if (e.type === 'count' && o) o.count[e.byName] = (o.count[e.byName] || 0) + d.n;
    if (e.type === 'scrap' && o) o.scrap++;
    if (e.type === 'break_start') brk = { k: d.k, r: d.r, t: t, op: e.opNo, run: !!d.run };
    if (e.type === 'break_end' && brk) {
      var bo = ops[brk.op] || o;
      if (bo) bo.breaks.push({ k: brk.k, r: brk.r, run: brk.run, ms: t - brk.t, who: e.byName });
      brk = null;
    }
    tl.push({ t: t, e: e });
  });
  return {
    ops: order.map(function (k) {
      return ops[k];
    }),
    tl: tl
  };
}
function who(map, s) {
  var c = {},
    b = {};
  Object.keys(map).forEach(function (k) {
    var v = map[k];
    if (v && v.s === s) {
      c[v.who] = (c[v.who] || 0) + 1;
      if (v.bulk) b[v.who] = (b[v.who] || 0) + 1;
    }
  });
  return (
    Object.keys(c)
      .map(function (n) {
        return esc(n) + ' ' + c[n] + (b[n] ? ' <b>(' + b[n] + ' by sign-all)</b>' : '');
      })
      .join(', ') || '-'
  );
}
function say(e) {
  var d = e.d || {};
  switch (e.type) {
    case 'shift_start':
      return 'Shift started';
    case 'shift_end':
      return d.handover ? 'Left mid-setup: progress handed over (' + (d.n || '') + ')' : 'Shift ended';
    case 'tick':
      return (d.on ? 'Ticked: ' : 'Unticked: ') + (d.t || 'item ' + d.i);
    case 'tick_all':
      return (
        'SIGN-ALL of ' +
        (d.items || []).length +
        ' items (' +
        d.s +
        ') - takes responsibility for anything missed'
      );
    case 'recheck':
      return 'Recheck: ' + d.t + ' (first ticked by ' + d.orig + ')';
    case 'timer_start':
      return 'Started ' + d.k + ' timer';
    case 'timer_stop':
      return 'Stopped ' + d.k + ' timer';
    case 'sign':
      return 'Signed off ' + d.k + ' (' + d.n + ')' + (d.k === 'setup' ? ' by badge' : '');
    case 'fa_sent':
      return 'First article sent to QC';
    case 'count':
      return (
        'Parts ' +
        (d.n > 0 ? '+' : '') +
        d.n +
        (d.sn ? ' (SN ' + d.sn[0] + (d.sn[1] !== d.sn[0] ? ' to ' + d.sn[1] : '') + ')' : '')
      );
    case 'scrap':
      return 'Scrap 1' + (d.sn != null ? ' (SN ' + d.sn + ')' : '') + ' (Action Request to QC)';
    case 'qc_tick':
      return 'QC ' + (d.on ? 'ticked: ' : 'unticked: ') + d.t + ' (OP' + d.rn + ')';
    case 'qc_all':
      return (
        'QC SIGN-ALL of ' +
        (d.items || []).length +
        ' items (OP' +
        d.rn +
        ') - takes responsibility for anything missed'
      );
    case 'qc_recheck':
      return 'QC recheck: ' + d.t + ' (first ticked by ' + d.orig + ')';
    case 'qc_release':
      return (
        'QC accepted: ' +
        {
          fa: 'first article',
          pre: 'check before finishing',
          finals: 'QC finals',
          ar: 'scrapped part contained and quarantined'
        }[d.kind || 'fa'] +
        ' (OP' +
        d.rn +
        ')'
      );
    case 'ppc':
      return 'Parts per cycle set to ' + d.n;
    case 'issue_ticket':
      return 'TICKET to programming (' + (d.disc || '') + '): ' + (d.r || '') + ' - ' + (d.x || '');
    case 'ticket_resolve':
      return 'Programming resolved the ticket: ' + (d.note || '');
    case 'prog_pick':
      return 'Programming: picked ' + d.disc + ' programming';
    case 'prog_drop':
      return 'Programming: put back ' + d.disc;
    case 'prog_start':
      return 'Programming timer started (' + d.disc + ')';
    case 'prog_stop':
      return 'Programming timer stopped (' + d.disc + ')';
    case 'prog_done':
      return 'Programming complete (' + d.disc + ')';
    case 'qc_claim':
      return 'QC started working on the PCC (' + e.station + ')';
    case 'qc_unclaim':
      return 'QC put the PCC back on the list';
    case 'qc_request':
      return 'Machining complete: sent to deburring (by hand)';
    case 'qc_ready':
      return 'Ready for ' + (d.kind === 'pre' ? 'QC check before finishing' : 'QC finals');
    case 'job_release':
      return (
        'Released to the floor: ' +
        (d.job
          ? d.job.part +
            ', qty ' +
            d.job.qty +
            ', due ' +
            d.job.dueDate +
            ', ' +
            d.job.route.length +
            ' operations'
          : '')
      );
    case 'job_withdraw':
      return 'Taken off the floor';
    case 'file_upload':
      return (
        'Uploaded ' +
        ({
          stl: '3D model (STL)',
          video: 'machining video',
          drawing: 'drawing (PDF)',
          ballooned: 'ballooned drawing (PDF)',
          bom: 'BOM',
          htlog: 'heat treatment log (PDF)'
        }[d.kind] || d.kind) +
        ': ' +
        d.name
      );
    case 'serial_set':
      return (
        'Serial numbers set: SN ' + d.start + ' to ' + (d.start + d.qty - 1) + ' (locked for all operations)'
      );
    case 'op_share':
      return 'Operation shared with ' + d.to;
    case 'op_unshare':
      return 'Sharing with ' + d.to + ' removed';
    case 'op_complete':
      return 'Operation complete';
    case 'op_share':
      return 'Operation shared with ' + d.to;
    case 'op_unshare':
      return 'Sharing with ' + d.to + ' removed';
    case 'op_alloc':
      return 'Scheduler: moved to ' + (d.mc || 'any machine') + (d.from ? ' (was ' + d.from + ')' : '');
    case 'sched_signoff':
      return (
        'Scheduler update (' +
        (d.touched || []).join(', ') +
        ') signed off by ' +
        (d.signers || [])
          .map(function (x) {
            return x.name + ' (' + (x.role === 'mgmt' ? 'management' : 'head of ' + x.disc) + ')';
          })
          .join(', ')
      );
    case 'sched_order':
      return 'Scheduler: new order for ' + d.m;
    case 'badge_set':
      return (
        'Badge ' +
        d.uid +
        (d.active === false ? ' switched off: ' : ' registered: ') +
        d.name +
        ' (' +
        d.emp +
        ')'
      );
    case 'cam_est':
      return d.min == null
        ? 'CAM cycle time estimate removed (OP' + e.opNo + ')'
        : 'CAM cycle time estimate OP' +
            e.opNo +
            ': ' +
            d.min +
            ' min per part x CAM factor ' +
            d.f +
            ' (' +
            d.station +
            ') = ' +
            d.corr +
            ' min';
    case 'cam_factor':
      return (
        'CAM correction factor for ' +
        d.station +
        ' set to ' +
        d.f +
        (d.was != null ? ' (was ' + d.was + ')' : '')
      );
    case 'cycle_set':
      return (
        'Job cycle time recorded for ' +
        d.station +
        ': ' +
        Math.round(d.ms / 1000) +
        ' s per part (' +
        Math.round(36000000 / d.ms) / 10 +
        ' parts/hour, ' +
        d.basis +
        ')'
      );
    case 'pcc_complete':
      return 'PCC finished on this machine';
    case 'pcc_start':
      return 'PCC started on this machine';
    case 'break_start':
      return d.k === 'lunch'
        ? d.run
          ? 'Lunch started: machine keeps running the batch'
          : 'Lunch started: machine stopped'
        : 'Issue: ' + d.r;
    case 'break_end':
      return 'Break ended';
    case 'note':
      return 'Note: ' + d.x;
  }
  return e.type;
}
function reportHtml(pcc, evs) {
  var s = summarise(evs),
    f = evs[0] || {};
  var h =
    '<!doctype html><meta charset="utf-8"><title>PCC ' +
    esc(pcc) +
    ' history</title><style>body{font:15px Arial,sans-serif;margin:24px;color:#17222c}table{border-collapse:collapse;width:100%;margin:8px 0 24px}td,th{border:1px solid #cdd5db;padding:5px 8px;text-align:left;vertical-align:top}th{background:#e3ebf3}h1{margin:0}.m{color:#5b6a77}</style>';
  h +=
    '<h1>PCC ' +
    esc(pcc) +
    '</h1><p class="m">Part ' +
    esc(f.pn) +
    ' Rev ' +
    esc(f.rev) +
    ' &middot; history from the event log (read only)</p>';
  h +=
    '<h2>Operations</h2><table><tr><th>Op</th><th>Machine</th><th>Setup</th><th>First article</th><th>Batch</th><th>Operation total</th><th>Setup ticks by</th><th>Proving ticks by</th><th>Batch checks by</th><th>Rechecks</th><th>Sign-offs</th><th>Parts counted by</th><th>Scrap</th><th>Breaks / issues</th></tr>';
  s.ops.forEach(function (o) {
    var c =
      Object.keys(o.count)
        .map(function (n) {
          return esc(n) + ' ' + o.count[n];
        })
        .join(', ') || '-';
    var sg =
      o.signs
        .map(function (x) {
          return esc(x.k) + ': ' + esc(x.who) + ' ' + stamp(x.t);
        })
        .join('<br>') || '-';
    var br =
      o.breaks
        .map(function (b) {
          return (
            esc(b.k === 'lunch' ? (b.run ? 'Lunch (machine ran)' : 'Lunch (machine stopped)') : b.r) +
            ' ' +
            hms(b.ms)
          );
        })
        .join('<br>') || '-';
    h +=
      '<tr><td>OP' +
      esc(o.no) +
      '<br>' +
      esc(o.name) +
      '</td><td>' +
      esc(o.machine) +
      '</td><td>' +
      hms(o.t.setup) +
      '</td><td>' +
      hms(o.t.fa) +
      '</td><td>' +
      hms(o.t.running) +
      '</td><td><b>' +
      hms(o.t.setup + o.t.fa + o.t.running) +
      '</b></td><td>' +
      who(o.tick, 's') +
      '</td><td>' +
      who(o.tick, 'f') +
      '</td><td>' +
      who(o.tick, 'b') +
      '</td><td>' +
      (o.rechecks
        .map(function (r) {
          return esc(r.who) + ' rechecked "' + esc(r.item) + '" (' + esc(r.orig) + ')';
        })
        .join('<br>') || '-') +
      '</td><td>' +
      sg +
      '</td><td>' +
      c +
      '</td><td>' +
      o.scrap +
      '</td><td>' +
      br +
      '</td></tr>';
  });
  h +=
    '</table><h2>Timeline</h2><table><tr><th>Time</th><th>Where</th><th>Op</th><th>Who</th><th>What</th></tr>';
  s.tl.forEach(function (x) {
    var e = x.e;
    h +=
      '<tr><td>' +
      stamp(x.t) +
      '</td><td>' +
      esc(e.station) +
      '</td><td>' +
      (e.opNo != null ? 'OP' + esc(e.opNo) : '') +
      '</td><td>' +
      esc(e.byName) +
      '</td><td>' +
      esc(say(e)) +
      (e.lateBy > 15000 ? ' <i class="m">(late sync)</i>' : '') +
      '</td></tr>';
  });
  return h + '</table>';
}
function notesHtml(pn) {
  var all = (CAT.ok() && pn ? CAT.closedNotes(pn) : []).concat(
    readAll().filter(function (e) {
      return e.type === 'note' || e.type === 'recheck';
    })
  );
  var h =
    '<!doctype html><meta charset="utf-8"><title>Part notes</title><style>body{font:15px Arial,sans-serif;margin:24px;color:#17222c}table{border-collapse:collapse;width:100%}td,th{border:1px solid #cdd5db;padding:5px 8px;text-align:left;vertical-align:top}th{background:#e3ebf3}tr.rc td{background:#fff1d6}</style>';
  if (!pn) {
    var seen = {};
    h += '<h1>Part notes</h1><ul>';
    all.forEach(function (e) {
      if (e.pn && !seen[e.pn]) {
        seen[e.pn] = 1;
        h += '<li><a href="/notes?pn=' + encodeURIComponent(e.pn) + '">' + esc(e.pn) + '</a></li>';
      }
    });
    return h + '</ul>';
  }
  h +=
    '<h1>Notes for part ' +
    esc(pn) +
    '</h1><p>All PCCs, newest first. Use these to build routing information.</p><table><tr><th>When</th><th>PCC</th><th>Op</th><th>Machine</th><th>Who</th><th>Type</th><th>Note</th></tr>';
  all
    .filter(function (e) {
      return e.pn === pn;
    })
    .reverse()
    .forEach(function (e) {
      var d = e.d || {},
        txt =
          e.type === 'recheck'
            ? 'Recheck: "' + d.t + '" first ticked by ' + d.orig + ', checked again by ' + e.byName
            : d.x;
      h +=
        '<tr class="' +
        (e.type === 'recheck' ? 'rc' : '') +
        '"><td>' +
        stamp(eff(e)) +
        '</td><td>' +
        esc(e.pcc) +
        '</td><td>' +
        (e.opNo != null ? 'OP' + esc(e.opNo) : '') +
        '</td><td>' +
        esc(e.station) +
        '</td><td>' +
        esc(e.byName) +
        '</td><td>' +
        (e.type === 'recheck' ? 'RECHECK' : esc(d.cat || 'General')) +
        '</td><td>' +
        esc(txt) +
        '</td></tr>';
    });
  return h + '</table>';
}
function pccList() {
  var seen = {},
    h =
      '<!doctype html><meta charset="utf-8"><title>PCC reports</title><body style="font:16px Arial;margin:24px"><h1>PCC reports</h1><p><a href="/devices">Tablets by discipline</a> &middot; <a href="/parts">Part history search</a> &middot; <a href="/export">Time export</a> &middot; <a href="/closeout">Close-out</a></p><ul>';
  readAll().forEach(function (e) {
    if (e.pcc && !seen[e.pcc]) {
      seen[e.pcc] = 1;
      h +=
        '<li><a href="/report?pcc=' +
        encodeURIComponent(e.pcc) +
        '">PCC ' +
        esc(e.pcc) +
        '</a> &middot; part ' +
        esc(e.pn) +
        ' (<a href="/notes?pn=' +
        encodeURIComponent(e.pn) +
        '">part notes</a>)</li>';
    }
  });
  return h + '</ul></body>';
}

// QC work list, rebuilt from the event log every time, so a restart loses nothing.
// kinds: fa (first article, from machine status), ar (Action Request from a scrap), pre (QC check before finishing), finals (QC finals)
function buildQc() {
  var st = {},
    wait = {},
    reg = [],
    items = [];
  function slot(key) {
    return st[key] || (st[key] = { workers: [], tk: {}, released: false });
  }
  readAll().forEach(function (e) {
    var d = e.d || {};
    if (e.type === 'scrap') {
      var k0 = e.pcc + '|' + e.eid + '|ar';
      slot(k0).meta = {
        key: k0,
        kind: 'ar',
        pcc: e.pcc,
        pn: e.pn,
        rev: e.rev,
        part: d.part,
        qty: d.qty,
        sn: d.sn,
        station: e.station,
        by: e.byName,
        rn: e.eid,
        opNo: e.opNo,
        arrived: true,
        arrivedAt: e.serverTime,
        etaAt: e.serverTime
      };
      return;
    }
    if (String(e.type).indexOf('qc_') !== 0) return;
    var kind = d.kind || 'fa',
      key = e.pcc + '|' + d.rn + '|' + kind,
      o = slot(key);
    var meta = {
      pcc: e.pcc,
      pn: d.pn || e.pn,
      rev: d.rev || e.rev,
      part: d.part,
      qty: d.qty,
      sn: d.sn,
      station: d.from || e.station,
      rn: d.rn,
      opNo: d.rn
    };
    if (e.type === 'qc_claim' && !o.released) {
      if (
        !o.workers.some(function (w) {
          return w.station === e.station;
        })
      )
        o.workers.push({ station: e.station, name: e.byName, at: e.serverTime });
    } else if (e.type === 'qc_tick') {
      o.tk[d.i] = !!d.on;
      if (
        d.on &&
        !o.workers.some(function (w) {
          return w.station === e.station;
        })
      )
        o.workers.push({ station: e.station, name: e.byName, at: e.serverTime });
    } else if (e.type === 'qc_all') {
      (d.items || []).forEach(function (x) {
        o.tk[x.i] = true;
      });
    } else if (e.type === 'qc_release') {
      o.released = true;
      if (kind === 'pre') {
        var kf = e.pcc + '|' + d.rn + '|finishing';
        wait[kf] = Object.assign({ key: kf, stage: 'finishing', next: 'finals', t: e.serverTime }, meta);
      }
      if (kind === 'ar')
        reg.push({
          pcc: e.pcc,
          sn: d.sn,
          part: d.part,
          station: d.from,
          cat: d.cat,
          cause: d.cause,
          action: d.action,
          by: e.byName,
          claimedBy: d.claimedBy,
          t: e.serverTime
        });
    } else if (e.type === 'qc_request') {
      var kd = e.pcc + '|' + d.rn + '|deburring';
      wait[kd] = Object.assign({ key: kd, stage: 'deburring', next: 'pre', t: e.serverTime }, meta);
    } else if (e.type === 'qc_ready') {
      delete wait[e.pcc + '|' + d.rn + '|' + (kind === 'pre' ? 'deburring' : 'finishing')];
      o.meta = Object.assign(
        { key: key, kind: kind, arrived: true, arrivedAt: e.serverTime, etaAt: e.serverTime },
        meta
      );
    }
  });
  Object.keys(st).forEach(function (k) {
    var o = st[k];
    if (!o.meta || o.released) return;
    o.meta.workers = o.workers;
    o.meta.ticked = Object.keys(o.tk).filter(function (i) {
      return o.tk[i];
    }).length;
    o.meta.busy = o.workers.length > 0 || o.meta.ticked > 0;
    items.push(o.meta);
  });
  return {
    st: st,
    items: items,
    waiting: Object.keys(wait).map(function (k) {
      return wait[k];
    }),
    regulatory: reg
  };
}
function arHtml() {
  // scrap records: what was scrapped, where, and whether QC has contained it. The Action Request itself is filled in on Estitrack.
  var all = readAll().filter(function (e) {
      return e.type === 'scrap';
    }),
    done = buildQc().regulatory,
    h =
      '<!doctype html><meta charset="utf-8"><title>Scrap records</title><style>body{font:15px Arial,sans-serif;margin:24px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #cdd5db;padding:5px 8px;text-align:left;vertical-align:top}th{background:#e3ebf3}</style><h1>Scrapped parts</h1><p>QC ticks "tagged, quarantined, reconciled, Action Request done on Estitrack". The Action Request itself lives in Estitrack.</p><table><tr><th>When</th><th>PCC</th><th>Part</th><th>SN</th><th>Machine</th><th>Scrapped by</th><th>Status</th><th>Contained by</th><th>When</th></tr>';
  all.forEach(function (e) {
    var d = e.d || {},
      c = done.filter(function (x) {
        return x.pcc === e.pcc && x.sn === d.sn;
      })[0];
    h +=
      '<tr><td>' +
      stamp(e.serverTime) +
      '</td><td>' +
      esc(e.pcc) +
      '</td><td>' +
      esc(d.part || e.pn) +
      '</td><td>' +
      esc(d.sn != null ? d.sn : '-') +
      '</td><td>' +
      esc(e.station) +
      ' OP' +
      esc(e.opNo) +
      '</td><td>' +
      esc(e.byName) +
      '</td><td style="font-weight:700;color:' +
      (c ? '#1a7f37' : '#b42318') +
      '">' +
      (c ? 'Contained' : 'Open with QC') +
      '</td><td>' +
      esc(c ? c.by : '') +
      '</td><td>' +
      (c ? stamp(c.t) : '') +
      '</td></tr>';
  });
  return h + '</table>';
}
// ---- uploads: drawings, Estitrack BOMs, STL models and machining videos ----------------------
var UPD = process.env.JOBUPLOADS || path.join(DIR, 'uploads'),
  LIB = path.join(process.env.JOBUPLOADS || path.join(DIR, 'uploads'), 'library'),
  VIDS = process.env.JOBVIDEOS || path.join(DIR, 'videos');
function safe(s) {
  return String(s == null ? '' : s)
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 80);
}
function mkdirp(p) {
  if (fs.existsSync(p)) return;
  mkdirp(path.dirname(p));
  try {
    fs.mkdirSync(p);
  } catch (e) {}
}
function loadJobs() {
  // the routing data lives at the top of index.html until the Estitrack import replaces it
  try {
    var h = fs.readFileSync(PAGE, 'utf8'),
      a = h.indexOf('const JOBS=['),
      b = h.indexOf('\nconst OPD=');
    return require('vm').runInNewContext(
      '(' + h.slice(a + 11, b).replace(/[;\s]+$/, '') + ')',
      {},
      { timeout: 1000 }
    );
  } catch (e) {
    return [];
  }
}
var UPOK = {
    stl: ['.stl'],
    video: ['.mp4', '.webm', '.m4v'],
    drawing: ['.pdf'],
    ballooned: ['.pdf'],
    bom: ['.xls', '.xlsx', '.xlsm'],
    page: ['.jpg'],
    thumb: ['.jpg'],
    model: [
      '.step',
      '.stp',
      '.igs',
      '.iges',
      '.x_t',
      '.x_b',
      '.sldprt',
      '.sldasm',
      '.sat',
      '.ipt',
      '.prt',
      '.3dm',
      '.dxf',
      '.dwg',
      '.stl'
    ]
  },
  UPLIM = {
    model: 4e8,
    stl: 2e8,
    video: 2e9,
    drawing: 1e8,
    ballooned: 1.5e8,
    bom: 5e7,
    page: 3e7,
    thumb: 2e6
  };
var MIME = {
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.jpg': 'image/jpeg',
  '.mjs': 'text/javascript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};
// order intake (drawings, BOMs) can only be opened from a registered Monitor station (cookie = tablet ID). JOB_OPEN_UPLOAD=1 switches this off for testing.
function cookieDid(req) {
  var m = /(?:^|;\s*)did=([^;]*)/.exec(req.headers.cookie || '');
  return m ? decodeURIComponent(m[1]) : '';
}
function devName(req) {
  var d = readDev()[cookieDid(req)];
  return d ? String(d.machine) : '';
} // who uploaded / released: the Monitor station's name
function isProg(req) {
  if (process.env.JOB_OPEN_UPLOAD) return true;
  var d = readDev()[cookieDid(req)];
  return !!d && /^(pm|pt|prog)/i.test(likeOf(d.machine));
}
function isQuote(req) {
  if (process.env.JOB_OPEN_UPLOAD) return true;
  var d = readDev()[cookieDid(req)];
  return !!d && /^quote/i.test(likeOf(d.machine));
}
function isAdmin(req) {
  if (process.env.JOB_OPEN_UPLOAD) return true;
  var d = readDev()[cookieDid(req)];
  return !!d && /^admin/i.test(likeOf(d.machine));
}
function isDesk(req) {
  return isMonitor(req) || isAdmin(req);
} // the Order desk (PO drop, drawings, BOMs, releasing PCCs, job packs): Admin stations, and Monitors for now
function isMonQA(req) {
  return isMonitor(req) || isQuote(req) || isAdmin(req);
}
function isMonQ(req) {
  return isMonitor(req) || isQuote(req);
} // Monitor or Quote: read-only things both may see (scheduler view, part history)
// MANAGEMENT stations (named 'Management 1/2'): everything. SUPERVISOR stations ('Supervisor 1/2'): the live overview + the scheduler to look at. MONITOR stations ('Monitor 1/2'): the live overview only (wall screens).
function isMonitor(req) {
  if (process.env.JOB_OPEN_UPLOAD) return true;
  var d = readDev()[cookieDid(req)];
  return !!d && /^manage/i.test(likeOf(d.machine));
}
function isSup(req) {
  if (process.env.JOB_OPEN_UPLOAD) return true;
  var d = readDev()[cookieDid(req)];
  return !!d && /^super/i.test(likeOf(d.machine));
}

// EXTRA LOCK for the sensitive pages (badges, close-out, part history, time export, screen messages): a registered Management / Quote / Admin station must ALSO enter the management PIN
// (JOB_MGMT_PIN, otherwise the settings PIN). It is kept in a cookie for JOB_LOCK_MIN idle minutes (default 20), only works for the device that entered it, and 5 wrong tries lock that IP out for 5 minutes.
var MPIN = String(process.env.JOB_MGMT_PIN || PIN),
  LOCKS = {},
  LOCKMIN = +process.env.JOB_LOCK_MIN || 20,
  mFails = {};
function sessTok(req) {
  var m = /(?:^|;\s*)msess=([^;]*)/.exec(req.headers.cookie || '');
  return m ? m[1] : '';
}
function unlocked(req) {
  if (process.env.JOB_OPEN_UPLOAD) return true;
  var t = sessTok(req),
    s = t && LOCKS[t];
  if (!s) return false;
  if (Date.now() > s.exp || s.did !== cookieDid(req)) {
    delete LOCKS[t];
    return false;
  }
  s.exp = Date.now() + LOCKMIN * 60000;
  return true;
}
function lockedApi(res) {
  return send(
    res,
    401,
    JSON.stringify({
      ok: false,
      locked: true,
      err: 'This page is locked. Reload it and enter the management PIN.'
    })
  );
}
function lockedPage(res, what) {
  return send(
    res,
    401,
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Locked</title><body style="margin:0;background:#070b14;color:#e8eef7;font:18px Arial,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh"><div style="width:340px;text-align:center"><div style="font-size:44px">&#128274;</div><h2 style="margin:6px 0">' +
      what +
      '</h2><p style="color:#8da2bd;margin:6px 0 16px">Enter the management PIN to open this page. It stays open while you use it and locks after ' +
      LOCKMIN +
      ' idle minutes.</p><input id="p" type="password" inputmode="numeric" autocomplete="off" style="width:100%;box-sizing:border-box;font-size:26px;text-align:center;padding:12px;border-radius:10px;border:2px solid rgba(255,255,255,.3);background:#0d1423;color:#fff"><div id="m" style="color:#ff8a80;min-height:24px;margin:8px 0"></div><button id="b" style="width:100%;font-size:20px;font-weight:700;padding:12px;border-radius:10px;border:0;background:#3da5ff;color:#06101f;cursor:pointer">Unlock</button></div><script>var p=document.getElementById("p"),m=document.getElementById("m");function go(){var x=new XMLHttpRequest();x.open("POST","/api/unlock");x.setRequestHeader("Content-Type","application/json");x.onload=function(){var j={};try{j=JSON.parse(x.responseText)}catch(e){}if(j.ok)location.reload();else{m.textContent=j.err||"Wrong PIN";p.value="";p.focus()}};x.onerror=function(){m.textContent="Server not reachable"};x.send(JSON.stringify({pin:p.value}))}document.getElementById("b").onclick=go;p.onkeydown=function(e){if(e.keyCode===13)go()};p.focus()</script></body>',
    'text/html; charset=utf-8'
  );
}
function todayL() {
  var d = new Date();
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
}
function readRaw(req, res, max, cb) {
  var parts = [],
    n = 0,
    dead = false;
  req.on('data', function (c) {
    if (dead) return;
    n += c.length;
    if (n > max) {
      dead = true;
      send(res, 413, '{"ok":false,"err":"That file is too big (limit ' + Math.round(max / 1e6) + ' MB)."}');
      req.destroy();
      return;
    }
    parts.push(c);
  });
  req.on('end', function () {
    if (dead) return;
    try {
      cb(Buffer.concat(parts));
    } catch (x) {
      send(res, 500, JSON.stringify({ ok: false, err: x.message }));
    }
  });
} // what the file really is, from its first bytes (a PDF renamed to .xlsx is refused)
function sniffOk(file, kind, size) {
  try {
    var fd = fs.openSync(file, 'r'),
      b = Buffer.alloc(2048),
      n = fs.readSync(fd, b, 0, 2048, 0);
    fs.closeSync(fd);
    b = b.slice(0, n);
    if (kind === 'drawing' || kind === 'ballooned')
      return b.slice(0, 4).toString('latin1') === '%PDF' || 'This is not a real PDF file.';
    if (kind === 'bom')
      return (
        (b[0] === 0x50 && b[1] === 0x4b) ||
        (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) ||
        'This is not a real Excel file.'
      );
    if (kind === 'page' || kind === 'thumb')
      return (b[0] === 0xff && b[1] === 0xd8) || 'This is not a JPEG image.';
    if (kind === 'video')
      return (
        b.slice(4, 8).toString('latin1') === 'ftyp' ||
        (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) ||
        'This is not a real mp4 or webm video.'
      );
    if (kind === 'stl') {
      var cnt = n >= 84 ? b.readUInt32LE(80) : 0;
      return (
        (size === 84 + 50 * cnt && cnt > 0) ||
        /^\s*solid/i.test(b.toString('latin1', 0, 200)) ||
        'This is not a real STL file.'
      );
    }
  } catch (e) {}
  return true;
}
function serveFile(req, res, full, ext, download, cc, dlname) {
  // with Range support so videos can be scrubbed
  fs.stat(full, function (er, st) {
    if (er || !st.isFile()) return send(res, 404, '{"ok":false}');
    var h = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': cc || 'no-cache'
      },
      m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || ''),
      s = 0,
      e = st.size - 1,
      code = 200;
    if (download)
      h['Content-Disposition'] =
        'attachment; filename="' + (dlname || path.basename(full).replace(/^[^_]*__/, '')) + '"';
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        s = +m[1];
        if (m[2]) e = Math.min(+m[2], e);
      } else {
        s = Math.max(0, st.size - +m[2]);
      }
      if (s > e) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
        return res.end();
      }
      code = 206;
      h['Content-Range'] = 'bytes ' + s + '-' + e + '/' + st.size;
    }
    h['Content-Length'] = e - s + 1;
    res.writeHead(code, h);
    fs.createReadStream(full, { start: s, end: e }).pipe(res);
  });
}

var BALLIB = path.join(UPD, 'ballooned-lib');
function balKey(pcc) {
  try {
    var j = jobOf(pcc, CACHE.byPcc.get(pcc));
    if (!j || !j.pn) return null;
    return safe2(j.pn) + '__' + safe2(j.rev || '-');
  } catch (e) {
    return null;
  }
}
function balMeta(k) {
  try {
    return JSON.parse(fs.readFileSync(path.join(BALLIB, k + '.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}
function balStore(pcc, po, name, file, replace) {
  // keep the first ballooned drawing of a part + revision; only replace when asked
  var k = balKey(pcc);
  if (!k) return;
  try {
    fs.mkdirSync(BALLIB, { recursive: true });
  } catch (e) {}
  var f = path.join(BALLIB, k + '.pdf');
  if (fs.existsSync(f)) {
    if (!replace) return;
    try {
      fs.renameSync(f, f + '.replaced-' + Date.now());
    } catch (e) {}
  }
  var j = jobOf(pcc, CACHE.byPcc.get(pcc));
  try {
    fs.copyFileSync(file, f);
    fs.writeFileSync(
      path.join(BALLIB, k + '.json'),
      JSON.stringify({ pn: j.pn, rev: j.rev || '', pcc: pcc, po: po || '', name: name, t: Date.now() })
    );
  } catch (e) {}
}
// ---- ballooned drawings: uploads/ballooned/<PO>__<PCC>__<name>_FO.pdf, one per PCC; all of a PO go into one zip ----
function safe2(s) {
  return (
    safe(s)
      .replace(/_{2,}/g, '_')
      .replace(/^_+|_+$/g, '') || 'x'
  );
}
function ballooned(po) {
  var out = [],
    dir = path.join(UPD, 'ballooned'),
    want = po == null ? null : safe2(po).toLowerCase();
  try {
    fs.readdirSync(dir).forEach(function (n) {
      if (/\.replaced-|\.part$|\.name$/.test(n)) return;
      var m = /^(.+?)__(.+?)__(.+)$/.exec(n);
      if (!m) return;
      if (want !== null && m[1].toLowerCase() !== want) return;
      try {
        var st = fs.statSync(path.join(dir, n));
        var dn = m[3];
        try {
          dn = fs.readFileSync(path.join(dir, n + '.name'), 'utf8') || dn;
        } catch (e) {}
        out.push({ po: m[1], pcc: m[2], name: dn, file: n, size: st.size, t: st.mtime.getTime() });
      } catch (e) {}
    });
  } catch (e) {}
  return out.sort(function (a, b) {
    return a.pcc < b.pcc ? -1 : a.pcc > b.pcc ? 1 : b.t - a.t;
  }); // newest first within a PCC
}
var CRCT = (function () {
  var t = [],
    c,
    n,
    k;
  for (n = 0; n < 256; n++) {
    c = n;
    for (k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b) {
  var c = 0xffffffff;
  for (var i = 0; i < b.length; i++) c = CRCT[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeZip(files) {
  // [{name, data:Buffer}] -> Buffer; stored, not compressed (PDFs are already compressed), no outside code
  var parts = [],
    cd = [],
    off = 0,
    d = new Date(),
    dt = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff,
    tm = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
  files.forEach(function (f) {
    var nm = Buffer.from(f.name, 'utf8'),
      crc = crc32(f.data),
      h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(0x0800, 6);
    h.writeUInt16LE(0, 8);
    h.writeUInt16LE(tm, 10);
    h.writeUInt16LE(dt, 12);
    h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(f.data.length, 18);
    h.writeUInt32LE(f.data.length, 22);
    h.writeUInt16LE(nm.length, 26);
    h.writeUInt16LE(0, 28);
    parts.push(h, nm, f.data);
    var c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(tm, 12);
    c.writeUInt16LE(dt, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(f.data.length, 20);
    c.writeUInt32LE(f.data.length, 24);
    c.writeUInt16LE(nm.length, 28);
    c.writeUInt32LE(off, 42);
    cd.push(c, nm);
    off += 30 + nm.length + f.data.length;
  });
  var cds = Buffer.concat(cd),
    e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(files.length, 8);
  e.writeUInt16LE(files.length, 10);
  e.writeUInt32LE(cds.length, 12);
  e.writeUInt32LE(off, 16);
  return Buffer.concat(parts.concat([cds, e]));
}
function listUploads(q) {
  var out = { drawing: null, bom: [], stl: {}, video: {} };
  function info(f) {
    try {
      var st = fs.statSync(f);
      return { size: st.size, t: st.mtime.getTime() };
    } catch (e) {
      return null;
    }
  }
  if (q.pcc) {
    var p = safe(q.pcc),
      d = info(path.join(UPD, 'drawings', p + '.pdf'));
    if (d) {
      d.name = p + '.pdf';
      try {
        d.origName = fs.readFileSync(path.join(UPD, 'drawings', p + '.name'), 'utf8');
      } catch (e) {}
      d.pages = 0;
      try {
        fs.readdirSync(path.join(UPD, 'drawings', p)).forEach(function (n) {
          if (/^p\d+\.jpg$/.test(n)) d.pages++;
        });
      } catch (e) {}
      out.drawing = d;
    }
    var bl = ballooned();
    for (var bi = 0; bi < bl.length; bi++)
      if (bl[bi].pcc === p) {
        out.ballooned = bl[bi];
        break;
      }
    try {
      fs.readdirSync(path.join(UPD, 'boms')).forEach(function (n) {
        if (n.indexOf(p + '__') === 0 && !/\.replaced-/.test(n)) {
          var i = info(path.join(UPD, 'boms', n));
          if (i) {
            i.name = n.slice(p.length + 2);
            i.file = n;
            out.bom.push(i);
          }
        }
      });
    } catch (e) {}
  }
  if (q.pn && q.rev) {
    var base = safe(q.pn) + '_' + safe(q.rev);
    function scan(dir, kind) {
      try {
        fs.readdirSync(dir).forEach(function (n) {
          var m = /^(.*?)(?:_OP([A-Za-z0-9.-]+))?\.(stl|mp4|webm|m4v)$/i.exec(n);
          if (!m || m[1] !== base) return;
          var i = info(path.join(dir, n));
          if (!i) return;
          i.name = n;
          out[kind][m[2] || 'base'] = i;
        });
      } catch (e) {}
    }
    scan(MODELS, 'stl');
    scan(VIDS, 'video');
  }
  return out;
}
// ---- releasing PCCs to the floor: the job list = sample jobs from index.html (unless JOB_NO_SAMPLES=1) + jobs released from the intake page ----
var RJC = { k: '', v: [] };
function releasedJobs() {
  readAll();
  var rk = CACHE.last + '|' + CACHE.ev.length + '|' + resetEpoch;
  if (RJC.k === rk) return RJC.v.slice(); // rebuilt only when the log has changed
  var v = releasedJobs0();
  RJC = { k: rk, v: v };
  return v.slice();
}
function releasedJobs0() {
  var m = {},
    ord = [];
  readAll().forEach(function (e) {
    if (e.type === 'job_release' && e.d && e.d.job) {
      if (!m[e.pcc]) ord.push(e.pcc);
      m[e.pcc] = e.d.job;
      m[e.pcc].released = true;
    } else if (e.type === 'job_withdraw') {
      delete m[e.pcc];
      ord = ord.filter(function (x) {
        return x !== e.pcc;
      });
    }
  });
  return ord.map(function (k) {
    return m[k];
  });
}
var jobsCache = { t: 0, v: [] },
  SCHC = { k: '', v: null },
  BDC = { k: '', v: {} };
// ---- badge registry: which card (UID read by the dock or a USB reader) belongs to which employee. badge_set events, latest per card wins ----
function badgeState() {
  readAll();
  var k = CACHE.last + '|' + CACHE.ev.length;
  if (BDC.k === k) return BDC.v;
  var m = {};
  CACHE.ev.forEach(function (e) {
    if (e.type === 'badge_set' && e.d && e.d.uid)
      m[e.d.uid] = {
        uid: e.d.uid,
        emp: e.d.emp,
        name: e.d.name,
        active: e.d.active !== false,
        role: e.d.role === 'mgmt' || e.d.role === 'head' || e.d.role === 'super' ? e.d.role : '',
        disc: e.d.role === 'head' ? String(e.d.disc || '') : '',
        by: e.byName || '',
        at: e.serverTime
      };
  });
  BDC = { k: k, v: m };
  return m;
}
// roles on a badge: 'mgmt' (management) or 'head' (head of a discipline: Mill, Lathe or Wire, at most 2 per discipline). A schedule update needs management + the head of every discipline it touches.
var SIGN_DISCS = ['Mill', 'Lathe', 'Wire'],
  SIGN_MAXHEADS = 2;
function signCheck(uids, touched) {
  var bs = badgeState(),
    seen = {},
    mg = null,
    hd = {},
    who = [];
  (Array.isArray(uids) ? uids.slice(0, 12) : []).forEach(function (u) {
    var x =
      bs[
        String(u || '')
          .toUpperCase()
          .replace(/\s/g, '')
      ];
    if (!x || !x.active || !x.role || seen[x.emp]) return;
    seen[x.emp] = 1;
    if (x.role === 'mgmt') {
      mg = mg || x;
      who.push(x);
    } else if (x.role === 'head' && SIGN_DISCS.indexOf(x.disc) > -1 && !hd[x.disc]) {
      hd[x.disc] = x;
      who.push(x);
    }
  });
  var miss = [];
  if (!mg) miss.push('Management');
  touched.forEach(function (d) {
    if (!hd[d]) miss.push('Head of ' + d);
  });
  return {
    ok: !miss.length,
    miss: miss,
    who: who.map(function (x) {
      return { uid: x.uid, emp: x.emp, name: x.name, role: x.role, disc: x.disc };
    })
  };
}
// ---- scheduler: machine allocation (op_alloc, belongs to its PCC) and the order of each machine's queue (sched_order, latest wins) ----
function schedState() {
  readAll();
  var k = CACHE.last + '|' + CACHE.ev.length;
  if (SCHC.k === k) return SCHC.v;
  var al = {},
    ord = {},
    via = {},
    rp = {};
  CACHE.ev.forEach(function (e) {
    var d = e.d || {};
    if (e.type === 'op_alloc' && e.pcc) {
      var ak = e.pcc + '|' + e.opNo,
        pv = via[ak],
        pm = al[ak],
        isP = d.via === 'programming';
      al[ak] = d.mc || '';
      via[ak] = isP ? 'prog' : 'sched';
      if (isP) delete rp[ak];
      else if (rp[ak]) {
        if ((d.mc || '') === rp[ak].from) {
          delete rp[ak];
          via[ak] = 'prog';
        } else {
          rp[ak].to = d.mc || '';
          rp[ak].by = e.byName || '';
          rp[ak].t = e.serverTime;
        }
      } else if (pv === 'prog' && pm !== (d.mc || ''))
        rp[ak] = { from: pm, to: d.mc || '', by: e.byName || '', t: e.serverTime };
    } else if (e.type === 'sched_order' && d.m) ord[d.m] = d.list || [];
  });
  SCHC = { k: k, v: { al: al, ord: ord, via: via, rp: rp } };
  return SCHC.v;
}
function progState(pcc) {
  // programming of one PCC per discipline: none / active / done
  var st = {};
  (CACHE.byPcc.get(pcc) || []).forEach(function (e) {
    if (String(e.type).indexOf('prog_') !== 0) return;
    var d = (e.d || {}).disc;
    if (!d) return;
    if (e.type === 'prog_pick' || e.type === 'prog_start') {
      if (st[d] !== 'done') st[d] = 'active';
    } else if (e.type === 'prog_drop') {
      if (st[d] === 'active') st[d] = 'none';
    } else if (e.type === 'prog_done') st[d] = 'done';
  });
  return st;
}
// ---- PO colours (v0.64): 20 fixed colours, one per PO, remembered in po-colours.json. A new PO takes the colour that has been unused longest
// and is not on any PO that currently has work on the Scheduler, so colours only repeat when more than 20 POs are active at once.
var POPAL = [
  '#3d8bfd',
  '#ff9f43',
  '#e056c8',
  '#22c7d6',
  '#f2d03b',
  '#9b6bff',
  '#ff7aa8',
  '#8fd0ff',
  '#c49a6c',
  '#b9a7ff',
  '#e8a0ff',
  '#5865f2',
  '#ffc9a0',
  '#00a6a6',
  '#d4a017',
  '#a0522d',
  '#7a8ba3',
  '#e0e0e0',
  '#6d4c9f',
  '#f0b8d0'
];
var POFILE = process.env.JOBPOCOL || path.join(DIR, 'po-colours.json'),
  POC = null;
function poLoad() {
  if (!POC) {
    try {
      POC = JSON.parse(fs.readFileSync(POFILE, 'utf8'));
    } catch (e) {
      POC = { map: {}, seen: {} };
    }
    POC.map = POC.map || {};
    POC.seen = POC.seen || {};
  }
  return POC;
}
function poActiveSet() {
  var a = {};
  ['Mill', 'Lathe', 'Wire'].forEach(function (w) {
    var b = schedBoard(w, true);
    b.machines.concat([b.unassigned]).forEach(function (c) {
      c.items.forEach(function (it) {
        if (it.po) a[it.po] = 1;
      });
    });
  });
  return a;
}
function poColourOf(po, activeFn) {
  var c = poLoad(),
    k = String(po || 'No PO');
  if (c.map[k] != null) {
    c.seen[c.map[k]] = Date.now();
    return c.map[k];
  }
  var act = activeFn(),
    used = {};
  Object.keys(act).forEach(function (p) {
    if (c.map[p] != null) used[c.map[p]] = 1;
  });
  var best = -1,
    bt = Infinity;
  for (var i = 0; i < POPAL.length; i++) {
    if (used[i]) continue;
    var t = c.seen[i] || 0;
    if (t < bt) {
      bt = t;
      best = i;
    }
  }
  if (best < 0) {
    best = Object.keys(c.map).length % POPAL.length;
  }
  c.map[k] = best;
  c.seen[best] = Date.now();
  try {
    fs.writeFileSync(POFILE, JSON.stringify(c, null, 1));
  } catch (e) {}
  return best;
}
function schedBoard(wc, noColour) {
  // every machine of one discipline with its queue; running work is locked at the top
  var jobs = allJobs(),
    FL = buildFlow(),
    SS = schedState(),
    ML = machineList()[wc] || [],
    cols = {},
    un = [],
    DEF = 0;
  ML.forEach(function (m) {
    cols[m] = [];
  });
  jobs
    .slice()
    .sort(function (a, b) {
      var ta = /^TEST-/.test(a.no) ? 0 : 1,
        tb = /^TEST-/.test(b.no) ? 0 : 1;
      return (
        ta - tb ||
        String(a.dueDate || '9').localeCompare(String(b.dueDate || '9')) ||
        String(a.no).localeCompare(String(b.no), undefined, { numeric: true })
      );
    })
    .forEach(function (j) {
      (j.route || []).forEach(function (r, idx) {
        if (r.wc !== wc || r.done) return;
        var F = FL[j.no] || {},
          f = F[r.n] || {};
        if (f.done) return;
        var owners = f.owners || [],
          helpers = f.helpers || [],
          made = 0,
          scr = 0,
          ctms = 0;
        Object.keys(f.made || {}).forEach(function (k) {
          made += Math.max(0, f.made[k]);
        });
        Object.keys(f.scr || {}).forEach(function (k) {
          scr += f.scr[k];
        });
        Object.keys(f.ct || {}).forEach(function (k) {
          if (f.ct[k].ms > 0 && (!ctms || f.ct[k].ms < ctms)) ctms = f.ct[k].ms;
        });
        var started = owners.length > 0,
          remP = Math.max(0, j.qty - made - Math.max(1, owners.length) - scr),
          remH = started ? (ctms ? (remP * ctms) / 36e5 : (r.h || 0) * (j.qty ? remP / j.qty : 1)) : r.h || 0;
        var hp = f.hp || {},
          frac = {},
          sumF = 0;
        helpers.forEach(function (h) {
          var p0 = hp[h] != null ? hp[h] / 100 : 1 / (helpers.length + 1);
          frac[h] = p0;
          sumF += p0;
        });
        sumF = Math.min(sumF, 0.95);
        var fullH = remH;
        remH = fullH * (1 - sumF);
        var pre = [];
        (j.route || []).slice(0, idx).forEach(function (x) {
          if (!x.done && !(F[x.n] && F[x.n].done)) pre.push(x.n);
        });
        var it = {
          key: j.no + '|' + r.n,
          pcc: j.no,
          rn: r.n,
          name: r.name || '',
          part: j.part,
          pn: j.pn,
          po: j.po,
          qty: j.qty,
          dueDate: j.dueDate || '',
          due: j.due || '',
          h: r.h || 0,
          remH: Math.round(remH * 100) / 100,
          started: started,
          stalled:
            started &&
            !Object.keys(f.live || {}).some(function (k) {
              return f.live[k];
            }),
          locked: started,
          test: /^TEST-/.test(j.no),
          after: pre,
          wait: pre.length,
          conf: SS.via[j.no + '|' + r.n] || '',
          rp: SS.rp[j.no + '|' + r.n] || null,
          def: DEF++,
          mc: r.mc || '',
          machine: owners[0] || '',
          split: helpers.map(function (h) {
            return { m: h, pct: Math.round(frac[h] * 100) };
          })
        };
        function hcopy(h) {
          var wk = !!((f.made && f.made[h] > 0) || (f.scr && f.scr[h]) || owners.indexOf(h) > -1);
          return Object.assign({}, it, {
            status: 'shared',
            locked: wk,
            pct: Math.round(frac[h] * 100),
            remH: Math.round(fullH * frac[h] * 100) / 100,
            split: []
          });
        }
        if (started) {
          var c = cols[owners[0]];
          (c || (c = cols[owners[0]] = [])).push(Object.assign({}, it, { status: 'running' }));
          helpers.forEach(function (h) {
            if (h !== owners[0]) (cols[h] = cols[h] || []).push(hcopy(h));
          });
        } else {
          var tgt = r.mc && cols[r.mc] ? r.mc : null;
          it.status = pre.length ? 'waiting' : 'ready';
          if (tgt) cols[tgt].push(it);
          else un.push(it);
          helpers.forEach(function (h) {
            if (cols[h]) cols[h].push(hcopy(h));
          });
        }
      });
    });
  function order(items, list) {
    // the saved order stays as it is; work that has no place in it yet (a newly released or just committed operation) goes in by due date, before the first waiting job that is due later
    var pos = {};
    (list || []).forEach(function (k, i) {
      pos[k] = i;
    });
    var P = items
      .filter(function (x) {
        return x.key in pos;
      })
      .sort(function (a, b) {
        return (b.locked ? 1 : 0) - (a.locked ? 1 : 0) || pos[a.key] - pos[b.key];
      });
    var Q = items
      .filter(function (x) {
        return !(x.key in pos);
      })
      .sort(function (a, b) {
        return (b.locked ? 1 : 0) - (a.locked ? 1 : 0) || a.def - b.def;
      });
    if (!P.length) return Q;
    Q.forEach(function (q) {
      var at = P.length;
      if (!q.locked)
        for (var k = 0; k < P.length; k++) {
          var r = P[k];
          if (r.locked) continue;
          if (String(r.dueDate || '9999') > String(q.dueDate || '9999')) {
            at = k;
            break;
          }
        }
      else {
        at = 0;
        while (at < P.length && P[at].locked) at++;
      }
      P.splice(at, 0, q);
    });
    return P;
  }
  var out = Object.keys(cols)
    .sort(byCap)
    .map(function (m) {
      var L = order(cols[m], SS.ord[m]),
        acc = 0;
      L.forEach(function (x) {
        x.startH = Math.round(acc * 100) / 100;
        acc += x.remH;
        x.endH = Math.round(acc * 100) / 100;
      });
      return { name: m, grp: capOf(m)[1], items: L, hours: Math.round(acc * 10) / 10 };
    });
  return {
    wc: wc,
    machines: out,
    unassigned: { name: 'Any ' + wc, key: '*' + wc, items: order(un, SS.ord['*' + wc]) }
  };
}
function allJobs() {
  if (Date.now() - jobsCache.t < 3000) return jobsCache.v;
  var rel = releasedJobs(),
    have = {};
  rel.forEach(function (j) {
    have[j.no] = 1;
  });
  var base = process.env.JOB_NO_SAMPLES
    ? []
    : loadJobs().filter(function (j) {
        return !have[j.no];
      });
  rel.sort(function (x, y) {
    return (/^TEST-/.test(y.no) ? 1 : 0) - (/^TEST-/.test(x.no) ? 1 : 0);
  }); // priority: test PCCs first, then released jobs, then the built-in samples
  var SS = schedState(),
    all = rel.concat(base).map(function (j) {
      // machine allocations changed on the scheduler win over the routing as released
      var r2 = null;
      (j.route || []).forEach(function (r, i) {
        var k = j.no + '|' + r.n;
        if (k in SS.al) {
          if (!r2)
            r2 = j.route.map(function (x) {
              return Object.assign({}, x);
            });
          if (SS.al[k]) r2[i].mc = SS.al[k];
          else delete r2[i].mc;
          if (SS.rp[k]) r2[i].rp = SS.rp[k];
        }
      });
      return r2 ? Object.assign({}, j, { route: r2 }) : j;
    });
  jobsCache = { t: Date.now(), v: all };
  return jobsCache.v;
}
var planCache = {};
function readPlanSheet(buf) {
  // zero-dependency .xlsx reader (zip + xml), first worksheet only
  var zlib = require('zlib'),
    E = buf.length - 22;
  while (E > 0 && buf.readUInt32LE(E) !== 0x06054b50) E--;
  if (E <= 0) throw new Error('not an xlsx file');
  var n = buf.readUInt16LE(E + 10),
    p = buf.readUInt32LE(E + 16),
    ent = {};
  for (var i = 0; i < n; i++) {
    var cm = buf.readUInt16LE(p + 10),
      cs = buf.readUInt32LE(p + 20),
      nl = buf.readUInt16LE(p + 28),
      xl = buf.readUInt16LE(p + 30),
      kl = buf.readUInt16LE(p + 32),
      lo = buf.readUInt32LE(p + 42),
      nm = buf.toString('utf8', p + 46, p + 46 + nl);
    ent[nm] = { cm: cm, cs: cs, lo: lo };
    p += 46 + nl + xl + kl;
  }
  function rd(nm) {
    var e = ent[nm];
    if (!e) return '';
    var lh = e.lo,
      d = buf.slice(
        lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28),
        lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28) + e.cs
      );
    return (e.cm === 8 ? zlib.inflateRawSync(d) : d).toString('utf8');
  }
  function un(s) {
    return String(s)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#10;/g, '\n')
      .replace(/&amp;/g, '&');
  }
  var ss = [],
    sx = rd('xl/sharedStrings.xml');
  (sx.match(/<si>[\s\S]*?<\/si>/g) || []).forEach(function (si) {
    ss.push(
      un(
        (si.match(/<t[^>]*>[\s\S]*?<\/t>/g) || [])
          .map(function (t) {
            return t.replace(/<[^>]+>/g, '');
          })
          .join('')
      )
    );
  });
  var wb = rd('xl/workbook.xml'),
    rid = (wb.match(/<sheet [^>]*r:id="([^"]+)"/) || [])[1],
    rels = rd('xl/_rels/workbook.xml.rels'),
    tg = null;
  (rels.match(/<Relationship [^>]*>/g) || []).forEach(function (r) {
    if (rid && r.indexOf('Id="' + rid + '"') > -1) tg = (r.match(/Target="([^"]+)"/) || [])[1];
  });
  var sh = rd('xl/' + String(tg || 'worksheets/sheet1.xml').replace(/^\/?(xl\/)?/, ''));
  var rows = {};
  (sh.match(/<row [^>]*>[\s\S]*?<\/row>/g) || []).forEach(function (rw) {
    var rn = +(rw.match(/ r="(\d+)"/) || [])[1],
      R = (rows[rn] = {});
    (rw.match(/<c [^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) || []).forEach(function (c) {
      var ref = (c.match(/ r="([A-Z]+)\d+"/) || [])[1],
        t = (c.match(/ t="(\w+)"/) || [])[1],
        v = (c.match(/<v>([\s\S]*?)<\/v>/) || [])[1],
        val = '';
      if (t === 's') val = ss[+v] || '';
      else if (t === 'inlineStr') val = un((c.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1] || '');
      else if (t === 'e') val = '';
      else if (v != null) val = un(v);
      val = String(val).replace(/\s+/g, ' ').trim();
      if (ref && val) R[ref] = val;
    });
  });
  function xd(s) {
    var m = /^(\d{4,6})(\.\d+)?$/.exec(s);
    if (m && +m[1] > 30000 && +m[1] < 80000)
      return new Date(Math.round((+m[1] - 25569) * 864e5)).toISOString().slice(0, 10);
    m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})$/.exec(s);
    if (m) {
      var y = +m[3];
      if (y < 100) y += 2000;
      return y + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
    }
    return '';
  }
  var out = [],
    blk = { cust: '', po: '' },
    dueCol = null,
    nums = Object.keys(rows)
      .map(Number)
      .sort(function (a, b) {
        return a - b;
      });
  nums.forEach(function (rn) {
    var R = rows[rn];
    if (/^priority$/i.test(R.A || '')) {
      blk.note = [/ongoing|urgent|hold|stop/i.test(R.H || '') ? R.H : '', (R.I || '').replace(/^#.*/, '')]
        .filter(Boolean)
        .join(' · ');
      dueCol = null;
      Object.keys(R).forEach(function (k) {
        if (/^due/i.test(R[k])) dueCol = k;
      });
      return;
    }
    if (R.E && /^\d+$/.test(R.E.replace(/\s/g, ''))) {
      var note = blk.note || '';
      out.push({
        idx: out.length,
        cust: blk.cust,
        po: blk.po,
        pn: (R.B || '').trim(),
        rev: R.C || '',
        desc: R.D || '',
        pcc: R.E.replace(/\s/g, ''),
        qty: R.G || '',
        note: note,
        due: dueCol ? xd(R[dueCol] || '') : '',
        pri: R.A || ''
      });
    } else if (R.B && R.D && !R.E) blk = { cust: R.B, po: R.D, note: '' };
  });
  return out;
}
/* The in-house general tolerance: the +/- (mm) for every size with no tolerance written, unless the drawing states its own, QC sets one for the PCC, or the quote says ISO f / c / none. Change it with JOB_GENTOL (e.g. 0.05). */
var GENTOL = /^\d*\.?\d+$/.test(String(process.env.JOB_GENTOL || ''))
  ? String(process.env.JOB_GENTOL)
  : '0.1';
function recFor(pcc) {
  // how this PCC's final inspection is reported (set on the quote): sizes recorded on every serial, or on a sample of N; and the general tolerance class of the drawing
  var r = { mode: 'sample', n: 1, gen: GENTOL };
  try {
    var qa = qAll();
    Object.keys(qa).forEach(function (k) {
      var x = qa[k],
        p =
          String(x.pcc) === String(pcc)
            ? x
            : (x.parts || []).filter(function (y) {
                return String(y.pcc) === String(pcc);
              })[0];
      if (p) {
        var rc = p.rec || x.rec;
        if (rc) {
          if (rc.mode === 'all' || rc.mode === 'sample') r.mode = rc.mode;
          if (+rc.n > 0) r.n = Math.round(+rc.n);
          if (/^(f|c|none)$/.test(rc.gen))
            r.gen =
              rc.gen; /* 'm' was the old default on every quote, so it means: use the in-house standard */
        }
      }
    });
  } catch (e) {}
  try {
    /* a general tolerance set on the drawing / by QC (gen_tol event, newest wins) beats the one chosen on the quote */
    readAll();
    (CACHE.byPcc.get(pcc) || []).forEach(function (e) {
      if (e.type === 'gen_tol' && e.d && /^([mfc]|none|\d*\.?\d+)$/.test(String(e.d.gen)))
        r.gen = String(e.d.gen);
    });
  } catch (e) {}
  return r;
}
/* ---------- inspection 3D PDF (the step3d tool: STEP model + customer drawing + QC results -> branded PDF) ----------
   Runs by itself: when a PCC's final inspection is accepted the PDF is queued, built one at a time, checked, and kept in
   uploads/reports/<PCC>/ (and copied to JOB_3DPDF_DIR when set). Failures retry on their own; a PDF that fails its own
   checks is never published; the last good PDF is kept. State of every PCC: uploads/reports/<PCC>/status.json. */
// The helper programs' Python environment lives OUTSIDE the program folder (Windows: C:\ProgramData\JobTrackerHelpers\venv, otherwise ~/.jobtracker-helpers/venv; JOB_HELPERS
// overrides), so replacing or re-extracting the job tracker folder when you update never removes the helpers. An older step3d/venv is still used when there is no outside one.
var HELPERS =
    process.env.JOB_HELPERS ||
    (process.platform === 'win32'
      ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'JobTrackerHelpers')
      : path.join(require('os').homedir(), '.jobtracker-helpers')),
  S3D = process.env.JOB_STEP3D_DIR || path.join(DIR, 'step3d'),
  PYTHON =
    process.env.JOB_PYTHON ||
    [
      path.join(HELPERS, 'venv', 'Scripts', 'python.exe'),
      path.join(HELPERS, 'venv', 'bin', 'python'),
      path.join(DIR, 'step3d', 'venv', 'Scripts', 'python.exe'),
      path.join(DIR, 'step3d', 'venv', 'bin', 'python')
    ].filter(function (f) {
      return fs.existsSync(f);
    })[0] ||
    (process.platform === 'win32' ? 'python' : 'python3'),
  RPT = path.join(UPD, 'reports'),
  R3D = { q: [], busy: null, health: null },
  R3DMIN = Math.max(2, +process.env.JOB_3DPDF_TIMEOUT_MIN || 30),
  R3DRETRY = [2, 10, 30, 120, 360]; // minutes between automatic retries
function brandJson() {
  // the company look of the PDF = the look of the tracker: logo, navy of the logo, the screen blue as accent
  var b = {
    company: 'Ti-TaMED',
    tagline: 'Precision CNC machining',
    logo: path.join(DIR, 'logo.png'),
    primary: '#273c58',
    accent: '#3da5ff',
    address: '54 Auckland Street, Paarden Eiland, Cape Town 7405',
    phone: '+27 21 510 8382',
    email: 'info@titamed.co.za',
    web: 'www.titamed.co.za',
    inspector: '',
    approver: '',
    statement:
      'We certify that the parts listed were manufactured and inspected in accordance with the purchase order and the drawing revision stated, and that the results recorded in this report are true.'
  };
  try {
    Object.assign(b, JSON.parse(fs.readFileSync(path.join(DIR, 'brand-override.json'), 'utf8')));
  } catch (e) {}
  return b;
}
function remeasure(res, items) {
  /* pass / fail of every numeric value is worked out NOW from the current tolerance (a general tolerance changed after the sizes were entered must apply to them too);
     the flag stored with the event is only what the tablet saw at the time */
  var by = {};
  items.forEach(function (i) {
    by[i.no] = i;
  });
  Object.keys(res).forEach(function (sn) {
    Object.keys(res[sn]).forEach(function (no) {
      var v = res[sn][no],
        it = by[no];
      if (it && it.spec && it.spec.kind === 'num' && v && v.v != null) v.ok = SPEC.check(it.spec, v.v);
    });
  });
}
function measData(pcc) {
  // everything the report needs about one PCC: dimensions (with limits), serial numbers, measured values
  var rec = recFor(pcc),
    items = critEff(pcc)
      .items.map(function (i) {
        return {
          no: i.no,
          pg: i.pg,
          fx: i.fx,
          fy: i.fy,
          crit: !!i.crit,
          txt: i.txt || '',
          spec: SPEC.parseSpec(i.txt || '', rec.gen)
        };
      })
      .filter(function (i) {
        return SPEC.measurable(i.txt, '');
      });
  var res = {},
    scr = {},
    ev = CACHE.byPcc.get(pcc) || [],
    last = 0;
  ev.forEach(function (e) {
    if (e.type === 'qc_meas' && e.d) {
      var r = (res[e.d.sn] = res[e.d.sn] || {});
      last = Math.max(last, e.serverTime || 0);
      if (e.d.val == null && e.d.ok == null) delete r[e.d.no];
      else r[e.d.no] = { v: e.d.val, ok: e.d.ok, by: e.byName, t: e.serverTime };
    }
    if (e.type === 'scrap' && e.d && e.d.sn != null) scr[e.d.sn] = 1;
  });
  remeasure(res, items);
  var sf = ev.filter(function (e) {
    return e.type === 'serial_set';
  })[0];
  return {
    rec: rec,
    items: items,
    res: res,
    scrapped: scr,
    serial: sf ? { start: sf.d.start, qty: sf.d.qty } : null,
    last: last
  };
}
/* ---------- 3D PDF test bench (/test3d): upload a drawing + STEP model, type sizes, see the 3D PDF. Nothing touches real jobs. ---------- */
var T3 = {},
  T3DIR = path.join(UPD, 'test3d');
function t3Dir(id) {
  return /^[a-f0-9]{12}$/.test(String(id || '')) ? path.join(T3DIR, id) : null;
}
function t3Env() {
  return Object.assign({}, process.env, ONE_THREAD, {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1'
  });
}
function t3Clean() {
  try {
    fs.readdirSync(T3DIR).forEach(function (d) {
      var f = path.join(T3DIR, d);
      if (Date.now() - fs.statSync(f).mtimeMs > 7 * 864e5) {
        try {
          fs.readdirSync(f).forEach(function (x) {
            fs.unlinkSync(path.join(f, x));
          });
          fs.rmdirSync(f);
        } catch (e) {}
      }
    });
  } catch (e) {}
}
/* ---- quote "Part assistant": read a STEP model (python jt_report.py --analyse) and hand the numbers to assist.js in the browser ---- */
var ANA = path.join(UPD, 'analyse'),
  anaBusy = 0,
  anaQ = [];
function anaRun(file, cb) {
  var buf;
  try {
    buf = fs.readFileSync(file);
  } catch (e) {
    return cb('Could not read the model file.');
  }
  var key = require('crypto').createHash('sha1').update(buf).digest('hex'),
    cf = path.join(ANA, key + '.json');
  try {
    return cb(null, JSON.parse(fs.readFileSync(cf, 'utf8')), true);
  } catch (e) {
    /* not cached */
  }
  anaQ.push(function (done) {
    var out = '',
      err = '',
      cp,
      fin = function (m, o) {
        if (fin.d) return;
        fin.d = 1;
        clearTimeout(tm);
        done();
        cb(m, o);
      };
    try {
      cp = require('child_process').spawn(
        PYTHON,
        ['-X', 'utf8', path.join(S3D, 'jt_report.py'), '--analyse', file],
        { cwd: S3D, env: t3Env(), windowsHide: true }
      );
      lowPrio(cp);
    } catch (e) {
      return fin('Could not start Python: ' + e.message);
    }
    var tm = setTimeout(function () {
      try {
        cp.kill();
      } catch (e) {}
      fin('The model took too long to read (over 2 minutes). Type the size in instead.');
    }, 120000);
    cp.stdout.on('data', function (d) {
      out += d;
    });
    cp.stderr.on('data', function (d) {
      err += d;
    });
    cp.on('error', function (e) {
      fin('Python is not installed on this computer (' + e.message + '). Type the size in instead.');
    });
    cp.on('close', function (code) {
      var o;
      try {
        o = JSON.parse(out.trim().split('\n').pop());
      } catch (e) {
        o = null;
      }
      if (code !== 0 || !o || !o.size)
        return fin(
          'Could not read the model' +
            (/No module named/.test(err)
              ? ' (a Python package is missing: see step3d/README-JOBTRACKER.txt)'
              : '') +
            '. Type the size in instead.'
        );
      try {
        fs.mkdirSync(ANA, { recursive: true });
        fs.writeFileSync(cf, JSON.stringify(o));
      } catch (e) {
        /* cache is optional */
      }
      fin(null, o);
    });
  });
  anaPump();
}
function anaPump() {
  if (anaBusy || !anaQ.length) return;
  anaBusy = 1;
  anaQ.shift()(function () {
    anaBusy = 0;
    anaPump();
  });
}
function assistCfg() {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIR, 'assist.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}
function anaRoute(req, res, url, q) {
  var j = function (o, c) {
    send(res, c || 200, JSON.stringify(o), 'application/json');
  };
  if (!isQuote(req)) return j({ ok: false, err: 'Quoting stations only.' }, 403);
  var reply = function (e, o, cached) {
    if (e) return j({ ok: false, err: e });
    j({ ok: true, a: o, cached: !!cached });
  };
  if (req.method === 'POST')
    return readRaw(req, res, 250e6, function (buf) {
      if (!/ISO-10303/.test(buf.slice(0, 2048).toString('latin1')))
        return j({ ok: false, err: 'That is not a STEP file (.step / .stp).' });
      var tmp = path.join(UPD, 'analyse-' + require('crypto').randomBytes(5).toString('hex') + '.step');
      try {
        fs.writeFileSync(tmp, buf);
      } catch (e) {
        return j({ ok: false, err: 'Could not store the file.' });
      }
      anaRun(tmp, function (e, o, c) {
        try {
          fs.unlinkSync(tmp);
        } catch (x) {}
        reply(e, o, c);
      });
    });
  var f = libList(q.pn || '', q.rev || '').filter(function (x) {
    return /\.(step|stp)$/i.test(x.name);
  })[0];
  if (!f)
    return j({
      ok: false,
      err: 'No STEP model in the part library for this part. Upload one on the Parts page, or type the size in.',
      nomodel: true
    });
  anaRun(path.join(LIB, safe2(q.pn || '') + '__' + safe2(q.rev || '-'), f.name), reply);
}
function t3Route(req, res, url, q) {
  var j = function (o, c) {
    send(res, c || 200, JSON.stringify(o));
  };
  if (url === '/api/t3d/file' && req.method === 'POST') {
    var id = q.id && t3Dir(q.id) ? q.id : require('crypto').randomBytes(6).toString('hex'),
      dir = t3Dir(id) /* the page makes the id up front so the two uploads can run at the same time */,
      kind = q.kind === 'model' ? 'model' : 'drawing';
    return readRaw(req, res, 250e6, function (buf) {
      var head = buf.slice(0, 2048).toString('latin1');
      if (kind === 'drawing' && head.slice(0, 4) !== '%PDF')
        return j({ ok: false, err: 'That is not a real PDF file.' });
      if (kind === 'model' && !/ISO-10303/.test(head))
        return j({
          ok: false,
          err: 'That is not a STEP file (.step / .stp). Export the model as STEP AP203 / AP214 / AP242.'
        });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, kind === 'model' ? 'model.step' : 'drawing.pdf'), buf);
      j({ ok: true, id: id, kind: kind, bytes: buf.length });
    });
  }
  var dir = t3Dir(q.id);
  if (!dir || !fs.existsSync(dir)) return j({ ok: false, err: 'Unknown test. Upload the files again.' }, 404);
  if (url === '/api/t3d/scan' && req.method === 'POST') {
    if (!fs.existsSync(path.join(dir, 'drawing.pdf')))
      return j({ ok: false, err: 'Upload the drawing first.' });
    if (R3D.health && !R3D.health.ok)
      return j({ ok: false, err: 'The step3d tool is not ready on the server: ' + R3D.health.err });
    var out = '',
      err = '',
      cp,
      done = false;
    var fin = function (m) {
      if (done) return;
      done = true;
      clearTimeout(tm);
      if (m) return j({ ok: false, err: m });
      var dims;
      try {
        dims = JSON.parse(out.trim().split('\n').pop());
      } catch (e) {
        return j({ ok: false, err: 'The drawing could not be read: ' + (err || out).slice(-300) });
      }
      var gen = ['f', 'm', 'c', 'none'].indexOf(q.gen) >= 0 ? q.gen : 'm',
        items = [],
        n = 0;
      dims.forEach(function (d) {
        if (!SPEC.measurable(d.txt, '')) return;
        n++;
        items.push({
          no: n,
          pg: d.pg,
          fx: d.fx,
          fy: d.fy,
          crit: false,
          txt: d.txt,
          spec: SPEC.parseSpec(d.txt, gen)
        });
      });
      fs.writeFileSync(path.join(dir, 'items.json'), JSON.stringify({ gen: gen, items: items }));
      j({ ok: true, gen: gen, items: items, found: dims.length });
    };
    try {
      cp = require('child_process').spawn(
        PYTHON,
        ['-X', 'utf8', path.join(S3D, 'jt_report.py'), '--scan', path.join(dir, 'drawing.pdf')],
        { cwd: S3D, env: t3Env(), windowsHide: true }
      );
      lowPrio(cp);
    } catch (e) {
      return fin('Could not start Python: ' + e.message);
    }
    var tm = setTimeout(function () {
      try {
        cp.kill();
      } catch (e) {}
      fin('Reading the drawing took too long.');
    }, 120000);
    cp.stdout.on('data', function (c) {
      out += c;
    });
    cp.stderr.on('data', function (c) {
      err += c;
    });
    cp.on('error', function (e) {
      fin('Could not start Python (' + PYTHON + '): ' + e.message);
    });
    cp.on('close', function () {
      fin('');
    });
    return;
  }
  if (url === '/api/t3d/build' && req.method === 'POST')
    return readBody(req, res, function (b) {
      var st = T3[q.id];
      if (st && st.state === 'running') return j({ ok: false, err: 'A build is already running.' });
      if (R3D.health && !R3D.health.ok)
        return j({ ok: false, err: 'The step3d tool is not ready on the server: ' + R3D.health.err });
      if (!fs.existsSync(path.join(dir, 'model.step')) || !fs.existsSync(path.join(dir, 'drawing.pdf')))
        return j({ ok: false, err: 'Upload both the drawing and the model.' });
      var IT;
      try {
        IT = JSON.parse(fs.readFileSync(path.join(dir, 'items.json'), 'utf8'));
      } catch (e) {
        return j({ ok: false, err: 'Read the drawing first.' });
      }
      var serials = (Array.isArray(b.serials) ? b.serials : [])
          .map(function (s) {
            return String(s)
              .replace(/[^\w.-]/g, '')
              .slice(0, 20);
          })
          .filter(Boolean)
          .slice(0, 60),
        results = {},
        cnt = 0,
        bad = [];
      if (!serials.length) return j({ ok: false, err: 'Add at least one part.' });
      serials.forEach(function (s) {
        var o = {},
          src = (b.values && b.values[s]) || {};
        IT.items.forEach(function (it) {
          var v = src[it.no];
          if (v == null || v === '') return;
          if (it.spec.kind === 'num') {
            var x = SPEC.num(v);
            if (isNaN(x)) {
              bad.push(it.no);
              return;
            }
            o[it.no] = [x];
          } else if (v === 'OK' || v === 'NG') o[it.no] = [v];
          else bad.push(it.no);
          cnt++;
        });
        if (Object.keys(o).length) results[s] = o;
      });
      if (bad.length)
        return j({ ok: false, err: 'Not a number in balloon ' + bad.slice(0, 5).join(', ') + '.' });
      if (!cnt) return j({ ok: false, err: 'Type at least one size.' });
      var brand = brandJson();
      brand.inspector = String(b.by || 'Test bench').slice(0, 40);
      fs.writeFileSync(
        path.join(dir, 'results-jt.json'),
        JSON.stringify({
          general: /^[mfc]$/.test(IT.gen) ? IT.gen : 'm',
          serials: serials.filter(function (s) {
            return results[s];
          }),
          items: IT.items,
          results: results
        })
      );
      fs.writeFileSync(path.join(dir, 'brand.json'), JSON.stringify(brand));
      var out = path.join(dir, 'report.pdf'),
        tmp = out + '.tmp.pdf',
        log = '',
        cp,
        fin2 = false;
      try {
        fs.unlinkSync(tmp);
      } catch (e) {}
      var meta = b.meta || {},
        S0 = (T3[q.id] = { state: 'running', t: Date.now(), log: '' });
      var args = [
        '-X',
        'utf8',
        path.join(S3D, 'jt_report.py'),
        path.join(dir, 'model.step'),
        '--drawing',
        path.join(dir, 'drawing.pdf'),
        '--jt',
        path.join(dir, 'results-jt.json'),
        '--out',
        tmp,
        '--brand',
        path.join(dir, 'brand.json'),
        '--part-no',
        String(meta.pn || 'TEST').slice(0, 40),
        '--rev',
        String(meta.rev || '').slice(0, 10),
        '--po',
        String(meta.po || '').slice(0, 30),
        '--customer',
        String(meta.cust || '').slice(0, 60),
        '--desc',
        String(meta.desc || 'Test bench').slice(0, 80),
        '--report-no',
        'TEST-' + q.id.slice(0, 6)
      ];
      var finish = function (code, why) {
        if (fin2) return;
        fin2 = true;
        clearTimeout(k);
        var m = /RESULT (.+?) (\d+) pages/.exec(log),
          ok = !why && code === 0 && m && fs.existsSync(tmp);
        if (ok) {
          try {
            fs.renameSync(tmp, out);
          } catch (e) {
            ok = false;
            why = e.message;
          }
        }
        S0.state = ok ? 'done' : 'error';
        S0.err = ok ? '' : why || (/ERROR (.*)/.exec(log) || [])[1] || 'The tool stopped with code ' + code;
        S0.verdict = m ? m[1] : '';
        S0.pages = m ? +m[2] : 0;
        S0.warnings = (log.match(/^WARN .*$/gm) || []).map(function (w) {
          return w.slice(5);
        });
        S0.log = log.slice(-3000);
        S0.end = Date.now();
      };
      var k = setTimeout(function () {
        try {
          cp.kill('SIGKILL');
        } catch (e) {}
        finish(-1, 'Stopped: took longer than ' + R3DMIN + ' minutes');
      }, R3DMIN * 60000);
      try {
        cp = require('child_process').spawn(PYTHON, args, { cwd: S3D, env: t3Env(), windowsHide: true });
        lowPrio(cp);
      } catch (e) {
        finish(-1, 'Could not start Python: ' + e.message);
        return j({ ok: false, err: S0.err });
      }
      var add = function (c) {
        log = (log + c).slice(-12000);
        S0.log = log.slice(-1500);
      };
      cp.stdout.on('data', add);
      cp.stderr.on('data', add);
      cp.on('error', function (e) {
        finish(-1, 'Could not start Python (' + PYTHON + '): ' + e.message);
      });
      cp.on('close', function (code) {
        finish(code);
      });
      j({ ok: true });
    });
  if (url === '/api/t3d/state') {
    var s0 = T3[q.id] || {},
      has = fs.existsSync(path.join(dir, 'report.pdf'));
    return j({
      ok: true,
      files: {
        drawing: fs.existsSync(path.join(dir, 'drawing.pdf')),
        model: fs.existsSync(path.join(dir, 'model.step'))
      },
      state: s0.state || '',
      err: s0.err || '',
      verdict: s0.verdict || '',
      pages: s0.pages || 0,
      warnings: s0.warnings || [],
      log: s0.state === 'running' || s0.state === 'error' ? (s0.log || '').slice(-1500) : '',
      pdf: has && s0.state !== 'running'
    });
  }
  if (url === '/api/t3d/pdf') {
    var pf = path.join(dir, 'report.pdf');
    if (!fs.existsSync(pf)) return send(res, 404, 'Not built');
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="test_inspection_3D.pdf"',
      'Cache-Control': 'no-store'
    });
    return fs.createReadStream(pf).pipe(res);
  }
  j({ ok: false }, 404);
}
function lowPrio(cp) {
  /* the 3D / model tools are heavy: run them at idle priority so the tablets and the scheduler never wait for them */
  try {
    if (cp && cp.pid) require('os').setPriority(cp.pid, 19);
  } catch (e) {}
}
var ONE_THREAD = {
  OMP_NUM_THREADS: '1',
  MKL_NUM_THREADS: '1',
  OPENBLAS_NUM_THREADS: '1',
  NUMEXPR_NUM_THREADS: '1'
}; /* leaves a core free for the server */
function r3dDir(pcc) {
  return path.join(RPT, safe(pcc));
}
function r3dReadSt(pcc) {
  try {
    return JSON.parse(fs.readFileSync(path.join(r3dDir(pcc), 'status.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}
function r3dWriteSt(pcc, o) {
  try {
    fs.mkdirSync(r3dDir(pcc), { recursive: true });
    var f = path.join(r3dDir(pcc), 'status.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify(o));
    fs.renameSync(f + '.tmp', f);
  } catch (e) {
    console.log('3D PDF: cannot save status for ' + pcc + ': ' + e.message);
  }
}
function r3dFinalsAt(pcc) {
  var t = 0;
  (CACHE.byPcc.get(pcc) || []).forEach(function (e) {
    if (e.type === 'qc_release' && e.d && e.d.kind === 'finals') t = Math.max(t, e.serverTime || 0);
  });
  return t;
}
function r3dPlan(pcc) {
  // what a build of this PCC would use right now. err = it cannot be built yet (and why); the hash changes whenever anything that goes into the PDF changes
  var j =
      allJobs().filter(function (x) {
        return String(x.no || x.pcc) === String(pcc);
      })[0] || {},
    out = path.join(r3dDir(pcc), safe(pcc) + '_inspection_3D.pdf'),
    model = '',
    pdf = path.join(UPD, 'drawings', safe(pcc) + '.pdf'),
    P = { j: j, out: out, dir: r3dDir(pcc) };
  libList(j.pn, j.rev).forEach(function (f) {
    if (!model && /\.(step|stp)$/i.test(f.name)) model = f.name;
  });
  P.model = model;
  P.modelPath = model ? path.join(LIB, safe2(j.pn) + '__' + safe2(j.rev || '-'), model) : '';
  P.drawing = fs.existsSync(pdf) ? pdf : '';
  var md = (P.md = measData(pcc));
  if (!P.j.pn) {
    P.err = 'PCC is not a released job';
    P.kind = 'skip';
    return P;
  }
  if (!md.items.length) {
    P.err = 'No ballooned drawing with readable dimensions is on file: nothing was measured on the tablets';
    P.kind = 'skip';
    return P;
  }
  if (!md.serial) {
    P.err = 'Serial numbers are not set';
    P.kind = 'blocked';
    return P;
  }
  if (!P.model) {
    P.err = 'No STEP model (.step / .stp) in the part library for ' + j.pn + ' rev ' + (j.rev || '-');
    P.kind = 'blocked';
    return P;
  }
  if (!P.drawing) {
    P.err = 'No customer drawing PDF on file for this PCC';
    P.kind = 'blocked';
    return P;
  }
  var inItems = {};
  md.items.forEach(function (i) {
    inItems[i.no] = 1;
  });
  var serials = [],
    results = {},
    all = md.rec.mode === 'all';
  for (var i = 0; i < md.serial.qty; i++) {
    var n = md.serial.start + i;
    if (md.scrapped[n]) continue;
    var r = md.res[n],
      has =
        r &&
        Object.keys(r).filter(function (no) {
          return inItems[no];
        })
          .length; /* only balloons that are still a measured dimension: a value recorded for a balloon that was removed or is now a note is left out */
    if (!all && !has) continue;
    serials.push(String(n));
    if (has) {
      var o = (results[n] = {});
      Object.keys(r).forEach(function (no) {
        if (!inItems[no]) return;
        var v = r[no];
        o[no] = [v.v != null ? v.v : v.ok ? 'OK' : 'NG'];
      });
    }
  }
  if (!Object.keys(results).length) {
    P.err = 'No sizes have been recorded yet';
    P.kind = 'blocked';
    return P;
  }
  P.serials = serials;
  P.results = results;
  P.expected = 0;
  P.fails = 0;
  Object.keys(results).forEach(function (s) {
    Object.keys(results[s]).forEach(function (no) {
      P.expected++;
      if (md.res[s][no].ok === false) P.fails++;
    });
  });
  var who = {};
  Object.keys(md.res).forEach(function (n) {
    Object.keys(md.res[n]).forEach(function (no) {
      if (md.res[n][no].by) who[md.res[n][no].by] = 1;
    });
  });
  P.brand = brandJson();
  if (!P.brand.inspector) P.brand.inspector = Object.keys(who).slice(0, 3).join(', ');
  var st = null,
    sd = null;
  try {
    st = fs.statSync(P.modelPath);
    sd = fs.statSync(P.drawing);
  } catch (e) {
    P.err = 'Model or drawing file cannot be read';
    P.kind = 'blocked';
    return P;
  }
  P.payload = {
    pcc: pcc,
    general: /^[mfc]$/.test(md.rec.gen) ? md.rec.gen : 'm',
    gentol: md.rec.gen,
    serials: serials,
    items: md.items,
    results: results
  };
  P.hash = require('crypto')
    .createHash('sha1')
    .update(
      JSON.stringify([P.payload, st.size, Math.round(st.mtimeMs), sd.size, Math.round(sd.mtimeMs), P.brand])
    )
    .digest('hex')
    .slice(0, 16);
  return P;
}
function r3dInfo(pcc) {
  var P = r3dPlan(pcc),
    st = r3dReadSt(pcc) || {},
    bt = 0;
  try {
    bt = fs.statSync(P.out).mtimeMs;
  } catch (e) {}
  var q = R3D.q.indexOf(pcc) >= 0 || R3D.busy === pcc;
  return {
    P: P,
    st: st,
    built: bt,
    stale: !!bt && !!P.hash && st.hash !== P.hash,
    queued: q,
    running: R3D.busy === pcc
  };
}
function r3dEnqueue(pcc, manual) {
  // idempotent: a PCC is in the queue at most once
  if (R3D.busy === pcc || R3D.q.indexOf(pcc) >= 0) return { ok: true, already: true };
  var st = r3dReadSt(pcc) || {};
  if (manual) {
    st.attempts = 0;
  }
  st.state = 'queued';
  st.t = Date.now();
  r3dWriteSt(pcc, st);
  R3D.q.push(pcc);
  setImmediate(r3dPump);
  return { ok: true };
}
function r3dFail(pcc, st, err, log, kind) {
  // kind: 'blocked' (waits for someone to supply a file: re-checked every 30 min) or 'error' (retried with growing gaps)
  st.attempts = (st.attempts || 0) + 1;
  st.err = String(err).slice(0, 400);
  st.log = String(log || '').slice(-3000);
  st.end = Date.now();
  if (kind === 'blocked' || kind === 'skip') {
    st.state = kind;
    st.next = Date.now() + (kind === 'skip' ? 24 * 36e5 : 30 * 6e4);
  } else {
    st.state = 'error';
    st.next = Date.now() + R3DRETRY[Math.min(st.attempts - 1, R3DRETRY.length - 1)] * 6e4;
  }
  r3dWriteSt(pcc, st);
  console.log(
    '3D PDF ' +
      pcc +
      ': ' +
      st.state.toUpperCase() +
      ' (' +
      st.err +
      ')' +
      (st.state === 'error' ? ' retry in ' + Math.round((st.next - Date.now()) / 6e4) + ' min' : '')
  );
}
function r3dPump() {
  if (R3D.busy || !R3D.q.length) return;
  var pcc = R3D.q.shift(),
    st = r3dReadSt(pcc) || {},
    P;
  try {
    P = r3dPlan(pcc);
  } catch (e) {
    r3dFail(pcc, st, 'Could not prepare: ' + e.message, '', 'error');
    return setImmediate(r3dPump);
  }
  if (P.err) {
    r3dFail(pcc, st, P.err, '', P.kind);
    return setImmediate(r3dPump);
  }
  if (R3D.health && !R3D.health.ok) {
    r3dFail(pcc, st, 'The step3d tool is not ready on this server: ' + R3D.health.err, '', 'blocked');
    return setImmediate(r3dPump);
  }
  var tmp = P.out + '.tmp.pdf',
    log = '',
    done = false;
  try {
    fs.mkdirSync(P.dir, { recursive: true });
    fs.writeFileSync(path.join(P.dir, 'results-jt.json'), JSON.stringify(P.payload));
    fs.writeFileSync(path.join(P.dir, 'brand.json'), JSON.stringify(P.brand));
    try {
      fs.unlinkSync(tmp);
    } catch (e) {}
  } catch (e) {
    r3dFail(pcc, st, e.message, '', 'error');
    return setImmediate(r3dPump);
  }
  var d8 = new Date().toISOString().slice(0, 10).replace(/-/g, ''),
    j = P.j,
    args = [
      '-X',
      'utf8',
      path.join(S3D, 'jt_report.py'),
      P.modelPath,
      '--drawing',
      P.drawing,
      '--jt',
      path.join(P.dir, 'results-jt.json'),
      '--out',
      tmp,
      '--brand',
      path.join(P.dir, 'brand.json'),
      '--part-no',
      String(j.pn || ''),
      '--rev',
      String(j.rev && j.rev !== '-' ? j.rev : ''),
      '--po',
      String(j.po || ''),
      '--customer',
      String(j.cust || ''),
      '--desc',
      String(j.part || ''),
      '--report-no',
      'IR-' + safe(pcc) + '-' + d8
    ];
  st.state = 'running';
  st.t = Date.now();
  st.hash0 = P.hash;
  r3dWriteSt(pcc, st);
  R3D.busy = pcc;
  var cp,
    env = Object.assign({}, process.env, ONE_THREAD, {
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONDONTWRITEBYTECODE: '1'
    });
  function finish(code, why) {
    if (done) return;
    done = true;
    clearTimeout(kill);
    R3D.busy = null;
    var m = /RESULT (.+?) (\d+) pages/.exec(log),
      cr = /CARRIED (\d+)\/(\d+)/.exec(log),
      warns = (log.match(/^WARN .*$/gm) || []).map(function (w) {
        return w.slice(5);
      }),
      err = '';
    var size = 0;
    try {
      size = fs.statSync(tmp).size;
    } catch (e) {}
    if (why) err = why;
    else if (code !== 0) {
      var lastL = String(log || '')
        .trim()
        .split('\n')
        .pop()
        .trim()
        .slice(0, 200); /* the tool's last line: the Python error, e.g. "KeyError: 3" */
      err = 'The tool stopped with code ' + code + (lastL ? ' (' + lastL + ')' : '');
    } else if (!m) err = 'The tool finished without a result line';
    else if (size < 20000) err = 'The PDF is empty or too small (' + size + ' bytes)';
    else if (!cr || +cr[1] !== +cr[2] || +cr[2] !== P.expected)
      err =
        'Not every measured value reached the PDF (' +
        (cr ? cr[1] + ' of ' + cr[2] : 'unknown') +
        ', expected ' +
        P.expected +
        ')';
    else if (P.fails > 0 && !/NON-CONFORMING/.test(m[1]))
      err =
        'The PDF verdict (' +
        m[1] +
        ') disagrees with the tablets (' +
        P.fails +
        ' failed value' +
        (P.fails === 1 ? '' : 's') +
        ')';
    else if (P.fails === 0 && /NON-CONFORMING/.test(m[1]))
      err = 'The PDF says NON-CONFORMING but the tablets recorded no failed value';
    if (err) {
      try {
        fs.unlinkSync(tmp);
      } catch (e) {}
      r3dFail(pcc, st, err, log, 'error');
      return setImmediate(r3dPump);
    }
    try {
      if (fs.existsSync(P.out)) {
        try {
          fs.copyFileSync(P.out, P.out + '.prev');
        } catch (e) {}
      }
      fs.renameSync(tmp, P.out);
    } catch (e) {
      r3dFail(pcc, st, 'Could not save the PDF: ' + e.message, log, 'error');
      return setImmediate(r3dPump);
    }
    st.state = 'done';
    st.hash = P.hash;
    st.verdict = m[1];
    st.pages = +m[2];
    st.attempts = 0;
    st.err = '';
    st.end = Date.now();
    st.warnings = warns;
    st.log = log.slice(-3000);
    st.next = 0;
    r3dWriteSt(pcc, st);
    console.log(
      '3D PDF ' +
        pcc +
        ': built, ' +
        m[1] +
        ', ' +
        m[2] +
        ' pages' +
        (warns.length ? ', ' + warns.length + ' warning(s)' : '')
    );
    if (process.env.JOB_3DPDF_DIR) {
      try {
        fs.mkdirSync(process.env.JOB_3DPDF_DIR, { recursive: true });
        var cf = path.join(
          process.env.JOB_3DPDF_DIR,
          safe(j.pn || 'part') + '_' + safe(pcc) + '_inspection_3D.pdf'
        );
        fs.copyFileSync(P.out, cf + '.tmp');
        fs.renameSync(cf + '.tmp', cf);
      } catch (e) {
        console.log('3D PDF ' + pcc + ': could not copy to JOB_3DPDF_DIR: ' + e.message);
      }
    }
    setImmediate(r3dPump);
  }
  var kill = setTimeout(function () {
    try {
      cp.kill('SIGKILL');
    } catch (e) {}
    finish(-1, 'Stopped: took longer than ' + R3DMIN + ' minutes');
  }, R3DMIN * 60000);
  try {
    cp = require('child_process').spawn(PYTHON, args, { cwd: S3D, env: env, windowsHide: true });
    lowPrio(cp);
  } catch (e) {
    return finish(-1, 'Could not start ' + PYTHON + ': ' + e.message);
  }
  var add = function (c) {
    log = (log + c).slice(-12000);
    st.log = log.slice(-1500);
  };
  cp.stdout.on('data', add);
  cp.stderr.on('data', add);
  cp.on('error', function (e) {
    finish(
      -1,
      'Could not start ' + PYTHON + ': ' + e.message + ' (set JOB_PYTHON to the full path of python.exe)'
    );
  });
  cp.on('close', function (code) {
    finish(code);
  });
}
function r3dHealth(cb) {
  // is the tool installed and are all its packages importable? run at start and every 6 hours
  var fin = function (h) {
    R3D.health = h;
    h.t = Date.now();
    if (cb) cb(h);
  };
  var need = ['step2pdf3d.py', 'batchreport.py', 'jt_report.py'].filter(function (f) {
    return !fs.existsSync(path.join(S3D, f));
  });
  if (need.length) return fin({ ok: false, err: 'missing in the step3d folder: ' + need.join(', ') });
  var out = '',
    cp;
  try {
    cp = require('child_process').spawn(
      PYTHON,
      ['-X', 'utf8', path.join(S3D, 'jt_report.py'), '--selfcheck'],
      {
        cwd: S3D,
        env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' }),
        windowsHide: true
      }
    );
  } catch (e) {
    return fin({ ok: false, err: 'Python not found (' + PYTHON + '): ' + e.message });
  }
  var t = setTimeout(function () {
    try {
      cp.kill();
    } catch (e) {}
  }, 60000);
  cp.stdout.on('data', function (c) {
    out += c;
  });
  cp.stderr.on('data', function (c) {
    out += c;
  });
  cp.on('error', function (e) {
    clearTimeout(t);
    fin({
      ok: false,
      err:
        'Python not found (' + PYTHON + '): ' + e.message + '. Install Python 3.10 to 3.12 or set JOB_PYTHON.'
    });
  });
  cp.on('close', function () {
    clearTimeout(t);
    var j = null;
    try {
      j = JSON.parse(out.trim().split('\n').pop());
    } catch (e) {}
    if (!j) return fin({ ok: false, err: 'Self-check gave no answer: ' + out.slice(-300) });
    fin(
      j.ok
        ? { ok: true, python: j.python, warn: j.warn || [] }
        : {
            ok: false,
            err:
              'missing Python packages: ' +
              (j.missing || []).join(', ') +
              '  (pip install ' +
              (j.pip || '') +
              ')'
          }
    );
  });
}
function r3dSweep() {
  // every 5 minutes: queue every PCC whose final inspection is accepted and whose PDF is missing, out of date, or due a retry. Survives restarts: all state is on disk.
  try {
    var cut = Date.now() - 30 * 864e5,
      now = Date.now();
    CACHE.byPcc.forEach(function (ev, pcc) {
      var fa = r3dFinalsAt(pcc);
      if (!fa || fa < cut || R3D.q.indexOf(pcc) >= 0 || R3D.busy === pcc) return;
      var st = r3dReadSt(pcc);
      if (st && st.state === 'running' && now - (st.t || 0) < (R3DMIN + 5) * 6e4) return; // another run in progress (or this process restarted: after the timeout it is retried)
      if (!st) return void r3dEnqueue(pcc);
      if (st.state === 'done') {
        var P = r3dPlan(pcc);
        if (P.hash && P.hash !== st.hash) r3dEnqueue(pcc);
        return;
      }
      if (st.state === 'queued' || st.state === 'running' || (st.next || 0) <= now) r3dEnqueue(pcc);
    });
  } catch (e) {
    console.log('3D PDF sweep: ' + e.message);
  }
}
function r3dStartup() {
  t3Clean();
  r3dHealth(function (h) {
    console.log(
      '3D PDF tool    : ' +
        (h.ok
          ? 'ready (' + h.python + ')' + (h.warn && h.warn.length ? '  NOTE: ' + h.warn.join('; ') : '')
          : 'NOT READY - ' + h.err)
    );
    if (h.ok) r3dSweep();
  });
  setInterval(r3dSweep, 5 * 60000).unref();
  setInterval(function () {
    r3dHealth(function (h) {
      if (!h.ok) console.log('3D PDF tool    : NOT READY - ' + h.err);
      else r3dSweep();
    });
  }, 6 * 36e5).unref();
}
function critEff(pcc) {
  // critical dimensions of a PCC's part + revision, each with the operation it is measured on (unmoved ones go to the last machining operation)
  var k = balKey(pcc || ''),
    c = { items: [], assign: {} };
  if (!k) return { items: [], assign: {}, auto: [] };
  try {
    c = JSON.parse(fs.readFileSync(path.join(UPD, 'crit', k + '.json'), 'utf8'));
  } catch (x) {}
  var A = JSON.parse(JSON.stringify(c.assign || {})),
    seen = {};
  Object.keys(A).forEach(function (o) {
    A[o].forEach(function (n) {
      seen[n] = 1;
    });
  });
  var free = (c.items || [])
    .filter(function (i) {
      return i.crit && !seen[i.no];
    })
    .map(function (i) {
      return i.no;
    });
  if (free.length) {
    var j = allJobs().filter(function (x) {
        return x.no === String(pcc);
      })[0],
      r = j
        ? (j.route || []).filter(function (r) {
            return /^(Mill|Lathe|Wire)/i.test(r.wc || '');
          })
        : [],
      l = r[r.length - 1];
    if (l) {
      A[String(l.n)] = (A[String(l.n)] || []).concat(free);
    }
  }
  return { items: c.items || [], assign: A, auto: free, t: c.t || 0, by: c.by || '' };
}
function cleanJob(b) {
  // checks what the intake page sends before a PCC goes to the floor
  function str(v, n) {
    return String(v == null ? '' : v)
      .trim()
      .slice(0, n);
  }
  var no = str(b.pcc, 40),
    pn = str(b.pn, 40),
    qty = Math.round(+b.qty),
    dd = str(b.dueDate, 10),
    WC = ['Mill', 'Lathe', 'Wire', 'Heat treat'];
  if (!/^[A-Za-z0-9._-]+$/.test(no))
    return { err: 'The PCC number may only use letters, numbers, dot, dash and underscore.' };
  if (!pn) return { err: 'Part number is needed.' };
  if (!(qty >= 1 && qty <= 100000)) return { err: 'Quantity must be 1 or more.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dd) || isNaN(new Date(dd + 'T12:00:00').getTime()))
    return { err: 'A due date is needed.' };
  if (!Array.isArray(b.route) || !b.route.length || b.route.length > 30)
    return { err: 'Add at least one operation to the routing.' };
  var seen = {},
    route = [];
  for (var i = 0; i < b.route.length; i++) {
    var r = b.route[i],
      n = Math.round(+r.n * 10) / 10,
      h = +r.h;
    if (!(n > 0 && n < 10000))
      return { err: 'Operation ' + (i + 1) + ': the operation number is not valid.' };
    if (seen[n]) return { err: 'Operation number ' + n + ' is used twice.' };
    if (WC.indexOf(r.wc) < 0) return { err: 'Operation ' + n + ': choose Mill, Lathe, Wire or Heat treat.' };
    if (!(h > 0 && h <= 1000)) return { err: 'Operation ' + n + ': enter the estimated hours.' };
    var mc = str(r.mc, 24);
    if (mc && (machineList()[r.wc] || []).indexOf(mc) < 0)
      return { err: 'Operation ' + n + ': ' + mc + ' is not a ' + r.wc + ' machine.' };
    seen[n] = 1;
    route.push({
      n: n,
      wc: r.wc,
      mc: mc,
      name: str(r.name, 60) || r.wc + ' operation',
      h: Math.round(h * 100) / 100,
      cam: +r.cam > 0 && +r.cam < 6000 ? Math.round(+r.cam * 100) / 100 : undefined
    });
  }
  route.sort(function (a, c) {
    return a.n - c.n;
  });
  var tot = 0;
  route.forEach(function (r) {
    tot += r.h;
  });
  return {
    job: {
      no: no,
      po: str(b.po, 40) || 'No PO',
      cust: str(b.cust, 60),
      pn: pn,
      part: str(b.part, 80) || pn,
      qty: qty,
      rev: str(b.rev, 8) || '-',
      due: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(dd + 'T12:00:00').getDay()],
      dueDate: dd,
      h: Math.round(tot * 100) / 100,
      route: route
    }
  };
}
// ---- video shrinking: if ffmpeg (free) is installed on the server PC, every uploaded video is re-encoded in the background to a small
// H.264 mp4 (max 960 px wide, 24 fps, no sound, fast-start). The original is replaced only if the small one is smaller and plays.
var FFMPEG = process.env.JOBFFMPEG || 'ffmpeg',
  HASFF = false,
  vidBusy = [],
  vidRun = false,
  VIDSTAT = {};
try {
  HASFF = require('child_process').spawnSync(FFMPEG, ['-version'], { timeout: 5000 }).status === 0;
} catch (e) {}
function videoShrink(file) {
  vidBusy.push(file);
  VIDSTAT[path.basename(file)] = 'queued';
  vidNext();
}
function vidNext() {
  if (vidRun || !vidBusy.length || !HASFF) return;
  vidRun = true;
  var f = vidBusy.shift(),
    nm = path.basename(f),
    out = f.replace(/\.[^.]+$/, '') + '.small.mp4',
    fin = f.replace(/\.[^.]+$/, '') + '.mp4',
    before = 0;
  try {
    before = fs.statSync(f).size;
  } catch (e) {
    vidRun = false;
    return vidNext();
  }
  VIDSTAT[nm] = 'shrinking';
  var p = require('child_process').spawn(
    FFMPEG,
    [
      '-y',
      '-i',
      f,
      '-vf',
      "scale='min(960,iw)':-2,fps=24",
      '-an',
      '-c:v',
      'libx264',
      '-profile:v',
      'baseline',
      '-level',
      '3.1',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      '28',
      '-preset',
      'veryfast',
      '-movflags',
      '+faststart',
      out
    ],
    { stdio: 'ignore' }
  );
  p.on('error', function () {
    VIDSTAT[nm] = 'ffmpeg failed';
    vidRun = false;
    vidNext();
  });
  p.on('close', function (code) {
    try {
      var after = code === 0 ? fs.statSync(out).size : 0;
      if (code === 0 && after > 0 && after < before) {
        if (process.env.JOB_KEEP_ORIGINALS) fs.renameSync(f, f + '.original-' + Date.now());
        else fs.unlinkSync(f);
        if (fin !== f) {
          try {
            fs.unlinkSync(fin);
          } catch (e) {}
        }
        fs.renameSync(out, fin);
        VIDSTAT[nm] = 'shrunk ' + Math.round(before / 1e6) + ' MB to ' + Math.round(after / 1e6) + ' MB';
        console.log('Video ' + nm + ': ' + VIDSTAT[nm] + '');
      } else {
        try {
          fs.unlinkSync(out);
        } catch (e) {}
        VIDSTAT[nm] = code === 0 ? 'already small, kept as is' : 'could not shrink, kept as is';
      }
    } catch (e) {
      VIDSTAT[nm] = 'could not shrink, kept as is';
    }
    vidRun = false;
    vidNext();
  });
}
function doUpload(req, res, q) {
  var kind = q.kind,
    ext = path.extname(q.name || '').toLowerCase();
  if (!UPOK[kind] || UPOK[kind].indexOf(ext) < 0)
    return send(res, 400, JSON.stringify({ ok: false, err: 'That file type is not accepted here.' }));
  var dest, dir;
  if (kind === 'page' || kind === 'thumb') {
    var pn = kind === 'thumb' ? 1 : +q.page;
    if (!q.pcc || !(pn >= 1 && pn <= 20))
      return send(res, 400, JSON.stringify({ ok: false, err: 'Bad page.' }));
    dir = path.join(UPD, 'drawings', safe(q.pcc));
    mkdirp(dir);
    if (kind === 'page' && q.reset) {
      try {
        fs.readdirSync(dir).forEach(function (n) {
          if (/^p\d+\.jpg$/.test(n)) fs.unlinkSync(path.join(dir, n));
        });
      } catch (e) {}
    } // page pictures are made from the PDF, the PDF itself is kept
    dest = path.join(dir, kind === 'thumb' ? 't.jpg' : 'p' + pn + '.jpg');
  } else if (kind === 'ballooned') {
    if (!q.pcc) return send(res, 400, JSON.stringify({ ok: false, err: 'A PCC number is needed.' }));
    dir = path.join(UPD, 'ballooned');
    dest = path.join(dir, safe2(q.po || 'NOPO') + '__' + safe2(q.pcc) + '__' + safe2(path.basename(q.name)));
  } else if (kind === 'model') {
    // customer model files live ONCE, in the part library by part + revision
    if (!q.pn) return send(res, 400, JSON.stringify({ ok: false, err: 'A part number is needed.' }));
    dir = path.join(LIB, safe2(q.pn) + '__' + safe2(q.rev || '-'));
    dest = path.join(dir, safe2(path.basename(q.name)));
  } else if (kind === 'stl' || kind === 'video') {
    if (!q.pn || !q.rev || !q.op)
      return send(res, 400, JSON.stringify({ ok: false, err: 'Part, revision and operation are needed.' }));
    var base = safe(q.pn) + '_' + safe(q.rev) + '_OP' + safe(q.op);
    dir = kind === 'stl' ? MODELS : VIDS;
    dest = path.join(dir, base + (kind === 'stl' ? '.stl' : ext));
  } else {
    if (!q.pcc) return send(res, 400, JSON.stringify({ ok: false, err: 'A PCC number is needed.' }));
    dir = path.join(UPD, kind === 'drawing' ? 'drawings' : 'boms');
    dest = path.join(dir, safe(q.pcc) + (kind === 'drawing' ? '.pdf' : '__' + safe(path.basename(q.name))));
  }
  mkdirp(dir);
  var tmp = dest + '.part',
    ws = fs.createWriteStream(tmp),
    n = 0,
    dead = false;
  function fail(code, msg) {
    if (dead) return;
    dead = true;
    try {
      ws.destroy();
    } catch (e) {}
    try {
      fs.unlinkSync(tmp);
    } catch (e) {}
    if (!res.headersSent) send(res, code, JSON.stringify({ ok: false, err: msg }));
    try {
      req.destroy();
    } catch (e) {}
  }
  req.on('data', function (c) {
    n += c.length;
    if (n > UPLIM[kind]) fail(413, 'File is too large (limit ' + Math.round(UPLIM[kind] / 1e6) + ' MB).');
  });
  req.on('aborted', function () {
    fail(499, 'cancelled');
  });
  req.pipe(ws);
  ws.on('error', function () {
    fail(500, 'Could not save the file on the server.');
  });
  ws.on('finish', function () {
    if (dead) return;
    var sn = sniffOk(tmp, kind, n);
    if (sn !== true) return fail(415, sn + ' It was not saved.');
    try {
      var old = kind === 'page' || kind === 'thumb' ? [] : [dest];
      if (kind === 'video')
        ['.mp4', '.webm', '.m4v'].forEach(function (x) {
          old.push(dest.replace(/\.[^.]+$/, x));
        });
      if (kind === 'ballooned')
        ballooned().forEach(function (b) {
          if (b.pcc === safe2(q.pcc)) {
            old.push(path.join(dir, b.file));
            try {
              fs.unlinkSync(path.join(dir, b.file + '.name'));
            } catch (e) {}
          }
        }); // one ballooned drawing per PCC
      old.forEach(function (o) {
        if (fs.existsSync(o)) fs.renameSync(o, o + '.replaced-' + Date.now());
      }); // a replaced file is kept, never deleted
      fs.renameSync(tmp, dest);
      if (kind === 'ballooned')
        balStore(
          q.pcc,
          q.po,
          String(q.name || '')
            .replace(/[\\/:*?"<>|]/g, '_')
            .slice(0, 200),
          dest,
          q.replace === '1'
        );
      if (kind === 'ballooned') {
        try {
          fs.writeFileSync(
            dest + '.name',
            String(q.name || '')
              .replace(/[\\/:*?"<>|]/g, '_')
              .slice(0, 200)
          );
        } catch (e) {}
      } // keeps the real file name, spaces and all
      if (kind === 'drawing') {
        ballooned().forEach(function (b) {
          if (b.pcc === safe2(q.pcc)) {
            try {
              fs.renameSync(
                path.join(UPD, 'ballooned', b.file),
                path.join(UPD, 'ballooned', b.file + '.replaced-' + Date.now())
              );
              fs.unlinkSync(path.join(UPD, 'ballooned', b.file + '.name'));
            } catch (e) {}
          }
        });
      } // a new drawing retires the old ballooned copy (and its old file name) straight away
      if (kind === 'drawing') {
        try {
          fs.writeFileSync(dest.replace(/\.pdf$/, '.name'), String(q.name || '').slice(0, 200));
        } catch (e) {}
      } // the name the drawing had when it was dropped: the ballooned copy is called <that name>_FO.pdf
      if (kind !== 'page' && kind !== 'thumb')
        appendEvent({
          eid: 'up-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
          type: 'file_upload',
          station: q.station || 'UPLOAD',
          pcc: q.pcc || '',
          pn: q.pn || '',
          rev: q.rev || '',
          opNo: q.op ? +q.op || q.op : null,
          byName: q.by || '',
          d: { kind: kind, name: q.name, size: n, po: q.po || '' },
          serverTime: Date.now(),
          lateBy: 0
        });
      if (kind === 'video' && HASFF) videoShrink(dest);
      send(res, 200, JSON.stringify({ ok: true, size: n, shrinking: kind === 'video' && HASFF }));
    } catch (x) {
      fail(500, 'Could not save the file on the server.');
    }
  });
}
// per PCC, per routing number: who started it, who was given it (shared), parts made and scrapped per machine (the pool), and whether it is complete
// ---- job cycle time: the running-timer time per part, measured on batch parts 3, 4 and 5 (first article is part 1, part 2 may still be optimised).
// Batch counts are the points: part 2 is batch count 1, so parts 3 to 5 are the span from the first count >= 1 to the first count >= 4.
// A +5 button press is fine: the span is measured in parts, not in button presses. The time is RUNNING time only (stops, breaks and lunch are left out).
var CSTOP = {
  timer_stop: 1,
  sign: 1,
  fa_sent: 1,
  op_complete: 1,
  break_start: 1,
  shift_end: 1,
  pcc_complete: 1
};
function cycleCalc(evs, station, op) {
  var open = 0,
    acc = 0,
    cum = 0,
    pts = [];
  evs.forEach(function (e) {
    if (e.station !== station) return;
    var t = eff(e),
      d = e.d || {};
    if (CSTOP[e.type] && !(e.type === 'break_start' && d.run)) {
      if (open) {
        acc += Math.max(0, t - open);
        open = 0;
      }
      return;
    }
    if (e.type === 'timer_start' && d.k === 'running' && e.opNo == op) {
      if (!open) open = t;
      return;
    }
    if (e.type === 'timer_start') {
      if (open) {
        acc += Math.max(0, t - open);
        open = 0;
      }
      return;
    }
    if (e.type === 'count' && e.opNo == op && !d.sim && d.n) {
      cum += d.n;
      if (cum < 0) cum = 0;
      while (pts.length && pts[pts.length - 1].c > cum) pts.pop();
      if (d.n > 0) pts.push({ c: cum, a: acc + (open ? Math.max(0, t - open) : 0) });
    }
  });
  var base = null,
    i;
  for (i = 0; i < pts.length; i++)
    if (pts[i].c >= 1) {
      base = pts[i];
      break;
    }
  if (!base) return null;
  var tgt = null;
  for (i = 0; i < pts.length; i++)
    if (pts[i].c >= base.c + 3) {
      tgt = pts[i];
      break;
    }
  var lastp = pts[pts.length - 1];
  if (tgt && tgt.a > tgt.c) {
    var ms = (tgt.a - base.a) / (tgt.c - base.c);
    if (ms > 0) return { ms: Math.round(ms), n: tgt.c - base.c, lock: 1 };
  }
  if (lastp.c > base.c && lastp.a > base.a)
    return { ms: Math.round((lastp.a - base.a) / (lastp.c - base.c)), n: lastp.c - base.c, lock: 0 };
  return null;
}
function checkCycle(pcc, op, station) {
  // once parts 3 to 5 are timed, the job cycle time is written to the log for good (cycle_set)
  var evs = CACHE.byPcc.get(pcc) || [],
    c = cycleCalc(evs, station, op);
  if (!c || !c.lock) return;
  if (
    evs.some(function (x) {
      return x.type === 'cycle_set' && x.opNo == op && x.d && x.d.station === station;
    })
  )
    return;
  var j = jobOf(pcc, evs) || {};
  appendEvent({
    eid: 'cy-' + Date.now() + '-' + pcc + '-' + op + '-' + station,
    type: 'cycle_set',
    station: 'SYSTEM',
    pcc: pcc,
    pn: j.pn || '',
    rev: j.rev || '',
    opNo: +op,
    byName: '',
    d: { station: station, ms: c.ms, n: c.n, basis: 'batch parts 3 to 5' },
    serverTime: Date.now(),
    lateBy: 0
  });
}
var FLOWC = { k: '', v: null };
function buildFlow(fresh) {
  // fresh = a write is being checked against it; the read-only screens accept a picture up to 1.5 s old (rebuilding it takes 100+ ms on a big log)
  readAll();
  var key = CACHE.last + '|' + resetEpoch;
  if (
    FLOWC.k !== key &&
    !(
      !fresh &&
      FLOWC.v &&
      FLOWC.k.split('|')[1] === String(resetEpoch) &&
      Date.now() - FLOWC.t < 1500 * LOGSCALE()
    )
  ) {
    FLOWC = { k: key, v: buildFlow0(), t: Date.now() };
  }
  Object.keys(statuses).forEach(function (k) {
    var s3 = statuses[k];
    if (FLOWC.v[s3.pcc] && FLOWC.v[s3.pcc][s3.rn]) FLOWC.v[s3.pcc][s3.rn].eta = s3.etaAt;
  });
  return FLOWC.v;
}
var FLOWI = { src: null, n: 0, fl: null };
function buildFlow0() {
  // INCREMENTAL: the picture is kept and only the events added since the last call are folded in (a full pass over a 400 000-event log took seconds)
  readAll();
  var ev = CACHE.ev,
    touched = {};
  if (FLOWI.src !== CACHE || FLOWI.n > ev.length || !FLOWI.fl) FLOWI = { src: CACHE, n: 0, fl: {} };
  var fl = FLOWI.fl,
    from = FLOWI.n;
  FLOWI.n = ev.length;
  var WT = { pcc_start: 1, tick: 1, tick_all: 1, timer_start: 1, count: 1, op_complete: 1, sign: 1 };
  function R(pcc, op, st) {
    var f = (fl[pcc] = fl[pcc] || {});
    return (f[op] = f[op] || {
      started: 0,
      done: 0,
      station: st,
      eta: 0,
      owners: [],
      helpers: [],
      made: {},
      scr: {}
    });
  }
  for (var fi = from; fi < ev.length; fi++)
    (function (e) {
      if (!e.pcc || e.opNo == null) return;
      touched[e.pcc] = 1;
      var d = e.d || {};
      if (e.type === 'op_share') {
        var rs = R(e.pcc, e.opNo, '');
        if (rs.helpers.indexOf(d.to) < 0) rs.helpers.push(d.to);
        rs.hp = rs.hp || {};
        if (d.pct) rs.hp[d.to] = d.pct;
        return;
      }
      if (e.type === 'op_unshare') {
        var ru = R(e.pcc, e.opNo, '');
        ru.helpers = ru.helpers.filter(function (x) {
          return x !== d.to;
        });
        return;
      }
      if (e.type === 'qc_release' && (d.kind || 'fa') === 'fa' && d.from) {
        var rq = R(e.pcc, d.rn, d.from);
        rq.made[d.from] = (rq.made[d.from] || 0) + 1;
        return;
      }
      if (e.type === 'scrap' && e.station) {
        var rc = R(e.pcc, e.opNo, e.station);
        rc.scr[e.station] = (rc.scr[e.station] || 0) + 1;
        return;
      }
      var lq = fl[e.pcc] && fl[e.pcc][e.opNo]; // is this operation's timer running? (last timer event per machine)
      if (e.type === 'timer_start' && e.station && e.station !== 'TEST') {
        lq = lq || R(e.pcc, e.opNo, e.station);
        (lq.live = lq.live || {})[e.station] = 1;
      } else if (
        (lq &&
          e.station &&
          ['timer_stop', 'sign', 'fa_sent', 'shift_end', 'op_complete'].indexOf(e.type) > -1) ||
        (lq && e.station && e.type === 'break_start' && !d.run)
      )
        (lq.live = lq.live || {})[e.station] = 0;
      if (!WT[e.type]) return;
      var r = R(e.pcc, e.opNo, e.station);
      r.started = r.started || e.serverTime;
      r.station = e.station;
      if (e.station !== 'TEST' && r.owners.indexOf(e.station) < 0 && e.type !== 'op_complete')
        r.owners.push(e.station);
      if (e.type === 'count' && !d.sim && d.n) r.made[e.station] = (r.made[e.station] || 0) + d.n;
      if (e.type === 'op_complete') r.done = e.serverTime;
    })(ev[fi]);
  Object.keys(touched).forEach(function (pcc) {
    // per operation and machine: the measured cycle time (ms per part)
    if (!fl[pcc]) return;
    var evs = CACHE.byPcc.get(pcc) || [];
    Object.keys(fl[pcc]).forEach(function (op) {
      var r = fl[pcc][op];
      r.ct = {};
      if (r.done) return;
      r.owners.concat(r.helpers).forEach(function (st) {
        if (!r.ct[st]) {
          var c = cycleCalc(evs, st, op);
          if (c) r.ct[st] = c;
        }
      });
    });
  });
  return fl;
}
/* quote page: plan the customer's STEP model (step3d/quoteplan.py) with no questions asked: see quotemodel.js */
var QM = require('./quotemodel')({
  dir: path.join(UPD, 'quote-models'),
  tool: path.join(S3D, 'quoteplan.py'),
  python: PYTHON
});
var server = http.createServer(function (req, res) {
  var url = req.url.split('?')[0],
    q = qs(req.url),
    t0r = Date.now();
  REQN++;
  res.req = req;
  res.on('finish', function () {
    routeStat(url.length > 40 ? url.slice(0, 40) : url, Date.now() - t0r);
  });
  if (url === '/api/serverstats') {
    if (!(process.env.JOB_OPEN_UPLOAD || isMonitor(req) || isAdmin(req)))
      return send(res, 403, '{"ok":false,"err":"Management or Admin stations only."}');
    return send(res, 200, JSON.stringify(serverStats(), null, 1));
  }
  if (url !== '/api/events' && MCWIN[url] && mcTry(req, res, url)) return;
  if (req.method !== 'GET' && url !== '/api/status') {
    var wd = cookieDid(req);
    if (wd) LASTW[wd] = Date.now();
  }
  if (url.indexOf('/api/quote-model') === 0) {
    if (!isQuote(req)) return send(res, 403, JSON.stringify({ ok: false, err: 'Quoting stations only.' }));
    if (QM(req, res, url)) return;
  }
  if (url === '/camplan.js')
    return send(res, 200, rfc(path.join(DIR, 'camplan.js')), 'application/javascript; charset=utf-8');
  if (url === '/methodview.js')
    return send(res, 200, rfc(path.join(DIR, 'methodview.js')), 'text/javascript; charset=utf-8');
  if (url === '/stlview.js')
    return send(res, 200, rfc(path.join(DIR, 'stlview.js')), 'text/javascript; charset=utf-8');
  if (url === '/balloon.js')
    return send(res, 200, rfc(path.join(DIR, 'balloon.js')), 'text/javascript; charset=utf-8');
  if (url === '/calendar.js')
    return send(res, 200, rfc(path.join(DIR, 'calendar.js')), 'application/javascript; charset=utf-8');
  if (url === '/awake.js')
    return send(res, 200, rfc(path.join(DIR, 'awake.js')), 'application/javascript; charset=utf-8');
  if (url === '/api/rest' && q.station) {
    stationSeen[q.station] = { t: Date.now(), ip: clientIp(req), did: q.did || '', rest: true };
    return send(res, 200, '{"ok":true}');
  } // a tablet going to battery rest says so once: it stays "online, idle" instead of "no data"
  if (url === '/api/progshift') {
    // is a programmer of this discipline on shift right now? (tablets use it to decide whether an issue gets the countdown)
    var pd = String(q.disc || '').toLowerCase(),
      pre = { mill: 'pm', lathe: 'pt', wire: 'pw' }[pd] || '',
      on = {};
    readAll().forEach(function (e) {
      if (e.type === 'shift_start') on[e.station] = 1;
      else if (e.type === 'shift_end') delete on[e.station];
    });
    var n = Object.keys(on).filter(function (st) {
      var s = stationSeen[st];
      return (
        pre &&
        String(likeOf(st)).toLowerCase().indexOf(pre) === 0 &&
        /^p[mtw]\d/i.test(likeOf(st)) &&
        s &&
        Date.now() - s.t < 300000
      );
    }).length;
    return send(res, 200, JSON.stringify({ on: n, mins: +process.env.ISSUE_MINS || 15 }));
  }
  if (url === '/api/tickets') {
    // tickets raised by operators after the countdown ran out: open ones, and ones closed in the last 3 days
    var tk = {},
      committed = {};
    readAll().forEach(function (e) {
      if (e.type === 'prog_done' && e.pcc) committed[e.pcc + '|' + (e.d || {}).disc] = e.station;
      else if (e.type === 'issue_ticket') {
        var d3 = e.d || {};
        tk[e.eid] = {
          id: e.eid,
          pcc: e.pcc,
          pn: e.pn,
          rev: e.rev,
          rn: e.opNo,
          opName: e.opName,
          machine: e.station,
          r: d3.r || '',
          x: d3.x || '',
          disc: d3.disc || '',
          at: e.serverTime,
          by: e.byName || '',
          to: '',
          open: true
        };
      } else if (e.type === 'ticket_resolve') {
        var t3 = tk[(e.d || {}).tid];
        if (t3) {
          t3.open = false;
          t3.done = { at: e.serverTime, note: (e.d || {}).note || '', by: e.station };
        }
      }
    });
    var allT = Object.keys(tk).map(function (k) {
        var t4 = tk[k];
        t4.to = committed[t4.pcc + '|' + t4.disc] || '';
        return t4;
      }),
      cut3 = Date.now() - 3 * 864e5;
    allT = allT.filter(function (t5) {
      return t5.open || t5.done.at > cut3;
    });
    if (q.station)
      allT = allT.filter(function (t6) {
        return t6.machine === q.station;
      });
    if (q.forProg)
      allT = allT.filter(function (t7) {
        return t7.open && (!t7.to || t7.to === q.forProg);
      });
    if (q.monitor)
      allT = allT
        .filter(function (t8) {
          return t8.open;
        })
        .map(function (t9) {
          return { pcc: t9.pcc, rn: t9.rn, at: t9.at, r: t9.r };
        });
    return send(res, 200, JSON.stringify(allT));
  }
  /* ---- PIN unlock for the sensitive pages ---- */
  if (url === '/api/unlock' && req.method === 'POST')
    return readBody(req, res, function (b) {
      if (!readDev()[cookieDid(req)] && !process.env.JOB_OPEN_UPLOAD)
        return send(res, 403, JSON.stringify({ ok: false, err: 'This device is not registered.' }));
      var ipu = clientIp(req),
        fu = mFails[ipu] || { n: 0, until: 0 };
      if (Date.now() < fu.until)
        return send(res, 429, JSON.stringify({ ok: false, err: 'Too many wrong PINs. Wait 5 minutes.' }));
      if (String(b.pin) !== MPIN) {
        fu.n++;
        if (fu.n >= 5) {
          fu.until = Date.now() + 300000;
          fu.n = 0;
        }
        mFails[ipu] = fu;
        console.log('Wrong management PIN from ' + ipu + ' (' + devName(req) + ')');
        return send(res, 403, JSON.stringify({ ok: false, err: 'Wrong PIN.' }));
      }
      mFails[ipu] = { n: 0, until: 0 };
      Object.keys(LOCKS).forEach(function (k) {
        if (LOCKS[k].exp < Date.now()) delete LOCKS[k];
      });
      var tk = require('crypto').randomBytes(24).toString('hex');
      LOCKS[tk] = { did: cookieDid(req), exp: Date.now() + LOCKMIN * 60000 };
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Set-Cookie': 'msess=' + tk + '; Path=/; HttpOnly; SameSite=Strict'
      });
      return res.end('{"ok":true}');
    });
  if (url === '/api/lock' && req.method === 'POST') {
    var lt = sessTok(req);
    if (lt) delete LOCKS[lt];
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'msess=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'
    });
    return res.end('{"ok":true}');
  }

  /* ---- DELIVERY NOTES (Admin / Management): one numbered note per delivery, partial deliveries allowed, reprint any time ---- */
  var DELF = process.env.JOBDELIV || path.join(DIR, 'deliveries.jsonl');
  var delAll = function () {
    var o = [];
    try {
      fs.readFileSync(DELF, 'utf8')
        .split('\n')
        .forEach(function (ln) {
          if (!ln) return;
          try {
            o.push(JSON.parse(ln));
          } catch (e) {}
        });
    } catch (e) {}
    return o;
  };
  if (url === '/delivery') {
    if (!isDesk(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>Delivery notes are made from an Admin station</h2>',
        'text/html; charset=utf-8'
      );
    try {
      return send(res, 200, rfc(path.join(DIR, 'delivery.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/delivery') {
    if (!isDesk(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var dl = delAll();
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        var clip = function (v, n) {
          return String(v == null ? '' : v)
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
            .trim()
            .slice(0, n);
        };
        var lines = (Array.isArray(b.lines) ? b.lines : [])
          .slice(0, 60)
          .map(function (l) {
            return {
              pcc: clip(l.pcc, 20),
              pn: clip(l.pn, 40),
              rev: clip(l.rev, 10),
              desc: clip(l.desc, 120),
              qty: Math.max(0, Math.floor(+l.qty || 0))
            };
          })
          .filter(function (l) {
            return l.qty > 0;
          });
        if (!lines.length)
          return send(
            res,
            400,
            JSON.stringify({ ok: false, err: 'Enter a quantity for at least one line.' })
          );
        var yr = new Date().getFullYear(),
          mx = 0;
        dl.forEach(function (r) {
          var m = /^DN-(\d{4})-(\d+)$/.exec(r.dn);
          if (m && +m[1] === yr) mx = Math.max(mx, +m[2]);
        });
        var rec = {
          dn: 'DN-' + yr + '-' + ('0000' + (mx + 1)).slice(-4),
          date: /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) ? b.date : todayL(),
          po: clip(b.po, 40),
          cust: clip(b.cust, 80),
          to: clip(b.to, 300),
          ref: clip(b.ref, 60),
          carrier: clip(b.carrier, 60),
          notes: clip(b.notes, 400),
          lines: lines,
          by: devName(req) || '',
          at: Date.now()
        };
        try {
          fs.appendFileSync(DELF, JSON.stringify(rec) + '\n');
        } catch (e) {
          return send(res, 500, JSON.stringify({ ok: false, err: 'Could not save the delivery note.' }));
        }
        return send(res, 200, JSON.stringify({ ok: true, dn: rec.dn }));
      });
    if (q.dn) {
      var one = dl.filter(function (r) {
        return r.dn === String(q.dn);
      })[0];
      return send(
        res,
        one ? 200 : 404,
        JSON.stringify(one ? { ok: true, note: one } : { ok: false, err: 'No such delivery note.' })
      );
    }
    if (q.po) {
      // the lines of one PO with what has already gone out
      var sent = {};
      dl.forEach(function (r) {
        if (r.po === String(q.po))
          r.lines.forEach(function (l) {
            sent[l.pcc] = (sent[l.pcc] || 0) + l.qty;
          });
      });
      var pl = allJobs()
        .filter(function (j) {
          return String(j.po || '') === String(q.po);
        })
        .map(function (j) {
          return { pcc: j.no, pn: j.pn, rev: j.rev, desc: j.part, qty: j.qty, sent: sent[j.no] || 0 };
        });
      var cu =
        (
          allJobs().filter(function (j) {
            return String(j.po || '') === String(q.po);
          })[0] || {}
        ).cust || '';
      return send(res, 200, JSON.stringify({ ok: true, po: q.po, cust: cu, lines: pl }));
    }
    return send(
      res,
      200,
      JSON.stringify({
        ok: true,
        notes: dl
          .slice()
          .reverse()
          .slice(0, 300)
          .map(function (r) {
            return {
              dn: r.dn,
              date: r.date,
              po: r.po,
              cust: r.cust,
              items: r.lines.length,
              qty: r.lines.reduce(function (a, l) {
                return a + l.qty;
              }, 0),
              by: r.by
            };
          })
      })
    );
  }
  /* ---- SCREEN MESSAGES: what the floor screens show while they rest (notices, jokes, quizzes, facts, motivation) ---- */
  var SAVF = process.env.JOBSAVER || path.join(DIR, 'saver-content.json');
  var savLoad = function () {
    try {
      var j = JSON.parse(fs.readFileSync(SAVF, 'utf8'));
      if (j && Array.isArray(j.comms) && Array.isArray(j.slides)) return j;
    } catch (e) {}
    return { comms: [], slides: savDefault() };
  };
  var savDefault = function () {
    try {
      return JSON.parse(fs.readFileSync(path.join(DIR, 'saver-default.json'), 'utf8')).map(function (x, i) {
        return { id: 'd' + i, t: x.t, a: x.a, b: x.b, on: true };
      });
    } catch (e) {
      return [];
    }
  };
  var savSave = function (d) {
    fs.writeFileSync(SAVF + '.tmp', JSON.stringify(d));
    fs.renameSync(SAVF + '.tmp', SAVF);
  };
  if (url === '/api/saver-content') {
    // what a resting screen shows: only what is switched on and in date. Nothing private in here.
    var sd = savLoad(),
      td = todayL();
    var out = {
      slides: sd.slides
        .filter(function (x) {
          return x.on !== false;
        })
        .map(function (x) {
          return { t: x.t, a: x.a, b: x.b };
        }),
      comms: sd.comms
        .filter(function (c) {
          return c.on !== false && (!c.from || td >= c.from) && (!c.to || td <= c.to);
        })
        .map(function (c) {
          return { id: c.id, title: c.title, text: c.text, img: c.img || '' };
        })
    };
    out.v = require('crypto').createHash('md5').update(JSON.stringify(out)).digest('hex').slice(0, 10);
    return send(res, 200, JSON.stringify(out));
  }
  if (url === '/comms') {
    if (!isMonitor(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>Screen messages are managed from a Management station</h2>',
        'text/html; charset=utf-8'
      );
    if (!unlocked(req)) return lockedPage(res, 'Screen messages');
    try {
      return send(res, 200, rfc(path.join(DIR, 'comms.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/saver-admin' || url === '/api/saver-img') {
    if (!isMonitor(req))
      return send(
        res,
        403,
        JSON.stringify({ ok: false, err: 'Screen messages are managed from a Management station.' })
      );
    if (!unlocked(req)) return lockedApi(res);
    if (url === '/api/saver-img' && req.method === 'POST')
      return readRaw(req, res, 6e6, function (buf) {
        var ok =
          buf[0] === 0xff && buf[1] === 0xd8
            ? 'jpg'
            : buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
              ? 'png'
              : buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP'
                ? 'webp'
                : '';
        if (!ok) return send(res, 400, JSON.stringify({ ok: false, err: 'Use a JPG, PNG or WEBP picture.' }));
        var nm = 'comm-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + '.' + ok;
        try {
          fs.mkdirSync(path.join(DIR, 'saver'), { recursive: true });
          fs.writeFileSync(path.join(DIR, 'saver', nm), buf);
        } catch (e) {
          return send(res, 500, JSON.stringify({ ok: false, err: 'Could not save the picture.' }));
        }
        return send(res, 200, JSON.stringify({ ok: true, name: nm }));
      });
    if (req.method === 'GET') {
      var ad = savLoad();
      return send(
        res,
        200,
        JSON.stringify({ ok: true, comms: ad.comms, slides: ad.slides, today: todayL() })
      );
    }
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        var d = savLoad(),
          clip = function (v, n) {
            return String(v == null ? '' : v)
              .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
              .trim()
              .slice(0, n);
          },
          by = devName(req) || 'Management';
        var dt = function (v) {
          v = String(v || '');
          return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '';
        };
        var bad = function (m) {
          return send(res, 400, JSON.stringify({ ok: false, err: m }));
        };
        var list = b.list === 'comms' ? d.comms : b.list === 'slides' ? d.slides : null;
        if (b.op === 'reset' && b.list === 'slides') {
          d.slides = savDefault();
          savSave(d);
          return send(res, 200, JSON.stringify({ ok: true }));
        }
        if (!list) return bad('Unknown list.');
        var id = clip(b.id, 24).replace(/[^A-Za-z0-9_-]/g, ''),
          ix = -1;
        list.forEach(function (x, i) {
          if (x.id === id) ix = i;
        });
        if (b.op === 'remove') {
          if (ix < 0) return bad('That item is already gone.');
          var gone = list.splice(ix, 1)[0];
          if (gone.img && /^comm-[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(gone.img)) {
            try {
              fs.unlinkSync(path.join(DIR, 'saver', gone.img));
            } catch (e) {}
          }
          savSave(d);
          return send(res, 200, JSON.stringify({ ok: true }));
        }
        if (b.op === 'move') {
          var to = ix + (+b.dir > 0 ? 1 : -1);
          if (ix < 0 || to < 0 || to >= list.length) return send(res, 200, '{"ok":true}');
          var t0 = list[ix];
          list[ix] = list[to];
          list[to] = t0;
          savSave(d);
          return send(res, 200, '{"ok":true}');
        }
        if (b.op === 'save') {
          var it = b.item || {},
            rec;
          if (b.list === 'comms') {
            var title = clip(it.title, 80),
              text = clip(it.text, 600),
              img = clip(it.img, 60);
            if (!title && !text && !img) return bad('Add a heading, some text or a picture.');
            if (img && !/^comm-[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(img)) return bad('Bad picture name.');
            if (img && !fs.existsSync(path.join(DIR, 'saver', img)))
              return bad('That picture is not on the server. Upload it again.');
            var fr = dt(it.from),
              tt = dt(it.to);
            if (fr && tt && tt < fr) return bad('The end date is before the start date.');
            rec = {
              id:
                ix >= 0
                  ? list[ix].id
                  : 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
              title: title,
              text: text,
              img: img,
              from: fr,
              to: tt,
              on: it.on !== false,
              by: by,
              at: Date.now()
            };
            if (ix >= 0 && list[ix].img && list[ix].img !== img && /^comm-/.test(list[ix].img)) {
              try {
                fs.unlinkSync(path.join(DIR, 'saver', list[ix].img));
              } catch (e) {}
            }
          } else {
            var ty = clip(it.t, 1),
              aa = clip(it.a, 200),
              bb = clip(it.b, 400);
            if ('jqfn'.indexOf(ty) < 0 || !ty) return bad('Pick a type.');
            if (!aa) return bad('Type the first line.');
            rec = {
              id:
                ix >= 0
                  ? list[ix].id
                  : 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
              t: ty,
              a: aa,
              b: bb,
              on: it.on !== false
            };
          }
          if (ix >= 0) list[ix] = rec;
          else list.push(rec);
          if (list.length > 400) return bad('Too many items. Remove some first.');
          savSave(d);
          return send(res, 200, JSON.stringify({ ok: true, id: rec.id }));
        }
        return bad('Unknown action.');
      });
  }
  if (url === '/api/saver') {
    var sf = [];
    try {
      sf = fs
        .readdirSync(path.join(DIR, 'saver'))
        .filter(function (f) {
          return /\.(jpe?g|png|svg|webp)$/i.test(f) && !/^comm-/.test(f);
        })
        .slice(0, 30);
    } catch (e) {}
    return send(res, 200, JSON.stringify(sf));
  }
  if (url.indexOf('/saver/') === 0) {
    var sn = decodeURIComponent(url.slice(7));
    if (!/^[A-Za-z0-9 _.()-]+\.(jpe?g|png|svg|webp)$/i.test(sn)) return send(res, 400, '{}');
    return serveFile(req, res, path.join(DIR, 'saver', sn), path.extname(sn).toLowerCase(), false);
  }
  if (url === '/gear.js')
    return send(res, 200, rfc(path.join(DIR, 'gear.js')), 'application/javascript; charset=utf-8');
  if (url === '/ui.css') return send(res, 200, rfc(path.join(DIR, 'ui.css')), 'text/css; charset=utf-8');
  if (url === '/upload' && !isDesk(req))
    return send(
      res,
      403,
      '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>Order intake opens from a Management station</h2><p style="color:#8da2bd">Use the "Order intake" button on Management 1 or Management 2.</p>',
      'text/html; charset=utf-8'
    );
  if (url.indexOf('/vendor/') === 0) {
    var vn = url.slice(8);
    if (!/^[A-Za-z0-9_.-]+$/.test(vn)) return send(res, 400, '{}');
    return serveFile(req, res, path.join(DIR, 'vendor', vn), path.extname(vn).toLowerCase(), false);
  }
  if (url === '/balloon-edit' && !isDesk(req) && !isSup(req) && !isProg(req))
    return send(res, 403, 'Open the balloon editor from a Management station.');
  if (url === '/balloon-check' && !isDesk(req) && !isSup(req))
    return send(res, 403, 'The balloon check opens from a Supervisor, Management or Admin station.');
  if (url === '/balloon-check')
    return send(res, 200, fs.readFileSync(path.join(DIR, 'balloon-check.html')), 'text/html; charset=utf-8');
  if (url === '/upload' || url === '/companion' || url === '/balloon-edit') {
    try {
      return send(
        res,
        200,
        fs.readFileSync(path.join(DIR, url.slice(1) + '.html')),
        'text/html; charset=utf-8'
      );
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  // read-only part library for the programming PCs (and anyone on the shop network): search + method overview. No names, no individual times, no checklists.
  if (url === '/api/lib/search' || url === '/api/lib/method' || url === '/api/lib/part') {
    if (!CAT.ok())
      return send(res, 503, JSON.stringify({ ok: false, err: 'Part history is off: ' + CAT.reason() }));
    try {
      catSync();
    } catch (e) {
      return send(res, 500, JSON.stringify({ ok: false, err: 'Catalogue sync failed: ' + e.message }));
    }
    if (url === '/api/lib/search')
      return send(
        res,
        200,
        JSON.stringify(
          CAT.search(q.q, { limit: Math.min(60, +q.limit || 40) }).map(function (r) {
            return {
              part_no: r.part_no,
              description: r.description,
              customer: r.customer,
              revs: r.revs,
              pccs: r.pccs,
              last_at: r.last_at
            };
          })
        )
      );
    if (url === '/api/lib/part') {
      // the programmers' read-only part history: every PCC, notes, setup notes, models and videos. NO prices, no quotes, no customer money of any kind.
      var lp = CAT.part(q.pn);
      if (!lp) return send(res, 200, JSON.stringify({ none: true }));
      var mk2 = masterKnow();
      return send(
        res,
        200,
        JSON.stringify({
          part: {
            part_no: lp.part.part_no,
            description: lp.part.description,
            customer: lp.part.customer,
            first_at: lp.part.first_at,
            pcc_count: lp.part.pcc_count
          },
          revs: lp.revs,
          pccs: lp.pccs.map(function (c) {
            return {
              pcc: c.pcc,
              rev: c.rev,
              qty: c.qty,
              good: c.good,
              scrap: c.scrap,
              planned_h: c.planned_h,
              actual_ms: c.actual_ms,
              released_at: c.released_at,
              done_at: c.done_at,
              status: c.status,
              strip: c.strip
            };
          }),
          notes: lp.notes.slice(0, 100),
          setup_notes: mk2.notes
            .filter(function (n) {
              return CAT.key(n.pn) === CAT.key(q.pn);
            })
            .sort(function (a, b) {
              return b.at - a.at;
            })
            .slice(0, 100),
          files: VAULT.list(q.pn, '')
            .filter(function (l) {
              return l.kind === 'stl' || l.kind === 'video';
            })
            .slice(0, 100)
            .map(function (l) {
              return {
                name: l.name,
                kind: l.kind,
                rev: l.rev,
                op: l.op,
                url: '/vault/' + l.hash + '/' + encodeURIComponent(l.name)
              };
            })
        })
      );
    }
    var m = CAT.method(q.pn, q.rev);
    if (!m) return send(res, 200, JSON.stringify({ none: true }));
    var up = listUploads({ pn: m.part_no, rev: m.rev, pcc: m.pcc });
    m.route.forEach(function (r) {
      r.stl = up.stl[String(r.n)] ? up.stl[String(r.n)].name : '';
      r.video = up.video[String(r.n)] ? up.video[String(r.n)].name : '';
    });
    m.base_stl = up.stl.base ? up.stl.base.name : '';
    m.base_video = up.video.base ? up.video.base.name : '';
    m.drawing = up.drawing ? { pcc: m.pcc, pages: up.drawing.pages } : null;
    return send(res, 200, JSON.stringify(m));
  }
  if (url === '/api/machinelist') return send(res, 200, JSON.stringify(machineList()));
  if (url === '/api/jobs') return send(res, 200, JSON.stringify(allJobs()));
  if (url === '/api/legacy') {
    // Estitrack history + the pilot (last 3 months of orders shown as outstanding, to watch the flow of data)
    var lp = legPilot(+q.days || 30),
      win = [14, 30, 60, 90, 0].map(function (d) {
        var c = legPilot(d).cand;
        return {
          days: d,
          orders: c.length,
          hours: Math.round(
            c.reduce(function (t, r) {
              return t + legRemaining(r);
            }, 0)
          )
        };
      });
    if (q.list === '1')
      return send(
        res,
        200,
        JSON.stringify(
          lp.cand
            .map(function (r) {
              return {
                pcc: r.pcc,
                pn: r.pn,
                cust: r.cust,
                po: r.po,
                qty: r.qty,
                made: r.qty_made,
                ordered: r.ordered,
                last: legLastAct(r),
                due: r.required,
                hours: legRemaining(r)
              };
            })
            .sort(function (a, b) {
              return String(b.last).localeCompare(String(a.last));
            })
        )
      );
    return send(
      res,
      200,
      JSON.stringify({
        ok: true,
        records: lp.records,
        since: lp.cut,
        active: lp.active,
        touched: lp.touched,
        waiting: lp.cand.length,
        open: lp.open,
        closed: lp.closed,
        oldOpen: lp.oldOpen,
        days: lp.days,
        windows: win
      })
    );
  }
  if (url === '/api/legacy/pilot' && req.method === 'POST') {
    if (!isMonitor(req))
      return send(res, 403, JSON.stringify({ ok: false, err: 'Only a Management station can do this.' }));
    var lp2 = legPilot(+q.days || 0),
      only = q.only ? String(q.only).split(',') : null,
      by2 = String(q.by || devName(req) || '').slice(0, 60),
      done = 0,
      bad = 0,
      kept = 0;
    function mk(type, pcc, pn, rev, d) {
      return appendEvent({
        eid: 'job-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        station: 'RELEASE',
        byName: by2,
        serverTime: Date.now(),
        lateBy: 0,
        opNo: null,
        type: type,
        pcc: pcc,
        pn: pn,
        rev: rev,
        d: d
      });
    }
    if (q.on === '1') {
      // every order Estitrack still has open goes to the floor with ITS OWN due date (overdue stays overdue: that is the truth)
      lp2.cand
        .filter(function (r) {
          return !only || only.indexOf(String(r.pcc)) > -1;
        })
        .slice()
        .sort(function (a, b) {
          return String(a.ordered).localeCompare(String(b.ordered)) || +a.pcc - +b.pcc;
        })
        .forEach(function (r) {
          var c = legJob(r);
          if (c.err) {
            bad++;
            return;
          }
          mk('job_release', c.job.no, c.job.pn, c.job.rev, { job: c.job });
          done++;
        });
    } else {
      Object.keys(lp2.act).forEach(function (pcc) {
        if (lp2.act[pcc]) {
          kept++;
          return;
        }
        mk('job_withdraw', pcc, '', '', {});
        done++;
      });
    }
    jobsCache.t = 0;
    try {
      catSync();
    } catch (e) {}
    return send(res, 200, JSON.stringify({ ok: true, done: done, skipped: bad, kept: kept }));
  }
  if (url === '/api/job' && req.method === 'POST') {
    // release a PCC to the floor (or take it off): Management stations only
    if (!isDesk(req))
      return send(
        res,
        403,
        JSON.stringify({ ok: false, err: 'Only a Management station can release PCCs to the floor.' })
      );
    var jb = '';
    req.on('data', function (c) {
      jb += c;
      if (jb.length > 2e5) req.destroy();
    });
    req.on('end', function () {
      try {
        var b = cz(JSON.parse(jb)),
          by = String(q.by || devName(req) || '').slice(0, 60),
          ev = {
            eid: 'job-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
            station: 'RELEASE',
            byName: by,
            serverTime: Date.now(),
            lateBy: 0,
            opNo: null
          };
        if (q.withdraw) {
          ev.type = 'job_withdraw';
          ev.pcc = String(b.pcc || '');
          ev.d = {};
        } else {
          var c = cleanJob(b);
          if (c.err) return send(res, 400, JSON.stringify({ ok: false, err: c.err }));
          ev.type = 'job_release';
          ev.pcc = c.job.no;
          ev.pn = c.job.pn;
          ev.rev = c.job.rev;
          ev.d = { job: c.job };
        }
        appendEvent(ev);
        jobsCache.t = 0;
        send(res, 200, '{"ok":true}');
      } catch (x) {
        send(res, 400, JSON.stringify({ ok: false, err: 'Could not read the request.' }));
      }
    });
    return;
  }
  /* BALLOON LEARNING: shared by all drawings, a few counters only. Text kinds deleted in the editor on 2 different drawings are skipped from then on, kinds added on 2 drawings are picked up. */
  if (url === '/api/balloonrules') {
    var RF = path.join(DIR, 'balloon-rules.json'),
      RS = { ignore: {}, force: {} };
    try {
      RS = JSON.parse(fs.readFileSync(RF, 'utf8'));
    } catch (e) {}
    RS.ignore = RS.ignore || {};
    RS.force = RS.force || {};
    function actv(o) {
      return Object.keys(o).filter(function (k) {
        return o[k].n >= 2;
      });
    }
    if (req.method === 'POST') {
      if (!isDesk(req)) return send(res, 403, JSON.stringify({ ok: false }));
      return readBody(req, res, function (b) {
        (b.learn || []).slice(0, 400).forEach(function (l) {
          var sig = String(l.sig || '').slice(0, 120),
            src = String((b.pcc && balKey(String(b.pcc))) || l.src || '').slice(0, 80);
          if (!sig) return;
          if (l.k === 'unignore') {
            delete RS.ignore[sig];
            return;
          }
          if (l.k === 'unforce') {
            delete RS.force[sig];
            return;
          }
          var m = l.k === 'ignore' ? RS.ignore : l.k === 'force' ? RS.force : null;
          if (!m) return;
          var o = (m[sig] = m[sig] || { n: 0, srcs: [] });
          if (o.srcs.indexOf(src) < 0) {
            o.srcs.push(src);
            o.srcs = o.srcs.slice(-6);
            o.n++;
          }
        });
        try {
          fs.writeFileSync(RF, JSON.stringify(RS));
        } catch (e) {}
        send(res, 200, JSON.stringify({ ok: true, ignore: actv(RS.ignore), force: actv(RS.force) }));
      });
    }
    return send(
      res,
      200,
      JSON.stringify({
        ignore: actv(RS.ignore),
        force: actv(RS.force),
        learning: { ignore: RS.ignore, force: RS.force }
      })
    );
  }
  /* BALLOON LIBRARY: the first ballooned drawing of a part + revision is kept (uploads/ballooned-lib). A later PCC of the same part and revision gets that very file,
     so balloon numbers, sizes and positions never change between orders (CMM results and inspection records call out the balloon numbers). Only an explicit re-balloon replaces it. */
  if (url === '/api/balloonlib') {
    var bk = balKey(q.pcc);
    if (!bk) return send(res, 200, JSON.stringify({ found: false }));
    var bm = balMeta(bk);
    return send(
      res,
      200,
      JSON.stringify(
        bm && bm.pcc !== q.pcc
          ? { found: true, src: bm.pcc, name: bm.name, pn: bm.pn, rev: bm.rev, t: bm.t }
          : { found: false }
      )
    );
  }
  if (url === '/api/balloonlib/reuse' && req.method === 'POST') {
    if (!isDesk(req))
      return send(res, 403, JSON.stringify({ ok: false, err: 'Only a Management station can do this.' }));
    var rk = balKey(q.pcc),
      rm = rk && balMeta(rk);
    if (!rm)
      return send(
        res,
        404,
        JSON.stringify({ ok: false, err: 'No earlier ballooned drawing for this part and revision.' })
      );
    var bdir = path.join(UPD, 'ballooned');
    try {
      fs.mkdirSync(bdir, { recursive: true });
    } catch (e) {}
    ballooned().forEach(function (b) {
      if (b.pcc === safe2(q.pcc)) {
        try {
          fs.renameSync(path.join(bdir, b.file), path.join(bdir, b.file + '.replaced-' + Date.now()));
          fs.unlinkSync(path.join(bdir, b.file + '.name'));
        } catch (e) {}
      }
    });
    var bd = path.join(
      bdir,
      safe2(q.po || 'NOPO') + '__' + safe2(q.pcc) + '__' + safe2(path.basename(rm.name))
    );
    try {
      fs.copyFileSync(path.join(BALLIB, rk + '.pdf'), bd);
      fs.writeFileSync(bd + '.name', rm.name);
    } catch (e) {
      return send(
        res,
        500,
        JSON.stringify({ ok: false, err: 'Could not copy the stored ballooned drawing.' })
      );
    }
    appendEvent({
      eid: 'up-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      type: 'file_upload',
      station: q.station || 'UPLOAD',
      pcc: q.pcc,
      pn: rm.pn,
      rev: rm.rev,
      opNo: null,
      byName: '',
      d: { kind: 'ballooned', name: rm.name, size: 0, po: q.po || '', reuse: rm.pcc },
      serverTime: Date.now(),
      lateBy: 0
    });
    return send(res, 200, JSON.stringify({ ok: true, src: rm.pcc, name: rm.name }));
  }
  if (url === '/api/ballooned') return send(res, 200, JSON.stringify(ballooned(q.po || null)));
  if (url === '/api/zip') {
    if (!isDesk(req))
      return send(
        res,
        403,
        JSON.stringify({ ok: false, err: 'Only a Management station can download the ballooned drawings.' })
      );
    var zl = ballooned(q.po || '');
    if (!q.po || !zl.length)
      return send(res, 404, JSON.stringify({ ok: false, err: 'No ballooned drawings for that PO yet.' }));
    var used = {},
      zf = zl.map(function (b) {
        var nm = b.name;
        if (used[nm.toLowerCase()]) nm = b.pcc + '_' + nm;
        used[nm.toLowerCase()] = 1;
        return { name: nm, data: fs.readFileSync(path.join(UPD, 'ballooned', b.file)) };
      }),
      zb = makeZip(zf),
      zn = (/^po\b/i.test(q.po) ? safe2(q.po) : 'PO-' + safe2(q.po)) + '.zip';
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': zb.length,
      'Content-Disposition': 'attachment; filename="' + zn + '"',
      'Cache-Control': 'no-store'
    });
    return res.end(zb);
  }
  if (url === '/api/uploads') {
    var lu = listUploads(q);
    Object.keys(lu.video).forEach(function (k) {
      if (VIDSTAT[lu.video[k].name]) lu.video[k].note = VIDSTAT[lu.video[k].name];
    });
    return send(res, 200, JSON.stringify(lu));
  }
  if (url === '/api/upload' && req.method === 'POST') {
    if (
      (q.kind === 'drawing' ||
        q.kind === 'ballooned' ||
        q.kind === 'bom' ||
        q.kind === 'page' ||
        q.kind === 'thumb' ||
        q.kind === 'model') &&
      !isDesk(req) &&
      !(q.kind === 'ballooned' && q.replace === '1' && (isSup(req) || isProg(req)))
    )
      return send(
        res,
        403,
        JSON.stringify({
          ok: false,
          err: 'Drawings and BOMs can only be uploaded from a Management station.'
        })
      );
    if (!q.by) q.by = devName(req);
    return doUpload(req, res, q);
  }
  if (url.indexOf('/files/') === 0 || url.indexOf('/videos/') === 0) {
    var seg = url.split('/').slice(1).map(decodeURIComponent),
      nm = seg[seg.length - 1] || '';
    if (!/^[A-Za-z0-9_.-]+$/.test(nm) || /\.replaced-|\.part$/.test(nm))
      return send(res, 400, '{"ok":false}');
    var fx = path.extname(nm).toLowerCase();
    if (seg[0] === 'videos' && seg.length === 2 && UPOK.video.indexOf(fx) > -1)
      return serveFile(req, res, path.join(VIDS, nm), fx, false);
    if (
      seg[0] === 'files' &&
      seg.length === 4 &&
      seg[1] === 'drawings' &&
      /^[A-Za-z0-9_.-]+$/.test(seg[2]) &&
      /^(p\d+|t)\.jpg$/.test(nm)
    )
      return serveFile(req, res, path.join(UPD, 'drawings', seg[2], nm), '.jpg', false, 'max-age=30');
    if (seg[0] === 'files' && seg.length === 3 && seg[1] === 'ballooned' && fx === '.pdf') {
      if (!isDesk(req) && !isProg(req) && !isSup(req)) return send(res, 403, '{"ok":false}');
      var bm = ballooned().filter(function (b) {
        return b.file === nm;
      })[0];
      return serveFile(req, res, path.join(UPD, 'ballooned', nm), fx, true, null, bm ? bm.name : nm);
    }
    if (seg[0] === 'files' && seg.length === 4 && seg[1] === 'library' && /^[A-Za-z0-9_.-]+$/.test(seg[2])) {
      if (!isDesk(req) && !isProg(req)) return send(res, 403, '{"ok":false}');
      return serveFile(req, res, path.join(LIB, seg[2], nm), fx, true);
    }
    if (seg[0] === 'files' && seg.length === 3 && seg[1] === 'htlogs' && fx === '.pdf')
      return serveFile(req, res, path.join(UPD, 'htlogs', nm), fx, true);
    if (seg[0] === 'files' && seg.length === 3 && (seg[1] === 'drawings' || seg[1] === 'boms') && fx in MIME)
      return serveFile(req, res, path.join(UPD, seg[1], nm), fx, seg[1] === 'boms');
    return send(res, 404, '{"ok":false}');
  }
  if (url === '/favicon.ico') return send(res, 204, '');
  if (url === '/devices') return send(res, 200, devicesHtml(), 'text/html; charset=utf-8');
  if (url === '/api/device' && req.method === 'GET') {
    var ip = clientIp(req),
      devs = readDev(),
      reg = devs[q.did] || null,
      how = reg ? 'tablet ID' : '',
      ch = false;
    if (!reg && ONE) {
      var ks = Object.keys(devs),
        mm = {};
      ks.forEach(function (k) {
        mm[devs[k].machine] = 1;
      });
      if (ks.length && Object.keys(mm).length === 1) {
        reg = devs[ks[0]];
        how = 'only tablet registered (test mode)';
        devs[q.did] = { did: q.did, machine: reg.machine, ip: ip, lastSeen: Date.now(), updated: Date.now() };
        ch = true;
      }
    }
    if (reg && devs[q.did]) {
      var me = devs[q.did];
      if (me.ip !== ip || !me.lastSeen || Date.now() - me.lastSeen > 60000) {
        me.ip = ip;
        me.lastSeen = Date.now();
        ch = true;
      }
    }
    if (ch) writeDev(devs);
    return send(res, 200, JSON.stringify({ reg: reg, ip: ip, how: how }));
  }
  if (url === '/api/device' && req.method === 'POST') {
    var bd = '';
    req.on('data', function (c) {
      bd += c;
      if (bd.length > 1e4) req.destroy();
    });
    req.on('end', function () {
      var ip2 = clientIp(req),
        f = pinFails[ip2] || { n: 0, until: 0 };
      if (Date.now() < f.until) return send(res, 429, '{"ok":false}');
      try {
        var b = cz(JSON.parse(bd));
        if (b.restore && b.did && b.machine && !readDev()[b.did]) {
          // a tablet that remembers its machine but the server lost the record (no PIN needed, nothing changes)
          var dv = readDev();
          dv[b.did] = { did: String(b.did), machine: String(b.machine), ip: ip2, updated: Date.now() };
          writeDev(dv);
          appendEvent({
            eid: 'dev-' + Date.now() + '-' + b.did,
            type: 'device_set',
            station: String(b.machine),
            d: { did: b.did, machine: b.machine, previous: null, ip: ip2, restored: true },
            serverTime: Date.now(),
            lateBy: 0
          });
          return send(res, 200, '{"ok":true}');
        }
        if (String(b.pin) !== PIN) {
          f.n++;
          if (f.n >= 5) {
            f.until = Date.now() + 300000;
            f.n = 0;
          }
          pinFails[ip2] = f;
          return send(res, 403, '{"ok":false}');
        }
        pinFails[ip2] = { n: 0, until: 0 };
        if (!b.did || !b.machine || String(b.machine).length > 40) return send(res, 400, '{"ok":false}');
        var devs2 = readDev(),
          prev = devs2[b.did] ? devs2[b.did].machine : null;
        devs2[b.did] = { did: String(b.did), machine: String(b.machine), ip: ip2, updated: Date.now() };
        writeDev(devs2);
        appendEvent({
          eid: 'dev-' + Date.now() + '-' + b.did,
          type: 'device_set',
          station: String(b.machine),
          d: { did: b.did, machine: b.machine, previous: prev, ip: ip2 },
          serverTime: Date.now(),
          lateBy: 0
        });
        send(res, 200, '{"ok":true}');
      } catch (x) {
        send(res, 400, '{"ok":false}');
      }
    });
    return;
  }
  if (url === '/api/reset' && req.method === 'POST') {
    var rb = '';
    req.on('data', function (c) {
      rb += c;
      if (rb.length > 1e4) req.destroy();
    });
    req.on('end', function () {
      var ip3 = clientIp(req),
        f3 = pinFails[ip3] || { n: 0, until: 0 };
      if (Date.now() < f3.until) return send(res, 429, '{"ok":false}');
      try {
        var b3 = JSON.parse(rb);
        if (String(b3.pin) !== PIN) {
          f3.n++;
          if (f3.n >= 5) {
            f3.until = Date.now() + 300000;
            f3.n = 0;
          }
          pinFails[ip3] = f3;
          return send(res, 403, '{"ok":false}');
        }
        pinFails[ip3] = { n: 0, until: 0 };
        var arch = null;
        if (fs.existsSync(LOG)) {
          arch =
            LOG.replace(/(\.jsonl)?$/, '') +
            '-archive-' +
            new Date().toISOString().replace(/[:.]/g, '-') +
            '.jsonl';
          fs.renameSync(LOG, arch);
        }
        try {
          fs.unlinkSync(META);
        } catch (e) {}
        resetEpoch = Date.now();
        CACHE = freshCache();
        catReset();
        console.log('Test data reset by ' + ip3 + '. Old log archived as ' + arch);
        send(res, 200, '{"ok":true}');
      } catch (x) {
        send(res, 400, '{"ok":false}');
      }
    });
    return;
  }
  if (url === '/api/serial') {
    var sp = q.pcc || '',
      sf = readAll().filter(function (x) {
        return x.type === 'serial_set' && x.pcc === sp;
      })[0];
    return send(
      res,
      200,
      JSON.stringify({
        serial: sf ? { start: sf.d.start, qty: sf.d.qty, by: sf.byName, t: sf.serverTime } : null
      })
    );
  }
  if (url === '/api/status' && req.method === 'POST') {
    var sb = '';
    req.on('data', function (c) {
      sb += c;
      if (sb.length > 1e5) req.destroy();
    });
    req.on('end', function () {
      try {
        var st = JSON.parse(sb),
          prev = {};
        Object.keys(statuses).forEach(function (k) {
          if (statuses[k].station === st.station && statuses[k].pcc === st.pcc) {
            prev[k] = statuses[k];
            delete statuses[k];
          }
        });
        if (!st.clear) {
          var key = st.station + '|' + st.pcc + '|' + st.rn,
            was = prev[key];
          st.key = key;
          st.t = Date.now();
          st.arrivedAt = st.arrived ? (was && was.arrived && was.arrivedAt) || Date.now() : 0;
          statuses[key] = st;
        }
        send(res, 200, '{"ok":true}');
      } catch (x) {
        send(res, 400, '{"ok":false}');
      }
    });
    return;
  }
  if (url === '/api/qcqueue') {
    var qd = buildQc(),
      items = qd.items;
    Object.keys(statuses).forEach(function (k) {
      // first articles, from what each machine reports
      var s2 = statuses[k],
        key = s2.pcc + '|' + s2.rn + '|fa',
        o = qd.st[key] || {};
      if (o.released) return;
      items.push({
        key: key,
        kind: 'fa',
        pcc: s2.pcc,
        pn: s2.pn,
        rev: s2.rev,
        part: s2.part,
        qty: s2.qty,
        sn: s2.sn,
        station: s2.station,
        by: s2.by,
        rn: s2.rn,
        opNo: s2.rn,
        arrived: !!s2.arrived,
        arrivedAt: s2.arrivedAt,
        etaAt: s2.etaAt,
        workers: o.workers || [],
        ticked: o.tk
          ? Object.keys(o.tk).filter(function (i) {
              return o.tk[i];
            }).length
          : 0,
        busy:
          !!(o.workers && o.workers.length) ||
          !!(
            o.tk &&
            Object.keys(o.tk).some(function (i) {
              return o.tk[i];
            })
          )
      });
    });
    var rank = function (x) {
      return x.kind === 'ar' ? 0 : x.arrived ? 1 : 2;
    };
    items.sort(function (a, b) {
      return rank(a) !== rank(b)
        ? rank(a) - rank(b)
        : a.arrived
          ? a.arrivedAt - b.arrivedAt
          : a.etaAt - b.etaAt;
    });
    return send(
      res,
      200,
      JSON.stringify({
        now: Date.now(),
        items: items,
        waiting: qd.waiting,
        regulatory: qd.regulatory.slice(-10)
      })
    );
  }
  if (url === '/ar') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(arHtml());
  }
  if (url === '/api/flow') return send(res, 200, JSON.stringify(buildFlow()));
  if (url === '/api/share' && req.method === 'POST')
    return readBody(req, res, function (b) {
      // share an operation with a second machine (programming PCs and Monitors)
      var dn = readDev()[cookieDid(req)],
        prog = !!dn && /^p[mtw]\d/i.test(likeOf(dn.machine));
      if (!isMonitor(req) && !isSup(req) && !prog)
        return send(
          res,
          403,
          JSON.stringify({
            ok: false,
            err: 'Sharing an operation is done from a programming PC or a Monitor.'
          })
        );
      var pcc = String(b.pcc || ''),
        rn = +b.rn,
        to = String(b.to || ''),
        j = allJobs().filter(function (x) {
          return x.no === pcc;
        })[0],
        r =
          j &&
          j.route.filter(function (x) {
            return +x.n === rn;
          })[0];
      if (!r)
        return send(
          res,
          404,
          JSON.stringify({ ok: false, err: 'That PCC or operation is not on the floor.' })
        );
      if (!machineList()[r.wc])
        return send(
          res,
          400,
          JSON.stringify({
            ok: false,
            err: 'OP' + rn + ' is a ' + r.wc + ' operation, not machine work, so it cannot be shared.'
          })
        );
      if ((machineList()[r.wc] || []).indexOf(to) < 0)
        return send(
          res,
          400,
          JSON.stringify({
            ok: false,
            err: to + ' is not a ' + r.wc + ' machine (OP' + rn + ' needs a ' + r.wc + ' machine).'
          })
        );
      var fo = (buildFlow(true)[pcc] || {})[rn] || {};
      if (fo.done)
        return send(res, 400, JSON.stringify({ ok: false, err: 'That operation is already complete.' }));
      if (b.remove) {
        if (
          (fo.made && fo.made[to]) ||
          (fo.scr && fo.scr[to]) ||
          (fo.started && (fo.owners || []).indexOf(to) > -1 && (fo.helpers || []).indexOf(to) < 0)
        )
          return send(res, 400, JSON.stringify({ ok: false, err: to + ' has already worked on it.' }));
        if ((fo.helpers || []).indexOf(to) < 0)
          return send(
            res,
            400,
            JSON.stringify({ ok: false, err: to + ' is not a helper on this operation.' })
          );
      } else if (to === r.mc || (fo.owners || []).indexOf(to) > -1 || (fo.helpers || []).indexOf(to) > -1)
        return send(res, 400, JSON.stringify({ ok: false, err: to + ' already has this operation.' }));
      appendEvent({
        eid: 'sh-' + Date.now() + '-' + pcc + '-' + rn + '-' + to,
        type: b.remove ? 'op_unshare' : 'op_share',
        station: 'SHARE',
        pcc: pcc,
        pn: j.pn,
        rev: j.rev,
        opNo: rn,
        byName: String(b.by || (dn ? dn.machine : '') || '').slice(0, 40),
        d: { to: to, from: String(b.from || '') },
        serverTime: Date.now(),
        lateBy: 0
      });
      jobsCache.t = 0;
      send(res, 200, '{"ok":true}');
    });
  if (url === '/badges') {
    if (isMonitor(req) && !unlocked(req)) return lockedPage(res, 'Badges');
    if (!isMonitor(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>Badges are managed from a Management station</h2>',
        'text/html; charset=utf-8'
      );
    try {
      return send(res, 200, rfc(path.join(DIR, 'badges.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/badge') {
    // a tablet asks who a scanned card belongs to: name, number and role (mgmt / head + discipline) come back
    var bdu = String(q.uid || '').toUpperCase(),
      bdb = badgeState()[bdu];
    if (!bdb) return send(res, 200, JSON.stringify({ ok: false, err: 'unknown' }));
    if (!bdb.active) return send(res, 200, JSON.stringify({ ok: false, err: 'inactive' }));
    return send(
      res,
      200,
      JSON.stringify({ ok: true, emp: bdb.emp, name: bdb.name, role: bdb.role || '', disc: bdb.disc || '' })
    );
  }
  if (url === '/api/signer') {
    // the scheduler's sign-off dialog: who is this card, and what may they sign for? (Monitor only)
    if (!isMonitor(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var sgu = String(q.uid || '')
        .toUpperCase()
        .replace(/\s/g, ''),
      sgb = badgeState()[sgu];
    if (!sgb || !sgb.active)
      return send(
        res,
        200,
        JSON.stringify({ ok: false, err: 'This card is not registered or is switched off.' })
      );
    if (!sgb.role)
      return send(res, 200, JSON.stringify({ ok: false, err: sgb.name + ' has no sign-off role.' }));
    return send(
      res,
      200,
      JSON.stringify({ ok: true, uid: sgb.uid, emp: sgb.emp, name: sgb.name, role: sgb.role, disc: sgb.disc })
    );
  }
  if (url === '/api/badges') {
    if (!isMonitor(req))
      return send(
        res,
        403,
        JSON.stringify({ ok: false, err: 'Badges are managed from a Management station.' })
      );
    if (!unlocked(req)) return lockedApi(res);
    if (req.method === 'GET') {
      var bdl = Object.keys(badgeState())
        .map(function (k) {
          return badgeState()[k];
        })
        .sort(function (a, b) {
          return String(a.emp).localeCompare(String(b.emp), undefined, { numeric: true }) || b.at - a.at;
        });
      return send(res, 200, JSON.stringify({ ok: true, badges: bdl }));
    }
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        // register, replace or switch a card on or off
        var uid = String(b.uid || '')
            .toUpperCase()
            .replace(/\s/g, ''),
          cur = badgeState()[uid],
          bad = function (m) {
            return send(res, 400, JSON.stringify({ ok: false, err: m }));
          };
        var emp = String(b.emp != null ? b.emp : cur ? cur.emp : '').trim(),
          nm = String(b.name != null ? b.name : cur ? cur.name : '')
            .replace(/\s+/g, ' ')
            .trim(),
          on = b.active === undefined ? (cur ? cur.active : true) : !!b.active;
        if (!/^([0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/.test(uid))
          return bad('The card ID must be 8, 14 or 20 hex characters (scan the card).');
        if (!/^[A-Za-z0-9._-]{1,12}$/.test(emp))
          return bad('Employee number: 1 to 12 letters, numbers, dot, dash or underscore.');
        if (!nm || nm.length > 40) return bad('Enter the employee name (up to 40 characters).');
        var role = b.role !== undefined ? String(b.role) : cur ? cur.role : '',
          disc = b.disc !== undefined ? String(b.disc) : cur ? cur.disc : '';
        if (role !== '' && role !== 'mgmt' && role !== 'head' && role !== 'super')
          return bad('Unknown role.');
        if (role === 'super' && on) {
          var sup2 = {},
            bsy = badgeState();
          Object.keys(bsy).forEach(function (k) {
            var y = bsy[k];
            if (y.active && y.role === 'super' && y.emp !== emp) sup2[y.emp] = 1;
          });
          if (Object.keys(sup2).length >= 2)
            return bad('There are already 2 supervisors. Take the role off one of them first.');
        }
        if (role === 'head') {
          if (SIGN_DISCS.indexOf(disc) < 0)
            return bad('A discipline head needs a discipline: Mill, Lathe or Wire.');
          if (on) {
            var others = {},
              bsx = badgeState();
            Object.keys(bsx).forEach(function (k) {
              var y = bsx[k];
              if (y.active && y.role === 'head' && y.disc === disc && y.emp !== emp) others[y.emp] = 1;
            });
            if (Object.keys(others).length >= SIGN_MAXHEADS)
              return bad(
                disc + ' already has ' + SIGN_MAXHEADS + ' heads. Take the role off one of them first.'
              );
          }
        } else disc = '';
        appendEvent({
          eid: 'bd-' + Date.now() + '-' + uid + '-' + Math.random().toString(36).slice(2, 5),
          type: 'badge_set',
          station: 'BADGE',
          pcc: '',
          opNo: null,
          byName: devName(req) || 'Management',
          d: { uid: uid, emp: emp, name: nm, active: on, role: role, disc: disc },
          serverTime: Date.now(),
          lateBy: 0
        });
        return send(res, 200, JSON.stringify({ ok: true, replaced: !!cur }));
      });
  }
  if (url === '/schedule') {
    if (!isMonQ(req) && !isSup(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>The scheduler opens from a Management station</h2>',
        'text/html; charset=utf-8'
      );
    try {
      return send(res, 200, rfc(path.join(DIR, 'schedule.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/pcc') {
    // everything about one PCC for the scheduler's overview: routing, where each operation stands, where it sits in each machine's queue
    if (!isMonQ(req))
      return send(
        res,
        403,
        JSON.stringify({ ok: false, err: 'The scheduler is used from a Management station.' })
      );
    var pc = String(q.pcc || ''),
      jb = allJobs().filter(function (x) {
        return x.no === pc;
      })[0];
    if (!jb) return send(res, 404, JSON.stringify({ ok: false, err: 'PCC ' + pc + ' is not on the floor.' }));
    readAll();
    var FLp = buildFlow(true),
      Fp = FLp[pc] || {},
      PS = progState(pc),
      parts = {},
      DM = { Mill: 'mill', Lathe: 'lathe', Wire: 'wire' };
    ['Mill', 'Lathe', 'Wire'].forEach(function (w) {
      var bd = schedBoard(w);
      bd.machines.concat([Object.assign({}, bd.unassigned, { name: '' })]).forEach(function (col) {
        col.items.forEach(function (it) {
          if (it.pcc !== pc) return;
          (parts[it.rn] = parts[it.rn] || []).push({
            m: col.name,
            qs: it.startH,
            remH: it.remH,
            st: it.status,
            main: it.status !== 'shared',
            pct: it.pct || 0,
            locked: !!it.locked
          });
        });
      });
    });
    var ops = jb.route.map(function (r) {
      var f = Fp[r.n] || {},
        fl = ['Mill', 'Lathe', 'Wire'].indexOf(r.wc) > -1,
        made = 0,
        scr = 0;
      Object.keys(f.made || {}).forEach(function (k) {
        made += Math.max(0, f.made[k]);
      });
      Object.keys(f.scr || {}).forEach(function (k) {
        scr += f.scr[k];
      });
      return {
        n: r.n,
        name: r.name || '',
        wc: r.wc,
        mc: r.mc || '',
        h: r.h || 0,
        done: !!(r.done || f.done),
        floor: fl,
        running: !!((f.owners || []).length && !f.done),
        owners: f.owners || [],
        helpers: f.helpers || [],
        made: made,
        scr: scr,
        key: pc + '|' + r.n,
        parts: parts[r.n] || [],
        prog: fl ? PS[DM[r.wc]] || 'none' : null
      };
    });
    return send(
      res,
      200,
      JSON.stringify({
        ok: true,
        now: Date.now(),
        pcc: pc,
        part: jb.part,
        pn: jb.pn,
        rev: jb.rev,
        po: jb.po,
        cust: jb.cust,
        qty: jb.qty,
        due: jb.due,
        dueDate: jb.dueDate || '',
        ops: ops
      })
    );
  }
  if (url === '/api/prio') {
    // the order each machine works its queue in (tablets sort by it)
    var po = {};
    ['Mill', 'Lathe', 'Wire'].forEach(function (w) {
      var b = schedBoard(w);
      b.machines.forEach(function (m) {
        po[m.name] = m.items.map(function (x) {
          return x.key;
        });
      });
      po['*' + w] = b.unassigned.items.map(function (x) {
        return x.key;
      });
    });
    return send(res, 200, JSON.stringify(po));
  }
  if (url === '/api/sched') {
    if (!(isMonitor(req) || (req.method === 'GET' && (isQuote(req) || isSup(req)))))
      return send(
        res,
        403,
        JSON.stringify({ ok: false, err: 'The scheduler is used from a Management station.' })
      );
    if (req.method === 'GET') {
      var wc = { mill: 'Mill', lathe: 'Lathe', wire: 'Wire' }[String(q.wc || 'mill').toLowerCase()];
      if (!wc) return send(res, 400, '{"ok":false}');
      var bd = schedBoard(wc);
      bd.now = Date.now();
      bd.pal = POPAL;
      bd.ro = !isMonitor(req);
      var af = null,
        getAct = function () {
          return af || (af = poActiveSet());
        };
      bd.machines.concat([bd.unassigned]).forEach(function (c) {
        c.items.forEach(function (it) {
          it.poc = poColourOf(it.po, getAct);
        });
      });
      return send(res, 200, JSON.stringify(bd));
    }
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        // "Update schedule": the whole draft goes to the floor at once (all checked first, then written)
        var by = String(devName(req) || 'Management').slice(0, 40),
          wc2 = String(b.wc || ''),
          ML2 = machineList()[wc2],
          bad = function (m) {
            return send(res, 400, JSON.stringify({ ok: false, err: m }));
          };
        if (!ML2) return bad('Unknown discipline.');
        var touched = (Array.isArray(b.touched) ? b.touched : [wc2]).map(String).filter(function (d, ix, a) {
          return SIGN_DISCS.indexOf(d) > -1 && a.indexOf(d) === ix;
        });
        if (touched.indexOf(wc2) < 0) touched.push(wc2);
        var sgn = signCheck(b.sign, touched);
        if (!sgn.ok)
          return send(
            res,
            403,
            JSON.stringify({
              ok: false,
              needSign: true,
              miss: sgn.miss,
              err: 'This update needs a badge tag from: ' + sgn.miss.join(', ') + '.'
            })
          );
        var moves = Array.isArray(b.moves) ? b.moves.slice(0, 1000) : [],
          jobs = allJobs(),
          FLx = buildFlow(true),
          plan = [],
          i;
        for (i = 0; i < moves.length; i++) {
          var mv = moves[i] || {},
            pcc = String(mv.pcc || ''),
            rn = +mv.rn,
            to = String(mv.to || '');
          var j = jobs.filter(function (x) {
              return x.no === pcc;
            })[0],
            r =
              j &&
              j.route.filter(function (x) {
                return +x.n === rn;
              })[0],
            f = (FLx[pcc] || {})[rn] || {};
          if (!r || r.wc !== wc2)
            return bad(
              'PCC ' +
                pcc +
                ' OP' +
                rn +
                ' is not a ' +
                wc2 +
                ' operation on the floor any more. Discard the draft and try again.'
            );
          if (to && ML2.indexOf(to) < 0) return bad(to + ' is not a ' + wc2 + ' machine.');
          if (f.done) continue;
          var cur = r.mc || '';
          if (to !== cur) {
            if ((f.owners || []).length && (f.owners || []).indexOf(to) < 0)
              return bad(
                'PCC ' + pcc + ' OP' + rn + ' has already started on ' + f.owners[0] + ', so it stays there.'
              );
            plan.push({ j: j, pcc: pcc, rn: rn, to: to, from: cur });
          }
        }
        var lists = b.lists || {},
          keys = Object.keys(lists);
        if (
          keys.some(function (k) {
            return (
              !(ML2.indexOf(k) > -1 || k === '*' + wc2) ||
              !Array.isArray(lists[k]) ||
              lists[k].length > 500 ||
              lists[k].some(function (x) {
                return typeof x !== 'string' || x.length > 60;
              })
            );
          })
        )
          return bad('Bad order list.');
        var splits = Array.isArray(b.splits) ? b.splits.slice(0, 200) : [],
          sp = [],
          mvMap = {};
        moves.forEach(function (m) {
          mvMap[String((m || {}).pcc) + '|' + +(m || {}).rn] = String((m || {}).to || '');
        });
        for (i = 0; i < splits.length; i++) {
          var s2 = splits[i] || {},
            pc2 = String(s2.pcc || ''),
            rn2 = +s2.rn,
            to2 = String(s2.to || ''),
            j2 = jobs.filter(function (x) {
              return x.no === pc2;
            })[0],
            r2 =
              j2 &&
              j2.route.filter(function (x) {
                return +x.n === rn2;
              })[0],
            f2 = (FLx[pc2] || {})[rn2] || {};
          if (!r2 || r2.wc !== wc2)
            return bad(
              'PCC ' +
                pc2 +
                ' OP' +
                rn2 +
                ' is not a ' +
                wc2 +
                ' operation on the floor any more. Discard the draft and try again.'
            );
          if (ML2.indexOf(to2) < 0) return bad(to2 + ' is not a ' + wc2 + ' machine.');
          if (f2.done) continue;
          var eff2 = pc2 + '|' + rn2 in mvMap ? mvMap[pc2 + '|' + rn2] : r2.mc || '';
          if (s2.remove) {
            if ((f2.helpers || []).indexOf(to2) < 0) continue;
            if ((f2.made && f2.made[to2]) || (f2.scr && f2.scr[to2]) || (f2.owners || []).indexOf(to2) > -1)
              return bad(
                to2 + ' has already worked on PCC ' + pc2 + ' OP' + rn2 + ', so it cannot be taken off.'
              );
            sp.push({ j: j2, pcc: pc2, rn: rn2, to: to2, remove: true });
          } else {
            var pct2 = Math.round(+s2.pct);
            if (!(pct2 >= 10 && pct2 <= 90)) pct2 = 50;
            if (to2 === eff2 || (f2.owners || []).indexOf(to2) > -1 || (f2.helpers || []).indexOf(to2) > -1)
              return bad(to2 + ' already has PCC ' + pc2 + ' OP' + rn2 + '.');
            sp.push({ j: j2, pcc: pc2, rn: rn2, to: to2, pct: pct2 });
          }
        }
        var t = Date.now(),
          n = 0;
        plan.forEach(function (p) {
          appendEvent({
            eid: 'al-' + t + '-' + p.pcc + '-' + p.rn,
            type: 'op_alloc',
            station: 'SCHED',
            pcc: p.pcc,
            pn: p.j.pn,
            rev: p.j.rev,
            opNo: p.rn,
            byName: by,
            d: { mc: p.to, from: p.from },
            serverTime: t,
            lateBy: 0
          });
          n++;
        });
        sp.forEach(function (p) {
          appendEvent({
            eid: 'sh-' + t + '-' + p.pcc + '-' + p.rn + '-' + p.to.replace(/\W/g, ''),
            type: p.remove ? 'op_unshare' : 'op_share',
            station: 'SHARE',
            pcc: p.pcc,
            pn: p.j.pn,
            rev: p.j.rev,
            opNo: p.rn,
            byName: by,
            d: { to: p.to, from: '', pct: p.pct || 0, planned: true },
            serverTime: t,
            lateBy: 0
          });
          n++;
        });
        keys.forEach(function (k) {
          appendEvent({
            eid: 'so-' + t + '-' + k.replace(/\W/g, '') + Math.random().toString(36).slice(2, 5),
            type: 'sched_order',
            station: 'SCHED',
            pcc: '',
            opNo: null,
            byName: by,
            d: { m: k, list: lists[k] },
            serverTime: t,
            lateBy: 0
          });
          n++;
        });
        appendEvent({
          eid: 'sg-' + t + '-' + wc2 + Math.random().toString(36).slice(2, 5),
          type: 'sched_signoff',
          station: 'SCHED',
          pcc: '',
          opNo: null,
          byName: by,
          d: {
            wc: wc2,
            touched: touched,
            signers: sgn.who,
            moved: plan.length,
            splits: sp.length,
            lists: keys.length
          },
          serverTime: t,
          lateBy: 0
        });
        jobsCache.t = 0;
        return send(
          res,
          200,
          JSON.stringify({
            ok: true,
            moved: plan.length,
            splits: sp.length,
            columns: keys.length,
            signedBy: sgn.who.map(function (x) {
              return x.name;
            })
          })
        );
      });
  }
  if (url === '/api/qcevents') {
    var qa = +q.after || 0;
    return send(
      res,
      200,
      JSON.stringify(
        since(qa).filter(function (e) {
          return (String(e.type).indexOf('qc_') === 0 || e.type === 'scrap') && (!q.pcc || e.pcc === q.pcc);
        })
      )
    );
  }
  if (url === '/api/thresholds') {
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        var t = {
          faMin: Math.max(5, Math.min(1000, Math.round(+b.faMin) || 60)),
          cycPct: Math.max(0, Math.min(500, Math.round(+b.cycPct))),
          cycN: 3
        };
        if (isNaN(t.cycPct)) t.cycPct = 25;
        try {
          fs.writeFileSync(THRFILE, JSON.stringify(t));
        } catch (e) {}
        send(res, 200, JSON.stringify(THR()));
      });
    return send(res, 200, JSON.stringify(THR()));
  }
  if (url === '/api/machines') {
    // live state of every machine, derived from the event log (programmer screens)
    var ms = {},
      TM = { setup: 1, fa: 1, running: 1, qcwait: 1 },
      thr = THR();
    readAll().forEach(function (e) {
      var s5 = e.station,
        d = e.d || {};
      if (
        !s5 ||
        /^(qc|p[mtw]\d)/i.test(likeOf(s5)) ||
        s5 === 'TEST' ||
        s5 === 'SHARE' ||
        s5 === 'SYSTEM' ||
        s5 === 'SCHED' ||
        s5 === 'BADGE'
      )
        return;
      var m = (ms[s5] = ms[s5] || {
          state: 'idle',
          label: 'No operator',
          since: e.serverTime,
          pcc: '',
          op: '',
          by: ''
        }),
        t = e.serverTime;
      function set(st, lb) {
        if (m.state === 'fa' && m.since) m.faMs = (m.faMs || 0) + (t - m.since);
        m.state = st;
        m.label = lb;
        m.since = t;
        m.lr = 0;
        m.lastCt = 0;
      }
      m.sim = e.type === 'sim_off' ? false : d.sim ? true : m.sim; // test feature: simulated machines count as online
      if (e.type === 'shift_start') {
        m.by = d.name || e.byName || '';
        set('stopped', 'Standing');
      } else if (e.type === 'shift_end') {
        m.by = '';
        m.pcc = '';
        m.op = '';
        set('idle', 'No operator');
      } else if (e.type === 'count') {
        if (m.state === 'running' && e.pcc === m.pcc && !d.set && d.n > 0) {
          if (m.lastCt) {
            var iv = (t - m.lastCt) / d.n;
            if (iv > 5000 && iv < 216e5) {
              (m.cyc = m.cyc || []).push(iv);
              if (m.cyc.length > 6) m.cyc.shift();
            }
          }
          m.lastCt = t;
        }
        if (e.pcc === m.pcc || d.sim) {
          m.pcc = e.pcc || m.pcc;
          m.cnt = d.set !== undefined ? d.set : (m.cnt || 0) + (d.n || 0);
          if (d.qty || d.q) m.qty = d.qty || d.q;
        }
      } else if (e.type === 'scrap') {
        if (e.pcc === m.pcc) m.scr = (m.scr || 0) + 1;
      } else if (e.type === 'timer_start') {
        var chg = (e.pcc && e.pcc !== m.pcc) || (e.opNo && 'OP' + e.opNo !== m.op);
        if (chg) {
          m.cnt = 0;
          m.scr = 0;
          m.qty = 0;
        }
        m.pcc = e.pcc || m.pcc;
        if (d.q) m.qty = d.q;
        m.op = e.opNo ? 'OP' + e.opNo : m.op;
        m.by = e.byName || m.by;
        set(d.k, d.k === 'running' ? 'Running' : d.k === 'setup' ? 'Setup' : 'First article');
        if (chg) {
          m.faMs = 0;
          m.cyc = [];
          m.lastCt = 0;
        }
      } else if (e.type === 'break_start') {
        m.pcc = e.pcc || m.pcc;
        if (d.k === 'lunch' && d.run && m.state === 'running') {
          m.lr = t;
        } else if (d.k === 'lunch') set('lunch', 'Lunch, machine standing');
        else set('issue', 'Issue' + (d.r ? ': ' + d.r : ''));
      } else if (e.type === 'break_end') {
        if (m.lr) m.lr = 0;
        else set('stopped', 'Standing');
      } else if (e.type === 'fa_sent' && (m.state === 'fa' || m.state === 'setup'))
        set('qcwait', 'Waiting for QC');
      else if (
        ['timer_stop', 'sign', 'fa_sent', 'op_complete', 'pcc_complete'].indexOf(e.type) > -1 &&
        TM[m.state]
      )
        set('stopped', 'Standing');
    });
    var nw = Date.now(); // alert flags: gentle prompts for support, never about people
    Object.keys(ms).forEach(function (k) {
      var m = ms[k],
        fl = [];
      m.fl = fl;
      if (m.state === 'fa') {
        var fa = (m.faMs || 0) + (nw - m.since);
        m.faMin = Math.round(fa / 60000);
        if (fa > thr.faMin * 60000) fl.push('prog');
      }
      if (m.state === 'running' && !m.lr && m.cyc && m.cyc.length >= thr.cycN) {
        var cm = camMsFor(m.pcc, m.op);
        if (cm > 0) {
          var tail = m.cyc.slice(-thr.cycN),
            av =
              tail.reduce(function (a, b) {
                return a + b;
              }, 0) / tail.length;
          m.camMs = Math.round(cm);
          m.cycMs = Math.round(av);
          if (av > cm * (1 + thr.cycPct / 100)) fl.push('cyc');
        }
      }
    });
    var on = {};
    Object.keys(stationSeen).forEach(function (k) {
      on[k] =
        Date.now() - stationSeen[k].t < 15000 ||
        (stationSeen[k].rest && Date.now() - stationSeen[k].t < 43200000);
    });
    Object.keys(ms).forEach(function (k) {
      ms[k].online = !!on[k] || !!ms[k].sim;
      ms[k].age = ms[k].sim ? 0 : stationSeen[k] ? Date.now() - stationSeen[k].t : null;
      Object.keys(statuses).forEach(function (sk) {
        var s6 = statuses[sk];
        if (s6.station === k && s6.qty) ms[k].qty = s6.qty;
      });
    });
    Object.keys(on).forEach(function (k) {
      if (!ms[k] && !/^(qc|p[mtw]\d)/i.test(k))
        ms[k] = {
          state: 'idle',
          label: 'No operator',
          since: Date.now(),
          pcc: '',
          op: '',
          by: '',
          online: on[k]
        };
    });
    return send(res, 200, JSON.stringify({ now: Date.now(), m: ms, thr: thr }));
  }
  if (url === '/api/plansheet') {
    // the planning sheet (xlsx) dropped in the plan-sheet folder: its order and notes drive the wall display
    var PSD = process.env.JOB_PLAN_DIR || path.join(DIR, 'plan-sheet'),
      pst = null,
      PEV = (parseFloat(process.env.JOB_PLAN_HOURS) || 2) * 36e5;
    /* planning does not change quickly and the Scheduler handles the day-to-day shuffling: the folder is looked at once every 2 hours (JOB_PLAN_HOURS), and when the server starts. /plan?refresh=1 forces a look. */
    if (planCache.j && Date.now() - (planCache.scan || 0) < PEV && !q.refresh)
      return send(res, 200, planCache.j);
    try {
      fs.readdirSync(PSD).forEach(function (f) {
        if (!/\.xlsx$/i.test(f) || /^~\$/.test(f)) return;
        var m = fs.statSync(path.join(PSD, f)).mtimeMs;
        if (!pst || m > pst.m) pst = { f: f, m: m };
      });
    } catch (e) {}
    if (!pst) {
      planCache = {
        scan: Date.now(),
        j: JSON.stringify({ ok: true, file: '', rows: [], dir: PSD, read: Date.now() })
      };
      return send(res, 200, planCache.j);
    }
    if (planCache.f === pst.f && planCache.m === pst.m) {
      planCache.scan = Date.now();
      return send(res, 200, planCache.j);
    }
    var pr;
    try {
      pr = readPlanSheet(fs.readFileSync(path.join(PSD, pst.f)));
    } catch (e) {
      return send(
        res,
        200,
        JSON.stringify({
          ok: false,
          file: pst.f,
          err: 'Could not read the sheet: ' + e.message,
          rows: [],
          dir: PSD
        })
      );
    }
    planCache = {
      f: pst.f,
      m: pst.m,
      scan: Date.now(),
      j: JSON.stringify({
        ok: true,
        file: pst.f,
        t: pst.m,
        rows: pr,
        dir: PSD,
        read: Date.now(),
        everH: PEV / 36e5
      })
    };
    return send(res, 200, planCache.j);
  }
  if (url === '/api/pocolours') {
    // the same PO colours the Scheduler uses, for the wall display
    var pcs = String(q.po || '')
        .split('|')
        .slice(0, 200),
      pco = {},
      nrm = function (s) {
        return String(s || '')
          .toLowerCase()
          .replace(/^po[\s:.-]*/, '')
          .replace(/[^a-z0-9]/g, '');
      },
      flo = {};
    allJobs().forEach(function (j) {
      if (j.po) flo[nrm(j.po)] = j.po;
    });
    pcs.forEach(function (p) {
      if (!p) return;
      var k = flo[nrm(p)] || p;
      pco[p] = POPAL[poColourOf(k, poActiveSet)];
    });
    return send(res, 200, JSON.stringify({ ok: true, c: pco }));
  }
  if (url === '/assist.js')
    return send(res, 200, rfc(path.join(DIR, 'assist.js')), 'application/javascript; charset=utf-8');
  if (url === '/api/assist-cfg') return send(res, 200, JSON.stringify(assistCfg() || {}));
  if (url === '/api/analyse') return anaRoute(req, res, url, q);
  if (url === '/spec.js')
    return send(res, 200, rfc(path.join(DIR, 'spec.js')), 'application/javascript; charset=utf-8');
  if (url === '/test3d') {
    try {
      return send(res, 200, rfc(path.join(DIR, 'test3d.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url.indexOf('/api/t3d/') === 0) {
    if (!readDev()[cookieDid(req)] && !process.env.JOB_OPEN_UPLOAD)
      return send(res, 403, JSON.stringify({ ok: false, err: 'Open this from a registered station.' }));
    return t3Route(req, res, url, q);
  }
  if (url === '/qcentry') {
    try {
      return send(res, 200, rfc(path.join(DIR, 'qcentry.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/report3d') {
    /* the inspection 3D PDF. GET ?pcc= = state, &get=1 = the PDF. POST ?pcc= = build it now (it also builds by itself once the final inspection is accepted). GET ?problems=1 = every PCC whose PDF failed or is waiting */
    if (!readDev()[cookieDid(req)] && !process.env.JOB_OPEN_UPLOAD)
      return send(res, 403, JSON.stringify({ ok: false, err: 'Open this from a registered station.' }));
    if (q.problems) {
      var pr = [],
        rd = [];
      try {
        rd = fs.readdirSync(RPT);
      } catch (e) {}
      rd.forEach(function (d) {
        var st = null;
        try {
          st = JSON.parse(fs.readFileSync(path.join(RPT, d, 'status.json'), 'utf8'));
        } catch (e) {}
        if (st && st.state && st.state !== 'done' && st.state !== 'queued' && st.state !== 'running')
          pr.push({ pcc: d, state: st.state, err: st.err, attempts: st.attempts, next: st.next });
        else if (st && st.warnings && st.warnings.length)
          pr.push({ pcc: d, state: 'warning', err: st.warnings.join('; ') });
      });
      return send(
        res,
        200,
        JSON.stringify({ ok: true, health: R3D.health, queue: R3D.q.slice(), busy: R3D.busy, problems: pr })
      );
    }
    var rp = String(q.pcc || '').slice(0, 40);
    if (!rp) return send(res, 400, JSON.stringify({ ok: false }));
    if (req.method === 'POST') {
      if (R3D.health && !R3D.health.ok)
        return send(
          res,
          200,
          JSON.stringify({ ok: false, err: 'The step3d tool is not ready: ' + R3D.health.err })
        );
      var P0 = r3dPlan(rp);
      if (P0.err) return send(res, 200, JSON.stringify({ ok: false, err: P0.err }));
      return send(res, 200, JSON.stringify(r3dEnqueue(rp, true)));
    }
    var RI = r3dInfo(rp),
      PO = RI.P;
    if (q.get) {
      if (!RI.built) return send(res, 404, 'No report built yet');
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="' + safe(PO.j.pn || rp) + '_inspection_3D.pdf"',
        'Cache-Control': 'no-store'
      });
      return fs.createReadStream(PO.out).pipe(res);
    }
    return send(
      res,
      200,
      JSON.stringify({
        ok: true,
        tool: !R3D.health || R3D.health.ok,
        toolErr: R3D.health && !R3D.health.ok ? R3D.health.err : '',
        model: PO.model,
        drawing: !!PO.drawing,
        built: RI.built,
        stale: RI.stale,
        state: RI.st.state || '',
        err: RI.st.err || PO.err || '',
        warnings: RI.st.warnings || [],
        verdict: RI.st.verdict || '',
        pages: RI.st.pages || 0,
        queued: RI.queued,
        running: RI.running,
        log: RI.running || RI.st.state === 'error' ? String(RI.st.log || '').slice(-1500) : '',
        recorded: Object.keys(PO.md.res).length
      })
    );
  }
  if (url === '/qcreport') {
    try {
      return send(res, 200, rfc(path.join(DIR, 'qcreport.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/meas-export') {
    // everything a 3D PDF tool (Tetra4D Automate, HOOPS ...) needs for one serial: dimensions with limits, measured values, result. With JOB_3DPDF_DIR set and &write=1 it is also written as <dir>/<pcc>_<sn>/package.json
    var xp = String(q.pcc || '').slice(0, 40),
      xs = Math.round(+q.sn),
      xr = recFor(xp),
      xe = critEff(xp).items,
      xv = {};
    (CACHE.byPcc.get(xp) || []).forEach(function (e) {
      if (e.type === 'qc_meas' && e.d && e.d.sn === xs) {
        if (e.d.val == null && e.d.ok == null) delete xv[e.d.no];
        else xv[e.d.no] = { v: e.d.val, ok: e.d.ok, by: e.byName, t: e.serverTime };
      }
    });
    var xj =
      allJobs().filter(function (x) {
        return x.no === xp;
      })[0] || {};
    var xchk = {};
    xchk[xs] = xv;
    remeasure(
      xchk,
      xe.map(function (i) {
        return { no: i.no, spec: SPEC.parseSpec(i.txt || '', xr.gen) };
      })
    );
    var xpk = {
      pcc: xp,
      sn: xs,
      pn: xj.pn,
      rev: xj.rev,
      part: xj.part,
      po: xj.po,
      cust: xj.cust,
      generalTolerance: xr.gen,
      dimensions: xe
        .filter(function (i) {
          return SPEC.measurable(i.txt, '');
        })
        .map(function (i) {
          var sp = SPEC.parseSpec(i.txt || '', xr.gen);
          return {
            balloon: i.no,
            page: i.pg,
            x: i.fx,
            y: i.fy,
            critical: !!i.crit,
            text: i.txt,
            limits: sp.kind === 'num' ? { nominal: sp.nom, lower: sp.lo, upper: sp.hi } : null,
            measured: xv[i.no] ? xv[i.no].v : null,
            ok: xv[i.no] ? xv[i.no].ok : null,
            by: xv[i.no] ? xv[i.no].by : null
          };
        })
    };
    if (q.write && process.env.JOB_3DPDF_DIR) {
      try {
        var xd = path.join(process.env.JOB_3DPDF_DIR, safe(xp) + '_' + xs);
        fs.mkdirSync(xd, { recursive: true });
        fs.writeFileSync(path.join(xd, 'package.json'), JSON.stringify(xpk, null, 1));
      } catch (e) {
        return send(res, 500, JSON.stringify({ ok: false, err: e.message }));
      }
    }
    return send(res, 200, JSON.stringify(xpk));
  }
  if (url === '/api/gentol' && req.method === 'POST') {
    /* the general tolerance for sizes that have none written: a flat +/- in mm (read from the drawing's title block, or typed by QC) or ISO 2768 m / f / c */
    if (!readDev()[cookieDid(req)] && !process.env.JOB_OPEN_UPLOAD)
      return send(res, 403, JSON.stringify({ ok: false, err: 'Open this from a registered station.' }));
    return readBody(req, res, function (b) {
      var pc = String(q.pcc || b.pcc || '').slice(0, 40),
        t = String(b.tol == null ? '' : b.tol)
          .trim()
          .toLowerCase()
          .replace(/[±+\-]/g, '')
          .replace(/,/g, '.')
          .replace(/^iso\s*2768\s*/, ''),
        g = null;
      if (/^[mfc]$/.test(t)) g = t;
      else if (/^\d*\.?\d+$/.test(t) && parseFloat(t) > 0 && parseFloat(t) <= 5) g = String(parseFloat(t));
      if (!pc || !g)
        return send(
          res,
          400,
          JSON.stringify({
            ok: false,
            err: 'Type a tolerance such as 0.1 (mm, plus or minus), or m, f or c for ISO 2768.'
          })
        );
      readAll();
      if (!CACHE.byPcc.get(pc)) return send(res, 404, JSON.stringify({ ok: false, err: 'PCC not found.' }));
      appendEvent({
        eid: 'gt-' + Date.now() + '-' + pc,
        type: 'gen_tol',
        station: devName(req),
        pcc: pc,
        byName: String(b.by || '').slice(0, 40),
        d: { gen: g, auto: b.auto ? 1 : undefined },
        serverTime: Date.now()
      });
      return send(res, 200, JSON.stringify({ ok: true, gen: g }));
    });
  }
  if (url === '/api/meas') {
    /* QC finals: measured sizes per serial number, checked against the tolerance read from the drawing (the server re-checks every value) */
    var mpc = String(q.pcc || '').slice(0, 40);
    if (!mpc) return send(res, 400, JSON.stringify({ ok: false }));
    var mrec = recFor(mpc),
      mci = critEff(mpc).items,
      mit = mci
        .map(function (i) {
          return {
            no: i.no,
            pg: i.pg,
            fx: i.fx,
            fy: i.fy,
            ar: i.ar,
            crit: !!i.crit,
            txt: i.txt || '',
            spec: SPEC.parseSpec(i.txt || '', mrec.gen)
          };
        })
        .filter(function (i) {
          return SPEC.measurable(i.txt, '');
        });
    var mnoMap = {};
    mit.forEach(function (i) {
      mnoMap[i.no] = i;
    });
    if (req.method === 'POST') {
      if (!readDev()[cookieDid(req)] && !process.env.JOB_OPEN_UPLOAD)
        return send(res, 403, JSON.stringify({ ok: false, err: 'Open this from a registered station.' }));
      return readBody(req, res, function (b) {
        var sn = Math.round(+b.sn),
          no = Math.round(+b.no),
          it = mnoMap[no];
        if (!(sn >= 0) || !it)
          return send(res, 400, JSON.stringify({ ok: false, err: 'Unknown serial number or dimension.' }));
        var val = null,
          ok = null;
        if (b.clear) {
          val = null;
          ok = null;
        } else if (it.spec.kind === 'num') {
          var x = SPEC.num(b.val);
          if (isNaN(x))
            return send(res, 400, JSON.stringify({ ok: false, err: 'Enter the measured size as a number.' }));
          val = x;
          ok = SPEC.check(it.spec, x);
          var band = Math.max(it.spec.hi - it.spec.lo, 0.01),
            far =
              Math.abs(x - it.spec.nom) >
              Math.max(
                0.25 * Math.abs(it.spec.nom),
                20 * band
              ); /* second line of defence: a value that far from the drawing size is almost always a slip (wrong dimension, misplaced decimal). The tablet asks the person; a script cannot skip the question */
          if (!it.spec.max && x < 0)
            return send(res, 200, JSON.stringify({ ok: false, err: 'A size cannot be negative.' }));
          if (far && b.confirm !== true)
            return send(
              res,
              200,
              JSON.stringify({
                ok: false,
                needConfirm: true,
                err:
                  'That is very far from the drawing size (' +
                  it.spec.nom +
                  '). Check you have the right dimension, then confirm.'
              })
            );
        } else {
          ok = b.ok === true || b.ok === false ? b.ok : null;
          if (ok === null) return send(res, 400, JSON.stringify({ ok: false, err: 'Choose OK or NOK.' }));
        }
        appendEvent({
          eid: 'ms-' + Date.now() + '-' + mpc + '-' + sn + '-' + no,
          type: 'qc_meas',
          station: devName(req),
          pcc: mpc,
          pn: String(b.pn || ''),
          rev: String(b.rev || ''),
          opNo: null,
          byName: String(b.by || '').slice(0, 40),
          d: {
            sn: sn,
            no: no,
            val: val,
            ok: ok,
            txt: it.txt.slice(0, 80),
            flags: Array.isArray(b.flags)
              ? b.flags.slice(0, 6).map(function (f) {
                  return String(f).slice(0, 40);
                })
              : undefined,
            src: b.src === 'entry' ? 'entry' : undefined
          },
          serverTime: Date.now()
        });
        return send(res, 200, JSON.stringify({ ok: true, val: val, pass: ok }));
      });
    }
    var mres = {},
      mscr = {},
      msr = CACHE.byPcc.get(mpc) || [];
    msr.forEach(function (e) {
      if (e.type === 'qc_meas' && e.d) {
        var s = (mres[e.d.sn] = mres[e.d.sn] || {});
        if (e.d.val == null && e.d.ok == null) delete s[e.d.no];
        else s[e.d.no] = { v: e.d.val, ok: e.d.ok, by: e.byName, t: e.serverTime };
      }
      if (e.type === 'scrap' && e.d && e.d.sn != null) mscr[e.d.sn] = 1;
    });
    remeasure(mres, mit);
    var msf = msr.filter(function (e) {
        return e.type === 'serial_set';
      })[0],
      mser = msf ? { start: msf.d.start, qty: msf.d.qty } : null;
    return send(
      res,
      200,
      JSON.stringify({
        ok: true,
        rec: mrec,
        serial: mser,
        scrapped: Object.keys(mscr).map(Number),
        items: mit,
        res: mres
      })
    );
  }
  if (url === '/plan') {
    try {
      return send(res, 200, rfc(path.join(DIR, 'plan.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/monitor') {
    // progress facts per PCC for the management monitor (the screen turns them into % and hours left)
    var pp = {},
      WT2 = {
        pcc_start: 1,
        tick: 1,
        tick_all: 1,
        timer_start: 1,
        count: 1,
        op_complete: 1,
        sign: 1,
        scrap: 1
      };
    readAll().forEach(function (e) {
      if (!e.pcc) return;
      var P = (pp[e.pcc] = pp[e.pcc] || { ops: {}, post: {} }),
        d = e.d || {};
      if (String(e.type).indexOf('qc_') === 0) {
        var kd = d.kind || 'fa';
        if (e.type === 'qc_release' && kd === 'fa' && d.from && d.rn != null) {
          var fo2 = (P.ops[d.rn] = P.ops[d.rn] || {
            started: 0,
            done: 0,
            cnt: 0,
            qty: 0,
            scr: 0,
            station: d.from
          });
          fo2.fa = (fo2.fa || 0) + 1;
          return;
        }
        if (e.type === 'qc_request') P.post.req = e.serverTime;
        else if (e.type === 'qc_ready' && kd === 'pre') P.post.preReady = e.serverTime;
        else if (e.type === 'qc_release' && kd === 'pre') P.post.preRel = e.serverTime;
        else if (e.type === 'qc_ready' && kd === 'finals') P.post.finReady = e.serverTime;
        else if (e.type === 'qc_release' && kd === 'finals') P.post.finRel = e.serverTime;
        return;
      }
      if (e.opNo == null || !WT2[e.type]) return;
      var o = (P.ops[e.opNo] = P.ops[e.opNo] || {
        started: 0,
        done: 0,
        cnt: 0,
        qty: 0,
        scr: 0,
        station: e.station
      });
      o.started = o.started || e.serverTime;
      o.station = e.station;
      if (e.type === 'count') {
        o.cnt = d.set !== undefined ? d.set : o.cnt + (d.n || 0);
        if (d.q || d.qty) o.qty = d.q || d.qty;
      }
      if (e.type === 'timer_start' && d.q) o.qty = d.q;
      if (e.type === 'scrap') o.scr++;
      if (e.type === 'op_complete') o.done = e.serverTime;
    });
    var FL = buildFlow(); // live rate of each operation in progress: parts per hour of every machine working on it (no machine names go to the Monitor)
    Object.keys(pp).forEach(function (pcc) {
      Object.keys(pp[pcc].ops).forEach(function (op) {
        var o = pp[pcc].ops[op],
          f = (FL[pcc] || {})[op];
        if (!f || !f.ct || o.done) return;
        var rate = 0,
          lock = 0;
        Object.keys(f.ct).forEach(function (st) {
          if (f.ct[st].ms > 0) {
            rate += 1 / f.ct[st].ms;
            if (f.ct[st].lock) lock = 1;
          }
        });
        if (rate > 0) {
          o.pph = Math.round(rate * 36000000) / 10;
          o.lock = lock;
        }
      });
    });
    return send(res, 200, JSON.stringify({ now: Date.now(), p: pp }));
  }
  if (url === '/api/prog') {
    // programming pool: up to 3 PCCs per discipline, one running timer per programmer
    var DS = ['mill', 'lathe', 'wire'],
      act = {},
      tot = {},
      dn = {},
      run = {},
      byw = {};
    DS.forEach(function (d0) {
      act[d0] = {};
    });
    function stopRun(rk, t) {
      var r = run[rk];
      if (r) {
        var ms = Math.max(0, t - r.t);
        tot[r.k] = (tot[r.k] || 0) + ms;
        var w0 = (byw[r.k] = byw[r.k] || {});
        w0[r.by] = (w0[r.by] || 0) + ms;
        delete run[rk];
      }
    }
    function stopK(k, t) {
      Object.keys(run).forEach(function (rk) {
        if (run[rk].k === k) stopRun(rk, t);
      });
    }
    readAll().forEach(function (e) {
      if (String(e.type).indexOf('prog_') !== 0) return;
      var d1 = (e.d || {}).disc,
        t = e.serverTime,
        k = d1 + '|' + e.pcc;
      if (!act[d1]) return;
      if (e.type === 'prog_pick') {
        if (
          !dn[k] &&
          !act[d1][e.pcc] &&
          Object.keys(act[d1]).filter(function (p) {
            return act[d1][p].station === e.station;
          }).length < 3
        )
          act[d1][e.pcc] = { by: e.byName, station: e.station, at: t };
      } else if (e.type === 'prog_drop') {
        if (act[d1][e.pcc] && act[d1][e.pcc].station === e.station) {
          stopK(k, t);
          delete act[d1][e.pcc];
        }
      } else if (e.type === 'prog_start') {
        // up to 2 timers can run at once per programmer; a 3rd start pauses the one running longest
        if (act[d1][e.pcc] && act[d1][e.pcc].station === e.station && !run[e.station + '#' + k]) {
          var mine2 = Object.keys(run).filter(function (rk) {
            return rk.indexOf(e.station + '#') === 0;
          });
          if (mine2.length >= 2) {
            mine2.sort(function (a, b2) {
              return run[a].t - run[b2].t;
            });
            stopRun(mine2[0], t);
          }
          run[e.station + '#' + k] = { k: k, t: t, by: e.byName };
        }
      } else if (e.type === 'prog_stop') {
        if (run[e.station + '#' + k]) stopRun(e.station + '#' + k, t);
      } else if (e.type === 'prog_done') {
        if (act[d1][e.pcc] && act[d1][e.pcc].station === e.station) {
          stopK(k, t);
          delete act[d1][e.pcc];
          dn[k] = { by: e.byName, at: t };
        }
      }
    });
    var nowT = Date.now(),
      out = { now: nowT, disc: {} };
    function who(k) {
      // recorded time per programmer, including a timer that is running right now
      var w1 = {};
      Object.keys(byw[k] || {}).forEach(function (n) {
        w1[n] = byw[k][n];
      });
      Object.keys(run).forEach(function (rk) {
        if (run[rk].k === k) w1[run[rk].by] = (w1[run[rk].by] || 0) + Math.max(0, nowT - run[rk].t);
      });
      return Object.keys(w1).map(function (n) {
        return { n: n, secs: Math.round(w1[n] / 1000) };
      });
    }
    DS.forEach(function (d2) {
      out.disc[d2] = {
        active: Object.keys(act[d2]).map(function (p) {
          var k = d2 + '|' + p,
            r = null;
          Object.keys(run).forEach(function (rk) {
            if (run[rk].k === k) r = { since: run[rk].t, by: run[rk].by, station: rk };
          });
          return {
            pcc: p,
            by: act[d2][p].by,
            station: act[d2][p].station,
            secs: Math.round((tot[k] || 0) / 1000),
            run: r,
            who: who(k)
          };
        }),
        done: {},
        spent: {}
      };
      Object.keys(tot).forEach(function (k) {
        if (k.indexOf(d2 + '|') === 0) {
          var p2 = k.slice(d2.length + 1);
          if (!act[d2][p2]) out.disc[d2].spent[p2] = { secs: Math.round(tot[k] / 1000), who: who(k) };
        }
      });
      Object.keys(dn).forEach(function (k) {
        if (k.indexOf(d2 + '|') === 0)
          out.disc[d2].done[k.slice(d2.length + 1)] = {
            by: dn[k].by,
            at: dn[k].at,
            secs: Math.round((tot[k] || 0) / 1000),
            who: who(k)
          };
      });
    });
    return send(res, 200, JSON.stringify(out));
  }
  if (url.indexOf('/models/') === 0) {
    // 3D models (STL): models/<PartNumber>_<Rev>.stl, sent compressed because STL compresses well
    var mf = decodeURIComponent(url.slice(8));
    if (!/^[A-Za-z0-9_. -]+\.stl$/i.test(mf)) return send(res, 400, '{"ok":false}');
    var mp = path.join(MODELS, mf);
    fs.stat(mp, function (er, stt) {
      if (er || !stt.isFile()) return send(res, 404, '{"ok":false}');
      var gzOk = /gzip/.test(req.headers['accept-encoding'] || ''),
        key = mp + stt.mtime.getTime();
      var hd = { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=300' };
      if (gzOk) {
        if (!gzCache[key]) {
          gzCache = {};
          gzCache[key] = require('zlib').gzipSync(fs.readFileSync(mp));
        }
        hd['Content-Encoding'] = 'gzip';
        hd['Content-Length'] = gzCache[key].length;
        res.writeHead(200, hd);
        return res.end(gzCache[key]);
      }
      hd['Content-Length'] = stt.size;
      res.writeHead(200, hd);
      fs.createReadStream(mp).pipe(res);
    });
    return;
  }
  /* QUOTING: pricebook.jsonl (Estitrack quotes + invoiced lines, made by tools/estitrack-import.js prices) joined with master.jsonl actual hours and machines-ref.json rates.
     Nothing is typed in: the suggestion is what the same part really cost and was really charged. The mark-up is learned from the shop's own past jobs (invoiced price / hours x machine rate). */
  if (url === '/api/quote-role')
    return send(res, 200, JSON.stringify({ ok: true, edit: isQuote(req), view: isMonQA(req) })); // Quote station = builds quotations; Management (order desk) = sees the board and marks Sent / Accepted / Rejected
  if (url === '/quote') {
    if (!isMonQA(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>Quoting opens from the Quote station (Management stations can view the quotations)</h2>'
      );
    try {
      return send(res, 200, rfc(path.join(DIR, 'quote.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/quote-init') {
    if (!isMonQA(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var qm = rateMap(),
      ml = Object.keys(qm)
        .map(function (k) {
          var m = qm[k];
          return {
            code: k,
            desc: m.description || k,
            group: m.group || '',
            kind: m.kind || '',
            axes: m.axes || 0,
            feature: m.feature || '',
            rate: m.ratePerHour || 0,
            setupRate: m.setupRatePerHour || m.ratePerHour || 0,
            supplier: m.outsideSupplier || '',
            queueDays: m.queueDays || 0
          };
        })
        .filter(function (m) {
          return m.code;
        });
    return send(
      res,
      200,
      JSON.stringify({
        ok: true,
        machines: ml,
        marginPct: learnedMargin(),
        nMaterials: materialsAll().length,
        rates: RT.load(RATESF),
        ht: htCatalog()
      })
    );
  }
  if (url === '/api/quote-load') {
    // hours of work already queued on each machine (the Scheduler / Gantt), so a quote's lead time starts when the machines are free
    if (!isMonQA(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var ld = {};
    try {
      ['Mill', 'Lathe', 'Wire', 'Heat treat'].forEach(function (w) {
        schedBoard(w, true).machines.forEach(function (m) {
          ld[m.name] = m.hours;
        });
      });
    } catch (e) {
      return send(res, 500, JSON.stringify({ ok: false, err: e.message }));
    }
    return send(res, 200, JSON.stringify({ ok: true, load: ld }));
  }
  if (url === '/api/quote-templates') {
    if (!isQuote(req)) return send(res, 403, JSON.stringify({ ok: false }));
    try {
      return send(res, 200, JSON.stringify({ ok: true, templates: templates() }));
    } catch (e) {
      return send(res, 500, JSON.stringify({ ok: false, err: e.message }));
    }
  }
  if (url === '/api/quote-similar') {
    if (!isQuote(req)) return send(res, 403, JSON.stringify({ ok: false }));
    try {
      return send(res, 200, JSON.stringify(similarJobs(q)));
    } catch (e) {
      return send(res, 500, JSON.stringify({ ok: false, err: e.message }));
    }
  }
  if (url === '/api/materials') {
    if (!isQuote(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var ws = String(q.q || '')
        .toUpperCase()
        .split(/\s+/)
        .filter(Boolean),
      mo = materialsAll()
        .filter(function (m) {
          var t = (m.id + ' ' + m.desc + ' ' + m.code + ' ' + m.shape + ' ' + m.size).toUpperCase();
          return ws.every(function (w) {
            return t.indexOf(w) >= 0;
          });
        })
        .slice(0, 40);
    return send(res, 200, JSON.stringify({ ok: true, items: mo }));
  }
  if (url === '/api/quote-list') {
    if (!isMonQA(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var qa = qAll();
    return send(
      res,
      200,
      JSON.stringify(
        Object.keys(qa)
          .map(function (k) {
            var x = qa[k];
            return {
              id: x.id,
              pn: x.pn,
              rev: x.rev,
              cust: x.cust,
              status: x.status,
              saved: x.saved,
              qtys: x.qtys,
              nParts: x.nParts || 1,
              sent: x.sent || '',
              po: x.po || '',
              validDays: x.validDays || 30,
              ccy: x.ccy || 'ZAR',
              ref: x.ref || '',
              lostWhy: x.lostWhy || '',
              value: x.value,
              done: x.done,
              pns: (x.parts || [])
                .map(function (p) {
                  return p.pn;
                })
                .filter(Boolean),
              parts: (x.parts || [])
                .filter(function (p) {
                  return p.pn;
                })
                .map(function (p) {
                  return { pn: p.pn, rev: p.rev || '', qty: +p.orderQty || 0 };
                }),
              followUp: x.followUp,
              summary: x.summary
            };
          })
          .sort(function (a, b) {
            return a.saved < b.saved ? 1 : -1;
          })
          .slice(0, 500)
      )
    );
  }
  if (url === '/api/quote-get') {
    if (!isMonQA(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var qg = qAll()[q.id];
    return send(res, qg ? 200 : 404, JSON.stringify(qg || { ok: false }));
  }
  if (url === '/api/quote-save' && req.method === 'POST') {
    if (!isMonQA(req))
      return send(res, 403, JSON.stringify({ ok: false, err: 'Quoting is done from the Quote station.' }));
    return readBody(req, res, function (b) {
      var qa2 = qAll(),
        id = String(b.id || '').replace(/[^A-Za-z0-9-]/g, '');
      if (!isQuote(req)) {
        // the order desk (Management) cannot make or edit a quotation: it can only mark an existing one Sent, Accepted (won) or Rejected (lost); nothing else in the record is taken from the browser
        var cur = qa2[id],
          st = String(b.status || '');
        if (!cur)
          return send(
            res,
            403,
            JSON.stringify({
              ok: false,
              err: 'Quotations are made at the Quote station. Management can mark a quotation Sent, Accepted or Rejected.'
            })
          );
        if (['sent', 'won', 'lost'].indexOf(st) < 0)
          return send(
            res,
            403,
            JSON.stringify({ ok: false, err: 'Management can mark a quotation Sent, Accepted or Rejected.' })
          );
        var nb = Object.assign({}, cur);
        nb.status = st;
        if (st === 'sent') {
          nb.sent = String(b.sent || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
          nb.followUp = String(b.followUp || '').slice(0, 10) || nb.followUp || '';
        }
        if (st === 'won') {
          nb.po = String(b.po || cur.po || '').slice(0, 60);
          if (b.pcc) nb.pcc = String(b.pcc).slice(0, 40);
          if (Array.isArray(b.parts) && Array.isArray(cur.parts))
            nb.parts = cur.parts.map(function (p, i) {
              var bp = b.parts[i];
              return bp && bp.pcc ? Object.assign({}, p, { pcc: String(bp.pcc).slice(0, 40) }) : p;
            });
        }
        if (st === 'lost') nb.lostWhy = String(b.lostWhy || '').slice(0, 80);
        b = nb;
      }
      if (!id && !b.pn && !b.cust && !(b.ops && b.ops.length) && !(b.parts && b.parts.length))
        return send(res, 400, JSON.stringify({ ok: false, err: 'Nothing to save: the quote is empty.' }));
      if (!id) {
        var yr = new Date().getFullYear(),
          mx = 0;
        Object.keys(qa2).forEach(function (k) {
          var m = /^Q-(\d{4})-(\d+)$/.exec(k);
          if (m && +m[1] === yr) mx = Math.max(mx, +m[2]);
        });
        id = 'Q-' + yr + '-' + ('000' + (mx + 1)).slice(-4);
      }
      b.id = id;
      b.saved = new Date().toISOString();
      b.by = devName(req);
      try {
        fs.appendFileSync(QFILE, JSON.stringify(b) + '\n');
      } catch (e) {
        return send(res, 500, JSON.stringify({ ok: false, err: 'Could not save the quote.' }));
      }
      send(res, 200, JSON.stringify({ ok: true, id: id }));
    });
  }
  /* HAND-OFF: the server is the USB stick. A programmer opens /handoff?pcc=... and saves the PCC's drawing, ballooned drawing and customer model(s) into a folder. When they confirm, the model files leave the server (moved to library/_delivered, purged after 30 days); the programmer's own part library is now the keeper. */
  if (url === '/api/handoff') {
    if (!isMonitor(req) && !isProg(req))
      return send(res, 403, JSON.stringify({ ok: false, err: 'Programming stations only.' }));
    var hj = allJobs().filter(function (j) {
      return String(j.no || j.pcc) === String(q.pcc);
    })[0];
    if (!hj) return send(res, 404, JSON.stringify({ ok: false, err: 'PCC ' + q.pcc + ' is not released.' }));
    var hk = safe2(hj.pn) + '__' + safe2(hj.rev || '-'),
      hf = [],
      dn = '';
    try {
      dn = fs.readFileSync(path.join(UPD, 'drawings', safe(q.pcc) + '.name'), 'utf8');
    } catch (e) {}
    if (fs.existsSync(path.join(UPD, 'drawings', safe(q.pcc) + '.pdf')))
      hf.push({
        kind: 'drawing',
        name: dn || hj.pn + '.pdf',
        url: '/files/drawings/' + encodeURIComponent(safe(q.pcc) + '.pdf')
      });
    ballooned()
      .filter(function (b) {
        return b.pcc === safe2(q.pcc);
      })
      .forEach(function (b) {
        hf.push({
          kind: 'ballooned',
          name: b.name || b.file,
          url: '/files/ballooned/' + encodeURIComponent(b.file)
        });
      });
    libList(hj.pn, hj.rev).forEach(function (f) {
      hf.push({
        kind: 'model',
        name: f.name,
        size: f.size,
        url: '/files/library/' + encodeURIComponent(hk) + '/' + encodeURIComponent(f.name)
      });
    });
    return send(
      res,
      200,
      JSON.stringify({ ok: true, pcc: q.pcc, pn: hj.pn, rev: hj.rev, part: hj.part, files: hf })
    );
  }
  if (url === '/api/handoff-done' && req.method === 'POST') {
    if (!isMonitor(req) && !isProg(req)) return send(res, 403, JSON.stringify({ ok: false }));
    return readBody(req, res, function (b) {
      var hj = allJobs().filter(function (j) {
        return String(j.no || j.pcc) === String(b.pcc);
      })[0];
      if (!hj) return send(res, 404, JSON.stringify({ ok: false, err: 'Unknown PCC.' }));
      var moved = 0; // v1.0: nothing leaves this server. The jobtrack server is the keeper of the part's files, so a repeat order has them at once.
      appendEvent({
        eid: 'ho-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        type: 'file_handoff',
        station: 'HANDOFF',
        pcc: String(b.pcc),
        pn: hj.pn,
        rev: hj.rev,
        opNo: null,
        byName: devName(req),
        serverTime: Date.now(),
        lateBy: 0,
        d: { models: moved }
      });
      send(res, 200, JSON.stringify({ ok: true, moved: moved }));
    });
  }
  if (url === '/handoff') {
    if (!isMonitor(req) && !isProg(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>File hand-off opens from a programming station</h2>'
      );
    try {
      return send(res, 200, rfc(path.join(DIR, 'handoff.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/pcc-next') {
    if (!isDesk(req))
      return send(
        res,
        403,
        JSON.stringify({ ok: false, err: 'PCC numbers are handed out to Management stations only.' })
      );
    var cn = Math.max(1, Math.min(200, Math.round(+q.count || 1)));
    if (q.peek) return send(res, 200, JSON.stringify({ ok: true, next: String(pccTop() + 1) }));
    return send(res, 200, JSON.stringify({ ok: true, pccs: pccReserve(cn, q.why) }));
  }
  if (url === '/api/quote-match') {
    if (!isMonQA(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var qm2 = quoteMatch(q.pn, q.id),
      rm3 = rateMap();
    if (!qm2) return send(res, 200, JSON.stringify({ ok: true, quote: null, library: libList(q.pn, q.rev) }));
    qm2.ops = (qm2.ops || []).map(function (o) {
      var m = rm3[o.mc] || {};
      o.mkind = m.kind || '';
      return o;
    });
    return send(res, 200, JSON.stringify({ ok: true, quote: qm2, library: libList(q.pn, q.rev) }));
  }
  if (url === '/api/library') {
    if (!isMonQA(req)) return send(res, 403, JSON.stringify({ ok: false }));
    return send(res, 200, JSON.stringify({ ok: true, files: libList(q.pn, q.rev) }));
  }
  if (url === '/api/quote-suggest') {
    if (!isQuote(req))
      return send(res, 403, JSON.stringify({ ok: false, err: 'Quoting is done from the Quote station.' }));
    try {
      return send(res, 200, JSON.stringify(quoteSuggest(q)));
    } catch (e) {
      return send(res, 500, JSON.stringify({ ok: false, err: 'Quote lookup failed: ' + e.message }));
    }
  }
  if (url === '/parts' || url === '/export') {
    if (isMonQA(req) && !unlocked(req))
      return lockedPage(res, url === '/parts' ? 'Part history' : 'Time export');
    if (!isMonQA(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>Part history and export open from a Management station</h2><p style="color:#8da2bd">Use the buttons in the Order intake area on Management 1 or Management 2.</p>',
        'text/html; charset=utf-8'
      );
    try {
      return send(
        res,
        200,
        fs.readFileSync(path.join(DIR, url.slice(1) + '.html')),
        'text/html; charset=utf-8'
      );
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url.indexOf('/vault/') === 0) {
    // a stored file by its hash: /vault/<sha256>/<original name>
    var vs = url.split('/'),
      vh = vs[2] || '',
      vf = VAULT.find(vh);
    if (!vf) return send(res, 404, '{"ok":false}');
    if (
      !(
        (isMonQA(req) && unlocked(req)) ||
        isProg(req) ||
        /\.(stl|mp4|webm|m4v)$/i.test(decodeURIComponent(vs[3] || ''))
      )
    )
      return send(res, 403, '{"ok":false}'); // models and videos are open on the shop network (the tablets show them anyway)
    var vn = decodeURIComponent(vs[3] || 'file');
    return serveFile(req, res, vf, path.extname(vn).toLowerCase(), true, null, vn);
  }
  if (url === '/api/quote-model-file') {
    // the customer's STEP model uploaded at quoting: the release of the quotation attaches it to the part, no second upload
    if (!isMonQA(req)) return send(res, 403, '{"ok":false}');
    var qmid = String(q.id || '');
    if (!/^[a-z0-9]{6,40}$/.test(qmid)) return send(res, 400, '{"ok":false}');
    var qmd = path.join(UPD, 'quote-models', qmid),
      qmf = ['model.step', 'model.stp']
        .map(function (n) {
          return path.join(qmd, n);
        })
        .filter(function (f) {
          return fs.existsSync(f);
        })[0];
    if (!qmf) return send(res, 404, '{"ok":false}');
    return serveFile(req, res, qmf, '.step', true);
  }
  if (url === '/api/inherit' && req.method === 'POST') {
    // a repeat order: the drawing, its page pictures / thumbnail and the BOM of the part's latest earlier PCC are linked to the new PCC (hard links: no extra copy on disk)
    if (!isDesk(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var npcc = String(q.pcc || ''),
      npn = String(q.pn || '');
    if (!npcc || !npn) return send(res, 400, JSON.stringify({ ok: false }));
    var cands = [];
    try {
      var cp0 = CAT.part(npn);
      if (cp0)
        cp0.pccs.forEach(function (c) {
          cands.push({ pcc: String(c.pcc), rev: c.rev, t: c.released_at || 0 });
        });
    } catch (e) {}
    allJobs().forEach(function (j) {
      if (pnKey(j.pn) === pnKey(npn)) cands.push({ pcc: String(j.no), rev: j.rev || '', t: 0 });
    });
    var wantR = CAT.revKey(q.rev || '');
    cands = cands
      .filter(function (c) {
        return c.pcc !== npcc && fs.existsSync(path.join(UPD, 'drawings', safe(c.pcc) + '.pdf'));
      })
      .sort(function (a, b) {
        return (CAT.revKey(b.rev || '') === wantR) - (CAT.revKey(a.rev || '') === wantR) || b.t - a.t;
      });
    if (!cands.length) return send(res, 200, JSON.stringify({ ok: true, from: '' }));
    var src = safe(cands[0].pcc),
      dst = safe(npcc),
      n2 = 0,
      dd = path.join(UPD, 'drawings');
    function lk(a, b) {
      if (!fs.existsSync(a) || fs.existsSync(b)) return;
      try {
        fs.linkSync(a, b);
      } catch (e) {
        fs.copyFileSync(a, b);
      }
      n2++;
    }
    lk(path.join(dd, src + '.pdf'), path.join(dd, dst + '.pdf'));
    lk(path.join(dd, src + '.name'), path.join(dd, dst + '.name'));
    try {
      var pgs = path.join(dd, src);
      if (fs.existsSync(pgs) && fs.statSync(pgs).isDirectory()) {
        mkdirp(path.join(dd, dst));
        fs.readdirSync(pgs).forEach(function (n) {
          lk(path.join(pgs, n), path.join(dd, dst, n));
        });
      }
    } catch (e) {}
    try {
      fs.readdirSync(path.join(UPD, 'boms')).forEach(function (n) {
        if (n.indexOf(src + '__') === 0 && !/\.replaced-/.test(n))
          lk(path.join(UPD, 'boms', n), path.join(UPD, 'boms', dst + n.slice(src.length)));
      });
    } catch (e) {}
    appendEvent({
      eid: 'up-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      type: 'file_upload',
      station: 'RELEASE',
      pcc: npcc,
      pn: npn,
      rev: String(q.rev || ''),
      opNo: null,
      byName: devName(req),
      d: { kind: 'drawing', name: 'from PCC ' + cands[0].pcc, size: 0, inherited: cands[0].pcc }
    });
    return send(res, 200, JSON.stringify({ ok: true, from: cands[0].pcc, linked: n2 }));
  }
  if (url === '/api/htlog') {
    // heat treatment: the furnace log (PDF) of a PCC, uploaded by the heat-treatment station and kept with the part for ever
    var hd = path.join(UPD, 'htlogs');
    if (req.method === 'GET') {
      var hl = [];
      try {
        fs.readdirSync(hd).forEach(function (n) {
          var m = /^(.+?)__(.+)$/.exec(n);
          if (m && (!q.pcc || m[1] === safe(q.pcc)) && !/\.replaced-/.test(n)) {
            var st = fs.statSync(path.join(hd, n));
            hl.push({ pcc: m[1], name: m[2], file: n, size: st.size, t: st.mtime.getTime() });
          }
        });
      } catch (e) {}
      return send(
        res,
        200,
        JSON.stringify(
          hl.sort(function (a, b) {
            return b.t - a.t;
          })
        )
      );
    }
    if (req.method === 'POST') {
      var hch = [],
        hn = 0,
        hbad = false;
      req.on('data', function (c) {
        hn += c.length;
        if (hn > 60e6) {
          hbad = true;
          return;
        }
        hch.push(c);
      });
      return req.on('end', function () {
        if (hbad) return send(res, 413, JSON.stringify({ ok: false, err: 'The file is over 60 MB.' }));
        var hb = Buffer.concat(hch);
        if (hb.slice(0, 5).toString() !== '%PDF-')
          return send(res, 400, JSON.stringify({ ok: false, err: 'This is not a PDF.' }));
        var hp = safe(q.pcc || ''),
          hnm = safe2(path.basename(q.name || 'heat-treatment-log.pdf'));
        if (!hp) return send(res, 400, JSON.stringify({ ok: false, err: 'Which PCC?' }));
        if (!/\.pdf$/i.test(hnm)) hnm += '.pdf';
        try {
          mkdirp(hd);
          fs.writeFileSync(path.join(hd, hp + '__' + hnm), hb);
        } catch (e) {
          return send(res, 500, JSON.stringify({ ok: false, err: 'Could not save the file.' }));
        }
        var hj = jobOf(q.pcc, CACHE.byPcc.get(q.pcc)) || {};
        appendEvent({
          eid: 'up-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
          type: 'file_upload',
          station: String(q.station || 'HT').slice(0, 20),
          pcc: String(q.pcc),
          pn: hj.pn || '',
          rev: hj.rev || '',
          opNo: q.op == null || q.op === '' ? null : +q.op,
          byName: '',
          d: { kind: 'htlog', name: hnm, size: hb.length }
        });
        setTimeout(function () {
          vaultSweep();
        }, 500);
        return send(res, 200, JSON.stringify({ ok: true, name: hnm }));
      });
    }
  }
  if (url === '/api/setup-note' && req.method === 'POST') {
    // a programmer's (or Management's) setup note for a part revision and operation: kept in master.jsonl for ever
    return readBody(req, res, function (b) {
      if (!(isProg(req) || isMonitor(req) || isAdmin(req) || /^P[MTW]\d/i.test(String(b.station || ''))))
        return send(res, 403, JSON.stringify({ ok: false, err: 'Programming or Management stations only.' }));
      var pn = String(b.pn || '')
          .trim()
          .slice(0, 60),
        tx = String(b.text || '')
          .trim()
          .slice(0, 2000);
      if (!pn || !tx)
        return send(res, 400, JSON.stringify({ ok: false, err: 'Part number and note text are needed.' }));
      try {
        masterAppend({
          t: 'setup_note',
          pn: pn,
          rev: String(b.rev || '')
            .trim()
            .slice(0, 20),
          op: b.op == null || b.op === '' ? null : +b.op,
          text: tx,
          by:
            devName(req) ||
            String(b.station || '')
              .toUpperCase()
              .slice(0, 12)
        });
      } catch (e) {
        return send(res, 500, JSON.stringify({ ok: false, err: 'Could not save the note.' }));
      }
      return send(res, 200, JSON.stringify({ ok: true }));
    });
  }
  if (url === '/api/setup-notes') {
    // for the tablets at set-up time as well as part history
    var mk1 = masterKnow(),
      kp = CAT.key(q.pn || ''),
      kr = q.rev ? CAT.revKey(q.rev) : '';
    return send(
      res,
      200,
      JSON.stringify(
        mk1.notes
          .filter(function (n) {
            return (
              CAT.key(n.pn) === kp &&
              (!kr || !n.rev || CAT.revKey(n.rev) === kr) &&
              (q.op == null || q.op === '' || n.op == null || +n.op === +q.op)
            );
          })
          .sort(function (a, b) {
            return b.at - a.at;
          })
          .slice(0, 50)
      )
    );
  }
  if (url.indexOf('/api/part') === 0 || url === '/api/export' || url === '/api/catalog') {
    if (!isMonQA(req))
      return send(res, 403, JSON.stringify({ ok: false, err: 'Part history is for Management stations.' }));
    if (url !== '/api/part/lookup' && url.indexOf('/api/part/routing') !== 0 && !unlocked(req))
      return lockedApi(res); // the Order desk's routing copy stays open
    if (!CAT.ok())
      return send(res, 503, JSON.stringify({ ok: false, err: 'Part history is off: ' + CAT.reason() }));
    try {
      catSync();
    } catch (e) {
      return send(res, 500, JSON.stringify({ ok: false, err: 'Catalogue sync failed: ' + e.message }));
    }
    if (url === '/api/catalog') return send(res, 200, JSON.stringify(CAT.stats()));
    if (url === '/api/part/search')
      return send(
        res,
        200,
        JSON.stringify(
          CAT.search(q.q, {
            limit: q.limit,
            test: q.test === '1',
            cust: q.cust,
            status: q.status,
            since: q.since,
            scrap: q.scrap === '1',
            notes: q.notes === '1',
            mach: q.mach,
            sort: q.sort
          })
        )
      );
    if (url === '/api/part/jobs') {
      // open PCCs show the machine each operation is on NOW (programming commits and scheduler moves), not the one it was released with
      var jd = CAT.jobs(q.q, {
          limit: q.limit,
          offset: q.offset,
          test: q.test === '1',
          cust: q.cust,
          status: q.status,
          since: q.since,
          scrap: q.scrap === '1',
          notes: q.notes === '1',
          mach: q.mach,
          sort: q.sort,
          dir: q.dir
        }),
        live = {};
      allJobs().forEach(function (j) {
        live[j.no] = j;
      });
      (jd.rows || []).forEach(function (r) {
        var lj = r.status === 'open' && live[r.pcc];
        if (lj)
          r.ops.forEach(function (o) {
            var lr = lj.route.filter(function (x) {
              return +x.n === +o.n;
            })[0];
            if (lr && lr.mc && o.st !== 'done') o.mc = lr.mc;
          });
      });
      return send(res, 200, JSON.stringify(jd));
    }
    if (url === '/api/part/quick') return send(res, 200, JSON.stringify(CAT.quick(q.q)));
    if (url === '/api/part/facets') return send(res, 200, JSON.stringify(CAT.facets()));
    if (url === '/api/part/lookup') {
      // routing of an earlier run: the machine it really ran on wins over the machine it was released with (only machines that exist in that area)
      var lk = CAT.lookup(q.pn, q.rev),
        ML3 = machineList();
      ['same', 'last'].forEach(function (k) {
        if (lk && lk[k] && lk[k].route)
          lk[k].route = lk[k].route.map(function (r) {
            var o = Object.assign({}, r),
              L = ML3[r.wc] || [],
              am = o.am;
            delete o.am;
            if (am && L.indexOf(am) > -1) o.mc = am;
            else if (o.mc && L.indexOf(o.mc) < 0) delete o.mc;
            return o;
          });
      });
      return send(res, 200, JSON.stringify(lk));
    }
    if (url === '/api/part/routing' && req.method === 'POST')
      return readBody(req, res, function (b) {
        // choose the DEFAULT or ALTERNATE way a part is made (or clear it / name it)
        if (!b.pn || !b.sig || ['default', 'alt', 'clear', 'label'].indexOf(b.role) < 0)
          return send(res, 400, JSON.stringify({ ok: false, err: 'Part, routing and role are needed.' }));
        fs.mkdirSync(ARCH, { recursive: true });
        fs.appendFileSync(
          ROUTEPREF,
          JSON.stringify({
            at: Date.now(),
            by: String(b.by || '').slice(0, 40),
            pk: CAT.key(b.pn),
            rk: CAT.revKey(b.rev || ''),
            sig: b.sig,
            role: b.role,
            label: String(b.label || '').slice(0, 60)
          }) + '\n'
        );
        return send(res, 200, JSON.stringify({ ok: true }));
      });
    if (url === '/api/part/routing') {
      var rt = CAT.routing(q.pn, q.rev, q.sig, routePref(q.pn, q.rev)),
        ML4 = machineList();
      if (rt)
        rt.route.forEach(function (r) {
          var L = ML4[r.wc] || [];
          if (r.mc && L.indexOf(r.mc) < 0) r.mc = '';
        });
      return send(res, 200, JSON.stringify(rt || { none: true }));
    }
    if (url === '/api/part') {
      var pr = CAT.part(q.pn) || { none: true };
      if (!pr.none) {
        var mk0 = masterKnow();
        pr.vault = VAULT.list(q.pn, '')
          .slice(0, 300)
          .map(function (l) {
            return {
              hash: l.hash,
              kind: l.kind,
              name: l.name,
              rev: l.rev,
              pcc: l.pcc,
              op: l.op,
              size: l.size,
              at: l.at
            };
          });
        pr.setup_notes = mk0.notes
          .filter(function (n) {
            return CAT.key(n.pn) === CAT.key(q.pn);
          })
          .sort(function (a, b) {
            return b.at - a.at;
          })
          .slice(0, 100);
        pr.part_info = mk0.info[CAT.key(q.pn)] || null;
      }
      return send(res, 200, JSON.stringify(pr));
    }
    if (url === '/api/part/vault-stats')
      return send(
        res,
        200,
        JSON.stringify(Object.assign(VAULT.stats(), { sweep: vaultLast, busy: vaultBusy }))
      );
    if (url === '/api/export') {
      var f = {
          po: q.po,
          pcc: q.pcc,
          pn: q.pn,
          cust: q.cust,
          from: dayMs(q.from),
          to: dayMs(q.to, true),
          test: q.test === '1'
        },
        x = exportRows(q.kind || 'ops', f);
      if (!x) return send(res, 400, JSON.stringify({ ok: false, err: 'Unknown export' }));
      if (q.fmt === 'json')
        return send(
          res,
          200,
          JSON.stringify({
            cols: x.cols.map(function (c) {
              return c[0];
            }),
            rows: x.rows.slice(0, +q.limit || 1e9).map(function (r) {
              return x.cols.map(function (c) {
                return c[1](r);
              });
            }),
            total: x.rows.length
          })
        );
      var fn = 'timing-' + (q.kind || 'ops') + '-' + new Date().toISOString().slice(0, 10) + '.csv';
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + fn + '"',
        'Cache-Control': 'no-store'
      });
      return res.end(toCsv(x.cols, x.rows));
    }
  }
  if (url === '/api/backupstatus')
    return send(res, 200, JSON.stringify(backupStat || { ok: false, why: 'no backup made yet' }));
  if (url === '/api/pincheck' && req.method === 'POST')
    return readBody(req, res, function (b) {
      // the lock in front of the settings button: no side effects, same wrong-PIN limit as everything else
      var ip5 = clientIp(req),
        f5 = pinFails[ip5] || { n: 0, until: 0 };
      if (Date.now() < f5.until)
        return send(res, 429, '{"ok":false,"err":"Too many wrong PINs. Wait 5 minutes."}');
      if (String(b.pin) !== PIN) {
        f5.n++;
        if (f5.n >= 5) {
          f5.until = Date.now() + 300000;
          f5.n = 0;
        }
        pinFails[ip5] = f5;
        return send(res, 403, '{"ok":false,"err":"Wrong PIN."}');
      }
      pinFails[ip5] = { n: 0, until: 0 };
      return send(res, 200, '{"ok":true}');
    });
  if (url === '/api/alloc') {
    // programming companion: choose the machine of an operation and commit it, so the Gantt shows the operation on that machine
    if (req.method === 'GET') {
      var aw = { mill: 'Mill', lathe: 'Lathe', wire: 'Wire' }[String(q.wc || '').toLowerCase()];
      if (!aw) return send(res, 400, '{"ok":false}');
      var ab = schedBoard(aw, true);
      return send(
        res,
        200,
        JSON.stringify({
          ok: true,
          machines: ab.machines.map(function (m) {
            return { name: m.name, hours: m.hours, n: m.items.length };
          })
        })
      );
    }
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        var by = String(b.by || b.station || 'Programming').slice(0, 40),
          items = Array.isArray(b.ops)
            ? b.ops.slice(0, 40)
            : [{ pcc: b.pcc, op: b.op, mc: b.mc, ack: b.ack }],
          jobs = allJobs(),
          FLy = buildFlow(),
          ML4 = machineList(),
          plan = [],
          bad = function (m) {
            return send(res, 400, JSON.stringify({ ok: false, err: m }));
          };
        for (var i = 0; i < items.length; i++) {
          var it = items[i] || {},
            pc = String(it.pcc || ''),
            on = +it.op,
            mc = String(it.mc || ''),
            j = jobs.filter(function (x) {
              return x.no === pc;
            })[0],
            r =
              j &&
              j.route.filter(function (x) {
                return +x.n === on;
              })[0],
            f = (FLy[pc] || {})[on] || {};
          if (!r) return bad('PCC ' + pc + ' OP' + on + ' was not found.');
          if (!mc) return bad('Pick a machine for OP' + on + ' first.');
          if ((ML4[r.wc] || []).indexOf(mc) < 0) return bad(mc + ' is not a ' + r.wc + ' machine.');
          if (f.done) continue;
          if ((f.owners || []).length && f.owners.indexOf(mc) < 0)
            return bad('OP' + on + ' has already started on ' + f.owners[0] + ', so it stays there.');
          if ((r.mc || '') !== mc || (it.ack && r.rp))
            plan.push({ j: j, pcc: pc, rn: on, to: mc, from: r.mc || '' });
        }
        var t = Date.now();
        plan.forEach(function (p) {
          appendEvent({
            eid: 'al-' + t + '-' + p.pcc + '-' + p.rn,
            type: 'op_alloc',
            station: 'PROG',
            pcc: p.pcc,
            pn: p.j.pn,
            rev: p.j.rev,
            opNo: p.rn,
            byName: by,
            d: { mc: p.to, from: p.from, via: 'programming' },
            serverTime: t,
            lateBy: 0
          });
        });
        jobsCache.t = 0;
        return send(res, 200, JSON.stringify({ ok: true, changed: plan.length }));
      });
  }
  /* CRITICAL DIMENSIONS: marked in the balloon editor, dragged onto operations in the Companion, shown as thumbnail ticks on the tablets.
     Stored once per part + revision (the balloon numbers are fixed for a part + revision), so every later order of the part inherits them. */
  /* the customer's RFQ drawing of a quote is kept with the quote (uploads/quote-pdf/<id>.pdf, id = hash of the file): reopening the quote needs no new drop */
  // ---- Admin: won POs and the job pack (cover sheet, first-off, patrol, heat treatment sheet) ----
  if (url === '/won') {
    if (!isDesk(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>Won orders open from an Admin station</h2>',
        'text/html; charset=utf-8'
      );
    try {
      return send(res, 200, rfc(path.join(DIR, 'won.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/pack') {
    if (!isDesk(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>Job packs print from an Admin station</h2>',
        'text/html; charset=utf-8'
      );
    try {
      return send(res, 200, rfc(path.join(DIR, 'pack.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/logo.png') {
    try {
      return send(res, 200, rfc(path.join(DIR, 'logo.png')), 'image/png');
    } catch (e) {
      return send(res, 404, '');
    }
  }
  if (url === '/api/won') {
    if (!isDesk(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var wj = allJobs(),
      wq = qAll(),
      wpo = {},
      wo = [];
    wj.forEach(function (j) {
      var k = j.po || 'No PO';
      if (!wpo[k]) {
        wpo[k] = { po: k, cust: j.cust || '', pccs: [] };
        wo.push(wpo[k]);
      }
      var qm = quoteMatch(j.pn);
      wpo[k].pccs.push({
        no: j.no,
        pn: j.pn,
        rev: j.rev,
        part: j.part,
        qty: j.qty,
        dueDate: j.dueDate || '',
        due: j.due || '',
        ops: (j.route || []).length,
        h: j.h || 0,
        quote: qm ? { id: qm.id, status: qm.status } : null
      });
    });
    var pend = Object.keys(wq)
      .map(function (k) {
        return wq[k];
      })
      .filter(function (x) {
        return (
          x.status === 'won' &&
          !x.pcc &&
          !(
            x.parts &&
            x.parts.length &&
            x.parts.every(function (p) {
              return p.pcc;
            })
          )
        );
      })
      .map(function (x) {
        return {
          id: x.id,
          pn: x.pn,
          cust: x.cust,
          po: x.po || '',
          parts: (x.parts && x.parts.length ? x.parts : [x])
            .filter(function (p) {
              return p.pn && !p.pcc;
            })
            .map(function (p) {
              return { pn: p.pn, rev: p.rev || '', qty: +p.orderQty || 0 };
            })
        };
      });
    return send(res, 200, JSON.stringify({ ok: true, pos: wo, pending: pend }));
  }
  if (url === '/api/pack') {
    if (!isDesk(req)) return send(res, 403, JSON.stringify({ ok: false }));
    var PACKFILE = process.env.JOBPACK || path.join(DIR, 'packdata.jsonl');
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        var pk = String(q.pcc || '').replace(/[^A-Za-z0-9._-]/g, '');
        if (!pk || !b || typeof b.data !== 'object')
          return send(res, 400, JSON.stringify({ ok: false, err: 'Nothing to save.' }));
        try {
          fs.appendFileSync(
            PACKFILE,
            JSON.stringify({ pcc: pk, data: b.data, by: devName(req), t: Date.now() }) + '\n'
          );
        } catch (e) {
          return send(res, 500, JSON.stringify({ ok: false, err: 'Could not save.' }));
        }
        return send(res, 200, JSON.stringify({ ok: true }));
      });
    var pks = String(q.pcc || '')
        .split(',')
        .map(function (x) {
          return x.trim();
        })
        .filter(Boolean)
        .slice(0, 40),
      pj = allJobs(),
      sv = {};
    try {
      fs.readFileSync(PACKFILE, 'utf8')
        .split('\n')
        .forEach(function (ln) {
          if (!ln) return;
          try {
            var r = JSON.parse(ln);
            sv[r.pcc] = r.data;
          } catch (e) {}
        });
    } catch (e) {}
    var HTD = [];
    try {
      HTD = JSON.parse(fs.readFileSync(path.join(DIR, 'heattreat.json'), 'utf8')).procedures || [];
    } catch (e) {}
    var TPL = {};
    ['firstoff', 'patrol'].forEach(function (t) {
      try {
        TPL[t] = fs.readFileSync(path.join(DIR, 'packtpl', t + '.html'), 'utf8');
      } catch (e) {}
    });
    var packs = pks.map(function (no) {
      var jb = pj.filter(function (x) {
        return x.no === no;
      })[0];
      if (!jb) return { no: no, err: 'PCC ' + no + ' is not on the floor.' };
      var qm = null;
      try {
        var qax = qAll();
        Object.keys(qax).forEach(function (k) {
          var x = qax[k];
          if (
            !qm &&
            (String(x.pcc) === jb.no ||
              (x.parts || []).some(function (p) {
                return String(p.pcc) === jb.no;
              }))
          ) {
            var pp = (x.parts || []).filter(function (p) {
              return String(p.pcc) === jb.no;
            })[0];
            qm = pp ? Object.assign({}, x, pp) : x;
          }
        });
      } catch (e) {}
      var byPcc = !!qm;
      if (!qm) qm = quoteMatch(jb.pn) || {}; // the quote this PCC was released from (by PCC), else the best quote for the part
      var qSrc = qm.id ? { id: qm.id, status: qm.status } : null;
      jb = Object.assign({}, jb, {
        pn: qm.pn || jb.pn,
        rev: qm.rev || jb.rev,
        part: qm.desc || jb.part,
        po: (byPcc && qm.po) || jb.po,
        cust: qm.cust || jb.cust
      }); // drawing number, revision, description, PO and customer come from the quotation
      var qops = qm.ops || [],
        ht = qops
          .filter(function (o) {
            return o.kind === 'ht' && o.htId;
          })
          .map(function (o) {
            return o.htId;
          }),
        outs = qops
          .filter(function (o) {
            return o.kind === 'outside';
          })
          .map(function (o) {
            return String(o.name || '');
          }),
        fin = {},
        ot = outs.join(' ').toLowerCase();
      [
        ['machine', /machine line/],
        ['scotch', /scotch/],
        ['polish', /polish/],
        ['bead', /bead/],
        ['anoStd', /anodi[sz]e(?!.*inorg)|anodi/],
        ['anoInorg', /inorganic/],
        ['surtec', /surtec/],
        ['electro', /electropol/],
        ['cerakote', /cerakote/],
        ['passiv', /passiv/],
        ['poly', /polyurethane|poly-?u/]
      ].forEach(function (f) {
        if (f[1].test(ot)) fin[f[0]] = true;
      });
      if (qm.fin && typeof qm.fin === 'object') {
        fin = {};
        Object.keys(qm.fin).forEach(function (f) {
          if (qm.fin[f]) fin[f] = true;
        });
      } // ticked per part on the quote
      var htDoc = (qm.draw && qm.draw.htDoc) || '';
      var hasHt =
        (jb.route || []).some(function (r) {
          return r.wc === 'Heat treat';
        }) ||
        ht.length > 0 ||
        !!htDoc;
      var due = jb.dueDate ? new Date(jb.dueDate + 'T12:00:00') : null,
        goal = null;
      if (due) {
        goal = new Date(due.getTime() - 864e5);
        if (goal.getDay() === 0) goal = new Date(goal.getTime() - 2 * 864e5);
        else if (goal.getDay() === 6) goal = new Date(goal.getTime() - 864e5);
      }
      function dmy(d) {
        return d
          ? ('0' + d.getDate()).slice(-2) +
              '/' +
              ('0' + (d.getMonth() + 1)).slice(-2) +
              '/' +
              String(d.getFullYear()).slice(2)
          : '';
      }
      var matTxt = (qm.mat && qm.mat.desc) || (qm.draw && qm.draw.material) || '',
        htGuess = false;
      if ((hasHt || htDoc) && !ht.length && matTxt) {
        var mm = HTD.filter(function (x) {
          if (htDoc && String(x.doc || '').indexOf(htDoc) < 0) return false;
          try {
            return new RegExp(x.match || '$^', 'i').test(matTxt);
          } catch (e) {
            return false;
          }
        });
        var pk1 =
          mm.filter(function (x) {
            return x.phase === 'after-rough';
          })[0] || mm[0];
        if (pk1) {
          ht.push(pk1.id);
          htGuess = true;
        }
      }
      var pre = {
        material: (qm.mat && qm.mat.desc) || (qm.draw && qm.draw.material) || '',
        htReq: hasHt,
        htIds: ht,
        htGuess: htGuess,
        htDetails:
          ht
            .map(function (id) {
              var p = HTD.filter(function (x) {
                return x.id === id;
              })[0];
              return p ? p.doc || p.label : '';
            })
            .filter(function (x, i, arr) {
              return x && arr.indexOf(x) === i;
            })
            .join('; ') || (htDoc ? 'Document ' + htDoc : ''),
        fin: fin,
        patrol:
          qm.patrol && +qm.patrol.n > 0
            ? { n: Math.round(+qm.patrol.n), h: +qm.patrol.h > 0 ? +qm.patrol.h : 0 }
            : null,
        goal: dmy(goal),
        ship: dmy(due),
        scheduled: jb.qty,
        release: jb.qty,
        surplus: 0,
        quoteId: qm.id || '',
        outside: outs
      };
      var ce = critEff(no),
        cops = {};
      Object.keys(ce.assign).forEach(function (o) {
        ce.assign[o].forEach(function (n) {
          cops[n] = o;
        });
      });
      var crit = ce.items
        .filter(function (i) {
          return i.crit;
        })
        .map(function (i) {
          return { no: i.no, txt: i.txt || '', op: cops[i.no] || '' };
        });
      return { no: no, job: jb, pre: pre, saved: sv[no] || {}, crit: crit };
    });
    return send(res, 200, JSON.stringify({ ok: true, packs: packs, ht: HTD, tpl: TPL }));
  }
  if (url === '/api/quote-pdf') {
    if (!isQuote(req) && !(req.method === 'GET' && isMonQA(req)))
      return send(res, 403, JSON.stringify({ ok: false, err: 'Quotes open from the Quote station.' }));
    var qpd = path.join(UPD, 'quote-pdf');
    if (req.method === 'POST') {
      var qch = [],
        qn = 0,
        qbad = false;
      req.on('data', function (c) {
        qn += c.length;
        if (qn > 100e6) {
          qbad = true;
          return;
        }
        qch.push(c);
      });
      req.on('end', function () {
        if (qbad) return send(res, 413, JSON.stringify({ ok: false, err: 'Drawing is over 100 MB.' }));
        var qb = Buffer.concat(qch);
        if (qb.slice(0, 5).toString() !== '%PDF-')
          return send(res, 400, JSON.stringify({ ok: false, err: 'Not a PDF.' }));
        var qid = require('crypto').createHash('sha1').update(qb).digest('hex').slice(0, 16),
          qf = path.join(qpd, qid + '.pdf');
        try {
          fs.mkdirSync(qpd, { recursive: true });
          if (!fs.existsSync(qf)) {
            fs.writeFileSync(qf + '.tmp', qb);
            fs.renameSync(qf + '.tmp', qf);
          }
        } catch (x) {
          return send(res, 500, JSON.stringify({ ok: false, err: x.message }));
        }
        send(res, 200, JSON.stringify({ ok: true, id: qid }));
      });
      return;
    }
    if (!/^[a-f0-9]{16}$/.test(q.id || ''))
      return send(res, 400, JSON.stringify({ ok: false, err: 'Bad id' }));
    var qgf = path.join(qpd, q.id + '.pdf');
    if (!fs.existsSync(qgf)) return send(res, 404, JSON.stringify({ ok: false, err: 'Drawing not found' }));
    res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'private, max-age=86400' });
    return fs.createReadStream(qgf).pipe(res);
  }
  if (url === '/api/crit') {
    var CRD = path.join(UPD, 'crit'),
      crk = balKey(q.pcc || '');
    if (!crk) return send(res, 200, JSON.stringify({ ok: true, key: null, items: [], assign: {} }));
    var crf = path.join(CRD, crk + '.json'),
      crc = { items: [], assign: {} };
    try {
      crc = JSON.parse(fs.readFileSync(crf, 'utf8'));
    } catch (x) {}
    if (req.method === 'GET') {
      var ce = critEff(q.pcc);
      return send(
        res,
        200,
        JSON.stringify({
          ok: true,
          key: crk,
          items: ce.items,
          assign: ce.assign,
          auto: ce.auto,
          t: ce.t,
          by: ce.by
        })
      );
    }
    if (req.method === 'POST') {
      if (!isDesk(req) && !isSup(req) && !isProg(req))
        return send(
          res,
          403,
          JSON.stringify({
            ok: false,
            err: 'Only an Admin, Management, Supervisor or programming station can change critical dimensions.'
          })
        );
      return readBody(req, res, function (b) {
        var A = crc.assign || {};
        if (b.remap && typeof b.remap === 'object') {
          // balloons were renumbered or deleted in the editor: keep every assignment attached to the same feature
          var N = {};
          Object.keys(A).forEach(function (op) {
            var L = [];
            (A[op] || []).forEach(function (no) {
              var m = b.remap[no];
              if (m != null && m !== false) L.push(+m);
            });
            if (L.length) N[op] = L;
          });
          A = N;
          /* the stage-drawing assignments follow the same feature through a renumbering */
          try {
            var stf2 = path.join(UPD, 'stage', crk + '.json'),
              st2 = JSON.parse(fs.readFileSync(stf2, 'utf8')),
              SA = {};
            Object.keys(st2.assign || {}).forEach(function (op) {
              var L2 = [];
              st2.assign[op].forEach(function (no) {
                var m2 = b.remap[no];
                if (m2 != null && m2 !== false) L2.push(+m2);
              });
              if (L2.length) SA[op] = L2;
            });
            st2.assign = SA;
            var W2 = {};
            Object.keys(st2.who || {}).forEach(function (no) {
              var m3 = b.remap[no];
              if (m3 != null && m3 !== false) W2[m3] = st2.who[no];
            });
            st2.who = W2;
            fs.writeFileSync(stf2 + '.tmp', JSON.stringify(st2));
            fs.renameSync(stf2 + '.tmp', stf2);
          } catch (x) {}
        }
        if (b.assign && typeof b.assign === 'object') {
          A = {};
          Object.keys(b.assign)
            .slice(0, 80)
            .forEach(function (op) {
              var L = (b.assign[op] || [])
                .map(function (n) {
                  return Math.round(+n);
                })
                .filter(function (n, i, a) {
                  return n > 0 && n < 5000 && a.indexOf(n) === i;
                })
                .slice(0, 400);
              if (L.length)
                A[
                  String(op)
                    .replace(/[^0-9.]/g, '')
                    .slice(0, 10)
                ] = L;
            });
        }
        var items = crc.items || [];
        if (Array.isArray(b.items))
          items = b.items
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
        var keep = {};
        items.forEach(function (i) {
          if (i.crit) keep[i.no] = 1;
        });
        Object.keys(A).forEach(function (op) {
          A[op] = A[op].filter(function (n) {
            return keep[n];
          });
          if (!A[op].length) delete A[op];
        }); // an assignment only makes sense for a critical dimension
        var out = { items: items, assign: A, t: Date.now(), by: String(b.by || '').slice(0, 40) };
        try {
          fs.mkdirSync(CRD, { recursive: true });
          fs.writeFileSync(crf + '.tmp', JSON.stringify(out));
          fs.renameSync(crf + '.tmp', crf);
        } catch (x) {
          return send(res, 500, JSON.stringify({ ok: false, err: 'Could not save: ' + x.message }));
        }
        var ce2 = critEff(q.pcc);
        return send(
          res,
          200,
          JSON.stringify({
            ok: true,
            key: crk,
            items: ce2.items,
            assign: ce2.assign,
            auto: ce2.auto,
            t: out.t
          })
        );
      });
    }
  }

  /* ---------- STAGE DRAWINGS: every dimension of the drawing belongs to an operation; the machine tablet shows its own and ticks them off ----------
     assignments are kept per part + revision (they follow the balloon numbers); measured values are locked records in the log, each chained to the one before it */
  if (url === '/stage') {
    try {
      return send(res, 200, fs.readFileSync(path.join(DIR, 'stage.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  /* setup notes and threading boxes laid on the drawing (no balloons involved). Kept per part + revision;
     a new revision starts from the newest earlier revision of the same part */
  if (url === '/api/stage/notes') {
    var nk = balKey(q.pcc || '');
    if (!nk) return send(res, 200, JSON.stringify({ ok: false, err: 'Unknown PCC.' }));
    var nf = path.join(UPD, 'stage', nk + '-notes.json'),
      nRead = function () {
        try {
          return JSON.parse(fs.readFileSync(nf, 'utf8'));
        } catch (x) {
          return null;
        }
      },
      nInherit = function () {
        var part = nk.split('__')[0] + '__',
          best = null;
        try {
          fs.readdirSync(path.join(UPD, 'stage')).forEach(function (n) {
            if (n.indexOf(part) !== 0 || !/-notes\.json$/.test(n) || n === nk + '-notes.json') return;
            var m = fs.statSync(path.join(UPD, 'stage', n)).mtimeMs;
            if (!best || m > best.m) best = { n: n, m: m };
          });
          if (best)
            return {
              from: best.n.replace(/-notes\.json$/, '').split('__')[1],
              notes: JSON.parse(fs.readFileSync(path.join(UPD, 'stage', best.n), 'utf8')).notes || []
            };
        } catch (x) {}
        return null;
      };
    if (req.method === 'GET') {
      var nc = nRead(),
        ni = nc ? null : nInherit();
      return send(
        res,
        200,
        JSON.stringify({
          ok: true,
          notes: nc ? nc.notes || [] : ni ? ni.notes : [],
          from: ni ? ni.from : null,
          rev: nk.split('__')[1]
        })
      );
    }
    if (req.method === 'POST') {
      if (!isDesk(req) && !isSup(req) && !isProg(req))
        return send(
          res,
          403,
          JSON.stringify({
            ok: false,
            err: 'Only a programming, Supervisor or Management station can change notes.'
          })
        );
      return readBody(req, res, function (b) {
        var cur = nRead(),
          L = cur ? cur.notes || [] : (nInherit() || { notes: [] }).notes,
          who = String(devName(req) || 'a station').slice(0, 40),
          num = function (v, d) {
            v = parseFloat(v);
            return isFinite(v) ? Math.max(0, Math.min(1, v)) : d;
          };
        (Array.isArray(b.del) ? b.del : b.del ? [b.del] : []).forEach(function (id) {
          L = L.filter(function (n) {
            return n.id !== String(id);
          });
        });
        (Array.isArray(b.put) ? b.put : b.put ? [b.put] : []).forEach(function (p) {
          var id = String(p.id || '')
            .replace(/[^A-Za-z0-9_-]/g, '')
            .slice(0, 30);
          if (!id) return;
          var rec = {
            id: id,
            pg: Math.max(1, parseInt(p.pg, 10) || 1),
            fx: num(p.fx, 0.5),
            fy: num(p.fy, 0.5),
            w: Math.max(0.04, num(p.w, 0.2)),
            kind: p.kind === 'thread' ? 'thread' : 'note',
            op: String(p.op == null ? '' : p.op)
              .replace(/[^0-9.]/g, '')
              .slice(0, 10),
            text: String(p.text || '').slice(0, 4000),
            by: who,
            t: Date.now()
          };
          var at = -1;
          L.forEach(function (n, i) {
            if (n.id === id) at = i;
          });
          if (at < 0) L.push(rec);
          else L[at] = rec;
        });
        try {
          fs.mkdirSync(path.join(UPD, 'stage'), { recursive: true });
          fs.writeFileSync(nf + '.tmp', JSON.stringify({ notes: L, t: Date.now(), by: who }));
          fs.renameSync(nf + '.tmp', nf);
        } catch (x) {
          return send(res, 500, JSON.stringify({ ok: false, err: 'Could not save.' }));
        }
        return send(res, 200, JSON.stringify({ ok: true, notes: L }));
      });
    }
  }
  if (url === '/api/stage' || url === '/api/stage/commit' || url === '/api/stage/sign') {
    var stk = balKey(q.pcc || '');
    if (!stk) return send(res, 200, JSON.stringify({ ok: false, err: 'Unknown PCC.' }));
    var stf = path.join(UPD, 'stage', stk + '.json'),
      stpcc = String(q.pcc),
      STC = require('crypto');
    var stRead = function () {
        try {
          return JSON.parse(fs.readFileSync(stf, 'utf8'));
        } catch (x) {
          return { assign: {} };
        }
      },
      stEvs = function () {
        return (CACHE.byPcc.get(stpcc) || []).filter(function (e) {
          return e.type === 'stage_meas' || e.type === 'stage_sign';
        });
      },
      stHash = function (prev, e) {
        return STC.createHash('sha256')
          .update(
            prev + '|' + e.type + '|' + e.eid + '|' + e.serverTime + '|' + JSON.stringify(e.d && e.d.core)
          )
          .digest('hex')
          .slice(0, 16);
      },
      stBadge = function (uid) {
        var b =
          badgeState()[
            String(uid || '')
              .toUpperCase()
              .replace(/\s/g, '')
          ];
        return b && b.active ? b : null;
      },
      stPush = function (req0, type, d, core, by) {
        var ev0 = stEvs(),
          prev = ev0.length ? ev0[ev0.length - 1].d.h : '',
          e = {
            eid: 'st-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
            type: type,
            station: devName(req0),
            pcc: stpcc,
            opNo: null,
            byName: by,
            serverTime: Date.now(),
            d: d
          };
        d.core = core;
        d.prev = prev;
        d.h = stHash(prev, e);
        return appendEvent(e);
      };
    if (url === '/api/stage' && req.method === 'GET') {
      var sj = allJobs().filter(function (x) {
          return x.no === stpcc;
        })[0],
        srec = recFor(stpcc),
        sitems = critEff(stpcc).items.map(function (i) {
          var sp = SPEC.parseSpec(i.txt || '', srec.gen);
          return {
            no: i.no,
            pg: i.pg,
            fx: i.fx,
            fy: i.fy,
            ar: i.ar,
            crit: !!i.crit,
            txt: i.txt || '',
            spec: sp
          };
        });
      if (q.sig) {
        var sg = stEvs()
          .filter(function (e) {
            return e.type === 'stage_sign' && String(e.d.op) === String(q.sig);
          })
          .pop();
        return send(
          res,
          200,
          JSON.stringify({
            ok: !!sg,
            png: sg ? sg.d.png : '',
            by: sg ? sg.byName : '',
            t: sg ? sg.serverTime : 0
          })
        );
      }
      var recs = {},
        hist = {},
        signs = {},
        chainOk = true,
        prevH = '',
        nev = 0;
      stEvs().forEach(function (e) {
        nev++;
        if (e.d.prev !== prevH || e.d.h !== stHash(prevH, e)) chainOk = false;
        prevH = e.d.h;
        if (e.type === 'stage_meas') {
          var c = e.d.core;
          (hist[c.no] = hist[c.no] || []).push({
            v: c.val,
            ok: c.ok,
            by: e.byName,
            t: e.serverTime,
            op: c.op
          });
          recs[c.no] = {
            v: c.val,
            ok: c.ok,
            by: e.byName,
            t: e.serverTime,
            op: c.op,
            flags: e.d.flags || [],
            n: hist[c.no].length
          };
        } else signs[e.d.op] = { by: e.byName, t: e.serverTime };
      });
      var sdir = path.join(UPD, 'drawings', safe(stpcc)),
        spg = 0;
      try {
        fs.readdirSync(sdir).forEach(function (n) {
          if (/^p\d+\.jpg$/.test(n)) spg++;
        });
      } catch (x) {}
      return send(
        res,
        200,
        JSON.stringify({
          ok: true,
          key: stk,
          pn: sj ? sj.pn : '',
          rev: sj ? sj.rev : '',
          machine: devName(req),
          ops: sj
            ? (sj.route || []).map(function (r) {
                return { n: r.n, wc: r.wc, name: r.name || '' };
              })
            : [],
          items: sitems,
          assign: stRead().assign || {},
          who: stRead().who || {},
          pages: spg,
          recs: recs,
          signs: signs,
          chain: { ok: chainOk, n: nev }
        })
      );
    }
    if (url === '/api/stage' && req.method === 'POST') {
      if (!isDesk(req) && !isSup(req) && !isProg(req))
        return send(
          res,
          403,
          JSON.stringify({
            ok: false,
            err: 'Only a programming, Supervisor or Management station can give dimensions to operations.'
          })
        );
      return readBody(req, res, function (b) {
        /* a change is a small patch ({set:{no:op}} / {star:{no:true}}) merged into what is saved now, so two programmers working on different operations never overwrite each other */
        var cur = stRead(),
          A = cur.assign || {},
          W = cur.who || {},
          who = String(devName(req) || 'a station').slice(0, 40);
        var clean = function (o) {
          return String(o == null ? '' : o)
            .replace(/[^0-9.]/g, '')
            .slice(0, 10);
        };
        if (b.assign && typeof b.assign === 'object') {
          A = {};
          Object.keys(b.assign)
            .slice(0, 80)
            .forEach(function (op) {
              var L = (b.assign[op] || [])
                .map(function (n) {
                  return Math.round(+n);
                })
                .filter(function (n, i, a) {
                  return n > 0 && n < 5000 && a.indexOf(n) === i;
                })
                .slice(0, 800);
              if (L.length && clean(op)) A[clean(op)] = L;
            });
        }
        if (b.set && typeof b.set === 'object')
          Object.keys(b.set)
            .slice(0, 900)
            .forEach(function (k) {
              var no = Math.round(+k),
                o = clean(b.set[k]);
              if (!(no > 0 && no < 5000)) return;
              Object.keys(A).forEach(function (op) {
                A[op] = A[op].filter(function (n) {
                  return n !== no;
                });
                if (!A[op].length) delete A[op];
              });
              if (o) {
                (A[o] = A[o] || []).push(no);
                W[no] = { by: who, t: Date.now() };
              } else delete W[no];
            });
        var crf2 = path.join(UPD, 'crit', stk + '.json'),
          crc2 = null;
        try {
          crc2 = JSON.parse(fs.readFileSync(crf2, 'utf8'));
        } catch (x) {}
        var starred = false;
        if (crc2 && b.star && typeof b.star === 'object') {
          (crc2.items || []).forEach(function (it) {
            if (Object.prototype.hasOwnProperty.call(b.star, it.no)) {
              it.crit = !!b.star[it.no];
              starred = true;
            }
          });
        }
        /* the critical-dimension screens keep their own list: critical ones follow the operation they were given to here */
        if (crc2 && (starred || b.set || b.assign)) {
          var CA = crc2.assign || {},
            ownerOf2 = {};
          Object.keys(A).forEach(function (op) {
            A[op].forEach(function (n) {
              ownerOf2[n] = op;
            });
          });
          var critNo = {};
          (crc2.items || []).forEach(function (it) {
            if (it.crit) critNo[it.no] = 1;
          });
          Object.keys(CA).forEach(function (op) {
            CA[op] = CA[op].filter(function (n) {
              return critNo[n] && (!ownerOf2[n] || ownerOf2[n] === op);
            });
            if (!CA[op].length) delete CA[op];
          });
          Object.keys(critNo).forEach(function (n) {
            var o = ownerOf2[n];
            if (
              o &&
              !(CA[o] || []).some(function (x) {
                return x === +n;
              })
            )
              (CA[o] = CA[o] || []).push(+n);
          });
          crc2.assign = CA;
          crc2.t = Date.now();
          crc2.by = who;
        }
        try {
          fs.mkdirSync(path.join(UPD, 'stage'), { recursive: true });
          fs.writeFileSync(stf + '.tmp', JSON.stringify({ assign: A, who: W, t: Date.now(), by: who }));
          fs.renameSync(stf + '.tmp', stf);
          if (crc2 && (starred || b.set || b.assign)) {
            fs.writeFileSync(crf2 + '.tmp', JSON.stringify(crc2));
            fs.renameSync(crf2 + '.tmp', crf2);
          }
        } catch (x) {
          return send(res, 500, JSON.stringify({ ok: false, err: 'Could not save: ' + x.message }));
        }
        var crit = {};
        ((crc2 && crc2.items) || []).forEach(function (it) {
          if (it.crit) crit[it.no] = true;
        });
        return send(res, 200, JSON.stringify({ ok: true, assign: A, who: W, crit: crit }));
      });
    }
    if (url === '/api/stage/commit' && req.method === 'POST') {
      if (!readDev()[cookieDid(req)] && !process.env.JOB_OPEN_UPLOAD)
        return send(res, 403, JSON.stringify({ ok: false, err: 'Open this from a registered station.' }));
      return readBody(req, res, function (b) {
        /* the badge accepts the dimensions: nothing is recorded without a person physically at the tablet */
        var bd = stBadge(b.uid);
        if (!bd)
          return send(
            res,
            200,
            JSON.stringify({ ok: false, err: 'Badge not recognised. Tap your own badge to accept.' })
          );
        var itm = {};
        critEff(stpcc).items.forEach(function (i) {
          itm[i.no] = i;
        });
        var gen = recFor(stpcc).gen,
          ents = Array.isArray(b.entries) ? b.entries.slice(0, 400) : [],
          out = [],
          spans = ents.map(function (e) {
            return +e.ms || 0;
          });
        ents.forEach(function (e) {
          var no = Math.round(+e.no),
            it = itm[no],
            r = { no: no };
          if (!it) {
            r.err = 'Unknown dimension.';
            return out.push(r);
          }
          var sp = SPEC.parseSpec(it.txt || '', gen),
            val = null,
            ok = null,
            flags = [];
          if (sp.kind === 'num') {
            var x = SPEC.num(e.val);
            if (isNaN(x)) {
              r.err = 'Enter the measured size as a number.';
              return out.push(r);
            }
            val = x;
            ok = SPEC.check(sp, x);
            var band = Math.max(sp.hi - sp.lo, 0.01),
              far = Math.abs(x - sp.nom) > Math.max(0.25 * Math.abs(sp.nom), 20 * band);
            if (far && e.confirm !== true) {
              r.needConfirm = true;
              r.err =
                'Very far from the drawing size (' + sp.nom + '). Check the dimension and the decimal point.';
              return out.push(r);
            }
            if (!ok && e.confirmOut !== true) {
              r.needOut = true;
              r.err =
                'Outside the allowed ' +
                sp.lo +
                ' to ' +
                sp.hi +
                '. Confirm that this is the real measured size.';
              return out.push(r);
            }
            if (!ok) flags.push('OUT OF TOLERANCE');
            if (far) flags.push('FAR FROM NOMINAL');
          } else {
            ok = e.ok === true || e.ok === false ? e.ok : null;
            if (ok === null) {
              r.err = 'Choose OK or NOK.';
              return out.push(r);
            }
            if (!ok) flags.push('NOK');
          }
          if (ents.length >= 5 && +e.ms > 0 && +e.ms < 2500) flags.push('VERY FAST');
          stPush(
            req,
            'stage_meas',
            { flags: flags },
            {
              no: no,
              val: val,
              ok: ok,
              op: String(b.op || '').slice(0, 10),
              emp: bd.emp,
              txt: String(it.txt || '').slice(0, 80)
            },
            bd.name
          );
          r.ok = true;
          r.pass = ok;
          r.flags = flags;
          out.push(r);
        });
        return send(res, 200, JSON.stringify({ ok: true, by: bd.name, results: out }));
      });
    }
    if (url === '/api/stage/sign' && req.method === 'POST') {
      return readBody(req, res, function (b) {
        var bd = stBadge(b.uid);
        if (!bd) return send(res, 200, JSON.stringify({ ok: false, err: 'Badge not recognised.' }));
        var png = String(b.png || '');
        if (!/^data:image\/png;base64,[A-Za-z0-9+\/=]+$/.test(png) || png.length > 120000)
          return send(
            res,
            200,
            JSON.stringify({ ok: false, err: 'The signature could not be read. Sign again.' })
          );
        stPush(
          req,
          'stage_sign',
          { op: String(b.op || '').slice(0, 10), png: png },
          {
            op: String(b.op || ''),
            emp: bd.emp,
            ph: STC.createHash('sha1').update(png).digest('hex').slice(0, 12)
          },
          bd.name
        );
        return send(res, 200, JSON.stringify({ ok: true, by: bd.name }));
      });
    }
  }
  if (url === '/api/cam') {
    // CAM cycle-time estimates per operation and the CAM correction factor per programming station (feeds the estimated prove-out and cycle times)
    function camFac() {
      try {
        return JSON.parse(fs.readFileSync(CAMFILE, 'utf8'));
      } catch (x) {
        return {};
      }
    }
    if (req.method === 'GET') {
      var est = {};
      readAll().forEach(function (e) {
        if (e.type === 'cam_est') {
          var k = e.pcc + '|' + e.opNo;
          if ((e.d || {}).min == null) delete est[k];
          else
            est[k] = {
              min: e.d.min,
              f: e.d.f,
              corr: e.d.corr,
              station: e.d.station,
              by: e.byName,
              t: e.serverTime
            };
        }
      });
      return send(res, 200, JSON.stringify({ factors: camFac(), est: est }));
    }
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        var stn = String(b.station || '')
            .toUpperCase()
            .replace(/[^A-Z0-9_-]/g, '')
            .slice(0, 24),
          by = String(b.by || '').slice(0, 40);
        if (!stn) return send(res, 400, '{"ok":false,"err":"Pick the programming station first."}');
        var F = camFac();
        if (b.kind === 'factor') {
          var f = Math.round(parseFloat(String(b.f).replace(',', '.')) * 100) / 100;
          if (!(f >= 0.2 && f <= 5))
            return send(res, 400, '{"ok":false,"err":"The factor must be between 0.20 and 5.00."}');
          var was = F[stn] ? F[stn].f : null;
          F[stn] = { f: f, by: by, t: Date.now() };
          fs.writeFileSync(CAMFILE, JSON.stringify(F, null, 1));
          appendEvent({
            eid: 'cf-' + Date.now() + '-' + stn,
            type: 'cam_factor',
            station: stn,
            pcc: '',
            pn: '',
            rev: '',
            opNo: null,
            byName: by,
            d: { station: stn, f: f, was: was },
            serverTime: Date.now()
          });
          return send(res, 200, JSON.stringify({ ok: true, f: f }));
        }
        var pcc = String(b.pcc || '').slice(0, 40),
          op = +b.op;
        if (!pcc || !(op >= 1)) return send(res, 400, '{"ok":false,"err":"PCC and operation are needed."}');
        var m =
          b.min === '' || b.min == null
            ? null
            : Math.round(parseFloat(String(b.min).replace(',', '.')) * 100) / 100;
        if (m !== null && !(m > 0 && m < 100000))
          return send(res, 400, '{"ok":false,"err":"Enter the cycle time in minutes per part."}');
        var fac = F[stn] ? F[stn].f : 1;
        appendEvent({
          eid: 'ce-' + Date.now() + '-' + pcc + '-' + op,
          type: 'cam_est',
          station: stn,
          pcc: pcc,
          pn: String(b.pn || ''),
          rev: String(b.rev || ''),
          opNo: op,
          byName: by,
          d: { min: m, f: fac, corr: m == null ? null : Math.round(m * fac * 100) / 100, station: stn },
          serverTime: Date.now()
        });
        return send(
          res,
          200,
          JSON.stringify({ ok: true, corr: m == null ? null : Math.round(m * fac * 100) / 100, f: fac })
        );
      });
  }
  if (url === '/api/names') {
    if (req.method === 'GET') return send(res, 200, JSON.stringify(namesAll()));
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        var ip5 = clientIp(req),
          f5 = pinFails[ip5] || { n: 0, until: 0 };
        if (Date.now() < f5.until)
          return send(res, 429, '{"ok":false,"err":"Too many wrong PINs. Wait 5 minutes."}');
        if (String(b.pin) !== PIN) {
          f5.n++;
          if (f5.n >= 5) {
            f5.until = Date.now() + 300000;
            f5.n = 0;
          }
          pinFails[ip5] = f5;
          return send(res, 403, '{"ok":false,"err":"Wrong PIN."}');
        }
        pinFails[ip5] = { n: 0, until: 0 };
        var id = String(b.id || '')
            .replace(/\s+/g, ' ')
            .trim(),
          nm = String(b.name == null ? '' : b.name)
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 40);
        if (!id || id.length > 24) return send(res, 400, '{"ok":false,"err":"Choose a machine first."}');
        var c5 = namesCustom();
        if (nm) c5[id] = nm;
        else c5[id] = ''; // empty = hide the name (also hides the Estitrack default)
        fs.writeFileSync(NAMEFILE, JSON.stringify(c5, null, 1));
        appendEvent({
          eid: 'nm-' + Date.now(),
          type: 'station_named',
          station: id,
          opNo: null,
          d: { name: nm },
          serverTime: Date.now(),
          lateBy: 0
        });
        return send(res, 200, JSON.stringify({ ok: true, names: namesAll() }));
      });
  }
  if (url === '/api/stations') {
    // machines added in the tablet settings (copies of a discipline), so every tablet and the Monitor know them
    if (req.method === 'GET') return send(res, 200, JSON.stringify(stationsLoad()));
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        var ip4 = clientIp(req),
          f4 = pinFails[ip4] || { n: 0, until: 0 };
        if (Date.now() < f4.until)
          return send(res, 429, '{"ok":false,"err":"Too many wrong PINs. Wait 5 minutes."}');
        if (String(b.pin) !== PIN) {
          f4.n++;
          if (f4.n >= 5) {
            f4.until = Date.now() + 300000;
            f4.n = 0;
          }
          pinFails[ip4] = f4;
          return send(res, 403, '{"ok":false,"err":"Wrong PIN."}');
        }
        pinFails[ip4] = { n: 0, until: 0 };
        var all4 = stationsLoad(),
          name = String(b.name || '')
            .replace(/\s+/g, ' ')
            .trim();
        if (b.remove) {
          if (!all4[b.remove]) return send(res, 404, '{"ok":false,"err":"Not a custom machine."}');
          delete all4[b.remove];
          fs.writeFileSync(STAFILE, JSON.stringify(all4, null, 1));
          return send(res, 200, '{"ok":true}');
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9 .\-]{0,23}$/.test(name))
          return send(res, 400, '{"ok":false,"err":"Use 1 to 24 letters, numbers, spaces, dots or dashes."}');
        if (TEMPLATES.indexOf(b.like) < 0)
          return send(res, 400, '{"ok":false,"err":"Choose which discipline to copy."}');
        var low = name.toLowerCase(),
          clash =
            Object.keys(all4).some(function (k) {
              return k.toLowerCase() === low;
            }) ||
            (b.builtin || []).some(function (k) {
              return String(k).toLowerCase() === low;
            });
        if (clash) return send(res, 409, '{"ok":false,"err":"A machine with that name already exists."}');
        all4[name] = { like: b.like, added: Date.now() };
        fs.writeFileSync(STAFILE, JSON.stringify(all4, null, 1));
        appendEvent({
          eid: 'st-' + Date.now(),
          type: 'station_added',
          station: name,
          opNo: null,
          d: { name: name, like: b.like },
          serverTime: Date.now(),
          lateBy: 0
        });
        return send(res, 200, '{"ok":true}');
      });
  }
  if (url === '/api/closeout/qc' && req.method === 'GET') {
    // for the QC tablets: PCCs whose finals are accepted but documents / pack are not both done
    readAll();
    var qo = [];
    CACHE.byPcc.forEach(function (evs, pcc) {
      if (CLOSED.has(pcc)) return;
      var st = closeState(pcc);
      if (!st.finals || (st.docs && st.pack)) return;
      var j = jobOf(pcc, evs) || {};
      qo.push({
        pcc: pcc,
        pn: j.pn || '',
        rev: j.rev || '',
        part: j.part || '',
        qty: j.qty || 0,
        finalsAt: st.finals.at,
        docs: !!st.docs,
        pack: !!st.pack
      });
    });
    qo.sort(function (a, b) {
      return a.finalsAt - b.finalsAt;
    });
    return send(res, 200, JSON.stringify(qo));
  }
  if (url.indexOf('/api/closeout') === 0) {
    if (!isMonitor(req))
      return send(
        res,
        403,
        JSON.stringify({ ok: false, err: 'Closing off is done from a Management station.' })
      );
    if (!(url === '/api/closeout' && req.method === 'GET') && !unlocked(req)) return lockedApi(res); // the Order desk only reads the count
    var mst = (readDev()[cookieDid(req)] || {}).machine || 'MONITOR';
    if (url === '/api/closeout' && req.method === 'GET')
      return send(res, 200, JSON.stringify(closeoutList()));
    if (req.method === 'POST')
      return readBody(req, res, function (b) {
        var by = String(b.by || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 40);
        if (!by)
          return send(
            res,
            400,
            JSON.stringify({ ok: false, err: 'Enter your name first (who is closing this off).' })
          );
        if (url === '/api/closeout/set') {
          if (['docs', 'pack'].indexOf(b.item) < 0 || !CACHE.byPcc.get(String(b.pcc)))
            return send(res, 400, '{"ok":false,"err":"Unknown PCC."}');
          var j0 = jobOf(b.pcc, CACHE.byPcc.get(b.pcc)) || {};
          appendEvent({
            eid: 'cs-' + Date.now() + '-' + b.pcc + b.item,
            type: b.item + '_set',
            station: mst,
            pcc: String(b.pcc),
            pn: j0.pn || '',
            rev: j0.rev || '',
            opNo: null,
            byName: by,
            d: { on: !!b.on },
            serverTime: Date.now(),
            lateBy: 0
          });
          return send(res, 200, '{"ok":true}');
        }
        if (url === '/api/closeout/close') {
          var list = (b.pccs || []).map(String).slice(0, 200);
          if (!list.length) return send(res, 400, '{"ok":false,"err":"Nothing selected."}');
          return send(
            res,
            200,
            JSON.stringify(
              Object.assign(
                { ok: true },
                closePccs(list, by, !!b.force, String(b.reason || '').slice(0, 300), mst)
              )
            )
          );
        }
        if (url === '/api/closeout/reopen') {
          var r = reopenPcc(String(b.pcc), by, mst);
          return send(res, r.err ? 400 : 200, JSON.stringify(Object.assign({ ok: !r.err }, r)));
        }
        send(res, 404, '{"ok":false}');
      });
  }
  if (url === '/closeout') {
    if (!isMonitor(req))
      return send(
        res,
        403,
        '<!doctype html><meta charset="utf-8"><body style="background:#070b14;color:#e8eef7;font:18px Arial;padding:60px"><h2>Closing off is done from a Management station</h2>',
        'text/html; charset=utf-8'
      );
    if (!unlocked(req)) return lockedPage(res, 'Close-out');
    try {
      return send(res, 200, rfc(path.join(DIR, 'closeout.html')), 'text/html; charset=utf-8');
    } catch (e) {
      return send(res, 404, 'page missing');
    }
  }
  if (url === '/api/version')
    return send(res, 200, JSON.stringify({ page: pageVer(), file: PAGE, log: LOG, pid: process.pid }));
  if (url === '/api/time') return send(res, 200, JSON.stringify({ now: Date.now(), epoch: resetEpoch }));
  if (url === '/api/events' && req.method === 'GET') {
    if (q.station) stationSeen[q.station] = { t: Date.now(), ip: clientIp(req), did: q.did || '' }; // every tablet asks every 3 s, so this shows which stations are online
    var after = +q.after || 0;
    if (!after && mcTry(req, res, url)) return; // the whole-log first load (a Monitor starting up) is built once and shared
    return send(res, 200, JSON.stringify(since(after, q.station || '')));
  }
  if (url === '/api/event' && req.method === 'POST') {
    var b = '';
    req.on('data', function (c) {
      b += c;
      if (b.length > 1e5) req.destroy();
    });
    req.on('end', function () {
      try {
        var e = cz(JSON.parse(b)),
          all = readAll();
        if (e.eid && CACHE.eids.has(e.eid)) return send(res, 200, '{"ok":true,"dup":true}'); // retry of an event we already have
        if (
          e.type === 'serial_set' &&
          (CACHE.byPcc.get(e.pcc) || []).some(function (x) {
            return x.type === 'serial_set';
          })
        )
          return send(res, 200, '{"ok":true,"ignored":"serial already set"}'); // serial numbers are set once per PCC
        delete e.seq;
        e.serverTime = Date.now(); // the server stamps the time, never the tablet
        e.lateBy = e.clientTime ? e.serverTime - e.clientTime : 0; // flags events that waited offline
        if (e.pcc && CLOSED.has(e.pcc)) {
          // this PCC was closed off while the tablet was offline: keep the event, do not reopen the job
          fs.mkdirSync(ARCH, { recursive: true });
          fs.appendFileSync(path.join(ARCH, 'late-events.jsonl'), JSON.stringify(e) + '\n');
          return send(res, 200, '{"ok":true,"late":true}');
        }
        appendEvent(e); // append only
        if (e.type === 'count' && e.d && e.d.n > 0 && e.pcc && e.opNo != null) {
          try {
            checkCycle(e.pcc, e.opNo, e.station);
          } catch (x) {
            console.log('cycle:', x.message);
          }
        }
        if (e.type === 'qc_release' && e.d && e.d.kind === 'finals' && e.pcc) {
          // finals accepted: start the 3D PDF within seconds (a short wait so the last sizes settle), not at the next 5-minute sweep
          setTimeout(function () {
            try {
              if (!(R3D.health && !R3D.health.ok)) r3dEnqueue(e.pcc);
            } catch (x) {
              console.log('3D PDF start:', x.message);
            }
          }, 3000);
        }
        send(res, 200, '{"ok":true}');
      } catch (x) {
        send(res, 400, '{"ok":false}');
      }
    });
    return;
  }
  if (url === '/api/notes') {
    var an = +q.after || 0;
    var live = since(an).filter(function (e) {
      return (e.type === 'note' || e.type === 'recheck') && (!q.pn || e.pn === q.pn);
    });
    if (!an && q.pn && CAT.ok()) live = CAT.closedNotes(q.pn).concat(live);
    return send(res, 200, JSON.stringify(live));
  }
  if (url === '/notes') return send(res, 200, notesHtml(q.pn), 'text/html; charset=utf-8');
  if (url === '/api/report')
    return send(res, 200, JSON.stringify(summarise((readAll(), CACHE.byPcc.get(q.pcc) || []))));
  if (url === '/report')
    return send(
      res,
      200,
      q.pcc ? reportHtml(q.pcc, (readAll(), CACHE.byPcc.get(q.pcc) || [])) : pccList(),
      'text/html; charset=utf-8'
    );
  if (url === '/' || url === '/index.html')
    return send(res, 200, fs.readFileSync(PAGE), 'text/html; charset=utf-8');
  send(res, 404, '{}');
});
server.on('error', function (e) {
  if (e.code === 'EADDRINUSE')
    console.log(
      '\nPORT ' +
        PORT +
        ' IS ALREADY IN USE. An OLD server is still running and is the one the tablet is talking to.\nStop it (close its window / Ctrl+C / kill the node process) and start this one again.\n'
    );
  else console.log(e);
  process.exit(1);
});
var RATESF = process.env.JOBRATES || path.join(DIR, 'rates.json'),
  RT = require('./rates.js');
function ratesTick() {
  RT.refresh(RATESF)
    .then(function (o) {
      console.log(
        'Exchange rates: ' +
          o.src +
          ', ' +
          Object.keys(o.rates).length +
          ' currencies, 1 USD = R ' +
          o.rates.USD
      );
    })
    .catch(function (e) {
      console.log(
        'Exchange rates: could not refresh (' +
          e.message +
          '); ' +
          (RT.load(RATESF) ? 'using the last saved rates' : 'no rates saved yet, quotes stay in rand')
      );
    });
}
function purgeDelivered() {
  // customer models handed to programming are kept 30 days in library/_delivered, then removed (the quoting drive holds the originals)
  var d = path.join(LIB, '_delivered'),
    lim = Date.now() - 30 * 864e5;
  try {
    fs.readdirSync(d).forEach(function (n) {
      var m = /__(\d{12,})$/.exec(n);
      if (m && +m[1] < lim) {
        var p = path.join(d, n);
        fs.readdirSync(p).forEach(function (f) {
          try {
            fs.unlinkSync(path.join(p, f));
          } catch (e) {}
        });
        try {
          fs.rmdirSync(p);
        } catch (e) {}
      }
    });
  } catch (e) {}
}
purgeDelivered();
setInterval(purgeDelivered, 864e5);
if (require.main === module) {
  ratesTick();
  setInterval(ratesTick, 6 * 3600 * 1000).unref();
}
function stageDemo() {
  /* DEMO DATA for the stage drawings: start the server once with JOB_STAGE_DEMO=1 and it sets up PCC TST-100 (the MK2 compensator drawing, pictures and balloon list from the stage-demo folder), a 3-operation routing and 3 test badges (AABBCC01 Sipho, AABBCC02 Thandi, AABBCC03 Pieter). Nothing is touched when a PCC TST-100 already exists. */
  if (process.env.JOB_STAGE_DEMO) {
    try {
      var sdD = path.join(DIR, 'stage-demo'),
        sdU = path.join(UPD, 'drawings', 'TST-100');
      if (
        !allJobs().filter(function (x) {
          return x.no === 'TST-100';
        }).length
      ) {
        fs.mkdirSync(sdU, { recursive: true });
        fs.mkdirSync(path.join(UPD, 'crit'), { recursive: true });
        for (var sdi = 1; sdi <= 7; sdi++)
          fs.copyFileSync(path.join(sdD, 'p' + sdi + '.jpg'), path.join(sdU, 'p' + sdi + '.jpg'));
        fs.copyFileSync(path.join(sdD, 'p1.jpg'), path.join(sdU, 't.jpg'));
        if (fs.existsSync(path.join(sdD, 'drawing.pdf')))
          fs.copyFileSync(path.join(sdD, 'drawing.pdf'), path.join(UPD, 'drawings', 'TST-100.pdf'));
        fs.copyFileSync(path.join(sdD, 'crit.json'), path.join(UPD, 'crit', '058453__31.json'));
        fs.mkdirSync(path.join(UPD, 'stage'), { recursive: true });
        fs.copyFileSync(path.join(sdD, 'stage.json'), path.join(UPD, 'stage', '058453__31.json'));
        var sdJ = cleanJob({
          pcc: 'TST-100',
          pn: '058453',
          rev: '31',
          qty: 3,
          dueDate: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10),
          po: 'PO-DEMO',
          cust: 'Demo customer',
          route: [
            { n: 10, wc: 'Mill', h: 2, name: 'Rough and drill' },
            { n: 20, wc: 'Mill', h: 3, name: 'Finish bore' },
            { n: 30, wc: 'Lathe', h: 1, name: 'Turn OD' }
          ]
        });
        appendEvent({
          eid: 'job-demo-' + Date.now(),
          station: 'RELEASE',
          byName: 'Demo',
          serverTime: Date.now(),
          lateBy: 0,
          opNo: null,
          type: 'job_release',
          pcc: 'TST-100',
          pn: '058453',
          rev: '31',
          d: { job: sdJ.job }
        });
        [
          ['AABBCC01', '101', 'Sipho Dlamini'],
          ['AABBCC02', '102', 'Thandi Nkosi'],
          ['AABBCC03', '103', 'Pieter Botha']
        ].forEach(function (b) {
          appendEvent({
            eid: 'bd-demo-' + b[0],
            type: 'badge_set',
            station: 'BADGE',
            pcc: '',
            opNo: null,
            byName: 'Demo',
            d: { uid: b[0], emp: b[1], name: b[2], active: true, role: '', disc: '' },
            serverTime: Date.now(),
            lateBy: 0
          });
        });
        jobsCache.t = 0;
        console.log('Stage demo ready: /stage?pcc=TST-100   (test badges AABBCC01, AABBCC02, AABBCC03)');
      }
    } catch (e) {
      console.log('Stage demo could not be set up: ' + e.message);
    }
  }
}
if (require.main === module)
  server.listen(PORT, function () {
    stageDemo();
    console.log('Job tracker started. PID ' + process.pid);
    console.log('Serving folder : ' + DIR);
    console.log('Page version   : ' + pageVer());
    console.log('Event log      : ' + LOG);
    console.log(
      'Video shrinking: ' +
        (HASFF
          ? 'ON (ffmpeg found)'
          : 'OFF (install ffmpeg, free, to make uploaded videos small: see README)')
    );
    r3dStartup();
    loadLedger();
    catStart();
    setTimeout(function () {
      vaultSweep(function () {
        backupTick();
      });
    }, 15000);
    setInterval(vaultSweep, 3600 * 1000).unref();
    backupTick();
    setInterval(backupTick, 3600 * 1000).unref(); // hourly: the day's file is refreshed and checked every hour
    console.log(
      'Daily backups  : ' +
        BACKUPS +
        (process.env.JOBBACKUP ? '' : '   (set JOBBACKUP to a folder on another drive)')
    );
    try {
      var nets = require('os').networkInterfaces();
      Object.keys(nets).forEach(function (n) {
        nets[n].forEach(function (a) {
          if (a.family === 'IPv4' && !a.internal)
            console.log(
              'This server    : http://' +
                a.address +
                ':' +
                PORT +
                '/   (' +
                n +
                ')   or http://' +
                require('os').hostname() +
                ':' +
                PORT +
                '/'
            );
        });
      });
    } catch (x) {}
    if (ONE)
      console.log(
        'TEST MODE       : one-tablet binding is ON (a browser the server does not know is treated as the one registered tablet)'
      );
    console.log('Check version  : http://SERVER-IP:' + PORT + '/api/version');
    console.log('PCC reports    : http://SERVER-IP:' + PORT + '/report');
    console.log('Part notes     : http://SERVER-IP:' + PORT + '/notes');
    console.log(
      'Part history   : http://SERVER-IP:' +
        PORT +
        '/parts   /export   /closeout   (Management stations only)'
    );
    console.log('Archive        : ' + ARCH + '   (closed PCCs: kept for ever, keep it in the backups)');
    console.log(
      'Management PIN : ' +
        (process.env.JOB_MGMT_PIN
          ? 'set by JOB_MGMT_PIN'
          : 'same as the settings PIN' +
            (PIN === '1234' ? ' (the default 1234: set JOB_MGMT_PIN and SETUP_PIN)' : '')) +
        '   (badges, close-out, part history, time export, screen messages)'
    );
    console.log(
      'Tablets        : http://SERVER-IP:' +
        PORT +
        '/devices   (settings PIN ' +
        (process.env.SETUP_PIN ? 'set by SETUP_PIN' : 'is the default 1234: change it with SETUP_PIN') +
        ')'
    );
  });
module.exports = { discOf: discOf };
