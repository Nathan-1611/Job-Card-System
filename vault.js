/* File vault + manifest. Zero dependencies.
   Every drawing, ballooned drawing, BOM, STL model, machining video, customer model and quote drawing is kept ONCE, named by its SHA-256 hash, in vault/ab/abcdef...,
   and described in vault/manifest.jsonl (append-only: one line per file/part link). Part history lists the files of a part from the manifest.
   The files in uploads/, models/ and videos/ keep working exactly as before: the vault is a permanent, de-duplicated, verifiable copy (a hard link where the drive allows it, so
   it takes no extra space; otherwise a copy). A sweep adds anything new, so no upload code had to change.
     var V = require('./vault')({ dir: '/path/to/vault' });
     V.sweep(sources, resolve, done)   sources = [{ dir, kind, deep }]; resolve(path) -> { pn, rev, pcc, op, name, by, at } or null
     V.list(pn, rev)  V.path(hash)  V.verify(done)  V.stats()                                                                                    */
var fs = require('fs'),
  path = require('path'),
  crypto = require('crypto');
module.exports = function (opt) {
  var DIR = opt.dir,
    MAN = path.join(DIR, 'manifest.jsonl'),
    SEEN = path.join(DIR, 'seen.json'),
    seen = {},
    IDX = { m: -1, files: {}, links: [] };
  try {
    seen = JSON.parse(fs.readFileSync(SEEN, 'utf8'));
  } catch (e) {
    seen = {};
  }
  function hp(h) {
    return path.join(DIR, h.slice(0, 2), h);
  }
  function load() {
    // the manifest, re-read when it changes
    var st;
    try {
      st = fs.statSync(MAN);
    } catch (e) {
      IDX = { m: 0, files: {}, links: [] };
      return IDX;
    }
    if (st.mtimeMs === IDX.m) return IDX;
    var files = {},
      links = [];
    fs.readFileSync(MAN, 'utf8')
      .split('\n')
      .forEach(function (l) {
        if (!l) return;
        try {
          var j = JSON.parse(l);
          if (j.t === 'file') files[j.hash] = j;
          else if (j.t === 'link') links.push(j);
        } catch (e) {}
      });
    IDX = { m: st.mtimeMs, files: files, links: links };
    return IDX;
  }
  function hashFile(f, cb) {
    var h = crypto.createHash('sha256'),
      s = fs.createReadStream(f),
      n = 0;
    s.on('data', function (c) {
      h.update(c);
      n += c.length;
    });
    s.on('error', function (e) {
      cb(e);
    });
    s.on('end', function () {
      cb(null, h.digest('hex'), n);
    });
  }
  function put(f, meta, cb) {
    // store one file; cb(err, {hash, isNew})
    hashFile(f, function (er, hash, size) {
      if (er) return cb(er);
      var dst = hp(hash),
        isNew = false;
      try {
        if (!fs.existsSync(dst)) {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          try {
            fs.linkSync(f, dst);
          } catch (e) {
            fs.copyFileSync(f, dst + '.tmp');
            fs.renameSync(dst + '.tmp', dst);
          }
          isNew = true;
        }
        var ix = load(),
          lines = '';
        if (!ix.files[hash]) {
          lines +=
            JSON.stringify({
              t: 'file',
              hash: hash,
              size: size,
              ext: path.extname(meta.name || f).toLowerCase(),
              first: Date.now()
            }) + '\n';
          ix.files[hash] = { hash: hash };
        }
        var k = [
          hash,
          meta.kind || '',
          meta.pn || '',
          meta.rev || '',
          meta.pcc || '',
          meta.op == null ? '' : meta.op,
          meta.name || ''
        ].join('|');
        if (
          !ix.links.some(function (x) {
            return x.k === k;
          })
        ) {
          var L = {
            t: 'link',
            k: k,
            hash: hash,
            kind: meta.kind || '',
            pn: meta.pn || '',
            rev: meta.rev || '',
            pcc: meta.pcc || '',
            op: meta.op == null ? '' : meta.op,
            name: meta.name || path.basename(f),
            by: meta.by || '',
            at: meta.at || Date.now(),
            size: size
          };
          lines += JSON.stringify(L) + '\n';
          ix.links.push(L);
        }
        if (lines) {
          fs.mkdirSync(DIR, { recursive: true });
          fs.appendFileSync(MAN, lines);
          IDX.m = -1;
        }
      } catch (e) {
        return cb(e);
      }
      cb(null, { hash: hash, isNew: isNew, size: size });
    });
  }
  function walk(dir, deep, out) {
    var L;
    try {
      L = fs.readdirSync(dir);
    } catch (e) {
      return out;
    }
    L.forEach(function (n) {
      var p = path.join(dir, n),
        st;
      try {
        st = fs.statSync(p);
      } catch (e) {
        return;
      }
      if (st.isDirectory()) {
        if (deep && n !== '_delivered' && n !== 'quote-models') walk(p, deep, out);
      } else if (!/\.part$|\.tmp$|\.replaced-|\.original-|\.name$|\.json$|\.jpg$/i.test(n))
        out.push({ p: p, size: st.size, m: st.mtimeMs });
    });
    return out;
  }
  function sweep(sources, resolve, done) {
    // one file at a time (hashing is streamed), so the tablets are never starved
    var todo = [];
    sources.forEach(function (s) {
      walk(s.dir, s.deep, []).forEach(function (f) {
        f.kind = s.kind;
        var sg = f.size + ':' + f.m;
        if (seen[f.p] !== sg) {
          f.sg = sg;
          todo.push(f);
        }
      });
    });
    var added = 0,
      linked = 0,
      bad = 0,
      i = 0;
    (function next() {
      if (i >= todo.length) {
        if (todo.length) {
          try {
            fs.mkdirSync(DIR, { recursive: true });
            fs.writeFileSync(SEEN, JSON.stringify(seen));
          } catch (e) {}
        }
        return done && done({ looked: todo.length, added: added, linked: linked, bad: bad });
      }
      var f = todo[i++],
        meta = null;
      try {
        meta = resolve(f.p, f.kind) || {};
      } catch (e) {
        meta = {};
      }
      meta.kind = meta.kind || f.kind;
      meta.name = meta.name || path.basename(f.p);
      meta.at = meta.at || f.m;
      put(f.p, meta, function (er, r) {
        if (er) bad++;
        else {
          seen[f.p] = f.sg;
          if (r.isNew) added++;
          else linked++;
        }
        setImmediate(next);
      });
    })();
  }
  function list(pn, rev) {
    // files of a part (any revision when rev is empty), newest first, one row per file+kind+revision
    var ix = load(),
      kp = String(pn || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, ''),
      kr = String(rev || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '');
    return ix.links
      .filter(function (l) {
        return (
          String(l.pn)
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '') === kp &&
          (!kr ||
            String(l.rev)
              .toUpperCase()
              .replace(/[^A-Z0-9]/g, '') === kr)
        );
      })
      .sort(function (a, b) {
        return b.at - a.at;
      });
  }
  function find(hash) {
    var ix = load();
    return /^[a-f0-9]{64}$/.test(hash) && ix.files[hash] && fs.existsSync(hp(hash)) ? hp(hash) : '';
  }
  function verify(done) {
    // re-hash every stored file: reports damaged ones (run monthly; it reads everything)
    var ix = load(),
      hs = Object.keys(ix.files),
      i = 0,
      bad = [],
      missing = [];
    (function next() {
      if (i >= hs.length) return done({ files: hs.length, damaged: bad, missing: missing });
      var h = hs[i++],
        f = hp(h);
      if (!fs.existsSync(f)) {
        missing.push(h);
        return setImmediate(next);
      }
      hashFile(f, function (er, x) {
        if (er || x !== h) bad.push(h);
        setImmediate(next);
      });
    })();
  }
  function stats() {
    var ix = load(),
      sz = 0;
    Object.keys(ix.files).forEach(function (h) {
      sz += ix.files[h].size || 0;
    });
    return { files: Object.keys(ix.files).length, links: ix.links.length, bytes: sz, dir: DIR };
  }
  return {
    put: put,
    sweep: sweep,
    list: list,
    find: find,
    verify: verify,
    stats: stats,
    manifest: MAN,
    dir: DIR
  };
};
