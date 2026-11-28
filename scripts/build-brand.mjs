#!/usr/bin/env node
/**
 * Vercel's build step. With BRAND unset (La Bottega Milanese, and every
 * local run) it does nothing at all, so the pages are served exactly as they
 * are written.
 *
 * With BRAND=<key> it turns the two static pages into that cafe's:
 *
 *   1. brands/<key>/public/** is copied over public/** (its logo, its Google
 *      Wallet images);
 *   2. each [from, to] pair in brands/<key>/pages.json is applied to the page
 *      it is listed under.
 *
 * Every `from` must be found exactly once. A page edit that moves or rewords
 * one of them therefore fails the brand's build, loudly, instead of shipping
 * a signup page that still names the other cafe.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export function applyBrand(key, { root = ROOT, log = console.log } = {}) {
  const dir = path.join(root, 'brands', key);
  if (!fs.existsSync(dir)) throw new Error(`BRAND=${key}: no folder brands/${key}`);
  const pub = path.join(dir, 'public');
  if (fs.existsSync(pub)) fs.cpSync(pub, path.join(root, 'public'), { recursive: true });
  const pagesFile = path.join(dir, 'pages.json');
  const pages = fs.existsSync(pagesFile) ? JSON.parse(fs.readFileSync(pagesFile, 'utf8')) : {};
  for (const [file, pairs] of Object.entries(pages)) {
    const p = path.join(root, file);
    let text = fs.readFileSync(p, 'utf8');
    for (const [from, to] of pairs) {
      const count = text.split(from).length - 1;
      if (count !== 1) throw new Error(`BRAND=${key}: ${file}: expected exactly one "${from.slice(0, 60)}", found ${count}`);
      text = text.replace(from, () => to);
    }
    fs.writeFileSync(p, text);
    log(`brand ${key}: ${file}: ${pairs.length} replacements`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const key = String(process.env.BRAND || '').trim().toLowerCase();
  if (!key) process.exit(0);
  try { applyBrand(key); } catch (err) { console.error(String(err.message || err)); process.exit(1); }
}
