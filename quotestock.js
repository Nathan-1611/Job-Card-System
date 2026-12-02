/* Stock-System inventory reads for quoting (server side, Node built-ins only). Stock owns pieces, balances and costs;
   this module only READS them through Stock's quoting API v1 and hands quote pages a filtered, validated result.
   Configuration (private, never in Git or the browser):
     STOCK_API_BASE          e.g. http://127.0.0.1:12205 (same host) or https://stock.example.test
     STOCK_API_KEY_FILE      file holding the integration key (sent as X-Stock-Api-Key)
     STOCK_GATEWAY_USER, STOCK_GATEWAY_PASSWORD_FILE   only for the public HTTPS route (HTTP Basic browser-access gate)
     STOCK_API_TIMEOUT_MS    default 8000
   Routes (all GET; Quote, Management and Admin stations; nothing here can write to Stock):
     /api/quote-stock/status            configured or not
     /api/quote-stock/pieces?mid=|search=&category=&form=&categoryScope=&sourceScope=&availability=&limit=&cursor=
     /api/quote-stock/pieces/<uuid>     refresh one piece (also unavailable / history)
     /api/quote-stock/recent            pieces most recently used on saved quotes (all stations), refreshed */
'use strict';
var http = require('http'),
  https = require('https'),
  fs = require('fs');

var API = '/api/stock/integrations/quoting/v1',
  UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  ENUM = {
    category: ['COMMERCIAL', 'MEDICAL'],
    form: ['BAR', 'BLOCK'],
    categoryScope: ['LOCAL', 'INTERNATIONAL', 'UNCLASSIFIED'],
    sourceScope: ['LOCAL', 'INTERNATIONAL', 'UNCLASSIFIED'],
    availability: ['AVAILABLE', 'AWAITING_RETURN', 'ACTIVE']
  };

function conf() {
  var base = String(process.env.STOCK_API_BASE || '').replace(/\/+$/, ''),
    u = null;
  try {
    u = base ? new URL(base) : null;
  } catch (e) {
    u = null;
  }
  var local = u && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname);
  return {
    base: base,
    url: u,
    /* plain HTTP only to this machine's loopback; anything remote must be HTTPS with normal certificate checks */
    ok: !!(
      u &&
      (u.protocol === 'https:' || (u.protocol === 'http:' && local)) &&
      !u.pathname.replace(/\//g, '')
    ),
    keyFile: process.env.STOCK_API_KEY_FILE || '',
    gateUser: process.env.STOCK_GATEWAY_USER || '',
    gatePassFile: process.env.STOCK_GATEWAY_PASSWORD_FILE || '',
    timeout: Math.max(1000, Math.min(30000, +process.env.STOCK_API_TIMEOUT_MS || 8000))
  };
}
function secret(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    return '';
  }
}
function configured() {
  var c = conf();
  return c.ok && !!secret(c.keyFile);
}
function fail(code, status, msg) {
  var e = new Error(msg || code);
  e.code = code;
  e.status = status || 0;
  return e;
}

/* one GET to the fixed Stock origin. Redirects are refused (never followed with credentials); non-JSON is refused. */
function getOnce(pathAndQuery) {
  var c = conf();
  if (!c.ok)
    return Promise.reject(
      fail('NOT_CONFIGURED', 0, 'Stock connection is not set up on this quoting server.')
    );
  var key = secret(c.keyFile);
  if (!key)
    return Promise.reject(
      fail('NOT_CONFIGURED', 0, 'Stock connection key is missing on this quoting server.')
    );
  var headers = { 'X-Stock-Api-Key': key, Accept: 'application/json' };
  if (c.gateUser)
    headers.Authorization =
      'Basic ' + Buffer.from(c.gateUser + ':' + secret(c.gatePassFile)).toString('base64');
  var lib = c.url.protocol === 'https:' ? https : http;
  return new Promise(function (ok, no) {
    var done = false;
    var rq = lib.request(
      {
        protocol: c.url.protocol,
        hostname: c.url.hostname.replace(/^\[|\]$/g, ''),
        port: c.url.port || (c.url.protocol === 'https:' ? 443 : 80),
        method: 'GET',
        path: pathAndQuery,
        headers: headers,
        timeout: c.timeout
      },
      function (res) {
        var b = [],
          n = 0;
        res.on('data', function (d) {
          n += d.length;
          if (n > 5e6) {
            done = true;
            rq.destroy();
            no(fail('TOO_LARGE', res.statusCode, 'Stock sent an unexpectedly large answer.'));
          } else b.push(d);
        });
        res.on('end', function () {
          if (done) return;
          done = true;
          var st = res.statusCode,
            ct = String(res.headers['content-type'] || '');
          if (st >= 300 && st < 400)
            return no(fail('REDIRECT', st, 'Stock answered with a redirect; it was not followed.'));
          var body = null;
          if (/json/i.test(ct)) {
            try {
              body = JSON.parse(Buffer.concat(b).toString('utf8'));
            } catch (e) {
              body = null;
            }
          }
          if (st === 200 && !body)
            return no(fail('NOT_JSON', st, 'Stock did not answer with data (a sign-in or gateway page?).'));
          if (st === 200) return ok(body);
          var map = { 400: 'INVALID', 401: 'AUTH', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 503: 'UNAVAILABLE' };
          var msg = {
            INVALID: 'Stock refused the search (check the MID or filters).',
            AUTH: 'Stock refused this quoting server (connection key).',
            FORBIDDEN: 'Stock does not allow that request.',
            NOT_FOUND: 'Stock does not know that piece.',
            UNAVAILABLE: 'Stock is running but its data is unavailable right now.'
          };
          var code = map[st] || 'HTTP_' + st;
          no(fail(code, st, msg[code] || 'Stock answered ' + st + '.'));
        });
      }
    );
    rq.on('timeout', function () {
      if (done) return;
      done = true;
      rq.destroy();
      no(fail('TIMEOUT', 0, 'Stock did not answer in time.'));
    });
    rq.on('error', function () {
      if (done) return;
      done = true;
      no(fail('UNREACHABLE', 0, 'Stock could not be reached from the quoting server.'));
    });
    rq.end();
  });
}
/* reads are retried once, only for connection problems */
function get(pathAndQuery) {
  return getOnce(pathAndQuery).catch(function (e) {
    if (e.code !== 'UNREACHABLE' && e.code !== 'TIMEOUT') throw e;
    return getOnce(pathAndQuery);
  });
}

function listQuery(q) {
  var out = [],
    bad = null;
  function put(k, v) {
    out.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
  }
  if (q.mid != null && String(q.mid).trim() !== '') {
    var mid = String(q.mid).trim(); /* MID is text: leading zeros kept */
    if (mid.length > 40) bad = 'MID is longer than 40 characters.';
    else put('mid', mid);
  }
  if (q.search != null && String(q.search).trim() !== '') {
    var s = String(q.search).trim();
    if (s.length > 160) bad = 'Search text is longer than 160 characters.';
    else put('search', s);
  }
  Object.keys(ENUM).forEach(function (k) {
    if (q[k] == null || q[k] === '') return;
    var v = String(q[k]).toUpperCase();
    if (ENUM[k].indexOf(v) < 0) bad = 'Unknown ' + k + '.';
    else put(k, v);
  });
  var lim = q.limit == null || q.limit === '' ? 50 : Math.round(+q.limit);
  if (!(lim >= 1 && lim <= 200)) bad = 'Limit must be 1 to 200.';
  else put('limit', lim);
  if (q.cursor) {
    if (!UUID.test(q.cursor)) bad = 'Bad cursor.';
    else put('cursor', q.cursor);
  }
  return { qs: out.join('&'), err: bad };
}
function checkList(b) {
  if (!b || b.apiVersion !== '1' || !Array.isArray(b.items))
    throw fail('CONTRACT', 200, 'Stock answered in an unexpected shape.');
  return { retrievedAt: b.retrievedAt || '', items: b.items, nextCursor: b.nextCursor || null };
}
function checkPiece(b) {
  if (!b || b.apiVersion !== '1' || !b.piece || !b.piece.id)
    throw fail('CONTRACT', 200, 'Stock answered in an unexpected shape.');
  return { retrievedAt: b.retrievedAt || '', piece: b.piece };
}
function listPieces(q) {
  var lq = listQuery(q || {});
  if (lq.err) return Promise.reject(fail('INVALID', 400, lq.err));
  return get(API + '/pieces?' + lq.qs).then(checkList);
}
function getPiece(id) {
  if (!UUID.test(String(id || ''))) return Promise.reject(fail('INVALID', 400, 'Not a piece id.'));
  return get(API + '/pieces/' + String(id).toLowerCase()).then(checkPiece);
}

/* pieces most recently used on saved quotes: newest first, distinct by piece UUID, capped; current details refreshed 4 at a time */
function recentFromQuotes(all, limit) {
  var seen = {},
    rows = [];
  Object.keys(all || {})
    .map(function (k) {
      return all[k];
    })
    .sort(function (a, b) {
      return String(b.saved || '').localeCompare(String(a.saved || ''));
    })
    .forEach(function (q) {
      (q.parts || []).forEach(function (p) {
        var m = p && p.material,
          id = m && m.mode === 'stock' && m.piece && m.piece.id;
        if (!id || seen[id] || rows.length >= (limit || 15)) return;
        seen[id] = 1;
        rows.push({ id: id, snapshot: m.piece, quoteId: q.id, pn: p.pn || '', usedAt: q.saved || '' });
      });
    });
  return rows;
}
function refreshAll(rows, width) {
  var i = 0;
  function next() {
    if (i >= rows.length) return Promise.resolve();
    var r = rows[i++];
    return getPiece(r.id)
      .then(function (d) {
        r.current = d.piece;
        r.retrievedAt = d.retrievedAt;
      })
      .catch(function (e) {
        r.error = e.code || 'ERROR';
      })
      .then(next);
  }
  var lanes = [];
  for (var k = 0; k < Math.min(width || 4, rows.length); k++) lanes.push(next());
  return Promise.all(lanes).then(function () {
    return rows;
  });
}

/* the HTTP side, called from server.js with its own helpers */
function route(req, res, url, q, h) {
  function out(st, o) {
    h.send(res, st, JSON.stringify(o));
  }
  function err(e) {
    out(e.status === 400 ? 400 : e.code === 'NOT_FOUND' ? 404 : 502, {
      ok: false,
      code: e.code || 'ERROR',
      err: e.message
    });
  }
  if (req.method !== 'GET') return out(405, { ok: false, err: 'Read only.' });
  if (!h.canView(req))
    return out(403, { ok: false, err: 'Stock lookups open from the Quote, Management and Admin stations.' });
  if (url === '/api/quote-stock/status') return out(200, { ok: true, configured: configured() });
  if (url === '/api/quote-stock/pieces')
    return listPieces(q)
      .then(function (d) {
        out(200, { ok: true, retrievedAt: d.retrievedAt, items: d.items, nextCursor: d.nextCursor });
      })
      .catch(err);
  var m = /^\/api\/quote-stock\/pieces\/([^/]+)$/.exec(url);
  if (m)
    return getPiece(decodeURIComponent(m[1]))
      .then(function (d) {
        out(200, { ok: true, retrievedAt: d.retrievedAt, piece: d.piece });
      })
      .catch(err);
  if (url === '/api/quote-stock/recent') {
    var rows = recentFromQuotes(h.quotes(), 15);
    if (!configured()) return out(200, { ok: true, refreshed: false, items: rows });
    return refreshAll(rows, 4).then(function (r) {
      out(200, { ok: true, refreshed: true, items: r });
    });
  }
  out(404, { ok: false, err: 'Unknown stock route.' });
}

module.exports = {
  configured: configured,
  listPieces: listPieces,
  getPiece: getPiece,
  recentFromQuotes: recentFromQuotes,
  route: route,
  listQuery: listQuery
};
