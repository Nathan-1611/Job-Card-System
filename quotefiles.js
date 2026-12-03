/* Stage the selected drawing before publishing the job. Never inherit another
   order's file by part number. Reuse a library balloon only while its identity matches. */
'use strict';
const fs = require('fs'),
  path = require('path'),
  crypto = require('crypto');
function files(p, latest, root, safe) {
  const out = [];
  if (
    !latest ||
    latest.pn !== p.pn ||
    latest.rev !== p.rev ||
    (latest.draw || {}).file !== (p.draw || {}).file ||
    (latest.balloon || {}).at !== (p.balloon || {}).at
  )
    throw Error(
      'Drawing or revision changed since quotation. Review the production documents before release.'
    );
  if (p.draw) {
    const src = path.join(root, 'quote-pdf', p.draw.file + '.pdf');
    if (!fs.existsSync(src)) throw Error('The quoted drawing is missing.');
    out.push({ kind: 'drawing', src, name: p.draw.name || p.pn + '.pdf' });
  }
  if (p.balloon && p.balloon.at) {
    const stem = path.join(root, 'ballooned-lib', safe(p.pn) + '__' + safe(p.rev || '-'));
    if (!fs.existsSync(stem + '.json') || !fs.existsSync(stem + '.pdf'))
      throw Error('The ballooned drawing is missing.');
    const meta = JSON.parse(fs.readFileSync(stem + '.json', 'utf8'));
    if (meta.part !== p.lib.id || meta.name !== p.balloon.name)
      throw Error('Check the ballooned drawing against the ordered revision.');
    if (p.balloon.drawing != null && p.balloon.drawing !== ((p.draw || {}).file || ''))
      throw Error('Balloon the current drawing before release.');
    out.push({ kind: 'ballooned', src: stem + '.pdf', name: meta.name, sha256: p.balloon.sha256 });
  }
  return out;
}
function stage(list, job, root, safe) {
  for (const f of list) {
    const drawing = f.kind === 'drawing',
      dir = path.join(root, drawing ? 'drawings' : 'ballooned');
    const dest = path.join(
      dir,
      drawing ? job.no + '.pdf' : safe(job.po) + '__' + job.no + '__' + safe(path.basename(f.name))
    );
    fs.mkdirSync(dir, { recursive: true });
    const bytes = fs.readFileSync(f.src);
    if (f.sha256 && crypto.createHash('sha256').update(bytes).digest('hex') !== f.sha256)
      throw Error('The ballooned drawing has changed. Check it before release.');
    if (
      drawing &&
      crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16) !== path.basename(f.src, '.pdf')
    )
      throw Error('Check the quoted drawing file.');
    if (fs.existsSync(dest)) {
      if (!fs.readFileSync(dest).equals(bytes))
        throw Error('PCC already has a different drawing. Check before retrying.');
    } else {
      const tmp = dest + '.preparing';
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, dest);
    }
    fs.writeFileSync(drawing ? dest.slice(0, -4) + '.name' : dest + '.name', f.name);
    f.size = bytes.length;
  }
}
module.exports = { files, stage };
