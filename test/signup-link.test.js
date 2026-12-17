'use strict';

// The sign-up QR code: the address in print (/qr) never changes, and where it
// leads is one saved value. Yunus, 8 Dec 2026: "I want to be able to control
// where that signup page is as well ... if we need to change the URL".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const signup = require('../lib/signup-link');
const auth = require('../lib/auth');
const { createDb, DbError } = require('../lib/db');
const qr = require('../api/qr');
const admin = require('../api/admin/signup-link');

const SITE = 'https://bistro804-loyalty.vercel.app';
const ENV = { PUBLIC_BASE_URL: SITE + '/', ADMIN_SECRET: 's3cret', SUPABASE_URL: 'https://x.test', SUPABASE_SERVICE_KEY: 'k', BRAND: 'bistro804' };
const OWN = SITE + '/join/';

/** A stand-in for the settings table: one row at most, and a count of the reads. */
function table(start = null) {
  const t = { value: start, reads: 0, writes: [], fail: null };
  t.db = {
    enabled: () => true,
    selectOne: async (name, query) => {
      t.reads += 1;
      assert.equal(name, 'settings');
      assert.equal(query, 'key=eq.signup_url&select=value');
      if (t.fail) throw t.fail;
      return t.value === null ? null : { value: t.value };
    },
    upsert: async (name, rows, onConflict) => {
      assert.equal(name, 'settings'); assert.equal(onConflict, 'key');
      if (t.fail) throw t.fail;
      t.writes.push(rows[0]); t.value = rows[0].value; return rows;
    },
    remove: async (name, query) => {
      assert.equal(name, 'settings'); assert.equal(query, 'key=eq.signup_url');
      if (t.fail) throw t.fail;
      t.writes.push('removed'); t.value = null;
    },
  };
  return t;
}
function call(handler, { method = 'GET', url = '/api/qr', query, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const out = { headers: {} };
    const res = {
      statusCode: 200,
      setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
      end(b) { resolve({ status: this.statusCode, headers: out.headers, raw: b, body: (() => { try { return b ? JSON.parse(b) : null; } catch { return null; } })() }); },
    };
    const h = { ...headers };
    if (body) h['content-type'] = h['content-type'] || 'application/json';
    Promise.resolve(handler({ method, url, query, headers: h, body }, res)).catch(reject);
  });
}
const KEY = { 'x-admin-secret': 's3cret' };
const fresh = () => { signup._internals.forget(); auth._internals.failures.clear(); };

test('the code carries <site>/qr, and with nothing saved it leads to the site\'s own sign-up page', () => {
  assert.equal(signup.link(ENV), SITE + '/qr');
  assert.equal(signup.defaultTarget(ENV), OWN);
  assert.equal(signup.link({ PUBLIC_BASE_URL: 'https://a.example///' }), 'https://a.example/qr');
});

test('an address to lead to: https and public, never the code\'s own link', () => {
  const ok = (v) => signup.checkTarget(v, ENV);
  assert.deepEqual(ok(' https://bistro804.co.uk/loyalty?from=qr '), { ok: true, url: 'https://bistro804.co.uk/loyalty?from=qr' });
  assert.equal(ok(SITE + '/join/').ok, true, 'another page of the same site is fine');
  assert.equal(ok('https://other.example/qr').ok, true, 'another site\'s /qr is not our link');
  for (const bad of ['', '   ', null, undefined, 'bistro804.co.uk/loyalty', 'http://bistro804.co.uk/', 'javascript:alert(1)', 'data:text/html,x', 'ftp://example.org/x',
    'https://user:pw@example.org/', 'https://localhost/join', SITE + '/qr', SITE + '/QR/', SITE.toUpperCase().replace('HTTPS', 'https') + '/api/qr?x=1', 'https://' + 'a'.repeat(700) + '.example/']) {
    const r = ok(bad);
    assert.equal(r.ok, false, String(bad).slice(0, 60));
    assert.ok(r.message && !/undefined|null/.test(r.message), 'a message fit to show');
  }
});

test('where it leads: the saved address, else the site\'s own page; a saved value that is not an address is ignored', async () => {
  fresh();
  let t = table();
  assert.deepEqual(await signup.currentTarget({ db: t.db, env: ENV }), { url: OWN, custom: false });
  fresh(); t = table('https://bistro804.co.uk/loyalty');
  assert.deepEqual(await signup.currentTarget({ db: t.db, env: ENV }), { url: 'https://bistro804.co.uk/loyalty', custom: true });
  for (const junk of ['http://insecure.example/', 'not an address', SITE + '/qr', '   ']) {
    fresh(); t = table(junk);
    assert.deepEqual(await signup.currentTarget({ db: t.db, env: ENV }), { url: OWN, custom: false }, junk);
  }
});

test('one read serves a quarter of a minute of phones; `fresh` and a new quarter read again', async () => {
  fresh();
  const t = table('https://a.example/one');
  const at = 1_000_000;
  for (let i = 0; i < 5; i += 1) assert.equal((await signup.currentTarget({ db: t.db, env: ENV, now: at + i * 1000 })).url, 'https://a.example/one');
  assert.equal(t.reads, 1);
  t.value = 'https://a.example/two';
  assert.equal((await signup.currentTarget({ db: t.db, env: ENV, now: at + 5000 })).url, 'https://a.example/one', 'still the kept answer');
  assert.equal((await signup.currentTarget({ db: t.db, env: ENV, now: at + 5000, fresh: true })).url, 'https://a.example/two');
  t.value = 'https://a.example/three';
  assert.equal((await signup.currentTarget({ db: t.db, env: ENV, now: at + 5000 + signup._internals.TTL_MS })).url, 'https://a.example/three');
  // another cafe in the same process is never handed this one's address
  const other = table();
  assert.deepEqual(await signup.currentTarget({ db: other.db, env: { ...ENV, BRAND: 'orto', PUBLIC_BASE_URL: 'https://orto.example' }, now: at + 5000 + signup._internals.TTL_MS }), { url: 'https://orto.example/join/', custom: false });
});

test('the code is never a dead end: a database that fails means the last address read, else the site\'s own page', async () => {
  fresh();
  const t = table('https://a.example/moved');
  const at = 2_000_000;
  assert.equal((await signup.currentTarget({ db: t.db, env: ENV, now: at })).url, 'https://a.example/moved');
  t.fail = new DbError(0, 'database timeout after 1500ms', null, 'timeout');
  const later = at + signup._internals.TTL_MS + 1;
  assert.deepEqual(await signup.currentTarget({ db: t.db, env: ENV, now: later }), { url: 'https://a.example/moved', custom: true, unread: true });
  const reads = t.reads;
  await signup.currentTarget({ db: t.db, env: ENV, now: later + 1000 });
  assert.equal(t.reads, reads, 'a failing database is not asked again for every phone');
  // no table at all (the migration not applied), on an instance that has read nothing
  fresh();
  const none = table(); none.fail = new DbError(404, "Could not find the table 'public.bistro804_settings' in the schema cache", {});
  assert.deepEqual(await signup.currentTarget({ db: none.db, env: ENV, now: at }), { url: OWN, custom: false, unread: true });
});

test('/qr answers every phone with a redirect that is never kept', async () => {
  fresh();
  const t = table();
  const h = qr.createHandler({ db: t.db, env: ENV });
  let r = await call(h, { url: '/qr' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, OWN);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal((await call(h, { method: 'HEAD', url: '/qr' })).status, 302);
  assert.equal((await call(h, { method: 'POST', url: '/qr' })).status, 405);
  fresh(); t.value = 'https://bistro804.co.uk/loyalty';
  r = await call(h, { url: '/qr?utm=poster' });
  assert.equal(r.headers.location, 'https://bistro804.co.uk/loyalty');
  // the database down: still a redirect, to the cafe's own page
  fresh(); t.fail = new DbError(0, 'timeout', null, 'timeout');
  r = await call(h, { url: '/qr' });
  assert.equal(r.status, 302); assert.equal(r.headers.location, OWN);
});

test('/qr never sends a phone round in a circle, whichever of the site\'s addresses it used', async () => {
  // Saved while the site was known by one address; the phone came in by another address of the same site.
  fresh();
  const t = table('https://loyalty.bistro804.co.uk/qr');
  const h = qr.createHandler({ db: t.db, env: ENV });
  assert.equal((await call(h, { url: '/qr', headers: { host: 'loyalty.bistro804.co.uk' } })).headers.location, '/join/');
  assert.equal((await call(h, { url: '/qr', headers: { host: 'bistro804-loyalty.vercel.app' } })).headers.location, 'https://loyalty.bistro804.co.uk/qr', 'from the other address it is a real hop, once');
});

test('the code itself: an SVG, or a PNG at a print size, carrying <site>/qr', async () => {
  const asked = [];
  const QRCode = {
    toString: async (text, o) => { asked.push(['svg', text, o]); return '<svg/>'; },
    toBuffer: async (text, o) => { asked.push(['png', text, o]); return Buffer.from('PNG'); },
  };
  const h = qr.createHandler({ db: table().db, env: ENV, QRCode });
  let r = await call(h, { url: '/api/qr?image=svg', query: { image: 'svg' } });
  assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'image/svg+xml'); assert.equal(r.headers['content-disposition'], undefined);
  r = await call(h, { query: { image: 'png', download: '1' } });
  assert.equal(r.headers['content-type'], 'image/png');
  assert.equal(r.headers['content-disposition'], 'attachment; filename="bistro-804-signup-qr.png"');
  for (const [size, want] of [['99999', qr._internals.MAX_PX], ['5', qr._internals.MIN_PX], ['abc', qr._internals.PRINT_PX], ['2000', 2000]]) {
    asked.length = 0;
    await call(h, { query: { image: 'png', size } });
    assert.equal(asked[0][2].width, want, size);
  }
  for (const a of asked) {
    assert.equal(a[1], SITE + '/qr');
    assert.equal(a[2].margin, 4, 'the full quiet zone, for print');
    assert.equal(a[2].errorCorrectionLevel, 'Q');
  }
  // the real encoder, once: a PNG of the width asked for
  const real = await call(qr.createHandler({ db: table().db, env: ENV }), { query: { image: 'png', size: '400' } });
  assert.equal(real.raw.subarray(1, 4).toString('latin1'), 'PNG');
  assert.equal(real.raw.readUInt32BE(16), 400);
  // with no site address the code would carry "/qr", which no phone can open
  const lost = await call(qr.createHandler({ db: table().db, env: { ...ENV, PUBLIC_BASE_URL: '' } }), { query: { image: 'svg' } });
  assert.equal(lost.status, 503);
});

test('changing where it leads takes the admin secret; the answer is what was read back', async () => {
  fresh();
  const t = table();
  const h = admin.createHandler({ db: t.db, env: ENV });
  assert.equal((await call(h, { url: '/api/admin/signup-link' })).status, 401);
  assert.equal((await call(h, { method: 'POST', body: { url: 'https://evil.example/' }, headers: { 'x-admin-secret': 'guess' } })).status, 401);
  assert.deepEqual(t.writes, []);
  fresh();
  let r = await call(h, { headers: KEY });
  assert.deepEqual(r.body, { ok: true, name: 'Bistro 804', link: SITE + '/qr', target: OWN, custom: false, own: OWN });
  r = await call(h, { method: 'POST', headers: KEY, body: { url: 'http://insecure.example/' } });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_address'); assert.deepEqual(t.writes, []);
  assert.equal((await call(h, { method: 'POST', headers: { ...KEY, 'content-type': 'text/plain' }, body: 'url=https://a.example/' })).status, 415);
  r = await call(h, { method: 'POST', headers: KEY, body: { url: 'https://bistro804.co.uk/loyalty' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.target, 'https://bistro804.co.uk/loyalty'); assert.equal(r.body.custom, true);
  assert.equal(t.writes[0].key, 'signup_url'); assert.equal(t.writes[0].value, 'https://bistro804.co.uk/loyalty');
  // and the next phone goes there at once, on this instance
  assert.equal((await call(qr.createHandler({ db: t.db, env: ENV }), { url: '/qr' })).headers.location, 'https://bistro804.co.uk/loyalty');
  r = await call(h, { method: 'POST', headers: KEY, body: { reset: true } });
  assert.equal(r.status, 200); assert.equal(r.body.custom, false); assert.equal(r.body.target, OWN);
  assert.equal(t.writes[1], 'removed');
  assert.equal((await call(h, { method: 'DELETE', headers: KEY })).status, 405);
});

test('a change that cannot be stored or read back is said to have failed', async () => {
  fresh();
  const t = table();
  const h = admin.createHandler({ db: t.db, env: ENV });
  t.fail = new DbError(404, "Could not find the table 'public.bistro804_settings' in the schema cache", {});
  let r = await call(h, { method: 'POST', headers: KEY, body: { url: 'https://a.example/x' } });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'not_set_up'); assert.match(r.body.message, /Nothing was changed/);
  t.fail = new DbError(0, 'database timeout', null, 'timeout');
  r = await call(h, { method: 'POST', headers: KEY, body: { reset: true } });
  assert.equal(r.status, 503); assert.match(r.body.message, /Nothing was changed/);
  // stored, but the read-back did not answer
  fresh();
  const flaky = table();
  const realUpsert = flaky.db.upsert;
  flaky.db.upsert = async (...a) => { const out = await realUpsert(...a); flaky.fail = new DbError(0, 'timeout', null, 'timeout'); return out; };
  r = await call(admin.createHandler({ db: flaky.db, env: ENV }), { method: 'POST', headers: KEY, body: { url: 'https://a.example/x' } });
  assert.equal(r.status, 502); assert.equal(r.body.error, 'not_confirmed');
});

test('the setting lives in the cafe\'s own table, under the cafe\'s own access key', async () => {
  fresh();
  const asked = [];
  const env = { ...ENV, DB_ACCESS_KEY: 'tenant-key' };
  const fetchImpl = async (url, init) => { asked.push({ url: String(url), method: init.method, key: init.headers['x-tenant-key'] }); return { ok: true, status: 200, text: async () => '[]' }; };
  const db = createDb({ fetchImpl, env });
  await signup.currentTarget({ db, env, fresh: true });
  await signup.saveTarget('https://a.example/x', { db, env });
  await signup.clearTarget({ db, env });
  assert.deepEqual(asked.map((a) => `${a.method} ${a.url.replace('https://x.test/rest/v1', '').split('&')[0]}`), [
    'GET /bistro804_settings?key=eq.signup_url',
    'POST /bistro804_settings?on_conflict=key',
    'DELETE /bistro804_settings?key=eq.signup_url',
  ]);
  for (const a of asked) assert.equal(a.key, 'tenant-key');
  fresh();
});

test('/qr is in vercel.json, where the printed address is made to work', () => {
  const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.ok(v.rewrites.some((r) => r.source === '/qr' && r.destination === '/api/qr'));
  for (const f of ['011_settings.sql', '012_settings_orto.sql', '013_settings_bistro804.sql', '015_settings_karakcruiser.sql']) {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', f), 'utf8');
    assert.match(sql, /create table if not exists public\.(orto_|bistro804_|karakcruiser_)?settings/);
    assert.match(sql, /enable row level security/);
    assert.match(sql, /revoke all on public\.(orto_|bistro804_|karakcruiser_)?settings from anon, authenticated/);
  }
});

test('the operator page: light only, nothing from elsewhere, nothing kept, text never parsed as HTML', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'operator', 'index.html'), 'utf8');
  assert.match(page, /<meta name="color-scheme" content="light">/);
  assert.ok(!page.includes('prefers-color-scheme'));
  for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'localStorage', 'sessionStorage', 'document.cookie', 'eval(']) assert.ok(!page.includes(banned), banned);
  assert.ok(!/(src|href)="https?:/i.test(page), 'no file from another site');
  assert.ok(!/<script[^>]+src=/i.test(page), 'no script file at all');
  // plain characters only: no emoji, and nothing that needs a font the phone may not have
  assert.ok(/^[\x09\x0a\x20-\x7e]*$/.test(page), 'characters outside plain ASCII');
  assert.match(page, /x-admin-secret/);
});
