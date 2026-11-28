'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { brand, dbPath, dbHeaders, templateDir } = require('../lib/brand');

test('with BRAND unset everything is La Bottega Milanese, as before', () => {
  const b = brand({});
  assert.equal(b.name, 'La Bottega Milanese');
  assert.equal(b.qrPrefix, 'LBM:');
  assert.equal(b.serialPrefix, 'LBM-');
  assert.equal(b.timezone, 'Europe/London');
  assert.equal(dbPath('/members?id=eq.1', {}), '/members?id=eq.1');
  assert.equal(dbPath('/rpc/scan_totals', {}), '/rpc/scan_totals');
  assert.deepEqual(dbHeaders({}), {});
  assert.ok(templateDir({}).endsWith(`${path.sep}pass-template`));
});

test('BRAND=orto: its own name, QR prefix, clock, tables and artwork', () => {
  const env = { BRAND: 'orto', DB_ACCESS_KEY: 'k' };
  const b = brand(env);
  assert.equal(b.name, 'Orto');
  assert.equal(b.qrPrefix, 'ORTO:');
  assert.equal(b.timezone, 'Asia/Dubai');
  assert.equal(dbPath('/members?id=eq.1', env), '/orto_members?id=eq.1');
  assert.equal(dbPath('/rpc/adjust_member_points', env), '/rpc/orto_adjust_member_points');
  assert.equal(dbPath('/scan_events?on_conflict=external_id', env), '/orto_scan_events?on_conflict=external_id');
  assert.deepEqual(dbHeaders(env), { 'x-tenant-key': 'k' });
  assert.ok(templateDir(env).includes(path.join('brands', 'orto', 'pass-template')));
  assert.ok(fs.existsSync(path.join(templateDir(env), 'common', 'icon.png')));
});

test('an unknown BRAND falls back to the original rather than half a brand', () => {
  assert.equal(brand({ BRAND: 'nope' }).name, 'La Bottega Milanese');
});

// members.js and pass.js read the brand once, at load, so a second cafe is
// proven in a process of its own.
test('BRAND=orto in a fresh process: the QR, the serial, the phone and the pass', () => {
  const script = `
    const m = require('./lib/members'); const p = require('./lib/pass');
    const member = { id: '11111111-2222-4333-8444-555555555555', full_name: 'Test Person', points: 3, pass_serial: m.newSerial(), pass_auth_token: 'a'.repeat(24), created_at: '2026-11-29T00:00:00Z' };
    const json = p.buildPassJson(member, p.settings({ BRAND: 'orto', APPLE_TEAM_ID: 'T', PASS_TYPE_ID: 'pass.x', PUBLIC_BASE_URL: 'https://x.test' }));
    console.log(JSON.stringify({ qr: m.qrMessage(member), back: m.memberIdFromQr('ORTO:' + member.id), lbm: m.memberIdFromQr('LBM:' + member.id), serial: member.pass_serial, phone: m.normalizePhone('050 123 4567'), org: json.organizationName, bg: json.backgroundColor, alt: json.barcode.altText }));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { ...process.env, BRAND: 'orto' } }).toString());
  assert.equal(out.qr, 'ORTO:11111111-2222-4333-8444-555555555555');
  assert.equal(out.back, '11111111-2222-4333-8444-555555555555');
  assert.equal(out.lbm, null, 'a La Bottega card is not an Orto card');
  assert.match(out.serial, /^ORTO-[A-Z2-9]{10}$/);
  assert.equal(out.alt, out.serial);
  assert.equal(out.phone, '+971501234567');
  assert.equal(out.org, 'Orto');
  assert.equal(out.bg, 'rgb(232, 222, 187)');
});

test('the page branding step leaves no trace of the other cafe, and fails on a moved string', async () => {
  const { applyBrand } = await import('../scripts/build-brand.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-'));
  const repo = path.join(__dirname, '..');
  fs.cpSync(path.join(repo, 'public'), path.join(root, 'public'), { recursive: true });
  fs.cpSync(path.join(repo, 'brands'), path.join(root, 'brands'), { recursive: true });
  applyBrand('orto', { root, log: () => {} });
  const join = fs.readFileSync(path.join(root, 'public', 'join', 'index.html'), 'utf8');
  const scanner = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(join, /bottega/i);
  assert.doesNotMatch(scanner, /bottega/i);
  assert.match(join, /Join Orto loyalty/);
  assert.ok(fs.existsSync(path.join(root, 'public', 'join', 'logo.png')));
  // a second run finds nothing left to replace: that is the failure a page edit would cause
  assert.throws(() => applyBrand('orto', { root, log: () => {} }), /expected exactly one/);
  fs.rmSync(root, { recursive: true, force: true });
});
