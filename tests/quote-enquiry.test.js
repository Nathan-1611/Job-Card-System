/* PRICE ENQUIRIES FROM QUOTING (stage Q2): the quoter's own Stock sign-in, durable request ids, replies beside the part,
   Use this price, markup applied once, and the copy-and-paste fallback left in place.
   Stock is a FAKE HTTPS server here (a throw-away self-signed certificate made with openssl for 127.0.0.1; TLS verification
   stays on and is given that certificate). It follows Stock's contracts: form login with a session-bound CSRF token that
   rotates at sign-in, owner-only enquiry detail, idempotent request ids (same id + same details = same enquiry, changed
   details = 409). All accounts and prices are fictional. A mocked Stock is not proof of the real one: that exchange is run
   separately against an isolated Stock runtime. */
'use strict';
var test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  os = require('os'),
  path = require('path'),
  https = require('https'),
  crypto = require('crypto'),
  cp = require('child_process'),
  vm = require('vm'),
  H = require('./helpers');

var HAS_SSL = cp.spawnSync('openssl', ['version']).status === 0;
var PIECE = '44444444-4444-4444-8444-444444444444',
  ACCOUNTS = {
    'fic-viktor': {
      pass: 'fictional-pass-viktor',
      id: 'aaaaaaaa-0000-4000-8000-000000000001',
      name: 'Fictional Viktor',
      roles: ['STOCK_USER']
    },
    'fic-other': {
      pass: 'fictional-pass-other',
      id: 'aaaaaaaa-0000-4000-8000-000000000002',
      name: 'Fictional Other',
      roles: ['STOCK_USER']
    },
    'fic-bradley': {
      pass: 'fictional-pass-bradley',
      id: 'aaaaaaaa-0000-4000-8000-000000000003',
      name: 'Fictional Bradley',
      roles: ['STOCK_KEEPER']
    }
  };

function makeCert(dir) {
  var key = path.join(dir, 'stock.key'),
    crt = path.join(dir, 'stock.crt');
  var r = cp.spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      crt,
      '-days',
      '1',
      '-subj',
      '/CN=fictional-stock.test',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost'
    ],
    { encoding: 'utf8' }
  );
  if (r.status !== 0) throw new Error('openssl failed: ' + r.stderr);
  return { key: fs.readFileSync(key), cert: fs.readFileSync(crt), certFile: crt };
}

/* ---------- the fake Stock ---------- */
function fakeStock(tls) {
  var S = { sessions: {}, enquiries: {}, byRequest: {}, calls: [], delayNextCreate: 0, gate: null };
  function cookieOf(req) {
    var m = /(?:^|;\s*)STOCKSESSION=([^;]+)/.exec(req.headers.cookie || '');
    return m ? m[1] : '';
  }
  function newSession(res, user) {
    var id = crypto.randomBytes(12).toString('hex');
    S.sessions[id] = { user: user || null, csrf: crypto.randomBytes(12).toString('hex') };
    res.setHeader('Set-Cookie', 'STOCKSESSION=' + id + '; Path=/; Secure; HttpOnly; SameSite=Strict');
    return S.sessions[id];
  }
  function json(res, st, o) {
    res.writeHead(st, { 'content-type': 'application/json' });
    res.end(o == null ? '' : JSON.stringify(o));
  }
  function detail(e, viewer) {
    var latest = e.replies[e.replies.length - 1] || null;
    return Object.assign({}, e.rec, {
      latestReply: latest,
      status: latest ? 'ANSWERED' : 'WAITING',
      unreadReply: viewer === e.rec.requesterId && !!latest && latest.sequence > e.readSeq,
      replies: e.replies.slice()
    });
  }
  var srv = https.createServer({ key: tls.key, cert: tls.cert }, function (req, res) {
    var body = '';
    req.on('data', function (c) {
      body += c;
    });
    req.on('end', function () {
      var u = new URL(req.url, 'https://x'),
        p = u.pathname;
      S.calls.push({
        method: req.method,
        path: p,
        apiKey: req.headers['x-stock-api-key'] || null,
        auth: req.headers.authorization || null
      });
      if (S.gate && req.headers.authorization !== 'Basic ' + Buffer.from(S.gate).toString('base64'))
        return json(res, 401, { error: 'gate' });
      var sid = cookieOf(req),
        sess = S.sessions[sid];
      var csrfOk = sess && req.headers['x-xsrf-token'] === sess.csrf;
      if (req.method === 'GET' && p === '/auth/csrf') {
        if (!sess) sess = newSession(res, null);
        return json(res, 200, { token: sess.csrf, headerName: 'X-XSRF-TOKEN' });
      }
      if (req.method === 'POST' && p === '/auth/login') {
        if (!csrfOk)
          return json(res, 403, {
            error: 'This action is not permitted, or your form has expired. Reload and try again.'
          });
        var f = new URLSearchParams(body),
          a = ACCOUNTS[f.get('username')];
        if (!a || a.pass !== f.get('password'))
          return json(res, 401, { error: 'Sign-in unsuccessful. Check your details or contact support.' });
        delete S.sessions[sid]; /* session fixation protection: new id and a new token */
        newSession(res, f.get('username'));
        return json(res, 200, { ok: true });
      }
      var user = sess && sess.user && ACCOUNTS[sess.user];
      if (req.method === 'GET' && p === '/auth/session') {
        if (!user) return json(res, 401, { error: 'Please sign in.' });
        return json(res, 200, {
          userId: user.id,
          username: sess.user,
          email: null,
          displayName: user.name,
          roles: user.roles,
          mode: 'test'
        });
      }
      if (!user) return json(res, 401, { error: 'Please sign in.' });
      if (req.method === 'POST' && !csrfOk)
        return json(res, 403, {
          error: 'This action is not permitted, or your form has expired. Reload and try again.'
        });
      if (req.method === 'POST' && p === '/auth/logout') {
        delete S.sessions[sid];
        return json(res, 204, null);
      }
      var keeper = user.roles.indexOf('STOCK_KEEPER') >= 0;
      if (req.method === 'POST' && p === '/api/stock/price-enquiries') {
        var b = JSON.parse(body || '{}'),
          mid = b.mid ? String(b.mid).trim() : null,
          desc = b.materialDescription ? String(b.materialDescription).trim() : null;
        if (!b.requestId)
          return json(res, 400, { error: 'A request ID is required. Try again from the enquiry form.' });
        if (!mid && !desc)
          return json(res, 400, {
            error: 'Choose an existing MID or describe the material you need a price for.'
          });
        if (mid && desc)
          return json(res, 400, { error: 'Use either an existing MID or a material description, not both.' });
        if (['PER_GRAM', 'PER_MM', 'PER_METRE'].indexOf(b.priceBasis) < 0)
          return json(res, 400, { error: 'Choose price per gram, per millimetre or per metre.' });
        if (!b.message) return json(res, 400, { error: 'Your enquiry is required.' });
        var fp = JSON.stringify([
            user.id,
            b.requestId,
            mid,
            desc,
            b.priceBasis,
            b.message,
            b.quoteReference || null
          ]),
          prior = S.byRequest[b.requestId],
          e;
        if (prior) {
          if (prior.fp !== fp)
            return json(res, 409, {
              error: 'This request was already used for different details. Start a new submission.'
            });
          e = S.enquiries[prior.id];
        } else {
          if (mid && mid !== 'M-100') return json(res, 400, { error: 'Choose an MID from current stock.' });
          var id = crypto.randomUUID();
          e = S.enquiries[id] = {
            rec: {
              id: id,
              requesterId: user.id,
              requesterName: user.name,
              pieceId: mid ? PIECE : null,
              mid: mid,
              materialDescription: mid ? 'Fictional 6082 round bar' : desc,
              priceBasis: b.priceBasis,
              message: b.message,
              quoteReference: b.quoteReference || null,
              createdAt: new Date().toISOString()
            },
            replies: [],
            readSeq: 0
          };
          S.byRequest[b.requestId] = { fp: fp, id: id };
        }
        var d = S.delayNextCreate;
        S.delayNextCreate = 0;
        /* a delayed answer AFTER the enquiry is stored: what a lost response looks like to the caller */
        return setTimeout(function () {
          if (!res.destroyed) json(res, 200, detail(e, user.id));
        }, d);
      }
      var m = /^\/api\/stock\/price-enquiries\/([0-9a-f-]{36})(\/read)?$/.exec(p),
        en = m && S.enquiries[m[1]];
      if (m && (!en || (!keeper && en.rec.requesterId !== user.id)))
        return json(res, 404, { error: 'Price enquiry not found.' });
      if (m && req.method === 'GET' && !m[2]) return json(res, 200, detail(en, user.id));
      if (m && req.method === 'POST' && m[2]) {
        if (en.rec.requesterId !== user.id) return json(res, 404, { error: 'Price enquiry not found.' });
        var rr = en.replies.filter(function (x) {
          return x.id === JSON.parse(body || '{}').replyId;
        })[0];
        if (!rr) return json(res, 404, { error: 'Price enquiry not found.' });
        en.readSeq = Math.max(en.readSeq, rr.sequence);
        return json(res, 200, detail(en, user.id));
      }
      json(res, 404, { error: 'not found' });
    });
  });
  S.reply = function (eid, r) {
    /* Bradley answering in Stock-System */
    var e = S.enquiries[eid],
      rp = Object.assign(
        {
          id: crypto.randomUUID(),
          sequence: e.replies.length + 1,
          actorId: ACCOUNTS['fic-bradley'].id,
          actorName: 'Fictional Bradley',
          currency: 'ZAR',
          message: null,
          validUntil: null,
          createdAt: new Date().toISOString()
        },
        r
      );
    e.replies.push(rp);
    return rp;
  };
  S.creates = function () {
    return Object.keys(S.enquiries).length;
  };
  S.listen = function () {
    return new Promise(function (ok) {
      srv.listen(0, '127.0.0.1', function () {
        ok(srv.address().port);
      });
    });
  };
  S.close = function () {
    srv.closeAllConnections && srv.closeAllConnections();
    return new Promise(function (ok) {
      srv.close(ok);
    });
  };
  return S;
}

/* ---------- a browser with its own cookie jar ---------- */
function browser(app) {
  var jar = {};
  function hdr(extra) {
    var c = Object.keys(jar)
      .map(function (k) {
        return k + '=' + jar[k];
      })
      .join('; ');
    return Object.assign(c ? { Cookie: c } : {}, extra || {});
  }
  function keep(r) {
    [].concat(r.headers['set-cookie'] || []).forEach(function (l) {
      var m = /^([^=]+)=([^;]*)/.exec(l);
      if (m) {
        if (m[2] === '' || /Max-Age=0/i.test(l)) delete jar[m[1]];
        else jar[m[1]] = m[2];
      }
    });
    return r;
  }
  return {
    jar: jar,
    get: function (u) {
      return app.get(u, hdr()).then(keep);
    },
    post: function (u, b, extra) {
      return app.post(u, b, hdr(Object.assign({ 'x-quote-stock': '1' }, extra || {}))).then(keep);
    }
  };
}
var QUOTE = {
  cust: 'Fictional Customer (Pty) Ltd',
  status: 'draft',
  ccy: 'USD',
  fxRate: 18.5,
  fxBuf: 0,
  margin: 20,
  parts: [
    {
      uid: 'qp-fic-a',
      pn: 'FIC-001',
      qtys: [10],
      material: {
        v: 1,
        mode: 'stock',
        piece: { id: PIECE, mid: 'M-100', onHand: { amount: '2000', unit: 'MM' }, available: true },
        recorded: { unitCost: '0.12', currency: 'ZAR', basis: 'MM', costStatus: 'RECORDED' },
        landed: { unitCost: '0.12', currency: 'ZAR', basis: 'MM', source: 'STOCK_RECORDED', reason: '' },
        required: { amount: '100', unit: 'MM' },
        markupPct: '20',
        zeroConfirmed: false
      }
    },
    {
      uid: 'qp-fic-b',
      pn: 'FIC-002',
      qtys: [5],
      material: {
        v: 1,
        mode: 'stock',
        piece: null,
        recorded: null,
        landed: { unitCost: '', currency: 'ZAR', basis: 'MM', source: '', reason: '' },
        required: { amount: '250', unit: 'MM' },
        markupPct: '10',
        zeroConfirmed: false
      }
    }
  ]
};
function partOf(app, id, uid) {
  var last = null;
  app.lines('quotes.jsonl').forEach(function (l) {
    var j = JSON.parse(l);
    if (j.id === id) last = j;
  });
  return last.parts.filter(function (p) {
    return p.uid === uid;
  })[0];
}
function lastQuote(app, id) {
  var last = null;
  app.lines('quotes.jsonl').forEach(function (l) {
    var j = JSON.parse(l);
    if (j.id === id) last = j;
  });
  return last;
}

test(
  'price enquiries: the full exchange with fictional accounts against an HTTPS Stock',
  { skip: !HAS_SSL && 'openssl is not installed' },
  async function (t) {
    var tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jcs-tls-')),
      tls = makeCert(tmp),
      stock = fakeStock(tls),
      sport = await stock.listen(),
      env = {
        STOCK_SESSION_BASE: 'https://127.0.0.1:' + sport,
        STOCK_SESSION_CA_FILE: tls.certFile,
        STOCK_SESSION_TIMEOUT_MS: '2000'
      },
      app = await H.start({ env: env }),
      viktor = browser(app),
      other = browser(app),
      qid,
      eidA,
      eidB,
      replyA,
      replyB;
    t.after(async function () {
      await app.clean();
      await stock.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await t.test(
      'sign-in: own account, password used once, nothing of Stock reaches the browser',
      async function () {
        var c = await viktor.get('/api/quote-stock/connection');
        assert.equal(c.json.configured, true);
        assert.equal(c.json.connected, false);
        var noHeader = await app.post('/api/quote-stock/connect', { username: 'fic-viktor', password: 'x' });
        assert.equal(noHeader.status, 403, 'writes need the quote page header');
        var crossSite = await viktor.post(
          '/api/quote-stock/connect',
          { username: 'fic-viktor', password: 'x' },
          { Origin: 'http://evil.example' }
        );
        assert.equal(crossSite.status, 403, 'another site cannot use these routes');
        var bad = await viktor.post('/api/quote-stock/connect', {
          username: 'fic-viktor',
          password: 'wrong'
        });
        assert.equal(bad.status, 401);
        assert.equal(bad.json.code, 'BAD_LOGIN');
        assert.equal(viktor.jar.qss, undefined);
        var ok = await viktor.post('/api/quote-stock/connect', {
          username: 'fic-viktor',
          password: ACCOUNTS['fic-viktor'].pass
        });
        assert.equal(ok.status, 200, ok.text);
        assert.equal(ok.json.user.displayName, 'Fictional Viktor');
        assert.match(
          String(ok.headers['set-cookie']),
          /qss=[a-f0-9]{48}; Path=\/; HttpOnly; SameSite=Strict/
        );
        assert.doesNotMatch(ok.text + JSON.stringify(ok.headers), /STOCKSESSION|XSRF|fictional-pass/);
        var o = await other.post('/api/quote-stock/connect', {
          username: 'fic-other',
          password: ACCOUNTS['fic-other'].pass
        });
        assert.equal(o.status, 200);
      }
    );

    await t.test(
      'a request needs the saved quote and part; sent with an MID and without one',
      async function () {
        var early = await viktor.post('/api/quote-stock/enquiries', {
          quoteId: 'Q-1999-0001',
          partUid: 'qp-fic-a',
          mid: 'M-100',
          priceBasis: 'PER_MM',
          message: 'Price?'
        });
        assert.equal(early.status, 400);
        var sv = await app.post('/api/quote-save', QUOTE);
        assert.equal(sv.status, 200, sv.text);
        qid = sv.json.id;
        var a = await viktor.post('/api/quote-stock/enquiries', {
          quoteId: qid,
          partUid: 'qp-fic-a',
          mid: 'M-100',
          materialDescription: 'Fictional 6082 round bar, OD 12',
          priceBasis: 'PER_MM',
          quoteReference: qid + ' / part 1 (FIC-001)',
          message: 'Please confirm a price for 1,000 mm of Fictional 6082 round bar (MID M-100).'
        });
        assert.equal(a.status, 200, a.text);
        assert.equal(a.json.state, 'sent');
        eidA = a.json.enquiryId;
        var e = stock.enquiries[eidA].rec;
        assert.equal(e.mid, 'M-100');
        assert.equal(e.requesterId, ACCOUNTS['fic-viktor'].id, "sent in Viktor's own name");
        assert.equal(e.quoteReference, qid + ' / part 1 (FIC-001)');
        var b = await viktor.post('/api/quote-stock/enquiries', {
          quoteId: qid,
          partUid: 'qp-fic-b',
          mid: '',
          materialDescription: 'Fictional 4140 hex 30 AF',
          priceBasis: 'PER_METRE',
          message: 'Price per metre for 1.25 m of fictional 4140 hex?'
        });
        assert.equal(b.status, 200, b.text);
        eidB = b.json.enquiryId;
        assert.equal(stock.enquiries[eidB].rec.mid, null);
        assert.equal(stock.enquiries[eidB].rec.materialDescription, 'Fictional 4140 hex 30 AF');
        assert.equal(stock.creates(), 2);
        var refused = await viktor.post('/api/quote-stock/enquiries', {
          quoteId: qid,
          partUid: 'qp-fic-a',
          mid: 'M-999',
          priceBasis: 'PER_MM',
          message: 'Price?'
        });
        assert.equal(refused.status, 400, 'Stock refuses an MID that is not one current piece');
        assert.equal(stock.creates(), 2);
        var log = app.lines('quote-enquiries.jsonl').map(JSON.parse);
        assert.ok(
          log.filter((x) => x.t === 'prepare').length === 3 && log.filter((x) => x.t === 'sent').length === 2
        );
      }
    );

    await t.test(
      'a lost answer, then Retry: one enquiry, also after the quoting server restarts',
      async function () {
        var before = stock.creates();
        stock.delayNextCreate = 2600; /* Stock stores it, but its answer comes after quoting has given up */
        var lost = await viktor.post('/api/quote-stock/enquiries', {
          quoteId: qid,
          partUid: 'qp-fic-a',
          mid: 'M-100',
          priceBasis: 'PER_MM',
          message: 'Second question: price for 2,000 mm?'
        });
        assert.equal(lost.status, 202, lost.text);
        assert.equal(lost.json.state, 'unconfirmed');
        assert.equal(stock.creates(), before + 1, 'Stock did store it');
        var list = await viktor.get('/api/quote-stock/enquiries?quoteId=' + qid + '&partUid=qp-fic-a');
        var unconf = list.json.items.filter((x) => x.state === 'unconfirmed');
        assert.equal(unconf.length, 1);
        var again = await viktor.post('/api/quote-stock/enquiries', { retry: lost.json.requestId });
        assert.equal(again.status, 200, again.text);
        assert.equal(stock.creates(), before + 1, 'the retry did not make a second enquiry');
        var same = await viktor.post('/api/quote-stock/enquiries', { retry: lost.json.requestId });
        assert.equal(same.json.replayed, true);
        assert.equal(same.json.enquiryId, again.json.enquiryId);

        stock.delayNextCreate = 2600;
        var lost2 = await viktor.post('/api/quote-stock/enquiries', {
          quoteId: qid,
          partUid: 'qp-fic-b',
          materialDescription: 'Fictional 4140 hex 30 AF',
          priceBasis: 'PER_METRE',
          message: 'Third question: 3 m?'
        });
        assert.equal(lost2.status, 202);
        app = await app.restart();
        viktor = browser(app); /* the quoting restart ends every Stock sign-in */
        var gone = await viktor.post('/api/quote-stock/enquiries', { retry: lost2.json.requestId });
        assert.equal(gone.status, 401);
        await viktor.post('/api/quote-stock/connect', {
          username: 'fic-viktor',
          password: ACCOUNTS['fic-viktor'].pass
        });
        var after = await viktor.post('/api/quote-stock/enquiries', { retry: lost2.json.requestId });
        assert.equal(after.status, 200, after.text);
        assert.equal(stock.creates(), before + 2, 'one enquiry for each request, retries included');
        other = browser(app);
        await other.post('/api/quote-stock/connect', {
          username: 'fic-other',
          password: ACCOUNTS['fic-other'].pass
        });
        var notYours = await other.post('/api/quote-stock/enquiries', { retry: lost2.json.requestId });
        assert.equal(notYours.status, 404, 'only the sender can retry');
      }
    );

    await t.test(
      'Bradley answers in Stock; the reply shows beside its own part, only to the sender',
      async function () {
        replyA = stock.reply(eidA, {
          unitPrice: '0.15',
          currency: 'ZAR',
          priceBasis: 'PER_MM',
          validUntil: '2099-12-31',
          message: 'Fictional supplier price, cut to length.'
        });
        replyB = stock.reply(eidB, {
          unitPrice: '12.5',
          currency: 'USD',
          priceBasis: 'PER_METRE',
          validUntil: '2020-01-31'
        });
        var la = await viktor.get('/api/quote-stock/enquiries?quoteId=' + qid + '&partUid=qp-fic-a');
        assert.equal(la.status, 200);
        var itA = la.json.items.filter((x) => x.enquiryId === eidA)[0];
        assert.equal(itA.mine, true);
        assert.equal(itA.enquiry.replies[0].unitPrice, '0.15');
        assert.equal(itA.enquiry.unreadReply, true);
        assert.ok(
          !la.json.items.some((x) => x.enquiryId === eidB),
          "part B's request is not listed on part A"
        );
        var lb = await viktor.get('/api/quote-stock/enquiries?quoteId=' + qid + '&partUid=qp-fic-b');
        assert.ok(lb.json.items.some((x) => x.enquiryId === eidB));
        var seen = await other.get('/api/quote-stock/enquiries?quoteId=' + qid + '&partUid=qp-fic-a');
        var itO = seen.json.items.filter((x) => x.enquiryId === eidA)[0];
        assert.equal(itO.mine, false);
        assert.equal(itO.enquiry, null, "another quoter does not see Viktor's replies");
        assert.equal(itO.request.message, undefined);
        var rd = await viktor.post('/api/quote-stock/enquiries/' + eidA + '/read', { replyId: replyA.id });
        assert.equal(rd.status, 200);
        assert.equal(stock.enquiries[eidA].readSeq, 1, 'Stock has the read receipt');
      }
    );

    await t.test(
      'Use this price: server-checked, saved with reference, currency, unit and validity; markup applied once',
      async function () {
        var notOwner = await other.post('/api/quote-stock/enquiries/' + eidA + '/use', {
          replyId: replyA.id
        });
        assert.equal(notOwner.status, 404);
        var use = await viktor.post('/api/quote-stock/enquiries/' + eidA + '/use', { replyId: replyA.id });
        assert.equal(use.status, 200, use.text);
        var L = use.json.landed;
        assert.equal(L.source, 'BRADLEY_REPLY');
        assert.equal(L.unitCost, '0.15');
        assert.equal(L.basis, 'MM');
        assert.equal(L.reply.replyId, replyA.id);
        assert.equal(L.reply.enquiryId, eidA);
        assert.equal(L.reply.currency, 'ZAR');
        assert.equal(L.reply.priceBasis, 'PER_MM');
        assert.equal(L.reply.validUntil, '2099-12-31');
        /* the page puts it on the part and saves the draft */
        var rec = lastQuote(app, qid);
        rec.parts[0].material.landed = L;
        rec.base = rec.saved;
        var sv = await app.post('/api/quote-save', rec);
        assert.equal(sv.status, 200, sv.text);
        var pa = partOf(app, qid, 'qp-fic-a'),
          m = pa.material;
        assert.equal(m.landed.source, 'BRADLEY_REPLY');
        assert.equal(m.landed.reply.replyId, replyA.id);
        assert.equal(m.landed.reply.validUntil, '2099-12-31');
        assert.equal(m.computed.costPerPart, '15.0000000000', '100 mm x R0.15');
        assert.equal(m.computed.sellingPerPart, '18.0000000000', 'material markup 20% added once');
        assert.equal(m.computed.perQty[0].selling, '180.00');
        assert.ok(m.landed.changedAt);
      }
    );

    await t.test(
      'an expired reply needs an explicit yes; a foreign price keeps its rate snapshot',
      async function () {
        var no = await viktor.post('/api/quote-stock/enquiries/' + eidB + '/use', { replyId: replyB.id });
        assert.equal(no.status, 409);
        assert.equal(no.json.code, 'EXPIRED');
        var yes = await viktor.post('/api/quote-stock/enquiries/' + eidB + '/use', {
          replyId: replyB.id,
          acceptExpired: true
        });
        assert.equal(yes.status, 200, yes.text);
        var L = yes.json.landed;
        assert.equal(L.basis, 'M');
        assert.equal(L.currency, 'USD');
        assert.deepEqual([L.fx.zarPerUnit, L.fx.source], ['18.5', 'quote rate']);
        assert.equal(L.acceptedExpired, true);
        var rec = lastQuote(app, qid);
        rec.parts[1].material.landed = L;
        rec.base = rec.saved;
        rec.fxRate = 19.9; /* a later change of the quote's rate does not move a used price */
        assert.equal((await app.post('/api/quote-save', rec)).status, 200);
        var m = partOf(app, qid, 'qp-fic-b').material;
        assert.equal(m.landed.fx.zarPerUnit, '18.5');
        /* 250 mm x (USD 12.5 / 1000 per mm) x R18.5 = R57.8125; +10% = R63.59375 */
        assert.equal(m.computed.costPerPart, '57.8125000000');
        assert.equal(m.computed.sellingPerPart, '63.5937500000');
      }
    );

    await t.test('a browser cannot type a "Bradley reply" price', async function () {
      var rec = lastQuote(app, qid);
      rec.parts[0].material.landed.unitCost = '0.01'; /* tampered, same reply id */
      rec.parts[1].material.landed = {
        unitCost: '0.02',
        currency: 'ZAR',
        basis: 'MM',
        source: 'BRADLEY_REPLY',
        reason: 'x',
        reply: { replyId: crypto.randomUUID(), validUntil: '2099-01-01' },
        fx: { currency: 'ZAR', zarPerUnit: '99' }
      };
      rec.base = rec.saved;
      var sv = await app.post('/api/quote-save', rec);
      assert.equal(sv.status, 200);
      [0, 1].forEach(function (k) {
        var L = lastQuote(app, qid).parts[k].material.landed;
        assert.equal(L.source, 'MANUAL_OVERRIDE', "shown as a quote-specific cost, not as Bradley's");
        assert.equal(L.reply, undefined);
        assert.equal(L.fx, undefined);
      });
    });

    await t.test(
      'only drafts take a price; signing out ends sending; Stock ending the session is noticed',
      async function () {
        var rec = lastQuote(app, qid);
        rec.status = 'sent';
        rec.base = rec.saved;
        assert.equal((await app.post('/api/quote-save', rec)).status, 200);
        var nd = await viktor.post('/api/quote-stock/enquiries/' + eidA + '/use', { replyId: replyA.id });
        assert.equal(nd.status, 409);
        assert.equal(nd.json.code, 'NOT_DRAFT');
        Object.keys(stock.sessions).forEach(function (k) {
          delete stock.sessions[k]; /* Stock restarted or the session timed out */
        });
        var l = await viktor.get('/api/quote-stock/enquiries?quoteId=' + qid + '&partUid=qp-fic-a');
        assert.equal(l.json.connected, false);
        await viktor.post('/api/quote-stock/connect', {
          username: 'fic-viktor',
          password: ACCOUNTS['fic-viktor'].pass
        });
        var out = await viktor.post('/api/quote-stock/disconnect', {});
        assert.equal(out.status, 200);
        assert.equal((await viktor.get('/api/quote-stock/connection')).json.connected, false);
        var s2 = await viktor.post('/api/quote-stock/enquiries', {
          quoteId: qid,
          partUid: 'qp-fic-a',
          mid: 'M-100',
          priceBasis: 'PER_MM',
          message: 'x'
        });
        assert.equal(s2.status, 401);
      }
    );

    await t.test('no inventory key, no stored password, backups include the request log', async function () {
      assert.ok(stock.calls.length > 10);
      assert.ok(
        stock.calls.every((c) => c.apiKey === null),
        'the read-only inventory key is never sent with personal calls'
      );
      var files = [];
      (function walk(d) {
        fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
          var f = path.join(d, e.name);
          if (e.isDirectory()) walk(f);
          else if (/\.(jsonl|json|log|txt)$/.test(e.name)) files.push(f);
        });
      })(app.dir);
      files.forEach(function (f) {
        assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /fictional-pass/, f + ' must not hold a password');
      });
      assert.match(fs.readFileSync(path.join(H.ROOT, 'server.js'), 'utf8'), /quote-enquiries-' \+ day/);
    });
  }
);

test(
  'price enquiries: HTTPS only, certificate checked, off when not set up',
  { skip: !HAS_SSL && 'openssl is not installed' },
  async function (t) {
    var tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jcs-tls-')),
      tls = makeCert(tmp),
      stock = fakeStock(tls),
      sport = await stock.listen();
    var plain = await H.start({ env: { STOCK_SESSION_BASE: 'http://127.0.0.1:' + sport } }),
      noCa = await H.start({ env: { STOCK_SESSION_BASE: 'https://127.0.0.1:' + sport } }),
      none = await H.start({});
    t.after(async function () {
      await plain.clean();
      await noCa.clean();
      await none.clean();
      await stock.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    var b1 = browser(plain);
    assert.equal(
      (await b1.get('/api/quote-stock/connection')).json.configured,
      false,
      'plain HTTP is refused'
    );
    assert.equal(
      (await b1.post('/api/quote-stock/connect', { username: 'fic-viktor', password: 'p' })).status,
      503
    );
    var b2 = browser(noCa);
    var r = await b2.post('/api/quote-stock/connect', {
      username: 'fic-viktor',
      password: ACCOUNTS['fic-viktor'].pass
    });
    assert.equal(r.json.code, 'TLS', 'an unknown certificate is not accepted');
    assert.equal(stock.calls.filter((c) => c.path === '/auth/login').length, 0, 'no password was sent');
    var b3 = browser(none);
    assert.equal((await b3.get('/api/quote-stock/connection')).json.configured, false);
  }
);

test('quote page: a used reply prices with its saved rate; the copy fallback and Send are both there', function () {
  var src = fs.readFileSync(path.join(H.ROOT, 'quote-one.html'), 'utf8'),
    ctx = {};
  vm.runInNewContext(src.slice(src.indexOf('/* PURE:BEGIN'), src.indexOf('/* PURE:END */')), ctx);
  ctx.M = [];
  ctx.HTC = [];
  ctx.FXR = { USD: 30 };
  ctx.Q = ctx.blankQuote();
  var p = ctx.blankPart({ pn: 'FIC', qtys: '1' });
  p.material.landed = {
    unitCost: '12.5',
    currency: 'USD',
    basis: 'M',
    source: 'BRADLEY_REPLY',
    fx: { currency: 'USD', zarPerUnit: '18.5' }
  };
  p.material.required = { amount: '250', unit: 'MM' };
  p.material.markupPct = '10';
  var sm = ctx.stockMat(p);
  assert.ok(Math.abs(sm.cost - 57.8125) < 1e-9, "the snapshot rate 18.5 is used, not today's 30");
  assert.ok(Math.abs(sm.selling - 63.59375) < 1e-9);
  assert.match(src, /data-act="enqcopy">Copy the request</);
  assert.match(src, /data-act="eqsend">Send to Bradley</);
  assert.match(src, /'x-quote-stock': '1'/);
});

test('quote page: the material sum reads as one checkable line (our cost x amount = cost, + markup = selling)', function () {
  var src = fs.readFileSync(path.join(H.ROOT, 'quote-one.html'), 'utf8'),
    cut = function (from, to) {
      var a = src.indexOf(from),
        b = src.indexOf(to, a);
      assert.ok(a > 0 && b > a, 'found ' + from);
      return src.slice(a, b);
    },
    ctx = {};
  vm.runInNewContext(
    src.slice(src.indexOf('/* PURE:BEGIN'), src.indexOf('/* PURE:END */')) +
      cut('function esc(s)', 'function qMoney(') +
      cut('function unitTxt(u)', 'function qtyTxt(') +
      cut('function sumLine(p, sm)', 'function refreshStock('),
    ctx
  );
  ctx.M = [];
  ctx.HTC = [];
  ctx.FXR = { USD: 30 };
  ctx.Q = ctx.blankQuote();
  var line = function (p) {
    return ctx
      .sumLine(p, ctx.stockMat(p))
      .replace(/<[^>]+>/g, '')
      .replace(/&times;/g, 'x')
      .replace(/&rarr;/g, '->')
      .replace(/[  ]/g, ' ');
  };
  /* Stock recorded cost in rand per mm */
  var p = ctx.blankPart({ pn: 'FIC', qtys: '1' });
  p.material.landed = { unitCost: '0.150000', currency: 'ZAR', basis: 'MM', source: 'STOCK_RECORDED' };
  p.material.required = { amount: '100', unit: 'MM' };
  p.material.markupPct = '20';
  assert.equal(
    line(p),
    'Per part: R 0,15 per mm (Stock recorded cost) x 100 mm = R 15,00 cost -> + 20% markup = R 18,00 selling'
  );
  /* Bradley's reply in dollars per metre, priced with its saved rate, amount typed in mm */
  p.material.landed = {
    unitCost: '12.5',
    currency: 'USD',
    basis: 'M',
    source: 'BRADLEY_REPLY',
    reply: { sequence: 2 },
    fx: { currency: 'USD', zarPerUnit: '18.5' }
  };
  p.material.required = { amount: '250', unit: 'MM' };
  p.material.markupPct = '10';
  assert.equal(
    line(p),
    "Per part: USD 12,50 per m (Bradley's reply #2) at R 18,50 per USD = R 231,25 per m x 0,25 m (250 mm) = R 57,81 cost -> + 10% markup = R 63,59 selling"
  );
  /* what is missing is said in words */
  p.material.markupPct = '';
  assert.match(line(p), /= R 57,81 cost -> enter the material markup %$/);
  p.material.required = { amount: '', unit: 'MM' };
  assert.equal(line(p), 'Enter how much material one part uses.');
  p.material.landed = { unitCost: '', currency: 'ZAR', basis: 'MM', source: '' };
  assert.equal(line(p), 'Enter our cost per mm, or ask Bradley with Request Price.');
  /* the panel labels follow the sum */
  assert.match(src, /'<label class="f"><span>Our cost per ' \+/);
  assert.match(src, /<span>Material per part<\/span>/);
  assert.doesNotMatch(src, /<span>Landed cost<\/span>/);
});
