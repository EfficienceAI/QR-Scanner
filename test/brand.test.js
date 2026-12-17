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

test('BRAND=bistro804 in a fresh process: its card, first and last name, UK numbers, its tables', () => {
  const script = `
    const m = require('./lib/members'); const p = require('./lib/pass'); const b = require('./lib/brand');
    const member = { id: '11111111-2222-4333-8444-555555555555', full_name: 'Mohammed Vali', points: 3, pass_serial: m.newSerial(), pass_auth_token: 'a'.repeat(24), created_at: '2026-11-30T00:00:00Z' };
    const json = p.buildPassJson(member, p.settings({ BRAND: 'bistro804', APPLE_TEAM_ID: 'T', PASS_TYPE_ID: 'pass.x', PUBLIC_BASE_URL: 'https://x.test' }));
    console.log(JSON.stringify({ qr: m.qrMessage(member), orto: m.memberIdFromQr('ORTO:' + member.id), serial: member.pass_serial, phone: m.normalizePhone('07700 900123'),
      org: json.organizationName, bg: json.backgroundColor, fields: json.storeCard.secondaryFields.map((f) => [f.label, f.value, f.textAlignment]), aux: (json.storeCard.auxiliaryFields || []).length, cost: p.settings().redeemCost, how: json.storeCard.backFields.find((f) => f.key === 'how').value, header: json.storeCard.headerFields[0].label,
      table: b.dbPath('/members'), themes: p._internals.THEMES }));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { ...process.env, BRAND: 'bistro804' } }).toString());
  assert.equal(out.qr, 'B804:11111111-2222-4333-8444-555555555555');
  assert.equal(out.orto, null, 'an Orto card is not a Bistro 804 card');
  assert.match(out.serial, /^B804-[A-Z2-9]{10}$/);
  assert.equal(out.phone, '+447700900123');
  assert.equal(out.org, 'Bistro 804');
  assert.equal(out.bg, 'rgb(22, 42, 31)'); // the owner, 1 Dec 2026: "a darker green ... same as logo and on the whole thing"
  assert.equal(out.header, 'POINTS');
  // the owner, 2 Dec 2026: the Urdu line out, the name laid out as La Bottega's (first name left, last name right); still no stamps-left line on the front
  assert.deepEqual(out.fields, [['FIRST NAME', 'Mohammed', undefined], ['LAST NAME', 'Vali', 'PKTextAlignmentRight']]);
  // 1 Dec 2026: the stamps are drawn on the banner beside the logo (not a row of circles under the name), and ten make a free drink
  assert.equal(out.aux, 0);
  assert.equal(out.cost, 10);
  assert.match(out.how, /10 points earn a free drink/);
  assert.equal(out.table, '/bistro804_members');
  // 2 Dec 2026: the winter banner (the logo in a Christmas hat) is Bistro's first seasonal artwork
  assert.deepEqual(out.themes, ['default', 'christmas']);
});

test('seasons: a cafe lists its own dates, and a season with no artwork yet is skipped', () => {
  const { resolveTheme } = require('../lib/pass');
  const seasons = [{ theme: 'eid', from: '2027-03-08', to: '2027-03-12' }, { theme: 'winter', from: '12-20', to: '01-05' }, { theme: 'christmas', from: '12-01', to: '12-31' }];
  const at = (iso, themes) => resolveTheme('auto', new Date(iso), 'Europe/London', seasons, themes);
  assert.equal(at('2027-03-10T12:00:00Z', ['default', 'eid']), 'eid');
  assert.equal(at('2028-03-10T12:00:00Z', ['default', 'eid']), 'default', 'a dated season is that year only');
  assert.equal(at('2027-01-03T12:00:00Z', ['default', 'winter']), 'winter', 'a range may run over the new year');
  assert.equal(at('2026-12-25T12:00:00Z', ['default', 'christmas']), 'christmas');
  assert.equal(at('2026-12-25T12:00:00Z', ['default']), 'default', 'no pictures yet: the usual card');
  assert.equal(resolveTheme('eid', new Date(), 'Europe/London', seasons, ['default', 'eid']), 'eid');
});

test('the Bistro 804 pages name no other cafe', async () => {
  const { applyBrand } = await import('../scripts/build-brand.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-'));
  const repo = path.join(__dirname, '..');
  fs.cpSync(path.join(repo, 'public'), path.join(root, 'public'), { recursive: true });
  fs.cpSync(path.join(repo, 'brands'), path.join(root, 'brands'), { recursive: true });
  applyBrand('bistro804', { root, log: () => {} });
  const join = fs.readFileSync(path.join(root, 'public', 'join', 'index.html'), 'utf8');
  assert.doesNotMatch(join, /bottega|orto/i);
  assert.match(join, /Join Bistro 804 loyalty/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8'), /bottega/i);
  fs.rmSync(root, { recursive: true, force: true });
});

// 17 Dec 2026: the fourth cafe, set up the way Orto was (Yunus: "make the card same way you did with Orto. Same everything").
test('BRAND=karakcruiser in a fresh process: its card, UK numbers, nine stamps, its tables, and "drink" on the back', () => {
  const script = `
    const m = require('./lib/members'); const p = require('./lib/pass'); const b = require('./lib/brand');
    const member = { id: '11111111-2222-4333-8444-555555555555', full_name: 'Test Person', points: 3, pass_serial: m.newSerial(), pass_auth_token: 'a'.repeat(24), created_at: '2026-12-17T00:00:00Z' };
    const json = p.buildPassJson(member, p.settings({ BRAND: 'karakcruiser', APPLE_TEAM_ID: 'T', PASS_TYPE_ID: 'pass.x', PUBLIC_BASE_URL: 'https://x.test' }));
    console.log(JSON.stringify({ qr: m.qrMessage(member), back: m.memberIdFromQr('KC:' + member.id), b804: m.memberIdFromQr('B804:' + member.id), lbm: m.memberIdFromQr('LBM:' + member.id), serial: member.pass_serial, phone: m.normalizePhone('07700 900123'),
      org: json.organizationName, bg: json.backgroundColor, fg: json.foregroundColor, label: json.labelColor, logoText: json.logoText === undefined,
      fields: json.storeCard.secondaryFields.map((f) => [f.label, f.value, f.textAlignment]), aux: (json.storeCard.auxiliaryFields || []).length, cost: p.settings().redeemCost, how: json.storeCard.backFields.find((f) => f.key === 'how').value, header: json.storeCard.headerFields[0].label,
      table: b.dbPath('/members'), rpc: b.dbPath('/rpc/adjust_member_points'), settings: b.dbPath('/settings?key=eq.signup_url'), themes: p._internals.THEMES, passkit: b.brand().passkit, site: b.brand().website }));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { ...process.env, BRAND: 'karakcruiser' } }).toString());
  assert.equal(out.qr, 'KC:11111111-2222-4333-8444-555555555555');
  assert.equal(out.back, '11111111-2222-4333-8444-555555555555');
  assert.equal(out.b804, null, 'a Bistro 804 card is not a Karak Cruiser card');
  assert.equal(out.lbm, null, 'a La Bottega card is not a Karak Cruiser card');
  assert.match(out.serial, /^KC-[A-Z2-9]{10}$/);
  assert.equal(out.phone, '+447700900123');
  assert.equal(out.org, 'Karak Cruiser');
  // their own colours (karakcruiser.com): the cream as the card, the brown as its ink
  assert.equal(out.bg, 'rgb(232, 223, 205)');
  assert.equal(out.fg, 'rgb(63, 52, 43)');
  assert.equal(out.label, 'rgb(5, 104, 128)');
  assert.equal(out.logoText, true, 'the logo carries the name');
  assert.equal(out.header, 'POINTS');
  // laid out as Orto's: first name left, last name right, the nine stamps on the banner
  assert.deepEqual(out.fields, [['FIRST NAME', 'Test', undefined], ['LAST NAME', 'Person', 'PKTextAlignmentRight']]);
  assert.equal(out.aux, 0);
  assert.equal(out.cost, 9);
  assert.equal(out.how, 'Show this pass when you buy a drink. Every drink earns a point, and 9 points earn a free drink.');
  assert.equal(out.table, '/karakcruiser_members');
  assert.equal(out.rpc, '/rpc/karakcruiser_adjust_member_points');
  assert.equal(out.settings, '/karakcruiser_settings?key=eq.signup_url');
  assert.deepEqual(out.themes, ['default']);
  assert.equal(out.passkit, false, 'it never had PassKit cards');
  assert.equal(out.site, 'https://karakcruiser.com');
});

test('the back of the card still says "coffee" for every cafe that has not set its own word', () => {
  const { buildPassJson, settings } = require('../lib/pass');
  const member = { id: '11111111-2222-4333-8444-555555555555', full_name: 'Test Person', points: 1, pass_serial: 'LBM-AAAAAAAAAA', pass_auth_token: 'a'.repeat(24), created_at: '2026-12-17T00:00:00Z' };
  for (const key of [undefined, 'orto', 'bistro804']) {
    const env = { ...(key ? { BRAND: key } : {}), APPLE_TEAM_ID: 'T', PASS_TYPE_ID: 'pass.x', PUBLIC_BASE_URL: 'https://x.test' };
    const how = buildPassJson(member, settings(env)).storeCard.backFields.find((f) => f.key === 'how').value;
    assert.match(how, /^Show this pass when you buy a coffee\. Every coffee earns a point, and (9|10) points earn a free drink\.$/, String(key));
  }
});

test('the Karak Cruiser pages name no other cafe', async () => {
  const { applyBrand } = await import('../scripts/build-brand.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-'));
  const repo = path.join(__dirname, '..');
  fs.cpSync(path.join(repo, 'public'), path.join(root, 'public'), { recursive: true });
  fs.cpSync(path.join(repo, 'brands'), path.join(root, 'brands'), { recursive: true });
  applyBrand('karakcruiser', { root, log: () => {} });
  const join = fs.readFileSync(path.join(root, 'public', 'join', 'index.html'), 'utf8');
  assert.doesNotMatch(join, /bottega|orto|bistro/i);
  assert.match(join, /Join Karak Cruiser loyalty/);
  assert.match(join, /A stamp with every drink\. Nine stamps, and the next one's on us\./);
  assert.match(join, /<img src="\/join\/logo\.png" alt="Karak Cruiser" width="172" height="176">/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8'), /bottega/i);
  for (const f of ['join/logo.png', 'join/wallet-logo.png', 'join/stamps/default/strip-0.png', 'join/stamps/default/strip-9.png']) {
    assert.ok(fs.existsSync(path.join(root, 'public', f)), f);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('Karak Cruiser: its artwork is built, and its own address sends / to the sign-up page', () => {
  const dir = path.join(__dirname, '..', 'brands', 'karakcruiser', 'pass-template');
  for (const f of ['common/icon.png', 'common/icon@2x.png', 'common/icon@3x.png', 'common/logo.png', 'common/logo@2x.png', 'common/logo@3x.png', 'default/strip-plain@3x.png']) {
    assert.ok(fs.existsSync(path.join(dir, f)), f);
  }
  for (let n = 0; n <= 9; n += 1) for (const x of ['', '@2x', '@3x']) assert.ok(fs.existsSync(path.join(dir, 'default', `strip-${n}${x}.png`)), `strip-${n}${x}.png`);
  assert.ok(!fs.existsSync(path.join(dir, 'default', 'strip-10.png')), 'nine stamps, not ten');
  const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.ok(v.redirects.some((r) => r.source === '/' && r.destination === '/join/' && r.has && r.has[0].value === 'karakcruiser-loyalty.vercel.app'));
  const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '014_karak_cruiser.sql'), 'utf8');
  for (const t of ['karakcruiser_members', 'karakcruiser_scan_events', 'karakcruiser_pass_registrations']) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${t} `));
    assert.match(sql, new RegExp(`create policy karakcruiser_tenant on public\\.${t} for all to anon`));
  }
  assert.doesNotMatch(sql, /public\.(bistro804_|orto_)|(bistro804|orto)_private/, 'no other cafe\'s tables');
});
