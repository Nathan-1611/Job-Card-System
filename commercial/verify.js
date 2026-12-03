/* End-to-end rehearsal against a disposable PostgreSQL 16 container.
   No host ports, mounts, application accounts, or live data. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { spawnSync } = require('node:child_process');
const pricing = require('../libraryquote'),
  handoff = require('../quotehandoff');
const wsl = process.argv[2] === '--wsl';
const image = 'postgres:16-alpine';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotation-pg-'));
let container;

function run(cmd, args, input, expectedError) {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 120000, windowsHide: true });
  if (r.error) throw r.error;
  if (expectedError) {
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, expectedError);
  } else if (r.status !== 0) throw Error(r.stderr || r.stdout || 'Command failed');
  return r.stdout.trim();
}
function docker(args, input, expectedError) {
  return wsl
    ? run('wsl.exe', ['-d', 'Ubuntu-24.04', '--exec', 'docker', ...args], input, expectedError)
    : run('docker', args, input, expectedError);
}
function sql(input, expectedError) {
  return docker(
    [
      'exec',
      '-i',
      container,
      'psql',
      '-X',
      '-qAt',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      'postgres'
    ],
    input,
    expectedError
  );
}
function script(expectedError) {
  return run(process.execPath, [path.join(__dirname, 'import.js'), dir], undefined, expectedError);
}
function append(file, obj) {
  fs.appendFileSync(path.join(dir, file + '.jsonl'), JSON.stringify(obj) + '\n');
}
const clone = (x) => JSON.parse(JSON.stringify(x));
function fixture() {
  const p = {
    id: 'P-1',
    uid: 'line-A',
    v: 1,
    pn: 'DEMO-1',
    rev: 'A',
    name: 'Sample',
    finish: '',
    qtys: [3, 10],
    mat: { ccy: 'ZAR', per1mm: '1.245', mmPerPart: '20' },
    material: { mode: 'manual', markupPct: '10' },
    routingMarkupPct: '15',
    ops: [{ mc: 'M', name: 'Mill', runMin: '4', rate: '600', setupH: '0.5', setupRate: '500' }],
    pricingInputs: { machines: [{ code: 'M', kind: 'mill' }], fx: {}, ht: [] }
  };
  const other = { ...p, id: 'P-2', uid: 'line-B', rev: 'B' };
  append('part-library', p);
  append('part-library', { ...p, v: 2, routingMarkupPct: '45' });
  append('part-library', other);
  const store = { version: (id, v) => v === 1 && [p, other].find((x) => x.id === id) };
  const input = {
    id: 'Q-1',
    cust: "Fictional O'Brien Ω",
    notes: 'Example\n\\.',
    ccy: 'USD',
    fxRate: 18,
    fxBuf: 2,
    by: 'Demo',
    saved: '2030-01-01T12:00:00Z',
    parts: [p, other].map((x) => ({
      uid: x.uid,
      lib: { id: x.id, v: 1 },
      qtys: x.qtys,
      dispatch: '2030-02-01',
      orderQty: 10,
      orderSelected: x === p
    }))
  };
  function save(status, prev, extra = {}) {
    const q = pricing.save({ ...input, ...extra, status }, prev, store, {});
    append('quotes', q);
    return q;
  }
  const first = save('sent', save('draft', null));
  const reopened = save('draft', first);
  const second = save('sent', reopened, { round: 5 });
  const won = save('won', second);
  save('draft', null, { id: 'Q-2' });
  append('quotes', { id: 'legacy', status: 'won' });
  const orphan = clone(reopened);
  orphan.id = 'unknown';
  orphan.parts[0].lib.v = 99;
  append('quotes', orphan);
  const beforeRelease = script();
  let released;
  handoff.release(
    won,
    { base: won.saved, revision: 2, uid: p.uid, po: 'PO-1', due: '2030-02-04', confirmManual: true },
    {
      machines: { Mill: ['M'] },
      by: 'Demo',
      checkFiles() {},
      reserve: () => 'TEST-41',
      clean: (j) => ({ job: { ...j, no: j.pcc } }),
      publish() {},
      save(q) {
        if (q.parts[0].handoff.state === 'pending') append('quotes', q);
        else released = clone(q);
      }
    }
  );
  return { beforeRelease, released, price: second.issued.document.parts[0].prices[1] };
}

async function main() {
  // PostgreSQL accepts local socket clients inside this ephemeral container only.
  container = docker([
    'run',
    '--rm',
    '-d',
    '--network',
    'none',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-e',
    'POSTGRES_HOST_AUTH_METHOD=trust',
    image,
    '-c',
    'listen_addresses='
  ]);
  assert.match(container, /^[a-f0-9]{64}$/);
  docker(
    ['exec', '-i', container, 'sh', '-e'],
    'for i in $(seq 1 60); do if [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -U postgres >/dev/null; then exit 0; fi; sleep 1; done; exit 1\n'
  );
  sql(
    'BEGIN;\n' +
      fs.readFileSync(path.join(__dirname, 'migrations/V1__quotation_import.sql'), 'utf8') +
      '\nCOMMIT;'
  );
  const { beforeRelease, released, price } = fixture();
  const query = (s) => sql('SET search_path=commercial,pg_catalog;\n' + s);

  sql(beforeRelease);
  sql(
    "SET search_path=commercial,pg_catalog; INSERT INTO order_line(quote_id,revision,uid,offered_snapshot,quantity) SELECT quote_id,revision,'line-B',offered_snapshot,10 FROM order_line;",
    /must match the issued revision/
  );
  sql(
    'SET search_path=commercial,pg_catalog; UPDATE order_line SET quantity=3;',
    /must match the issued revision/
  );
  const split =
    'BEGIN; ' +
    'INSERT INTO production_release(request_id,quote_id,revision,uid,quantity,confirmed_dispatch,state,pcc,job) VALUES ' +
    "('batch1','Q-1',2,'line-A',6,'2030-02-01','released','TEST-51','{}'),('batch2','Q-1',2,'line-A',4,'2030-02-05','released','TEST-52','{}'); " +
    "INSERT INTO delivery VALUES ('D1','batch1',2,'2030-02-01'),('D2','batch1',4,'2030-02-02'),('D2','batch2',4,'2030-02-05'); ";
  const progress =
    'SELECT ordered,awaiting_release,pending,released,delivered,outstanding FROM order_progress';
  assert.equal(query(progress), '10|10|0|0|0|10');
  assert.equal(query(split + progress + ';ROLLBACK;'), '10|0|0|10|10|0');
  sql(
    'SET search_path=commercial,pg_catalog;' +
      split +
      "INSERT INTO delivery VALUES ('D3','batch1',1,'2030-02-06');",
    /Delivery exceeds/
  );
  sql(
    'SET search_path=commercial,pg_catalog;' +
      split +
      "INSERT INTO production_release(request_id,quote_id,revision,uid,quantity,confirmed_dispatch,state,job) VALUES ('extra','Q-1',2,'line-A',1,'2030-02-07','pending','{}');",
    /Release exceeds/
  );
  const first = script();
  const report = JSON.parse(sql(first));
  assert.deepEqual(report, {
    sourceRows: 12,
    partVersions: 3,
    currentParts: 2,
    currentQuotes: 2,
    issuedRevisions: 2,
    priceBreaks: 28,
    currentOrders: 1,
    orderedLines: 1,
    releases: 1,
    reviewRows: 2
  });
  assert.equal(query('SELECT state FROM production_release'), 'pending');
  assert.equal(query(progress), '10|0|10|0|0|10');
  assert.equal(query('SELECT count(*) FROM customer'), '2');
  assert.equal(query("SELECT version FROM current_part WHERE part_id='P-1'"), '2');
  assert.equal(query("SELECT version FROM quote_line WHERE uid='line-A' LIMIT 1"), '1');
  assert.equal(query('SELECT po FROM current_order'), 'PO-1');
  assert.equal(
    query("SELECT document->>'cust' FROM issued_revision WHERE revision=2"),
    "Fictional O'Brien Ω"
  );
  assert.equal(
    query(
      'SELECT b.quantity,b.unit_price,b.total,q.currency,l.proposed_dispatch FROM order_line o JOIN price_break b ON (b.snapshot_no,b.uid,b.quantity)=(o.offered_snapshot,o.uid,o.quantity) JOIN quote_snapshot q USING(snapshot_no) JOIN quote_line l ON (l.snapshot_no,l.uid)=(b.snapshot_no,b.uid)'
    ),
    [10, price.unit, price.total, 'USD', '2030-02-01'].join('|')
  );
  append('quotes', released);
  const complete = script();
  const after = JSON.parse(sql(complete));
  assert.deepEqual(after, { ...report, sourceRows: 13, priceBreaks: 32 });
  assert.deepEqual(JSON.parse(sql(complete)), after);
  assert.equal(
    query('SELECT state,pcc,confirmed_dispatch FROM production_release'),
    'released|TEST-41|2030-02-04'
  );
  assert.equal(query('SELECT quantity,released_or_pending FROM order_line'), '10|10');
  assert.equal(query(progress), '10|0|0|10|0|10');
  sql(first, /changed or removed/);
  sql(
    complete.replace('LOCK TABLE source_record', 'UPDATE price_break SET total=0; LOCK TABLE source_record'),
    /Comparison failed for price_break/
  );
  assert.deepEqual(JSON.parse(sql(complete)), after);
  const changed = clone(released);
  changed.issued.document.parts[0].prices[0].total = 0;
  append('quotes', changed);
  sql(script(), /Issued document changed/);
  assert.equal(query('SELECT count(*) FROM source_record'), '13');
  fs.appendFileSync(path.join(dir, 'quotes.jsonl'), '{}');
  script(/partial line/);
  console.log('PostgreSQL rehearsal passed', after);
}
main()
  .finally(() => {
    try {
      if (container && /^[a-f0-9]{64}$/.test(container)) docker(['stop', '-t', '3', container]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
