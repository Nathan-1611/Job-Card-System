// Exchange rates, zero dependencies. Stores rates.json: { at, src, rates: { USD: 18.2, EUR: 19.9, ... } } = rand per ONE unit of the currency.
// Used by server.js (refreshes every 6 hours) and by tools/update-rates.js (run from Windows Task Scheduler / cron if the server is not always on).
var https = require('https'),
  fs = require('fs'),
  path = require('path');
function get(url) {
  return new Promise(function (ok, no) {
    var r = https.get(url, { timeout: 15000, headers: { 'User-Agent': 'jobtracker-rates' } }, function (res) {
      if (res.statusCode !== 200) {
        res.resume();
        return no(new Error('HTTP ' + res.statusCode));
      }
      var b = '';
      res.setEncoding('utf8');
      res.on('data', function (c) {
        b += c;
        if (b.length > 2e6) r.destroy();
      });
      res.on('end', function () {
        ok(b);
      });
    });
    r.on('timeout', function () {
      r.destroy(new Error('timeout'));
    });
    r.on('error', no);
  });
}
function fromEcb() {
  return get('https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml').then(function (x) {
    var per = { EUR: 1 },
      m,
      re = /currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]/g;
    while ((m = re.exec(x))) per[m[1]] = +m[2];
    if (!per.ZAR) throw new Error('no ZAR in ECB file');
    var out = {};
    Object.keys(per).forEach(function (c) {
      if (c !== 'ZAR') out[c] = Math.round((per.ZAR / per[c]) * 10000) / 10000;
    });
    return { src: 'European Central Bank', rates: out };
  });
}
function fromErApi() {
  return get('https://open.er-api.com/v6/latest/ZAR').then(function (x) {
    var j = JSON.parse(x),
      out = {};
    if (j.result !== 'success') throw new Error('er-api failed');
    Object.keys(j.rates).forEach(function (c) {
      if (c !== 'ZAR' && j.rates[c] > 0) out[c] = Math.round((1 / j.rates[c]) * 10000) / 10000;
    });
    return { src: 'open.er-api.com', rates: out };
  });
}
function refresh(file) {
  return fromEcb()
    .catch(function () {
      return fromErApi();
    })
    .then(function (r) {
      var o = { at: new Date().toISOString(), src: r.src, base: 'ZAR', rates: r.rates };
      fs.writeFileSync(file + '.tmp', JSON.stringify(o));
      fs.renameSync(file + '.tmp', file);
      return o;
    });
}
function load(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}
module.exports = { refresh: refresh, load: load };
