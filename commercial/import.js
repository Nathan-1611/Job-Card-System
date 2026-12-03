/* Emit a single psql transaction. Read copied logs only. The caller selects
   an isolated commercial database. Never pass monetary values through JS numbers. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { once } = require('node:events');

async function write(text) {
  if (!process.stdout.write(text)) await once(process.stdout, 'drain');
}

async function copyLog(folder, stream, file) {
  const input = fs.createReadStream(path.join(folder, file), { encoding: 'utf8' });
  let line = 0,
    complete = true;
  input.on('data', (chunk) => {
    complete = chunk.endsWith('\n');
  });
  for await (const row of readline.createInterface({ input, crlfDelay: Infinity })) {
    line++;
    if (!row.trim()) continue;
    try {
      const value = JSON.parse(row);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    } catch {
      throw Error(file + ' has an invalid record on line ' + line);
    }
    // Hex keeps quoting, tabs, backslashes and psql commands inside the data.
    await write(stream + '\t' + line + '\t' + Buffer.from(row).toString('hex') + '\n');
  }
  if (!complete) throw Error(file + ' ends in a partial line. Take another consistent copy.');
}

async function main() {
  const folder = process.argv[2];
  if (!folder || process.argv.length !== 3 || process.stdout.isTTY)
    throw Error(
      'Pipe node commercial/import.js <snapshot-folder> into psql -X against the isolated commercial database.'
    );
  await write(
    "\\set ON_ERROR_STOP on\nBEGIN;\nSET LOCAL client_encoding = 'UTF8';\n" +
      'CREATE TEMP TABLE encoded(stream text,line_no bigint,payload text) ON COMMIT DROP;\n' +
      'COPY encoded FROM STDIN;\n'
  );
  await copyLog(folder, 'part', 'part-library.jsonl');
  await copyLog(folder, 'quote', 'quotes.jsonl');
  await write(
    "\\.\nCREATE TEMP TABLE incoming ON COMMIT DROP AS SELECT stream,line_no,convert_from(decode(payload,'hex'),'UTF8') original FROM encoded;\n"
  );
  await write(
    fs.readFileSync(path.join(__dirname, 'import.sql'), 'utf8') + '\nCOMMIT;\nSELECT counts FROM report;\n'
  );
}
main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
