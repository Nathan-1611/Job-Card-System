/* Bradley price enquiries from quoting, through the requester's OWN Stock-System session (stage Q2).
   Stock owns the enquiry conversation; Bradley keeps answering in Stock-System -> Price enquiries. Quoting only:
     - signs the person in to Stock over HTTPS (their username/password; the password is used once and dropped),
     - sends / reads / acknowledges THEIR enquiries with Stock's own routes, session cookie and CSRF token,
     - records each send durably BEFORE it goes out (quote-enquiries.jsonl, append-only), so a retry reuses the same
       request id and Stock never gets a duplicate,
     - applies a chosen reply to a DRAFT quote part on the server (the price is read from Stock, not from the browser).
   The read-only inventory key (quotestock.js) is never used here.
   Configuration (private):
     STOCK_SESSION_BASE        HTTPS Stock origin for personal sessions, e.g. https://stock.example.test
     STOCK_SESSION_GATE        'per-user' when that origin sits behind the HTTP Basic browser-access gate (the person's access password)
     STOCK_SESSION_CA_FILE     optional extra CA certificate for a private / test HTTPS route (verification stays on)
     STOCK_SESSION_TIMEOUT_MS  default 10000
     JOBQUOTEENQ               log file (default <program folder>/quote-enquiries.jsonl) */
'use strict';
var https = require('https'),
  fs = require('fs'),
  path = require('path'),
  crypto = require('crypto');

var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  BASES = { PER_MM: 'MM', PER_METRE: 'M', PER_GRAM: 'G' },
  IDLE_MS = 30 * 60 * 1000, // Stock's own session also ends after 30 idle minutes
  SESS = {}; // sid -> personal session (memory only: a quoting restart means connecting again)

function conf() {
  var base = String(process.env.STOCK_SESSION_BASE || '').replace(/\/+$/, ''),
    u = null;
  try {
    u = base ? new URL(base) : null;
  } catch (e) {
    u = null;
  }
  return {
    url: u,
    ok: !!(u && u.protocol === 'https:' && !u.pathname.replace(/\//g, '')), // HTTPS only: Stock's session cookie is Secure
    gate: process.env.STOCK_SESSION_GATE === 'per-user',
    ca: process.env.STOCK_SESSION_CA_FILE || '',
    timeout: Math.max(2000, Math.min(30000, +process.env.STOCK_SESSION_TIMEOUT_MS || 10000))
  };
}
function fail(code, status, msg, extra) {
  var e = new Error(msg || code);
  e.code = code;
  e.status = status || 0;
  if (extra) for (var k in extra) e[k] = extra[k];
  return e;
}

/* ---------- one HTTPS call to Stock with this person's cookie jar ---------- */
function upstream(s, method, p, body, kind) {
  var c = conf();
  if (!c.ok)
    return Promise.reject(
      fail('NOT_CONFIGURED', 0, 'Price enquiries are not set up on this quoting server.')
    );
  var headers = { Accept: 'application/json' },
    data = null;
  var jar = Object.keys(s.jar)
    .map(function (k) {
      return k + '=' + s.jar[k];
    })
    .join('; ');
  if (jar) headers.Cookie = jar;
  if (s.gate) headers.Authorization = s.gate;
  if (method !== 'GET' && s.csrf) headers[s.csrf.headerName] = s.csrf.token;
  if (body != null) {
    if (kind === 'form') {
      data = Buffer.from(
        Object.keys(body)
          .map(function (k) {
            return encodeURIComponent(k) + '=' + encodeURIComponent(body[k]);
          })
          .join('&')
      );
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else {
      data = Buffer.from(JSON.stringify(body));
      headers['Content-Type'] = 'application/json';
    }
    headers['Content-Length'] = data.length;
  }
  var opt = {
    hostname: c.url.hostname.replace(/^\[|\]$/g, ''),
    port: c.url.port || 443,
    method: method,
    path: p,
    headers: headers,
    timeout: c.timeout
  };
  if (c.ca) {
    try {
      opt.ca = fs.readFileSync(c.ca);
    } catch (e) {
      return Promise.reject(
        fail('NOT_CONFIGURED', 0, 'The CA file for the Stock connection cannot be read.')
      );
    }
  }
  return new Promise(function (ok, no) {
    var done = false;
    var rq = https.request(opt, function (res) {
      var b = [];
      res.on('data', function (d) {
        b.push(d);
      });
      res.on('end', function () {
        if (done) return;
        done = true;
        [].concat(res.headers['set-cookie'] || []).forEach(function (line) {
          var m = /^\s*([^=;\s]+)=([^;]*)/.exec(line);
          if (!m) return;
          if (m[2] === '' || /max-age=0\b|expires=thu, 01 jan 1970/i.test(line)) delete s.jar[m[1]];
          else s.jar[m[1]] = m[2];
        });
        var st = res.statusCode,
          ct = String(res.headers['content-type'] || ''),
          txt = Buffer.concat(b).toString('utf8'),
          json = null;
        if (/json/i.test(ct)) {
          try {
            json = JSON.parse(txt);
          } catch (e) {
            json = null;
          }
        }
        if (st >= 300 && st < 400)
          return no(fail('REDIRECT', st, 'Stock answered with a redirect; it was not followed.'));
        ok({ status: st, json: json, retryAfter: res.headers['retry-after'] || '' });
      });
    });
    rq.on('timeout', function () {
      if (done) return;
      done = true;
      rq.destroy();
      no(fail('TIMEOUT', 0, 'Stock did not answer in time.'));
    });
    rq.on('error', function (e) {
      if (done) return;
      done = true;
      no(
        fail(
          /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(e.code || '') ? 'TLS' : 'UNREACHABLE',
          0,
          /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(e.code || '')
            ? "Stock's HTTPS certificate could not be verified."
            : 'Stock could not be reached.'
        )
      );
    });
    if (data) rq.write(data);
    rq.end();
  });
}
function needJson(r, what) {
  if (!r.json)
    throw fail(
      'NOT_JSON',
      r.status,
      'Stock did not answer ' + what + ' with data (a sign-in or gateway page?).'
    );
  return r.json;
}
function getCsrf(s) {
  return upstream(s, 'GET', '/auth/csrf').then(function (r) {
    if (r.status === 401 && s.gate) throw fail('GATE', 401, 'The access password was not accepted.');
    var j = needJson(r, 'the form token');
    if (r.status !== 200 || !j.token || !/^[A-Za-z0-9-]{1,64}$/.test(String(j.headerName || '')))
      throw fail('CONTRACT', r.status, 'Stock answered the form token in an unexpected shape.');
    s.csrf = { token: j.token, headerName: j.headerName };
  });
}
/* writes carry the CSRF token; a 403 while still signed in gets ONE fresh token and the same request again */
function write(s, method, p, body) {
  var go = function () {
    return upstream(s, method, p, body, 'json');
  };
  return (s.csrf ? Promise.resolve() : getCsrf(s)).then(go).then(function (r) {
    if (r.status !== 403) return r;
    return getCsrf(s).then(go);
  });
}
function mapError(r, what) {
  var j = r.json || {},
    msg = j.error || j.message || '';
  if (r.status === 401)
    return fail('RECONNECT', 401, 'Your Stock sign-in has ended. Connect your Stock account again.');
  if (r.status === 403) return fail('FORBIDDEN', 403, msg || 'Stock does not allow this for your account.');
  if (r.status === 404) return fail('NOT_FOUND', 404, msg || 'Stock does not show this enquiry to you.');
  if (r.status === 409)
    return fail('CONFLICT', 409, msg || 'Stock already has a different request with this id.');
  if (r.status === 400) return fail('INVALID', 400, msg || 'Stock refused the ' + what + '.');
  if (r.status === 429)
    /* Stock allows 5 sign-ins per account and 30 per address in 15 minutes; every quoter signs in from this server's address */
    return fail('RATE_LIMITED', 429, msg || 'Too many sign-in attempts. Try again later.', {
      retryAfter: r.retryAfter
    });
  if (r.status === 503)
    return fail('UNAVAILABLE', 503, msg || 'Stock price enquiries are unavailable right now.');
  return fail('HTTP_' + r.status, r.status, 'Stock answered ' + r.status + '.');
}

/* ---------- personal sessions (one per browser) ---------- */
function sidOf(req) {
  var m = /(?:^|;\s*)qss=([a-f0-9]{48})/.exec(req.headers.cookie || '');
  return m ? m[1] : '';
}
function sessionOf(req, h) {
  var sid = sidOf(req),
    s = sid && SESS[sid];
  if (!s) return null;
  if (Date.now() - s.at > IDLE_MS || s.did !== h.did(req)) {
    delete SESS[sid];
    return null;
  }
  s.at = Date.now();
  return s;
}
var sweeper = setInterval(function () {
  var now = Date.now();
  Object.keys(SESS).forEach(function (k) {
    if (now - SESS[k].at > IDLE_MS) delete SESS[k];
  });
}, 60000);
if (sweeper.unref) sweeper.unref();

function connect(username, password, accessPassword, did) {
  var c = conf(),
    s = { jar: {}, gate: '', csrf: null, at: Date.now(), did: did };
  if (c.gate) {
    if (!accessPassword)
      return Promise.reject(fail('INVALID', 400, 'Enter your Stock access password as well.'));
    s.gate = 'Basic ' + Buffer.from(String(username) + ':' + String(accessPassword)).toString('base64');
  }
  return getCsrf(s)
    .then(function () {
      return upstream(
        s,
        'POST',
        '/auth/login',
        { username: String(username), password: String(password) },
        'form'
      );
    })
    .then(function (r) {
      if (r.status === 401)
        throw fail('BAD_LOGIN', 401, (r.json && r.json.error) || 'Sign-in unsuccessful. Check your details.');
      if (r.status !== 200) throw mapError(r, 'sign-in');
      needJson(r, 'the sign-in');
      return upstream(s, 'GET', '/auth/session');
    })
    .then(function (r) {
      var j = needJson(r, 'the session check');
      if (r.status !== 200 || !UUID.test(String(j.userId || '')))
        throw fail('CONTRACT', r.status, 'Stock did not confirm the sign-in.');
      var roles = [].concat(j.roles || []).map(String);
      if (
        !roles.some(function (x) {
          return /STOCK_(USER|KEEPER)$/.test(x);
        })
      )
        throw fail('FORBIDDEN', 403, 'This Stock account cannot send price enquiries.');
      s.userId = String(j.userId).toLowerCase();
      s.username = j.username || '';
      s.displayName = j.displayName || j.username || '';
      s.keeper = roles.some(function (x) {
        return /STOCK_KEEPER$/.test(x);
      });
      s.csrf = null; // the token changes at sign-in: fetch a fresh one before the first write
      return getCsrf(s);
    })
    .then(function () {
      var sid = crypto.randomBytes(24).toString('hex');
      s.sid = sid;
      SESS[sid] = s;
      return s;
    });
}
function disconnect(s) {
  delete SESS[s.sid];
  return write(s, 'POST', '/auth/logout', {})
    .catch(function () {})
    .then(function () {
      s.jar = {};
      s.gate = '';
    });
}

/* ---------- durable send log: quote-enquiries.jsonl (append-only, whole lines; a torn last line is ignored) ---------- */
function Store(file) {
  var st = { file: file, mtime: -1, size: -1, rows: [] };
  function load() {
    var s = null;
    try {
      s = fs.statSync(file);
    } catch (e) {
      st.rows = [];
      return;
    }
    if (s.mtimeMs === st.mtime && s.size === st.size) return;
    st.mtime = s.mtimeMs;
    st.size = s.size;
    var txt = fs.readFileSync(file, 'utf8'),
      end = txt.lastIndexOf('\n');
    st.rows = (end < 0 ? '' : txt.slice(0, end))
      .split('\n')
      .filter(Boolean)
      .map(function (l) {
        try {
          return JSON.parse(l);
        } catch (e) {
          return null;
        }
      })
      .filter(Boolean);
  }
  function append(o) {
    o.at = new Date().toISOString();
    var fd = fs.openSync(file, 'a');
    try {
      fs.writeSync(fd, JSON.stringify(o) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return o;
  }
  function byRequest(id) {
    load();
    var r = null;
    st.rows.forEach(function (x) {
      if (x.requestId !== id) return;
      if (x.t === 'prepare') r = { prepare: x, enquiryId: null, lastFail: null };
      else if (r && x.t === 'sent') r.enquiryId = x.enquiryId;
      else if (r && x.t === 'failed') r.lastFail = x;
    });
    return r;
  }
  function forPart(quoteId, partUid) {
    load();
    var ids = [];
    st.rows.forEach(function (x) {
      if (x.t === 'prepare' && x.quoteId === quoteId && x.partUid === partUid && ids.indexOf(x.requestId) < 0)
        ids.push(x.requestId);
    });
    return ids.map(byRequest);
  }
  function byEnquiry(eid) {
    load();
    var req = null;
    st.rows.forEach(function (x) {
      if (x.t === 'sent' && x.enquiryId === eid) req = x.requestId;
    });
    return req ? byRequest(req) : null;
  }
  /* the latest Use this price approval for a reply on a quote part (written only after the reply was read from Stock) */
  function approval(quoteId, partUid, replyId) {
    load();
    var a = null;
    st.rows.forEach(function (x) {
      if (x.t === 'use' && x.quoteId === quoteId && x.partUid === partUid && x.replyId === replyId) a = x;
    });
    return a;
  }
  function usedOn(quoteId, partUid) {
    load();
    return st.rows.filter(function (x) {
      return x.t === 'use' && x.quoteId === quoteId && x.partUid === partUid;
    });
  }
  return {
    append: append,
    byRequest: byRequest,
    forPart: forPart,
    byEnquiry: byEnquiry,
    approval: approval,
    usedOn: usedOn
  };
}

/* ---------- the routes ---------- */
var LOCK = {};
function handles(url) {
  return /^\/api\/quote-stock\/(connection|connect|disconnect|enquiries)(\/|$)/.test(url);
}
function route(req, res, url, q, h) {
  var store = h.store;
  function out(st, o, cookie) {
    if (res.headersSent) return;
    var hd = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
    if (cookie) hd['Set-Cookie'] = cookie;
    res.writeHead(st, hd);
    res.end(JSON.stringify(o));
  }
  function err(e) {
    /* Stock's own 4xx/5xx pass through; our failures to reach it are 502 */
    var st = e.status >= 400 && e.status < 600 ? e.status : 502;
    out(st, { ok: false, code: e.code || 'ERROR', err: e.message, retryAfter: e.retryAfter || undefined });
  }
  if (!h.isQuote(req))
    return out(403, { ok: false, err: 'Price enquiries are sent from the Quote station.' });
  if (req.method === 'POST') {
    /* this server's own write routes: same-origin only (custom header + Origin check); no cross-site use */
    var origin = req.headers.origin;
    if (
      req.headers['x-quote-stock'] !== '1' ||
      (origin && origin.replace(/^https?:\/\//, '') !== String(req.headers.host || ''))
    )
      return out(403, { ok: false, err: 'Refused: not sent from the quote page.' });
  }
  var s = sessionOf(req, h),
    c = conf();
  if (url === '/api/quote-stock/connection' && req.method === 'GET')
    return out(200, {
      ok: true,
      configured: c.ok,
      gate: c.gate,
      connected: !!s,
      user: s ? { userId: s.userId, username: s.username, displayName: s.displayName } : null
    });
  if (url === '/api/quote-stock/connect' && req.method === 'POST')
    return h.readBody(req, res, function (b) {
      if (!c.ok)
        return out(503, {
          ok: false,
          code: 'NOT_CONFIGURED',
          err: 'Price enquiries are not set up on this quoting server.'
        });
      if (!b.username || !b.password)
        return out(400, { ok: false, err: 'Enter your Stock username and password.' });
      connect(b.username, b.password, b.accessPassword, h.did(req)).then(
        function (ns) {
          if (s) delete SESS[s.sid];
          var secure = req.socket && req.socket.encrypted ? '; Secure' : '';
          out(
            200,
            { ok: true, user: { userId: ns.userId, username: ns.username, displayName: ns.displayName } },
            'qss=' + ns.sid + '; Path=/; HttpOnly; SameSite=Strict' + secure
          );
        },
        function (e) {
          err(e);
        }
      );
    });
  if (url === '/api/quote-stock/disconnect' && req.method === 'POST') {
    if (!s) return out(200, { ok: true }, 'qss=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict');
    return disconnect(s).then(function () {
      out(200, { ok: true }, 'qss=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict');
    });
  }
  if (!s && req.method === 'POST')
    return out(401, { ok: false, code: 'CONNECT', err: 'Connect your Stock account first.' });

  /* list the enquiries linked to one quote part; threads are shown only to the person who sent them */
  if (url === '/api/quote-stock/enquiries' && req.method === 'GET') {
    var recs = store.forPart(String(q.quoteId || ''), String(q.partUid || ''));
    var items = recs.map(function (r) {
      var mine = !!s && r.prepare.userId === s.userId;
      return {
        requestId: r.prepare.requestId,
        enquiryId: r.enquiryId,
        /* refused = Stock said no (fix and send a new request); unconfirmed = may or may not have arrived (Retry is safe) */
        state: r.enquiryId
          ? 'sent'
          : r.lastFail && /^(INVALID|CONFLICT|FORBIDDEN)$/.test(r.lastFail.code)
            ? 'refused'
            : 'unconfirmed',
        lastError: r.enquiryId ? null : r.lastFail ? r.lastFail.detail : null,
        sentAt: r.prepare.at,
        owner: r.prepare.username,
        mine: mine,
        request: mine
          ? r.prepare.payload
          : {
              mid: r.prepare.payload.mid,
              materialDescription: r.prepare.payload.materialDescription,
              priceBasis: r.prepare.payload.priceBasis
            },
        enquiry: null
      };
    });
    var todo = items.filter(function (x) {
      return x.mine && x.enquiryId;
    });
    var k = 0;
    function next() {
      if (k >= todo.length) return Promise.resolve();
      var it = todo[k++];
      return upstream(s, 'GET', '/api/stock/price-enquiries/' + it.enquiryId)
        .then(function (r) {
          if (r.status === 200 && r.json && String(r.json.requesterId || '').toLowerCase() === s.userId)
            it.enquiry = r.json;
          else if (r.status === 401) it.error = 'RECONNECT';
          else it.error = mapError(r, 'enquiry').code;
        })
        .catch(function (e) {
          it.error = e.code || 'ERROR';
        })
        .then(next);
    }
    return Promise.all([next(), next(), next()]).then(function () {
      if (
        todo.some(function (x) {
          return x.error === 'RECONNECT';
        })
      )
        delete SESS[s.sid];
      out(200, {
        ok: true,
        connected: !!SESS[(s && s.sid) || ''],
        checkedAt: new Date().toISOString(),
        items: items
      });
    });
  }

  /* send (or safely re-send) a request */
  if (url === '/api/quote-stock/enquiries' && req.method === 'POST')
    return h.readBody(req, res, function (b) {
      var rec = null,
        payload,
        quoteId,
        partUid;
      if (b.retry) {
        rec = store.byRequest(String(b.retry));
        if (!rec || rec.prepare.userId !== s.userId)
          return out(404, { ok: false, err: 'That request is not yours or does not exist.' });
        if (rec.enquiryId)
          return out(200, {
            ok: true,
            state: 'sent',
            requestId: rec.prepare.requestId,
            enquiryId: rec.enquiryId,
            replayed: true
          });
        payload = rec.prepare.payload; /* exactly what was stored before the first attempt */
        quoteId = rec.prepare.quoteId;
        partUid = rec.prepare.partUid;
      } else {
        quoteId = String(b.quoteId || '');
        partUid = String(b.partUid || '');
        var qt = h.quotes()[quoteId],
          part =
            qt &&
            (qt.parts || []).filter(function (p) {
              return p.uid === partUid;
            })[0];
        if (!qt || !part)
          return out(400, { ok: false, err: 'Save first, so the request is linked to this part.' });
        var mid = String(b.mid || '').trim(),
          desc = String(b.materialDescription || '').trim(),
          msg = String(b.message || '').trim(),
          ref = String(b.quoteReference || '').trim();
        if (!mid && !desc)
          return out(400, { ok: false, err: 'Give the MID, or describe the material (grade, shape, size).' });
        if (mid.length > 40 || desc.length > 300 || ref.length > 120)
          return out(400, {
            ok: false,
            err: 'MID up to 40, description up to 300, quote reference up to 120 characters.'
          });
        if (!msg || msg.length > 2000)
          return out(400, { ok: false, err: 'Write the question (up to 2,000 characters).' });
        if (!BASES[b.priceBasis]) return out(400, { ok: false, err: 'Choose the price basis.' });
        /* exactly one target: an MID, or (no MID) a material description; the description stays in the question for context */
        payload = {
          requestId: crypto.randomUUID(),
          mid: mid || null,
          priceBasis: b.priceBasis,
          message: msg,
          quoteReference: ref || null
        };
        if (!mid) payload.materialDescription = desc;
        store.append({
          t: 'prepare',
          requestId: payload.requestId,
          userId: s.userId,
          username: s.username,
          station: h.devName(req),
          quoteId: quoteId,
          partUid: partUid,
          payload: payload
        });
      }
      var rid = payload.requestId;
      if (LOCK[rid])
        return out(409, {
          ok: false,
          code: 'BUSY',
          err: 'This request is already being sent.',
          requestId: rid
        });
      LOCK[rid] = 1;
      write(s, 'POST', '/api/stock/price-enquiries', payload)
        .then(function (r) {
          if (r.status === 200 && r.json && UUID.test(String(r.json.id || ''))) {
            store.append({
              t: 'sent',
              requestId: rid,
              enquiryId: String(r.json.id).toLowerCase(),
              quoteId: quoteId,
              partUid: partUid
            });
            return out(200, {
              ok: true,
              state: 'sent',
              requestId: rid,
              enquiryId: r.json.id,
              enquiry: r.json
            });
          }
          var e =
            r.status === 200
              ? fail('NOT_JSON', 200, 'Stock did not confirm the request.')
              : mapError(r, 'request');
          store.append({ t: 'failed', requestId: rid, code: e.code, detail: e.message });
          if (e.code === 'RECONNECT') delete SESS[s.sid];
          if (e.code === 'UNAVAILABLE' || e.code === 'NOT_JSON')
            return out(202, {
              ok: false,
              state: 'unconfirmed',
              requestId: rid,
              code: e.code,
              err: e.message + ' Retry sends the same request; Stock will not duplicate it.'
            });
          err(Object.assign(e, { message: e.message }));
        })
        .catch(function (e) {
          /* timeout / connection lost: Stock may or may not have it. Same request id on retry = no duplicate. */
          store.append({ t: 'failed', requestId: rid, code: e.code || 'ERROR', detail: e.message });
          out(202, {
            ok: false,
            state: 'unconfirmed',
            requestId: rid,
            code: e.code,
            err:
              'Delivery not confirmed (' +
              e.message +
              '). Retry sends the same request; Stock will not duplicate it.'
          });
        })
        .then(function () {
          delete LOCK[rid];
        });
    });

  var m = /^\/api\/quote-stock\/enquiries\/([0-9a-fA-F-]{36})\/(read|use)$/.exec(url);
  if (m && req.method === 'POST')
    return h.readBody(req, res, function (b) {
      var eid = m[1].toLowerCase(),
        link = store.byEnquiry(eid);
      if (!link || link.prepare.userId !== s.userId)
        return out(404, { ok: false, err: 'That enquiry is not one of yours on this quote.' });
      if (!UUID.test(String(b.replyId || ''))) return out(400, { ok: false, err: 'Which reply?' });
      if (m[2] === 'read')
        return write(s, 'POST', '/api/stock/price-enquiries/' + eid + '/read', { replyId: b.replyId })
          .then(function (r) {
            if (r.status === 200) return out(200, { ok: true, enquiry: r.json });
            throw mapError(r, 'read receipt');
          })
          .catch(err);
      /* Use this price: the reply is read from Stock now (never taken from the browser) and recorded as an approval;
         the page puts the landed cost on the part and saves the draft, and that save is checked against this approval */
      var qt = h.quotes()[link.prepare.quoteId],
        part =
          qt &&
          (qt.parts || []).filter(function (p) {
            return p.uid === link.prepare.partUid;
          })[0];
      if (!qt || !part) return out(404, { ok: false, err: 'That quote part is no longer saved.' });
      if ((qt.status || 'draft') !== 'draft')
        return out(409, {
          ok: false,
          code: 'NOT_DRAFT',
          err: 'This quote is no longer a draft. Move it back to draft first.'
        });
      upstream(s, 'GET', '/api/stock/price-enquiries/' + eid)
        .then(function (r) {
          if (r.status !== 200 || !r.json) throw mapError(r, 'enquiry');
          if (String(r.json.requesterId || '').toLowerCase() !== s.userId)
            throw fail('NOT_FOUND', 404, 'That enquiry is not yours.');
          var rp = (r.json.replies || []).filter(function (x) {
            return String(x.id).toLowerCase() === String(b.replyId).toLowerCase();
          })[0];
          if (!rp) throw fail('NOT_FOUND', 404, 'That reply is not on this enquiry.');
          if (rp.validUntil && String(rp.validUntil) < todaySA() && !b.acceptExpired)
            throw fail(
              'EXPIRED',
              409,
              'This price was valid until ' + rp.validUntil + '. Confirm to use it anyway.'
            );
          var L = landedFromReply(r.json, rp, h.rates(), qt, !!b.acceptExpired);
          store.append({
            t: 'use',
            requestId: link.prepare.requestId,
            enquiryId: eid,
            replyId: L.reply.replyId,
            userId: s.userId,
            username: s.username,
            station: h.devName(req),
            quoteId: link.prepare.quoteId,
            partUid: link.prepare.partUid,
            landed: L
          });
          out(200, { ok: true, quoteId: link.prepare.quoteId, partUid: link.prepare.partUid, landed: L });
        })
        .catch(err);
    });
  out(404, { ok: false, err: 'Unknown enquiry route.' });
}

/* the reply -> the part's landed cost. Markup is applied ONCE, by the material rule, on top of this cost. */
function landedFromReply(enquiry, rp, rates, quote, acceptExpired) {
  var basis = BASES[rp.priceBasis];
  if (!basis) throw fail('INVALID', 400, 'The reply has an unknown price basis.');
  if (!/^\d+(\.\d+)?$/.test(String(rp.unitPrice)))
    throw fail('INVALID', 400, 'The reply has no usable price.');
  var cur = String(rp.currency || 'ZAR').toUpperCase(),
    fx = null;
  if (cur !== 'ZAR') {
    var r =
      quote && quote.ccy === cur && +quote.fxRate > 0
        ? { v: String(quote.fxRate), src: 'quote rate' }
        : rates && rates.rates && +rates.rates[cur] > 0
          ? { v: String(rates.rates[cur]), src: rates.src || 'rates.json' }
          : null;
    if (!r) throw fail('NO_RATE', 409, 'There is no exchange rate for ' + cur + ' yet.');
    fx = {
      currency: cur,
      zarPerUnit: r.v,
      direction: 'rand per 1 ' + cur,
      source: r.src,
      ratesAt: (rates && rates.at) || ''
    };
  }
  return {
    unitCost: String(rp.unitPrice),
    currency: cur,
    basis: basis,
    source: 'BRADLEY_REPLY',
    reason: 'Bradley reply #' + rp.sequence + ' (' + String(rp.createdAt || '').slice(0, 10) + ')',
    fx: fx,
    acceptedExpired: !!acceptExpired,
    reply: {
      enquiryId: String(enquiry.id).toLowerCase(),
      replyId: String(rp.id).toLowerCase(),
      sequence: rp.sequence,
      unitPrice: String(rp.unitPrice),
      currency: cur,
      priceBasis: rp.priceBasis,
      validUntil: rp.validUntil || null,
      createdAt: rp.createdAt,
      by: rp.actorName || '',
      note: rp.message || ''
    }
  };
}
function todaySA() {
  return new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10); /* South Africa: UTC+2 all year */
}
/* On every quote save: a "Bradley reply" landed cost must be unchanged from the saved version, or match an approval
   recorded by Use this price for this quote, part and reply. Reply details and the rate snapshot are always taken from
   the server's copy. Anything else (typed, copied to a new quote) becomes a quote-specific override, as typing would. */
function guardSave(rec, prev, store) {
  var old = {};
  ((prev && prev.parts) || []).forEach(function (p) {
    if (p && p.uid) old[p.uid] = p;
  });
  function same(a, b) {
    return (
      !!a &&
      !!b &&
      String(a.unitCost) === String(b.unitCost) &&
      a.basis === b.basis &&
      a.currency === b.currency
    );
  }
  (rec.parts || []).forEach(function (p) {
    var L = p && p.material && p.material.landed;
    if (!L) return;
    if (L.source === 'BRADLEY_REPLY') {
      var rid = String((L.reply && L.reply.replyId) || '').toLowerCase(),
        O = old[p.uid] && old[p.uid].material && old[p.uid].material.landed,
        T = null;
      if (O && O.source === 'BRADLEY_REPLY' && O.reply && O.reply.replyId === rid && same(O, L)) T = O;
      else {
        var A = store && rid && rec.id ? store.approval(rec.id, p.uid, rid) : null;
        /* a quote line pulled from the part library keeps the library part's uid: its approval was made on that part */
        if (!A && store && rid && p.lib && /^P-\d+$/.test(String(p.lib.id || '')))
          A = store.approval(String(p.lib.id), p.uid, rid);
        if (A && same(A.landed, L)) T = A.landed;
      }
      if (T) {
        L.fx = T.fx || null;
        L.reply = T.reply;
        L.acceptedExpired = !!T.acceptedExpired;
        L.reason = T.reason;
        return;
      }
      L.source = 'MANUAL_OVERRIDE';
      L.reason = L.reason || 'Price taken from an earlier Bradley reply';
    }
    /* reply details and the rate snapshot only ever come from Use this price */
    delete L.reply;
    delete L.fx;
    delete L.acceptedExpired;
  });
}

module.exports = {
  handles: handles,
  route: route,
  Store: Store,
  landedFromReply: landedFromReply,
  guardSave: guardSave,
  todaySA: todaySA,
  _sessions: SESS
};
