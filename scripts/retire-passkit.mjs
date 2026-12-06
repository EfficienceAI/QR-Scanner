#!/usr/bin/env node
// Feeds a list of PassKit member ids to POST /api/admin/passkit-retire, 25 at a time.
//
//   node scripts/retire-passkit.mjs <ids.txt> --base https://… --secret-file <path> [--apply] [--limit N] [--out results.csv]
//
// ids.txt: one PassKit member id per line. Without --apply it is a dry run and
// nothing is changed anywhere. With --apply the members are DELETED IN PASSKIT,
// which cannot be undone; the customers and their points stay in our database.
// Stops at the first batch the server stops on.
import fs from 'node:fs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
const file = args[0];
const base = (flag('--base') || '').replace(/\/+$/, '');
const secretFile = flag('--secret-file');
const apply = args.includes('--apply');
const limit = Number.parseInt(flag('--limit') || '0', 10) || 0;
const outFile = flag('--out');
if (!file || file.startsWith('--') || !base || !secretFile) {
  console.error('usage: node scripts/retire-passkit.mjs <ids.txt> --base <site> --secret-file <path> [--apply] [--limit N] [--out results.csv]');
  process.exit(2);
}
const secret = fs.readFileSync(secretFile, 'utf8').trim();
let ids = [...new Set(fs.readFileSync(file, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
if (limit) ids = ids.slice(0, limit);
console.log(`${apply ? 'APPLY: deleting from PassKit' : 'Dry run: nothing is changed'} - ${ids.length} ids, ${base}`);

const totals = {};
const lines = ['id,result,reason,ours,passkit,keep,message'];
let stopped = false;
for (let i = 0; i < ids.length && !stopped; i += 25) {
  const batch = ids.slice(i, i + 25);
  const resp = await fetch(`${base}/api/admin/passkit-retire`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-secret': secret },
    body: JSON.stringify({ ids: batch, apply }),
  });
  let data = null;
  try { data = await resp.json(); } catch { data = null; }
  if (!data || !Array.isArray(data.results)) { console.error(`batch at ${i}: HTTP ${resp.status}, no results - stopping`); stopped = true; break; }
  for (const r of data.results) {
    totals[r.result] = (totals[r.result] || 0) + 1;
    lines.push([r.id, r.result, r.reason || '', r.ours ?? '', r.passkit ?? '', r.keep ?? '', JSON.stringify(r.message || '')].join(','));
  }
  if (!data.ok) { console.error(`stopped at ${data.stoppedAt}: ${JSON.stringify(data.results.at(-1))}`); stopped = true; }
  console.log(`${Math.min(i + 25, ids.length)} / ${ids.length}`, JSON.stringify(totals));
}
if (outFile) fs.writeFileSync(outFile, lines.join('\n') + '\n');
console.log(stopped ? 'STOPPED early' : 'done', JSON.stringify(totals));
process.exit(stopped ? 1 : 0);
