/* spec.js: reads the expected size and tolerance of a ballooned dimension from its drawing text, and checks a measured value against it.
   The SAME file runs in the browser (QC tablet, report) and on the server (which re-checks every value, so a wrong tick on a tablet can never pass a bad part).
   parseSpec(text, gen) -> {kind:'num', nom, lo, hi, dec, src:'text'|'limits'|'general'} or {kind:'manual', why}
   gen = general tolerance class for sizes without a tolerance: 'm' (ISO 2768-m, default), 'f', 'c', or 'none' (then the dimension is checked by hand).
   Fits (H7, g6 ...), GD&T frames, threads and notes cannot be worked out from text: they are 'manual' (QC ticks OK / NOK). */
(function (root) {
  var G = {
    /* ISO 2768-1 linear limits, +/- mm, by nominal range: 0.5-3, 3-6, 6-30, 30-120, 120-400, 400-1000, 1000-2000 */
    f: [0.05, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5],
    m: [0.1, 0.1, 0.2, 0.3, 0.5, 0.8, 1.2],
    c: [0.2, 0.3, 0.5, 0.8, 1.2, 2, 3]
  };
  var EDGE = {
    f: [0.2, 0.5, 1],
    m: [0.2, 0.5, 1],
    c: [0.4, 1, 2]
  }; /* radii and chamfers: 0.5-3, 3-6, over 6 */
  var BR = [3, 6, 30, 120, 400, 1000, 2000];
  function dec(s) {
    var m = /\.(\d+)/.exec(s);
    return m ? m[1].length : 0;
  }
  function rnd(x, d) {
    var f = Math.pow(10, Math.min(6, d + 1));
    return Math.round(x * f) / f;
  }
  function general(nom, gen, edge) {
    /* a number as the class = the drawing's own flat +/- general tolerance (e.g. "UNQUOTED TOLERANCES: DIMENSIONS ±0.1") */
    if (/^\d*\.?\d+$/.test(String(gen || ''))) return parseFloat(gen);
    if (!gen || gen === 'none' || !G[gen]) return null;
    if (edge) return EDGE[gen][nom <= 3 ? 0 : nom <= 6 ? 1 : 2];
    if (nom < 0.5) return null;
    for (var i = 0; i < BR.length; i++) if (nom <= BR[i]) return G[gen][i];
    return null;
  }
  /* ISO 286 fits: size bands (over x, up to and incl y), IT grades 5-11 in micrometres, fundamental deviations of f and g */
  var FB = [3, 6, 10, 18, 30, 50, 80, 120, 180, 250, 315, 400, 500];
  var IT = {
    5: [4, 5, 6, 8, 9, 11, 13, 15, 18, 20, 23, 25, 27],
    6: [6, 8, 9, 11, 13, 16, 19, 22, 25, 29, 32, 36, 40],
    7: [10, 12, 15, 18, 21, 25, 30, 35, 40, 46, 52, 57, 63],
    8: [14, 18, 22, 27, 33, 39, 46, 54, 63, 72, 81, 89, 97],
    9: [25, 30, 36, 43, 52, 62, 74, 87, 100, 115, 130, 140, 155],
    10: [40, 48, 58, 70, 84, 100, 120, 140, 160, 185, 210, 230, 250],
    11: [60, 75, 90, 110, 130, 160, 190, 220, 250, 290, 320, 360, 400]
  };
  var FD = {
    g: [2, 4, 5, 6, 7, 9, 10, 12, 14, 15, 17, 18, 20],
    f: [6, 10, 13, 16, 20, 25, 30, 36, 43, 50, 56, 62, 68]
  };
  function fitSpec(t) {
    var s = t
        .replace(/,/g, '.')
        .replace(/[⌀Øø∅]/g, '')
        .replace(/^\s*\d+\s*[xX×]\s*/, ''),
      m = /(\d+\.?\d*)\s*(JS|js|[HhGgFf])\s*(\d{1,2})\b/.exec(s);
    if (!m) return null;
    var nom = parseFloat(m[1]),
      L = m[2],
      g = parseInt(m[3], 10);
    if (!(nom > 0 && nom <= 500) || !IT[g]) return null;
    var i = 0;
    while (nom > FB[i]) i++;
    var T = IT[g][i] / 1000,
      l = L.toLowerCase(),
      hole = L.charAt(0) === L.charAt(0).toUpperCase(),
      dev = null;
    if (l === 'h') dev = hole ? [0, T] : [-T, 0];
    else if (l === 'js') dev = [-T / 2, T / 2];
    else if (FD[l]) {
      var d = FD[l][i] / 1000;
      dev = hole ? [d, d + T] : [-d - T, -d];
    }
    if (!dev) return null;
    var dd = 3;
    return {
      kind: 'num',
      nom: nom,
      lo: rnd(nom + dev[0], dd),
      hi: rnd(nom + dev[1], dd),
      dec: dd,
      src: 'fit',
      fit: L + g
    };
  }
  function parseSpec(txt, gen) {
    var raw = String(txt == null ? '' : txt),
      t = raw.replace(/\s+/g, ' ').trim();
    if (!t) return { kind: 'manual', why: 'no text' };
    if (/[⏤⏥○◎⌖⌭⌓⏊∥⟂∠↗⌯]/.test(t)) return { kind: 'manual', why: 'geometric tolerance' };
    if (
      /^(M|MJ|UN[CFJ]?|G|R[cp]|NPT|BSP|Tr)\s*\d/i.test(t.replace(/^\d+\s*[xX×]\s*/, '')) &&
      !/^R\s*\d/i.test(t)
    )
      return { kind: 'manual', why: 'thread' };
    /* stacked limit dimensions as the drawing prints them ("173.40 173.36", "205.670 205.641 h6 205.67", "12 X Ø5 H7 5.012 5.000"): two sizes with the same number of decimals, almost the same value.
       The two ARE the limits, so they win over a fit code or the general tolerance. */
    var lpn = (t.replace(/,/g, '.').match(/(?:^|[^\dA-Za-z.])(\d+\.\d+)(?=$|[^\d.])/g) || []).map(
        function (x) {
          return x.replace(/^[^\d]/, '');
        }
      ),
      lp = null;
    for (var li = 0; li < lpn.length && !lp; li++)
      for (var lj = li + 1; lj < lpn.length && !lp; lj++) {
        var la = parseFloat(lpn[li]),
          lb = parseFloat(lpn[lj]);
        if (dec(lpn[li]) === dec(lpn[lj]) && la !== lb && Math.abs(la - lb) <= 0.02 * Math.max(la, lb))
          lp = { hi: Math.max(la, lb), lo: Math.min(la, lb), d: dec(lpn[li]) };
      }
    if (lp)
      return {
        kind: 'num',
        nom: rnd((lp.hi + lp.lo) / 2, lp.d),
        lo: lp.lo,
        hi: lp.hi,
        dec: lp.d,
        src: 'limits'
      };
    if (
      /\b[A-Za-z]{1,2}\d{1,2}\b/.test(t.replace(/\b[MR]\d+(\.\d+)?\b/g, '')) &&
      /\b(?:JS|js)\d{1,2}\b|\b[HhGgFfJjKkMmNnPpRrSsTtUu][5-9]\b|\b[HhGgFfJjKkMmNnPpRrSsTtUu]1[0-1]\b/.test(t)
    ) {
      var ft = fitSpec(t);
      return (
        ft || { kind: 'manual', why: 'fit' }
      ); /* H, h, JS, G, g, F, f in grades 5 to 11 are worked out (ISO 286); other fits are ticked by hand */
    }
    /* a drawing NOTE (e.g. "2. ALL UNSPECIFIED RADII AND CHAMFERS TO BE 0.2 MAX"): the note number and the words are not a size.
       "<number> MAX" in it is a maximum to measure; any other note is ticked by hand. */
    var isNote = /^\d+\s*[.)]\s+(?=[A-Za-z])/.test(t) || (t.match(/[A-Za-z]{3,}/g) || []).length >= 3;
    if (isNote) {
      var mxn = /(\d*\.?\d+)\s*(?:MM\s*)?(?:MAX|MAXIMUM)\b/i.exec(t.replace(/,/g, '.'));
      if (mxn) {
        var mv = parseFloat(mxn[1]);
        return { kind: 'num', nom: mv, lo: 0, hi: mv, dec: Math.max(1, dec(mxn[1])), src: 'text', max: true };
      }
      return { kind: 'manual', why: 'note' };
    }
    t = t
      .replace(/,/g, '.')
      .replace(/[⌀Øø∅]/g, 'Ø')
      .replace(/\+\s*\/\s*-|\+-|±/g, '±')
      .replace(/−|–|—/g, '-');
    t = t.replace(/^\d+\s*[xX×]\s*/, '').replace(/\b\d+\s*[xX×]\s*(?=Ø|\d)/, ''); /* "4x" before the size */
    var ra = /^R[az]\s*(\d+\.?\d*)/i.exec(t);
    if (ra) {
      var rv = parseFloat(ra[1]);
      return { kind: 'num', nom: rv, lo: 0, hi: rv, dec: Math.max(1, dec(ra[1])), src: 'text', max: true };
    }
    var edge = /^(R|C)\s*\d/i.test(t) && !/^Ø/.test(t),
      ang = /°/.test(t);
    var m = /(\d+\.?\d*|\.\d+)/.exec(t.replace(/^[^\d.]*/, ''));
    if (!m) return { kind: 'manual', why: 'no number' };
    var nomS = m[1],
      nom = parseFloat(nomS),
      d = dec(nomS),
      after = t.slice(t.indexOf(nomS) + nomS.length).replace(/^\s*\u00B0/, ''),
      r;
    /* +/- symmetric */
    r = /^\s*±\s*(\d+\.?\d*|\.\d+)/.exec(after);
    if (r) {
      var tol = parseFloat(r[1]);
      return {
        kind: 'num',
        nom: nom,
        lo: rnd(nom - tol, Math.max(d, dec(r[1]))),
        hi: rnd(nom + tol, Math.max(d, dec(r[1]))),
        dec: Math.max(d, dec(r[1])),
        src: 'text'
      };
    }
    /* +a / -b in any order, "0" allowed ("+0.05 0", "0 -0.02", "+0.05/-0.02", "+0.1/0") */
    var up = /^\s*\+\s*(\d*\.?\d+)\s*[\/ ]?\s*(?:(-)\s*(\d*\.?\d+)|(0))?/.exec(after),
      dn = /^\s*-\s*(\d*\.?\d+)\s*[\/ ]?\s*(?:(\+)\s*(\d*\.?\d+)|(0))?/.exec(after),
      zu = /^\s*0\s*[\/ ]\s*-\s*(\d*\.?\d+)/.exec(after),
      zp = /^\s*0\s*[\/ ]\s*\+\s*(\d*\.?\d+)/.exec(after);
    var a = null,
      b = null;
    if (up) {
      a = parseFloat(up[1]);
      b = up[3] != null ? parseFloat(up[3]) : 0;
    } else if (dn) {
      b = parseFloat(dn[1]);
      a = dn[3] != null ? parseFloat(dn[3]) : 0;
    } else if (zu) {
      a = 0;
      b = parseFloat(zu[1]);
    } else if (zp) {
      b = 0;
      a = parseFloat(zp[1]);
    }
    if (a != null) {
      var dd = Math.max(d, dec(String(up ? up[1] : dn ? dn[1] : zu ? zu[1] : zp[1])));
      return { kind: 'num', nom: nom, lo: rnd(nom - b, dd), hi: rnd(nom + a, dd), dec: dd, src: 'text' };
    }
    /* "0.2 MAX" / "R0.5 MAX": a maximum, from zero up to the size */
    if (/^\s*(?:MM\s*)?(?:MAX|MAXIMUM)\b/i.test(after))
      return { kind: 'num', nom: nom, lo: 0, hi: nom, dec: Math.max(1, d), src: 'text', max: true };
    /* limit dimensions: "10.05 / 9.95" or "10.05 - 9.95" */
    r = /^\s*[\/-]\s*(\d+\.?\d*|\.\d+)\s*$/.exec(after);
    if (r) {
      var o = parseFloat(r[1]);
      if (Math.abs(o - nom) < nom * 0.2 + 1) {
        var hi = Math.max(nom, o),
          lo = Math.min(nom, o);
        return {
          kind: 'num',
          nom: rnd((hi + lo) / 2, Math.max(d, dec(r[1]))),
          lo: lo,
          hi: hi,
          dec: Math.max(d, dec(r[1])),
          src: 'limits'
        };
      }
    }
    /* no tolerance written: the general tolerance of the drawing */
    if (ang) return { kind: 'manual', why: 'angle without tolerance' };
    var g = general(nom, gen === undefined ? 'm' : gen, edge);
    if (g == null)
      return { kind: 'manual', why: gen === 'none' ? 'no general tolerance' : 'size out of range' };
    return {
      kind: 'num',
      nom: nom,
      lo: rnd(nom - g, Math.max(d, 2)),
      hi: rnd(nom + g, Math.max(d, 2)),
      dec: Math.max(d, 2),
      src: 'general',
      gt: g
    };
  }
  function num(v) {
    if (v == null) return NaN;
    var s = String(v).replace(/,/g, '.').replace(/\s+/g, '');
    if (!/^-?(\d+\.?\d*|\.\d+)$/.test(s)) return NaN;
    return parseFloat(s);
  }
  /* measured value against the spec: true / false (null = no value). Rounds to the spec's decimals so 10.0200000001 does not fail. */
  function check(spec, val) {
    var x = num(val);
    if (!spec || spec.kind !== 'num' || isNaN(x)) return null;
    var e = Math.pow(10, -(spec.dec + 3));
    return x >= spec.lo - e && x <= spec.hi + e;
  }
  /* does this balloon belong on a measurement list? (notes, finish callouts and plain text do not) */
  function measurable(txt, kind) {
    if (kind === 'note' || kind === 'finish') return false;
    var s = parseSpec(txt, 'm');
    if (s.kind === 'num') return true;
    return (
      s.why === 'geometric tolerance' ||
      s.why === 'fit' ||
      s.why === 'thread' ||
      s.why === 'angle without tolerance'
    );
  }
  var API = { parseSpec: parseSpec, check: check, num: num, measurable: measurable };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.Spec = API;
})(typeof window !== 'undefined' ? window : this);
