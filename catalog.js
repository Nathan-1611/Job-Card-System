// Part history catalogue: a searchable SQLite database that is BUILT FROM the event log.
//
//   events.jsonl  = the permanent record (append only, plain text, readable in any editor in 30 years)
//   catalog.db    = a fast index of it: parts, revisions, PCCs, operations, timer segments,
//                   serial numbers (who made which one) and notes.
//
// catalog.db can be deleted at any time: the server rebuilds it from the log (node server.js --rebuild-catalog).
// Needs Node 22.13 or newer (the built-in node:sqlite). Without it the shop floor still runs, only part search and export are off.
'use strict';
var fs = require('fs');
var SQLITE = null;
try {
  SQLITE = require('node:sqlite');
} catch (e) {}
var SCHEMA = 4;

function key(s) {
  return String(s == null ? '' : s)
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}
function revKey(r) {
  r = key(r);
  return !r || r === '-' ? '-' : r;
}
function isTest(pcc, po) {
  return /^TEST-/i.test(pcc) || String(po).toUpperCase() === 'TEST';
}
var KMAP = { setup: 'setup_ms', fa: 'fa_ms', running: 'run_ms' };

var DDL = [
  'CREATE TABLE parts(part_key TEXT PRIMARY KEY, part_no TEXT, description TEXT, customer TEXT, first_at INTEGER, last_at INTEGER, pcc_count INTEGER, latest_rev TEXT)',
  'CREATE TABLE pccs(id INTEGER PRIMARY KEY, pcc TEXT UNIQUE, po TEXT, part_key TEXT, part_no TEXT, rev TEXT, rev_key TEXT, customer TEXT, cust_key TEXT, description TEXT, qty INTEGER, due TEXT,' +
    ' released_at INTEGER, first_at INTEGER, last_at INTEGER, done_at INTEGER, status TEXT, is_test INTEGER, last_seq INTEGER, route_json TEXT, planned_h REAL, actual_ms INTEGER, good INTEGER, scrap INTEGER, serial_start INTEGER, serial_qty INTEGER, serial_by TEXT, closed_at INTEGER, closed_by TEXT, close_note TEXT, docs_at INTEGER, docs_by TEXT, pack_at INTEGER, pack_by TEXT)',
  'CREATE INDEX pccs_part ON pccs(part_key, released_at)',
  'CREATE INDEX pccs_po ON pccs(po)',
  'CREATE INDEX pccs_cust ON pccs(cust_key, released_at)',
  'CREATE INDEX pccs_rel ON pccs(released_at)',
  'CREATE INDEX pccs_last ON pccs(last_at)',
  'CREATE TABLE ops(pcc TEXT, op_no REAL, machine TEXT, op_name TEXT, planned_h REAL, setup_ms INTEGER, fa_ms INTEGER, run_ms INTEGER, break_ms INTEGER, good INTEGER, scrap INTEGER, started_at INTEGER, ended_at INTEGER, people TEXT, PRIMARY KEY(pcc, op_no))',
  'CREATE INDEX ops_end ON ops(ended_at)',
  'CREATE TABLE segs(pcc TEXT, op_no REAL, machine TEXT, kind TEXT, who TEXT, start_at INTEGER, end_at INTEGER, ms INTEGER)',
  'CREATE INDEX segs_pcc ON segs(pcc)',
  'CREATE INDEX segs_who ON segs(who, start_at)',
  'CREATE TABLE serials(pcc TEXT, sn INTEGER, op_no REAL, machine TEXT, who TEXT, at INTEGER, outcome TEXT, PRIMARY KEY(pcc, sn, op_no, outcome))',
  'CREATE INDEX serials_sn ON serials(sn)',
  'CREATE INDEX serials_who ON serials(who, at)',
  'CREATE TABLE notes(pcc TEXT, part_key TEXT, rev_key TEXT, op_no REAL, at INTEGER, who TEXT, cat TEXT, kind TEXT, text TEXT, ev TEXT)',
  'CREATE INDEX notes_part ON notes(part_key, at)',
  'CREATE INDEX notes_pcc ON notes(pcc)',
  'CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT)'
];

var db = null,
  hasFts = false,
  why = '',
  fresh = false;

function init(file) {
  if (!SQLITE) {
    why = 'this Node version has no built-in SQLite (needs Node 22.13 or newer)';
    return false;
  }
  try {
    db = new SQLITE.DatabaseSync(file);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;');
    var v = db.prepare('PRAGMA user_version').get().user_version;
    fresh = false;
    if (v !== SCHEMA) {
      fresh = true;
      // schema changes later: bump SCHEMA. The catalogue holds nothing that is not in the log, so it is simply rebuilt.
      ['find', 'meta', 'notes', 'serials', 'segs', 'ops', 'pccs', 'parts'].forEach(function (t) {
        try {
          db.exec('DROP TABLE IF EXISTS ' + t);
        } catch (e) {}
      });
      DDL.forEach(function (s) {
        db.exec(s);
      });
      db.exec('PRAGMA user_version=' + SCHEMA);
    }
    try {
      db.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS find USING fts5(part_no, description, customer, po, pcc, extra, tokenize='trigram')"
      );
      hasFts = true;
    } catch (e) {
      hasFts = false;
    }
    return true;
  } catch (e) {
    why = e.message;
    db = null;
    return false;
  }
}
function ok() {
  return !!db;
}
function isFresh() {
  return fresh;
}
function reason() {
  return why;
}
function close() {
  try {
    if (db) db.close();
  } catch (e) {}
  db = null;
}
function wipe() {
  ['find', 'notes', 'serials', 'segs', 'ops', 'pccs', 'parts'].forEach(function (t) {
    try {
      db.exec('DELETE FROM ' + t);
    } catch (e) {}
  });
}

// ---- 1. one PCC's events -> rows -----------------------------------------------------------------
function extract(pcc, evs, job, eff) {
  var docs = null,
    pack = null,
    closed = null,
    ops = {},
    order = [],
    open = null,
    brk = null,
    prog = {},
    segs = [],
    serials = [],
    notes = [],
    stack = {},
    rel = null,
    done = null,
    withdrawn = false,
    sset = null,
    first = 0,
    last = 0,
    lastSeq = 0,
    tops = 0;
  function O(e) {
    var k = e.opNo;
    if (k == null || e.station === 'SHARE' || e.station === 'SYSTEM' || e.station === 'SCHED')
      return k != null ? ops[k] || null : null; // sharing and system records never create an operation row
    if (!ops[k]) {
      ops[k] = {
        op_no: +k,
        machine: e.station,
        op_name: e.opName || '',
        planned_h: 0,
        setup_ms: 0,
        fa_ms: 0,
        run_ms: 0,
        break_ms: 0,
        good: 0,
        scrap: 0,
        started_at: 0,
        ended_at: 0,
        people: {}
      };
      order.push(k);
    }
    var o = ops[k];
    if (!o.op_name && e.opName) o.op_name = e.opName;
    return o;
  }
  function close(t) {
    if (!open) return;
    var o = ops[open.op],
      ms = Math.max(0, t - open.t);
    if (o) o[KMAP[open.k] || 'run_ms'] += ms;
    segs.push({
      op_no: +open.op,
      machine: open.machine,
      kind: open.k,
      who: open.who,
      start_at: open.t,
      end_at: t,
      ms: ms
    });
    open = null;
  }
  evs.forEach(function (e) {
    var t = eff(e),
      d = e.d || {},
      o = O(e);
    if (!first || t < first) first = t;
    if (t > last) last = t;
    if (e.seq > lastSeq) lastSeq = e.seq;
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
      ].indexOf(e.type) > -1
    )
      close(t);
    if (o) {
      if (!o.started_at || t < o.started_at) o.started_at = t;
      if (t > o.ended_at) o.ended_at = t;
      if (
        e.byName &&
        ['timer_start', 'count', 'tick', 'tick_all', 'sign', 'scrap', 'recheck'].indexOf(e.type) > -1
      )
        o.people[e.byName] = 1;
    }
    switch (e.type) {
      case 'job_release':
        if (!rel) rel = t;
        withdrawn = false;
        break;
      case 'job_withdraw':
        withdrawn = true;
        break;
      case 'qc_release':
        if ((d.kind || 'fa') === 'finals') done = t;
        break;
      case 'docs_set':
        docs = d.on ? { at: t, by: e.byName || '' } : null;
        break;
      case 'pack_set':
        pack = d.on ? { at: t, by: e.byName || '' } : null;
        break;
      case 'pcc_closed':
        closed = {
          at: t,
          by: e.byName || '',
          note: (d.force ? 'Closed without all checks. ' : '') + (d.reason || '')
        };
        break;
      case 'pcc_reopened':
        closed = null;
        break;
      case 'serial_set':
        sset = { start: d.start, qty: d.qty, by: e.byName };
        break;
      case 'timer_start':
        if (o) open = { op: e.opNo, k: d.k, t: t, who: e.byName || '', machine: e.station };
        break;
      case 'break_start':
        brk = { t: t, op: e.opNo };
        break;
      case 'break_end':
        if (brk) {
          var bo = ops[brk.op] || o;
          if (bo) bo.break_ms += Math.max(0, t - brk.t);
          brk = null;
        }
        break;
      case 'prog_start':
        prog[e.station + '|' + d.disc] = { t: t, who: e.byName || '', disc: d.disc, machine: e.station };
        break;
      case 'prog_stop':
      case 'prog_done': {
        var pk = e.station + '|' + d.disc,
          p = prog[pk];
        if (p) {
          segs.push({
            op_no: null,
            machine: p.machine,
            kind: 'programming ' + p.disc,
            who: p.who,
            start_at: p.t,
            end_at: t,
            ms: Math.max(0, t - p.t)
          });
          delete prog[pk];
        }
        break;
      }
      case 'count':
        if (!o || d.sim) break;
        if (d.n > 0) {
          o.good += d.n;
          if (Array.isArray(d.sn)) {
            var a = +d.sn[0],
              b = +d.sn[1];
            if (a > 0 && b >= a && b - a < 100000)
              for (var s = a; s <= b; s++) {
                var r = {
                  sn: s,
                  op_no: +e.opNo,
                  machine: e.station,
                  who: e.byName || '',
                  at: t,
                  outcome: 'made'
                };
                serials.push(r);
                (stack[e.opNo] = stack[e.opNo] || []).push(r);
              }
          }
        } else if (d.n < 0) {
          o.good = Math.max(0, o.good + d.n);
          for (var u = 0; u < -d.n; u++) {
            var x = (stack[e.opNo] || []).pop();
            if (x) x.removed = true;
          }
        }
        break;
      case 'scrap':
        if (o) {
          o.scrap++;
          if (d.sn != null)
            serials.push({
              sn: +d.sn,
              op_no: +e.opNo,
              machine: e.station,
              who: e.byName || '',
              at: t,
              outcome: 'scrap'
            });
        }
        break;
      case 'note':
        notes.push({
          op_no: e.opNo == null ? null : +e.opNo,
          at: t,
          who: e.byName || '',
          cat: d.cat || 'General',
          kind: 'note',
          text: String(d.x || ''),
          pn: e.pn,
          rev: e.rev,
          ev: e
        });
        break;
      case 'recheck':
        notes.push({
          op_no: e.opNo == null ? null : +e.opNo,
          at: t,
          who: e.byName || '',
          cat: 'Recheck',
          kind: 'recheck',
          text: 'Recheck: "' + d.t + '" first ticked by ' + d.orig,
          pn: e.pn,
          rev: e.rev,
          ev: e
        });
        break;
    }
  });
  if (!job) {
    var f = evs[0] || {};
    job = { po: '', cust: '', pn: f.pn || '', rev: f.rev || '-', part: '', qty: 0, dueDate: '', route: [] };
  }
  (job.route || []).forEach(function (r) {
    var k = String(r.n);
    if (!ops[k]) {
      ops[k] = {
        op_no: +r.n,
        machine: r.wc,
        op_name: r.name || '',
        planned_h: 0,
        setup_ms: 0,
        fa_ms: 0,
        run_ms: 0,
        break_ms: 0,
        good: 0,
        scrap: 0,
        started_at: 0,
        ended_at: 0,
        people: {}
      };
      order.push(k);
    }
    ops[k].planned_h = +r.h || 0;
    if (!ops[k].op_name) ops[k].op_name = r.name || '';
  });
  var list = order
    .map(function (k) {
      return ops[k];
    })
    .sort(function (a, b) {
      return a.op_no - b.op_no;
    });
  var good = 0,
    scrap = 0,
    ms = 0,
    planned = 0;
  list.forEach(function (o) {
    scrap += o.scrap;
    ms += o.setup_ms + o.fa_ms + o.run_ms;
    planned += o.planned_h;
  });
  if (list.length) good = list[list.length - 1].good; // finished parts = what the last operation counted
  return {
    pcc: pcc,
    job: job,
    ops: list,
    segs: segs,
    serials: serials.filter(function (x) {
      return !x.removed;
    }),
    notes: notes,
    released_at: rel || first,
    first_at: first,
    last_at: last,
    done_at: done,
    status: closed ? 'closed' : withdrawn ? 'withdrawn' : done ? 'done' : 'open',
    last_seq: lastSeq,
    closed: closed,
    docs: docs,
    pack: pack,
    planned_h: planned,
    actual_ms: ms,
    good: good,
    scrap: scrap,
    serial: sset
  };
}

// ---- 2. rows -> database -------------------------------------------------------------------------
function save(x) {
  var j = x.job,
    pn = String(j.pn || '').trim(),
    pk = key(pn),
    rv = j.rev || '-',
    test = isTest(x.pcc, j.po) ? 1 : 0;
  var old = db.prepare('SELECT id FROM pccs WHERE pcc=?').get(x.pcc);
  if (old) {
    ['ops', 'segs', 'serials', 'notes'].forEach(function (t) {
      db.prepare('DELETE FROM ' + t + ' WHERE pcc=?').run(x.pcc);
    });
    if (hasFts) db.prepare('DELETE FROM find WHERE rowid=?').run(old.id);
  }
  var args = [
    x.pcc,
    j.po || '',
    pk,
    pn,
    rv,
    revKey(rv),
    j.cust || '',
    key(j.cust),
    j.part && j.part !== pn ? j.part : '',
    j.qty || 0,
    j.dueDate || '',
    x.released_at,
    x.first_at,
    x.last_at,
    x.done_at,
    x.status,
    test,
    x.last_seq,
    JSON.stringify(j.route || []),
    x.planned_h,
    x.actual_ms,
    x.good,
    x.scrap,
    x.serial ? x.serial.start : null,
    x.serial ? x.serial.qty : null,
    x.serial ? x.serial.by : null,
    x.closed ? x.closed.at : null,
    x.closed ? x.closed.by : null,
    x.closed ? x.closed.note : null,
    x.docs ? x.docs.at : null,
    x.docs ? x.docs.by : null,
    x.pack ? x.pack.at : null,
    x.pack ? x.pack.by : null
  ];
  var id;
  if (old) {
    id = old.id;
    db.prepare(
      'UPDATE pccs SET po=?,part_key=?,part_no=?,rev=?,rev_key=?,customer=?,cust_key=?,description=?,qty=?,due=?,released_at=?,first_at=?,last_at=?,done_at=?,status=?,is_test=?,last_seq=?,route_json=?,planned_h=?,actual_ms=?,good=?,scrap=?,serial_start=?,serial_qty=?,serial_by=?,closed_at=?,closed_by=?,close_note=?,docs_at=?,docs_by=?,pack_at=?,pack_by=? WHERE id=?'
    ).run(...args.slice(1), id);
  } else {
    var r = db
      .prepare(
        'INSERT INTO pccs(pcc,po,part_key,part_no,rev,rev_key,customer,cust_key,description,qty,due,released_at,first_at,last_at,done_at,status,is_test,last_seq,route_json,planned_h,actual_ms,good,scrap,serial_start,serial_qty,serial_by,closed_at,closed_by,close_note,docs_at,docs_by,pack_at,pack_by) VALUES(' +
          args
            .map(function () {
              return '?';
            })
            .join(',') +
          ')'
      )
      .run(...args);
    id = Number(r.lastInsertRowid);
  }
  var io = db.prepare('INSERT OR REPLACE INTO ops VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  x.ops.forEach(function (o) {
    io.run(
      x.pcc,
      o.op_no,
      o.machine,
      o.op_name,
      o.planned_h,
      o.setup_ms,
      o.fa_ms,
      o.run_ms,
      o.break_ms,
      o.good,
      o.scrap,
      o.started_at,
      o.ended_at,
      Object.keys(o.people).join(', ')
    );
  });
  var is = db.prepare('INSERT INTO segs VALUES(?,?,?,?,?,?,?,?)');
  x.segs.forEach(function (s) {
    is.run(x.pcc, s.op_no, s.machine, s.kind, s.who, s.start_at, s.end_at, s.ms);
  });
  var iv = db.prepare('INSERT OR REPLACE INTO serials VALUES(?,?,?,?,?,?,?)');
  x.serials.forEach(function (s) {
    iv.run(x.pcc, s.sn, s.op_no, s.machine, s.who, s.at, s.outcome);
  });
  var inn = db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?,?,?)');
  x.notes.forEach(function (n) {
    inn.run(
      x.pcc,
      key(n.pn || pn),
      revKey(n.rev || rv),
      n.op_no,
      n.at,
      n.who,
      n.cat,
      n.kind,
      n.text,
      JSON.stringify(n.ev)
    );
  });
  if (hasFts)
    db.prepare('INSERT INTO find(rowid,part_no,description,customer,po,pcc,extra) VALUES(?,?,?,?,?,?,?)').run(
      id,
      pn,
      j.part && j.part !== pn ? j.part : '',
      j.cust || '',
      j.po || '',
      x.pcc,
      x.ops
        .map(function (o) {
          return (o.op_name || '') + ' ' + (o.machine || '');
        })
        .concat(
          x.notes
            .filter(function (n) {
              return n.kind === 'note';
            })
            .map(function (n) {
              return n.text;
            })
        )
        .join(' ; ')
        .slice(0, 4000)
    );
}
// the part record is summarised from its PCCs, newest wins: customer and description always come from the latest real PCC that had them
function refreshPart(pk) {
  if (!pk) return;
  var rows = db
    .prepare(
      'SELECT pcc,part_no,rev,customer,description,released_at,is_test FROM pccs WHERE part_key=? ORDER BY released_at DESC'
    )
    .all(pk);
  if (!rows.length) {
    db.prepare('DELETE FROM parts WHERE part_key=?').run(pk);
    return;
  }
  var real = rows.filter(function (r) {
      return !r.is_test;
    }),
    use = real.length ? real : rows,
    cust = '',
    desc = '';
  use.forEach(function (r) {
    if (!cust && r.customer) cust = r.customer;
    if (!desc && r.description) desc = r.description;
  });
  db.prepare('INSERT OR REPLACE INTO parts VALUES(?,?,?,?,?,?,?,?)').run(
    pk,
    use[0].part_no,
    desc,
    cust,
    use[use.length - 1].released_at,
    use[0].released_at,
    rows.length,
    use[0].rev
  );
}

// ---- legacy history (master.jsonl, written by tools/estitrack-import.js) -------------------------------
// An imported Estitrack order becomes a PCC row with last_seq 0. A PCC that has floor events always wins; a withdrawn one falls back to its legacy record.
var FLOORWC = function (mc) {
  var m = String(mc || '');
  return /^M\d\d$/.test(m)
    ? 'Mill'
    : /^(L|Lathe )\d\d$/.test(m)
      ? 'Lathe'
      : /^(WC ?)\d\d?$/.test(m)
        ? 'Wire'
        : '';
};
function legacyX(r) {
  var qty = Math.max(0, +r.qty || 0),
    route = [],
    ops = [],
    planned = 0,
    ms = 0,
    scrap = 0,
    good = 0,
    last = 0;
  function T(d, h) {
    var t = d ? new Date(d + 'T' + (h || '12:00') + ':00').getTime() : 0;
    return isNaN(t) ? 0 : t;
  }
  (r.ops || []).forEach(function (o) {
    var wc = FLOORWC(o.planned_mc) || FLOORWC(o.mc);
    if (!wc) {
      // programming, saw, finishing, inspection, heat treat, outside work: kept as history rows (shown in the operation strip) but not in the routing and not in the hours
      var e0 = T(o.last, '17:00');
      ops.push({
        op_no: +o.n,
        machine: o.mc || o.planned_mc,
        op_name: o.name || o.mc || 'Operation',
        planned_h: Math.round(((+o.est_setup_h || 0) + (+o.est_unit_h || 0) * qty) * 100) / 100,
        setup_ms: Math.round((+o.act_setup_h || 0) * 36e5),
        fa_ms: 0,
        run_ms: Math.round((+o.act_run_h || 0) * 36e5),
        break_ms: 0,
        good: +o.good || 0,
        scrap: 0,
        started_at: T(o.first, '07:00'),
        ended_at: e0,
        people: {}
      });
      return;
    }
    var h = Math.round(((+o.est_setup_h || 0) + (+o.est_unit_h || 0) * qty) * 100) / 100,
      name = wc + ' operation',
      am = FLOORWC(o.mc) ? o.mc : o.planned_mc;
    route.push({ n: +o.n, wc: wc, mc: o.planned_mc, name: name, h: h > 0 ? h : 0.01 });
    var ended = T(o.last, '17:00');
    if (ended > last) last = ended;
    ops.push({
      op_no: +o.n,
      machine: am,
      op_name: name,
      planned_h: h,
      setup_ms: Math.round((+o.act_setup_h || 0) * 36e5),
      fa_ms: 0,
      run_ms: Math.round((+o.act_run_h || 0) * 36e5),
      break_ms: 0,
      good: +o.good || 0,
      scrap: +o.scrap || 0,
      started_at: T(o.first, '07:00'),
      ended_at: ended,
      people: {}
    });
    planned += h;
    ms += (+o.act_setup_h || 0) * 36e5 + (+o.act_run_h || 0) * 36e5;
    scrap += +o.scrap || 0;
  });
  var rel = T(r.ordered),
    closed = r.status === 'C';
  var fo = ops.filter(function (o) {
    return route.some(function (r) {
      return r.n === o.op_no;
    });
  });
  if (fo.length) good = fo[fo.length - 1].good;
  ops.sort(function (a, b) {
    return a.op_no - b.op_no;
  });
  return {
    pcc: String(r.pcc),
    job: {
      po: r.po || '',
      cust: r.cust || '',
      pn: r.pn,
      rev: r.rev || '-',
      part: r.part || r.pn,
      qty: qty,
      dueDate: r.required || '',
      route: route
    },
    ops: ops,
    segs: [],
    serials: [],
    notes: [],
    released_at: rel,
    first_at: rel,
    last_at: last || T(r.updated) || rel,
    done_at: closed ? last || rel : 0,
    status: closed ? 'closed' : 'legacy-open',
    last_seq: 0,
    closed: closed ? { at: last || rel, by: 'Estitrack', note: 'Imported from Estitrack' } : null,
    docs: null,
    pack: null,
    planned_h: planned,
    actual_ms: Math.round(ms),
    good: good,
    scrap: scrap,
    serial: null
  };
}
// recs: array of master.jsonl legacy_pcc records. only: optional {pcc:1} limiting which ones are looked at. Returns how many were written.
function legacyIngest(recs, only) {
  var n = 0,
    pk = {};
  begin();
  try {
    recs.forEach(function (r) {
      if (!r || !r.pcc || !r.pn || (only && !only[r.pcc])) return;
      var row = db.prepare('SELECT last_seq,status FROM pccs WHERE pcc=?').get(String(r.pcc));
      if (row && !(row.last_seq > 0 && row.status === 'withdrawn')) return; // floor events win; an already-ingested legacy row is left alone
      var x = legacyX(r);
      if (!x.job.route.length) return;
      save(x);
      pk[key(r.pn)] = 1;
      n++;
    });
    Object.keys(pk).forEach(refreshPart);
    commit();
  } catch (e) {
    rollback();
    throw e;
  }
  return n;
}
function begin() {
  db.exec('BEGIN');
}
function rollback() {
  try {
    db.exec('ROLLBACK');
  } catch (e) {}
}
function commit() {
  db.exec('COMMIT');
}
function lastSeqs() {
  var m = {};
  db.prepare('SELECT pcc,last_seq FROM pccs')
    .all()
    .forEach(function (r) {
      m[r.pcc] = r.last_seq;
    });
  return m;
}
function update(x) {
  var o = db.prepare('SELECT part_key FROM pccs WHERE pcc=?').get(x.pcc);
  save(x);
  refreshPart(key(x.job.pn));
  if (o && o.part_key && o.part_key !== key(x.job.pn)) refreshPart(o.part_key);
}

// ---- 3. questions --------------------------------------------------------------------------------
function terms(q) {
  return String(q || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
}
function search(q, o) {
  o = o || {};
  var T = terms(q),
    lim = Math.min(300, +o.limit || 100),
    where = '',
    par = [],
    ids = null,
    having = [];
  if (T.length) {
    if (
      hasFts &&
      T.every(function (t) {
        return t.length >= 3;
      })
    ) {
      ids = db
        .prepare('SELECT rowid FROM find WHERE find MATCH ? LIMIT 8000')
        .all(
          T.map(function (t) {
            return '"' + t.replace(/"/g, '""') + '"';
          }).join(' ')
        )
        .map(function (r) {
          return r.rowid;
        });
      if (!ids.length) return [];
      where = ' AND p.id IN (' + ids.join(',') + ')';
    } else
      T.forEach(function (t) {
        where +=
          ' AND (p.part_key LIKE ? OR p.cust_key LIKE ? OR UPPER(p.description) LIKE ? OR UPPER(p.po) LIKE ? OR UPPER(p.pcc) LIKE ?)';
        var l = '%' + key(t) + '%';
        par.push(l, l, l, l, l);
      });
  }
  where += " AND p.status IN ('done','closed')"; // part history is for completed work only
  if (!o.test) where += ' AND p.is_test=0';
  if (o.cust) {
    where += ' AND p.cust_key=?';
    par.push(key(o.cust));
  }
  if (+o.since > 0) {
    where += ' AND COALESCE(p.done_at,p.last_at)>=?';
    par.push(+o.since);
  }
  if (o.mach) {
    where += ' AND EXISTS(SELECT 1 FROM ops z WHERE z.pcc=p.pcc AND z.machine=?)';
    par.push(String(o.mach));
  }
  if (o.notes) where += " AND EXISTS(SELECT 1 FROM notes n WHERE n.part_key=p.part_key AND n.kind='note')";
  if (o.scrap) having.push('SUM(p.scrap)>0');
  var order =
    { pn: 'part_no COLLATE NOCASE ASC', most: 'pccs DESC, last_at DESC', scrap: 'scrap DESC, last_at DESC' }[
      o.sort
    ] || 'last_at DESC';
  var L = rows(
    "SELECT p.part_key, MAX(p.part_no) part_no, MAX(p.description) description, MAX(p.customer) customer, COUNT(*) pccs, MAX(p.released_at) last_at, GROUP_CONCAT(DISTINCT p.rev) revs, GROUP_CONCAT(DISTINCT p.po) pos, SUM(p.good) good, SUM(p.scrap) scrap, SUM(CASE WHEN p.status='open' THEN 1 ELSE 0 END) open_n, (SELECT q2.pcc FROM pccs q2 WHERE q2.part_key=p.part_key ORDER BY q2.released_at DESC LIMIT 1) last_pcc FROM pccs p WHERE 1=1" +
      where +
      ' GROUP BY p.part_key' +
      (having.length ? ' HAVING ' + having.join(' AND ') : '') +
      ' ORDER BY ' +
      order +
      ' LIMIT ' +
      lim,
    par
  );
  if (T.length)
    L.slice(0, 40).forEach(function (r) {
      // why did it match: show the first operation, machine or note that contains the words (when the words are not in the part number, description or customer)
      var base = key([r.part_no, r.description, r.customer, r.pos].join(' '));
      if (
        T.every(function (t) {
          return base.indexOf(key(t)) > -1;
        })
      )
        return;
      var h = rows(
        "SELECT op_name t, 'operation' k FROM ops WHERE pcc IN (SELECT pcc FROM pccs WHERE part_key=?) AND op_name<>'' UNION SELECT text t, 'note' k FROM notes WHERE part_key=? AND kind='note' UNION SELECT machine t, 'machine' k FROM ops WHERE pcc IN (SELECT pcc FROM pccs WHERE part_key=?)",
        [r.part_key, r.part_key, r.part_key]
      );
      for (var i = 0; i < h.length; i++) {
        var u = key(h[i].t);
        if (
          T.every(function (t) {
            return (base + ' ' + u).indexOf(key(t)) > -1;
          })
        ) {
          r.hit = { k: h[i].k, t: String(h[i].t).slice(0, 140) };
          break;
        }
      }
    });
  return L;
}
// exact things people type: a PCC number, a PO number, a serial number
function quick(q) {
  var t = String(q || '').trim(),
    out = { pcc: [], po: [], serial: [] };
  if (t.length < 2 || /\s/.test(t)) return out;
  var u = key(t),
    l = u + '%';
  out.pcc = rows(
    "SELECT pcc,part_no,rev,po,status,released_at FROM pccs WHERE UPPER(pcc) LIKE ? AND is_test=0 AND status IN ('done','closed') ORDER BY released_at DESC LIMIT 5",
    [l]
  );
  out.po = rows(
    "SELECT po, COUNT(*) pccs, MAX(released_at) last_at, MAX(customer) customer FROM pccs WHERE UPPER(po) LIKE ? AND po<>'' AND is_test=0 AND status IN ('done','closed') GROUP BY po ORDER BY last_at DESC LIMIT 5",
    [l]
  );
  if (/^\d{1,9}$/.test(t))
    out.serial = rows(
      "SELECT s.pcc,s.sn,s.op_no,s.machine,s.who,s.at,s.outcome,p.part_no,p.rev FROM serials s JOIN pccs p ON p.pcc=s.pcc WHERE s.sn=? AND p.is_test=0 AND p.status IN ('done','closed') ORDER BY s.at DESC LIMIT 8",
      [+t]
    );
  return out;
}
function facets() {
  return {
    customers: rows(
      "SELECT MAX(customer) name, cust_key, COUNT(DISTINCT part_key) parts FROM pccs WHERE is_test=0 AND status IN ('done','closed') AND cust_key<>'' GROUP BY cust_key ORDER BY parts DESC LIMIT 60"
    ),
    machines: rows(
      "SELECT o.machine name, COUNT(DISTINCT p.part_key) parts FROM ops o JOIN pccs p ON p.pcc=o.pcc WHERE p.is_test=0 AND p.status IN ('done','closed') AND o.machine<>'' AND o.started_at>0 GROUP BY o.machine ORDER BY o.machine"
    )
  };
}
// the job list (one row per PCC) for the Part history page: same words and filters as search(), plus sorting, paging and the operations of each PCC with their state
function jobs(q, o) {
  o = o || {};
  var T = terms(q),
    lim = Math.min(200, +o.limit || 40),
    off = Math.max(0, +o.offset || 0),
    where = '',
    par = [];
  if (T.length) {
    if (
      hasFts &&
      T.every(function (t) {
        return t.length >= 3;
      })
    ) {
      var ids = db
        .prepare('SELECT rowid FROM find WHERE find MATCH ? LIMIT 20000')
        .all(
          T.map(function (t) {
            return '"' + t.replace(/"/g, '""') + '"';
          }).join(' ')
        )
        .map(function (r) {
          return r.rowid;
        });
      if (!ids.length) return { rows: [], total: 0 };
      where = ' AND p.id IN (' + ids.join(',') + ')';
    } else
      T.forEach(function (t) {
        where +=
          ' AND (p.part_key LIKE ? OR p.cust_key LIKE ? OR UPPER(p.description) LIKE ? OR UPPER(p.po) LIKE ? OR UPPER(p.pcc) LIKE ?)';
        var l = '%' + key(t) + '%';
        par.push(l, l, l, l, l);
      });
  }
  where += " AND p.status IN ('done','closed')"; // part history is for completed work only
  if (!o.test) where += ' AND p.is_test=0';
  if (o.cust) {
    where += ' AND p.cust_key=?';
    par.push(key(o.cust));
  }
  if (+o.since > 0) {
    where += ' AND COALESCE(p.done_at,p.last_at)>=?';
    par.push(+o.since);
  }
  if (o.mach) {
    where += ' AND EXISTS(SELECT 1 FROM ops z WHERE z.pcc=p.pcc AND z.machine=?)';
    par.push(String(o.mach));
  }
  if (o.notes) where += " AND EXISTS(SELECT 1 FROM notes n WHERE n.part_key=p.part_key AND n.kind='note')";
  if (o.scrap) where += ' AND p.scrap>0';
  var dir = o.dir === 'asc' ? 'ASC' : 'DESC';
  var col =
    {
      due: "(CASE WHEN p.due='' THEN '9999' ELSE p.due END)",
      po: 'p.po COLLATE NOCASE',
      pcc: 'p.pcc COLLATE NOCASE',
      pn: 'p.part_no COLLATE NOCASE',
      cust: 'p.customer COLLATE NOCASE',
      status: 'p.status',
      rel: 'p.released_at',
      done: 'COALESCE(p.done_at,p.last_at)'
    }[o.sort] || 'COALESCE(p.done_at,p.last_at)';
  var total = rows('SELECT COUNT(*) n FROM pccs p WHERE 1=1' + where, par)[0].n;
  var L = rows(
    'SELECT p.pcc,p.po,p.part_key,p.part_no,p.rev,p.customer,p.description,p.qty,p.due,p.released_at,p.first_at,p.last_at,p.done_at,p.status,p.planned_h,p.actual_ms,p.good,p.scrap,p.closed_at,p.pack_at,p.route_json FROM pccs p WHERE 1=1' +
      where +
      ' ORDER BY ' +
      col +
      ' ' +
      dir +
      ', p.released_at DESC LIMIT ' +
      lim +
      ' OFFSET ' +
      off,
    par
  );
  L.forEach(function (r) {
    var route = [];
    try {
      route = JSON.parse(r.route_json || '[]');
    } catch (e) {}
    delete r.route_json;
    var act = {};
    rows(
      'SELECT op_no,machine,started_at,ended_at,planned_h,setup_ms,fa_ms,run_ms,good,scrap,people FROM ops WHERE pcc=?',
      [r.pcc]
    ).forEach(function (a) {
      act[+a.op_no] = a;
    });
    var fin = r.status === 'done' || r.status === 'closed';
    r.ops = route.map(function (x) {
      var a = act[+x.n] || {},
        st = a.ended_at > 0 || (fin && a.started_at > 0) ? 'done' : a.started_at > 0 ? 'run' : 'wait';
      return {
        n: x.n,
        wc: x.wc,
        name: x.name || '',
        mc: st !== 'wait' && a.machine && a.machine !== x.wc ? a.machine : x.mc || '',
        plan: x.mc || '',
        h: x.h || a.planned_h || 0,
        st: st,
        ms: (a.setup_ms || 0) + (a.fa_ms || 0) + (a.run_ms || 0),
        good: a.good || 0,
        scrap: a.scrap || 0,
        who: a.people || ''
      };
    });
  });
  return { rows: L, total: total };
}
function rows(sql, par) {
  var st = db.prepare(sql);
  return st.all.apply(st, par || []).map(function (r) {
    return Object.assign({}, r);
  });
}
function newRevSql() {
  return '(EXISTS(SELECT 1 FROM pccs q WHERE q.part_key=p.part_key AND q.released_at<p.released_at AND q.is_test=0) AND NOT EXISTS(SELECT 1 FROM pccs q WHERE q.part_key=p.part_key AND q.rev_key=p.rev_key AND q.released_at<p.released_at AND q.is_test=0))';
}
function part(pn) {
  var pk = key(pn),
    p = rows('SELECT * FROM parts WHERE part_key=?', [pk])[0];
  if (!p) return null;
  var pccs = rows(
    'SELECT p.pcc,p.po,p.rev,p.customer,p.description,p.qty,p.due,p.released_at,p.last_at,p.done_at,p.status,p.planned_h,p.actual_ms,p.good,p.scrap,p.serial_start,p.serial_qty,p.is_test,p.closed_at,p.closed_by,p.close_note,p.docs_at,p.docs_by,p.pack_at,p.pack_by,' +
      newRevSql() +
      " new_rev FROM pccs p WHERE p.part_key=? AND p.status IN ('done','closed') ORDER BY p.released_at DESC",
    [pk]
  );
  var revs = rows(
    "SELECT rev,rev_key,COUNT(*) pccs,MIN(released_at) first_at,MAX(released_at) last_at FROM pccs WHERE part_key=? AND is_test=0 AND status IN ('done','closed') GROUP BY rev_key ORDER BY last_at DESC",
    [pk]
  );
  var notes = rows(
    'SELECT pcc,rev_key,op_no,at,who,cat,kind,text FROM notes WHERE part_key=? ORDER BY at DESC LIMIT 400',
    [pk]
  );
  var latest = rows(
    "SELECT pcc,rev,route_json FROM pccs WHERE part_key=? AND is_test=0 AND status IN ('done','closed') ORDER BY released_at DESC LIMIT 1",
    [pk]
  )[0];
  var opm = {};
  rows(
    'SELECT o.pcc,o.op_no,o.machine,o.op_name,o.ended_at FROM ops o JOIN pccs p ON p.pcc=o.pcc WHERE p.part_key=?',
    [pk]
  ).forEach(function (r) {
    (opm[r.pcc] = opm[r.pcc] || {})[+r.op_no] = r;
  });
  var rj = {};
  rows('SELECT pcc,route_json FROM pccs WHERE part_key=?', [pk]).forEach(function (r) {
    rj[r.pcc] = r.route_json;
  });
  // the operation strip of each PCC: its routing with the machine each operation ran on, plus the standard structure around it (OP10 Programming, OP20 Saw in front; Finishing, Inspection after the last machining operation)
  pccs.forEach(function (c0) {
    var rt = JSON.parse(rj[c0.pcc] || '[]'),
      om = opm[c0.pcc] || {},
      inR = {},
      list = [],
      fin = c0.status === 'closed' || c0.status === 'done';
    rt.forEach(function (r) {
      inR[+r.n] = 1;
      var o = om[+r.n],
        am = o && o.machine && o.machine !== r.wc ? o.machine : '';
      list.push({ n: +r.n, wc: r.wc, mc: am || r.mc || '', ran: !!(o && o.ended_at > 0) });
    });
    Object.keys(om).forEach(function (k) {
      if (!inR[+k])
        list.push({
          n: +k,
          wc: om[k].op_name || 'Operation',
          mc: om[k].machine || '',
          ran: om[k].ended_at > 0
        });
    }); // legacy non-machining operations
    var has = function (re) {
        return list.some(function (x) {
          return re.test(x.wc);
        });
      },
      nums = list.map(function (x) {
        return x.n;
      }),
      mx = nums.length ? Math.max.apply(null, nums) : 20;
    if (!has(/program/i) && nums.indexOf(10) < 0)
      list.push({ n: 10, wc: 'Programming', mc: '', ran: fin, std: 1 });
    if (!has(/saw/i) && nums.indexOf(20) < 0) list.push({ n: 20, wc: 'Saw', mc: '', ran: fin, std: 1 });
    if (!has(/finish|polish/i)) list.push({ n: mx + 10, wc: 'Finishing', mc: '', ran: fin, std: 1 });
    if (!has(/inspect/i)) list.push({ n: mx + 20, wc: 'Inspection', mc: '', ran: fin, std: 1 });
    list.sort(function (a, b) {
      var fa = /finish|polish|inspect/i.test(a.wc) && a.std ? 1 : 0,
        fb = /finish|polish|inspect/i.test(b.wc) && b.std ? 1 : 0;
      return fa - fb || a.n - b.n;
    });
    c0.strip = list;
  });
  return {
    part: p,
    revs: revs,
    pccs: pccs,
    notes: notes,
    latest_route: latest
      ? { pcc: latest.pcc, rev: latest.rev, route: JSON.parse(latest.route_json || '[]') }
      : null
  };
}
// condensed "method overview" of one part revision: routing, typical time per operation, notes per operation. No names, no checklists.
function method(pn, rev) {
  var pk = key(pn),
    p = rows('SELECT * FROM parts WHERE part_key=?', [pk])[0];
  if (!p) return null;
  var revs = rows(
    'SELECT rev,rev_key,COUNT(*) pccs,MAX(released_at) last_at FROM pccs WHERE part_key=? AND is_test=0 GROUP BY rev_key ORDER BY last_at DESC',
    [pk]
  );
  if (!revs.length) return null;
  var rk = rev ? revKey(rev) : revs[0].rev_key,
    cur =
      revs.filter(function (r) {
        return r.rev_key === rk;
      })[0] || revs[0];
  rk = cur.rev_key;
  var latest = rows(
    'SELECT pcc,po,qty,released_at,route_json,customer,description FROM pccs WHERE part_key=? AND rev_key=? AND is_test=0 ORDER BY released_at DESC LIMIT 1',
    [pk, rk]
  )[0];
  var typ = {};
  rows(
    'SELECT o.op_no, COUNT(*) n, AVG(o.setup_ms) su, AVG(o.fa_ms) fa, AVG(o.run_ms) run, AVG(o.good) good FROM ops o JOIN pccs q ON q.pcc=o.pcc WHERE q.part_key=? AND q.rev_key=? AND q.is_test=0 AND o.ended_at>0 GROUP BY o.op_no',
    [pk, rk]
  ).forEach(function (r) {
    typ[r.op_no] = r;
  });
  var notes = rows(
    "SELECT op_no,at,cat,text FROM notes WHERE part_key=? AND rev_key=? AND kind='note' ORDER BY at DESC LIMIT 300",
    [pk, rk]
  );
  var mcOf = {},
    mcN = {};
  rows(
    'SELECT o.op_no,o.machine,COUNT(*) n FROM ops o JOIN pccs q ON q.pcc=o.pcc WHERE q.part_key=? AND q.rev_key=? AND q.is_test=0 AND o.ended_at>0 GROUP BY o.op_no,o.machine',
    [pk, rk]
  ).forEach(function (r) {
    if (r.machine && !/^(Mill|Lathe|Wire)$/.test(r.machine) && r.n > (mcN[+r.op_no] || 0)) {
      mcN[+r.op_no] = r.n;
      mcOf[+r.op_no] = r.machine;
    }
  });
  var route = JSON.parse(latest.route_json || '[]').map(function (r) {
    var t = typ[+r.n],
      o = {
        n: r.n,
        wc: r.wc,
        mc: mcOf[+r.n] || r.mc || '',
        name: r.name || '',
        planned_h: +r.h || 0,
        notes: notes
          .filter(function (x) {
            return +x.op_no === +r.n;
          })
          .map(function (x) {
            return { at: x.at, cat: x.cat, text: x.text };
          })
      };
    if (t && t.su + t.fa + t.run > 0) {
      o.runs = t.n;
      o.setup_h = +(t.su / 36e5).toFixed(2);
      o.first_article_h = +(t.fa / 36e5).toFixed(2);
      o.run_h = +(t.run / 36e5).toFixed(2);
      o.good = Math.round(t.good || 0);
    }
    return o;
  });
  return {
    part_no: p.part_no,
    description: p.description || latest.description || '',
    customer: p.customer || latest.customer || '',
    rev: cur.rev,
    revs: revs.map(function (r) {
      return { rev: r.rev, pccs: r.pccs, last_at: r.last_at };
    }),
    pcc: latest.pcc,
    po: latest.po,
    qty: latest.qty,
    at: latest.released_at,
    route: route,
    general_notes: notes
      .filter(function (x) {
        return !route.some(function (r) {
          return +r.n === +x.op_no;
        });
      })
      .map(function (x) {
        return { at: x.at, op: x.op_no, text: x.text };
      })
  };
}
// routing information for REORDER: per operation the usual machine, setup, first-article and cycle time PER PART from completed runs (median), so any batch size can be priced: setup + first article + qty x cycle
function med(a) {
  a = a
    .filter(function (x) {
      return x > 0;
    })
    .sort(function (x, y) {
      return x - y;
    });
  var n = a.length;
  return !n ? 0 : n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
}
// A routing "way" is the order of operations (machine type + operation name). Every completed run is kept against its way, so the same part made two different ways shows as two routings.
function sigOf(route) {
  return route
    .map(function (r) {
      return (
        String(r.wc || '').toLowerCase() +
        ':' +
        String(r.name || '')
          .toLowerCase()
          .replace(/\s+/g, ' ')
          .trim()
      );
    })
    .join('>');
}
function routing(pn, rev, sig, pref) {
  pref = pref || {};
  var pk = key(pn),
    p = rows('SELECT * FROM parts WHERE part_key=?', [pk])[0];
  if (!p) return null;
  var revs = rows(
    "SELECT rev,rev_key,COUNT(*) pccs,MAX(released_at) last_at FROM pccs WHERE part_key=? AND is_test=0 AND status IN ('done','closed') GROUP BY rev_key ORDER BY last_at DESC",
    [pk]
  );
  if (!revs.length) return null;
  var rk = rev ? revKey(rev) : revs[0].rev_key,
    cur =
      revs.filter(function (r) {
        return r.rev_key === rk;
      })[0] || revs[0];
  rk = cur.rev_key;
  var runs = rows(
    "SELECT pcc,po,qty,released_at,done_at,route_json,customer,description FROM pccs WHERE part_key=? AND rev_key=? AND is_test=0 AND status IN ('done','closed') ORDER BY released_at DESC",
    [pk, rk]
  );
  var by = {};
  rows(
    "SELECT o.pcc,o.op_no,o.machine,o.setup_ms,o.fa_ms,o.run_ms,o.good,o.scrap FROM ops o JOIN pccs q ON q.pcc=o.pcc WHERE q.part_key=? AND q.rev_key=? AND q.is_test=0 AND q.status IN ('done','closed') AND o.ended_at>0",
    [pk, rk]
  ).forEach(function (r) {
    (by[r.pcc] = by[r.pcc] || {})[+r.op_no] = r;
  });
  var V = {},
    order = [];
  runs.forEach(function (r) {
    var rt = JSON.parse(r.route_json || '[]'),
      sg = sigOf(rt);
    if (!V[sg]) {
      V[sg] = { sig: sg, runs: [], tpl: rt, tplPcc: r.pcc };
      order.push(sg);
    }
    V[sg].runs.push(r);
  });
  var vs = order.map(function (sg) {
    var v = V[sg],
      rr = v.runs,
      route = v.tpl.map(function (o, idx) {
        var L = [],
          mc = {},
          best = '';
        rr.forEach(function (run) {
          var rt = JSON.parse(run.route_json || '[]'),
            ro = rt[idx],
            x = ro && by[run.pcc] && by[run.pcc][+ro.n];
          if (x) L.push(x);
        });
        L.forEach(function (x) {
          if (x.machine) {
            mc[x.machine] = (mc[x.machine] || 0) + 1;
            if (!best || mc[x.machine] > mc[best]) best = x.machine;
          }
        });
        return {
          n: o.n,
          wc: o.wc,
          name: o.name || '',
          planned_h: +o.h || 0,
          runs: L.length,
          mc: best || o.mc || '',
          machines: Object.keys(mc)
            .map(function (m) {
              return { mc: m, n: mc[m] };
            })
            .sort(function (a, b) {
              return b.n - a.n;
            }),
          setup_h: +(
            med(
              L.map(function (x) {
                return x.setup_ms;
              })
            ) / 36e5
          ).toFixed(3),
          fa_h: +(
            med(
              L.map(function (x) {
                return x.fa_ms;
              })
            ) / 36e5
          ).toFixed(3),
          cycle_min: +(
            med(
              L.map(function (x) {
                var q = (x.good || 0) + (x.scrap || 0);
                return q > 0 ? x.run_ms / q : 0;
              })
            ) / 6e4
          ).toFixed(2)
        };
      });
    return {
      sig: sg,
      n: rr.length,
      last_at: rr[0].released_at,
      last_pcc: rr[0].pcc,
      pccs: rr.slice(0, 12).map(function (x) {
        return { pcc: x.pcc, qty: x.qty, at: x.released_at };
      }),
      summary: v.tpl
        .map(function (o) {
          return (o.wc || '') + ' ' + (o.name || '');
        })
        .join(' → '),
      route: route,
      label: (pref.labels && pref.labels[sg]) || ''
    };
  });
  var auto = vs.slice().sort(function (a, b) {
    return b.n - a.n || b.last_at - a.last_at;
  })[0];
  var def = vs.filter(function (v) {
      return v.sig === pref.default;
    })[0],
    alt = vs.filter(function (v) {
      return v.sig === pref.alt;
    })[0];
  vs.forEach(function (v) {
    v.role = v === def ? 'default' : v === alt ? 'alt' : '';
    v.auto = !def && v === auto;
  });
  var pick =
      vs.filter(function (v) {
        return v.sig === sig;
      })[0] ||
      def ||
      auto,
    rt0 = pick;
  return {
    part_no: p.part_no,
    description: p.description || runs[0].description || '',
    customer: p.customer || runs[0].customer || '',
    rev: cur.rev,
    revs: revs.map(function (r) {
      return { rev: r.rev, pccs: r.pccs, last_at: r.last_at };
    }),
    ways: vs.map(function (v) {
      return {
        sig: v.sig,
        n: v.n,
        last_at: v.last_at,
        last_pcc: v.last_pcc,
        summary: v.summary,
        label: v.label,
        role: v.role,
        auto: v.auto,
        ops: v.route.length
      };
    }),
    sig: rt0.sig,
    role: rt0.role,
    label: rt0.label,
    last_pcc: rt0.last_pcc,
    last_at: rt0.last_at,
    qtys: rt0.pccs,
    runs: rt0.n,
    route: rt0.route,
    total_runs: runs.length
  };
}
// each routing row of an earlier PCC gets 'am' = the machine that operation really ran on (the server keeps it only when it is a machine of that area)
function withActual(pcc, route) {
  var am = {};
  rows('SELECT op_no, machine FROM ops WHERE pcc=? AND ended_at>0', [pcc]).forEach(function (r) {
    am[+r.op_no] = r.machine;
  });
  return route.map(function (r) {
    var o = Object.assign({}, r);
    if (am[+r.n]) o.am = am[+r.n];
    return o;
  });
}
// used by the release form: "have we made this before, and is this revision new?"
function lookup(pn, rev) {
  var pk = key(pn),
    rk = revKey(rev);
  if (!pk) return { known: false };
  var p = rows('SELECT * FROM parts WHERE part_key=?', [pk])[0],
    real = rows('SELECT pcc FROM pccs WHERE part_key=? AND is_test=0 LIMIT 1', [pk]);
  if (!p || !real.length) return { known: false };
  var revs = rows(
      'SELECT rev,rev_key,pcc,po,released_at,qty,route_json FROM pccs WHERE part_key=? AND is_test=0 ORDER BY released_at DESC',
      [pk]
    ),
    seen = {},
    list = [];
  revs.forEach(function (r) {
    if (!seen[r.rev_key]) {
      seen[r.rev_key] = 1;
      list.push({ rev: r.rev, pcc: r.pcc, po: r.po, at: r.released_at });
    }
  });
  var same = revs.filter(function (r) {
      return r.rev_key === rk;
    })[0],
    last = revs[0];
  var notes = rows("SELECT COUNT(*) n FROM notes WHERE part_key=? AND kind='note'", [pk])[0].n;
  return {
    known: true,
    part_no: p.part_no,
    description: p.description,
    customer: p.customer,
    pcc_count: p.pcc_count,
    notes: notes,
    revs: list,
    newRev: !same,
    same: same
      ? {
          pcc: same.pcc,
          po: same.po,
          at: same.released_at,
          qty: same.qty,
          route: withActual(same.pcc, JSON.parse(same.route_json || '[]'))
        }
      : null,
    last: {
      pcc: last.pcc,
      po: last.po,
      rev: last.rev,
      at: last.released_at,
      route: withActual(last.pcc, JSON.parse(last.route_json || '[]'))
    }
  };
}
// export queries: filters = {po, pcc, pn, cust, from, to, test}. Operation rows are chosen by when the operation last had activity.
function filt(f, alias) {
  var w = ['1=1'],
    par = [],
    a = alias || 'p.';
  if (f.po) {
    w.push('UPPER(' + a + 'po)=?');
    par.push(key(f.po));
  }
  if (f.pcc) {
    var L = String(f.pcc)
      .split(/[\s,;]+/)
      .filter(Boolean);
    w.push(
      a +
        'pcc IN (' +
        L.map(function () {
          return '?';
        }).join(',') +
        ')'
    );
    L.forEach(function (x) {
      par.push(x);
    });
  }
  if (f.pn) {
    w.push(a + 'part_key LIKE ?');
    par.push('%' + key(f.pn) + '%');
  }
  if (f.cust) {
    w.push(a + 'cust_key LIKE ?');
    par.push('%' + key(f.cust) + '%');
  }
  if (!f.test) w.push(a + 'is_test=0');
  return { w: w, par: par };
}
function rng(f, col, w, par) {
  if (f.from) {
    w.push(col + '>=?');
    par.push(+f.from);
  }
  if (f.to) {
    w.push(col + '<?');
    par.push(+f.to);
  }
}
function exp(kind, f) {
  var c = filt(f),
    w = c.w,
    par = c.par,
    lim = ' LIMIT 200000';
  var head = 'p.po,p.pcc,p.customer,p.part_no,p.rev,p.description,p.qty';
  if (kind === 'ops') {
    rng(f, 'COALESCE(NULLIF(o.ended_at,0),p.last_at)', w, par);
    return rows(
      'SELECT ' +
        head +
        ',o.op_no,o.op_name,o.machine,o.planned_h,o.setup_ms,o.fa_ms,o.run_ms,o.break_ms,o.good,o.scrap,o.people,o.started_at,o.ended_at,p.status FROM ops o JOIN pccs p ON p.pcc=o.pcc WHERE ' +
        w.join(' AND ') +
        ' ORDER BY p.po,p.pcc,o.op_no' +
        lim,
      par
    );
  }
  if (kind === 'segs') {
    rng(f, 's.start_at', w, par);
    return rows(
      'SELECT ' +
        head +
        ',s.op_no,s.machine,s.kind,s.who,s.start_at,s.end_at,s.ms FROM segs s JOIN pccs p ON p.pcc=s.pcc WHERE ' +
        w.join(' AND ') +
        ' ORDER BY p.po,p.pcc,s.start_at' +
        lim,
      par
    );
  }
  if (kind === 'serials' || kind === 'trace') {
    rng(f, 'v.at', w, par);
    return rows(
      'SELECT ' +
        head +
        ',v.sn,v.op_no,v.machine,v.who,v.at,v.outcome FROM serials v JOIN pccs p ON p.pcc=v.pcc WHERE ' +
        w.join(' AND ') +
        ' ORDER BY p.po,p.pcc,v.sn,v.op_no' +
        lim,
      par
    );
  }
  return [];
}
// notes of CLOSED PCCs are no longer in the live log, so the tablets get them from here (open PCCs' notes are still live)
function closedNotes(pn) {
  return rows(
    "SELECT n.ev FROM notes n JOIN pccs p ON p.pcc=n.pcc WHERE n.part_key=? AND p.status='closed' ORDER BY n.at",
    [key(pn)]
  )
    .map(function (r) {
      try {
        var e = JSON.parse(r.ev);
        e.seq = 0;
        return e;
      } catch (x) {
        return null;
      }
    })
    .filter(Boolean);
}
function stats() {
  try {
    return {
      pccs: rows('SELECT COUNT(*) n FROM pccs')[0].n,
      parts: rows('SELECT COUNT(*) n FROM parts')[0].n,
      serials: rows('SELECT COUNT(*) n FROM serials')[0].n,
      fts: hasFts
    };
  } catch (e) {
    return null;
  }
}
function backup(file) {
  try {
    try {
      fs.unlinkSync(file);
    } catch (e) {}
    db.exec("VACUUM INTO '" + String(file).replace(/'/g, "''") + "'");
    return true;
  } catch (e) {
    return false;
  }
}

function pccMap() {
  var m = {};
  try {
    rows('SELECT p.pcc, p.rev, t.part_no FROM pccs p JOIN parts t ON t.part_key=p.part_key').forEach(
      function (r) {
        m[String(r.pcc)] = { pn: r.part_no, rev: r.rev };
      }
    );
  } catch (e) {}
  return m;
}
module.exports = {
  pccMap: pccMap,
  legacyIngest: legacyIngest,
  method: method,
  init: init,
  ok: ok,
  reason: reason,
  close: close,
  wipe: wipe,
  extract: extract,
  update: update,
  begin: begin,
  rollback: rollback,
  commit: commit,
  lastSeqs: lastSeqs,
  search: search,
  jobs: jobs,
  quick: quick,
  facets: facets,
  part: part,
  routing: routing,
  lookup: lookup,
  closedNotes: closedNotes,
  isFresh: isFresh,
  exp: exp,
  stats: stats,
  key: key,
  revKey: revKey,
  backup: backup
};
