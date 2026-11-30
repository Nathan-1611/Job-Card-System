/* Shared plain-WebGL STL viewer (no libraries). Used by the tablet, part history and the programming page.
   stlMount(hostElement, "PN_REV_OP20.stl or PN_REV.stl" file stem, [fallback stem]) shows one model in the host. */
window.V3OK = (function () {
  try {
    var c = document.createElement('canvas');
    return !!(window.Float32Array && (c.getContext('webgl') || c.getContext('experimental-webgl')));
  } catch (e) {
    return false;
  }
})();
function v3parse(buf) {
  var dv = new DataView(buf),
    n = buf.byteLength >= 84 ? dv.getUint32(80, true) : 0,
    P,
    N;
  if (buf.byteLength === 84 + 50 * n && n > 0) {
    P = new Float32Array(n * 9);
    N = new Float32Array(n * 9);
    for (var i = 0, o = 84; i < n; i++, o += 50) {
      for (var k = 0; k < 9; k++) P[i * 9 + k] = dv.getFloat32(o + 12 + k * 4, true);
    }
  } else {
    var t = String.fromCharCode.apply(null, new Uint8Array(buf.slice(0, Math.min(buf.byteLength, 40000000)))),
      m = t.match(/vertex\s+[-+0-9.eE]+\s+[-+0-9.eE]+\s+[-+0-9.eE]+/g) || [];
    n = Math.floor(m.length / 3);
    P = new Float32Array(n * 9);
    N = new Float32Array(n * 9);
    for (var q = 0; q < n * 3; q++) {
      var s = m[q].split(/\s+/);
      P[q * 3] = +s[1];
      P[q * 3 + 1] = +s[2];
      P[q * 3 + 2] = +s[3];
    }
  }
  var mn = [1e30, 1e30, 1e30],
    mx = [-1e30, -1e30, -1e30];
  for (var j = 0; j < P.length; j += 3) {
    for (var a = 0; a < 3; a++) {
      var x = P[j + a];
      if (x < mn[a]) mn[a] = x;
      if (x > mx[a]) mx[a] = x;
    }
  }
  for (var f = 0; f < n; f++) {
    var b = f * 9,
      ux = P[b + 3] - P[b],
      uy = P[b + 4] - P[b + 1],
      uz = P[b + 5] - P[b + 2],
      vx = P[b + 6] - P[b],
      vy = P[b + 7] - P[b + 1],
      vz = P[b + 8] - P[b + 2],
      nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx,
      l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    for (var w = 0; w < 3; w++) {
      N[b + w * 3] = nx;
      N[b + w * 3 + 1] = ny;
      N[b + w * 3 + 2] = nz;
    }
  }
  return { P: P, N: N, n: n, mn: mn, mx: mx };
}
function v3mat(rx, ry, dist, px, py, asp, ext) {
  /* returns {mvp,rot} column-major; model is centred at origin and scaled by 1/ext */
  var cx = Math.cos(rx),
    sx = Math.sin(rx),
    cy = Math.cos(ry),
    sy = Math.sin(ry),
    R = [cy, sx * sy, -cx * sy, 0, 0, cx, sx, 0, sy, -sx * cy, cx * cy, 0, 0, 0, 0, 1],
    f = 1 / Math.tan(0.4),
    nr = 0.05,
    fr = 50,
    Pm = [f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (fr + nr) / (nr - fr), -1, 0, 0, (2 * fr * nr) / (nr - fr), 0],
    T = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, px, py, -dist, 1];
  function mul(A, B) {
    var o = new Array(16);
    for (var c = 0; c < 4; c++)
      for (var r = 0; r < 4; r++) {
        var s = 0;
        for (var k = 0; k < 4; k++) s += A[k * 4 + r] * B[c * 4 + k];
        o[c * 4 + r] = s;
      }
    return o;
  }
  return { mvp: mul(Pm, mul(T, R)), rot: R };
}
function v3make() {
  var wrap = document.createElement('div');
  wrap.id = 'v3wrap';
  wrap.style.cssText =
    'position:relative;width:100%;height:100%;background:#0e1727;border-radius:8px;overflow:hidden';
  var cv = document.createElement('canvas');
  cv.style.cssText = 'width:100%;height:100%;display:block;touch-action:none';
  wrap.appendChild(cv);
  var info = document.createElement('div');
  info.style.cssText =
    'position:absolute;left:8px;top:6px;color:#cfd8df;font:13px sans-serif;pointer-events:none;text-shadow:0 1px 2px #000';
  wrap.appendChild(info);
  var bar = document.createElement('div');
  bar.style.cssText = 'position:absolute;left:6px;right:6px;bottom:6px;display:flex;gap:6px;flex-wrap:wrap';
  wrap.appendChild(bar);
  var gl = cv.getContext('webgl') || cv.getContext('experimental-webgl'),
    V = {
      wrap: wrap,
      cv: cv,
      gl: gl,
      info: info,
      rx: -0.5,
      ry: 0.6,
      dist: 3,
      px: 0,
      py: 0,
      dirty: true,
      full: false,
      pn: '',
      ext: 1,
      cnt: [0, 0, 0],
      n: 0
    };
  function sh(t, s) {
    var o = gl.createShader(t);
    gl.shaderSource(o, s);
    gl.compileShader(o);
    return o;
  }
  var pr = gl.createProgram();
  gl.attachShader(
    pr,
    sh(
      gl.VERTEX_SHADER,
      'attribute vec3 p;attribute vec3 n;uniform mat4 m;uniform mat4 r;uniform vec3 c;uniform float s;varying vec3 vn;void main(){vec3 q=(p-c)*s;q=vec3(q.x,q.z,-q.y);vec3 w=vec3(n.x,n.z,-n.y);vn=(r*vec4(w,0.0)).xyz;gl_Position=m*vec4(q,1.0);}'
    )
  );
  gl.attachShader(
    pr,
    sh(
      gl.FRAGMENT_SHADER,
      'precision mediump float;varying vec3 vn;void main(){vec3 n=normalize(vn);float d=max(dot(n,normalize(vec3(0.3,0.5,1.0))),0.0);float d2=max(dot(n,normalize(vec3(-0.6,-0.2,0.4))),0.0)*0.35;float k=0.28+0.62*d+d2;gl_FragColor=vec4(vec3(0.66,0.74,0.82)*k,1.0);}'
    )
  );
  gl.linkProgram(pr);
  gl.useProgram(pr);
  V.pr = pr;
  V.bp = gl.createBuffer();
  V.bn = gl.createBuffer();
  function btn(t, f, host) {
    var b = document.createElement('button');
    b.textContent = t;
    b.className = 'btn sm';
    b.style.cssText = 'min-height:38px;padding:4px 10px';
    b.onclick = f;
    (host || bar).appendChild(b);
    return b;
  }
  var tr = document.createElement('div');
  tr.style.cssText = 'position:absolute;right:6px;top:6px';
  wrap.appendChild(tr);
  V.reset = function () {
    V.rx = 0.45;
    V.ry = 0.6;
    V.dist = 3;
    V.px = 0;
    V.py = 0;
    V.fit = true;
    V.dirty = true;
  };
  V.rb = btn('Reset', V.reset, tr);
  var br = document.createElement('div');
  br.style.cssText = 'position:absolute;right:6px;bottom:6px';
  wrap.appendChild(br);
  function view(a, b) {
    V.rx = a;
    V.ry = b;
    V.px = V.py = 0;
    V.fit = true;
    V.dirty = true;
  }
  btn('Front', function () {
    view(0, 0);
  });
  btn('Top', function () {
    view(1.5708, 0);
  });
  btn('Side', function () {
    view(0, 1.5708);
  });
  V.fsb = btn('Full screen', function () {
    V.full = !V.full;
    wrap.style.cssText = V.full
      ? 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:60;background:#0e1727'
      : 'position:relative;width:100%;height:100%;background:#0e1727;border-radius:8px;overflow:hidden';
    /* full screen: Close at the top right (the usual place), Reset moves to the lower right */
    if (V.full) {
      tr.appendChild(V.fsb);
      br.appendChild(V.rb);
      V.fsb.textContent = '✕ Close';
    } else {
      bar.appendChild(V.fsb);
      tr.appendChild(V.rb);
      V.fsb.textContent = 'Full screen';
    }
    V.dirty = true;
  });
  /* touch and mouse: one pointer rotates, two pointers pinch to zoom and pan, wheel zooms, right or shift-drag pans */
  var ptr = {};
  function cnt() {
    return Object.keys(ptr).length;
  }
  cv.addEventListener('pointerdown', function (e) {
    try {
      cv.setPointerCapture(e.pointerId);
    } catch (x) {}
    ptr[e.pointerId] = { x: e.clientX, y: e.clientY };
    V.last = null;
  });
  function up(e) {
    delete ptr[e.pointerId];
    V.last = null;
  }
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
  cv.addEventListener('pointermove', function (e) {
    var p = ptr[e.pointerId];
    if (!p) return;
    var ids = Object.keys(ptr),
      h = cv.clientHeight || 300;
    if (ids.length === 1) {
      var dx = e.clientX - p.x,
        dy = e.clientY - p.y;
      if (e.shiftKey || e.buttons === 2) {
        V.px += (dx / h) * V.dist * 0.8;
        V.py -= (dy / h) * V.dist * 0.8;
      } else {
        V.ry += dx * 0.008;
        V.rx += dy * 0.008;
        V.rx = Math.max(-1.5708, Math.min(1.5708, V.rx));
      }
      p.x = e.clientX;
      p.y = e.clientY;
      V.dirty = true;
    } else if (ids.length === 2) {
      var o = ptr[ids[0] === String(e.pointerId) ? ids[1] : ids[0]],
        d0 = Math.hypot(p.x - o.x, p.y - o.y),
        mx0 = (p.x + o.x) / 2,
        my0 = (p.y + o.y) / 2;
      p.x = e.clientX;
      p.y = e.clientY;
      var d1 = Math.hypot(p.x - o.x, p.y - o.y),
        mx1 = (p.x + o.x) / 2,
        my1 = (p.y + o.y) / 2;
      if (d0 > 0 && d1 > 0) V.dist = Math.max(0.6, Math.min(12, (V.dist * d0) / d1));
      V.px += ((mx1 - mx0) / h) * V.dist * 0.8;
      V.py -= ((my1 - my0) / h) * V.dist * 0.8;
      V.dirty = true;
    }
  });
  cv.addEventListener(
    'wheel',
    function (e) {
      e.preventDefault();
      V.dist = Math.max(0.6, Math.min(12, V.dist * (e.deltaY > 0 ? 1.1 : 0.9)));
      V.dirty = true;
    },
    { passive: false }
  );
  cv.addEventListener('contextmenu', function (e) {
    e.preventDefault();
  });
  function loop() {
    if (V.dirty && V.n && document.body.contains(wrap)) {
      V.dirty = false;
      draw(V);
    }
    requestAnimationFrame(loop);
  }
  function draw(V) {
    var cw = cv.clientWidth,
      ch = cv.clientHeight,
      dp = window.devicePixelRatio || 1;
    if (!cw || !ch) return;
    if (cv.width !== Math.round(cw * dp) || cv.height !== Math.round(ch * dp)) {
      cv.width = Math.round(cw * dp);
      cv.height = Math.round(ch * dp);
    }
    gl.viewport(0, 0, cv.width, cv.height);
    gl.clearColor(0.055, 0.09, 0.153, 1);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (V.fit) {
      V.fit = false;
      V.dist = 3 / Math.min(1, (cw / ch) * 1.2);
    }
    var M = v3mat(V.rx, V.ry, V.dist, V.px, V.py, cw / ch);
    gl.uniformMatrix4fv(gl.getUniformLocation(pr, 'm'), false, new Float32Array(M.mvp));
    gl.uniformMatrix4fv(gl.getUniformLocation(pr, 'r'), false, new Float32Array(M.rot));
    gl.uniform3fv(gl.getUniformLocation(pr, 'c'), new Float32Array(V.cnt));
    gl.uniform1f(gl.getUniformLocation(pr, 's'), 1 / V.ext);
    var lp = gl.getAttribLocation(pr, 'p'),
      ln = gl.getAttribLocation(pr, 'n');
    gl.bindBuffer(gl.ARRAY_BUFFER, V.bp);
    gl.enableVertexAttribArray(lp);
    gl.vertexAttribPointer(lp, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, V.bn);
    gl.enableVertexAttribArray(ln);
    gl.vertexAttribPointer(ln, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, V.n * 3);
  }
  window.addEventListener('resize', function () {
    V.dirty = true;
  });
  V.loop = loop;
  requestAnimationFrame(loop);
  return V;
}

window.stlMount = function (host, file, alt, onMsg) {
  if (!window.V3OK) {
    host.innerHTML = '<div style="padding:14px;color:#8da2bd">This browser cannot show 3D.</div>';
    return null;
  }
  var V = host.__v3 || (host.__v3 = v3make()),
    key = file;
  V.n = 0;
  V.key = key;
  V.info.textContent = 'Loading 3D model…';
  if (V.wrap.parentNode !== host) {
    host.innerHTML = '';
    host.appendChild(V.wrap);
  }
  function get(f, isAlt) {
    var x = new XMLHttpRequest();
    x.open('GET', '/models/' + encodeURIComponent(f) + '.stl');
    x.responseType = 'arraybuffer';
    x.onload = function () {
      if (V.key !== key) return;
      if (x.status === 404) {
        if (!isAlt && alt) {
          get(alt, 1);
          return;
        }
        V.info.textContent = 'No 3D model saved for this.';
        return;
      }
      try {
        var m = v3parse(x.response),
          gl = V.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, V.bp);
        gl.bufferData(gl.ARRAY_BUFFER, m.P, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, V.bn);
        gl.bufferData(gl.ARRAY_BUFFER, m.N, gl.STATIC_DRAW);
        var sz = [m.mx[0] - m.mn[0], m.mx[1] - m.mn[1], m.mx[2] - m.mn[2]];
        V.cnt = [(m.mx[0] + m.mn[0]) / 2, (m.mx[1] + m.mn[1]) / 2, (m.mx[2] + m.mn[2]) / 2];
        V.ext = Math.max(sz[0], sz[1], sz[2]) / 1.6 || 1;
        V.n = m.n;
        V.reset();
        V.info.textContent =
          f +
          ' · ' +
          sz
            .map(function (v) {
              return v.toFixed(1);
            })
            .join(' × ') +
          ' mm';
      } catch (er) {
        V.info.textContent = 'This 3D file could not be read (' + (er && er.message) + ')';
      }
    };
    x.onerror = function () {
      V.info.textContent = 'Could not load the 3D model.';
    };
    x.send();
  }
  get(file, 0);
  return V;
};

/* Reduce a big or ASCII STL before it is stored: vertex clustering on a grid (nearby corners merge, tiny triangles vanish), written as compact binary STL.
   stlReduce(arrayBuffer, maxTris) -> {buf, before:{tris,bytes}, after:{tris,bytes}, changed:boolean} */
window.stlReduce = function (buf, maxTris) {
  maxTris = maxTris || 100000;
  var m = v3parse(buf),
    n = m.n,
    P = m.P,
    before = { tris: n, bytes: buf.byteLength };
  var bin = buf.byteLength === 84 + 50 * n;
  if (bin && n <= maxTris) return { buf: buf, before: before, after: before, changed: false };
  var out = P,
    on = n;
  if (n > maxTris) {
    var ex = Math.max(m.mx[0] - m.mn[0], m.mx[1] - m.mn[1], m.mx[2] - m.mn[2]) || 1,
      res = Math.max(32, Math.round(Math.cbrt(maxTris) * 6)),
      r;
    for (var it = 0; it < 14; it++) {
      var cs = ex / res,
        map = {},
        sx = [],
        sy = [],
        sz = [],
        sc = [],
        ids = new Int32Array(n * 3),
        k = 0,
        v;
      for (var i = 0; i < n * 3; i++) {
        var x = P[i * 3],
          y = P[i * 3 + 1],
          z = P[i * 3 + 2],
          key =
            Math.floor((x - m.mn[0]) / cs) +
            ',' +
            Math.floor((y - m.mn[1]) / cs) +
            ',' +
            Math.floor((z - m.mn[2]) / cs);
        v = map[key];
        if (v === undefined) {
          v = map[key] = sx.length;
          sx.push(0);
          sy.push(0);
          sz.push(0);
          sc.push(0);
        }
        sx[v] += x;
        sy[v] += y;
        sz[v] += z;
        sc[v]++;
        ids[i] = v;
      }
      var keep = [];
      for (var t = 0; t < n; t++) {
        var a = ids[t * 3],
          b = ids[t * 3 + 1],
          c = ids[t * 3 + 2];
        if (a !== b && b !== c && a !== c) keep.push(t);
      }
      if (keep.length <= maxTris || it === 13) {
        r = new Float32Array(keep.length * 9);
        for (var q = 0; q < keep.length; q++)
          for (var w = 0; w < 3; w++) {
            var id = ids[keep[q] * 3 + w];
            r[q * 9 + w * 3] = sx[id] / sc[id];
            r[q * 9 + w * 3 + 1] = sy[id] / sc[id];
            r[q * 9 + w * 3 + 2] = sz[id] / sc[id];
          }
        on = keep.length;
        out = r;
        break;
      }
      res = Math.floor(res * 0.8);
    }
  }
  var ob = new ArrayBuffer(84 + 50 * on),
    dv = new DataView(ob),
    hd = 'STL reduced for the job tracker';
  for (var h = 0; h < hd.length; h++) dv.setUint8(h, hd.charCodeAt(h));
  dv.setUint32(80, on, true);
  for (var f = 0, o = 84; f < on; f++, o += 50) {
    var b0 = f * 9,
      ux = out[b0 + 3] - out[b0],
      uy = out[b0 + 4] - out[b0 + 1],
      uz = out[b0 + 5] - out[b0 + 2],
      vx = out[b0 + 6] - out[b0],
      vy = out[b0 + 7] - out[b0 + 1],
      vz = out[b0 + 8] - out[b0 + 2],
      nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx,
      l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    dv.setFloat32(o, nx / l, true);
    dv.setFloat32(o + 4, ny / l, true);
    dv.setFloat32(o + 8, nz / l, true);
    for (var k2 = 0; k2 < 9; k2++) dv.setFloat32(o + 12 + k2 * 4, out[b0 + k2], true);
  }
  return { buf: ob, before: before, after: { tris: on, bytes: ob.byteLength }, changed: true };
};
