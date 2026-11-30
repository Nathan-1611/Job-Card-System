/* Clean test data: puts every test record of this install into a dated folder (_old-data/<date>/) so the next test starts from nothing.
   Nothing is deleted: delete the _old-data folder yourself when you do not need it.
   Moved:  events.jsonl (the floor log) · catalog.db* (part history, rebuilt from the log) · archive/ · backups/ · uploads/ (drawings, ballooned drawings, BOMs)
           · videos/ · po-colours.json · cam-factors.json · stations.json (custom machines)
   Kept:   the program files, models/, vendor/, devices.json (so every tablet stays set to its machine; add --devices to reset those too)
   Stop the server first. Run:  node tools/clean-test-data.js        (asks you to type CLEAN)
                                node tools/clean-test-data.js --yes   (no question: for the "clean-test-data" shortcut files) */
var fs = require('fs'),
  path = require('path'),
  http = require('http'),
  readline = require('readline');
var DIR = path.join(__dirname, '..'),
  args = process.argv.slice(2),
  PORT = process.env.PORT || 3000;
var stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16),
  OLD = path.join(DIR, '_old-data', stamp);
var items = [
  'events.jsonl',
  'vault',
  'catalog.db',
  'catalog.db-shm',
  'catalog.db-wal',
  'archive',
  'backups',
  'uploads',
  'videos',
  'po-colours.json',
  'cam-factors.json',
  'stations.json'
];
if (args.indexOf('--devices') > -1) items.push('devices.json');
function say(s) {
  console.log(s);
}
function running(cb) {
  var r = http.get({ host: '127.0.0.1', port: PORT, path: '/api/time', timeout: 1500 }, function (res) {
    res.resume();
    cb(true);
  });
  r.on('error', function () {
    cb(false);
  });
  r.on('timeout', function () {
    r.destroy();
    cb(false);
  });
}
function go() {
  var moved = [];
  items.forEach(function (n) {
    var p = path.join(DIR, n);
    if (!fs.existsSync(p)) return;
    fs.mkdirSync(OLD, { recursive: true });
    try {
      fs.renameSync(p, path.join(OLD, n));
      moved.push(n);
    } catch (e) {
      say('  COULD NOT MOVE ' + n + ': ' + e.message + ' (is the server still running?)');
    }
  });
  ['uploads/drawings', 'uploads/ballooned', 'uploads/bom', 'uploads/pages', 'uploads/thumbs'].forEach(
    function (d) {
      try {
        fs.mkdirSync(path.join(DIR, d), { recursive: true });
      } catch (e) {}
    }
  );
  say(
    moved.length
      ? '\nMoved to ' + OLD + ':\n  ' + moved.join('\n  ')
      : '\nNothing to clean: this install is already empty.'
  );
  say('\nDone. Start the server again and refresh every tablet once. The sample jobs are still built in.');
  if (args.indexOf('--yes') < 0) process.exit(0);
}
running(function (up) {
  if (up) {
    say(
      'The server is still running on port ' +
        PORT +
        '. Stop it first (close its window), then run this again.'
    );
    process.exit(1);
  }
  say(
    'This moves ALL test data of ' +
      DIR +
      ' into _old-data/' +
      stamp +
      ':\n  ' +
      items.join('\n  ') +
      '\n(program files, models and tablet registrations stay)\n'
  );
  if (args.indexOf('--yes') > -1) return go();
  var rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('Type CLEAN and press Enter to go ahead: ', function (a) {
    rl.close();
    if (String(a).trim().toUpperCase() !== 'CLEAN') {
      say('Cancelled. Nothing was changed.');
      process.exit(0);
    }
    go();
  });
});
