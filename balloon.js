/* Drawing ballooning engine (runs in the browser on the Monitor PC; no outside service).
   1. pdf.js gives, per page, the filled outline paths (CAD "text" is almost always outlines), the stroked line work and any real text.
   2. Outline glyphs are grouped into dimension texts; stroked boxes around them make boxed dimensions and GD&T frames.
   3. Title block, border zone letters, view titles and company text are left alone; real-text notes are read as text.
   4. A balloon is placed in the clearest white space next to each characteristic and the PDF is rewritten with pdf-lib as vector, named <name>_FO.pdf.
   Balloon.run(bytes, pdfjs, PDFLib, progress) -> Promise<{bytes, count, pages}> */
(function () {
  'use strict';
  var B = (window.Balloon = {});

  /* ---------- 1. read one page ---------- */
  function mul(a, b) {
    return [
      a[0] * b[0] + a[2] * b[1],
      a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3],
      a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4],
      a[1] * b[4] + a[3] * b[5] + a[5]
    ];
  }
  function ap(m, x, y) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  }

  B.read = function (L, page) {
    var vp = page.getViewport({ scale: 1 }),
      O = L.OPS,
      out = { W: vp.width, H: vp.height, vp: vp, glyphs: [], segs: [], text: [] };
    return page
      .getOperatorList()
      .then(function (ol) {
        var V = vp.transform,
          ctm = V.slice(),
          st = [],
          fnA = ol.fnArray,
          arA = ol.argsArray;
        var FILL = {},
          STROKE = {};
        [O.fill, O.eoFill, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke].forEach(
          function (o) {
            if (o != null) FILL[o] = 1;
          }
        );
        [
          O.stroke,
          O.closeStroke,
          O.fillStroke,
          O.eoFillStroke,
          O.closeFillStroke,
          O.closeEOFillStroke
        ].forEach(function (o) {
          if (o != null) STROKE[o] = 1;
        });
        for (var i = 0; i < fnA.length; i++) {
          var f = fnA[i],
            a = arA[i];
          if (f === O.save) st.push(ctm.slice());
          else if (f === O.restore) {
            if (st.length) ctm = st.pop();
          } else if (f === O.transform) ctm = mul(ctm, a);
          else if (f === O.constructPath) {
            var op = a[0],
              d = a[1] && a[1][0];
            if (!d) continue;
            var isF = FILL[op],
              isS = STROKE[op];
            if (!isF && !isS) continue;
            var pts = [],
              n = d.length,
              k = 0,
              sub = [],
              minx = 1e9,
              miny = 1e9,
              maxx = -1e9,
              maxy = -1e9,
              segs = [],
              cur = null,
              start = null,
              nl = 0,
              nc = 0;
            var pend = 0;
            function Q0(p) {
              if (p[0] < minx) minx = p[0];
              if (p[0] > maxx) maxx = p[0];
              if (p[1] < miny) miny = p[1];
              if (p[1] > maxy) maxy = p[1];
            }
            function P(x, y) {
              var p = ap(ctm, x, y);
              if (p[0] < minx) minx = p[0];
              if (p[0] > maxx) maxx = p[0];
              if (p[1] < miny) miny = p[1];
              if (p[1] > maxy) maxy = p[1];
              return p;
            }
            while (k < n) {
              var c = d[k++];
              if (c === 0) {
                cur = ap(ctm, d[k], d[k + 1]);
                pend = 1;
                k += 2;
                start = cur;
              } /* a move-to only counts once something is drawn from it: CAD exports leave a stray move-to at 0,0 after every glyph, which used to stretch each character to the sheet corner */ else if (
                c === 1
              ) {
                if (pend) {
                  Q0(cur);
                  pend = 0;
                }
                var q = P(d[k], d[k + 1]);
                k += 2;
                segs.push([cur[0], cur[1], q[0], q[1]]);
                cur = q;
                nl++;
              } else if (c === 2) {
                if (pend) {
                  Q0(cur);
                  pend = 0;
                }
                P(d[k], d[k + 1]);
                P(d[k + 2], d[k + 3]);
                var q2 = P(d[k + 4], d[k + 5]);
                k += 6;
                segs.push([cur[0], cur[1], q2[0], q2[1], 1]);
                cur = q2;
                nc++;
              } else if (c === 3) {
                if (pend) {
                  Q0(cur);
                  pend = 0;
                }
                P(d[k], d[k + 1]);
                var q3 = P(d[k + 2], d[k + 3]);
                k += 4;
                segs.push([cur[0], cur[1], q3[0], q3[1], 1]);
                cur = q3;
                nc++;
              } else if (c === 4) {
                if (cur && start && (cur[0] !== start[0] || cur[1] !== start[1]))
                  segs.push([cur[0], cur[1], start[0], start[1]]);
                cur = start;
              } else break;
            }
            if (minx > 1e8) continue;
            if (isS)
              segs.forEach(function (s) {
                out.segs.push(s);
              });
            if (isF && !isS) {
              var tw = maxx - minx,
                th = maxy - miny;
              if (nc === 0 && nl <= 5 && Math.min(tw, th) < 0.9 && Math.max(tw, th) > 1.2) {
                if (tw > th) out.segs.push([minx, (miny + maxy) / 2, maxx, (miny + maxy) / 2]);
                else out.segs.push([(minx + maxx) / 2, miny, (minx + maxx) / 2, maxy]);
              } else out.glyphs.push({ x0: minx, y0: miny, x1: maxx, y1: maxy, nl: nl, nc: nc });
            }
          }
        }
        return page.getTextContent();
      })
      .then(function (tc) {
        tc.items.forEach(function (t) {
          if (!t.str || !t.str.trim()) return;
          var m = mul(vp.transform, t.transform),
            x = m[4],
            y = m[5],
            sz = Math.hypot(m[2], m[3]) || Math.abs(t.height) || 6,
            w = t.width || sz * t.str.length * 0.5,
            ang = Math.atan2(m[1], m[0]);
          var dx = Math.cos(ang) * w,
            dy = Math.sin(ang) * w,
            nx = Math.sin(ang) * sz * 0.74,
            ny = -Math.cos(ang) * sz * 0.74;
          var xs = [x, x + dx, x + nx, x + dx + nx],
            ys = [y, y + dy, y + ny, y + dy + ny];
          out.text.push({
            s: t.str,
            x0: Math.min.apply(0, xs),
            x1: Math.max.apply(0, xs),
            y0: Math.min.apply(0, ys),
            y1: Math.max.apply(0, ys),
            sz: sz,
            ang: ang
          });
        });
        return out;
      });
  };

  /* ---------- 2. group ---------- */
  function gap(a, b) {
    var gx = Math.max(0, Math.max(a.x0 - b.x1, b.x0 - a.x1)),
      gy = Math.max(0, Math.max(a.y0 - b.y1, b.y0 - a.y1));
    return [gx, gy];
  }
  function ext(g) {
    return Math.max(g.x1 - g.x0, g.y1 - g.y0);
  }
  function inside(a, b, m) {
    m = m || 0;
    return a.x0 >= b.x0 - m && a.x1 <= b.x1 + m && a.y0 >= b.y0 - m && a.y1 <= b.y1 + m;
  }
  function cover(a, b) {
    var w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0),
      h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    if (w <= 0 || h <= 0) return 0;
    return (w * h) / Math.max(1e-6, (a.x1 - a.x0) * (a.y1 - a.y0));
  }

  B.group = function (pg) {
    var W = pg.W,
      H = pg.H;
    var gl = pg.glyphs.filter(function (g) {
      var e = ext(g),
        w = g.x1 - g.x0,
        h = g.y1 - g.y0;
      if (e < 0.35 || e > 26) return false;
      if (g.nc === 0 && g.nl <= 3 && w > 0.3 && h > 0.3) return false;
      if (g.nc === 0 && g.nl === 4 && e >= 4 && Math.max(w, h) / Math.max(0.01, Math.min(w, h)) < 2.5)
        return false;
      return true;
    }); /* solid triangles and arrowheads (3-4 straight sides, not thin) are not characters */
    var sizes = gl
        .map(ext)
        .filter(function (e) {
          return e > 2.2;
        })
        .sort(function (a, b) {
          return a - b;
        }),
      med = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 7;

    /* real text, joined into lines */
    /* runs are fed in row by row, left to right (symbol runs such as the counterbore or depth sign sit a hair lower than the digits, so a plain top-edge sort breaks a line in pieces) */
    var T0 = pg.text.slice(),
      Th = T0.filter(function (t) {
        return Math.abs(t.ang) < 0.1;
      }).sort(function (a, b) {
        return a.y0 + a.y1 - (b.y0 + b.y1);
      }),
      To = T0.filter(function (t) {
        return Math.abs(t.ang) >= 0.1;
      }).sort(function (a, b) {
        return a.y0 - b.y0 || a.x0 - b.x0;
      }),
      T = [],
      row = [],
      rm = null,
      lines = [];
    function byX(a, b) {
      return a.x0 - b.x0;
    }
    Th.forEach(function (t) {
      var m = (t.y0 + t.y1) / 2;
      if (rm !== null && m - rm > Math.max(1.5, t.sz * 0.35)) {
        row.sort(byX);
        T = T.concat(row);
        row = [];
      }
      row.push(t);
      rm = m;
    });
    row.sort(byX);
    T = T.concat(row).concat(To);
    T.forEach(function (t) {
      for (var i = 0; i < lines.length; i++) {
        var l = lines[i];
        if (
          Math.abs(l.ang - t.ang) < 0.1 &&
          Math.abs(l.ang) < 0.1 &&
          Math.abs((l.y0 + l.y1) / 2 - (t.y0 + t.y1) / 2) < Math.max(1.5, t.sz * 0.35) &&
          t.x0 - l.x1 < t.sz * 0.9 &&
          t.x0 - l.x1 > -t.sz
        ) {
          l.s += (t.x0 - l.x1 > t.sz * 0.25 ? ' ' : '') + t.s;
          l.x1 = Math.max(l.x1, t.x1);
          l.y0 = Math.min(l.y0, t.y0);
          l.y1 = Math.max(l.y1, t.y1);
          return;
        }
      }
      lines.push({ s: t.s, x0: t.x0, x1: t.x1, y0: t.y0, y1: t.y1, sz: t.sz, ang: t.ang });
    });

    /* title block = the real-text area at the bottom of the sheet that carries words (TITLE, MATERIAL, SCALE ...) */
    var tb = null;
    lines.forEach(function (l) {
      if (l.y0 > H * 0.78 && l.x0 > W * 0.5 && /[A-Za-z]{3,}/.test(l.s) && !/^TRUE\b/i.test(l.s)) {
        tb = tb || { x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9 };
        tb.x0 = Math.min(tb.x0, l.x0);
        tb.y0 = Math.min(tb.y0, l.y0);
        tb.x1 = Math.max(tb.x1, l.x1);
        tb.y1 = Math.max(tb.y1, l.y1);
      }
    });
    if (tb && (tb.x1 - tb.x0 < W * 0.25 || tb.x1 - tb.x0 > W * 0.6))
      tb =
        null; /* a title block is a block: text spread across the whole sheet width is views and dimensions, not a title block */
    if (tb) {
      /* the title block is a ruled box: follow its left border (a long vertical line just left of the words) so the revision table, logo and address lines at its left end are part of it, and carry it on to the sheet corner */
      var bx = null,
        bh = tb.y1 - tb.y0;
      pg.segs.forEach(function (q) {
        if (q[4] || Math.abs(q[2] - q[0]) > 0.3) return;
        var x = (q[0] + q[2]) / 2,
          ya = Math.min(q[1], q[3]),
          yb = Math.max(q[1], q[3]);
        if (
          x < tb.x0 &&
          x > tb.x0 - W * 0.2 &&
          yb - ya >= bh * 0.6 &&
          ya <= tb.y0 + bh * 0.5 &&
          yb >= tb.y1 - 4
        )
          if (bx === null || x > bx) bx = x;
      });
      if (bx !== null) tb.x0 = bx - 2;
      if (tb.y1 > H * 0.85) tb.y1 = H;
      if (tb.x1 > W * 0.85) tb.x1 = W;
      tb.x0 -= 6;
      tb.y0 -= 6;
      tb.x1 += 6;
      tb.y1 += 6;
    }
    var M = Math.max(26, Math.min(W, H) * 0.032); /* the sheet border with its zone letters and numbers */
    /* tables against the sheet border (title block, parts list / BOM, revision table, notes grid) are never characteristics: find them from their ruling lines.
     Lines that run (nearly) across the sheet are the border and are left out; the remaining horizontal and vertical lines that touch each other form groups;
     a group with several full-width rows and several column dividers, close to the sheet edge and carrying text, is a table. */
    var tabs = [];
    (function () {
      var segsT = [],
        nL = Math.max(W, H) * 0.5;
      pg.segs.forEach(function (q) {
        if (q[4]) return;
        var dx = Math.abs(q[2] - q[0]),
          dy = Math.abs(q[3] - q[1]);
        if (dy < 0.3 && dx >= 4 && dx < nL)
          segsT.push({
            h: 1,
            x0: Math.min(q[0], q[2]),
            x1: Math.max(q[0], q[2]),
            y0: (q[1] + q[3]) / 2,
            y1: (q[1] + q[3]) / 2
          });
        else if (dx < 0.3 && dy >= 4 && dy < nL)
          segsT.push({
            h: 0,
            x0: (q[0] + q[2]) / 2,
            x1: (q[0] + q[2]) / 2,
            y0: Math.min(q[1], q[3]),
            y1: Math.max(q[1], q[3])
          });
      });
      if (segsT.length < 14 || segsT.length > 6000) return;
      var near = M + Math.max(30, Math.min(W, H) * 0.03),
        tol = 0.9,
        par = segsT.map(function (_, i) {
          return i;
        }),
        CS = 24,
        bk = {};
      function f(i) {
        while (par[i] !== i) {
          par[i] = par[par[i]];
          i = par[i];
        }
        return i;
      }
      segsT.forEach(function (g, i) {
        for (var gx = Math.floor((g.x0 - tol) / CS); gx <= Math.floor((g.x1 + tol) / CS); gx++)
          for (var gy = Math.floor((g.y0 - tol) / CS); gy <= Math.floor((g.y1 + tol) / CS); gy++) {
            var k = gx + ',' + gy;
            (bk[k] = bk[k] || []).push(i);
          }
      });
      Object.keys(bk).forEach(function (k) {
        var L = bk[k];
        for (var a = 0; a < L.length; a++)
          for (var b = a + 1; b < L.length; b++) {
            var p = segsT[L[a]],
              q = segsT[L[b]];
            if (p.h === q.h) continue;
            var hh = p.h ? p : q,
              vv = p.h ? q : p;
            if (vv.x0 >= hh.x0 - tol && vv.x0 <= hh.x1 + tol && hh.y0 >= vv.y0 - tol && hh.y0 <= vv.y1 + tol)
              par[f(L[a])] = f(L[b]);
          }
      });
      var grp = {};
      segsT.forEach(function (g, i) {
        var r = f(i);
        (grp[r] = grp[r] || []).push(g);
      });
      Object.keys(grp).forEach(function (r) {
        var G = grp[r],
          x0 = 1e9,
          y0 = 1e9,
          x1 = -1e9,
          y1 = -1e9;
        G.forEach(function (g) {
          x0 = Math.min(x0, g.x0);
          y0 = Math.min(y0, g.y0);
          x1 = Math.max(x1, g.x1);
          y1 = Math.max(y1, g.y1);
        });
        var bw = x1 - x0,
          bh = y1 - y0;
        if (bw < 60 || bh < 14 || bw * bh > W * H * 0.3) return;
        var edge = x0 < near || y0 < near || x1 > W - near || y1 > H - near; /* against a sheet edge */
        /* cell borders come in pieces: join the pieces that lie on the same line and touch, then count full-width rows and column dividers */
        function runs(h) {
          var byK = {};
          G.forEach(function (g) {
            if (!!g.h !== h) return;
            var k = Math.round((h ? g.y0 : g.x0) * 2),
              a = h ? g.x0 : g.y0,
              b = h ? g.x1 : g.y1;
            (byK[k] = byK[k] || []).push([a, b]);
          });
          var o = [];
          Object.keys(byK).forEach(function (k) {
            var L = byK[k].sort(function (p, q) {
                return p[0] - q[0];
              }),
              cur = L[0].slice();
            for (var i = 1; i < L.length; i++) {
              if (L[i][0] <= cur[1] + tol) cur[1] = Math.max(cur[1], L[i][1]);
              else {
                o.push(cur[1] - cur[0]);
                cur = L[i].slice();
              }
            }
            o.push(cur[1] - cur[0]);
          });
          return o;
        }
        var rows = runs(true).filter(function (l) {
            return l >= bw * 0.8;
          }).length,
          cols = runs(false).filter(function (l) {
            return l >= bh * 0.3;
          }).length;
        var flt = false;
        if (!edge) {
          /* a table floating in the middle of the sheet (hole table, tolerance table, data table): a ruled grid with evenly tall rows whose cells are filled with text. A view with its dimension lines is not that. */
          function cov(h) {
            var m = {};
            G.forEach(function (g) {
              if (!!g.h !== h) return;
              var k = Math.round((h ? g.y0 : g.x0) * 2) / 2,
                a = h ? g.x0 : g.y0,
                b = h ? g.x1 : g.y1;
              (m[k] = m[k] || []).push([a, b]);
            });
            var o = [];
            Object.keys(m).forEach(function (k) {
              var L = m[k].sort(function (p, q) {
                  return p[0] - q[0];
                }),
                tot = 0,
                cur = L[0].slice();
              for (var i = 1; i < L.length; i++) {
                if (L[i][0] <= cur[1] + tol) cur[1] = Math.max(cur[1], L[i][1]);
                else {
                  tot += cur[1] - cur[0];
                  cur = L[i].slice();
                }
              }
              tot += cur[1] - cur[0];
              o.push({ k: +k, len: tot });
            });
            return o.sort(function (p, q) {
              return p.k - q.k;
            });
          }
          function mg(a) {
            var o = [];
            a.forEach(function (q) {
              if (!o.length || q.k - o[o.length - 1] > 1.5) o.push(q.k);
            });
            return o;
          }
          var ys = mg(
              cov(true).filter(function (q) {
                return q.len >= bw * 0.8;
              })
            ),
            xs = mg(
              cov(false).filter(function (q) {
                return q.len >= bh * 0.8;
              })
            );
          if (ys.length >= 3 && xs.length >= 3) {
            var hs = [],
              mn = 1e9,
              mx = 0;
            for (var i = 1; i < ys.length; i++) {
              var h = ys[i] - ys[i - 1];
              mn = Math.min(mn, h);
              mx = Math.max(mx, h);
            }
            if (mx <= mn * 2.2) {
              var tot = 0,
                fil = 0;
              for (var i = 1; i < ys.length; i++)
                for (var j = 1; j < xs.length; j++) {
                  tot++;
                  if (
                    lines.some(function (l) {
                      var cx = (l.x0 + l.x1) / 2,
                        cy = (l.y0 + l.y1) / 2;
                      return cx > xs[j - 1] && cx < xs[j] && cy > ys[i - 1] && cy < ys[i];
                    })
                  )
                    fil++;
                }
              flt = tot >= 4 && fil >= tot * 0.7;
            }
          }
          if (!flt) return;
        }
        var ep = 0,
          okT = (rows >= 3 && cols >= 4) || flt;
        if (!okT && rows >= 2 && cols >= 3) {
          /* a title block / revision table / notes box that grew together: it names itself with its own words */
          var vw = 0;
          lines.forEach(function (l) {
            var cx = (l.x0 + l.x1) / 2,
              cy = (l.y0 + l.y1) / 2;
            if (
              cx > x0 &&
              cx < x1 &&
              cy > y0 &&
              cy < y1 &&
              /\b(DRG|SCALE|FORMAT|DRAWN|SHEETS?|DESIGN|CLIENT|TITLE|REV|MODIFICATION|DATE|APPROVED|REVIEWED|STANDARD NOTES|ISSUE)\b/i.test(
                l.s
              )
            )
              vw++;
          });
          okT = vw >= 3;
        }
        if (!okT && ((rows >= 2 && cols >= 2) || rows >= 3)) {
          /* text drawn as curves leaves no words to recognise: a ruled box against the sheet edge that is packed with characters is a title block / notes box all the same */
          ep = 18;
          var dense = 0;
          gl.forEach(function (g) {
            var cx = (g.x0 + g.x1) / 2,
              cy = (g.y0 + g.y1) / 2;
            if (cx > x0 && cx < x1 && cy > y0 && cy < y1) dense++;
          });
          okT = dense >= (rows >= 3 && cols < 2 ? 30 : 60);
        }
        if (!okT) return;
        var txt = 0;
        gl.forEach(function (g) {
          var cx = (g.x0 + g.x1) / 2,
            cy = (g.y0 + g.y1) / 2;
          if (cx > x0 && cx < x1 && cy > y0 && cy < y1) txt++;
        });
        lines.forEach(function (l) {
          var cx = (l.x0 + l.x1) / 2,
            cy = (l.y0 + l.y1) / 2;
          if (cx > x0 && cx < x1 && cy > y0 && cy < y1) txt += 4;
        });
        if (txt >= 6)
          tabs.push({ x0: x0 - 2 - ep, y0: y0 - 2 - ep, x1: x1 + 2 + ep, y1: y1 + 2 + ep, ep: ep });
      });
    })();
    (function () {
      /* a title block drawn as several boxes: join the boxes that sit side by side in the bottom band, then follow the top ruling line on to the left so a cell the grouping missed is part of the block */
      var bb = tabs
          .filter(function (t) {
            return t.y0 > H * 0.7 && t.y1 > H - M - 20;
          })
          .sort(function (p, q) {
            return q.x1 - p.x1;
          }),
        r0 = bb[0];
      if (!r0) return;
      var bt = bb.filter(function (t) {
        return Math.abs(t.y0 - r0.y0) < 4 && Math.abs(t.y1 - r0.y1) < 4;
      });
      if (bt.length < 2)
        return; /* only boxes of the same height: a separate table in the corner is not part of the title block */
      var u = { x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9 };
      bt.forEach(function (t) {
        var e = t.ep || 0;
        u.x0 = Math.min(u.x0, t.x0 + e);
        u.y0 = Math.min(u.y0, t.y0 + e);
        u.x1 = Math.max(u.x1, t.x1 - e);
        u.y1 = Math.max(u.y1, t.y1 - e);
      });
      var hs = pg.segs.filter(function (q) {
          return (
            !q[4] &&
            Math.abs(q[3] - q[1]) < 0.3 &&
            Math.abs(q[2] - q[0]) >= 3 &&
            Math.abs((q[1] + q[3]) / 2 - (u.y0 + 2)) < 3.5
          );
        }),
        x = u.x0 + 2,
        guard = 0,
        moved = true;
      while (moved && guard++ < 80) {
        moved = false;
        hs.forEach(function (q) {
          var a1 = Math.min(q[0], q[2]),
            b1 = Math.max(q[0], q[2]);
          if (a1 < x - 0.5 && b1 >= x - 1.5) {
            x = a1;
            moved = true;
          }
        });
      }
      if (x < u.x0) u.x0 = x - 2;
      tabs.push(u);
    })();
    /* a table without ruling lines (columns of text lined up row after row): 4+ rows with 3+ columns that line up are an information table, not dimensions */
    (function () {
      var rowsT = [];
      lines.forEach(function (l) {
        if (Math.abs(l.ang) >= 0.1) return;
        var cy = (l.y0 + l.y1) / 2,
          hit = null;
        for (var i = 0; i < rowsT.length; i++)
          if (Math.abs(rowsT[i].cy - cy) < Math.max(1.6, l.sz * 0.4)) {
            hit = rowsT[i];
            break;
          }
        if (!hit) {
          hit = { cy: cy, L: [] };
          rowsT.push(hit);
        }
        hit.L.push(l);
      });
      var segT = [];
      rowsT.forEach(function (q) {
        q.L.sort(function (a, b) {
          return a.x0 - b.x0;
        });
        var cur = null;
        q.L.forEach(function (l) {
          if (cur && l.x0 - cur.L[cur.L.length - 1].x1 <= Math.max(60, l.sz * 12)) cur.L.push(l);
          else {
            cur = { cy: q.cy, L: [l] };
            segT.push(cur);
          }
        });
      }); /* a row is only the lines that sit close together; a dimension far away on the same height is not part of it */
      rowsT = segT
        .filter(function (q) {
          return q.L.length >= 3;
        })
        .sort(function (a, b) {
          return a.cy - b.cy;
        });
      function match(a, b) {
        var n = 0;
        a.L.forEach(function (p) {
          if (
            b.L.some(function (q) {
              return (
                Math.abs(q.x0 - p.x0) < 2.2 ||
                Math.abs(q.x1 - p.x1) < 2.2 ||
                Math.abs((q.x0 + q.x1) / 2 - (p.x0 + p.x1) / 2) < 2.2
              );
            })
          )
            n++;
        });
        return n;
      }
      var chain = [];
      function flush() {
        if (chain.length >= 4) {
          var x0 = 1e9,
            y0 = 1e9,
            x1 = -1e9,
            y1 = -1e9;
          chain.forEach(function (q) {
            q.L.forEach(function (l) {
              x0 = Math.min(x0, l.x0);
              y0 = Math.min(y0, l.y0);
              x1 = Math.max(x1, l.x1);
              y1 = Math.max(y1, l.y1);
            });
          });
          tabs.push({ x0: x0 - 3, y0: y0 - 3, x1: x1 + 3, y1: y1 + 3, ep: 0 });
        }
        chain = [];
      }
      rowsT.forEach(function (q) {
        var last = chain[chain.length - 1];
        if (last && q.cy - last.cy < Math.max(last.L[0].sz, q.L[0].sz) * 3.2 && match(last, q) >= 3)
          chain.push(q);
        else {
          flush();
          chain = [q];
        }
      });
      flush();
    })();
    /* a NOTES block ("NOTES:" and the numbered lines under it, with their wrapped text and anything on their last row such as a profile-tolerance frame) is a block of general notes, never a characteristic */
    (function () {
      var hz = lines.filter(function (l) {
          return Math.abs(l.ang) < 0.1;
        }),
        heads = hz.filter(function (l) {
          return /^NOTES?\s*:?$/i.test(l.s.trim());
        }),
        nums = hz
          .filter(function (l) {
            return /^\d{1,2}\s*[.)]$/.test(l.s.trim());
          })
          .sort(function (a, b) {
            return a.y0 - b.y0;
          }),
        used = {};
      function block(seed, first) {
        var sz = seed.sz || 8,
          x0 = seed.x0,
          top = seed.y0,
          last = seed,
          got = first ? 0 : 1;
        nums.forEach(function (n, i) {
          if (used[i] || n.y0 < last.y0 - 1 || Math.abs(n.x0 - x0) > sz * 2.5) return;
          if (n.y0 - last.y1 > sz * 7) return;
          used[i] = 1;
          last = n;
          got++;
        });
        if (got < (first ? 1 : 2)) return;
        var bot = last.y1 + sz * 3.6,
          bx0 = Math.min(x0, seed.x0) - 3,
          bx1 = seed.x1,
          rowsY0 = last.y0 - sz;
        hz.forEach(function (l) {
          var cy = (l.y0 + l.y1) / 2;
          if (cy < top - 1 || cy > bot || l.x0 < bx0 - 1 || l.x0 > bx0 + W * 0.5) return;
          bx1 = Math.max(bx1, l.x1);
        });
        pg.segs.forEach(function (q) {
          if (q[4]) return;
          var ya = Math.min(q[1], q[3]),
            yb = Math.max(q[1], q[3]),
            xa = Math.min(q[0], q[2]),
            xb = Math.max(q[0], q[2]);
          if (
            xa >= bx1 - 1 &&
            xb <= bx1 + sz * 16 &&
            ya >= rowsY0 &&
            yb <= last.y1 + sz * 1.2 &&
            xb - xa < sz * 14
          )
            bx1 = Math.max(bx1, xb);
        });
        tabs.push({ x0: bx0 - 2, y0: top - 3, x1: bx1 + 3, y1: bot, ep: 0 });
      }
      heads.forEach(function (h) {
        block(h, true);
      });
      /* a numbered list with no heading: 2+ bare numbers "1." "2." stacked at the same left edge */
      nums.forEach(function (n, i) {
        if (!used[i]) {
          used[i] = 1;
          block(n, false);
        }
      });
    })();
    function out(cx, cy) {
      if (
        cx < M ||
        cx > W - M ||
        cy < M ||
        cy > H - M ||
        (tb && cx > tb.x0 && cx < tb.x1 && cy > tb.y0 && cy < tb.y1)
      )
        return true;
      for (var i = 0; i < tabs.length; i++) {
        var t = tabs[i];
        if (cx > t.x0 && cx < t.x1 && cy > t.y0 && cy < t.y1) return true;
      }
      return false;
    }

    /* what is each real-text line? */
    var DIMW =
      /^(TRUE|THRU|THROUGH|TYP\.?|DEEP|DP|DEPTH|REF\.?|MAX\.?|MIN\.?|BSC|PLCS|PLACES|CSK|CBORE|C'BORE|TAP|UNC|UNF|THD|SQ|EQ|SPACED|FLAT|FULL|X|R|M|Ø|⌀|∅|NPT|BSP|PASS|SF|GO|ALL|AROUND|BOTH|SIDES|DIA|DIAM|SECTION|VIEW|DETAIL|SCALE)\b/i;
    var HOLERX = [
      /\b(THRU|THROUGH)\b/i,
      /^\d+\s*[xX×]\s*(HOLE|[ØΦ⌀∅M])/i,
      /^HOLE\b/i,
      /[↧⌴⌵↓▽⏷]|\b(DEEP|DP)\b/i,
      /^M\d+(\.\d+)?\s*[xX×]/,
      /HOLE AXIS|\bDEPTH\b|HELICOIL|\bINSERT\b|\bTAP(PED)?\b|\b(UNC|UNF|BSP|NPT)\b/i,
      /EQUI[-\s]?SPACED|\bPCD\b/i
    ];
    var items = [],
      lab = [];
    /* a depth / counterbore symbol drawn as a shape sits between two pieces of one callout line ("5 [depth] 15"): join them */
    for (var si = 0; si < lines.length; si++) {
      var p1 = lines[si];
      if (Math.abs(p1.ang) >= 0.1) continue;
      for (var sj = 0; sj < lines.length; sj++) {
        var q1 = lines[sj];
        if (sj === si || Math.abs(q1.ang) >= 0.1 || Math.abs((q1.y0 + q1.y1) / 2 - (p1.y0 + p1.y1) / 2) > 1.5)
          continue;
        var gp = q1.x0 - p1.x1;
        if (gp <= 0 || gp > p1.sz * 2.6) continue;
        var bx0 = p1.x1 - 0.5,
          bx1 = q1.x0 + 0.5,
          by0 = p1.y0 - p1.sz * 0.45,
          by1 = p1.y1 + p1.sz * 0.45,
          ns = 0;
        pg.segs.forEach(function (g) {
          if (
            g[0] >= bx0 &&
            g[0] <= bx1 &&
            g[2] >= bx0 &&
            g[2] <= bx1 &&
            g[1] >= by0 &&
            g[1] <= by1 &&
            g[3] >= by0 &&
            g[3] <= by1
          )
            ns++;
        });
        var sym =
          ns >= 3 ||
          pg.glyphs.some(function (g) {
            var w = g.x1 - g.x0,
              hh = g.y1 - g.y0,
              cx = (g.x0 + g.x1) / 2,
              cy = (g.y0 + g.y1) / 2;
            return (
              g.nl >= 6 &&
              cx > p1.x1 - 1 &&
              cx < q1.x0 + 1 &&
              cy > p1.y0 - p1.sz * 0.4 &&
              cy < p1.y1 + p1.sz * 0.4 &&
              hh < p1.sz * 1.2 &&
              w < p1.sz * 1.2
            );
          });
        if (sym) {
          p1.s = p1.s.trim() + ' \u21a7 ' + q1.s.trim();
          p1.x1 = q1.x1;
          p1.y0 = Math.min(p1.y0, q1.y0);
          p1.y1 = Math.max(p1.y1, q1.y1);
          lines.splice(sj, 1);
          if (sj < si) si--;
          sj = -1;
        }
      }
    }
    /* a callout that carries on to the next line ("2x SOCKET FOR" / "M6 CSK BOLT") is one characteristic */
    for (var mi = 0; mi < lines.length; mi++) {
      var a1 = lines[mi];
      if (!/\b(FOR|TO|AND|WITH|OF|AT|ON|IN)$/i.test(a1.s.trim())) continue;
      for (var mj = 0; mj < lines.length; mj++) {
        var b1 = lines[mj];
        if (mj === mi || Math.abs(b1.ang - a1.ang) > 0.1) continue;
        if (
          Math.abs(a1.ang) < 0.1 &&
          b1.y0 > a1.y0 &&
          b1.y0 - a1.y1 < a1.sz * 0.9 &&
          Math.abs(b1.x0 - a1.x0) < a1.sz * 2
        ) {
          a1.s = a1.s.trim() + ' ' + b1.s.trim();
          a1.x0 = Math.min(a1.x0, b1.x0);
          a1.x1 = Math.max(a1.x1, b1.x1);
          a1.y0 = Math.min(a1.y0, b1.y0);
          a1.y1 = Math.max(a1.y1, b1.y1);
          lines.splice(mj, 1);
          if (mj < mi) mi--;
          break;
        }
      }
    }
    lines.forEach(function (l) {
      var s = l.s.trim(),
        cx = (l.x0 + l.x1) / 2,
        cy = (l.y0 + l.y1) / 2;
      l.use = null;
      if (/^N\d{1,2}$/.test(s) && cx >= M && cx <= W - M && cy >= M && cy <= H - M) {
        l.use = 'finish';
        return;
      } /* the surface finish value in the title block */
      if (out(cx, cy)) {
        l.use = 'x';
        return;
      }
      if (/^\d{1,2}[.)]\s+\S/.test(s) && /[A-Za-z]{3,}/.test(s)) {
        l.use = 'x'; /* a numbered general note belongs to the notes block: no balloon */
        return;
      }
      if (/^N\d{1,2}$/.test(s) || /^Ra\s*[\d.]+/i.test(s)) {
        l.use = 'finish';
        return;
      }
      /* hole / thread callout lines: every line (hole size, depth, counterbore, thread, insert, PCD) is its own characteristic */
      if (
        HOLERX.some(function (r) {
          return r.test(s);
        }) &&
        (/\d/.test(s) || /HELICOIL|INSERT|THRU|THROUGH|EQUI/i.test(s)) &&
        s.length <= 70
      ) {
        l.use = 'hole';
        return;
      }
      var words = s.split(/\s+/),
        letters = s.match(/[A-Za-z]{4,}/g) || [];
      var okw = letters.every(function (w) {
        return DIMW.test(w);
      });
      if (/^(SECTION|VIEW|DETAIL|SCALE)\b/i.test(s) || /^[A-Z]\s*[-–]\s*[A-Z]$/.test(s)) {
        l.use = 'label';
        return;
      }
      if (
        (/\d/.test(s) || /^[ØR⌀∅MXx(]{1,2}$/.test(s) || /^(THRU|TYP|DEEP|REF|MAX|MIN|BSC|PASS)\b/i.test(s)) &&
        okw &&
        s.length <= 44 &&
        words.length <= 8
      ) {
        l.use = 'dim';
        return;
      }
      if (/^[A-Z]$/.test(s)) {
        l.use = 'letter';
        return;
      }
      /* free-text callout that carries a size or number ("M6 Machine Threads", "2x SOCKET FOR M6 CSK BOLT") is a characteristic; view titles and sheet labels are not */
      if (
        /\d/.test(s) &&
        words.length >= 2 &&
        s.length <= 70 &&
        !/\b(VIEW|SECTION|DETAIL|SCALE|SHEET|DRAWN|DATE|REV|TOLERANCE|FORMAT|PROJECTION|PAGE|DRG|DRAWING)\b/i.test(
          s
        )
      ) {
        l.use = 'hole';
        return;
      }
      if (
        !/\d/.test(s) &&
        words.length >= 3 &&
        (s.match(/[A-Za-z]/g) || []).length >= 12 &&
        s.length <= 70 &&
        !/\b(VIEW|SECTION|DETAIL|SCALE|SHEET|DRAWN|DATE|REV|TOLERANCE|FORMAT|PROJECTION|PAGE|DRG|DRAWING|NOTES?|TITLE|MATERIAL)\b/i.test(
          s
        )
      ) {
        l.use = 'note2';
        return;
      } /* a written instruction ("LENGTH AND SHAPE TO BE DEFINED IN SITU") is a requirement too */
      l.use = 'label';
    });
    var dead = lines.filter(function (l) {
      return (
        l.use === 'x' ||
        l.use === 'label' ||
        l.use === 'note' ||
        l.use === 'note2' ||
        l.use === 'finish' ||
        l.use === 'letter' ||
        l.use === 'hole'
      );
    });

    /* pool: outline glyphs + real dimension text, then grouped by closeness */
    var pool = [];
    gl.forEach(function (g) {
      var cx = (g.x0 + g.x1) / 2,
        cy = (g.y0 + g.y1) / 2;
      if (out(cx, cy)) return;
      for (var k = 0; k < dead.length; k++) {
        var d = dead[k],
          pd = d.use === 'hole' ? med * (Math.abs(d.ang || 0) > 0.1 ? 2.2 : 0.6) : 1;
        if (cx >= d.x0 - pd && cx <= d.x1 + pd && cy >= d.y0 - pd && cy <= d.y1 + pd) return;
      }
      pool.push({ x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1, n: 1, e: ext(g), r: 0 });
    });
    lines.forEach(function (l) {
      if (l.use === 'dim')
        pool.push({
          x0: l.x0,
          y0: l.y0,
          x1: l.x1,
          y1: l.y1,
          n: Math.max(2, l.s.replace(/\s/g, '').length),
          e: Math.min(l.sz, med * 1.2),
          r: 1,
          s: l.s,
          isT: 1,
          tx: l.s.trim(),
          ang: l.ang,
          sz: l.sz
        });
    });
    /* axis-aligned line work -> frames (boxed dimensions, GD&T control frames, datum boxes) */
    var hs = [],
      vs = [];
    pg.segs.forEach(function (s) {
      if (s[4]) return;
      var dx = Math.abs(s[2] - s[0]),
        dy = Math.abs(s[3] - s[1]);
      if (dy < 0.08 && dx > 1.2)
        hs.push({ y: (s[1] + s[3]) / 2, a: Math.min(s[0], s[2]), b: Math.max(s[0], s[2]) });
      else if (dx < 0.08 && dy > 1.2)
        vs.push({ x: (s[0] + s[2]) / 2, a: Math.min(s[1], s[3]), b: Math.max(s[1], s[3]) });
    });
    function hasV(x, y0, y1) {
      for (var i = 0; i < vs.length; i++) {
        var v = vs[i];
        if (Math.abs(v.x - x) < 0.6 && v.a <= y0 + 1 && v.b >= y1 - 1) return true;
      }
      return false;
    }
    var frames = [],
      hsi = hs.slice().sort(function (a, b) {
        return a.y - b.y;
      });
    for (var i = 0; i < hsi.length; i++) {
      var t = hsi[i];
      if (t.b - t.a < 5 || t.b - t.a > 240) continue;
      for (var j = i + 1; j < hsi.length && hsi[j].y - t.y <= Math.max(med * 4.8, 28, 5 * (t.b - t.a)); j++) {
        var u = hsi[j],
          d = u.y - t.y;
        if (d < med * 0.8) continue;
        if (Math.abs(u.a - t.a) > 1 || Math.abs(u.b - t.b) > 1) continue;
        if (hasV(t.a, t.y, u.y) && hasV(t.b, t.y, u.y)) frames.push({ x0: t.a, x1: t.b, y0: t.y, y1: u.y });
      }
    }
    frames = frames.filter(function (f, i) {
      return !frames.some(function (g, j) {
        return (
          (j !== i &&
            inside(f, g, 0.8) &&
            (g.x1 - g.x0 > f.x1 - f.x0 + 0.5 || g.y1 - g.y0 > f.y1 - f.y0 + 0.5)) ||
          (j < i &&
            Math.abs(g.x0 - f.x0) < 0.5 &&
            Math.abs(g.x1 - f.x1) < 0.5 &&
            Math.abs(g.y0 - f.y0) < 0.5 &&
            Math.abs(g.y1 - f.y1) < 0.5)
        );
      });
    });

    var infr = [];
    frames.forEach(function (f) {
      if (out((f.x0 + f.x1) / 2, (f.y0 + f.y1) / 2)) return;
      var ins = 0;
      pool = pool.filter(function (g) {
        var cx = (g.x0 + g.x1) / 2,
          cy = (g.y0 + g.y1) / 2;
        if (cx >= f.x0 - 0.5 && cx <= f.x1 + 0.5 && cy >= f.y0 - 0.5 && cy <= f.y1 + 0.5) {
          ins++;
          return false;
        }
        return true;
      });
      lines.forEach(function (l) {
        if (
          l.use === 'letter' &&
          (l.x0 + l.x1) / 2 >= f.x0 &&
          (l.x0 + l.x1) / 2 <= f.x1 &&
          (l.y0 + l.y1) / 2 >= f.y0 &&
          (l.y0 + l.y1) / 2 <= f.y1
        )
          ins++;
      });
      if (ins)
        items.push({
          x0: f.x0,
          y0: f.y0,
          x1: f.x1,
          y1: f.y1,
          kind: f.x1 - f.x0 > 2.2 * (f.y1 - f.y0) ? 'gdt' : 'boxed',
          n: ins
        });
    });
    var par = pool.map(function (_, i) {
      return i;
    });
    function fd(i) {
      while (par[i] !== i) {
        par[i] = par[par[i]];
        i = par[i];
      }
      return i;
    }
    var cell = Math.max(8, med * 2),
      grid = {};
    function cellsOf(g) {
      var r = [],
        x0 = Math.floor((g.x0 - cell) / cell),
        x1 = Math.floor((g.x1 + cell) / cell),
        y0 = Math.floor((g.y0 - cell) / cell),
        y1 = Math.floor((g.y1 + cell) / cell);
      for (var x = x0; x <= x1; x++) for (var y = y0; y <= y1; y++) r.push(x + ',' + y);
      return r;
    }
    pool.forEach(function (g, i) {
      var x0 = Math.floor(g.x0 / cell),
        x1 = Math.floor(g.x1 / cell),
        y0 = Math.floor(g.y0 / cell),
        y1 = Math.floor(g.y1 / cell);
      for (var x = x0; x <= x1; x++)
        for (var y = y0; y <= y1; y++) (grid[x + ',' + y] = grid[x + ',' + y] || []).push(i);
    });
    /* two real-text lines are two dimensions (26 / 12 / 65 or R0,50 / 105° / 90° standing next to each other must not share one balloon);
     they only belong together when one is a stacked tolerance (+0,1  -0,05  0) at the same angle */
    var TOLX = /^[+\-\u2212\u00b1]\s*\d|^0([.,]0+)?$/;
    /* two limit values stacked on top of each other (6.00 over 5.90, Ø32.100 over Ø32.050) are ONE dimension written as upper and lower limit */
    var LIMX = /^[\u00d8\u2300\u2205\u03a6\u00f8]?\s*[+\-]?(\d+)[.,](\d+)\s*[-\u2013\u2212]?$/;
    function limits(g, h) {
      if (Math.abs(g.ang - h.ang) > 0.1) return false;
      var a = LIMX.exec(g.tx),
        b = LIMX.exec(h.tx);
      if (!a || !b || Math.abs(a[2].length - b[2].length) > 1 || Math.min(a[2].length, b[2].length) < 2)
        return false;
      var u = +(a[1] + '.' + a[2]),
        v = +(b[1] + '.' + b[2]);
      if (Math.abs(u - v) > 0.1 * Math.max(u, v) || (u === v && false)) return false;
      if (a[2].length !== b[2].length && Math.abs(u - v) > 0.1) return false;
      var sz = Math.max(g.sz || 5, h.sz || 5),
        ux = Math.cos(g.ang),
        uy = Math.sin(g.ang),
        dx = (g.x0 + g.x1 - h.x0 - h.x1) / 2,
        dy = (g.y0 + g.y1 - h.y0 - h.y1) / 2,
        along = Math.abs(dx * ux + dy * uy),
        perp = Math.abs(-dx * uy + dy * ux),
        len = Math.max(Math.hypot(g.x1 - g.x0, g.y1 - g.y0), Math.hypot(h.x1 - h.x0, h.y1 - h.y0)) * 0.8;
      return along < len * 0.5 && perp < sz * 1.7;
    }
    /* a fit code (h6, H7, g6, js5 ...) belongs to the dimension it is written beside, as does its tolerance: one balloon for the lot */
    var FITX = /^(?:js|JS|[HGFEKJNPSTUhgfekjnpstu])\s?\d{1,2}$/;
    function sepText(g, h) {
      if (g.isT && h.isT)
        return (
          !(Math.abs(g.ang - h.ang) < 0.1 && (TOLX.test(g.tx) || TOLX.test(h.tx))) &&
          !limits(g, h) &&
          !(Math.abs(g.ang - h.ang) < 0.1 && (FITX.test(g.tx.trim()) || FITX.test(h.tx.trim())))
        );
      var t = g.isT ? g : h.isT ? h : null,
        o = t === g ? h : g;
      return !!t && o.e > 1.4 * t.e;
    } /* an outline piece much bigger than the text beside it (an arrow, a line) does not tie two texts together */
    pool.forEach(function (g, i) {
      var seen = {};
      cellsOf(g).forEach(function (k) {
        (grid[k] || []).forEach(function (j) {
          if (j <= i || seen[j]) return;
          seen[j] = 1;
          if (sepText(g, pool[j])) return;
          var h = pool[j],
            e = Math.max(Math.min(g.e, med * 1.6), Math.min(h.e, med * 1.6)),
            gg = gap(g, h),
            t = e * 0.62;
          if ((gg[0] <= t * 2 && gg[1] <= t * 0.8) || (gg[1] <= t * 2 && gg[0] <= t * 0.8)) {
            var a = fd(i),
              b = fd(j);
            if (a !== b) par[a] = b;
          }
        });
      });
    });
    var cl = {};
    pool.forEach(function (g, i) {
      var r = fd(i);
      (cl[r] = cl[r] || []).push(g);
    });
    var C = [];
    Object.keys(cl).forEach(function (k) {
      var L = cl[k],
        c = { x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9, n: 0, s: '' };
      L.forEach(function (g) {
        c.x0 = Math.min(c.x0, g.x0);
        c.y0 = Math.min(c.y0, g.y0);
        c.x1 = Math.max(c.x1, g.x1);
        c.y1 = Math.max(c.y1, g.y1);
        c.n += g.n;
        if (g.s) c.s += g.s + ' ';
      });
      C.push(c);
    });

    C.forEach(function (c, i) {
      if (c.n < 2) return; /* a lone letter or digit with no box is a view mark, not a dimension */
      if (c.y1 - c.y0 < 1.5 && c.x1 - c.x0 < 1.5) return;
      items.push({ x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, kind: 'dim', n: c.n, s: c.s });
    });
    lines.forEach(function (l) {
      if (l.use === 'note' || l.use === 'finish' || l.use === 'hole')
        items.push({ x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1, kind: l.use, n: l.s.length, s: l.s });
    });
    /* tidy-up of the dimension items (every rule works from the drawing's own text height, never a fixed font size) */
    (function () {
      function gap(a, b) {
        return [
          Math.max(0, Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1)),
          Math.max(0, Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1))
        ];
      }
      function near(a, b) {
        var g = gap(a, b);
        return g[0] <= med * 2.2 && g[1] <= med * 2.2;
      }
      function join(a, b, front) {
        a.x0 = Math.min(a.x0, b.x0);
        a.y0 = Math.min(a.y0, b.y0);
        a.x1 = Math.max(a.x1, b.x1);
        a.y1 = Math.max(a.y1, b.y1);
        a.n += b.n;
        a.s = front ? (b.s || '').trim() + ' ' + (a.s || '') : (a.s || '') + ' ' + (b.s || '').trim();
        b.dead = true;
      }
      function ovl(e, o) {
        var w = Math.min(e.x1, o.x1) - Math.max(e.x0, o.x0),
          h = Math.min(e.y1, o.y1) - Math.max(e.y0, o.y0);
        return w > 0 && h > 0 ? (w * h) / Math.max(1e-6, (e.x1 - e.x0) * (e.y1 - e.y0)) : 0;
      }
      /* 1. a text-less piece of a dimension (its outline grouped a second time, an arrowhead, the diameter sign) next to or on top of a dimension that has text is not a dimension of its own */
      items.forEach(function (e) {
        if (e.kind !== 'dim' || e.s || e.dead) return;
        var host = null,
          f = 0;
        items.forEach(function (o) {
          if (o === e || o.dead || !o.s || o.kind === 'note' || o.kind === 'finish') return;
          var q = ovl(e, o);
          if (q > f) {
            f = q;
            host = o;
          }
        });
        if (host && f > 0.25) {
          if (host.kind === 'dim') join(host, e);
          else e.dead = true;
        } else if (!host || f <= 0.25) {
          var tn = null;
          items.forEach(function (o) {
            if (o !== e && !o.dead && o.kind === 'dim' && o.s && near(e, o) && e.n <= 6) tn = tn || o;
          });
          if (tn) e.dead = true;
        }
      });
      items = items.filter(function (it) {
        return !it.dead;
      });
      /* 2. a dimension box that lies completely inside the box of another dimension with more pieces (45 inside 0.3 X 45) is part of it */
      items.forEach(function (e) {
        if (e.kind !== 'dim' || e.dead) return;
        items.forEach(function (o) {
          if (o === e || o.dead || o.kind !== 'dim' || o.n <= e.n) return;
          if (ovl(e, o) > 0.9 && !e.dead) {
            o.s = (o.s || '') + ' ' + (e.s || '').trim();
            e.dead = true;
          }
        });
      });
      items = items.filter(function (it) {
        return !it.dead;
      });
      /* 3. a toleranced fit dimension (Ø184 H7 with 184.046 / 184.000, Ø205.72 h6 with its limits, 12 X Ø5 H7 with 5.012 / 5.000) is ONE dimension: one balloon for the value, the fit code and the limits */
      var FX = /(^|\s)(?:js|JS|[HGFEKJNPSTUhgfekjnpstu])\d{1,2}(?![0-9A-Za-z.])/,
        DEC = /\d+[.,]\d{2,}/;
      function numsOf(t) {
        return (t.match(/\d+(?:[.,]\d+)?/g) || []).map(function (x) {
          return +x.replace(',', '.');
        });
      }
      items.forEach(function (a) {
        if ((a.kind !== 'dim' && a.kind !== 'hole') || !a.s || a.dead || !FX.test(a.s)) return;
        if (a.kind === 'dim' && !DEC.test(a.s) && /^\s*\S{1,3}\s*$/.test(a.s)) {
          /* the fit code on its own (h6) belongs to the toleranced dimension beside it */
          var best = null;
          items.forEach(function (b) {
            if (b !== a && !b.dead && b.kind === 'dim' && DEC.test(b.s || '') && near(a, b)) best = best || b;
          });
          if (best) join(best, a);
          return;
        }
        var an = numsOf(a.s);
        if (!an.length) return;
        items.forEach(function (b) {
          if (b === a || b.dead || b.kind !== 'dim' || !b.s) return;
          var bt = b.s.replace(/[Ø⌀∅Φø]/g, ' ').trim();
          if (!/^\d+(?:[.,]\d+)?(?:\s+\d+(?:[.,]\d+)?)*$/.test(bt)) return;
          var ok = numsOf(bt).every(function (v) {
            return an.some(function (u) {
              return Math.abs(v - u) <= Math.max(0.5, u * 0.002);
            });
          });
          if (ok && near(a, b)) {
            join(a, b, true);
            a.tol = true;
          }
        });
      });
      items = items.filter(function (it) {
        return !it.dead;
      });
    })();
    /* a written note of several lines is ONE note: join the lines that sit directly under each other */
    var n2 = lines
        .filter(function (l) {
          return l.use === 'note2';
        })
        .sort(function (a, b) {
          return a.y0 - b.y0 || a.x0 - b.x0;
        }),
      nb = [];
    n2.forEach(function (l) {
      var b = null;
      for (var i = 0; i < nb.length; i++) {
        var k = nb[i];
        if (l.y0 - k.y1 < l.sz * 1.1 && l.y0 >= k.y0 && l.x0 < k.x1 + l.sz && l.x1 > k.x0 - l.sz) {
          b = k;
          break;
        }
      }
      if (b) {
        b.y1 = Math.max(b.y1, l.y1);
        b.x0 = Math.min(b.x0, l.x0);
        b.x1 = Math.max(b.x1, l.x1);
        b.n += l.s.length;
      } else nb.push({ x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1, n: l.s.length });
    });
    nb.forEach(function (b) {
      items.push({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, kind: 'note', n: b.n, s: '' });
    });
    /* LEARNED RULES (from corrections made in the balloon editor, shared by all drawings): text of a kind that was deleted twice is skipped, text of a kind that was added twice is picked up */
    if (B.rules) {
      var ig = {},
        fo = {};
      (B.rules.ignore || []).forEach(function (k) {
        ig[k] = 1;
      });
      (B.rules.force || []).forEach(function (k) {
        fo[k] = 1;
      });
      if ((B.rules.ignore || []).length)
        items = items.filter(function (it) {
          return !(it.s && ig[B.sig(it.s)]);
        });
      if ((B.rules.force || []).length)
        lines.forEach(function (l) {
          if (!l.s || !fo[B.sig(l.s)]) return;
          if (
            items.some(function (it) {
              return it.x0 < l.x1 && it.x1 > l.x0 && it.y0 < l.y1 && it.y1 > l.y0;
            })
          )
            return;
          items.push({ x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1, kind: 'note', n: l.s.length, s: l.s });
        });
    }
    /* callout lines that stack under each other form one block: number them top to bottom, block by block */
    var blks = [];
    items
      .filter(function (h) {
        return h.kind === 'hole';
      })
      .sort(function (a, b) {
        return a.y0 - b.y0;
      })
      .forEach(function (h) {
        var hh = Math.max(4, h.y1 - h.y0),
          b = null;
        for (var i = 0; i < blks.length; i++) {
          var k = blks[i];
          if (h.y0 - k.y1 < hh * 1.3 && h.x0 < k.x1 + hh && h.x1 > k.x0 - hh) {
            b = k;
            break;
          }
        }
        if (b) {
          b.y1 = Math.max(b.y1, h.y1);
          b.x0 = Math.min(b.x0, h.x0);
          b.x1 = Math.max(b.x1, h.x1);
          b.m.push(h);
        } else blks.push({ x0: h.x0, x1: h.x1, y0: h.y0, y1: h.y1, m: [h] });
      });
    blks.forEach(function (b) {
      b.m.forEach(function (h) {
        h.oy = b.y0;
        h.ox = b.x0;
      });
    });
    return {
      items: items,
      med: med,
      p10: sizes.length ? sizes[Math.floor(sizes.length * 0.1)] : med,
      tb: tb,
      tabs: tabs,
      M: M,
      frames: frames,
      clusters: C,
      lines: lines
    };
  };

  /* ---------- 3. place ---------- */
  B.ink = function (canvas, s) {
    var w = canvas.width,
      h = canvas.height,
      d = canvas.getContext('2d').getImageData(0, 0, w, h).data,
      I = new Uint32Array((w + 1) * (h + 1));
    for (var y = 0; y < h; y++) {
      var row = 0;
      for (var x = 0; x < w; x++) {
        var p = (y * w + x) * 4,
          dark = (d[p] + d[p + 1] + d[p + 2]) / 3 < 200 ? 1 : 0;
        row += dark;
        I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + row;
      }
    }
    return {
      I: I,
      w: w,
      h: h,
      s: s,
      sum: function (x0, y0, x1, y1) {
        x0 = Math.max(0, Math.floor(x0 * s));
        y0 = Math.max(0, Math.floor(y0 * s));
        x1 = Math.min(w, Math.ceil(x1 * s));
        y1 = Math.min(h, Math.ceil(y1 * s));
        if (x1 <= x0 || y1 <= y0) return 0;
        var W1 = w + 1;
        return I[y1 * W1 + x1] - I[y0 * W1 + x1] - I[y1 * W1 + x0] + I[y0 * W1 + x0];
      }
    };
  };

  /* ---------- views: the connected pieces of line work (a view with its dimension lines), found on a coarse grid ---------- */
  B.views = function (pg, res) {
    var W = pg.W,
      H = pg.H,
      C = 4,
      gw = Math.ceil(W / C) + 1,
      gh = Math.ceil(H / C) + 1,
      M = res.M || 30,
      occ = {},
      ids = [];
    function mark(x, y) {
      var k = Math.floor(x / C) + Math.floor(y / C) * gw;
      if (!occ[k]) {
        occ[k] = 1;
        ids.push(k);
      }
    }
    pg.segs.forEach(function (s) {
      var dx = s[2] - s[0],
        dy = s[3] - s[1],
        L = Math.hypot(dx, dy),
        cx = (s[0] + s[2]) / 2,
        cy = (s[1] + s[3]) / 2;
      if (L < 1.5 || L > Math.max(W, H) * 0.6) return;
      if (cx < M || cx > W - M || cy < M || cy > H - M) return;
      if (res.tb && cx > res.tb.x0 && cx < res.tb.x1 && cy > res.tb.y0 && cy < res.tb.y1) return;
      for (var i = 0; i < (res.tabs || []).length; i++) {
        var t = res.tabs[i];
        if (cx > t.x0 && cx < t.x1 && cy > t.y0 && cy < t.y1) return;
      }
      var n = Math.max(1, Math.ceil(L / 2));
      for (var j = 0; j <= n; j++) mark(s[0] + (dx * j) / n, s[1] + (dy * j) / n);
    });
    var par = {};
    function fd(k) {
      while (par[k] !== k) {
        par[k] = par[par[k]];
        k = par[k];
      }
      return k;
    }
    ids.forEach(function (k) {
      par[k] = k;
    });
    ids.forEach(function (k) {
      var x = k % gw,
        y = (k - x) / gw;
      for (var dy = 0; dy <= 2; dy++)
        for (var dx = -2; dx <= 2; dx++) {
          if (dy === 0 && dx <= 0) continue;
          var q = x + dx + (y + dy) * gw;
          if (occ[q]) {
            var a = fd(k),
              b = fd(q);
            if (a !== b) par[a] = b;
          }
        }
    });
    var cm = {};
    ids.forEach(function (k) {
      var r = fd(k),
        x = k % gw,
        y = (k - x) / gw,
        c = (cm[r] = cm[r] || { x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9, n: 0, cells: [] });
      c.x0 = Math.min(c.x0, x * C);
      c.y0 = Math.min(c.y0, y * C);
      c.x1 = Math.max(c.x1, x * C + C);
      c.y1 = Math.max(c.y1, y * C + C);
      c.n++;
      c.cells.push(k);
    });
    var V = Object.keys(cm)
      .map(function (k) {
        return cm[k];
      })
      .filter(function (c) {
        return Math.max(c.x1 - c.x0, c.y1 - c.y0) >= 60 && c.n >= 60;
      });
    /* a small piece of line work that sits inside the box of a bigger view (a slot, a hidden hole, the inside of a section) belongs to that view */
    V.sort(function (a, b) {
      return (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0);
    });
    V = V.filter(function (v, i) {
      var cx = (v.x0 + v.x1) / 2,
        cy = (v.y0 + v.y1) / 2;
      for (var j = 0; j < i; j++) {
        var h = V[j];
        if (h.gone) continue;
        if (cx > h.x0 && cx < h.x1 && cy > h.y0 && cy < h.y1) {
          h.cells = h.cells.concat(v.cells);
          v.gone = 1;
          return false;
        }
      }
      return true;
    });
    /* rows: views whose centre lies inside the height of the first view of the row stand side by side */
    V.sort(function (a, b) {
      return a.y0 - b.y0;
    });
    var rows = [];
    V.forEach(function (v) {
      var cy = (v.y0 + v.y1) / 2;
      for (var i = 0; i < rows.length; i++) {
        var f = rows[i][0];
        if (cy >= f.y0 && cy <= f.y1) {
          rows[i].push(v);
          return;
        }
      }
      rows.push([v]);
    });
    var rk = 0,
      out = [];
    rows.forEach(function (r) {
      r.sort(function (a, b) {
        return a.x0 - b.x0;
      });
      r.forEach(function (v) {
        v.rank = rk++;
        out.push(v);
      });
    });
    out.occ = occ;
    out.gw = gw;
    out.C = C;
    return out;
  };
  B.viewOf = function (VW, x, y) {
    if (!VW.length) return null;
    var C = VW.C,
      gw = VW.gw,
      cx = Math.floor(x / C),
      cy = Math.floor(y / C),
      owner = {};
    /* nearest line work of a view, searched in growing rings up to about 70 pt; otherwise the nearest view box */
    if (!VW.own) {
      VW.own = {};
      VW.forEach(function (v) {
        v.cells.forEach(function (k) {
          VW.own[k] = v;
        });
      });
    }
    var R = Math.ceil(70 / C);
    for (var r = 0; r <= R; r++) {
      var best = null;
      for (var dy = -r; dy <= r; dy++)
        for (var dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          var o = VW.own[cx + dx + (cy + dy) * gw];
          if (o) return o;
        }
    }
    var bd = 1e9,
      bv = null;
    VW.forEach(function (v) {
      var gx = Math.max(0, v.x0 - x, x - v.x1),
        gy = Math.max(0, v.y0 - y, y - v.y1),
        d = Math.hypot(gx, gy);
      if (d < bd) {
        bd = d;
        bv = v;
      }
    });
    return bv;
  };

  B.paperMm = function (n) {
    return (
      { A4: [297, 210], A3: [420, 297], A2: [594, 420], A1: [841, 594], A0: [1189, 841] }[n] || [420, 297]
    );
  };
  B.place = function (pg, res, ink) {
    var items = res.items,
      W = pg.W,
      H = pg.H,
      placed = [];
    /* text that leaves no ink on the page (white, hidden or clipped) is not on the drawing: no balloon for it */
    for (var ii = items.length - 1; ii >= 0; ii--) {
      var q = items[ii];
      if (q.kind === 'dim' || q.kind === 'hole' || q.kind === 'note' || q.kind === 'finish') {
        if (ink.sum(q.x0 - 1, q.y0 - 1, q.x1 + 1, q.y1 + 1) <= 0) items.splice(ii, 1);
      }
    }
    /* reading order: bands from the top, left to right */
    var band = Math.max(30, res.med * 5);
    function oy(i) {
      return i.oy != null ? i.oy : i.y0;
    }
    function ox(i) {
      return i.ox != null ? i.ox : i.x0;
    }
    /* numbering rule: view by view (top row left to right, then the next row), and inside each view clockwise from 12 o'clock until the circle is complete */
    var VW = B.views(pg, res);
    res.views = VW;
    items.forEach(function (it) {
      var px = it.ox != null ? it.ox + Math.min(40, (it.x1 - it.x0) / 2) : (it.x0 + it.x1) / 2,
        py = it.oy != null ? it.oy + 4 : (it.y0 + it.y1) / 2,
        v = B.viewOf(VW, px, py);
      it.vi = v ? v.rank : -1;
      if (v) {
        var cx = (v.x0 + v.x1) / 2,
          cy = (v.y0 + v.y1) / 2,
          an = Math.atan2(px - cx, -(py - cy));
        if (an < 0) an += 2 * Math.PI;
        it.va = an;
      } else it.va = 0;
    });
    items.sort(function (a, b) {
      if (a.vi !== b.vi) {
        if (a.vi < 0) return 1;
        if (b.vi < 0) return -1;
        return a.vi - b.vi;
      }
      if (a.vi < 0) {
        var ra = Math.round(oy(a) / band),
          rb = Math.round(oy(b) / band);
        return ra - rb || ox(a) - ox(b) || a.y0 - b.y0;
      }
      return (Math.abs(a.va - b.va) > 1e-6 ? a.va - b.va : 0) || a.y0 - b.y0 || a.x0 - b.x0;
    });
    var ang = [];
    for (var a = 0; a < 24; a++) ang.push((a * Math.PI) / 12);
    items.forEach(function (it) {
      var cx = (it.x0 + it.x1) / 2,
        cy = (it.y0 + it.y1) / 2,
        hw = (it.x1 - it.x0) / 2,
        hh = (it.y1 - it.y0) / 2,
        best = null;
      /* one balloon size for the whole drawing, about 0.6 of the median text height (v0.66: was up to 3x the text height, which cluttered busy drawings) (short side of the box = text height, also for rotated text) */
      var th = Math.max(res.med * 0.7, Math.min(res.med * 1.8, Math.min(hw, hh) * 2)),
        R = res.R0 || res.med * 0.75;
      /* balloons scale with the text of THIS drawing (same size relative to the text on any sheet), so they print in proportion on A4, A3 or whatever the drawing is scaled to: no paper size needed */ if (
        it.kind === 'hole'
      )
        R *= 0.9;
      [R * 0.4, R * 1.2, R * 2.2, R * 3.4, R * 5].forEach(function (extra, ei) {
        ang.forEach(function (t, ti) {
          /* the point on the edge of the item's box in direction t, pushed out by the balloon radius + extra */
          var dx = Math.cos(t),
            dy = Math.sin(t),
            sx = hw > 0 ? hw / Math.max(1e-6, Math.abs(dx)) : 1e9,
            sy = hh > 0 ? hh / Math.max(1e-6, Math.abs(dy)) : 1e9,
            e = Math.min(sx, sy);
          var px = cx + dx * (e + R + extra),
            py = cy + dy * (e + R + extra);
          if (px < R + 3 || px > W - R - 3 || py < R + 3 || py > H - R - 3) return;
          var inkv = ink.sum(px - R, py - R, px + R, py + R) / (4 * R * R * ink.s * ink.s);
          var pen = inkv * 100 + ei * 3 + (ti % 6 === 0 ? 0 : 0.4);
          /* nicer directions: up-right and up first, then right, left */
          pen += Math.abs(Math.atan2(-dy, dx) - Math.PI / 4) * 0.9;
          /* stacked callout lines: keep the balloon level with its own line (left or right end), not above or below where it would sit on the next line */
          if (it.kind === 'hole') pen += Math.abs(dy) * 40;
          /* a hole callout with its fit and limits: the balloon goes at the start, beside the hole size, not out at THRU */
          if (it.kind === 'hole' && it.tol && dx > 0) pen += 30;
          if (it.kind === 'note') {
            pen += Math.abs(dy) * 25;
            if (ei === 0) pen += 40;
          } /* a written note: beside it, clear of its text */
          for (var k = 0; k < placed.length; k++) {
            var q = placed[k],
              dd = Math.hypot(q.x - px, q.y - py);
            if (dd < (R + q.r) * 1.1) pen += 60;
          }
          /* never sit on top of another characteristic */
          for (var m = 0; m < items.length; m++) {
            var o = items[m];
            if (o === it) continue;
            if (px + R > o.x0 && px - R < o.x1 && py + R > o.y0 && py - R < o.y1) pen += 50;
          }
          if (!best || pen < best.pen)
            best = { pen: pen, x: px, y: py, ex: cx + dx * e, ey: cy + dy * e, dx: dx, dy: dy };
        });
      });
      if (!best) {
        best = {
          x: Math.min(W - R - 3, Math.max(R + 3, cx + hw + R + 3)),
          y: Math.max(R + 3, cy - hh - R - 3),
          ex: cx,
          ey: cy,
          dx: 1,
          dy: 0,
          pen: 999
        };
      }
      it.bx = best.x;
      it.by = best.y;
      it.ex = best.ex;
      it.ey = best.ey;
      it.R = R;
      placed.push({ x: best.x, y: best.y, r: R });
    });
    return items;
  };

  /* ---------- 4. whole file ---------- */
  function canvasOf(page, S) {
    var vp = page.getViewport({ scale: S }),
      cv = document.createElement('canvas');
    cv.width = Math.round(vp.width);
    cv.height = Math.round(vp.height);
    var cx = cv.getContext('2d');
    cx.fillStyle = '#fff';
    cx.fillRect(0, 0, cv.width, cv.height);
    return page.render({ canvasContext: cx, viewport: vp }).promise.then(function () {
      return cv;
    });
  }
  B.annotate = function (PDFLib, out, font, pgs, opt) {
    var N = PDFLib.PDFName,
      ctx = out.context,
      cat = out.catalog;
    var ocg =
      (opt && opt.ocg) ||
      ctx.register(
        ctx.obj({ Type: 'OCG', Name: PDFLib.PDFHexString.fromText('Balloons (FO)'), Intent: 'View' })
      );
    var fresh = !(opt && opt.ocg);
    if (fresh)
      try {
        var ocp = cat.lookup(N.of('OCProperties'));
        if (ocp && ocp.lookup) {
          var og = ocp.lookup(N.of('OCGs'));
          if (og && og.push) og.push(ocg);
          var dd = ocp.lookup(N.of('D'));
          if (dd && dd.lookup) {
            ['ON', 'Order'].forEach(function (k) {
              var ar = dd.lookup(N.of(k));
              if (ar && ar.push) ar.push(ocg);
            });
          }
        } else cat.set(N.of('OCProperties'), ctx.obj({ OCGs: [ocg], D: { Order: [ocg], ON: [ocg] } }));
      } catch (e) {
        cat.set(N.of('OCProperties'), ctx.obj({ OCGs: [ocg], D: { Order: [ocg], ON: [ocg] } }));
      }
    if (fresh)
      try {
        var af = cat.lookup(N.of('AcroForm'));
        if (!af || !af.lookup) {
          cat.set(N.of('AcroForm'), ctx.obj({ Fields: [], DR: { Font: { HelvB: font.ref } } }));
        } else {
          var dr = af.lookup(N.of('DR'));
          if (!dr || !dr.lookup) {
            af.set(N.of('DR'), ctx.obj({ Font: { HelvB: font.ref } }));
          } else {
            var fd = dr.lookup(N.of('Font'));
            if (fd && fd.set) fd.set(N.of('HelvB'), font.ref);
            else dr.set(N.of('Font'), ctx.obj({ HelvB: font.ref }));
          }
        }
      } catch (e) {}
    var K = 0.5523,
      n2 = function (v) {
        return (Math.round(v * 100) / 100).toString();
      };
    function form(w, h, body) {
      return ctx.register(
        ctx.stream(body, {
          Type: 'XObject',
          Subtype: 'Form',
          BBox: [0, 0, w, h],
          Resources: { Font: { HelvB: font.ref } }
        })
      );
    }
    var uid = (opt && opt.uid) || 0;
    pgs.forEach(function (p) {
      var pg = out.getPage(p.pn - 1);
      function add(d) {
        pg.node.addAnnot(ctx.register(ctx.obj(d)));
      }
      p.items.forEach(function (it) {
        var c = it.c,
          R = it.R,
          id = 'FO' + ++uid + '-' + it.no,
          sub = 'Balloon ' + it.no;
        if (it.e) {
          var e = it.e,
            a = it.vp
              ? (function () {
                  var q = it.vp.convertToPdfPoint(it.bx + it.ux * R, it.by + it.uy * R);
                  return { x: q[0], y: q[1] };
                })()
              : (function () {
                  var d = Math.hypot(e.x - c.x, e.y - c.y);
                  return { x: c.x + ((e.x - c.x) / d) * R, y: c.y + ((e.y - c.y) / d) * R };
                })(),
            x0 = Math.min(a.x, e.x) - 1,
            y0 = Math.min(a.y, e.y) - 1,
            x1 = Math.max(a.x, e.x) + 1,
            y1 = Math.max(a.y, e.y) + 1;
          var ap = form(
            x1 - x0,
            y1 - y0,
            '.83 0 0 RG .55 w ' +
              n2(a.x - x0) +
              ' ' +
              n2(a.y - y0) +
              ' m ' +
              n2(e.x - x0) +
              ' ' +
              n2(e.y - y0) +
              ' l S'
          );
          add({
            Type: 'Annot',
            Subtype: 'Line',
            Rect: [x0, y0, x1, y1],
            L: [a.x, a.y, e.x, e.y],
            LE: ['None', 'None'],
            C: [0.83, 0, 0],
            BS: { W: 0.55 },
            F: 4,
            OC: ocg,
            NM: PDFLib.PDFString.of(id + '-line'),
            Subj: PDFLib.PDFString.of(sub + ' leader'),
            T: PDFLib.PDFString.of('FO'),
            Contents: PDFLib.PDFString.of(sub + ' leader'),
            AP: { N: ap }
          });
        }
        var r1 = R + 1,
          cp =
            '1 1 1 rg .83 0 0 RG .7 w ' +
            n2(r1 + R) +
            ' ' +
            n2(r1) +
            ' m ' +
            [
              [r1 + R, r1 + R * K, r1 + R * K, r1 + R, r1, r1 + R],
              [r1 - R * K, r1 + R, r1 - R, r1 + R * K, r1 - R, r1],
              [r1 - R, r1 - R * K, r1 - R * K, r1 - R, r1, r1 - R],
              [r1 + R * K, r1 - R, r1 + R, r1 - R * K, r1 + R, r1]
            ]
              .map(function (q) {
                return q.map(n2).join(' ') + ' c';
              })
              .join(' ') +
            ' B';
        add({
          Type: 'Annot',
          Subtype: 'Circle',
          Rect: [c.x - r1, c.y - r1, c.x + r1, c.y + r1],
          C: [0.83, 0, 0],
          IC: [1, 1, 1],
          BS: { W: 0.7 },
          F: 4,
          OC: ocg,
          NM: PDFLib.PDFString.of(id + '-circle'),
          Subj: PDFLib.PDFString.of(sub + ' circle'),
          T: PDFLib.PDFString.of('FO2'),
          Contents: PDFLib.PDFString.of(sub + ' circle'),
          AP: { N: form(r1 * 2, r1 * 2, cp) }
        });
        var t = String(it.no),
          fs = R * (t.length > 2 ? 0.95 : t.length > 1 ? 1.15 : 1.35),
          w = font.widthOfTextAtSize(t, fs);
        add({
          Type: 'Annot',
          Subtype: 'FreeText',
          Rect: [c.x - R, c.y - R, c.x + R, c.y + R],
          Contents: PDFLib.PDFString.of(t),
          DA: PDFLib.PDFString.of('/HelvB ' + n2(fs) + ' Tf .83 0 0 rg'),
          Q: 1,
          BS: { W: 0 },
          F: 4,
          OC: ocg,
          NM: PDFLib.PDFString.of(id + '-no'),
          Subj: PDFLib.PDFString.of(sub + ' number'),
          T: PDFLib.PDFString.of('FO'),
          AP: {
            N: form(
              R * 2,
              R * 2,
              'BT /HelvB ' +
                n2(fs) +
                ' Tf .83 0 0 rg ' +
                n2(R - w / 2) +
                ' ' +
                n2(R - fs * 0.36) +
                ' Td (' +
                t +
                ') Tj ET'
            )
          }
        });
      });
    });
    return ocg;
  };
  /* the "kind" of a piece of text: digits all become 9, so "THRU ALL 12.5" and "THRU ALL 8.0" are the same kind. Numbers on their own are never learned (that would switch off real dimensions). */
  B.sig = function (t) {
    return String(t || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase()
      .replace(/[0-9]/g, '9');
  };
  B.sigOk = function (sig, k) {
    return sig.replace(/[9 .,]/g, '').length >= (k === 'ignore' ? 3 : 2);
  };
  /* read the balloons of a ballooned PDF back from its annotations (for the editor) */
  B.readAnnots = function (PDFLib, doc) {
    var N = PDFLib.PDFName,
      out = { pages: [], ocg: null };
    function txt(d, k) {
      var v = d.lookup(N.of(k));
      return v && v.decodeText ? v.decodeText() : '';
    }
    function nums(d, k) {
      var a = d.lookup(N.of(k));
      return a && a.asArray
        ? a.asArray().map(function (x) {
            return x.asNumber();
          })
        : null;
    }
    doc.getPages().forEach(function (pg, pi) {
      var items = {},
        ar = pg.node.Annots();
      if (ar)
        for (var i = 0; i < ar.size(); i++) {
          var d = ar.lookup(i);
          if (!d || !d.lookup) continue;
          var nm = txt(d, 'NM'),
            sj = txt(d, 'Subj'),
            m = /^Balloon (\d+) (circle|number|leader)$/.exec(sj);
          if (!/^FO/.test(nm) || !m) continue;
          var no = +m[1],
            it = items[no + '#' + nm.replace(/^FO\d+-\d+-/, '')] || null;
          /* group the 3 parts of one balloon by their sequence id (FO<seq>-<no>-part) */
          var seq = /^FO(\d+)-/.exec(nm);
          seq = seq ? seq[1] : '';
          var key = seq + '#' + no;
          it = items[key] = items[key] || { no: no, R: 0, c: null, e: null };
          if (!out.ocg) {
            var oc = d.get(N.of('OC'));
            if (oc) out.ocg = oc;
          }
          if (m[2] === 'circle') {
            var rc = nums(d, 'Rect');
            it.c = { x: (rc[0] + rc[2]) / 2, y: (rc[1] + rc[3]) / 2 };
            it.R = (rc[2] - rc[0]) / 2 - 1;
            it.old = txt(d, 'T') !== 'FO2';
          } else if (m[2] === 'leader') {
            var l = nums(d, 'L');
            it.e = { x: l[2], y: l[3] };
          }
        }
      out.pages.push(
        Object.keys(items)
          .map(function (k) {
            return items[k];
          })
          .filter(function (it) {
            return it.c;
          })
          .sort(function (a, b) {
            return a.no - b.no;
          })
      );
    });
    return out;
  };
  B.strip = function (PDFLib, doc) {
    var N = PDFLib.PDFName,
      ctx = doc.context;
    doc.getPages().forEach(function (pg) {
      var ar = pg.node.Annots();
      if (!ar) return;
      var keep = [];
      for (var i = 0; i < ar.size(); i++) {
        var d = ar.lookup(i),
          nm = '';
        try {
          var v = d && d.lookup && d.lookup(N.of('NM'));
          nm = v && v.decodeText ? v.decodeText() : '';
        } catch (e) {}
        if (!/^FO\d+-/.test(nm)) keep.push(ar.get(i));
      }
      pg.node.set(N.of('Annots'), ctx.obj(keep));
    });
  };
  /* The drawing's own general tolerance, read from its title block ("UNQUOTED TOLERANCES: DIMENSIONS ±0.1", "GENERAL TOLERANCES ISO 2768-m").
     Returns { lin: 0.1 } (a flat +/- in mm), { iso: 'm' } or null. The angle line is ignored. */
  function detectGen(pages) {
    var NUM = /(?:±|\+\s*\/?\s*-)\s*(\d*\.?\d+)/,
      ANCH = /UNQUOTED|UNSPECIFIED|UNTOLERANCED|GENERAL\s+TOLERANC|TOLERANCES?\s*:?\s*$/i,
      best = null;
    pages.forEach(function (p) {
      var T = ((p.d && p.d.text) || []).filter(function (t) {
          return t.s && Math.abs(t.ang || 0) < 0.1;
        }),
        anch = T.filter(function (t) {
          return ANCH.test(t.s);
        });
      if (!anch.length) return;
      T.forEach(function (t) {
        if (!/^\s*(LINEAR\s+)?DIMENSIONS?\b/i.test(t.s) || t.s.length > 40) return;
        var cx = (t.x0 + t.x1) / 2,
          cy = (t.y0 + t.y1) / 2,
          near = Math.min.apply(
            null,
            anch.map(function (a) {
              return Math.hypot((a.x0 + a.x1) / 2 - cx, (a.y0 + a.y1) / 2 - cy);
            })
          );
        if (near > 500) return;
        var m = NUM.exec(t.s);
        if (!m) {
          var row = T.filter(function (o) {
            return (
              o !== t &&
              Math.abs((o.y0 + o.y1) / 2 - cy) < (t.sz || 8) * 0.9 &&
              o.x0 >= t.x1 - 2 &&
              NUM.test(o.s)
            );
          }).sort(function (x, y) {
            return x.x0 - y.x0;
          })[0];
          m = row ? NUM.exec(row.s) : null;
        }
        var v = m ? parseFloat(m[1]) : NaN;
        if (v > 0 && v <= 2 && (!best || near < best.near)) best = { lin: v, near: near };
      });
    });
    if (best) return { lin: best.lin };
    for (var i = 0; i < pages.length; i++) {
      var txt = ((pages[i].d && pages[i].d.text) || [])
        .map(function (t) {
          return t.s;
        })
        .join(' ');
      var im = /2768[\s\-–]*([mfcMFC])(?:[kK]|\b)/.exec(txt);
      if (im) return { iso: im[1].toLowerCase() };
    }
    return null;
  }
  B.detectGen = detectGen;
  /* ---- revision carry-over: number a NEW revision with the numbers of the OLD, already ballooned one ----
     The old drawing is a ballooned PDF made here (balloons on the FO layer). For each old balloon we read which dimension it points at
     (the text of the nearest dimension on the old drawing), then give the same number to the same text on the new drawing.
     Matching is by the text first; when the same text appears several times (R2, 4x) the nearest one on the same page wins.
     Dimensions that exist only on the new drawing get the next free numbers (highest old number + 1, +2 ...), whatever page they are on.
     Old numbers whose dimension is no longer on the new drawing are NOT reused; they are reported so QC knows they have gone. */
  function nkey(s) {
    return String(s == null ? '' : s)
      .replace(/\s+/g, '')
      .replace(/,/g, '.')
      .toUpperCase();
  }
  /* Balloons stamped by hand (Acrobat/Foxit "Num..Stamp" style stamps): a Stamp annotation whose appearance holds the number as text
     inside nested form objects. There is no leader, so the stamp's centre is where the balloon sits. */
  B.readStamps = function (PDFLib, doc) {
    var N = PDFLib.PDFName,
      pages = [];
    function bytesToStr(u8) {
      var t = '';
      for (var i = 0; i < u8.length; i++) t += String.fromCharCode(u8[i]);
      return t;
    }
    function strings(c) {
      var out = [],
        bt = /BT([\s\S]*?)ET/g,
        m;
      while ((m = bt.exec(c))) {
        var re = /\(((?:\\.|[^\\()])*)\)/g,
          q;
        while ((q = re.exec(m[1])))
          out.push(
            q[1].replace(/\\([()\\])/g, '$1').replace(/\\(\d{1,3})/g, function (x, o) {
              return String.fromCharCode(parseInt(o, 8));
            })
          );
      }
      return out.join('');
    }
    function numberOf(st, depth, budget) {
      if (!st || depth > 6 || budget.n-- <= 0) return null;
      var c = '';
      try {
        c = bytesToStr(PDFLib.decodePDFRawStream(st).decode());
      } catch (e) {
        return null;
      }
      var t = strings(c).replace(/\s+/g, '');
      if (/^\d{1,3}$/.test(t)) return +t;
      var res = st.dict && st.dict.lookup(N.of('Resources')),
        xo = res && res.lookup ? res.lookup(N.of('XObject')) : null;
      if (xo && xo.keys)
        for (var ks = xo.keys(), i = 0; i < ks.length; i++) {
          var r = numberOf(xo.lookup(ks[i]), depth + 1, budget);
          if (r != null) return r;
        }
      return null;
    }
    doc.getPages().forEach(function (pg) {
      var list = [],
        ar = pg.node.Annots();
      if (ar)
        for (var i = 0; i < ar.size(); i++) {
          var d = ar.lookup(i);
          if (!d || !d.lookup) continue;
          var st = d.lookup(N.of('Subtype'));
          if (!st || st.toString() !== '/Stamp') continue;
          var rc = d.lookup(N.of('Rect')),
            ap = d.lookup(N.of('AP')),
            n = ap && ap.lookup ? ap.lookup(N.of('N')) : null;
          if (!rc || !rc.asArray || !n) continue;
          rc = rc.asArray().map(function (x) {
            return x.asNumber();
          });
          var no = numberOf(n, 0, { n: 40 });
          if (no == null || no < 1) continue;
          list.push({
            no: no,
            R: Math.min(rc[2] - rc[0], rc[3] - rc[1]) / 2,
            c: { x: (rc[0] + rc[2]) / 2, y: (rc[1] + rc[3]) / 2 },
            e: null,
            stamp: true
          });
        }
      pages.push(list);
    });
    return pages;
  };
  B.carryRead = function (L, PDFLib, oldBytes, say, opt) {
    opt = opt || {};
    return PDFLib.PDFDocument.load(oldBytes, { ignoreEncryption: true, updateMetadata: false }).then(
      function (od) {
        var an = B.readAnnots(PDFLib, od),
          total = 0,
          stamps = B.readStamps(PDFLib, od);
        /* own balloons and hand-stamped ones can be mixed on the same drawing */
        stamps.forEach(function (sl, pi) {
          if (sl.length) an.pages[pi] = (an.pages[pi] || []).concat(sl);
        });
        an.pages.forEach(function (p) {
          total += p.length;
        });
        if (!total) return { old: [], total: 0 };
        /* read the old drawing exactly the way the new one is read, so the same dimension has the same text and the same filtering on both */
        return B.run(
          oldBytes,
          L,
          PDFLib,
          function (m, f) {
            if (say) say('Old drawing: ' + m, (f || 0) * 0.4);
          },
          { dry: true, rules: opt.rules, paper: opt.paper }
        ).then(function (dry) {
          var old = [];
          an.pages.forEach(function (list, pi) {
            var pg = null;
            dry.pages.forEach(function (q) {
              if (q.pn === pi + 1) pg = q;
            });
            /* every old balloon is tied to ONE item: the nearest item that no nearer balloon has already taken (two stamps beside two different radii must not both land on the first one) */
            var cand = [],
              got = {};
            list.forEach(function (b, bi) {
              if (!pg) return;
              var P = b.e || b.c,
                v = pg.d.vp.convertToViewportPoint(P.x, P.y),
                tol = b.stamp ? Math.max(pg.res.med * 8, 40) : Math.max(pg.res.med * 4, 12);
              pg.res.items.forEach(function (it, ii) {
                var dx = v[0] < it.x0 ? it.x0 - v[0] : v[0] > it.x1 ? v[0] - it.x1 : 0,
                  dy = v[1] < it.y0 ? it.y0 - v[1] : v[1] > it.y1 ? v[1] - it.y1 : 0,
                  dd = Math.hypot(dx, dy);
                if (dd <= tol) cand.push({ bi: bi, ii: ii, d: dd });
              });
            });
            cand.sort(function (a, b) {
              return a.d - b.d;
            });
            var usedI = {};
            cand.forEach(function (c) {
              if (got[c.bi] != null || usedI[c.ii]) return;
              got[c.bi] = c.ii;
              usedI[c.ii] = 1;
            });
            /* a balloon left over (two stamps on one item) falls back to its nearest item */
            cand.forEach(function (c) {
              if (got[c.bi] == null) got[c.bi] = c.ii;
            });
            list.forEach(function (b, bi) {
              var best = got[bi] != null ? pg.res.items[got[bi]] : null;
              if (best)
                old.push({
                  no: b.no,
                  pg: pi + 1,
                  s: best.s || '',
                  key: nkey(best.s),
                  fx: (best.x0 + best.x1) / 2 / pg.d.vp.width,
                  fy: (best.y0 + best.y1) / 2 / pg.d.vp.height,
                  ar: pg.d.vp.height / pg.d.vp.width
                });
              else old.push({ no: b.no, pg: pi + 1, s: '', key: '', fx: -1, fy: -1, ar: 1 });
            });
          });
          var rs = [];
          an.pages.forEach(function (l) {
            l.forEach(function (b) {
              if (b.R > 0) rs.push(b.R);
            });
          });
          rs.sort(function (a, b) {
            return a - b;
          });
          return { old: old, total: total, R: rs.length ? rs[Math.floor(rs.length / 2)] : 0 };
        });
      }
    );
  };
  /* gives every new item its number; returns what was kept, added and lost */
  function carryNumbers(pages, prev) {
    var news = [],
      pairs = [],
      usedN = {},
      usedO = {},
      kept = 0,
      maxOld = 0,
      added = [],
      lost = [];
    pages.forEach(function (p) {
      p.res.items.forEach(function (it) {
        news.push({
          it: it,
          pn: p.pn,
          key: nkey(it.s),
          fx: (it.x0 + it.x1) / 2 / p.d.vp.width,
          fy: (it.y0 + it.y1) / 2 / p.d.vp.height,
          ar: p.d.vp.height / p.d.vp.width
        });
      });
    });
    prev.old.forEach(function (o) {
      if (o.no > maxOld) maxOld = o.no;
    });
    news.forEach(function (n, i) {
      if (!n.key) return;
      prev.old.forEach(function (o, j) {
        if (o.key === n.key)
          pairs.push({
            i: i,
            j: j,
            c: (o.pg === n.pn ? 0 : 3) + Math.hypot(n.fx - o.fx, (n.fy - o.fy) * n.ar)
          });
      });
    });
    pairs.sort(function (a, b) {
      return a.c - b.c;
    });
    function take(q) {
      if (usedN[q.i] || usedO[q.j]) return;
      usedN[q.i] = usedO[q.j] = 1;
      news[q.i].it.no = prev.old[q.j].no;
      news[q.i].it.isnew = false;
      kept++;
    }
    pairs.forEach(take);
    /* items with no readable text (frames, symbols): same page and the same spot */
    pairs = [];
    news.forEach(function (n, i) {
      if (n.key || usedN[i]) return;
      prev.old.forEach(function (o, j) {
        if (o.key || o.fx < 0 || usedO[j] || o.pg !== n.pn) return;
        var c = Math.hypot(n.fx - o.fx, (n.fy - o.fy) * n.ar);
        if (c <= 0.03) pairs.push({ i: i, j: j, c: c });
      });
    });
    pairs.sort(function (a, b) {
      return a.c - b.c;
    });
    pairs.forEach(take);
    /* the same detail with a changed value (3.3 became 3.4): same page, same spot, same kind of text, so it keeps its number */
    var changed = [];
    /* what stays the same when only the figures change: the letters and signs (in any order) and how many figures there are */
    function shape(t) {
      t = String(t || '');
      return (
        t
          .replace(/[0-9\s,.]+/g, '')
          .toUpperCase()
          .split('')
          .sort()
          .join('') +
        '|' +
        (t.match(/\d+(?:[.,]\d+)?/g) || []).length
      );
    }
    pairs = [];
    news.forEach(function (n, i) {
      if (usedN[i] || !n.key || !/\d/.test(n.key)) return;
      prev.old.forEach(function (o, j) {
        if (usedO[j] || !o.key || !/\d/.test(o.key) || o.fx < 0 || o.pg !== n.pn) return;
        if (shape(o.s) !== shape(n.it.s)) return;
        var c = Math.hypot(n.fx - o.fx, (n.fy - o.fy) * n.ar);
        if (c <= 0.04) pairs.push({ i: i, j: j, c: c });
      });
    });
    pairs.sort(function (a, b) {
      return a.c - b.c;
    });
    pairs.forEach(function (q) {
      if (usedN[q.i] || usedO[q.j]) return;
      take(q);
      changed.push({ no: prev.old[q.j].no, from: prev.old[q.j].s, to: news[q.i].it.s, pg: news[q.i].pn });
    });
    var nx = maxOld;
    news.forEach(function (n, i) {
      if (usedN[i]) return;
      n.it.no = ++nx;
      n.it.isnew = true;
      added.push(n.it.no);
    });
    prev.old.forEach(function (o, j) {
      if (!usedO[j]) lost.push({ no: o.no, pg: o.pg, s: o.s });
    });
    lost.sort(function (a, b) {
      return a.no - b.no;
    });
    return {
      kept: kept,
      added: added,
      lost: lost,
      changed: changed,
      oldCount: prev.old.length,
      firstNew: maxOld + 1
    };
  }
  /* which old-revision file belongs to a new drawing? same name once "_FO", the revision letter/number and punctuation are taken off.
     One old file with one new drawing is always a pair. olds: [{name:...}]; returns one of them or null. */
  B.baseName = function (n) {
    return String(n || '')
      .replace(/\.pdf$/i, '')
      .replace(/[\s_-]FO([\s_-]*(DRW|DRAWING))?$/i, '')
      .replace(/[\s._-]*(rev(ision)?|issue)[\s._-]*[a-z0-9]{1,3}\b/gi, '')
      .replace(/[\s._-]+[a-z0-9]$/i, '')
      .replace(/\(\d+\)/g, '')
      .replace(/[^a-z0-9]/gi, '')
      .toLowerCase();
  };
  B.pairOld = function (newName, olds, onlyOne) {
    if (!olds || !olds.length) return null;
    if (onlyOne && olds.length === 1) return olds[0];
    var k = B.baseName(newName),
      best = null;
    if (k.length < 3) return null;
    olds.forEach(function (o) {
      var q = B.baseName(o.name);
      if (
        q.length >= 3 &&
        (q === k || (Math.min(q.length, k.length) >= 5 && (q.indexOf(k) === 0 || k.indexOf(q) === 0)))
      )
        if (!best || q === k) best = o;
    });
    return best;
  };
  B.run = function (bytes, L, PDFLib, progress, opt) {
    opt = opt || {};
    B.rules = opt.rules || B.rules || null;
    var say = progress || function () {};
    B.target = opt.paper || 'A3';
    return L.getDocument({ data: new Uint8Array(bytes.slice(0)) }).promise.then(function (doc) {
      var n = Math.min(doc.numPages, opt.maxPages || 200),
        prevR = 0,
        pages = [],
        seen = {},
        k = 1,
        errs = []; /* every page of the drawing; no 12-page limit any more */
      function one() {
        if (k > n) return Promise.resolve();
        var pn = k++;
        say('Reading page ' + pn + ' of ' + n, (pn - 1) / n);
        return doc
          .getPage(pn)
          .then(function (pg) {
            return B.read(L, pg).then(function (d) {
              var res = B.group(d);
              res.items = res.items.filter(function (it) {
                /* a lone diameter sign, X, TYP, M or R with no number is a piece of a dimension, not a dimension: no balloon */
                if (it.kind === 'dim' && it.s && !/\d/.test(it.s)) return false;
                if (it.kind === 'note' || it.kind === 'finish') {
                  var key = it.kind + it.s.replace(/\s+/g, ' ').trim().toUpperCase();
                  if (seen[key]) return false;
                  seen[key] = 1;
                }
                return true;
              });
              var S = Math.min(3, 3600 / Math.max(d.W, d.H));
              return canvasOf(pg, S).then(function (cv) {
                var ink = B.ink(cv, S);
                /* a revision keeps the size of the balloons it came from (a hand stamp is about 22 pt tall) */
                if (prevR) res.R0 = Math.max(res.med * 0.5, Math.min(res.med * 3, prevR));
                B.place(d, res, ink);
                pages.push({ d: d, res: res, pn: pn });
              });
            });
          })
          .catch(function (e) {
            errs.push(pn + ': ' + ((e && e.message) || e));
          })
          .then(one);
      }
      /* which paper shows every dimension? text height on paper = text height in the PDF x the print scale (fit to the sheet). ISO 3098 sets 2.5 mm as the smallest character height. */
      function paperAdvice(p) {
        var mm = 25.4 / 72,
          a = Math.max(p.d.W, p.d.H) * mm,
          b = Math.min(p.d.W, p.d.H) * mm,
          P = [
            ['A4', 297, 210],
            ['A3', 420, 297],
            ['A2', 594, 420],
            ['A1', 841, 594],
            ['A0', 1189, 841]
          ],
          sz = [
            ['A4', 297, 210],
            ['A3', 420, 297],
            ['A2', 594, 420],
            ['A1', 841, 594],
            ['A0', 1189, 841]
          ].filter(function (q) {
            return Math.abs(q[1] - a) < a * 0.03 && Math.abs(q[2] - b) < b * 0.03;
          })[0],
          med = p.res.med * mm,
          small = p.res.p10 * mm,
          R0 = p.res.items.length ? p.res.items[0].R : 8,
          bal = R0 * 1.15 * 0.72 * mm,
          adv = P.map(function (q) {
            var sc = Math.min(q[1] / a, q[2] / b);
            return {
              paper: q[0],
              scale: Math.round(sc * 100),
              med: Math.round(med * sc * 10) / 10,
              small: Math.round(small * sc * 10) / 10,
              bal: Math.round(bal * sc * 10) / 10,
              ok: small * sc >= 2.5 && bal * sc >= 2
            };
          }),
          rec = null;
        for (var i = 0; i < adv.length; i++)
          if (adv[i].ok) {
            rec = adv[i].paper;
            break;
          }
        return {
          page: sz ? sz[0] : Math.round(a) + ' x ' + Math.round(b) + ' mm',
          textMm: Math.round(med * 10) / 10,
          smallMm: Math.round(small * 10) / 10,
          balMm: Math.round(bal * 10) / 10,
          adv: adv,
          rec: rec
        };
      }
      return (opt.prev ? B.carryRead(L, PDFLib, opt.prev, say, opt) : Promise.resolve(null)).then(
        function (prev) {
          if (prev && !prev.total)
            throw new Error(
              'No numbered balloons were found in the old drawing. It must be the _FO.pdf this program gave you (or one saved after editing), or a drawing with numbered balloon stamps.'
            );
          if (prev && prev.R) prevR = prev.R;
          return one().then(function () {
            if (opt.dry) return { pages: pages, dry: true };
            var num = 0,
              carry = null;
            if (prev) carry = carryNumbers(pages, prev);
            pages.forEach(function (p) {
              p.res.items.forEach(function (it) {
                if (!prev) it.no = ++num;
                else num++;
              });
            });
            say('Writing the ballooned PDF', 0.9);
            return PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }).then(
              function (out) {
                return out.embedFont(PDFLib.StandardFonts.HelveticaBold).then(function (font) {
                  /* The balloons are written as ANNOTATIONS on their own layer ("Balloons (FO)"), not burnt into the drawing:
             in any PDF editor (Acrobat, Foxit, Bluebeam, Edge) a balloon can be selected, moved, copied and pasted, its number retyped, or deleted,
             and the whole layer can be switched off in the layers panel. Each balloon = a leader line + a circle + a number text (select all three to move or copy). */
                  B.annotate(
                    PDFLib,
                    out,
                    font,
                    pages.map(function (p) {
                      var vp = p.d.vp;
                      function pt(x, y) {
                        var q = vp.convertToPdfPoint(x, y);
                        return { x: q[0], y: q[1] };
                      }
                      return {
                        pn: p.pn,
                        items: p.res.items.map(function (it) {
                          var d = Math.hypot(it.bx - it.ex, it.by - it.ey);
                          return {
                            no: it.no,
                            R: it.R,
                            c: pt(it.bx, it.by),
                            e: d > it.R + 0.8 ? pt(it.ex, it.ey) : null,
                            ux: d > 0 ? (it.ex - it.bx) / d : 0,
                            uy: d > 0 ? (it.ey - it.by) / d : 0,
                            vp: vp,
                            bx: it.bx,
                            by: it.by
                          };
                        })
                      };
                    })
                  );
                  return out.save().then(function (u8) {
                    return {
                      bytes: u8,
                      gen: detectGen(pages),
                      count: num,
                      carry: carry,
                      paper: pages.length ? paperAdvice(pages[0]) : null,
                      pages: n,
                      total: doc.numPages,
                      errors: errs,
                      perPage: pages.map(function (p) {
                        return p.res.items.length;
                      }),
                      pns: pages.map(function (p) {
                        return p.pn;
                      }),
                      items: pages.map(function (p) {
                        return p.res.items.map(function (i) {
                          return {
                            no: i.no,
                            isnew: !!i.isnew,
                            kind: i.kind,
                            x: i.x0,
                            y: i.y0,
                            s: String(i.s || '').slice(0, 80),
                            fx: Math.max(0, Math.min(1, (i.ex != null ? i.ex : i.bx) / p.d.vp.width)),
                            fy: Math.max(0, Math.min(1, (i.ey != null ? i.ey : i.by) / p.d.vp.height)),
                            ar: p.d.vp.height / p.d.vp.width
                          };
                        });
                      })
                    };
                  });
                });
              }
            );
          });
        }
      );
    });
  };
})();
