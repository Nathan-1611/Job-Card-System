/* TiTaVEND web client - plain JavaScript, no internet or libraries needed. */
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const RANK = { User: 1, Sup: 2, Admin: 3 };
const S = { me: null, cfg: {}, facets: null, vend: { mode: "out", tool: null }, stock: { q: "", filter: "", type: "", manufacturer: "", drawer: "", material: "", sort: "bin" } };

/* ---------------- helpers ---------------- */
function esc(v) {
  return v === null || v === undefined ? "" : String(v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function n(v, d = 0) { const x = Number(v); return isFinite(x) ? x : d; }
function q(v) { const x = n(v); return Number.isInteger(x) ? String(x) : x.toFixed(2).replace(/\.?0+$/, ""); }
function money(v) { return (S.cfg.currency || "R") + " " + n(v).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function money0(v) { return (S.cfg.currency || "R") + " " + Math.round(n(v)).toLocaleString("en-GB"); }
function dt(s) { return s ? esc(String(s).slice(0, 16)) : ""; }
function d10(s) { return s ? esc(String(s).slice(0, 10)) : ""; }
function can(role) { return S.me && RANK[S.me.role] >= RANK[role]; }
function has(perm) { return !!(S.me && S.me.perms && (perm === "login" || S.me.perms.includes(perm))); }
function fin() { return !!(S.me && S.me.finance); }  // may this person see prices / values?
function img(t, cls = "thumb") {
  return t && t.image ? `<img class="${cls}" loading="lazy" src="/images/${encodeURIComponent(t.image)}" alt="">` : `<div class="${cls === "pic" ? "nopic" : "thumb"}">${cls === "pic" ? "No picture" : ""}</div>`;
}
function isoChips(mat) {
  return String(mat || "").toUpperCase().split(/[^PMKNSH]+|(?=[PMKNSH])/).filter(x => /^[PMKNSH]$/.test(x))
    .filter((v, i, a) => a.indexOf(v) === i).map(x => `<span class="iso ${x}" title="ISO ${x}">${x}</span>`).join("");
}
function stockPill(t) {
  const oh = n(t.on_hand);
  if (oh <= 0) return `<span class="pill bad">${q(oh)}</span>`;
  if (n(t.to_order) > 0) return `<span class="pill warn">${q(oh)}</span>`;
  return `<span class="pill ok">${q(oh)}</span>`;
}
const STATUS_PILL = { REQUESTED: "info", QUOTED: "warn", APPROVED: "warn", ORDERED: "info", PARTIAL: "warn", RECEIVED: "ok", CANCELLED: "grey" };
const KIND_PILL = { OUT: "bad", IN: "ok", RETURN: "ok", STOCKTAKE: "warn", ADJUST: "warn", OPENING: "grey", REVERSAL: "grey" };
const KIND_NAME = { OUT: "Booked out", IN: "Received", RETURN: "Returned", STOCKTAKE: "Stock take", ADJUST: "Adjustment", OPENING: "Opening", REVERSAL: "Undo" };

async function api(method, path, body) {
  const opt = { method, headers: { "X-TitaVend": "1" }, credentials: "same-origin" };
  if (body !== undefined) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  let res;
  try { res = await fetch(path, opt); } catch (e) { throw new Error("Can't reach the TitaVend server. Check the network."); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/login") { S.me = null; renderLogin(); throw new Error(data.error || "Please log in"); }
  if (!res.ok) { const e = new Error(data.error || ("Error " + res.status)); e.status = res.status; throw e; }
  return data;
}

function toast(msg, kind = "", action, fn, ms = 4000) {
  const t = document.createElement("div");
  t.className = "t " + kind;
  const span = document.createElement("span"); span.textContent = msg; t.appendChild(span);
  if (action) { const b = document.createElement("button"); b.textContent = action; b.onclick = () => { t.remove(); fn(); }; t.appendChild(b); }
  $("#toast").appendChild(t);
  setTimeout(() => t.remove(), ms);
}
function fail(e) { toast(e.message || String(e), "bad", null, null, 6000); }

// size: true or "narrow" = small form, "xl" = almost the whole screen (Find a tool)
function openModal(html, size) {
  $("#modalBody").innerHTML = html;
  $(".modal-card").classList.toggle("narrow", size === true || size === "narrow");
  $(".modal-card").classList.toggle("xl", size === "xl");
  $("#modal").hidden = false;
  document.documentElement.classList.add("modal-open");   // the page behind must not take the scroll wheel
  const f = $("#modalBody [autofocus]") || $("#modalBody input:not([type=checkbox]), #modalBody select");
  if (f) setTimeout(() => f.focus(), 30);
}
function closeModal() { $("#modal").hidden = true; $("#modalBody").innerHTML = ""; document.documentElement.classList.remove("modal-open"); if (location.hash.startsWith("#/vend")) focusScan(); }
$("#modal").addEventListener("mousedown", e => { if (e.target.id === "modal") closeModal(); });
document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("#modal").hidden) closeModal(); });

function formData(root) {
  const o = {};
  $$("[name]", root).forEach(el => { o[el.name] = el.type === "checkbox" ? el.checked : el.value; });
  return o;
}
function download(path) { const a = document.createElement("a"); a.href = path; a.download = ""; document.body.appendChild(a); a.click(); a.remove(); }

/* ---------------- idle logout (shared kiosk) ---------------- */
let idleAt = Date.now();
["mousemove", "mousedown", "keydown", "touchstart", "wheel"].forEach(ev => document.addEventListener(ev, () => { idleAt = Date.now(); $("#idleWarn").hidden = true; }, { passive: true }));
/* Auto log-out: the lookup PC (Admin -> This PC) always logs out after its
   own time, whoever is logged in. Any other PC uses the person's role setting (0 = never). */
/* What this PC is (Admin -> This PC), remembered by this browser:
     stores – the stores PC: scan the job card QR, then the tools. Stays logged in.
     lookup – the lookup PC on the floor: scan the job card QR, then your employee badge, then the tools. Logs out by itself.
     ""     – any other PC (office, programming, management): log in with name and PIN. */
function station() {
  let st = {};
  try { st = JSON.parse(localStorage.getItem("tv_station") || "{}"); } catch (e) { /* ignore */ }
  if (st.kiosk && !st.mode) st.mode = "lookup";      // older setting
  return st;
}
const stMode = () => station().mode || "";
const BADGE_IDLE = 180;   // a badge log-in on the lookup PC ends after 3 minutes untouched
function idleSeconds() {
  const st = station();
  if (S.me && S.me.via_badge) return BADGE_IDLE;
  if (st.mode === "lookup") return n(st.minutes, 15) * 60;
  return S.me ? n(S.me.idle_minutes) * 60 : 0;
}
/* The two QR codes come from the job tracker (TiTaVEND only reads them):
     job card (routing cover):  PCC:<pcc>;PO:<po>
     employee badge:            EMP:<employee no>
   A scanner on another keyboard layout can change ':' and ';', so any 1–3 other characters are accepted. */
function parseJob(s) {
  s = String(s || "").trim();
  const m = /PCC[^A-Za-z0-9]{0,3}([A-Za-z0-9._-]+)/i.exec(s);
  if (!m) return null;
  const p = /[^A-Za-z0-9]PO[^A-Za-z0-9]{1,3}(.*)$/i.exec(s.slice(m.index + m[0].length));
  return { job_card: m[1], po: p ? p[1].trim() : "" };
}
function parseEmp(s) { const m = /^\s*EMP[^A-Za-z0-9]{0,3}([A-Za-z0-9._-]+)/i.exec(String(s || "")); return m ? m[1] : null; }
// Stores PC: the scanned job card clears itself after a while, so tools don't land on yesterday's job
let jobAt = Date.now();
setInterval(() => {
  const lim = n(S.cfg && S.cfg.job_reset_minutes) * 60000;
  if (!S.me || stMode() !== "stores" || !lim || !S.me.job_card || Date.now() - jobAt < lim) return;
  setJob("", "", true);
  toast("Job card cleared – scan the next job card", "warn");
}, 15000);
// heartbeat: keeps always-open screens (stores, programmers) logged in and up to date
setInterval(async () => {
  if (!S.me || document.hidden) return;
  try { const r = await api("GET", "/api/me"); if (!r.user) { S.me = null; renderLogin(); } else { Object.assign(S.me, r.user); refreshLowBadge(); } } catch (e) { /* offline: try again later */ }
}, 120000);
setInterval(() => {
  const lim = idleSeconds();
  if (!S.me || !lim) return;
  const left = Math.ceil(lim - (Date.now() - idleAt) / 1000);
  if (left <= 0) { $("#idleWarn").hidden = true; logout(); }
  else if (left <= 10) { $("#idleWarn").hidden = false; $("#idleSecs").textContent = left; }
}, 1000);

/* ---------------- login ---------------- */
async function renderLogin(opts = {}) {
  $("#topbar").hidden = true;
  closeModal();
  if (stMode() === "lookup" && !opts.pin) return renderLookupStart(opts);
  const users = await api("GET", "/api/users/public").catch(() => []);
  let sel = null, pin = "";
  $("#view").innerHTML = `
  <div class="login">
    <div class="hero"><span class="logo">T</span><div><h1>${esc(S.cfg.shop_name || "TiTaVEND")}</h1><div class="muted">Tool vending &amp; stock control</div></div></div>
    <div class="panel">
      <div class="row" style="margin-bottom:10px"><h2 class="grow" style="margin:0">Who are you?</h2>
        <input id="nameFilter" placeholder="Type to find your name" style="width:220px"></div>
      <div class="names" id="names"></div>
    </div>
    <div class="panel pinbox">
      <h2 id="pinTitle">Select your name</h2>
      <div class="pindots" id="dots"></div>
      <input id="pinInput" type="password" inputmode="numeric" autocomplete="off" style="position:absolute;opacity:0;width:1px;height:1px">
      <div class="pad" id="pad"></div>
      <button class="btn primary huge" id="loginBtn" disabled>Log in</button>
      <div id="loginErr" class="muted" style="min-height:20px;text-align:center"></div>
      ${stMode() === "lookup" ? `<button class="btn" id="backScan" style="margin-top:8px">← Back to scanning</button>` : ""}
    </div>
  </div>`;
  if ($("#backScan")) $("#backScan").onclick = () => renderLogin();
  const draw = (f = "") => {
    $("#names").innerHTML = users.filter(u => (u.display_name + " " + u.username).toLowerCase().includes(f.toLowerCase()))
      .map(u => `<button data-u="${esc(u.username)}" class="${sel === u.username ? "sel" : ""}" title="${esc(u.username)}">${esc(u.display_name)}<br><small class="muted">${esc(u.username)}</small></button>`).join("")
      || `<div class="muted">No match</div>`;
  };
  const dots = () => { $("#dots").innerHTML = Array.from({ length: Math.max(4, pin.length) }, (_, i) => `<i class="${i < pin.length ? "on" : ""}"></i>`).join(""); $("#loginBtn").disabled = !(sel && pin.length >= 4); };
  draw(); dots();
  $("#pad").innerHTML = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "C", "0", "⌫"].map(k => `<button data-k="${k}">${k}</button>`).join("");
  $("#nameFilter").oninput = e => draw(e.target.value);
  $("#nameFilter").onkeydown = e => { if (e.key === "Enter") { const b = $("#names button"); if (b) b.click(); } };
  $("#names").onclick = e => {
    const b = e.target.closest("button[data-u]"); if (!b) return;
    sel = b.dataset.u; pin = ""; draw($("#nameFilter").value); dots();
    $("#pinTitle").textContent = "PIN for " + b.firstChild.textContent; $("#loginErr").textContent = "";
    $("#pinInput").focus();
  };
  const key = k => {
    if (k === "C") pin = ""; else if (k === "⌫") pin = pin.slice(0, -1); else if (/\d/.test(k) && pin.length < 8) pin += k;
    dots();
  };
  $("#pad").onclick = e => { const b = e.target.closest("button"); if (b) { key(b.dataset.k); $("#pinInput").focus(); } };
  $("#pinInput").onkeydown = e => {
    if (/^\d$/.test(e.key)) key(e.key); else if (e.key === "Backspace") key("⌫"); else if (e.key === "Enter") doLogin();
    e.preventDefault();
  };
  const doLogin = async () => {
    if (!sel || pin.length < 4) return;
    $("#loginBtn").disabled = true;
    try {
      const r = await api("POST", "/api/login", { username: sel, pin });
      await boot();
      if (r.must_change_pin) changePin(true);
    } catch (e) { $("#loginErr").textContent = e.message; pin = ""; dots(); $("#pinInput").focus(); }
  };
  $("#loginBtn").onclick = doLogin;
  $("#nameFilter").focus();
}

/* Lookup PC: 1) scan the job card  2) scan your employee badge  -> straight into booking out.
   A keyboard-wedge scanner types the code and presses Enter; nothing has to be clicked. */
const START = { job: null, emp: null, at: 0 };
function renderLookupStart(opts = {}) {
  if (opts.emp) { START.emp = opts.emp; START.job = null; START.at = Date.now(); }
  const st = station(), J = START.job;
  const step = (no, done, title, body) => `<div class="lstep ${done ? "done" : ""}"><span class="lnum">${done ? "✓" : no}</span><div><h2>${title}</h2>${body}</div></div>`;
  $("#view").innerHTML = `<div class="lookup" id="lookupStart">
    <div class="hero"><span class="logo">T</span><div><h1>${esc(S.cfg.shop_name || "TiTaVEND")}</h1><div class="muted">${esc(st.name || "Lookup PC")} · book out tools</div></div></div>
    ${step(1, !!J, "Scan the job card", J ? `<div class="lbig">PCC <b>${esc(J.job_card)}</b>${J.po ? ` · PO <b>${esc(J.po)}</b>` : ` · <span style="color:var(--warn)">no PO on the card</span>`}</div><button class="btn small" id="lsAgain">Wrong job card</button>`
      : `<p class="muted">The QR code in the top left corner of the job card (routing cover).</p><button class="btn small" id="lsType">No QR code? Type the job card</button>`)}
    ${step(2, false, "Scan your employee badge", J ? `<p class="muted">Your badge QR code. You are then logged in to book out.</p>` : `<p class="muted">After the job card.</p>`)}
    <div id="lsMsg" class="lmsg"></div>
    <div class="row" style="justify-content:center;margin-top:18px;gap:10px">
      <button class="btn" id="lsPin">No badge, or just looking something up? Log in with your PIN</button></div>
  </div>`;
  if (START.emp && !J) $("#lsMsg").innerHTML = `Badge read – now scan the <b>job card</b>.`;
  $("#lsPin").onclick = () => renderLogin({ pin: true });
  if ($("#lsAgain")) $("#lsAgain").onclick = () => { START.job = null; renderLookupStart(); };
  if ($("#lsType")) $("#lsType").onclick = () => {
    openModal(`<div class="modal-head"><h2>Type the job card</h2></div><div class="form-grid"><label class="f">Job card / PCC<input name="job_card" autofocus></label><label class="f">PO<input name="po"></label></div>
      <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="closeModal()">Back</button><button class="btn primary" id="go">OK</button></div>`, true);
    $("#go").onclick = () => { const f = formData($("#modalBody")); if (!f.job_card.trim()) return; closeModal(); startScan(`PCC:${f.job_card.trim()};PO:${f.po.trim()}`); };
  };
}
async function startScan(code) {
  const msg = t => { const m = $("#lsMsg"); if (m) { m.className = "lmsg bad"; m.textContent = t; } };
  const j = parseJob(code), emp = parseEmp(code);
  START.at = Date.now();
  if (j) { START.job = j; renderLookupStart(); }
  else if (emp) START.emp = code;
  else return msg("That isn't a job card or an employee badge. Scan the QR code on the job card, then your badge.");
  if (!START.job) { renderLookupStart(); return; }
  if (!START.emp) return;
  const badge = START.emp, job = START.job;
  START.emp = null; START.job = null;
  try { await api("POST", "/api/login/badge", { code: badge, job }); await boot(); toast(`Booking out to PCC ${job.job_card}`, "ok"); }
  catch (e) { renderLookupStart(); msg(e.message); }
}
// scanner keystrokes on the lookup start screen (no box needs to be clicked)
let scanBuf = "", scanLast = 0;
document.addEventListener("keydown", e => {
  if (!$("#lookupStart") || !$("#modal").hidden) return;
  const a = document.activeElement; if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA")) return;
  if (Date.now() - scanLast > 1500) scanBuf = "";
  scanLast = Date.now();
  if (e.key === "Enter") { const c = scanBuf; scanBuf = ""; if (c.trim()) startScan(c); e.preventDefault(); return; }
  if (e.key.length === 1) scanBuf += e.key;
});
// a half-finished scan (job card but no badge) is forgotten after 2 minutes
setInterval(() => { if ($("#lookupStart") && (START.job || START.emp) && Date.now() - START.at > 120000) { START.job = START.emp = null; renderLookupStart(); } }, 5000);

async function logout(opts) {
  try { await api("POST", "/api/logout", {}); } catch (e) { /* ignore */ }
  S.me = null; S.vend.tool = null; S.tools = null; history.replaceState(null, "", "#/"); renderLogin(opts || {});
}
$("#logoutBtn").onclick = () => logout();

function changePin(forced) {
  openModal(`<div class="modal-head"><h2>${forced ? "Please set your own PIN" : "Change my PIN"}</h2></div>
    ${forced ? `<p class="muted">Your PIN was set by an admin. Choose a new 4–8 digit PIN only you know.</p>` : ""}
    <div class="form-grid" style="grid-template-columns:1fr">
      <label class="f">Current PIN<input name="old_pin" type="password" inputmode="numeric" autofocus></label>
      <label class="f">New PIN (4–8 digits)<input name="new_pin" type="password" inputmode="numeric"></label>
      <label class="f">New PIN again<input name="new2" type="password" inputmode="numeric"></label>
    </div>
    <div class="row" style="margin-top:14px;justify-content:flex-end">${forced ? "" : `<button class="btn" onclick="closeModal()">Cancel</button>`}<button class="btn primary" id="pinSave">Save PIN</button></div>`, true);
  $("#pinSave").onclick = async () => {
    const f = formData($("#modalBody"));
    if (f.new_pin !== f.new2) return toast("The two new PINs don't match", "bad");
    try { await api("POST", "/api/me/pin", f); closeModal(); toast("PIN changed", "ok"); } catch (e) { fail(e); }
  };
}

/* ---------------- shell & routing ---------------- */
const NAV = [
  ["vend", "Book out", "book_out"], ["stock", "Stock", "login"], ["dashboard", "Dashboard", "login"], ["trends", "Trends", "view_trends"], ["budget", "Budget", "see_money"],
  ["reorder", "Order planner", "login"], ["orders", "Orders", "login"], ["reports", "Reports", "login"], ["admin", "Admin", "admin"],
];
// where each person lands after logging in
const homePage = () => (has("approve_low_budget") && !has("manage_orders") && !has("book_out") ? "budget" : has("book_out") ? "vend" : "stock");
function renderShell() {
  $("#topbar").hidden = false;
  $("#shopName").textContent = S.cfg.shop_name || "TiTaVEND";
  // a badge log-in on the lookup PC is only for booking out and finding tools
  $("#nav").innerHTML = NAV.filter(x => has(x[2]) && (!S.me.via_badge || ["vend", "stock"].includes(x[0]))).map(([k, label]) => `<a href="#/${k}" data-k="${k}">${label}${k === "orders" || k === "budget" ? `<span class="badge" id="badge-${k}" hidden></span>` : ""}</a>`).join("");
  $("#userChip").innerHTML = `${esc(S.me.display_name)}<small>${esc(S.me.role_label || S.me.role)}</small>`;
  const st = station();
  $("#stationChip").hidden = !st.mode;
  $("#stationChip").textContent = S.me.via_badge ? `${st.name || "Lookup PC"} · badge log-in, ends after 3 min untouched`
    : st.mode === "lookup" ? `${st.name || "Lookup PC"} · logs out after ${n(st.minutes, 15)} min` : st.mode === "stores" ? (st.name || "Stores PC") : "";
  $("#logoutBtn").textContent = S.me.via_badge ? "Done – log me out" : "Log out";
  $("#userChip").style.cursor = S.me.via_badge ? "" : "pointer"; $("#userChip").title = S.me.via_badge ? "" : "Change my PIN"; $("#userChip").onclick = () => { if (!S.me.via_badge) changePin(false); };
  updateCtxChip();
}
function updateCtxChip() {
  const c = S.me && (S.me.job_card || S.me.po) ? `JC ${S.me.job_card || "–"} · PO ${S.me.po || "–"}` : "";
  $("#ctxChip").textContent = c;
  $("#ctxChip").onclick = () => { location.hash = "#/vend"; setTimeout(() => $("#ctxJob") && $("#ctxJob").select(), 50); };
}
async function refreshLowBadge() {
  // red numbers in the menu = things that need *this person's* attention
  try {
    const t = await api("GET", "/api/me/todo");
    const set = (id, v, title) => { const b = $("#" + id); if (b) { b.hidden = !v; b.textContent = v; b.title = title || ""; } };
    set("badge-orders", t.mgmt + t.my_quotes + t.late + t.to_order, [t.mgmt && `${t.mgmt} waiting for your management signature`, t.my_quotes && `${t.my_quotes} of your quotes to approve`, t.to_order && `${t.to_order} approved, not yet ordered`, t.late && `${t.late} deliveries late`].filter(Boolean).join(" · "));
    set("badge-budget", t.mgmt, "waiting for management sign-off");
    return t;
  } catch (e) { return null; }
}
function route() {
  if (!S.me) return renderLogin();
  if (!location.hash || location.hash === "#/") { location.replace("#/" + homePage()); }
  const [, page, arg] = (location.hash || "#/" + homePage()).split("/");
  $$("#nav a").forEach(a => a.classList.toggle("active", a.dataset.k === page));
  const views = { vend: viewVend, stock: viewStock, dashboard: viewDashboard, trends: viewTrends, budget: viewBudget, reorder: viewReorder, orders: viewOrders, reports: viewReports, admin: viewAdmin };
  const nav = NAV.find(x => x[0] === page);
  if (!views[page] || (nav && !has(nav[2])) || (S.me.via_badge && !["vend", "stock"].includes(page))) { location.hash = "#/" + homePage(); return; }
  if (!$("#modal").hidden) closeModal();
  window.scrollTo(0, 0);
  views[page](arg ? decodeURIComponent(arg) : undefined);
}
window.addEventListener("hashchange", route);
// clicking the tab you are already on still refreshes it (and closes any open window)
document.getElementById("nav").addEventListener("click", e => { const a = e.target.closest("a"); if (a && a.getAttribute("href") === location.hash) { e.preventDefault(); route(); } });

async function boot() {
  S.cfg = await api("GET", "/api/config").catch(() => ({}));
  const me = await api("GET", "/api/me");
  S.me = me.user;
  if (!S.me) return renderLogin();
  renderShell();
  if (!location.hash) location.hash = "#/" + homePage();
  route();
  refreshLowBadge();
}

/* ======================================================================
   BOOK OUT / RETURN  (kiosk screen)
   ====================================================================== */
function focusScan() { const s = $("#scan"); if (s && $("#modal").hidden) s.focus(); }

async function viewVend(prefill) {
  const v = S.vend;
  $("#view").innerHTML = `
  <div class="vend">
      <div class="panel" style="grid-area:ctx">
        <div class="mode" id="mode">
          <button data-m="out" class="${v.mode === "out" ? "on" : ""}">Book out</button>
          <button data-m="return" class="${v.mode === "return" ? "on" : ""}">Return to stock</button>
        </div>
        ${S.me.via_badge ? `<div class="asuser">Booking out as <b>${esc(S.me.display_name)}</b><button class="btn small primary" id="doneBtn">Done – log me out</button></div>` : ""}
        <div class="vstep"><span class="lnum sm">1</span>Job card <span class="muted">– scan the QR code on the job card${stMode() === "stores" ? "" : ", or type it"}</span>${stMode() === "stores" ? `<button class="btn small" id="nextJob" style="margin-left:auto">Next job</button>` : ""}</div>
        <div class="context-box" id="ctxBox">
          <label class="f">Job card / PCC ${S.cfg.require_job_card ? "*" : ""}<input id="ctxJob" value="${esc(S.me.job_card || "")}" autocomplete="off"></label>
          <label class="f">PO ${S.cfg.require_po ? "*" : ""}<input id="ctxPo" value="${esc(S.me.po || "")}" autocomplete="off"></label>
        </div>
      </div>
      <div class="panel" style="grid-area:scan">
        <div class="vstep"><span class="lnum sm">2</span>Scan the tool <span class="muted">– barcode, bin number or tool name</span></div>
        <div class="row" style="flex-wrap:nowrap"><input id="scan" class="scan" autocomplete="off" placeholder="Scan here…"><button class="btn dark" id="findBtn" style="height:64px;font-size:16px" title="Advanced search with filters">🔍 Find tool</button></div>
        <div class="muted" style="margin-top:8px;font-size:13px">Scanner works anywhere on this screen. Press <b>Enter</b> to search, or use <b>Find tool</b> to filter by type, size, maker…</div>
      </div>
      <div class="panel" style="grid-area:mine">
        <div class="row"><h2 class="grow" style="margin:0">My last transactions</h2><button class="btn small" id="myRefresh">↻</button></div>
        <div id="mine" class="sect" style="margin-top:8px"></div>
      </div>
    <div class="panel" id="vendRight" style="min-height:420px;grid-area:card"></div>
  </div>`;
  $("#mode").onclick = e => { const b = e.target.closest("button"); if (!b) return; v.mode = b.dataset.m; $$("#mode button").forEach(x => x.classList.toggle("on", x === b)); drawToolCard(); focusScan(); };
  const saveCtx = async () => {
    const qr = parseJob($("#ctxJob").value);   // the QR was scanned into the box itself
    if (qr) return setJob(qr.job_card, qr.po);
    setJob($("#ctxJob").value.trim(), $("#ctxPo").value.trim(), true);
  };
  if ($("#doneBtn")) $("#doneBtn").onclick = () => logout();
  if ($("#nextJob")) $("#nextJob").onclick = () => { setJob("", "", true); $("#ctxJob").focus(); };
  ["ctxJob", "ctxPo"].forEach(id => { $("#" + id).addEventListener("change", saveCtx); $("#" + id).addEventListener("keydown", e => { if (e.key === "Enter") { saveCtx(); focusScan(); } }); });
  markCtx();
  $("#scan").onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); lookup($("#scan").value); } };
  $("#myRefresh").onclick = drawMine;
  $("#findBtn").onclick = findToolDialog;
  drawToolCard();
  drawMine();
  if (prefill) lookup(prefill); else focusScan();
}
// one place that sets the job card (scanned QR, typed, cleared)
function setJob(job, po, quiet) {
  job = String(job || "").trim(); po = String(po || "").trim();
  jobAt = Date.now();
  if ($("#ctxJob")) { $("#ctxJob").value = job; $("#ctxPo").value = po; }
  const changed = job !== (S.me.job_card || "") || po !== (S.me.po || "");
  S.me.job_card = job; S.me.po = po; updateCtxChip(); markCtx();
  if (changed) api("POST", "/api/me/context", { job_card: job, po }).catch(() => {});
  if (!quiet && job) {
    toast(`Job card ${job}${po ? " · PO " + po : ""}`, "ok");
    const b = $("#ctxBox"); if (b) { b.classList.remove("flash"); void b.offsetWidth; b.classList.add("flash"); }
    if (!po && S.cfg.require_po) toast(`Job card ${job} has no PO on it – type the PO`, "warn");
  }
  focusScan();
}
function markCtx() {
  const j = $("#ctxJob"), p = $("#ctxPo"); if (!j) return;
  j.classList.toggle("need", S.cfg.require_job_card && !j.value.trim());
  p.classList.toggle("need", S.cfg.require_po && !p.value.trim());
}
// keyboard-wedge scanners: if typing starts outside an input on the vend screen, send it to the scan box
document.addEventListener("keydown", e => {
  if (!location.hash.startsWith("#/vend") || !$("#scan") || !$("#modal").hidden) return;
  const a = document.activeElement;
  if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.tagName === "SELECT")) return;
  if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) { $("#scan").value = ""; $("#scan").focus(); }
});

async function lookup(code) {
  code = (code || "").trim();
  if (!code) return;
  const qr = parseJob(code);
  if (qr) { $("#scan").value = ""; return setJob(qr.job_card, qr.po); }
  if (parseEmp(code)) {
    $("#scan").value = "";
    // lookup PC: someone else scanned their badge – finish this person and start theirs
    if (stMode() === "lookup") return logout({ emp: code });
    return toast("That's an employee badge. Badges are for the lookup PC; here just scan the job card and the tools.", "warn");
  }
  jobAt = Date.now();
  const right = $("#vendRight");
  right.innerHTML = `<div class="big-empty"><span class="spinner"></span></div>`;
  try {
    const r = await api("GET", "/api/lookup?code=" + encodeURIComponent(code));
    $("#scan").value = "";
    if (r.tool) { S.vend.tool = r.tool; drawToolCard(); return; }
    S.vend.tool = null;
    right.innerHTML = `<div class="big-empty"><div class="icon">?</div><h2>Nothing found for “${esc(code)}”</h2>
      ${r.matches && r.matches.length ? `<p>Did you mean:</p>` : `<p>Check the barcode, or search the Stock page.</p>`}</div>
      <div class="result-list">${(r.matches || []).map(t => `<button data-bin="${esc(t.bin)}">${img(t)}<div class="grow"><b>${esc(t.name)}</b><div class="muted mono">Bin ${esc(t.bin)} · ${esc(t.location || "")} · ${esc(t.size || "")}</div></div>${stockPill(t)}</button>`).join("")}</div>`;
    right.onclick = e => { const b = e.target.closest("button[data-bin]"); if (b) lookup(b.dataset.bin); };
    focusScan();
  } catch (e) { fail(e); right.innerHTML = ""; focusScan(); }
}

function drawToolCard(focusQty = true) {
  const right = $("#vendRight"); if (!right) return;
  const t = S.vend.tool, out = S.vend.mode === "out";
  right.onclick = null;
  if (!t) {
    right.innerHTML = `<div class="big-empty"><div class="icon">⌁</div><h2>Scan a tool to ${out ? "book it out" : "return it"}</h2><p>Or type a bin number like <span class="mono">11001</span> and press Enter.</p></div>`;
    return;
  }
  const oh = n(t.on_hand), none = out && oh <= 0;
  right.innerHTML = `
  <div class="toolcard">
    <div>${img(t, "pic")}</div>
    <div>
      <div class="muted mono">Bin ${esc(t.bin)} ${t.barcode ? "· " + esc(t.barcode) : ""}</div>
      <h2>${esc(t.name)}</h2>
      <div>${esc([t.type, t.section, t.size].filter(Boolean).join(" · "))}</div>
      <div class="muted">${esc(t.description || "")}</div>
      <div style="margin-top:6px">${isoChips(t.material)} <span class="muted">${esc(t.manufacturer || "")}</span></div>
      <div class="where">
        <div class="drawer"><small>Drawer</small><b>${esc(t.drawer || (t.location || "").slice(1, 2) || "–")}</b></div>
        <div><small>Location</small><b>${esc(t.location || "–")}</b></div>
      </div>
      <div class="stockline">
        <div><small>In stock</small><b class="big">${stockPill(t)}</b></div>
        <div><small>Min / Max</small><b>${q(t.min_stock)} / ${q(t.max_stock)}</b></div>
        ${fin() ? `<div><small>Unit price</small><b>${money(t.unit_price)}</b></div>` : ""}
        ${n(t.on_order) ? `<div><small>On order</small><b>${q(t.on_order)}</b></div>` : ""}
      </div>
      ${t.active ? "" : `<p class="pill bad">This tool is marked inactive</p>`}
      ${none ? `<p class="pill bad" style="font-size:15px">Out of stock – nothing to book out</p>` : ""}
      <div class="row">
        <div class="qty"><button id="qm">−</button><input id="qty" value="1" inputmode="numeric"><button id="qp">+</button></div>
        <button class="btn ${out ? "primary" : "ok"} huge grow" id="doIt" ${none || !t.active ? "disabled" : ""}>${out ? "BOOK OUT" : "RETURN"}</button>
      </div>
      <div class="row" style="margin-top:12px">
        <button class="btn small" id="details">Details &amp; history</button>
        ${t.web_link && /^https:\/\//i.test(t.web_link) ? `<a class="btn small" href="${esc(t.web_link)}" target="_blank" rel="noopener">Supplier page ↗</a>` : ""}
        <button class="btn small" id="clearCard">Clear</button>
      </div>
    </div>
  </div>`;
  const qi = $("#qty");
  $("#qm").onclick = () => { qi.value = Math.max(1, n(qi.value, 1) - 1); };
  $("#qp").onclick = () => { qi.value = n(qi.value, 0) + 1; };
  qi.onkeydown = e => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (qi.value.trim().length >= 5) { lookup(qi.value); return; } // a barcode landed in the qty box
    submitVend();
  };
  $("#doIt").onclick = submitVend;
  $("#details").onclick = () => openTool(t.bin);
  $("#clearCard").onclick = () => { S.vend.tool = null; drawToolCard(); focusScan(); };
  if (!none && focusQty) setTimeout(() => { qi.focus(); qi.select(); }, 20);
}

async function submitVend() {
  const t = S.vend.tool; if (!t) return;
  const qty = n($("#qty").value, 0);
  if (qty <= 0 || qty > 9999) return toast("Enter a sensible quantity", "bad");
  const out = S.vend.mode === "out";
  const job = $("#ctxJob").value.trim(), po = $("#ctxPo").value.trim();
  if (out && S.cfg.require_job_card && !job) { markCtx(); $("#ctxJob").focus(); return toast("Enter the job card number first", "bad"); }
  if (out && S.cfg.require_po && !po) { markCtx(); $("#ctxPo").focus(); return toast("Enter the PO number first", "bad"); }
  $("#doIt").disabled = true;
  try {
    const r = await api("POST", out ? "/api/bookout" : "/api/return", { bin: t.bin, qty, job_card: job, po });
    S.me.job_card = job; S.me.po = po; updateCtxChip(); invalidateTools();
    S.vend.tool = r.tool; drawToolCard(false);
    const msg = `${out ? "Booked out" : "Returned"} ${q(qty)} × ${t.name}`;
    toast(msg, "ok", "Undo", () => undo(r.movement_id), 9000);
    if (out && r.low_stock) setTimeout(() => toast(`Stock of bin ${t.bin} is now below minimum (${q(r.tool.on_hand)} left)`, "warn", null, null, 6000), 400);
    drawMine(); refreshLowBadge();
    focusScan();
  } catch (e) { fail(e); $("#doIt").disabled = false; }
}

async function undo(id) {
  try {
    const r = await api("POST", "/api/reverse", { movement_id: id, reason: "Undone by user" });
    toast("Undone", "ok");
    if (S.vend.tool && r.tool && S.vend.tool.bin === r.tool.bin) { S.vend.tool = r.tool; drawToolCard(); }
    drawMine();
  } catch (e) { fail(e); }
}

async function drawMine() {
  const el = $("#mine"); if (!el) return;
  try {
    const rows = await api("GET", "/api/movements?user=" + encodeURIComponent(S.me.username) + "&limit=8");
    const win = n(S.cfg.undo_window_minutes, 15) * 60000;
    el.innerHTML = rows.length ? `<table><tbody>${rows.map(m => {
      const age = Date.now() - new Date(String(m.ts).replace(" ", "T")).getTime();
      const canUndo = !m.reversed_by && m.kind !== "REVERSAL" && m.kind !== "OPENING" && (has("reverse_any") || age < win);
      return `<tr class="${m.reversed_by ? "strike" : ""}"><td><span class="pill ${KIND_PILL[m.kind]}">${KIND_NAME[m.kind]}</span></td>
        <td class="num"><b>${q(Math.abs(m.qty))}</b></td><td><div style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(m.name)}">${esc(m.name)}</div><div class="muted" style="font-size:12px">${dt(m.ts)} · JC ${esc(m.job_card || "–")}</div></td>
        <td>${canUndo ? `<button class="btn small" data-undo="${m.id}">Undo</button>` : ""}</td></tr>`;
    }).join("")}</tbody></table>` : `<div class="muted">Nothing yet today.</div>`;
    el.onclick = e => { const b = e.target.closest("[data-undo]"); if (b && confirm("Undo this transaction?")) undo(Number(b.dataset.undo)); };
  } catch (e) { el.innerHTML = ""; }
}

/* ======================================================================
   TOOL DETAILS (modal) – edit, picture, receive, stock take, request
   ====================================================================== */
async function openTool(bin) {
  let t;
  try { t = await api("GET", "/api/tools/" + encodeURIComponent(bin)); } catch (e) { return fail(e); }
  openModal(`
  <div class="modal-head"><h2>${esc(t.name)}</h2><span class="mono muted">Bin ${esc(t.bin)}</span><button class="btn small" onclick="closeModal()">✕</button></div>
  <div class="toolcard">
    <div>${img(t, "pic")}
      ${has("add_tools") ? `<label class="btn small" style="margin-top:8px;display:inline-block">Change picture<input type="file" accept="image/*" id="picFile" hidden></label>` : ""}
    </div>
    <div>
      <div class="stockline">
        <div><small>In stock</small><b>${stockPill(t)}</b></div>
        <div><small>Min / Max</small><b>${q(t.min_stock)} / ${q(t.max_stock)}</b></div>
        <div><small>To order</small><b>${q(t.to_order)}</b></div>
        <div><small>On order</small><b>${q(t.on_order)}</b></div>
        ${fin() ? `<div><small>Avg unit price</small><b>${money(t.unit_price)}</b></div>
        <div><small>Stock value</small><b>${money(n(t.on_hand) * n(t.unit_price))}</b></div>` : ""}
      </div>
      ${t.usage ? (() => { const u = t.usage, mx = Math.max(1, ...t.weekly.map(w => n(w.qty))); return `<div class="usage">
        <div><small>Used last ${esc(String(S.cfg.trend_days || 90))} days</small><b>${q(u.used)}</b> <span class="muted">${q(u.per_week)}/wk · ${u.jobs} jobs</span>
          ${u.trend_pct != null ? `<span class="pill ${u.trend_pct > 0 ? "warn" : "grey"}">${u.trend_pct > 0 ? "▲" : "▼"} ${Math.abs(u.trend_pct)}%</span>` : ""}</div>
        ${u.cover_weeks != null ? `<div><small>Stock lasts</small><b>${q(u.cover_weeks)} wk</b> <span class="muted">runs out ~${d10(u.runout)}</span></div>` : ""}
        <div class="spark" title="Pieces booked out per week, last 6 months">${t.weekly.map(w => `<i style="height:${Math.max(4, n(w.qty) / mx * 100)}%" title="${esc(w.start)}: ${q(w.qty)}"></i>`).join("") || `<span class="muted">no use in 6 months</span>`}</div></div>`; })() : ""}
      <dl class="kv">
        <dt>Location</dt><dd class="mono">${esc(t.location || "–")} (drawer ${esc(t.drawer || "–")})</dd>
        <dt>Barcode</dt><dd class="mono">${esc(t.barcode || "–")}${t.barcodes.length ? " + " + t.barcodes.map(esc).join(", ") : ""}</dd>
        <dt>Type</dt><dd>${esc([t.type, t.section, t.size].filter(Boolean).join(" · "))}</dd>
        <dt>Description</dt><dd>${esc(t.description || "")}</dd>
        <dt>Material</dt><dd>${isoChips(t.material) || "–"}</dd>
        <dt>Manufacturer</dt><dd>${esc(t.manufacturer || "")}</dd>
        <dt>Supplier</dt><dd>${esc(t.supplier || "")}</dd>
        ${n(t.consignment) ? `<dt>Consignment</dt><dd>${q(t.consignment)} ${esc(t.cons_location || "")}</dd>` : ""}
        ${t.notes ? `<dt>Notes</dt><dd>${esc(t.notes)}</dd>` : ""}
        <dt>Supplier link</dt><dd>${t.web_link && /^https?:\/\//i.test(t.web_link) ? `<a href="${esc(t.web_link)}" target="_blank" rel="noopener">Open supplier page ↗</a>` : `<span class="muted">none</span>`}
          ${t.link_status === "check" ? `<div class="pill warn" style="white-space:normal;margin-top:4px">⚠ ${esc(t.link_note || "Link needs checking")}</div>` : ""}
          ${t.link_status === "fixed" && has("add_tools") ? `<div class="muted" style="font-size:12px;margin-top:2px">Auto-corrected: ${esc(t.link_note || "")}</div>` : ""}</dd>
      </dl>
      <div class="row" style="margin-top:14px">
        <button class="btn primary" id="tBook">Book out</button>
        ${has("receive_stock") ? `<button class="btn" id="tRecv">Receive stock</button>` : ""}${has("stock_take") ? `<button class="btn" id="tCount">Stock take</button>` : ""}${has("edit_tools") ? `<button class="btn" id="tEdit">Edit tool</button>` : ""}
        ${has("request_orders") ? `<button class="btn" id="tReq">Request order</button>` : ""}${has("add_tools") ? `<button class="btn" id="tCopy" title="Start a new tool with these details filled in">Copy to new tool</button>` : ""}
      </div>
    </div>
  </div>
  <div class="tabs sect" id="tTabs"><button data-t="mov" class="on">History</button><button data-t="ord">Orders <span class="n">${t.orders.length}</span></button>${fin() ? `<button data-t="price">Prices</button>` : ""}</div>
  <div id="tTab"></div>`);
  const tabs = {
    mov: () => `<div class="tbl-wrap" style="max-height:340px"><table><thead><tr><th>When</th><th>What</th><th class="num">Qty</th><th>Who</th><th>Job card</th><th>PO</th><th>Note</th><th></th></tr></thead><tbody>
      ${t.movements.map(m => `<tr><td>${dt(m.ts)}</td><td><span class="pill ${KIND_PILL[m.kind]}">${KIND_NAME[m.kind]}</span></td><td class="num">${q(m.qty)}</td><td>${esc(m.username || "")}</td><td>${esc(m.job_card || "")}</td><td>${esc(m.po || m.our_po || "")}</td><td class="muted">${esc(m.note || "")}</td>
      <td>${has("reverse_any") && m.kind !== "REVERSAL" && m.kind !== "OPENING" ? `<button class="btn small" data-rev="${m.id}">Reverse</button>` : ""}</td></tr>`).join("") || `<tr><td colspan="8" class="muted">No transactions</td></tr>`}</tbody></table></div>`,
    ord: () => ordersTable(t.orders, false),
    price: () => `<div class="tbl-wrap" style="max-height:340px"><table><thead><tr><th>Date</th><th class="num">Price</th><th>By</th><th>Source</th></tr></thead><tbody>${t.prices.map(p => `<tr><td>${d10(p.ts)}</td><td class="num">${money(p.price)}</td><td>${esc(p.username || "")}</td><td class="muted">${esc(p.source)}</td></tr>`).join("")}</tbody></table></div>`,
  };
  const show = k => { $$("#tTabs button").forEach(b => b.classList.toggle("on", b.dataset.t === k)); $("#tTab").innerHTML = tabs[k](); };
  $("#tTabs").onclick = e => { const b = e.target.closest("button"); if (b) show(b.dataset.t); };
  show("mov");
  $("#tTab").addEventListener("click", async e => {
    const or = e.target.closest("tr[data-oid]"); if (or) return orderDetail(Number(or.dataset.oid));
    const b = e.target.closest("[data-rev]"); if (!b) return;
    const reason = prompt("Reason for reversing this entry?"); if (reason === null) return;
    try { await api("POST", "/api/reverse", { movement_id: Number(b.dataset.rev), reason: reason || "Reversed by admin" }); toast("Reversed", "ok"); openTool(t.bin); } catch (err) { fail(err); }
  });
  $("#tBook").onclick = () => { closeModal(); S.vend.mode = "out"; location.hash = "#/vend/" + encodeURIComponent(t.bin); };
  if ($("#tRecv")) $("#tRecv").onclick = () => receiveDialog(t);
  if ($("#tCount")) $("#tCount").onclick = () => stockTakeDialog(t);
  if ($("#tEdit")) $("#tEdit").onclick = () => toolForm(t);
  if ($("#tReq")) $("#tReq").onclick = () => requestDialog([t]);
  if ($("#tCopy")) $("#tCopy").onclick = () => toolForm(null, t);
  if ($("#picFile")) $("#picFile").onchange = e => uploadPic(t.bin, e.target.files[0]);
}

function uploadPic(bin, file) {
  if (!file) return;
  const fr = new FileReader();
  fr.onload = async () => {
    try { await api("POST", `/api/tools/${encodeURIComponent(bin)}/image`, { data: fr.result }); invalidateTools(); toast("Picture saved", "ok"); openTool(bin); } catch (e) { fail(e); }
  };
  fr.readAsDataURL(file);
}

function receiveDialog(t) {
  openModal(`<div class="modal-head"><h2>Receive stock – bin ${esc(t.bin)}</h2></div><p>${esc(t.name)}<br><span class="muted">For items arriving against an order, use the Orders page so the order is updated too.</span></p>
    <div class="form-grid"><label class="f">Quantity received<input name="qty" inputmode="decimal" autofocus></label>
    ${fin() ? `<label class="f">Unit price (${esc(S.cfg.currency || "R")})<input name="unit_price" inputmode="decimal" placeholder="${n(t.unit_price).toFixed(2)}"></label>` : ""}
    <label class="f">Our PO<input name="our_po"></label><label class="f">Note<input name="note"></label></div>
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="openTool('${esc(t.bin)}')">Back</button><button class="btn ok" id="go">Receive</button></div>`, true);
  $("#go").onclick = async () => {
    try { const r = await api("POST", "/api/receive", { bin: t.bin, ...formData($("#modalBody")) }); invalidateTools(); toast(`Received. Stock now ${q(r.tool.on_hand)}`, "ok"); openTool(t.bin); } catch (e) { fail(e); }
  };
}
function stockTakeDialog(t) {
  openModal(`<div class="modal-head"><h2>Stock take – bin ${esc(t.bin)}</h2></div><p>${esc(t.name)}<br>System says <b>${q(t.on_hand)}</b>. Count what is physically in the bin.</p>
    <div class="form-grid"><label class="f">Counted quantity<input name="counted" inputmode="decimal" autofocus></label><label class="f">Note<input name="note"></label></div>
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="openTool('${esc(t.bin)}')">Back</button><button class="btn primary" id="go">Save count</button></div>`, true);
  $("#go").onclick = async () => {
    try { const r = await api("POST", "/api/stocktake", { bin: t.bin, ...formData($("#modalBody")) }); invalidateTools(); toast(r.difference ? `Adjusted by ${q(r.difference)}` : "Count matches – no change", "ok"); openTool(t.bin); } catch (e) { fail(e); }
  };
}
function requestDialog(tools) {
  openModal(`<div class="modal-head"><h2>Request quote / order</h2></div>
    <div class="tbl-wrap"><table><thead><tr><th>Bin</th><th>Tool</th><th>Supplier</th><th class="num">Stock</th><th>Qty</th><th>Note</th></tr></thead><tbody>
    ${tools.map(t => `<tr data-bin="${esc(t.bin)}"><td class="mono">${esc(t.bin)}</td><td>${esc(t.name)}</td><td>${esc(t.supplier || "")}</td><td class="num">${q(t.on_hand)}</td>
      <td><input class="rq" style="width:80px" inputmode="decimal" value="${q(Math.max(n(t.suggest !== undefined ? t.suggest : t.max_stock - t.on_hand), 1))}"></td><td><input class="rn" style="width:180px"></td></tr>`).join("")}
    </tbody></table></div>
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="go">Send request</button></div>`);
  $("#go").onclick = async () => {
    const lines = $$("#modalBody tr[data-bin]").map(tr => ({ bin: tr.dataset.bin, qty: $(".rq", tr).value, notes: $(".rn", tr).value }));
    try { const r = await api("POST", "/api/orders", { lines }); closeModal(); toast(`Quote request #${r.group} sent – see Orders › Quotes to approve`, "ok"); if (location.hash.startsWith("#/reorder")) viewReorder(); } catch (e) { fail(e); }
  };
}

const FIELDS = [["name", "Tool name *"], ["location", "Location"], ["barcode", "Barcode"], ["type", "Type"], ["section", "Section"], ["size", "Size"],
  ["description", "Description"], ["manufacturer", "Manufacturer"], ["material", "Material (ISO: P M K N S H)"], ["supplier", "Supplier"],
  ["min_stock", "Min stock"], ["max_stock", "Max stock"], ["list_price", "List price"], ["consignment", "Consignment qty"],
  ["cons_location", "Consignment location"], ["web_link", "Web link (https://…)"], ["notes", "Notes"]];
async function toolForm(t, copyOf) {
  // t = tool to edit; copyOf = tool to copy into a NEW tool (bin, barcode and location left blank)
  const isNew = !t, src = t || copyOf;
  let nextBin = "";
  if (isNew) { try { nextBin = (await api("GET", "/api/tools/next-bin")).bin; } catch (e) { /* ignore */ } }
  const f = await facets();
  const all = S.tools || await loadTools().catch(() => []);
  const uniq = k => Array.from(new Set(all.map(x => x[k]).filter(Boolean))).sort(natCmp);
  const list = (id, arr) => `<datalist id="${id}">${arr.map(x => `<option value="${esc(x)}">`).join("")}</datalist>`;
  const lists = { type: "dlType", manufacturer: "dlMan", supplier: "dlSup", section: "dlSec", size: "dlSize" };
  const blankOnCopy = new Set(["barcode", "location", "cons_location", "notes"]);
  const val = k => !src ? "" : (copyOf && blankOnCopy.has(k)) ? "" : (src[k] ?? "");
  const fields = FIELDS.filter(([k]) => fin() || k !== "list_price");
  openModal(`<div class="modal-head"><h2>${t ? "Edit bin " + esc(t.bin) : copyOf ? "New tool – copied from bin " + esc(copyOf.bin) : "Add a new tool"}</h2><button class="btn small" onclick="closeModal()">✕</button></div>
    ${copyOf ? `<p class="muted" style="margin-top:0">Everything is filled in from <b>${esc(copyOf.name)}</b>. Change what's different (usually the name, size and barcode). Barcode and location start empty so they can't be duplicated by mistake.</p>` : ""}
    <div class="form-grid">
      ${isNew ? `<label class="f">Bin number *<input name="bin" value="${esc(nextBin)}"></label>` : ""}
      ${fields.map(([k, l]) => `<label class="f">${l}<input name="${k}" value="${esc(val(k))}" ${lists[k] ? `list="${lists[k]}"` : ""} ${copyOf && blankOnCopy.has(k) && src[k] ? `placeholder="was ${esc(src[k])}"` : ""}></label>`).join("")}
      ${isNew ? `<label class="f">Opening quantity<input name="opening_qty" inputmode="decimal"></label>${fin() ? `<label class="f">Unit price<input name="unit_price" inputmode="decimal"></label>` : ""}<label class="f">Our PO<input name="our_po"></label>`
              : `${fin() ? `<label class="f">New unit price (adds to price history)<input name="new_price" inputmode="decimal"></label>` : ""}
                 <label class="f">Extra barcodes (comma separated)<input name="extra_barcodes" value="${esc((t.barcodes || []).join(", "))}"></label>
                 <label class="f">Employee no. (from the job tracker badge)<input name="emp_no" value="${esc(u && u.emp_no || "")}" placeholder="scan the badge or type"></label>
      <label class="f">Active<select name="active"><option value="1" ${t.active ? "selected" : ""}>Yes</option><option value="0" ${t.active ? "" : "selected"}>No – hide it</option></select></label>`}
    </div>
    ${copyOf && copyOf.image ? `<label class="row" style="gap:8px;margin-top:12px">${img(copyOf)}<input type="checkbox" name="copy_image" checked> Use the same picture</label>` : ""}
    ${copyOf && copyOf.web_link ? `<p class="pill warn" style="white-space:normal;margin-top:10px">The supplier link was copied too. Update it for the new item – until you do, it is flagged “check link”.</p>` : ""}
    ${t && t.link_status === "check" ? `<label class="row" style="gap:8px;margin-top:12px"><input type="checkbox" name="link_ok"> Supplier link checked and correct (clears the warning)</label>` : ""}
    ${list("dlType", f.type)}${list("dlMan", f.manufacturer)}${list("dlSup", f.supplier)}${list("dlSec", uniq("section"))}${list("dlSize", uniq("size"))}
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="save">${isNew ? "Add tool" : "Save changes"}</button></div>`);
  $("#save").onclick = async () => {
    const d = formData($("#modalBody"));
    if (!isNew) d.extra_barcodes = d.extra_barcodes.split(",").map(x => x.trim()).filter(Boolean);
    if (copyOf) d.copy_from = copyOf.bin;
    if (copyOf && d.name.trim().toUpperCase() === String(copyOf.name).trim().toUpperCase() && !confirm("The name is the same as the tool you copied. Save anyway?")) return;
    try {
      const r = isNew ? await api("POST", "/api/tools", d) : await api("PUT", "/api/tools/" + encodeURIComponent(t.bin), d);
      invalidateTools(); toast(isNew ? `Tool added as bin ${r.bin}` : "Saved", "ok"); openTool(r.bin);
      if (location.hash.startsWith("#/stock") && S.stockFinder) S.stockFinder.refresh();
    } catch (e) { fail(e); }
  };
}
async function facets() { if (!S.facets) S.facets = await api("GET", "/api/tools/facets"); return S.facets; }

/* ======================================================================
   STOCK / ADVANCED FINDER  (works like the slicers on the Excel DATA page:
   pick any mix of Type, Section, Size, Description, Maker, Material, Drawer –
   every list only shows what is still available, with counts)
   ====================================================================== */
const ISO_NAMES = { P: "steel", M: "stainless", K: "cast iron", N: "aluminium / non-ferrous", S: "titanium / superalloys", H: "hardened steel" };
const FACETS = [
  ["type", "Type"], ["section", "Section"], ["size", "Size"], ["description", "Description"],
  ["manufacturer", "Manufacturer"], ["material", "Material (ISO)"], ["drawer", "Drawer"], ["supplier", "Supplier"],
];
S.find = { q: "", status: "", sel: {}, sort: "bin", open: { type: true, section: true, size: true }, edit: {} };
FACETS.forEach(([k]) => { S.find.sel[k] = new Set(); });

async function loadTools(force) {
  if (!force && S.tools && Date.now() - S.toolsAt < 60000) return S.tools;
  S.tools = await api("GET", "/api/tools?limit=5000");
  S.toolsAt = Date.now();
  return S.tools;
}
function invalidateTools() { S.tools = null; S.facets = null; }

const isoOf = t => Array.from(new Set(String(t.material || "").toUpperCase().replace(/[^PMKNSH]/g, "").split(""))).sort((a, b) => "PMKNSH".indexOf(a) - "PMKNSH".indexOf(b));
function fval(t, k) {
  if (k === "material") return isoOf(t);
  const v = String(t[k] == null ? "" : t[k]).trim();
  return v === "" || v === "0" ? "(blank)" : v;
}
function natCmp(a, b) {
  const na = parseFloat(String(a).replace(/^[^\d]*/, "")), nb = parseFloat(String(b).replace(/^[^\d]*/, ""));
  if (isFinite(na) && isFinite(nb) && na !== nb) return na - nb;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}
function passStatus(t, st) {
  if (st === "instock") return n(t.on_hand) > 0;
  if (st === "low") return n(t.to_order) > 0;
  if (st === "out") return n(t.on_hand) <= 0;
  return true;
}
function passSearch(t, words) {
  if (!words.length) return true;
  const hay = [t.bin, t.name, t.barcode, t.description, t.type, t.section, t.size, t.manufacturer, t.location, t.supplier, t.notes].join(" ").toLowerCase();
  return words.every(w => hay.includes(w));
}
function passFacets(t, sel, except) {
  for (const [k] of FACETS) {
    if (k === except || !sel[k].size) continue;
    if (k === "material") { const iso = isoOf(t); for (const m of sel[k]) if (!iso.includes(m)) return false; }
    else if (!sel[k].has(fval(t, k))) return false;
  }
  return true;
}
function filterTools(tools, f) {
  const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
  return tools.filter(t => passStatus(t, f.status) && passSearch(t, words) && passFacets(t, f.sel));
}

/* the finder itself: used on the Stock page and in the "Find tool" window on Book out */
async function finder(root, opts = {}) {
  const f = S.find;
  root.innerHTML = `<div class="big-empty"><span class="spinner"></span></div>`;
  let tools;
  try { tools = await loadTools(opts.force); } catch (e) { return fail(e); }
  root.innerHTML = `
  <div class="finder">
    <aside class="facets">
      <input class="fsearch" placeholder="Search anything: name, bin, barcode, size…" value="${esc(f.q)}">
      <div class="chips" style="margin:8px 0" data-role="status">${[["", "All"], ["instock", "In stock"], ["low", "Below min"], ["out", "Empty"]].map(([k, l]) => `<button class="chip ${f.status === k ? "on" : ""}" data-st="${k}">${l}</button>`).join("")}</div>
      <div class="isobar" data-role="iso"></div>
      <div class="row" style="margin-bottom:6px"><b class="grow">Filters</b><button class="btn small" data-role="clear">Clear all</button></div>
      <div data-role="facets"></div>
    </aside>
    <section class="results">
      <div class="row" style="margin-bottom:8px">
        <b data-role="count" class="grow"></b>
        <select data-role="sort"><option value="bin">Sort: bin</option><option value="name">Sort: name</option><option value="size">Sort: size</option><option value="location">Sort: location</option><option value="stock">Sort: stock (low first)</option>${fin() ? `<option value="value">Sort: value</option>` : ""}</select>
        ${opts.toolbar || ""}
      </div>
      <div class="tbl-wrap" ${opts.compact ? "" : `style="max-height:calc(100vh - 210px)"`}><table><thead><tr><th></th><th>Bin</th><th>Location</th><th>Tool</th><th>Type · section · size</th><th>Maker</th><th>ISO</th><th class="num">Stock</th>${opts.compact ? "" : `<th class="num">Min/Max</th>`}${fin() && !opts.compact ? `<th class="num">Unit price</th><th class="num">Value</th>` : ""}</tr></thead><tbody data-role="body"></tbody></table></div>
      <div data-role="more" style="text-align:center;margin-top:8px"></div>
    </section>
  </div>`;
  const $r = s => root.querySelector(`[data-role="${s}"]`);
  $r("sort").value = f.sort;
  let limit = 250;

  // ISO material groups as big buttons at the top (like the PMKNSH buttons on the old Excel sheet): filters what is left by material
  const drawIso = () => {
    const words = f.q.toLowerCase().split(/\s+/).filter(Boolean), sel = f.sel.material;
    const base = tools.filter(t => passStatus(t, f.status) && passSearch(t, words) && passFacets(t, f.sel, "material"));
    $r("iso").innerHTML = `<div class="isohead"><b>Material</b><span class="muted">${sel.size ? "tools for " + Array.from(sel).map(m => ISO_NAMES[m]).join(" + ") : "tap to show only tools for that material"}</span></div><div class="isobtns">` +
      "PMKNSH".split("").map(m => {
        const cnt = base.filter(t => { const iso = isoOf(t); if (!iso.includes(m)) return false; for (const x of sel) if (!iso.includes(x)) return false; return true; }).length;
        return `<button class="isob ${m} ${sel.has(m) ? "on" : ""} ${cnt || sel.has(m) ? "" : "none"}" data-iso="${m}" title="ISO ${m}: ${ISO_NAMES[m]}"><b>${m}</b><small>${cnt}</small></button>`;
      }).join("") + `</div>`;
  };
  const drawFacets = () => {
    drawIso();
    const box = $r("facets");
    box.innerHTML = FACETS.filter(([k]) => k !== "material").map(([k, label]) => {
      const base = tools.filter(t => passStatus(t, f.status) && passSearch(t, f.q.toLowerCase().split(/\s+/).filter(Boolean)) && passFacets(t, f.sel, k));
      const counts = new Map();
      base.forEach(t => { const v = fval(t, k); (Array.isArray(v) ? v : [v]).forEach(x => counts.set(x, (counts.get(x) || 0) + 1)); });
      f.sel[k].forEach(v => { if (!counts.has(v)) counts.set(v, 0); });
      let vals = Array.from(counts.keys());
      vals.sort(k === "material" ? (a, b) => "PMKNSH".indexOf(a) - "PMKNSH".indexOf(b) : natCmp);
      const nsel = f.sel[k].size, open = f.open[k] || nsel > 0;
      // once something is picked the list folds up to just the picks, so the next slicer (already narrowed down) comes into view
      if (nsel && !f.edit[k] && k !== "material")
        return `<div class="facet open picked" data-k="${k}">
        <button class="fhead" data-tog="${k}"><span class="grow">${label}</span><span class="pill info">${nsel}</span><span class="caret">▸</span></button>
        <div class="fbody"><div class="picks">${Array.from(f.sel[k]).map(v => `<button class="pick" data-unpick="${esc(v)}" data-fk="${k}" title="Remove">${esc(v)} <span class="muted">${counts.get(v) || 0}</span> ✕</button>`).join("")}</div>
          <div class="row" style="gap:6px;margin-top:6px"><button class="btn small" data-fedit="${k}">+ Add or change</button><button class="btn small" data-fclear="${k}">Clear</button></div></div></div>`;
      return `<div class="facet ${open ? "open" : ""}" data-k="${k}">
        <button class="fhead" data-tog="${k}"><span class="grow">${label}</span>${nsel ? `<span class="pill info">${nsel}</span>` : `<span class="muted">${vals.length}</span>`}<span class="caret">▸</span></button>
        ${open ? `<div class="fbody">${f.edit[k] && k !== "material" ? `<button class="btn small primary" data-fdone="${k}" style="margin-bottom:6px">Done</button>` : ""}${vals.length > 12 ? `<input class="ffilter" data-ff="${k}" placeholder="Filter ${esc(label.toLowerCase())}…">` : ""}
          ${k === "material" ? `<div class="chips">${vals.map(v => `<button class="chip ${f.sel[k].has(v) ? "on" : ""}" data-fv="${esc(v)}" data-fk="${k}"><span class="iso ${esc(v)}">${esc(v)}</span> ${counts.get(v)}</button>`).join("")}</div><div class="muted" style="font-size:11px;margin-top:4px">Shows tools suitable for <b>all</b> ticked materials</div>`
          : `<div class="flist">${vals.map(v => `<label class="fopt ${counts.get(v) ? "" : "dim"}" data-txt="${esc(String(v).toLowerCase())}"><input type="checkbox" data-fk="${k}" data-fv="${esc(v)}" ${f.sel[k].has(v) ? "checked" : ""}><span class="grow">${esc(v)}</span><span class="muted">${counts.get(v)}</span></label>`).join("")}</div>`}
          ${nsel ? `<button class="btn small" data-fclear="${k}" style="margin-top:6px">Clear ${esc(label.toLowerCase())}</button>` : ""}</div>` : ""}
      </div>`;
    }).join("");
  };
  const drawRows = () => {
    let rows = filterTools(tools, f);
    const sorters = { bin: (a, b) => natCmp(a.bin, b.bin), name: (a, b) => String(a.name).localeCompare(String(b.name)), size: (a, b) => natCmp(a.size || "", b.size || ""),
      location: (a, b) => String(a.location || "").localeCompare(String(b.location || "")), stock: (a, b) => n(a.on_hand) - n(b.on_hand),
      value: (a, b) => n(b.on_hand) * n(b.unit_price) - n(a.on_hand) * n(a.unit_price) };
    rows.sort(sorters[f.sort] || sorters.bin);
    const any = f.q || f.status || FACETS.some(([k]) => f.sel[k].size);
    $r("count").innerHTML = `${rows.length} of ${tools.length} tools${fin() ? ` · ${money0(rows.reduce((a, t) => a + n(t.on_hand) * n(t.unit_price), 0))}` : ""}${any ? ` <span class="muted" style="font-weight:400">– filtered</span>` : ""}`;
    $r("body").innerHTML = rows.slice(0, limit).map(t => `<tr class="click" data-bin="${esc(t.bin)}"><td>${img(t)}</td><td class="mono">${esc(t.bin)}</td><td class="mono">${esc(t.location || "")}</td>
      <td><b>${esc(t.name)}</b>${t.link_status === "check" && has("add_tools") ? ` <span class="pill warn" title="${esc(t.link_note || "")}">link?</span>` : ""}<div class="muted" style="font-size:12px">${esc(t.description || "")}</div></td>
      <td>${esc(t.type || "")}<div class="muted" style="font-size:12px">${esc([t.section, t.size].filter(Boolean).join(" · "))}</div></td>
      <td>${esc(t.manufacturer || "")}</td><td style="white-space:nowrap">${isoChips(t.material)}</td><td class="num">${stockPill(t)}</td>
      ${opts.compact ? "" : `<td class="num muted">${q(t.min_stock)}/${q(t.max_stock)}</td>`}
      ${fin() && !opts.compact ? `<td class="num">${money(t.unit_price)}</td><td class="num">${money0(n(t.on_hand) * n(t.unit_price))}</td>` : ""}</tr>`).join("")
      || `<tr><td colspan="11" class="muted" style="padding:30px;text-align:center">No tools match – try clearing a filter</td></tr>`;
    $r("more").innerHTML = rows.length > limit ? `<button class="btn" data-role="showall">Show all ${rows.length}</button>` : "";
  };
  const redraw = () => { drawFacets(); drawRows(); };
  redraw();

  let timer;
  root.querySelector(".fsearch").oninput = e => { f.q = e.target.value; clearTimeout(timer); timer = setTimeout(redraw, 150); };
  root.querySelector(".fsearch").onkeydown = e => { if (e.key === "Enter" && opts.onPick) { const first = $r("body").querySelector("tr[data-bin]"); if (first) opts.onPick(first.dataset.bin); } };
  $r("sort").onchange = e => { f.sort = e.target.value; drawRows(); };
  root.onclick = e => {
    const st = e.target.closest("[data-st]");
    if (st) { f.status = st.dataset.st; root.querySelectorAll("[data-st]").forEach(c => c.classList.toggle("on", c === st)); return redraw(); }
    if (e.target.closest('[data-role="clear"]')) { f.q = ""; f.status = ""; FACETS.forEach(([k]) => { f.sel[k].clear(); f.edit[k] = false; }); root.querySelector(".fsearch").value = ""; root.querySelectorAll("[data-st]").forEach(c => c.classList.toggle("on", c.dataset.st === "")); return redraw(); }
    if (e.target.closest('[data-role="showall"]')) { limit = 100000; return drawRows(); }
    const tog = e.target.closest("[data-tog]");
    if (tog) {
      const k = tog.dataset.tog;
      if (f.sel[k].size) { f.edit[k] = !f.edit[k]; return redraw(); }   // a slicer with picks is never cleared by its heading
      f.open[k] = !f.open[k]; return redraw();
    }
    const fc = e.target.closest("[data-fclear]");
    if (fc) { f.sel[fc.dataset.fclear].clear(); f.edit[fc.dataset.fclear] = false; return redraw(); }
    const up = e.target.closest("[data-unpick]");
    if (up) { f.sel[up.dataset.fk].delete(up.dataset.unpick); return redraw(); }
    const fe = e.target.closest("[data-fedit]");
    if (fe) { f.edit[fe.dataset.fedit] = true; return redraw(); }
    const fdn = e.target.closest("[data-fdone]");
    if (fdn) { f.edit[fdn.dataset.fdone] = false; return redraw(); }
    const ib = e.target.closest("[data-iso]");
    if (ib) { const s = f.sel.material, m = ib.dataset.iso; s.has(m) ? s.delete(m) : s.add(m); return redraw(); }
    const chip = e.target.closest("button[data-fv]");
    if (chip) { const s = f.sel[chip.dataset.fk]; s.has(chip.dataset.fv) ? s.delete(chip.dataset.fv) : s.add(chip.dataset.fv); return redraw(); }
    const tr = e.target.closest("tr[data-bin]");
    if (tr) return opts.onPick ? opts.onPick(tr.dataset.bin) : openTool(tr.dataset.bin);
  };
  root.onchange = e => {
    const cb = e.target.closest('input[type="checkbox"][data-fv]');
    if (!cb) return;
    const k = cb.dataset.fk, s = f.sel[k];
    cb.checked ? s.add(cb.dataset.fv) : s.delete(cb.dataset.fv);
    if (cb.checked && !f.edit[k]) {
      // first pick in this slicer: fold it up and open the next slicer that still has a choice to make
      const i = FACETS.findIndex(([x]) => x === k);
      const next = FACETS.slice(i + 1).find(([x]) => x !== "material" && !f.sel[x].size);
      if (next) f.open[next[0]] = true;
      redraw();
      const el = next && root.querySelector(`.facet[data-k="${next[0]}"]`);
      if (el) el.scrollIntoView({ block: "nearest" });
      return;
    }
    redraw();
  };
  root.oninput = e => {
    const ff = e.target.closest("[data-ff]");
    if (!ff) return;
    const term = ff.value.toLowerCase();
    ff.parentElement.querySelectorAll(".fopt").forEach(l => { l.hidden = !l.dataset.txt.includes(term); });
  };
  if (!opts.compact) root.querySelector(".fsearch").focus();
  return { refresh: async () => { tools = await loadTools(true); redraw(); } };
}

async function viewStock() {
  $("#view").onclick = null;
  $("#view").innerHTML = `
  <div class="row" style="margin-bottom:12px"><h1 class="grow" style="margin:0">Stock</h1>
    ${has("add_tools") ? `<button class="btn" id="linkChk"></button><button class="btn primary" id="newTool">+ New tool</button>` : ""}<button class="btn" id="csv">Export CSV</button></div>
  <div id="finderBox"></div>`;
  S.stockFinder = await finder($("#finderBox"));
  $("#csv").onclick = () => {
    const rows = filterTools(S.tools || [], S.find);
    downloadCsv("tools.csv", rows, ["bin", "location", "barcode", "name", "type", "section", "size", "description", "manufacturer", "material", "supplier", "on_hand", "min_stock", "max_stock", "to_order", "on_order"].concat(fin() ? ["unit_price"] : []));
  };
  if ($("#newTool")) $("#newTool").onclick = () => toolForm(null);
  if ($("#linkChk")) {
    const list = await api("GET", "/api/links/check").catch(() => []);
    const chk = list.filter(x => x.link_status === "check");
    $("#linkChk").textContent = chk.length ? `⚠ ${chk.length} links to check` : "Links OK";
    $("#linkChk").onclick = () => linkReport(list);
  }
}
function linkReport(list) {
  openModal(`<div class="modal-head"><h2>Supplier links</h2><button class="btn small" onclick="closeModal()">✕</button></div>
    <p class="muted">Every link was checked against its tool when the data came over from Excel. <b>Fixed</b> ones were pointing at the wrong item (usually the neighbouring grade, copied from the row above) and were corrected from the barcode or part number. <b>Check</b> ones need a person: open the tool, fix the link and save – the warning then clears.</p>
    <div class="tbl-wrap" style="max-height:60vh"><table><thead><tr><th>Status</th><th>Bin</th><th>Tool</th><th>What was found</th><th>Link</th></tr></thead><tbody>
    ${list.map(x => `<tr class="click" data-open="${esc(x.bin)}"><td><span class="pill ${x.link_status === "check" ? "warn" : "ok"}">${x.link_status === "check" ? "Check" : "Fixed"}</span></td><td class="mono">${esc(x.bin)}</td><td>${esc(x.name)}<div class="muted" style="font-size:12px">${esc(x.manufacturer || "")}</div></td><td style="font-size:13px">${esc(x.link_note || "")}</td>
      <td>${x.web_link && /^https:\/\//i.test(x.web_link) ? `<a href="${esc(x.web_link)}" target="_blank" rel="noopener">open ↗</a>` : "–"}</td></tr>`).join("")}</tbody></table></div>`);
  $("#modalBody").onclick = e => { if (e.target.closest("a")) return; const tr = e.target.closest("[data-open]"); if (tr) openTool(tr.dataset.open); };
}
function downloadCsv(name, rows, cols) {
  const cell = v => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const text = "﻿" + [cols.join(",")].concat(rows.map(r => cols.map(c => cell(r[c])).join(","))).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
}
/* Book-out screen: "Find tool" opens the same finder in a window */
function findToolDialog() {
  openModal(`<div class="modal-head"><h2>Find a tool</h2><span class="muted">Pick a filter on the left: the next filters only show what is left. Click a tool to load it.</span><button class="btn small" onclick="closeModal()">✕</button></div><div id="findBox"></div>`, "xl");
  finder($("#findBox"), { compact: true, onPick: bin => { closeModal(); lookup(bin); } }).then(() => { const s = $("#findBox .fsearch"); if (s) s.focus(); });
}

/* ======================================================================
   DASHBOARD
   ====================================================================== */
async function viewDashboard() {
  $("#view").innerHTML = `<div class="big-empty"><span class="spinner"></span></div>`;
  let d;
  try { d = await api("GET", "/api/dashboard"); } catch (e) { return fail(e); }
  const k = d.kpi, F = fin(), wv = w => F ? n(w.value) : n(w.qty), max = Math.max(1, ...d.weekly.map(wv));
  const Bd = fin() ? await api("GET", "/api/budget").catch(() => null) : null;
  $("#view").innerHTML = `
  <h1>Dashboard</h1>
  ${Bd && n(Bd.budget_amount) ? `<a href="#/budget" class="panel dashbudget" style="display:grid;grid-template-columns:260px 1fr;gap:18px;align-items:center;margin-bottom:16px;text-decoration:none;color:inherit">${budgetGauge(Bd, 260)}
     <div>${zoneBanner(Bd)}<div class="row" style="margin-top:10px;gap:28px"><div><small class="muted">APPROVED / ORDERED</small><div style="font-size:20px;font-weight:800">${money0(Bd.committed_value)}</div></div>
     ${n(Bd.pending_mgmt_value) ? `<div><small class="muted">WAITING FOR MANAGEMENT</small><div style="font-size:20px;font-weight:800;color:var(--warn)">${money0(Bd.pending_mgmt_value)}</div></div>` : ""}
     <div><small class="muted">RECEIVED</small><div style="font-size:20px;font-weight:800">${money0(Bd.received_value)}</div></div></div></div></a>` : ""}
  <div class="kpis">
    ${F ? `<div class="kpi"><small>Stock value on hand</small><b>${money0(k.value)}</b></div>` : ""}
    <div class="kpi"><small>Active tools</small><b>${k.tools}</b></div>
    <div class="kpi ${k.below_min ? "alert" : ""}"><a href="#/reorder"><small>Below minimum</small><b>${k.below_min}</b></a></div>
    <div class="kpi ${k.empty ? "alert" : ""}"><small>Empty bins</small><b>${k.empty}</b></div>
    <div class="kpi"><a href="#/orders"><small>Open order lines</small><b>${k.open_orders}</b></a></div>
    ${[["today", "Issued today"], ["week", "Issued last 7 days"], ["month", "Issued last 30 days"]].map(([p, l]) => `<div class="kpi"><small>${l}</small><b>${F ? money0(k["out_" + p + "_value"]) : k["out_" + p]}</b><span class="muted">${F ? k["out_" + p] + " transactions" : "book-outs"}</span></div>`).join("")}
  </div>
  <div class="grid2">
    <div class="panel"><h2>Tooling issued per week (${F ? "value" : "pieces"})</h2>
      <div class="bars">${d.weekly.map(w => `<div class="b" title="${esc(w.start)}: ${F ? money(w.value) + " – " : ""}${q(w.qty)} pcs"><em>${F ? (wv(w) >= 1000 ? Math.round(wv(w) / 1000) + "k" : Math.round(wv(w))) : q(w.qty)}</em><i style="height:${Math.round(wv(w) / max * 100)}%"></i><span>${esc(String(w.start).slice(5))}</span></div>`).join("") || `<div class="muted">No book-outs in the last 12 weeks</div>`}</div></div>
    <div class="panel"><h2>Most used tools – last 90 days</h2>
      <table><tbody>${(F ? d.top : d.top.slice().sort((a, b) => b.qty - a.qty)).map(t => `<tr class="click" data-bin="${esc(t.bin)}"><td class="mono">${esc(t.bin)}</td><td>${esc(t.name)}</td><td class="num">${q(t.qty)} pcs</td>${F ? `<td class="num"><b>${money0(t.value)}</b></td>` : ""}</tr>`).join("")}</tbody></table></div>
    <div class="panel"><h2>Who booked out the most – last 30 days</h2>
      <table><tbody>${d.users.map(u => `<tr><td>${esc(u.username)}</td><td class="num">${u.n} book-outs</td>${F ? `<td class="num"><b>${money0(u.value)}</b></td>` : ""}</tr>`).join("")}</tbody></table></div>
    <div class="panel"><h2>Latest activity</h2>
      <table><tbody>${d.recent.map(m => `<tr class="click" data-bin="${esc(m.bin)}"><td class="muted">${dt(m.ts)}</td><td><span class="pill ${KIND_PILL[m.kind]}">${KIND_NAME[m.kind]}</span></td><td class="num">${q(m.qty)}</td><td>${esc(m.name)}</td><td>${esc(m.username || "")}</td></tr>`).join("")}</tbody></table></div>
  </div>`;
  $("#view").onclick = e => { const tr = e.target.closest("tr[data-bin]"); if (tr) openTool(tr.dataset.bin); };
}

/* ======================================================================
   TRENDS  – what gets used, what's changing, what will run out
   ====================================================================== */
let trendTab = "top", trendDays = 90;
async function viewTrends() {
  $("#view").onclick = null;
  $("#view").innerHTML = `<div class="big-empty"><span class="spinner"></span></div>`;
  let d;
  try { d = await api("GET", "/api/trends?days=" + trendDays); } catch (e) { return fail(e); }
  const F = fin();
  const tabs = [["top", "Most used"], ["rising", "Rising / new"], ["falling", "Falling"], ["runout", `Running out <span class="n">${d.runout.length}</span>`],
    ["dead", `Slow / dead stock <span class="n">${d.dead_count}</span>`], ["types", "By type – 12 months"], ["jobs", "Top job cards"], ["all", "All used tools"]];
  $("#view").innerHTML = `
  <div class="row" style="margin-bottom:12px"><h1 class="grow" style="margin:0">Trends</h1>
    <label class="row" style="gap:6px">Look back <select id="tDays">${[30, 60, 90, 180, 365].map(x => `<option value="${x}" ${x === trendDays ? "selected" : ""}>${x} days</option>`).join("")}</select></label>
    <a class="btn primary" href="#/reorder">Order suggestions →</a></div>
  <div class="kpis">
    <div class="kpi"><small>Tools used</small><b>${d.tools_used}</b><span class="muted">last ${d.days} days</span></div>
    <div class="kpi"><small>Pieces booked out</small><b>${q(d.pieces)}</b><span class="muted">${q(d.pieces / (d.days / 7))} per week</span></div>
    ${F ? `<div class="kpi"><small>Tooling used (value)</small><b>${money0(d.value_total)}</b><span class="muted">${money0(d.value_total / (d.days / 30.4))} per month</span></div>` : ""}
    <div class="kpi ${d.runout.length ? "alert" : ""}"><small>Will run out before a re-order arrives</small><b>${d.runout.length}</b></div>
    <div class="kpi"><small>Not used for 6 months</small><b>${d.dead_count}</b>${F ? `<span class="muted">${money0(d.dead_value)} tied up</span>` : ""}</div>
  </div>
  <div class="tabs" id="trTabs">${tabs.map(([k, l]) => `<button data-t="${k}" class="${k === trendTab ? "on" : ""}">${l}</button>`).join("")}</div>
  <div id="trBody"></div>`;
  $("#tDays").onchange = e => { trendDays = Number(e.target.value); viewTrends(); };
  $("#trTabs").onclick = e => { const b = e.target.closest("button"); if (b) { trendTab = b.dataset.t; viewTrends(); } };
  $("#trBody").onclick = e => { const tr = e.target.closest("tr[data-bin]"); if (tr) openTool(tr.dataset.bin); };
  const trend = r => r.trend_pct == null ? (r.used ? `<span class="pill info">new</span>` : "") : `<span class="pill ${r.trend_pct > 0 ? "warn" : r.trend_pct < 0 ? "grey" : ""}">${r.trend_pct > 0 ? "▲" : r.trend_pct < 0 ? "▼" : ""} ${Math.abs(r.trend_pct)}%</span>`;
  const cover = r => r.cover_weeks == null ? "" : r.cover_weeks === 0 ? `<span class="pill bad">empty</span>` : `<span class="pill ${r.cover_weeks <= r.lead_weeks ? "bad" : r.cover_weeks <= r.lead_weeks + 2 ? "warn" : "ok"}">${q(r.cover_weeks)} wk</span>`;
  const table = (rows, extra = []) => `<div class="tbl-wrap" style="max-height:calc(100vh - 330px)"><table><thead><tr><th></th><th>Bin</th><th>Tool</th><th>Type · size</th>
      <th class="num">Used</th><th class="num">Before</th><th>Change</th><th class="num">Per week</th><th class="num">In stock</th><th>Lasts</th><th>Runs out</th><th class="num">On order</th>${F ? `<th class="num">Value used</th>` : ""}${extra.map(x => `<th>${x[0]}</th>`).join("")}</tr></thead><tbody>
      ${rows.map(r => `<tr class="click" data-bin="${esc(r.bin)}"><td>${img(r)}</td><td class="mono">${esc(r.bin)}</td><td><b>${esc(r.name)}</b><div class="muted" style="font-size:12px">${esc(r.manufacturer || "")} · ${esc(r.supplier || "")}</div></td>
        <td>${esc(r.type || "")}<div class="muted" style="font-size:12px">${esc(r.size || "")}</div></td><td class="num"><b>${q(r.used)}</b></td><td class="num muted">${q(r.used_prev)}</td><td>${trend(r)}</td>
        <td class="num">${q(r.per_week)}</td><td class="num">${stockPill({ on_hand: r.on_hand, to_order: r.on_hand < r.min_stock ? 1 : 0 })}</td><td>${cover(r)}</td><td>${d10(r.runout)}</td><td class="num">${n(r.on_order) ? `<span class="pill info">${q(r.on_order)}</span>` : ""}</td>
        ${F ? `<td class="num">${money0(r.value_used)}</td>` : ""}${extra.map(x => `<td>${x[1](r)}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="14" class="muted" style="padding:24px;text-align:center">Nothing here for this period</td></tr>`}</tbody></table></div>`;
  const body = $("#trBody");
  const help = t => `<p class="muted">${t}</p>`;
  if (trendTab === "top") body.innerHTML = help(`The tools booked out most in the last ${d.days} days, compared with the ${d.days} days before. “Lasts” is how long the current stock will last at this rate.`) + table(d.top)
    + (F ? `<h2 class="sect">Biggest spend</h2>` + table(d.top_value) : "");
  if (trendTab === "rising") body.innerHTML = help("Used at least 25% more than the period before – check min/max on these so they don't run dry.") + table(d.rising)
    + `<h2 class="sect">New – not used in the period before</h2>` + table(d.new);
  if (trendTab === "falling") body.innerHTML = help("Used a lot less than before – maybe a job finished. Consider lowering max stock.") + table(d.falling);
  if (trendTab === "runout") body.innerHTML = help("At the current rate these will run out before a new order would arrive (supplier lead time from your own order history, or the default). Already on order is shown.") + table(d.runout, [["Lead time", r => `${q(r.lead_weeks)} wk`]]);
  if (trendTab === "dead") body.innerHTML = help("In stock but not booked out for 6 months or more – money sitting in drawers. Consider returning, using up or lowering min/max.")
    + `<div class="tbl-wrap" style="max-height:calc(100vh - 330px)"><table><thead><tr><th></th><th>Bin</th><th>Location</th><th>Tool</th><th>Type · size</th><th class="num">In stock</th><th class="num">Min/Max</th><th>Last used</th>${F ? `<th class="num">Value</th>` : ""}</tr></thead><tbody>
      ${d.dead.map(r => `<tr class="click" data-bin="${esc(r.bin)}"><td>${img(r)}</td><td class="mono">${esc(r.bin)}</td><td class="mono">${esc(r.location || "")}</td><td><b>${esc(r.name)}</b></td><td>${esc(r.type || "")} <span class="muted">${esc(r.size || "")}</span></td><td class="num">${q(r.on_hand)}</td><td class="num muted">${q(r.min_stock)}/${q(r.max_stock)}</td><td>${r.last_used ? d10(r.last_used) : `<span class="muted">never</span>`}</td>${F ? `<td class="num">${money0(r.stock_value)}</td>` : ""}</tr>`).join("")}</tbody></table></div>
      ${d.dead_count > d.dead.length ? `<p class="muted">Showing the top ${d.dead.length} of ${d.dead_count}.</p>` : ""}`;
  if (trendTab === "types") {
    const months = Array.from(new Set(d.months.map(m => m.mon))).sort();
    const types = {};
    d.months.forEach(m => { types[m.type] = types[m.type] || {}; types[m.type][m.mon] = m; });
    const key = F ? "value" : "qty";
    const tot = t => months.reduce((a, m) => a + n((types[t][m] || {})[key]), 0);
    const order = Object.keys(types).sort((a, b) => tot(b) - tot(a));
    const max = Math.max(1, ...d.months.map(m => n(m[key])));
    body.innerHTML = help(`${F ? "Value" : "Pieces"} booked out per tool type per month. Darker = more.`) + `<div class="tbl-wrap"><table><thead><tr><th>Type</th>${months.map(m => `<th class="num">${esc(m.slice(2))}</th>`).join("")}<th class="num">Total</th></tr></thead><tbody>
      ${order.map(t => `<tr><td><b>${esc(t)}</b></td>${months.map(m => { const v = n((types[t][m] || {})[key]); return `<td class="num" style="background:rgba(245,165,36,${(v / max * 0.85).toFixed(2)})">${v ? (F ? money0(v).replace(/^R\s/, "") : q(v)) : ""}</td>`; }).join("")}<td class="num"><b>${F ? money0(tot(t)) : q(tot(t))}</b></td></tr>`).join("")}</tbody></table></div>`;
  }
  if (trendTab === "jobs") body.innerHTML = help(`Job cards that used the most tooling in the last ${d.days} days.`) + `<div class="tbl-wrap"><table><thead><tr><th>Job card</th><th class="num">Book-outs</th><th class="num">Pieces</th>${F ? `<th class="num">Value</th>` : ""}<th>First</th><th>Last</th></tr></thead><tbody>
      ${d.jobs.map(j => `<tr class="click" data-job="${esc(j.job_card)}"><td class="mono"><b>${esc(j.job_card)}</b></td><td class="num">${j.lines}</td><td class="num">${q(j.qty)}</td>${F ? `<td class="num">${money0(j.value)}</td>` : ""}<td>${d10(j.first)}</td><td>${d10(j.last)}</td></tr>`).join("")}</tbody></table></div>`;
  if (trendTab === "all") body.innerHTML = help("Every tool booked out in the period. Click a column heading in the CSV to sort further.") + `<div class="row" style="margin-bottom:8px"><button class="btn" id="trCsv">Export CSV</button></div>` + table(d.all.sort((a, b) => b.used - a.used));
  if ($("#trCsv")) $("#trCsv").onclick = () => downloadCsv(`tool-usage-${d.days}d.csv`, d.all, ["bin", "name", "type", "size", "manufacturer", "supplier", "used", "used_prev", "trend_pct", "per_week", "on_hand", "cover_weeks", "runout", "on_order", "min_stock", "max_stock"].concat(F ? ["value_used"] : []));
  body.addEventListener("click", e => { const j = e.target.closest("[data-job]"); if (j) { repTab = "job"; location.hash = "#/reports"; setTimeout(() => { const i = $("#uv"); if (i) { i.value = j.dataset.job; $("#ugo").click(); } }, 300); } });
}

/* ======================================================================
   REORDER  – order planner with budget
   ====================================================================== */
let plan = null;
const BASIS = { last: "Last price paid", avg: "Average of all prices", max: "Highest price paid (safe)", quote: "Latest supplier quote" };
async function viewReorder() {
  $("#view").onclick = null;
  if (!has("view_trends")) return viewReorderSimple();
  plan = plan || { budget: "", fillMax: false, q: "", drawer: "", supplier: "", brand: "", type: "", basis: "last", group: true, extra: [], keep: {} };
  $("#view").innerHTML = `<div class="big-empty"><span class="spinner"></span></div>`;
  let d;
  try { d = await api("GET", "/api/suggest" + (plan.extra.length ? "?bins=" + encodeURIComponent(plan.extra.join(",")) : "")); } catch (e) { return fail(e); }
  const F = fin(), B = d.budget, lines = d.lines;
  if (F && B && plan.budget === "" && B.remaining_value != null) plan.budget = Math.max(0, Math.floor(B.remaining_value));
  // remember quantities people typed, across filter changes and reloads
  lines.forEach(l => { if (plan.keep[l.bin] != null) { l.qty = plan.keep[l.bin].qty; l.manual = true; l.picked = plan.keep[l.bin].picked; } });
  const opts = (key, cur, all) => {
    const c = {};
    lines.forEach(l => { const v = l[key] || "(blank)"; c[v] = (c[v] || 0) + 1; });
    return `<option value="">${all}</option>` + Object.keys(c).sort(natCmp).map(v => `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(v)} (${c[v]})</option>`).join("");
  };
  $("#view").innerHTML = `
  <div class="row" style="margin-bottom:12px"><h1 class="grow" style="margin:0">Order planner <span class="muted" style="font-size:15px;font-weight:400">${lines.length} tools need ordering</span></h1>
    <button class="btn noprint" id="pCsv">Export CSV</button><button class="btn noprint" onclick="print()">Print</button></div>
  ${F ? budgetBar(B) : ""}
  <div class="panel noprint" style="margin-bottom:12px">
    <div class="row">
      <input id="pQ" class="grow" placeholder="Search name, bin, size, description…" value="${esc(plan.q)}" style="font-size:16px;min-width:220px">
      <select id="pDrawer">${opts("drawer", plan.drawer, "All drawers")}</select>
      <select id="pSup">${opts("supplier", plan.supplier, "All suppliers")}</select>
      <select id="pBrand">${opts("manufacturer", plan.brand, "All brands")}</select>
      <select id="pType">${opts("type", plan.type, "All types")}</select>
      <button class="btn small" id="pClear">Clear filters</button>
    </div>
    <div class="row" style="margin-top:10px">
      ${F ? `<label class="f" style="width:170px">Spend this time (${esc(S.cfg.currency || "R")})<input id="pBudget" inputmode="decimal" value="${esc(plan.budget)}" placeholder="no limit"></label>
      <label class="f" style="width:230px">Estimate prices from<select id="pBasis">${Object.entries(BASIS).map(([k, l]) => `<option value="${k}" ${k === plan.basis ? "selected" : ""}>${l}</option>`).join("")}</select></label>` : ""}
      <label class="row" style="gap:6px;margin-top:16px"><input type="checkbox" id="pMax" ${plan.fillMax ? "checked" : ""}> Fill up to max if the money allows</label>
      <label class="row" style="gap:6px;margin-top:16px"><input type="checkbox" id="pGroup" ${plan.group ? "checked" : ""}> Group by supplier</label>
      <span class="grow"></span>
      <label class="f" style="width:200px">Add any other tool<input id="pAdd" placeholder="scan or type bin / barcode"></label>
      <button class="btn" id="pReset" style="margin-top:16px" title="Forget the quantities you typed">Reset qtys</button>
      <button class="btn primary" id="pRun" style="margin-top:16px">${F ? "Plan within budget" : "Suggest quantities"}</button>
    </div>
    <details class="help"><summary>How the suggestions work</summary><p class="muted" style="margin:6px 0 0;font-size:13px">Most urgent first: empty tools that get used → will run out before a new order arrives → below minimum. ${F ? "Money goes to <b>minimum</b> first, then <b>" + q(d.cover_weeks) + " weeks of use</b>, then (if ticked) <b>max</b>. Lines that don't fit stay at 0. " : ""}Tick what to order and change any quantity – what you type is kept. The budget is shared over the tools that match your filters.</p></details>
  </div>
  <div class="tbl-wrap" style="max-height:calc(100vh - ${F ? 480 : 380}px)"><table><thead><tr><th class="noprint"><input type="checkbox" id="pAll"></th><th>Why</th><th>Bin</th><th>Loc</th><th>Tool</th><th>Supplier / brand</th><th class="num">Stock</th><th class="num">On order</th><th class="num">Min/Max</th><th class="num">Use/wk</th><th class="num">To min</th><th class="num">To max</th><th class="num">Order</th>${F ? `<th class="num">Est. each</th><th class="num">Est. cost</th>` : ""}</tr></thead><tbody id="pBody"></tbody></table></div>
  <div class="planbar noprint"><span id="pSum" class="grow"></span>${has("request_orders") ? `<button class="btn primary" id="pSend">Send ticked for quotes</button>` : ""}</div>`;

  const words = () => plan.q.toLowerCase().split(/\s+/).filter(Boolean);
  const visible = () => lines.filter(l => (!plan.drawer || (l.drawer || "(blank)") === plan.drawer) && (!plan.supplier || (l.supplier || "(blank)") === plan.supplier)
    && (!plan.brand || (l.manufacturer || "(blank)") === plan.brand) && (!plan.type || (l.type || "(blank)") === plan.type)
    && words().every(w => [l.bin, l.name, l.size, l.description, l.barcode, l.location, l.type].join(" ").toLowerCase().includes(w)));
  const est = l => {
    if (!F) return 0;
    const pick = { last: l.price_last, avg: l.price_avg, max: l.price_max, quote: l.price_quote || l.price_last }[plan.basis];
    return n(pick || l.price_last || l.price_avg || l.unit_price || l.list_price);
  };
  const mon = ts => { if (!ts) return ""; const d = new Date(String(ts).slice(0, 10)); return isNaN(d) ? "" : d.toLocaleString("en-GB", { month: "short", year: "numeric" }); };
  const estNote = l => {
    if (!F) return "";
    if (!l.price_n && !l.price_quote) return l.list_price ? "list price only" : "no price history";
    const parts = [];
    if (l.price_last) parts.push(`last ${money0(l.price_last)} ${mon(l.price_last_ts)}`);
    if (l.price_n > 1 && l.price_min !== l.price_max) parts.push(`range ${money0(l.price_min)}–${money0(l.price_max)}`);
    if (l.price_n > 1) parts.push(`${l.price_n} prices`);
    if (l.price_quote) parts.push(`quote ${money0(l.price_quote)}`);
    return parts.join(" · ");
  };
  const isPicked = l => l.picked !== undefined ? l.picked : l.qty > 0;
  const remember = l => { plan.keep[l.bin] = { qty: l.qty, picked: isPicked(l) }; };
  const allocate = () => {
    const rows = visible();
    let left = F && String(plan.budget).trim() !== "" ? n(plan.budget) : Infinity;
    rows.forEach(l => { l.left_out = 0; if (l.manual) left -= isPicked(l) ? l.qty * est(l) : 0; else { l.qty = 0; l.stage = ""; l.picked = undefined; } });
    const stages = [["need_min", "min"], ["need_use", "use"]].concat(plan.fillMax ? [["need_max", "max"]] : []);
    for (const [key, stage] of stages) {
      for (const l of rows) {
        if (l.manual) continue;
        const want = Math.max(0, Math.ceil(n(l[key])) - l.qty);
        if (!want) continue;
        const p = est(l);
        const fit = p > 0 ? Math.min(want, Math.floor((left + 1e-6) / p)) : want;
        if (fit > 0) { l.qty += fit; left -= fit * p; l.stage = stage; }
        if (fit < want && stage === "min") l.left_out = want - fit;
      }
    }
    drawPlan();
  };
  const row = l => `<tr data-bin="${esc(l.bin)}" class="${isPicked(l) ? "" : "dimrow"}"><td class="noprint"><input type="checkbox" class="pPick" ${isPicked(l) ? "checked" : ""}></td>
      <td style="max-width:200px"><span class="pill ${l.urgency < 1 ? "bad" : l.urgency < 20 ? "warn" : l.urgency >= 90 ? "grey" : "info"}" style="white-space:normal">${esc(l.why)}</span>${l.raise_max ? `<div class="muted" style="font-size:11px">Used faster than max allows – raise max?</div>` : ""}${l.left_out ? `<div style="font-size:11px;color:var(--bad)">Over budget: ${q(l.left_out)} more to reach min</div>` : ""}</td>
      <td class="mono click" data-open="${esc(l.bin)}">${esc(l.bin)}</td><td class="mono">${esc(l.location || "")}</td>
      <td><b>${esc(l.name)}</b><div class="muted" style="font-size:12px">${esc([l.type, l.size].filter(Boolean).join(" · "))}</div></td>
      <td>${esc(l.supplier || "")}<div class="muted" style="font-size:12px">${esc(l.manufacturer || "")}</div></td>
      <td class="num">${q(l.on_hand)}</td><td class="num">${n(l.on_order) ? q(l.on_order) : ""}</td><td class="num muted">${q(l.min_stock)}/${q(l.max_stock)}</td><td class="num">${l.per_week ? q(l.per_week) : ""}</td>
      <td class="num">${q(l.need_min)}</td><td class="num">${q(l.need_max)}</td>
      <td class="num"><input class="pQty" inputmode="numeric" value="${l.qty || ""}" placeholder="0" style="width:64px;text-align:right${l.manual ? ";border-color:var(--accent)" : ""}"></td>
      ${F ? `<td class="num" style="white-space:nowrap">${est(l) ? money(est(l)) : `<span class="pill warn">no price</span>`}<div class="muted" style="font-size:11px;white-space:normal;max-width:260px;margin-left:auto">${esc(estNote(l))}</div></td><td class="num cost"><b>${l.qty && est(l) && isPicked(l) ? money0(l.qty * est(l)) : ""}</b></td>` : ""}</tr>`;
  const drawPlan = () => {
    const rows = visible();
    if (!rows.length) { $("#pBody").innerHTML = `<tr><td colspan="15" class="muted" style="padding:30px;text-align:center">Nothing matches these filters</td></tr>`; return sum(); }
    if (plan.group) {
      const g = {};
      rows.forEach(l => (g[l.supplier || "(no supplier)"] = g[l.supplier || "(no supplier)"] || []).push(l));
      $("#pBody").innerHTML = Object.keys(g).sort(natCmp).map(k => {
        const sel = g[k].filter(l => isPicked(l) && l.qty > 0);
        return `<tr class="grp"><td class="noprint"><input type="checkbox" class="gPick" data-g="${esc(k)}" ${sel.length === g[k].length ? "checked" : ""}></td><td colspan="${F ? 14 : 12}"><b>${esc(k)}</b> <span class="muted">· ${g[k].length} tools · ${sel.length} ticked${F ? " · est. " + money0(sel.reduce((a, l) => a + l.qty * est(l), 0)) : ""}</span></td></tr>` + g[k].map(row).join("");
      }).join("");
    } else $("#pBody").innerHTML = rows.map(row).join("");
    sum();
  };
  const sum = () => {
    const rows = visible(), sel = rows.filter(l => isPicked(l) && l.qty > 0);
    const cost = sel.reduce((a, l) => a + l.qty * est(l), 0), noPrice = sel.filter(l => !est(l)).length;
    const toMin = rows.reduce((a, l) => a + n(l.need_min) * est(l), 0), toMax = rows.reduce((a, l) => a + n(l.need_max) * est(l), 0);
    $("#pSum").innerHTML = `<b>${sel.length}</b> ticked · <b>${q(sel.reduce((a, l) => a + l.qty, 0))}</b> pieces` + (F ? ` · est. <b>${money0(cost)}</b>` +
      (String(plan.budget).trim() !== "" ? ` of ${money0(plan.budget)} <span class="pill ${cost > n(plan.budget) ? "bad" : "ok"}">${cost > n(plan.budget) ? "over by " + money0(cost - n(plan.budget)) : money0(n(plan.budget) - cost) + " left"}</span>` : "")
      + (noPrice ? ` <span class="pill warn">${noPrice} without a price</span>` : "") + ` <span class="muted">· all shown to min ≈ ${money0(toMin)}, to max ≈ ${money0(toMax)}</span>` : "");
    if ($("#pAll")) $("#pAll").checked = rows.length > 0 && rows.every(isPicked);
  };
  allocate();

  const setF = (k, v) => { plan[k] = v; allocate(); };
  let t;
  $("#pQ").oninput = e => { plan.q = e.target.value; clearTimeout(t); t = setTimeout(allocate, 200); };
  $("#pDrawer").onchange = e => setF("drawer", e.target.value);
  $("#pSup").onchange = e => setF("supplier", e.target.value);
  $("#pBrand").onchange = e => setF("brand", e.target.value);
  $("#pType").onchange = e => setF("type", e.target.value);
  $("#pClear").onclick = () => { Object.assign(plan, { q: "", drawer: "", supplier: "", brand: "", type: "" }); viewReorder(); };
  $("#pMax").onchange = e => setF("fillMax", e.target.checked);
  $("#pGroup").onchange = e => { plan.group = e.target.checked; drawPlan(); };
  if ($("#pBasis")) $("#pBasis").onchange = e => setF("basis", e.target.value);
  $("#pRun").onclick = () => { if ($("#pBudget")) plan.budget = $("#pBudget").value.replace(/[^\d.]/g, ""); allocate(); };
  if ($("#pBudget")) $("#pBudget").onkeydown = e => { if (e.key === "Enter") $("#pRun").click(); };
  $("#pReset").onclick = () => { plan.keep = {}; lines.forEach(l => { l.manual = false; l.picked = undefined; }); allocate(); };
  $("#pAdd").onkeydown = async e => {
    if (e.key !== "Enter") return;
    const code = e.target.value.trim(); if (!code) return;
    try {
      const r = await api("GET", "/api/lookup?code=" + encodeURIComponent(code));
      if (!r.tool) return toast(`Nothing found for “${code}”`, "bad");
      if (!plan.extra.includes(r.tool.bin)) plan.extra.push(r.tool.bin);
      plan.keep[r.tool.bin] = { qty: Math.max(1, (plan.keep[r.tool.bin] || {}).qty || 1), picked: true };
      Object.assign(plan, { q: "", drawer: "", supplier: "", brand: "", type: "" });
      toast(`Added ${r.tool.name}`, "ok"); viewReorder();
    } catch (err) { fail(err); }
  };
  const byBin = b => lines.find(l => l.bin === b);
  $("#pAll").onchange = e => { visible().forEach(l => { l.picked = e.target.checked; if (e.target.checked && !l.qty) l.qty = Math.max(1, Math.ceil(n(l.need_min)) || 1); l.manual = true; remember(l); }); drawPlan(); };
  $("#pBody").oninput = e => {
    if (!e.target.classList.contains("pQty")) return;
    const tr = e.target.closest("tr[data-bin]"), l = byBin(tr.dataset.bin);
    l.qty = Math.max(0, Math.round(n(e.target.value))); l.manual = true; l.picked = l.qty > 0; remember(l);
    $(".pPick", tr).checked = l.picked; tr.classList.toggle("dimrow", !l.picked); e.target.style.borderColor = "var(--accent)";
    if (F) $(".cost", tr).innerHTML = l.qty && est(l) ? `<b>${money0(l.qty * est(l))}</b>` : "";
    sum();
  };
  $("#pBody").onchange = e => {
    if (e.target.classList.contains("pPick")) {
      const l = byBin(e.target.closest("tr").dataset.bin);
      l.picked = e.target.checked; l.manual = true;
      if (l.picked && !l.qty) l.qty = Math.max(1, Math.ceil(n(l.need_min)) || 1);
      remember(l); drawPlan();
    }
    if (e.target.classList.contains("gPick")) {
      visible().filter(l => (l.supplier || "(no supplier)") === e.target.dataset.g).forEach(l => { l.picked = e.target.checked; l.manual = true; if (l.picked && !l.qty) l.qty = Math.max(1, Math.ceil(n(l.need_min)) || 1); remember(l); });
      drawPlan();
    }
  };
  $("#pBody").onclick = e => { const o = e.target.closest("[data-open]"); if (o) openTool(o.dataset.open); };
  const chosen = () => visible().filter(l => isPicked(l) && l.qty > 0);
  $("#pCsv").onclick = () => downloadCsv("order-plan.csv", chosen().map(l => ({ ...l, est_each: est(l), est_cost: l.qty * est(l), price_basis: BASIS[plan.basis] })),
    ["supplier", "manufacturer", "bin", "location", "name", "type", "size", "barcode", "on_hand", "on_order", "min_stock", "max_stock", "per_week", "qty"].concat(F ? ["est_each", "est_cost", "price_basis", "price_last", "price_last_ts", "price_avg", "price_min", "price_max", "price_quote"] : []));
  if ($("#pSend")) $("#pSend").onclick = async () => {
    const sel = chosen();
    if (!sel.length) return toast("Tick at least one tool with a quantity", "bad");
    const cost = sel.reduce((a, l) => a + l.qty * est(l), 0);
    if (!confirm(`Send ${sel.length} lines${F ? ` (est. ${money0(cost)})` : ""} to Orders as quote requests?`)) return;
    try {
      const r = await api("POST", "/api/orders", { lines: sel.map(l => ({ bin: l.bin, qty: l.qty, supplier: l.supplier, notes: F && est(l) ? `Est. ${money(est(l))} each (${BASIS[plan.basis].toLowerCase()})` : "" })),
        notes: `Order plan ${new Date().toISOString().slice(0, 10)}` });
      sel.forEach(l => { delete plan.keep[l.bin]; });
      plan.extra = plan.extra.filter(b => !sel.some(l => l.bin === b));
      toast(`Quote request #${r.group} sent (${r.ids.length} lines) – approve it under Orders when the prices are in`, "ok", "Open", () => { orderTab = "QUOTES"; location.hash = "#/orders"; }, 8000);
      viewReorder();
    } catch (e) { fail(e); }
  };
}
function budgetBar(B) {
  if (!B) return "";
  const amt = n(B.budget_amount), used = n(B.committed_value), pend = n(B.pending_mgmt_value), thr = n(B.threshold_value);
  const pct = v => amt ? Math.min(100, Math.max(0, v / amt * 100)) : 0;
  const col = B.zone === "over" ? "var(--bad)" : B.zone === "mgmt" ? "var(--warn)" : "var(--ok)";
  return `<div class="panel budget" style="margin-bottom:12px"><div class="row">
    <div><small class="muted">BUDGET ${esc(B.month)}</small><div style="font-size:20px;font-weight:800">${amt ? money0(amt) : `<span class="muted">not set</span>`}</div></div>
    <div><small class="muted">APPROVED / ORDERED</small><div style="font-size:20px;font-weight:800">${money0(used)}</div></div>
    <div><small class="muted">LEFT</small><div style="font-size:20px;font-weight:800;color:${col}">${B.remaining_value == null ? "–" : money0(B.remaining_value)}</div></div>
    ${pend ? `<div><small class="muted">WAITING FOR MANAGEMENT</small><div style="font-size:16px;font-weight:700;color:var(--warn)">${money0(pend)}</div></div>` : ""}
    <div><small class="muted">RECEIVED</small><div style="font-size:16px;font-weight:700">${money0(B.received_value)}</div></div>
    <span class="grow"></span><a class="btn small" href="#/budget">Budget details</a></div>
    ${amt ? `<div class="meter big"><i style="width:${pct(used)}%;background:#3b4350"></i><i class="hatch" style="width:${Math.max(0, Math.min(pct(pend), 100 - pct(used)))}%"></i>${thr && thr < amt ? `<b class="mark" style="left:${pct(amt - thr)}%" title="Management approval below ${esc(money0(thr))} left"></b>` : ""}</div>
      <div class="zone-line" style="color:${col}">${B.zone === "over" ? "Over budget – management approves every order" : B.zone === "mgmt" ? `Management zone – less than ${money0(thr)} left, approvals go to management` : `${money0(n(B.remaining_value) - thr)} before management approval is needed`}</div>` : ""}</div>`;
}
document.addEventListener("click", async e => {
  if (!e.target.closest("#setBudget")) return;
  const month = new Date().toISOString().slice(0, 7);
  const v = prompt(`Tooling budget for ${month} (${S.cfg.currency || "R"}):`);
  if (v === null) return;
  try { await api("POST", "/api/budget", { month, amount: v.replace(/[^\d.]/g, "") }); toast("Budget saved", "ok"); route(); } catch (err) { fail(err); }
});
async function viewReorderSimple() {
  $("#view").innerHTML = `<div class="big-empty"><span class="spinner"></span></div>`;
  let rows;
  try { rows = await api("GET", "/api/reorder"); } catch (e) { return fail(e); }
  $("#view").innerHTML = `<div class="row" style="margin-bottom:12px"><h1 class="grow" style="margin:0">Below minimum – ${rows.length} tools</h1><button class="btn" onclick="print()">Print</button></div>
  <div class="tbl-wrap"><table><thead><tr><th>Bin</th><th>Location</th><th>Tool</th><th>Supplier</th><th class="num">Stock</th><th class="num">Min/Max</th><th class="num">On order</th></tr></thead><tbody>
  ${rows.map(t => `<tr class="click" data-bin="${esc(t.bin)}"><td class="mono">${esc(t.bin)}</td><td class="mono">${esc(t.location || "")}</td><td><b>${esc(t.name)}</b></td><td>${esc(t.supplier || "")}</td><td class="num">${stockPill(t)}</td><td class="num muted">${q(t.min_stock)}/${q(t.max_stock)}</td><td class="num">${n(t.on_order) ? q(t.on_order) : ""}</td></tr>`).join("")}</tbody></table></div>`;
  $("#view").onclick = e => { const tr = e.target.closest("tr[data-bin]"); if (tr) openTool(tr.dataset.bin); };
}

/* ======================================================================
   BUDGET  – what's left this month, management zone, month to month
   ====================================================================== */
function budgetGauge(B, w = 360) {
  const amt = n(B.budget_amount), used = Math.max(0, n(B.committed_value)), pend = n(B.pending_mgmt_value), thr = n(B.threshold_value);
  if (!amt) return `<div class="muted">No budget set for ${esc(B.month)}</div>`;
  const left = amt - used, h = w * 0.64, cx = w / 2, cy = w * 0.52, r = w * 0.42, sw = w * 0.11;
  const pt = f => { const a = Math.PI * (1 - Math.min(1, Math.max(0, f))); return [cx + r * Math.cos(a), cy - r * Math.sin(a)]; };
  const arc = (f0, f1, color, extra = "") => { if (f1 <= f0) return ""; const [x0, y0] = pt(f0), [x1, y1] = pt(f1); return `<path d="M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 ${f1 - f0 > 0.5 ? 1 : 0} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}" stroke="${color}" stroke-width="${sw}" fill="none" ${extra}/>`; };
  const fu = Math.min(1, used / amt), fp = Math.min(1, (used + pend) / amt), ft = Math.max(0, 1 - thr / amt);
  const col = B.zone === "over" ? "var(--bad)" : B.zone === "mgmt" ? "var(--warn)" : "var(--ok)";
  const [tx0, ty0] = pt(ft), tick = (() => { const a = Math.PI * (1 - ft); return [cx + (r + sw * 0.75) * Math.cos(a), cy - (r + sw * 0.75) * Math.sin(a)]; })();
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px" role="img" aria-label="Budget left">
    <defs><pattern id="hatch" width="8" height="8" patternTransform="rotate(45)" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="#f5a524"/><line x1="0" y1="0" x2="0" y2="8" stroke="#fff" stroke-width="4"/></pattern></defs>
    ${arc(0, 1, "#e8eaee")}${arc(fu, 1, col, 'opacity=".9"')}${arc(0, fu, B.zone === "over" ? "var(--bad)" : "#3b4350")}${arc(fu, fp, "url(#hatch)")}
    ${thr && thr < amt ? `<line x1="${tx0.toFixed(1)}" y1="${ty0.toFixed(1)}" x2="${tick[0].toFixed(1)}" y2="${tick[1].toFixed(1)}" stroke="var(--bad)" stroke-width="3"/>` : ""}
    <text x="${cx}" y="${cy - r * 0.28}" text-anchor="middle" font-size="${w * 0.045}" fill="var(--muted)" font-weight="700">LEFT THIS MONTH</text>
    <text x="${cx}" y="${cy - r * 0.02}" text-anchor="middle" font-size="${w * 0.1}" font-weight="800" fill="${col}">${esc(money0(left))}</text>
    <text x="${cx}" y="${cy + r * 0.16}" text-anchor="middle" font-size="${w * 0.042}" fill="var(--muted)">of ${esc(money0(amt))} · ${Math.round(used / amt * 100)}% used</text>
  </svg>`;
}
function zoneBanner(B) {
  if (!B || !n(B.budget_amount)) return "";
  if (B.zone === "over") return `<div class="zone over">Over budget by ${money0(-n(B.remaining_value))} – every further order needs management approval.</div>`;
  if (B.zone === "mgmt") return `<div class="zone mgmt">Management zone: less than ${money0(B.threshold_value)} left – orders approved now go to management for the final OK.</div>`;
  return `<div class="zone ok">Normal ordering – management approval starts when less than ${money0(B.threshold_value)} is left (${money0(n(B.remaining_value) - n(B.threshold_value))} to go).</div>`;
}
let budgetMonth = null;
async function viewBudget() {
  $("#view").onclick = null;
  budgetMonth = budgetMonth || new Date().toISOString().slice(0, 7);
  $("#view").innerHTML = `<div class="big-empty"><span class="spinner"></span></div>`;
  let B;
  try { B = await api("GET", `/api/budget?detail=1&month=${budgetMonth}`); } catch (e) { return fail(e); }
  const cur = budgetMonth === new Date().toISOString().slice(0, 7);
  const shift = k => { const [y, m] = budgetMonth.split("-").map(Number); const d = new Date(y, m - 1 + k, 1); budgetMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; viewBudget(); };
  const amt = n(B.budget_amount), H = B.history, maxH = Math.max(1, ...H.map(x => Math.max(n(x.budget_amount), n(x.committed_value), n(x.received_value), n(x.issued_value_month))));
  // burn chart
  const [yy, mm] = budgetMonth.split("-").map(Number), days = new Date(yy, mm, 0).getDate();
  const W = 640, Hh = 220, px = d => 40 + (d - 1) / (days - 1) * (W - 60), top = Math.max(amt, ...(B.burn.map(b => n(b.total))), 1) * 1.08, py = v => Hh - 30 - v / top * (Hh - 50);
  const pts = [[1, 0]].concat(B.burn.map(b => [Number(b.day.slice(8, 10)), n(b.total)]));
  const today = cur ? new Date().getDate() : days;
  const burnSvg = `<svg viewBox="0 0 ${W} ${Hh}" width="100%">
    ${amt ? `<line x1="40" y1="${py(amt)}" x2="${W - 20}" y2="${py(amt)}" stroke="var(--bad)" stroke-dasharray="6 4"/><text x="${W - 22}" y="${py(amt) - 5}" text-anchor="end" font-size="11" fill="var(--bad)">budget ${esc(money0(amt))}</text>
      <line x1="40" y1="${py(amt - n(B.threshold_value))}" x2="${W - 20}" y2="${py(amt - n(B.threshold_value))}" stroke="var(--warn)" stroke-dasharray="3 3"/><text x="${W - 22}" y="${py(amt - n(B.threshold_value)) - 5}" text-anchor="end" font-size="11" fill="var(--warn)">management zone</text>
      <line x1="${px(1)}" y1="${py(0)}" x2="${px(days)}" y2="${py(amt)}" stroke="#aab2bd" stroke-dasharray="2 4"/><text x="${px(days) - 4}" y="${py(amt) + 14}" text-anchor="end" font-size="10" fill="var(--muted)">even pace</text>` : ""}
    <polyline fill="none" stroke="#3b4350" stroke-width="3" points="${pts.map(p => `${px(p[0]).toFixed(1)},${py(p[1]).toFixed(1)}`).join(" ")} ${px(today).toFixed(1)},${py(pts[pts.length - 1][1]).toFixed(1)}"/>
    ${pts.slice(1).map(p => `<circle cx="${px(p[0]).toFixed(1)}" cy="${py(p[1]).toFixed(1)}" r="3.5" fill="#3b4350"/>`).join("")}
    <line x1="40" y1="${Hh - 30}" x2="${W - 20}" y2="${Hh - 30}" stroke="#d9dde3"/>
    ${[1, 8, 15, 22, days].map(d => `<text x="${px(d)}" y="${Hh - 12}" text-anchor="middle" font-size="11" fill="var(--muted)">${d}</text>`).join("")}
  </svg>`;
  $("#view").innerHTML = `
  <div class="row" style="margin-bottom:12px"><h1 class="grow" style="margin:0">Tooling budget</h1>
    <button class="btn" id="bPrev">◀</button><b style="min-width:120px;text-align:center;font-size:18px">${new Date(yy, mm - 1, 1).toLocaleString("en-GB", { month: "long", year: "numeric" })}</b><button class="btn" id="bNext">▶</button>
    <button class="btn noprint" onclick="print()">Print summary</button>${has("admin") ? `<button class="btn primary noprint" id="bSet">Set budget</button>` : ""}</div>
  ${cur ? zoneBanner(B) : ""}
  <div class="grid2" style="grid-template-columns:minmax(320px,1fr) 2fr;margin-top:12px">
    <div class="panel" style="text-align:center">${budgetGauge(B, 380)}
      <div class="legend"><span><i style="background:#3b4350"></i>Approved / ordered</span>${n(B.pending_mgmt_value) ? `<span><i class="hatch"></i>Waiting for management</span>` : ""}<span><i style="background:var(--ok)"></i>Left</span><span><i style="background:var(--bad);width:3px"></i>Management line</span></div></div>
    <div class="panel"><div class="kpis" style="grid-template-columns:repeat(3,1fr);margin:0 0 10px">
        <div class="kpi"><small>Budget${B.budget_set ? "" : " (default)"}</small><b>${money0(amt)}</b></div>
        <div class="kpi"><small>Approved / ordered</small><b>${money0(B.committed_value)}</b><span class="muted">${B.committed_lines} lines</span></div>
        <div class="kpi ${B.zone !== "ok" ? "alert" : ""}"><small>Left</small><b>${B.remaining_value == null ? "–" : money0(B.remaining_value)}</b></div>
        <div class="kpi"><small>Waiting for management</small><b>${money0(B.pending_mgmt_value)}</b><span class="muted">${B.pending_mgmt_lines} lines</span></div>
        <div class="kpi"><small>Received this month</small><b>${money0(B.received_value)}</b></div>
        <div class="kpi"><small>Issued to jobs this month</small><b>${money0(B.issued_value_month)}</b></div></div>
      <h2>Spending through the month</h2>${burnSvg}</div>
  </div>
  ${cur && B.pending.length ? `<div class="panel sect"><div class="row"><h2 class="grow" style="margin:0">Waiting for management approval</h2>${has("approve_low_budget") ? `<button class="btn primary" id="bMg">Review ${B.pending.length} line(s)</button>` : ""}</div>
    <table style="margin-top:8px"><tbody>${B.pending.map(o => `<tr><td class="mono">${esc(o.bin)}</td><td>${esc(o.name)}</td><td>${esc(o.supplier || "")}</td><td class="num">${q(o.qty_to_order || o.qty_requested)} pcs</td><td class="num"><b>${money0(o.line_value)}</b></td><td class="muted">asked by ${esc(o.mgmt_requested_by || "")} ${dt(o.mgmt_requested_at)}</td></tr>`).join("")}</tbody></table></div>` : ""}
  <div class="grid2 sect">
    <div class="panel"><h2>Month to month</h2>
      <div class="mbars">${H.map(x => `<div class="mb ${x.month === budgetMonth ? "sel" : ""}" data-m="${x.month}" title="${esc(x.month)}: approved ${money0(x.committed_value)} of ${money0(x.budget_amount)}">
        <div class="bars3"><i class="b" style="height:${n(x.budget_amount) / maxH * 100}%"></i><i class="c ${n(x.committed_value) > n(x.budget_amount) && n(x.budget_amount) ? "over" : ""}" style="height:${n(x.committed_value) / maxH * 100}%"></i><i class="r" style="height:${n(x.received_value) / maxH * 100}%"></i><i class="u" style="height:${n(x.issued_value_month) / maxH * 100}%"></i></div>
        <span>${esc(x.month.slice(2))}</span></div>`).join("")}</div>
      <div class="legend"><span><i style="background:#d9dde3"></i>Budget</span><span><i style="background:#3b4350"></i>Approved / ordered</span><span><i style="background:var(--ok)"></i>Received</span><span><i style="background:var(--accent)"></i>Issued to jobs</span></div>
      <div class="tbl-wrap sect"><table><thead><tr><th>Month</th><th class="num">Budget</th><th class="num">Approved</th><th class="num">Left</th><th class="num">Used</th><th class="num">Received</th><th class="num">Issued</th></tr></thead><tbody>
      ${H.slice().reverse().map(x => `<tr class="click ${x.month === budgetMonth ? "selrow" : ""}" data-m="${x.month}"><td><b>${esc(x.month)}</b></td><td class="num">${money0(x.budget_amount)}${x.budget_set ? "" : ` <span class="muted" title="default">*</span>`}</td><td class="num">${money0(x.committed_value)}</td>
        <td class="num" style="color:${x.zone === "over" ? "var(--bad)" : x.zone === "mgmt" ? "var(--warn)" : "inherit"}">${x.remaining_value == null ? "–" : money0(x.remaining_value)}</td><td class="num">${n(x.budget_amount) ? Math.round(n(x.committed_value) / n(x.budget_amount) * 100) + "%" : ""}</td>
        <td class="num">${money0(x.received_value)}</td><td class="num">${money0(x.issued_value_month)}</td></tr>`).join("")}</tbody>
        <tfoot><tr><td>12 months</td><td class="num">${money0(H.reduce((a, x) => a + n(x.budget_amount), 0))}</td><td class="num">${money0(H.reduce((a, x) => a + n(x.committed_value), 0))}</td><td></td><td></td><td class="num">${money0(H.reduce((a, x) => a + n(x.received_value), 0))}</td><td class="num">${money0(H.reduce((a, x) => a + n(x.issued_value_month), 0))}</td></tr></tfoot></table></div>
      <p class="muted" style="font-size:12px">* default budget (${money0(amt && !B.budget_set ? amt : n(H[H.length - 1].budget_amount))}) – change the default in Admin › Settings, or set a month here.</p></div>
    <div class="panel"><h2>This month by supplier</h2>
      <table><tbody>${B.by_supplier.map(x => `<tr><td><b>${esc(x.supplier)}</b></td><td class="num">${x.lines} lines</td><td class="num"><b>${money0(x.value)}</b></td><td style="width:40%"><div class="meter small"><i style="width:${amt ? Math.min(100, x.value / amt * 100) : 0}%;background:#3b4350"></i></div></td></tr>`).join("") || `<tr><td class="muted">Nothing approved yet this month</td></tr>`}</tbody></table>
      <h2 class="sect">Approved / ordered this month</h2>
      <div class="tbl-wrap" style="max-height:360px"><table><thead><tr><th>Date</th><th>Tool</th><th>Supplier</th><th class="num">Qty</th><th class="num">Value</th><th>Status</th></tr></thead><tbody>
      ${B.lines.map(o => `<tr class="click" data-oid="${o.id}"><td class="dt">${d10(o.approved_at || o.ordered_at)}</td><td>${esc(o.name)}<div class="muted" style="font-size:11px">${o.mgmt_by ? "management OK: " + esc(o.mgmt_by) : "approved by " + esc(o.approved_by || "")}</div></td><td>${esc(o.supplier || "")}</td><td class="num">${q(o.qty_value)}</td><td class="num">${money0(o.line_value)}</td><td><span class="pill ${STATUS_PILL[o.status]}">${o.status}</span></td></tr>`).join("") || `<tr><td colspan="6" class="muted">None</td></tr>`}</tbody></table></div></div>
  </div>`;
  $("#bPrev").onclick = () => shift(-1);
  $("#bNext").onclick = () => shift(1);
  $("#view").onclick = e => {
    const m = e.target.closest("[data-m]"); if (m) { budgetMonth = m.dataset.m; return viewBudget(); }
    const o = e.target.closest("tr[data-oid]"); if (o) return orderDetail(Number(o.dataset.oid));
    if (e.target.closest("#bMg")) { orderTab = "MGMT"; location.hash = "#/orders"; }
  };
  if ($("#bSet")) $("#bSet").onclick = async () => {
    const v = prompt(`Tooling budget for ${budgetMonth} (${S.cfg.currency || "R"}):`, String(Math.round(amt)));
    if (v === null) return;
    try { await api("POST", "/api/budget", { month: budgetMonth, amount: v.replace(/[^\d.]/g, "") }); toast("Budget saved", "ok"); viewBudget(); } catch (err) { fail(err); }
  };
}

/* ======================================================================
   ORDERS  – request → quote → approve (part or all) → order → receive
   ====================================================================== */
function ordersTable(rows, actions) {
  const F = fin(), sel = actions && has("manage_orders") && ["APPROVED", "OPEN"].includes(orderTab);
  return `<div class="tbl-wrap" style="max-height:calc(100vh - ${F ? 380 : 300}px)"><table><thead><tr>${sel ? `<th class="noprint"><input type="checkbox" id="oAll"></th>` : ""}<th>#</th><th>Status</th><th>Bin</th><th>Tool</th><th>Supplier</th><th class="num">Qty</th><th>Received</th><th>Requested</th><th>Ordered</th><th>Expected</th><th>Done</th><th>Order no.</th>${F ? `<th class="num">Net price</th><th class="num">Line total</th>` : ""}</tr></thead><tbody>
  ${rows.map(o => {
    const want = n(o.qty_to_order || o.qty_requested), got = n(o.qty_received), pct = want ? Math.min(100, got / want * 100) : 0;
    return `<tr class="click" data-oid="${o.id}">${sel ? `<td class="noprint"><input type="checkbox" class="oPick" value="${o.id}"></td>` : ""}<td class="muted">${o.id}</td>
    <td><span class="pill ${STATUS_PILL[o.status]}">${esc(o.status)}</span>${o.overdue ? ` <span class="pill bad">late</span>` : ""}${o.mgmt_status === "PENDING" && (o.status === "REQUESTED" || o.status === "QUOTED") ? `<div><span class="pill warn">awaiting management</span></div>` : o.mgmt_status === "REJECTED" && (o.status === "REQUESTED" || o.status === "QUOTED") ? `<div><span class="pill grey" title="${esc(o.mgmt_note || "")}">management: not now</span></div>` : ""}${o.parent_id ? `<div class="muted" style="font-size:11px">rest of #${o.parent_id}</div>` : ""}</td>
    <td class="mono">${esc(o.bin)}</td><td>${esc(o.name || "")}${o.notes ? `<div class="muted" style="font-size:12px">${esc(o.notes)}</div>` : ""}</td><td>${esc(o.supplier || "")}</td>
    <td class="num"><b>${q(want)}</b>${o.qty_to_order && n(o.qty_to_order) !== n(o.qty_requested) ? `<div class="muted" style="font-size:11px">asked ${q(o.qty_requested)}</div>` : ""}</td>
    <td style="min-width:90px">${["ORDERED", "PARTIAL", "RECEIVED"].includes(o.status) ? `<div class="meter small"><i style="width:${pct}%"></i></div><span style="font-size:12px">${q(got)} of ${q(want)}</span>` : ""}</td>
    <td class="dt">${d10(o.requested_at)}</td><td class="dt">${d10(o.ordered_at)}</td><td class="dt" style="${o.overdue ? "color:var(--bad);font-weight:700" : ""}">${d10(o.expected_at)}</td><td class="dt">${d10(o.completed_at)}</td><td class="mono">${esc(o.order_no || "")}</td>
    ${F ? `<td class="num">${o.quote_price ? money(o.net_price) + (n(o.discount) ? `<div class="muted" style="font-size:11px">${money(o.quote_price)} −${Math.round(n(o.discount) * 100)}%</div>` : "") : o.unit_price ? `<span class="muted" title="No quote yet – tool's average price">≈${money(o.unit_price)}</span>` : ""}</td><td class="num">${o.line_total ? money(o.line_total) : o.unit_price ? `<span class="muted">≈${money0(o.unit_price * want)}</span>` : ""}</td>` : ""}</tr>`;
  }).join("") || `<tr><td colspan="16" class="muted" style="padding:20px;text-align:center">Nothing here</td></tr>`}
  </tbody></table></div>`;
}
const lineValue = o => n(o.qty_to_order || o.qty_requested) * (o.quote_price ? n(o.quote_price) * (1 - n(o.discount)) : n(o.unit_price));
const ORDER_TABS = [["MGMT", "Management sign-off"], ["QUOTES", "Quotes to approve"], ["APPROVED", "Approved – to order"], ["OPEN", "On order"], ["PO", "Deliveries"], ["RECEIVED", "Received"], ["CANCELLED", "Cancelled"], ["SUPPLIERS", "Suppliers"]];
let orderTab = null, showDonePOs = false, quotesMine = null;
const isMgPending = o => o.mgmt_status === "PENDING" && (o.status === "REQUESTED" || o.status === "QUOTED");
const groupKey = o => o.request_group ? "g" + o.request_group : `x-${o.supplier || ""}-${String(o.requested_at || "").slice(0, 10)}-${o.requested_by || ""}`;
const mine = o => (o.requested_by || "").toLowerCase() === S.me.username.toLowerCase();
async function viewOrders() {
  $("#view").onclick = null;
  let all, B = null;
  try { [all, B] = await Promise.all([api("GET", "/api/orders?status=all"), fin() ? api("GET", "/api/budget").catch(() => null) : null]); } catch (e) { return fail(e); }
  S.budget = B;
  const quotes = all.filter(o => (o.status === "REQUESTED" || o.status === "QUOTED") && !isMgPending(o));
  const mg = all.filter(isMgPending);
  if (!orderTab) orderTab = mg.length && has("approve_low_budget") ? "MGMT" : has("manage_orders") || quotes.some(mine) ? "QUOTES" : "OPEN";
  if (quotesMine === null) quotesMine = !has("manage_orders") && quotes.some(mine);
  const late = all.filter(o => o.overdue).length;
  const cnt = { MGMT: mg.length, QUOTES: quotes.length, APPROVED: all.filter(o => o.status === "APPROVED").length, OPEN: all.filter(o => o.status === "ORDERED" || o.status === "PARTIAL").length,
    RECEIVED: all.filter(o => o.status === "RECEIVED").length, CANCELLED: all.filter(o => o.status === "CANCELLED").length };
  const help = { MGMT: has("approve_low_budget") ? "The budget is tight, so these quotes need a second signature. The team has signed. Check the total and sign off as management, or choose “Not now” to send it back." : "Signed off by the team while the budget is tight – waiting for management's signature.",
    QUOTES: "Each card is one quote request. Whoever asked for the quote approves it on its total. When the month's budget is tight it also needs management's signature.",
    APPROVED: "Tick the lines that went on one purchase order and press “Place order” – enter the PO number once.",
    OPEN: "Everything on order, soonest expected first. Late lines are red.", RECEIVED: "Completed lines and when they were filled.", CANCELLED: "", PO: "", SUPPLIERS: "" };
  $("#view").innerHTML = `
  <div class="row" style="margin-bottom:12px"><h1 class="grow" style="margin:0">Orders</h1>
   ${has("view_trends") ? `<a class="btn noprint" href="#/reorder">+ Plan an order</a>` : ""}<button class="btn noprint" id="csv">Export CSV</button><button class="btn noprint" onclick="print()">Print</button></div>
  ${fin() ? budgetBar(B) : ""}
  <div class="tabs noprint" id="oTabs">${ORDER_TABS.filter(([k]) => k !== "MGMT" || mg.length || has("approve_low_budget")).map(([k, l]) => `<button data-s="${k}" class="${k === orderTab ? "on" : ""}">${l}${cnt[k] != null ? `<span class="n ${k === "MGMT" && cnt[k] ? "hot" : ""}">${cnt[k]}</span>` : ""}${k === "OPEN" && late ? ` <span class="pill bad">${late} late</span>` : ""}</button>`).join("")}</div>
  ${help[orderTab] ? `<p class="muted noprint" style="margin-top:0">${help[orderTab]}</p>` : ""}
  <div id="oBody"></div>`;
  $("#oTabs").onclick = e => { const b = e.target.closest("button"); if (b) { orderTab = b.dataset.s; viewOrders(); } };
  $("#csv").onclick = () => download("/api/orders?format=csv&status=" + ({ OPEN: "open", PO: "open", SUPPLIERS: "open", QUOTES: "open", MGMT: "open" }[orderTab] || orderTab));
  if (orderTab === "PO") return drawPOs(all);
  if (orderTab === "SUPPLIERS") return drawSuppliers();
  if (orderTab === "QUOTES" || orderTab === "MGMT") return drawGroups(orderTab === "MGMT" ? mg : quotes, orderTab, B);
  const rows = orderTab === "OPEN" ? all.filter(o => o.status === "ORDERED" || o.status === "PARTIAL").sort((a, b) => String(a.expected_at || "9").localeCompare(String(b.expected_at || "9"))) : all.filter(o => o.status === orderTab);
  const bulk = { APPROVED: [["order", "Place order for ticked…", "primary"], ["cancel", "Cancel ticked", "danger"]], OPEN: [["receive", "Receive ticked…", "ok"], ["expected", "Change expected date…", ""], ["close", "Close short", ""], ["cancel", "Cancel ticked", "danger"]] }[orderTab] || [];
  $("#oBody").innerHTML = (has("manage_orders") && bulk.length ? `<div class="row noprint" style="margin-bottom:8px"><span class="muted" id="selCount">Tick lines, then:</span>${bulk.map(([a, l, c]) => `<button class="btn small ${c}" data-bulk="${a}" disabled>${l}</button>`).join("")}</div>` : "")
    + ordersTable(rows, true) + (fin() && rows.length ? `<p style="text-align:right;font-weight:800">Total: ${money(rows.reduce((a, o) => a + lineValue(o), 0))}</p>` : "");
  const picked = () => $$(".oPick:checked").map(c => all.find(o => o.id === Number(c.value)));
  const upd = () => { const k = $$(".oPick:checked").length; $$("[data-bulk]").forEach(b => { b.disabled = !k; }); if ($("#selCount")) $("#selCount").textContent = k ? `${k} ticked${fin() ? " · " + money0(picked().reduce((a, o) => a + lineValue(o), 0)) : ""}:` : "Tick lines, then:"; };
  if ($("#oAll")) $("#oAll").onchange = e => { $$(".oPick").forEach(c => { c.checked = e.target.checked; }); upd(); };
  $("#oBody").onchange = upd;
  $("#oBody").onclick = e => { if (e.target.closest("input")) return; const tr = e.target.closest("tr[data-oid]"); if (tr) orderDetail(Number(tr.dataset.oid)); };
  $$("[data-bulk]").forEach(b => { b.onclick = () => bulkAction(b.dataset.bulk, picked()); });
}
/* quote requests shown as cards, one per request, approved on their total */
function drawGroups(rows, mode, B) {
  const F = fin();
  let list = rows;
  if (mode === "QUOTES" && quotesMine) list = rows.filter(mine);
  const groups = {};
  list.forEach(o => (groups[groupKey(o)] = groups[groupKey(o)] || []).push(o));
  const keys = Object.keys(groups).sort((a, b) => String(groups[b][0].requested_at || "").localeCompare(String(groups[a][0].requested_at || "")));
  const tight = B && B.zone && B.zone !== "ok" && B.zone !== "none";
  $("#oBody").innerHTML = `${mode === "QUOTES" ? `<div class="row noprint" style="margin-bottom:10px"><div class="chips"><button class="chip ${quotesMine ? "on" : ""}" data-mine="1">My requests (${rows.filter(mine).length})</button><button class="chip ${quotesMine ? "" : "on"}" data-mine="0">Everyone's (${rows.length})</button></div>
      ${tight ? `<span class="pill warn" style="margin-left:auto">Budget is tight – approvals now need management's signature too</span>` : ""}</div>` : ""}
  ${keys.map(k => {
    const ls = groups[k], f = ls[0], total = ls.reduce((a, o) => a + lineValue(o), 0), quoted = ls.filter(o => o.quote_price).length;
    const sups = Array.from(new Set(ls.map(o => o.supplier || "–")));
    const canApprove = mode === "QUOTES" && (has("manage_orders") || (has("request_orders") && ls.every(mine)));
    const signer = mode === "MGMT" ? f.mgmt_requested_by : null;
    const canSign = mode === "MGMT" && has("approve_low_budget") && (signer || "").toLowerCase() !== S.me.username.toLowerCase();
    return `<div class="panel qgroup">
      <div class="row">
        <div class="grow"><div class="qtitle">${f.request_group ? "Quote request #" + f.request_group : "Request"} <span class="muted">· ${esc(sups.join(", "))}</span></div>
          <div class="muted" style="font-size:13px">Asked by <b>${esc(f.requested_by || "Excel import")}</b> ${d10(f.requested_at)} · ${ls.length} line${ls.length > 1 ? "s" : ""}${quoted < ls.length && mode === "QUOTES" ? ` · <span style="color:var(--warn)">${ls.length - quoted} waiting for a quote price</span>` : ""}
          ${signer ? ` · <b>Team signed:</b> ${esc(signer)} ${dt(f.mgmt_requested_at)}` : ""}</div></div>
        ${F ? `<div class="qtotal"><small>${quoted === ls.length ? "Quoted total" : "Estimated total"}</small><b>${money0(total)}</b></div>` : ""}
      </div>
      <table class="qlines"><tbody>${ls.map(o => `<tr class="click" data-oid="${o.id}"><td class="mono muted">${esc(o.bin)}</td><td><b>${esc(o.name)}</b>${o.notes ? `<div class="muted" style="font-size:12px">${esc(o.notes)}</div>` : ""}${o.mgmt_status === "REJECTED" ? `<div><span class="pill grey">Management said not now: ${esc(o.mgmt_note || "")}</span></div>` : ""}</td>
        <td>${esc(o.supplier || "")}</td><td class="num"><b>${q(o.qty_to_order || o.qty_requested)}</b> pcs</td><td><span class="pill ${STATUS_PILL[o.status]}">${o.status === "QUOTED" ? "quoted" : "needs price"}</span></td>
        ${F ? `<td class="num">${o.quote_price ? money(o.net_price) : o.unit_price ? `<span class="muted">≈${money(o.unit_price)}</span>` : "–"}</td><td class="num"><b>${money0(lineValue(o))}</b></td>` : ""}</tr>`).join("")}</tbody></table>
      <div class="row noprint" style="justify-content:flex-end;margin-top:10px" data-g="${esc(k)}">
        ${mode === "QUOTES" && has("manage_orders") ? `<button class="btn" data-ga="quote">Enter quote prices</button><button class="btn danger" data-ga="cancel">Cancel request</button>` : ""}
        ${canApprove ? `<button class="btn primary" data-ga="approve">${tight ? "Sign off (team)…" : "Approve…"}</button>` : ""}
        ${mode === "MGMT" && has("approve_low_budget") ? (canSign ? `<button class="btn danger" data-ga="mgmt_reject">Not now</button><button class="btn primary" data-ga="mgmt_approve">Sign off (management)…</button>` : `<span class="muted">You signed for the team – another manager must sign</span>`) : ""}
        ${mode === "MGMT" && !has("approve_low_budget") ? `<span class="pill warn">Waiting for management</span>` : ""}
      </div></div>`;
  }).join("") || `<div class="big-empty">${mode === "MGMT" ? "Nothing waiting for management 👍" : quotesMine ? "You have no open quote requests." : "No open quote requests."}</div>`}`;
  $("#oBody").onclick = e => {
    const c = e.target.closest("[data-mine]"); if (c) { quotesMine = c.dataset.mine === "1"; return drawGroups(rows, mode, B); }
    const a = e.target.closest("[data-ga]");
    if (a) { const ls = groups[a.closest("[data-g]").dataset.g]; return a.dataset.ga === "quote" ? quoteDialog(ls) : bulkAction(a.dataset.ga, ls); }
    const tr = e.target.closest("tr[data-oid]"); if (tr) orderDetail(Number(tr.dataset.oid));
  };
}
function quoteDialog(lines) {
  openModal(`<div class="modal-head"><h2>Enter quote prices</h2><button class="btn small" onclick="closeModal()">✕</button></div>
    <p class="muted" style="margin-top:0">Fill in what the supplier quoted. Leave a line empty if it hasn't been quoted yet.</p>
    <div class="tbl-wrap" style="max-height:55vh"><table><thead><tr><th>Tool</th><th class="num">Qty</th><th>Supplier</th><th class="num">Unit price</th><th class="num">Discount %</th></tr></thead><tbody>
    ${lines.map(o => `<tr data-id="${o.id}"><td>${esc(o.name)}<div class="muted" style="font-size:12px">bin ${esc(o.bin)}${o.unit_price ? " · last avg " + money(o.unit_price) : ""}</div></td><td class="num">${q(o.qty_to_order || o.qty_requested)}</td>
      <td><input class="qs" value="${esc(o.supplier || "")}" style="width:130px"></td><td class="num"><input class="qp" inputmode="decimal" value="${esc(o.quote_price || "")}" style="width:100px;text-align:right"></td><td class="num"><input class="qd" inputmode="decimal" value="${o.discount ? Math.round(o.discount * 100) : ""}" style="width:60px;text-align:right"></td></tr>`).join("")}</tbody></table></div>
    <label class="f" style="width:180px;margin-top:10px">Quote date<input type="date" id="qDate"></label>
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="closeModal()">Back</button><button class="btn primary" id="go">Save prices</button></div>`);
  $("#go").onclick = async () => {
    const per = {}, ids = [];
    $$("#modalBody tr[data-id]").forEach(tr => { const p = $(".qp", tr).value.trim(); if (p) { ids.push(Number(tr.dataset.id)); per[tr.dataset.id] = { quote_price: p, discount: $(".qd", tr).value, supplier: $(".qs", tr).value }; } });
    if (!ids.length) return toast("Enter at least one price", "bad");
    try { await api("POST", "/api/orders/bulk", { ids, action: "quote", per_line: per, quote_date: $("#qDate").value }); closeModal(); toast(`${ids.length} price(s) saved`, "ok"); viewOrders(); } catch (e) { fail(e); }
  };
}
function drawPOs(all) {
  const groups = {};
  all.filter(o => o.order_no && (showDonePOs || o.status === "ORDERED" || o.status === "PARTIAL")).forEach(o => { (groups[o.order_no] = groups[o.order_no] || []).push(o); });
  const keys = Object.keys(groups).sort((a, b) => String(groups[b][0].ordered_at || "").localeCompare(String(groups[a][0].ordered_at || "")));
  $("#oBody").innerHTML = `<label class="row noprint" style="gap:6px;margin-bottom:10px"><input type="checkbox" id="doneP" ${showDonePOs ? "checked" : ""}> Show completed POs too</label>
  ${keys.map(k => {
    const ls = groups[k], want = ls.reduce((a, o) => a + n(o.qty_to_order || o.qty_requested), 0), got = ls.reduce((a, o) => a + n(o.qty_received), 0);
    const open = ls.filter(o => o.status === "ORDERED" || o.status === "PARTIAL"), lateN = ls.filter(o => o.overdue).length;
    return `<div class="panel" style="margin-bottom:10px"><div class="row"><h2 class="grow" style="margin:0">PO <span class="mono">${esc(k)}</span> <span class="muted" style="font-weight:400">· ${esc(Array.from(new Set(ls.map(o => o.supplier))).join(", "))}</span></h2>
      ${lateN ? `<span class="pill bad">${lateN} late</span>` : ""}<span class="muted">ordered ${d10(ls[0].ordered_at)} · expected ${d10(ls.map(o => o.expected_at).sort()[0])}</span>
      ${open.length && has("manage_orders") ? `<button class="btn ok small" data-recpo="${esc(k)}">Receive delivery</button>` : `<span class="pill ok">complete</span>`}</div>
      <div class="meter" style="margin:8px 0"><i style="width:${want ? Math.min(100, got / want * 100) : 0}%"></i></div>
      <div class="muted" style="font-size:13px">${q(got)} of ${q(want)} pieces received · ${ls.length} lines${fin() ? " · " + money0(ls.reduce((a, o) => a + lineValue(o), 0)) : ""}</div>
      <table style="margin-top:6px"><tbody>${ls.map(o => `<tr class="click" data-oid="${o.id}"><td class="mono">${esc(o.bin)}</td><td>${esc(o.name)}</td><td><span class="pill ${STATUS_PILL[o.status]}">${o.status}</span>${o.overdue ? ` <span class="pill bad">late</span>` : ""}</td><td class="num">${q(o.qty_received)} / ${q(o.qty_to_order || o.qty_requested)}</td><td>${d10(o.completed_at)}</td></tr>`).join("")}</tbody></table></div>`;
  }).join("") || `<div class="big-empty">No open purchase orders</div>`}`;
  $("#doneP").onchange = e => { showDonePOs = e.target.checked; drawPOs(all); };
  $("#oBody").onclick = e => {
    const b = e.target.closest("[data-recpo]"); if (b) return receiveDialog2(groups[b.dataset.recpo].filter(o => o.status === "ORDERED" || o.status === "PARTIAL"), b.dataset.recpo);
    const tr = e.target.closest("tr[data-oid]"); if (tr) orderDetail(Number(tr.dataset.oid));
  };
}
async function drawSuppliers() {
  let rows;
  try { rows = await api("GET", "/api/orders/suppliers"); } catch (e) { return fail(e); }
  $("#oBody").innerHTML = `<p class="muted">Worked out from your own orders: days from order placed to fully received. That lead time is used for expected dates and order suggestions; until a supplier has 2 completed orders the default from Admin › Settings is used.</p>
  <div class="tbl-wrap"><table><thead><tr><th>Supplier</th><th class="num">Open lines</th><th class="num">Late now</th><th class="num">Delivered</th><th class="num">Avg days to deliver</th><th class="num">On time</th><th class="num">Closed short</th><th class="num">Lead time used</th></tr></thead><tbody>
  ${rows.map(r => `<tr><td><b>${esc(r.supplier)}</b></td><td class="num">${r.open_lines}</td><td class="num">${r.overdue ? `<span class="pill bad">${r.overdue}</span>` : ""}</td><td class="num">${r.delivered}</td><td class="num">${r.avg_days ?? "–"}</td><td class="num">${r.on_time_pct == null ? "–" : r.on_time_pct + "%"}</td><td class="num">${r.short || ""}</td><td class="num">${r.lead_days_used} days</td></tr>`).join("")}</tbody></table></div>`;
}
async function orderDetail(id) {
  let o;
  try { o = await api("GET", "/api/orders/" + id); } catch (e) { return fail(e); }
  const want = n(o.qty_to_order || o.qty_requested);
  const ev = [["Requested", o.requested_at, (o.requested_by || "") + (o.parent_id ? ` (rest of #${o.parent_id})` : "")], ["Quoted", o.quote_date, fin() && o.quote_price ? money(o.quote_price) + (n(o.discount) ? ` −${Math.round(n(o.discount) * 100)}%` : "") : ""],
    ["Team signed off", o.mgmt_requested_at, (o.mgmt_requested_by || "") + " – budget tight, management must sign too"],
    [o.mgmt_status === "REJECTED" ? "Management: not now" : "Management signed off", o.mgmt_status === "PENDING" ? null : o.mgmt_at, (o.mgmt_by || "") + (o.mgmt_note && o.mgmt_status === "REJECTED" ? " – " + o.mgmt_note : "")],
    ["Approved", o.approved_at, (o.approved_by || "") + (o.qty_to_order ? ` – ${q(o.qty_to_order)} pcs` : "")], ["Ordered", o.ordered_at, (o.order_no ? "PO " + o.order_no : "") + (o.expected_at ? ` · expected ${o.expected_at}` : "")]]
    .concat(o.receipts.map(r => [r.reversed_by ? "Receipt (undone)" : "Received", r.ts, `${q(r.qty)} pcs by ${r.username || ""}`]))
    .concat(o.completed_at ? [[o.status === "CANCELLED" ? "Cancelled" : n(o.qty_received) < want ? "Closed short" : "Filled", o.completed_at, `${q(o.qty_received)} of ${q(want)}`]] : []);
  const M = has("manage_orders"), b = (a, l, c = "") => `<button class="btn ${c}" data-act="${a}">${l}</button>`;
  const pendingMg = o.mgmt_status === "PENDING" && (o.status === "REQUESTED" || o.status === "QUOTED");
  const ownLine = (o.requested_by || "").toLowerCase() === S.me.username.toLowerCase();
  const acts = pendingMg ? (has("approve_low_budget") && (o.mgmt_requested_by || "").toLowerCase() !== S.me.username.toLowerCase() ? b("mgmt_approve", "Sign off (management)…", "primary") + b("mgmt_reject", "Not now", "danger") : `<span class="pill warn">Waiting for management's signature</span>`)
    : !M ? (ownLine && has("request_orders") && ["REQUESTED", "QUOTED"].includes(o.status) ? b("approve", "Approve…", "primary") : "") : { REQUESTED: b("quote", "Enter quote", "primary") + b("approve", "Approve…") + b("cancel", "Cancel", "danger"), QUOTED: b("approve", "Approve…", "primary") + b("quote", "Re-quote") + b("cancel", "Cancel", "danger"),
    APPROVED: b("order", "Order placed…", "primary") + b("cancel", "Cancel", "danger"), ORDERED: b("receive", "Receive…", "ok") + b("expected", "Change expected date") + b("close", "Close short") + b("cancel", "Cancel", "danger"),
    PARTIAL: b("receive", "Receive…", "ok") + b("expected", "Change expected date") + b("close", "Close short") }[o.status] || "";
  openModal(`<div class="modal-head"><h2>Order line #${o.id} <span class="pill ${STATUS_PILL[o.status]}">${o.status}</span></h2><button class="btn small" onclick="closeModal()">✕</button></div>
    <div class="row" style="align-items:flex-start;gap:18px">${img(o)}<div class="grow"><b>${esc(o.name)}</b> <span class="mono muted">bin ${esc(o.bin)} · ${esc(o.location || "")}</span><div>${esc(o.supplier || "")} · ${q(want)} pcs${o.notes ? ` · <span class="muted">${esc(o.notes)}</span>` : ""}</div>
      <div class="meter" style="margin:8px 0;max-width:360px"><i style="width:${want ? Math.min(100, n(o.qty_received) / want * 100) : 0}%"></i></div><div class="muted">${q(o.qty_received)} of ${q(want)} received</div></div></div>
    <h2 class="sect">Timeline</h2><ol class="timeline">${ev.filter(x => x[1]).map(([w, t, d]) => `<li><b>${w}</b> <span class="muted">${dt(t)}</span> ${esc(d || "")}</li>`).join("")}</ol>
    ${o.children.length ? `<p class="muted">Rest held back as: ${o.children.map(c => `#${c.id} (${q(c.qty_requested)} pcs, ${c.status.toLowerCase()})`).join(", ")}</p>` : ""}
    <div class="row" style="justify-content:flex-end;margin-top:14px">${acts}<button class="btn small" data-tool="${esc(o.bin)}">Tool details</button></div>`, true);
  $("#modalBody").onclick = e => {
    const t = e.target.closest("[data-tool]"); if (t) return openTool(t.dataset.tool);
    const a = e.target.closest("[data-act]"); if (!a) return;
    if (a.dataset.act === "approve") return bulkAction("approve", [o]);
    if (a.dataset.act === "mgmt_approve") return bulkAction("mgmt_approve", [o]);
    if (a.dataset.act === "mgmt_reject") return bulkAction("mgmt_reject", [o]);
    if (a.dataset.act === "order") return bulkAction("order", [o]);
    if (a.dataset.act === "receive") return receiveDialog2([o], o.order_no);
    if (a.dataset.act === "expected") return bulkAction("expected", [o]);
    orderAction(o, a.dataset.act);
  };
}
function orderAction(o, act) {
  const run = async body => { try { await api("PUT", "/api/orders/" + o.id, { action: act, ...body }); closeModal(); toast("Updated", "ok"); viewOrders(); } catch (e) { fail(e); } };
  if (act === "cancel") { const r = prompt("Cancel this line? Reason:"); if (r !== null) run({ reason: r }); return; }
  if (act === "close") { if (confirm(`Close this line with ${q(o.qty_received)} received instead of ${q(o.qty_to_order || o.qty_requested)}?`)) run({}); return; }
  if (act === "quote") {
    openModal(`<div class="modal-head"><h2>Enter quote – #${o.id}</h2></div><p><b>${esc(o.name)}</b> · ${q(o.qty_requested)} pcs</p><div class="form-grid"><label class="f">Unit price quoted<input name="quote_price" inputmode="decimal" value="${esc(o.quote_price || "")}" autofocus></label><label class="f">Discount %<input name="discount" inputmode="decimal" value="${o.discount ? Math.round(o.discount * 100) : ""}"></label><label class="f">Supplier<input name="supplier" value="${esc(o.supplier || "")}"></label><label class="f">Quote date<input type="date" name="quote_date"></label></div>
      <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="closeModal()">Back</button><button class="btn primary" id="go">Save</button></div>`, true);
    $("#go").onclick = () => run(formData($("#modalBody")));
  }
}
function bulkAction(action, lines) {
  if (!lines.length) return;
  const F = fin(), B = S.budget;
  const runBulk = async (body, per) => {
    try {
      const r = await api("POST", "/api/orders/bulk", { ids: lines.map(o => o.id), action: body._action || action, per_line: per || {}, ...body });
      closeModal();
      if (r.to_management) toast(r.to_management === r.count ? `Signed for the team – now waiting for management's signature (budget is tight)` : `${r.count - r.to_management} approved · ${r.to_management} need management's signature (budget is tight)`, "warn", null, null, 8000);
      else toast(`${lines.length} line(s) updated`, "ok");
      viewOrders();
    } catch (e) { fail(e); }
  };
  if (action === "cancel") { const r = prompt(`Cancel ${lines.length} line(s)? Reason:`); if (r !== null) runBulk({ reason: r }); return; }
  if (action === "close") { if (confirm(`Close ${lines.length} line(s) with what has been received so far?`)) runBulk({}); return; }
  if (action === "mgmt_reject") { const r = prompt(`Not approve ${lines.length} line(s) this month? Reason (shown to stores):`, "Budget"); if (r !== null) runBulk({ reason: r }); return; }
  if (action === "receive") { const pos = Array.from(new Set(lines.map(o => o.order_no))); return receiveDialog2(lines, pos.length === 1 ? pos[0] : ""); }
  if (action === "expected") {
    openModal(`<div class="modal-head"><h2>Expected delivery date</h2></div><p>${lines.length} line(s)</p><label class="f">New expected date<input type="date" name="expected_at" autofocus></label><div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="closeModal()">Back</button><button class="btn primary" id="go">Save</button></div>`, true);
    $("#go").onclick = () => runBulk(formData($("#modalBody")));
    return;
  }
  if (action === "approve" || action === "mgmt_approve") {
    const mg = action === "mgmt_approve";
    const price = o => o.quote_price ? n(o.quote_price) * (1 - n(o.discount)) : n(o.unit_price);
    openModal(`<div class="modal-head"><h2>${mg ? "Management sign-off – " : "Approve "}${lines.length} line(s)</h2><button class="btn small" onclick="closeModal()">✕</button></div>
      <p class="muted" style="margin-top:0">Lower a quantity to stay in budget – the rest is kept as a new request so it isn't forgotten.</p>
      <div class="tbl-wrap" style="max-height:50vh"><table><thead><tr><th>#</th><th>Tool</th><th class="num">Asked</th><th class="num">Approve</th>${F ? `<th class="num">Unit</th><th class="num">Cost</th>` : ""}</tr></thead><tbody>
      ${lines.map(o => `<tr data-id="${o.id}"><td class="muted">${o.id}</td><td>${esc(o.name)}<div class="muted" style="font-size:12px">${esc(o.supplier || "")}</div></td><td class="num">${q(o.qty_requested)}</td><td class="num"><input class="aq" inputmode="numeric" value="${q(o.qty_to_order || o.qty_requested)}" style="width:70px;text-align:right"></td>
        ${F ? `<td class="num">${price(o) ? money(price(o)) + (o.quote_price ? "" : `<div class="muted" style="font-size:11px">no quote – avg price</div>`) : "–"}</td><td class="num ac"></td>` : ""}</tr>`).join("")}</tbody></table></div>
      ${F ? `<p id="aSum" style="font-weight:700"></p>` : ""}
      <label class="row" style="gap:8px"><input type="checkbox" id="keepRest" checked> Keep the quantity not approved as a new request</label>
      <div class="row" style="justify-content:flex-end;margin-top:14px;align-items:flex-end">
        ${S.cfg.sign_needs_pin ? `<label class="f" style="margin-right:auto">Your PIN, to sign as <b>${esc(S.me.display_name)}</b><input id="signPin" type="password" inputmode="numeric" autocomplete="off" style="width:160px"></label>` : ""}
        <button class="btn" onclick="closeModal()">Back</button><button class="btn primary" id="go">${mg ? "Sign off (management)" : "Sign off"}</button></div>`);
    const recalc = () => {
      if (!F) return;
      let tot = 0;
      $$("#modalBody tr[data-id]").forEach(tr => { const o = lines.find(x => x.id === Number(tr.dataset.id)); const c = n($(".aq", tr).value) * price(o); tot += c; $(".ac", tr).textContent = c ? money0(c) : ""; });
      const left = B && B.remaining_value != null ? n(B.remaining_value) - tot : null, thr = B ? n(B.threshold_value) : 0;
      $("#aSum").innerHTML = `This approval: ${money0(tot)}` + (left == null ? ` <span class="muted">(no budget set for this month)</span>` : ` · budget left after: <span style="color:${left < 0 ? "var(--bad)" : left < thr ? "var(--warn)" : "var(--ok)"}">${money0(left)}</span>${left < 0 ? " – over budget" : ""}`)
        + (left != null && left < thr && !mg ? `<div class="zone mgmt" style="margin-top:8px">The budget is tight (less than ${money0(thr)} left after this). Your signature is the <b>team sign-off</b> – management must sign too before it can be ordered.</div>` : "");
    };
    $("#modalBody").oninput = e => { if (e.target.id !== "signPin") recalc(); }; recalc();
    if ($("#signPin")) $("#signPin").onkeydown = e => { if (e.key === "Enter") $("#go").click(); };
    $("#go").onclick = () => {
      const per = {};
      for (const tr of $$("#modalBody tr[data-id]")) { const v = n($(".aq", tr).value); if (v <= 0) return toast("Every quantity must be at least 1 – cancel a line instead", "bad"); per[tr.dataset.id] = { qty_to_order: v }; }
      const pin = $("#signPin") ? $("#signPin").value : "";
      if ($("#signPin") && pin.length < 4) { $("#signPin").focus(); return toast("Enter your PIN to sign", "bad"); }
      runBulk({ keep_rest: $("#keepRest").checked, pin }, per);
    };
    return;
  }
  if (action === "order") {
    const sups = Array.from(new Set(lines.map(o => o.supplier || "")));
    openModal(`<div class="modal-head"><h2>Order placed – ${lines.length} line(s)</h2></div>
      ${sups.length > 1 ? `<p class="pill warn" style="white-space:normal">These lines are for ${sups.length} different suppliers (${esc(sups.join(", "))}). Usually one PO = one supplier.</p>` : `<p>${esc(sups[0])}</p>`}
      <div class="form-grid"><label class="f">PO / order number *<input name="order_no" autofocus></label><label class="f">Order date<input type="date" name="ordered_at"></label>
      <label class="f">Expected delivery<input type="date" name="expected_at"></label></div>
      <p class="muted">Leave the expected date empty to use each supplier's usual lead time.</p>
      <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="closeModal()">Back</button><button class="btn primary" id="go">Save</button></div>`, true);
    $("#go").onclick = () => runBulk(formData($("#modalBody")));
  }
}
function receiveDialog2(lines, po) {
  const F = fin();
  openModal(`<div class="modal-head"><h2>Receive delivery${po ? " – PO " + esc(po) : ""}</h2><button class="btn small" onclick="closeModal()">✕</button></div>
    <p class="muted" style="margin-top:0">Enter what actually arrived. Leave a line at 0 if it didn't come – it stays open. Short deliveries stay “part received” until the rest arrives or you close them short.</p>
    <div class="tbl-wrap" style="max-height:55vh"><table><thead><tr><th>Bin</th><th>Tool</th><th class="num">Ordered</th><th class="num">Already in</th><th class="num">Arrived now</th>${F ? `<th class="num">Unit price</th>` : ""}</tr></thead><tbody>
    ${lines.map(o => { const left = Math.max(0, n(o.qty_to_order || o.qty_requested) - n(o.qty_received)); return `<tr data-id="${o.id}"><td class="mono">${esc(o.bin)}</td><td>${esc(o.name)}<div class="muted" style="font-size:12px">${esc(o.location || "")}</div></td><td class="num">${q(o.qty_to_order || o.qty_requested)}</td><td class="num">${q(o.qty_received)}</td>
      <td class="num"><input class="rq" inputmode="numeric" value="${q(left)}" style="width:70px;text-align:right"></td>${F ? `<td class="num"><input class="rp" inputmode="decimal" placeholder="${o.net_price ? n(o.net_price).toFixed(2) : ""}" style="width:90px;text-align:right"></td>` : ""}</tr>`; }).join("")}</tbody></table></div>
    <div class="row" style="margin-top:10px"><button class="btn small" id="allZero">Set all to 0</button><span class="grow"></span><button class="btn" onclick="closeModal()">Back</button><button class="btn ok" id="go">Receive</button></div>`);
  $("#allZero").onclick = () => $$("#modalBody .rq").forEach(i => { i.value = 0; });
  $("#go").onclick = async () => {
    const ls = $$("#modalBody tr[data-id]").map(tr => ({ id: Number(tr.dataset.id), qty: n($(".rq", tr).value), unit_price: F ? $(".rp", tr).value : undefined })).filter(l => l.qty > 0);
    if (!ls.length) return toast("Nothing entered", "bad");
    try { const r = await api("POST", "/api/orders/receive-many", { lines: ls, our_po: po }); closeModal(); invalidateTools(); toast(`Received ${r.received} line(s) – ${r.complete} complete`, "ok"); viewOrders(); refreshLowBadge(); } catch (e) { fail(e); }
  };
}

/* ======================================================================
   REPORTS
   ====================================================================== */
let repTab = "job";
async function viewReports() {
  $("#view").onclick = null;
  const tabs = (has("view_reports") ? [["job", "Per job card"], ["po", "Per PO"], ["user", "Per person"]] : []).concat([["log", has("view_reports") ? "Transactions" : "My transactions"]]).concat(has("monthly_report") && fin() ? [["month", "Monthly stock report"]] : []);
  $("#view").innerHTML = `<h1>Reports</h1><div class="tabs noprint" id="rTabs">${tabs.map(([k, l]) => `<button data-r="${k}" class="${k === repTab ? "on" : ""}">${l}</button>`).join("")}</div><div id="rBody"></div>`;
  $("#rTabs").onclick = e => { const b = e.target.closest("button"); if (b) { repTab = b.dataset.r; viewReports(); } };
  ({ job: () => usageReport("job", "Job card number"), po: () => usageReport("po", "PO number"), user: () => usageReport("user", "Username"), log: logReport, month: monthReport })[repTab]();
}
function usageReport(by, label) {
  $("#rBody").innerHTML = `<div class="row noprint" style="margin-bottom:12px"><input id="uv" placeholder="${label}" style="font-size:18px;width:240px" ${by === "user" ? 'list="uList"' : ""} autofocus><button class="btn primary" id="ugo">Show</button><button class="btn" id="ucsv" disabled>CSV</button><button class="btn" onclick="print()">Print</button></div><div id="uOut"></div>${by === "user" ? '<datalist id="uList"></datalist>' : ""}`;
  if (by === "user") api("GET", "/api/users/public").then(us => { $("#uList").innerHTML = us.map(u => `<option value="${esc(u.username)}">${esc(u.display_name)}</option>`).join(""); });
  const go = async () => {
    const v = $("#uv").value.trim(); if (!v) return;
    try {
      const r = await api("GET", `/api/report/usage?by=${by}&value=${encodeURIComponent(v)}`);
      $("#ucsv").disabled = false; $("#ucsv").onclick = () => download(`/api/report/usage?by=${by}&value=${encodeURIComponent(v)}&format=csv`);
      const F = fin();
      $("#uOut").innerHTML = `<h2>${label} ${esc(v)} – ${q(r.qty)} tools${F ? ", " + money(r.total) : ""}</h2><div class="tbl-wrap"><table><thead><tr><th>Date</th><th>Bin</th><th>Tool</th><th>Maker</th><th class="num">Qty</th><th>Job card</th><th>PO</th><th>Who</th>${F ? `<th class="num">Unit price</th><th class="num">Total</th>` : ""}</tr></thead><tbody>
      ${r.rows.map(m => `<tr><td>${dt(m.ts)}</td><td class="mono">${esc(m.bin)}</td><td>${esc(m.name)}</td><td>${esc(m.manufacturer || "")}</td><td class="num">${q(m.qty)}</td><td>${esc(m.job_card || "")}</td><td>${esc(m.po || "")}</td><td>${esc(m.username || "")}</td>${F ? `<td class="num">${money(m.unit_price)}</td><td class="num">${money(m.total)}</td>` : ""}</tr>`).join("") || `<tr><td colspan="10" class="muted">No tools booked out</td></tr>`}
      </tbody><tfoot><tr><td colspan="4">Total</td><td class="num">${q(r.qty)}</td><td colspan="3"></td>${F ? `<td></td><td class="num">${money(r.total)}</td>` : ""}</tr></tfoot></table></div>`;
    } catch (e) { fail(e); }
  };
  $("#ugo").onclick = go; $("#uv").onkeydown = e => { if (e.key === "Enter") go(); };
}
function logReport() {
  $("#rBody").innerHTML = `<div class="row noprint" style="margin-bottom:12px">
    <select id="lDays"><option value="1">Today</option><option value="7">Last 7 days</option><option value="30" selected>Last 30 days</option><option value="90">Last 90 days</option><option value="365">Last year</option><option value="">Everything</option></select>
    <select id="lKind"><option value="">All types</option>${Object.keys(KIND_NAME).map(k => `<option value="${k}">${KIND_NAME[k]}</option>`).join("")}</select>
    <input id="lBin" placeholder="Bin" style="width:100px"><input id="lUser" placeholder="Username" style="width:130px"><input id="lJob" placeholder="Job card" style="width:110px">
    <button class="btn primary" id="lgo">Show</button><button class="btn" id="lcsv">CSV</button></div><div id="lOut"></div>`;
  const params = () => { const p = new URLSearchParams(); [["days", "lDays"], ["kind", "lKind"], ["bin", "lBin"], ["user", "lUser"], ["job", "lJob"]].forEach(([k, id]) => { const v = $("#" + id).value.trim(); if (v) p.set(k, v); }); return p; };
  const go = async () => {
    try {
      const p = params(); p.set("limit", "3000");
      const rows = await api("GET", "/api/movements?" + p);
      $("#lOut").innerHTML = `<p class="muted">${rows.length} transactions${rows.length >= 3000 ? " (first 3000 – use CSV for all)" : ""}</p><div class="tbl-wrap" style="max-height:calc(100vh - 290px)"><table><thead><tr><th>When</th><th>Type</th><th>Bin</th><th>Tool</th><th class="num">Qty</th><th>Who</th><th>Job card</th><th>PO</th>${fin() ? `<th class="num">Unit price</th>` : ""}<th>Note</th></tr></thead><tbody>
      ${rows.map(m => `<tr class="${m.reversed_by ? "strike" : ""}"><td>${dt(m.ts)}</td><td><span class="pill ${KIND_PILL[m.kind]}">${KIND_NAME[m.kind]}</span></td><td class="mono click" data-open="${esc(m.bin)}">${esc(m.bin)}</td><td>${esc(m.name)}</td><td class="num">${q(m.qty)}</td><td>${esc(m.username || "")}</td><td>${esc(m.job_card || "")}</td><td>${esc(m.po || m.our_po || "")}</td>${fin() ? `<td class="num">${m.unit_price != null ? money(m.unit_price) : ""}</td>` : ""}<td class="muted">${esc(m.note || "")}</td></tr>`).join("")}</tbody></table></div>`;
    } catch (e) { fail(e); }
  };
  $("#lgo").onclick = go;
  $("#lcsv").onclick = () => { const p = params(); p.set("format", "csv"); p.set("limit", "20000"); download("/api/movements?" + p); };
  $("#lOut").onclick = e => { const td = e.target.closest("[data-open]"); if (td) openTool(td.dataset.open); };
  go();
}
function monthReport() {
  const now = new Date(), months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  $("#rBody").innerHTML = `<div class="row noprint" style="margin-bottom:12px">
    <select id="mY">${Array.from({ length: 6 }, (_, i) => now.getFullYear() - i).map(y => `<option>${y}</option>`).join("")}</select>
    <select id="mM">${months.map((m, i) => `<option value="${i + 1}" ${i === now.getMonth() ? "selected" : ""}>${m}</option>`).join("")}</select>
    <label class="row" style="gap:6px"><input type="checkbox" id="mMov" checked> Only tools that moved</label>
    <button class="btn primary" id="mgo">Show</button><button class="btn" id="mcsv">CSV for auditor</button><button class="btn" onclick="print()">Print</button></div><div id="mOut"></div>`;
  const qs = () => `year=${$("#mY").value}&month=${$("#mM").value}&movers_only=${$("#mMov").checked ? 1 : 0}`;
  const go = async () => {
    try {
      const r = await api("GET", "/api/report/monthly?" + qs()), t = r.totals;
      $("#mOut").innerHTML = `<h2>Stock movement report – ${esc(r.month)}</h2><div class="tbl-wrap"><table><thead><tr><th>Bin</th><th>Tool</th><th>Supplier</th><th class="num">Opening</th><th class="num">Received</th><th class="num">Issued</th><th class="num">Adjust/return</th><th class="num">Closing</th><th class="num">Unit price</th><th class="num">Issued value</th><th class="num">Closing value</th></tr></thead><tbody>
      ${r.rows.map(x => `<tr><td class="mono">${esc(x.bin)}</td><td>${esc(x.name)}</td><td>${esc(x.supplier || "")}</td><td class="num">${q(x.opening)}</td><td class="num">${q(x.received)}</td><td class="num">${q(x.issued)}</td><td class="num">${q(x.adjusted)}</td><td class="num"><b>${q(x.closing)}</b></td><td class="num">${money(x.unit_price)}</td><td class="num">${money(x.issued_value)}</td><td class="num">${money(x.closing_value)}</td></tr>`).join("")}
      </tbody><tfoot><tr><td colspan="3">Total (${r.rows.length} tools)</td><td class="num">${q(t.opening)}</td><td class="num">${q(t.received)}</td><td class="num">${q(t.issued)}</td><td class="num">${q(t.adjusted)}</td><td class="num">${q(t.closing)}</td><td></td><td class="num">${money(t.issued_value)}</td><td class="num">${money(t.closing_value)}</td></tr></tfoot></table></div>`;
    } catch (e) { fail(e); }
  };
  $("#mgo").onclick = go; $("#mcsv").onclick = () => download("/api/report/monthly?" + qs() + "&format=csv");
  go();
}

/* ======================================================================
   ADMIN
   ====================================================================== */
let adminTab = "users";
async function viewAdmin() {
  $("#view").onclick = null;
  const tabs = [["users", "Users"], ["roles", "Roles & permissions"], ["settings", "Settings"], ["thispc", "This PC"], ["system", "Backups & system"], ["audit", "Audit log"], ["logins", "Logins"]];
  $("#view").innerHTML = `<h1>Admin</h1><div class="tabs" id="aTabs">${tabs.map(([k, l]) => `<button data-a="${k}" class="${k === adminTab ? "on" : ""}">${l}</button>`).join("")}</div><div id="aBody"></div>`;
  $("#aTabs").onclick = e => { const b = e.target.closest("button"); if (b) { adminTab = b.dataset.a; viewAdmin(); } };
  try { await ({ users: adminUsers, roles: adminRoles, settings: adminSettings, thispc: adminThisPc, system: adminSystem, audit: adminAudit, logins: adminLogins })[adminTab](); } catch (e) { fail(e); }
}
async function adminUsers() {
  const [us, roles] = await Promise.all([api("GET", "/api/users"), api("GET", "/api/roles/list")]);
  const label = r => (roles.find(x => x.name === r) || {}).label || r;
  let filter = "";
  const draw = () => {
    const rows = us.filter(u => !filter || u.role === filter);
    $("#uTbl").innerHTML = `<table><thead><tr><th>Name</th><th>Username</th><th>Employee no.</th><th>Role</th><th>Status</th><th>Last login</th><th></th></tr></thead><tbody>
    ${rows.map(u => `<tr class="${u.active ? "" : "strike"}"><td><b>${esc(u.display_name)}</b></td><td class="mono">${esc(u.username)}</td><td class="mono">${u.emp_no ? esc(u.emp_no) : `<span class="muted">–</span>`}</td>
      <td><select class="roleSel" data-u="${esc(u.username)}" ${u.active ? "" : "disabled"}>${roles.map(r => `<option value="${esc(r.name)}" ${r.name === u.role ? "selected" : ""}>${esc(r.label)}</option>`).join("")}</select></td>
      <td>${u.active ? (u.must_change_pin ? `<span class="pill warn">Must change PIN</span>` : `<span class="pill ok">Active</span>`) : `<span class="pill grey">Disabled</span>`}</td><td>${dt(u.last_login)}</td><td><button class="btn small" data-u="${esc(u.username)}">Edit</button></td></tr>`).join("")}</tbody></table>`;
  };
  $("#aBody").innerHTML = `<div class="row" style="margin-bottom:10px"><span class="muted grow">Change someone's role straight from the list. The <b>employee no.</b> links the badge printed by the job tracker to the person (needed for the lookup PC). What each role may do, and its auto log-out time, is set under <b>Roles &amp; permissions</b>.</span>
    <select id="uFilter"><option value="">All roles</option>${roles.map(r => `<option value="${esc(r.name)}">${esc(r.label)} (${us.filter(u => u.role === r.name && u.active).length})</option>`).join("")}</select>
    <button class="btn primary" id="addU">+ Add user</button></div><div class="tbl-wrap" id="uTbl"></div>`;
  draw();
  $("#uFilter").onchange = e => { filter = e.target.value; draw(); };
  $("#uTbl").onchange = async e => {
    const sel = e.target.closest(".roleSel"); if (!sel) return;
    const u = us.find(x => x.username === sel.dataset.u);
    try { await api("POST", "/api/users", { username: u.username, display_name: u.display_name, role: sel.value, active: true }); u.role = sel.value; toast(`${u.display_name} is now ${label(sel.value)}`, "ok"); } catch (err) { fail(err); sel.value = u.role; }
  };
  const form = u => {
    openModal(`<div class="modal-head"><h2>${u ? "Edit " + esc(u.username) : "Add user"}</h2></div><div class="form-grid" style="grid-template-columns:1fr 1fr">
      <label class="f">Username<input name="username" value="${esc(u ? u.username : "")}" ${u ? "readonly" : "autofocus"}></label>
      <label class="f">Display name<input name="display_name" value="${esc(u ? u.display_name : "")}"></label>
      <label class="f">Role<select name="role">${roles.map(r => `<option value="${esc(r.name)}" ${u && u.role === r.name ? "selected" : ""}>${esc(r.label)}</option>`).join("")}</select></label>
      <label class="f">Active<select name="active"><option value="1">Yes</option><option value="" ${u && !u.active ? "selected" : ""}>No – disable login</option></select></label>
      <label class="f">${u ? "Reset PIN (leave blank to keep)" : "Starting PIN"}<input name="pin" inputmode="numeric"></label>
      <label class="row" style="gap:6px;margin-top:18px"><input type="checkbox" name="must_change_pin" checked> Must change PIN at next login</label>
    </div><div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="go">Save</button></div>`, true);
    const ef = $("#modalBody [name=emp_no]"); ef.onchange = () => { const e = parseEmp(ef.value); if (e) ef.value = e; };
    $("#go").onclick = async () => { const d = formData($("#modalBody")); d.active = !!d.active; d.emp_no = parseEmp(d.emp_no) || d.emp_no.trim(); try { await api("POST", "/api/users", d); closeModal(); toast("Saved", "ok"); adminUsers(); } catch (e) { fail(e); } };
  };
  $("#addU").onclick = () => form(null);
  $("#uTbl").onclick = e => { const b = e.target.closest("button[data-u]"); if (b) form(us.find(u => u.username === b.dataset.u)); };
}
async function adminRoles() {
  const d = await api("GET", "/api/roles");
  const R = d.roles;
  $("#aBody").innerHTML = `<p class="muted">Tick what each role may do. <b>Auto log-out</b> is minutes without use before the screen logs out – <b>0 = never</b> (stores, programmers). The lookup PC (Admin › This PC) logs out on its own time, whoever logs in.</p>
  <div class="tbl-wrap"><table class="perm"><thead><tr><th>Permission</th>${R.map(r => `<th class="c"><input class="rl" data-r="${esc(r.name)}" value="${esc(r.label)}" style="width:110px;font-weight:700;text-align:center"><div class="muted" style="font-size:11px;text-transform:none">${r.users} people</div></th>`).join("")}</tr></thead><tbody>
    <tr><td><b>Auto log-out (minutes, 0 = never)</b></td>${R.map(r => `<td class="c"><input class="ri" data-r="${esc(r.name)}" inputmode="numeric" value="${r.idle_minutes}" style="width:70px;text-align:center"></td>`).join("")}</tr>
    ${d.permissions.map(p => `<tr><td>${esc(p.label)}</td>${R.map(r => `<td class="c"><input type="checkbox" class="rp" data-r="${esc(r.name)}" data-p="${p.key}" ${r.perms.includes(p.key) ? "checked" : ""}></td>`).join("")}</tr>`).join("")}
    <tr><td></td>${R.map(r => `<td class="c"><button class="btn small primary" data-save="${esc(r.name)}">Save</button>${r.built_in ? "" : ` <button class="btn small danger" data-del="${esc(r.name)}">Delete</button>`}</td>`).join("")}</tr>
  </tbody></table></div>
  <div class="row" style="margin-top:12px"><input id="newRole" placeholder="New role name, e.g. Quality" style="width:240px"><button class="btn" id="addRole">+ Add role</button></div>`;
  const save = async name => {
    const perms = $$(`.rp[data-r="${CSS.escape(name)}"]:checked`).map(c => c.dataset.p);
    try { await api("POST", "/api/roles", { name, label: $(`.rl[data-r="${CSS.escape(name)}"]`).value, perms, idle_minutes: $(`.ri[data-r="${CSS.escape(name)}"]`).value }); toast("Role saved – applies at the person's next page load", "ok"); adminRoles(); } catch (e) { fail(e); }
  };
  $("#aBody").onclick = async e => {
    const s = e.target.closest("[data-save]"); if (s) return save(s.dataset.save);
    const del = e.target.closest("[data-del]");
    if (del && confirm(`Delete role ${del.dataset.del}?`)) { try { await api("POST", "/api/roles/delete", { name: del.dataset.del }); adminRoles(); } catch (err) { fail(err); } }
  };
  $("#addRole").onclick = async () => {
    const name = $("#newRole").value.trim(); if (!name) return;
    try { await api("POST", "/api/roles", { name, label: name, perms: ["book_out"], idle_minutes: 0 }); toast("Role added – tick its permissions and save", "ok"); adminRoles(); } catch (e) { fail(e); }
  };
}
async function adminSettings() {
  const list = await api("GET", "/api/settings");
  $("#aBody").innerHTML = `<div class="panel" style="max-width:760px"><div class="form-grid" style="grid-template-columns:1fr 1fr">
    ${list.map(sv => sv.type === "bool" ? `<label class="row" style="gap:8px"><input type="checkbox" name="${sv.key}" ${sv.value ? "checked" : ""}> ${esc(sv.label)}</label>`
      : `<label class="f">${esc(sv.label)}<input name="${sv.key}" value="${esc(sv.value)}" ${sv.type === "text" ? "" : 'inputmode="decimal"'}></label>`).join("")}
  </div><div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn primary" id="go">Save settings</button></div></div>
  <p class="muted">Port, folders and backup timing are machine settings in <span class="mono">config.json</span> on the server PC.</p>`;
  $("#go").onclick = async () => { try { await api("POST", "/api/settings", formData($("#aBody"))); S.cfg = await api("GET", "/api/config"); toast("Settings saved", "ok"); renderShell(); } catch (e) { fail(e); } };
}
function adminThisPc() {
  const st = station(), m = st.mode || "";
  const opt = (v, title, text) => `<label class="pcopt ${m === v ? "on" : ""}"><input type="radio" name="kind" value="${v}" ${m === v ? "checked" : ""}><span><b>${title}</b><br><span class="muted">${text}</span></span></label>`;
  $("#aBody").innerHTML = `<div class="panel" style="max-width:720px">
    <h2>What is this computer?</h2>
    <p class="muted">Remembered by <b>this browser on this PC only</b>. Set it once on the stores PC and once on the lookup PC.</p>
    ${opt("stores", "Stores PC", "Stores stays logged in. Scan the job card QR, then the tools. The job card clears itself after " + n(S.cfg.job_reset_minutes, 10) + " minutes without a scan (Admin › Settings).")}
    ${opt("lookup", "Lookup PC (on the floor)", "Nobody stays logged in. Scan the job card QR, then your employee badge, then the tools. A badge log-in ends after 3 minutes untouched or with <b>Done</b>. PIN log-ins end after the time below.")}
    ${opt("", "Office, programming or management PC", "Log in with name and PIN. Log-out follows the person's role (Stores, Programmers and Management never time out).")}
    <div class="form-grid" style="grid-template-columns:1fr 1fr;margin-top:8px" id="lkOpts">
      <label class="f">Name of this PC<input id="stName" value="${esc(st.name || (m === "stores" ? "Stores PC" : "Lookup PC"))}"></label>
      <label class="f">Lookup PC: PIN log-ins end after (minutes)<input id="stMin" inputmode="numeric" value="${esc(st.minutes || 15)}"></label>
    </div>
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn primary" id="go">Save for this PC</button></div></div>`;
  $("#aBody").onchange = e => { if (e.target.name === "kind") $$(".pcopt").forEach(l => l.classList.toggle("on", l.querySelector("input").checked)); };
  $("#go").onclick = () => {
    const mode = $("input[name=kind]:checked") ? $("input[name=kind]:checked").value : "";
    const mins = Math.max(1, Math.round(n($("#stMin").value, 15)));
    localStorage.setItem("tv_station", JSON.stringify(mode ? { mode, minutes: mins, name: $("#stName").value.trim() || (mode === "stores" ? "Stores PC" : "Lookup PC") } : {}));
    renderShell();
    toast(mode === "stores" ? "This is now the stores PC" : mode === "lookup" ? "This is now the lookup PC – log out to see the scan screen" : "This PC follows each person's role", "ok");
  };
}
async function adminSystem() {
  const s = await api("GET", "/api/system");
  $("#aBody").innerHTML = `<div class="grid2">
   <div class="panel"><h2>Database health</h2>
     <p>Integrity check: ${s.integrity ? `<span class="pill ok">OK</span>` : `<span class="pill bad">FAILED – restore a backup</span>`} · size ${(s.db_size / 1048576).toFixed(1)} MB</p>
     <dl class="kv">${Object.entries(s.counts).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v.toLocaleString()}</dd>`).join("")}
     ${s.meta.version ? `<dt>Version</dt><dd>${esc(s.meta.version)}</dd>` : ""}
     ${s.meta.imported_from ? `<dt>Imported from</dt><dd>${esc(s.meta.imported_from)} on ${dt(s.meta.imported_at)}</dd>` : ""}</dl>
     <h2 class="sect">Download everything (CSV)</h2>
     <div class="chips">${["tools", "movements", "order_lines", "price_history", "users", "login_log", "audit_log", "excel_archive"].map(t => `<a class="chip" href="/api/export/${t}.csv">${t}</a>`).join("")}</div></div>
   <div class="panel"><div class="row"><h2 class="grow" style="margin:0">Backups</h2><button class="btn primary" id="bk">Back up now</button></div>
     <p class="muted">Saved automatically every few hours to <span class="mono">${esc(s.backup_dir)}</span>. Point this at a network share in config.json for an off-PC copy.</p>
     <div class="tbl-wrap" style="max-height:420px"><table><tbody>${s.backups.map(b => `<tr><td class="mono">${esc(b.name)}</td><td class="num">${(b.size / 1048576).toFixed(1)} MB</td><td><a class="btn small" href="/api/backups/${encodeURIComponent(b.name)}">Download</a></td></tr>`).join("")}</tbody></table></div></div></div>`;
  $("#bk").onclick = async () => { try { const r = await api("POST", "/api/backup", {}); toast("Backup saved: " + r.name, "ok"); adminSystem(); } catch (e) { fail(e); } };
}
async function adminAudit() {
  const rows = await api("GET", "/api/audit?limit=500");
  $("#aBody").innerHTML = `<div class="tbl-wrap" style="max-height:calc(100vh - 220px)"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead><tbody>${rows.map(r => `<tr><td>${dt(r.ts)}</td><td>${esc(r.username || "")}</td><td><b>${esc(r.action)}</b></td><td class="mono" style="font-size:12px;max-width:700px;word-break:break-all">${esc(r.details || "")}</td></tr>`).join("")}</tbody></table></div>`;
}
async function adminLogins() {
  const rows = await api("GET", "/api/logins");
  $("#aBody").innerHTML = `<div class="tbl-wrap" style="max-height:calc(100vh - 220px)"><table><thead><tr><th>When</th><th>User</th><th>From</th></tr></thead><tbody>${rows.map(r => `<tr><td>${dt(r.ts)}</td><td>${esc(r.username)}</td><td class="mono">${esc(r.ip || r.source)}</td></tr>`).join("")}</tbody></table></div>`;
}

boot().catch(e => { $("#view").innerHTML = `<div class="big-empty"><h2>Can't start</h2><p>${esc(e.message)}</p></div>`; });
