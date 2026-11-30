/* npm run setup: first run on a developer machine. Copies the example config into place where the real (company) file is missing. Never overwrites anything. */
'use strict';
var fs = require('fs'),
  path = require('path'),
  ROOT = path.join(__dirname, '..');
[['examples/machines-ref.example.json', 'machines-ref.json']].forEach(function (p) {
  var to = path.join(ROOT, p[1]);
  if (fs.existsSync(to)) return console.log('kept     ' + p[1]);
  fs.copyFileSync(path.join(ROOT, p[0]), to);
  console.log('created  ' + p[1] + ' (example data: made-up machine rates)');
});
console.log('Done. Start the server with: npm start   (http://localhost:3000, settings PIN 1234)');
