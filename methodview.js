/* Method overview of one part revision: operations in order, with the 3D model, video, drawing pages and notes of each. No checklists, no names.
   methodView(hostElement, partNo, rev) -- needs /stlview.js loaded first. Served read-only at /api/lib/method. */
(function () {
  var css = document.createElement('style');
  css.textContent =
    '.mv .ops{display:flex;flex-wrap:wrap;margin:10px 0 4px}.mv .oc{flex:1 1 120px;max-width:200px;margin:0 8px 8px 0;border:1px solid var(--line,#26354f);border-radius:8px;background:rgba(255,255,255,.05);padding:8px 10px;cursor:pointer;color:inherit;font:inherit;text-align:left}.mv .oc.on{background:#2b8be6;border-color:#2b8be6;color:#fff}.mv .oc b{display:block;font-size:15px}.mv .oc i{display:block;font-style:normal;font-size:14px;margin-top:3px;opacity:.9;letter-spacing:.03em}.mv .mo.hid{display:none}.mv .mo{border:1px solid var(--line,#26354f);border-radius:12px;padding:12px 14px;margin-top:10px;background:rgba(255,255,255,.02)}.mv .mh{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:baseline}.mv .mh b{font-size:17px}.mv .mt{color:var(--mu,#8da2bd);font-size:13px}.mv .v3{height:340px;margin-top:8px}.mv video{width:100%;max-height:360px;background:#000;border-radius:8px;margin-top:8px}.mv .pg{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}.mv .pg img{height:120px;border-radius:6px;border:1px solid var(--line,#26354f);background:#fff;cursor:pointer}.mv .nn{margin-top:6px;padding:6px 10px;border-left:3px solid #7f9fcf;background:rgba(127,159,207,.08);border-radius:4px}.mv .rvs span{display:inline-block;margin:0 6px 6px 0;padding:4px 10px;border:1px solid var(--line,#26354f);border-radius:999px;cursor:pointer}.mv .rvs span.on{background:#16233b;border-color:#7f9fcf;font-weight:700}';
  document.head.appendChild(css);
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function dt(t) {
    if (!t) return '';
    var d = new Date(t),
      p = function (n) {
        return (n < 10 ? '0' : '') + n;
      };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function h2(x) {
    return x == null ? '-' : (+x).toFixed(1);
  }
  window.methodView = function (host, pn, rev) {
    host.className = (host.className || '').replace(/\bmv\b/, '') + ' mv';
    host.innerHTML = '<div class="mt">Loading method…</div>';
    fetch('/api/lib/method?pn=' + encodeURIComponent(pn) + (rev ? '&rev=' + encodeURIComponent(rev) : ''))
      .then(function (r) {
        return r.json();
      })
      .then(function (m) {
        if (m.err) {
          host.innerHTML = '<div class="mt">' + esc(m.err) + '</div>';
          return;
        }
        if (m.none) {
          host.innerHTML = '<div class="mt">No history for this part yet.</div>';
          return;
        }
        var h =
          '<div class="rvs">' +
          m.revs
            .map(function (r) {
              return (
                '<span data-r="' +
                esc(r.rev) +
                '" class="' +
                (r.rev === m.rev ? 'on' : '') +
                '">Rev ' +
                esc(r.rev) +
                ' · ' +
                r.pccs +
                '×</span>'
              );
            })
            .join('') +
          '</div>';
        h +=
          '<div class="mt" style="margin-bottom:4px">Shown from PCC ' +
          esc(m.pcc) +
          ' (PO ' +
          esc(m.po || '-') +
          '), released ' +
          dt(m.at) +
          '. Hours are the typical totals for a whole PCC of this revision, not per part.</div>';
        if (m.base_stl || m.base_video || m.drawing) {
          h += '<div class="mo"><div class="mh"><b>Whole part</b></div>';
          if (m.base_stl)
            h +=
              '<button class="btn sm" data-stl="' +
              esc(m.base_stl.replace(/\.stl$/i, '')) +
              '">View 3D model</button><div class="v3" data-host style="display:none"></div>';
          if (m.base_video)
            h +=
              '<video controls preload="none" src="/videos/' +
              encodeURIComponent(m.base_video) +
              '"></video>';
          if (m.drawing && m.drawing.pages) {
            h += '<div class="pg">';
            for (var p = 1; p <= m.drawing.pages; p++)
              h +=
                '<img loading="lazy" alt="Drawing page ' +
                p +
                '" src="/files/drawings/' +
                encodeURIComponent(m.pcc) +
                '/p' +
                p +
                '.jpg" data-big="1">';
            h += '</div>';
          }
          h += '</div>';
        }
        h +=
          '<div class="ops">' +
          m.route
            .map(function (r, i) {
              return (
                '<button class="oc' +
                (i === 0 ? ' on' : '') +
                '" data-oc="' +
                i +
                '"><b>' +
                esc(r.wc) +
                ' ' +
                esc(r.n) +
                '</b><i>' +
                esc(r.mc || '-') +
                '</i></button>'
              );
            })
            .join('') +
          '</div>';
        m.route.forEach(function (r, ri) {
          h +=
            '<div class="mo' +
            (ri === 0 ? '' : ' hid') +
            '" data-op="' +
            ri +
            '"><div class="mh"><b>OP' +
            esc(r.n) +
            '</b><span><b style="font-size:15px">' +
            esc(r.name || '') +
            '</b></span><span class="mt">' +
            esc(r.wc) +
            (r.mc ? ' · ' + esc(r.mc) : '') +
            ' · planned ' +
            h2(r.planned_h) +
            ' h' +
            (r.runs
              ? ' · typical: setup ' +
                h2(r.setup_h) +
                ' h, first article ' +
                h2(r.first_article_h) +
                ' h, run ' +
                h2(r.run_h) +
                ' h (' +
                r.runs +
                ' PCC' +
                (r.runs === 1 ? '' : 's') +
                ')'
              : '') +
            '</span></div>';
          if (r.stl)
            h +=
              '<button class="btn sm" style="margin-top:8px" data-stl="' +
              esc(r.stl.replace(/\.stl$/i, '')) +
              '">View 3D model</button><div class="v3" data-host style="display:none"></div>';
          if (r.video)
            h += '<video controls preload="none" src="/videos/' + encodeURIComponent(r.video) + '"></video>';
          if (!r.stl && !r.video)
            h +=
              '<div class="mt" style="margin-top:6px">No 3D model or video was saved for this operation.</div>';
          r.notes.forEach(function (n) {
            h +=
              '<div class="nn"><b>' +
              esc(n.cat || 'Note') +
              '</b> · ' +
              esc(n.text) +
              ' <span class="mt">' +
              dt(n.at) +
              '</span></div>';
          });
          h += '</div>';
        });
        if (m.general_notes && m.general_notes.length) {
          h +=
            '<div class="mo"><div class="mh"><b>Other notes on this revision</b></div>' +
            m.general_notes
              .map(function (n) {
                return (
                  '<div class="nn">' +
                  esc(n.text) +
                  ' <span class="mt">' +
                  dt(n.at) +
                  (n.op != null ? ' · OP' + esc(n.op) : '') +
                  '</span></div>'
                );
              })
              .join('') +
            '</div>';
        }
        host.innerHTML = h;
        [].forEach.call(host.querySelectorAll('[data-oc]'), function (b) {
          b.onclick = function () {
            var k = b.getAttribute('data-oc');
            [].forEach.call(host.querySelectorAll('[data-oc]'), function (x) {
              x.className = 'oc' + (x === b ? ' on' : '');
            });
            [].forEach.call(host.querySelectorAll('[data-op]'), function (x) {
              x.className = 'mo' + (x.getAttribute('data-op') === k ? '' : ' hid');
            });
          };
        });
        [].forEach.call(host.querySelectorAll('[data-r]'), function (b) {
          b.onclick = function () {
            window.methodView(host, pn, b.getAttribute('data-r'));
          };
        });
        [].forEach.call(host.querySelectorAll('[data-stl]'), function (b) {
          b.onclick = function () {
            var v = b.nextSibling;
            if (v.style.display === 'block') {
              v.style.display = 'none';
              b.textContent = 'View 3D model';
              return;
            }
            v.style.display = 'block';
            b.textContent = 'Hide 3D model';
            window.stlMount(v, b.getAttribute('data-stl'));
          };
        });
        [].forEach.call(host.querySelectorAll('[data-big]'), function (i) {
          i.onclick = function () {
            window.open(i.src, '_blank');
          };
        });
      })
      .catch(function () {
        host.innerHTML = '<div class="mt">Could not reach the server.</div>';
      });
  };
})();
