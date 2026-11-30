/* Working calendar shared by the tablets, the Monitor and the Scheduler.
   Hours the shop RUNS (machines working, not only people at them).
   Edit the table below if the shift pattern changes: day number 0=Sunday ... 6=Saturday, [from hour, to hour] or null for off.
   Now: the week starts Monday 06:30, then Tuesday to Thursday 24 hours, Friday until 13:00, weekend off. */
var CAL = { 0: null, 1: [6.5, 24], 2: [0, 24], 3: [0, 24], 4: [0, 24], 5: [0, 13], 6: null };
/* CATCH-UP RULE: weekends and public holidays "do not exist" for starting work, but they can be used to catch up.
   A job may only START inside a working window above (never on Sat, Sun or a holiday). The Scheduler plans on normal hours first;
   only a job that would finish after its due date is allowed to run on: first Friday afternoon + Saturday, and only if that is
   still not enough, Sunday and public holidays as well. Set CATCH=false for strict hours only. */
var CATCH = true;
/* South African public holidays (yyyy-mm-dd: name). Add the next years here; a holiday is never a start day. */
var HOLIDAYS = {
  '2026-12-16': 'Day of Reconciliation',
  '2026-12-25': 'Christmas Day',
  '2026-12-26': 'Day of Goodwill',
  '2027-01-01': "New Year's Day",
  '2027-03-22': 'Human Rights Day (observed)',
  '2027-03-26': 'Good Friday',
  '2027-03-29': 'Family Day',
  '2027-04-27': 'Freedom Day',
  '2027-05-01': "Workers' Day",
  '2027-06-16': 'Youth Day',
  '2027-08-09': "Women's Day (observed)",
  '2027-09-24': 'Heritage Day',
  '2027-12-16': 'Day of Reconciliation',
  '2027-12-25': 'Christmas Day',
  '2027-12-27': 'Day of Goodwill (observed)'
};
function calKey(d) {
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
}
function calDay(d) {
  // what kind of day: {k:'work'|'weekend'|'holiday', name}
  var h = HOLIDAYS[calKey(d)];
  if (h) return { k: 'holiday', name: h };
  if (!CAL[d.getDay()]) return { k: 'weekend', name: d.getDay() === 0 ? 'Sunday' : 'Saturday' };
  return { k: 'work', name: '' };
}
function calWin(d) {
  // the working window of the day that contains date d: [startMs, endMs] or null (hours may be fractions: 6.5 = 06:30)
  var w = CAL[d.getDay()];
  if (!w || HOLIDAYS[calKey(d)]) return null;
  var m = new Date(d);
  m.setHours(0, 0, 0, 0);
  var s = m.getTime(),
    e;
  if (w[1] >= 24) {
    var n = new Date(m);
    n.setDate(n.getDate() + 1);
    e = n.getTime();
  } else e = s + w[1] * 36e5;
  return [s + w[0] * 36e5, e];
}
function calNorm(ms) {
  // the first working moment at or after ms
  var t = new Date(ms);
  for (var i = 0; i < 400; i++) {
    var w = calWin(t);
    if (w && t.getTime() < w[1]) return Math.max(t.getTime(), w[0]);
    t.setDate(t.getDate() + 1);
    t.setHours(0, 0, 0, 0);
  }
  return ms;
}
function calRunWin(d, lvl) {
  // where work that has ALREADY STARTED may keep running. lvl 0 = normal hours only, 1 = also Friday afternoon + Saturday, 2 = everything (Sunday + holidays too)
  var w = calWin(d),
    dow = d.getDay(),
    hol = !!HOLIDAYS[calKey(d)];
  var m = new Date(d);
  m.setHours(0, 0, 0, 0);
  var s = m.getTime(),
    full = [s, s + 864e5];
  if (lvl >= 2) return full;
  if (lvl >= 1 && !hol && (dow === 5 || dow === 6)) return full;
  return w;
}
function calAdd(ms, hours, lvl) {
  // ms plus this many hours. Starts in a normal window; lvl (default 0) says how much weekend catch-up the run may use
  var t = calNorm(ms),
    left = Math.max(hours, 0);
  lvl = (CATCH && lvl) || 0;
  if (!lvl) {
    for (var i = 0; i < 2000 && left > 0; i++) {
      var w = calWin(new Date(t)),
        av = (w[1] - t) / 36e5;
      if (left <= av) return t + left * 36e5;
      left -= av;
      t = calNorm(w[1]);
    }
    return t;
  }
  for (var j = 0; j < 4000 && left > 0; j++) {
    var d = new Date(t),
      r = calRunWin(d, lvl);
    if (r && t < r[1]) {
      t = Math.max(t, r[0]);
      var a = (r[1] - t) / 36e5;
      if (left <= a) return t + left * 36e5;
      left -= a;
      t = r[1];
    } else {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      t = d.getTime();
    }
  }
  return t;
}
