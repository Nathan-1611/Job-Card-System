// node tools/update-rates.js   : fetches today's exchange rates into rates.json (next to server.js). Schedule it daily with Windows Task Scheduler if you like;
// the server also refreshes them by itself every 6 hours while it runs.
var path = require('path'),
  R = require('../rates.js'),
  f = process.env.JOBRATES || path.join(__dirname, '..', 'rates.json');
R.refresh(f)
  .then(function (o) {
    console.log(
      'Rates saved to ' +
        f +
        ' (' +
        o.src +
        ', ' +
        Object.keys(o.rates).length +
        ' currencies). 1 USD = R ' +
        o.rates.USD
    );
  })
  .catch(function (e) {
    console.log('Could not fetch rates: ' + e.message + '. The old rates.json (if any) is kept.');
    process.exit(1);
  });
