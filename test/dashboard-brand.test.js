'use strict';

// The owner's dashboard and the season timer on a second cafe: its own name,
// clock, reward and tables. Both were written for La Bottega alone; Orto and
// Bistro 804 took them on 6 Dec 2026 (Yunus: "Yes, put it on").

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const dauth = require('../lib/dashboard-auth');
const data = require('../lib/dashboard-data');
const { createDb } = require('../lib/db');
const { createHandler } = require('../api/dashboard');
const season = require('../api/cron/season');

const PIN = '48151623';
const BASE = { DASHBOARD_PIN: PIN, ADMIN_SECRET: 'admin', SUPABASE_URL: 'https://x.test', SUPABASE_SERVICE_KEY: 'public-key', DB_ACCESS_KEY: 'tenant-key' };

function call(handler, { method = 'GET', url = '/api/dashboard', body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'x-forwarded-for': '1.2.3.4' };
    if (cookie) headers.cookie = cookie;
    if (body) headers['content-type'] = 'application/json';
    const out = {};
    const res = {
      statusCode: 200,
      setHeader(k, v) { out[k.toLowerCase()] = v; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null, headers: out }); },
    };
    Promise.resolve(handler({ method, url, headers, body }, res)).catch(reject);
  });
}
async function signedIn(handler) {
  dauth._internals.reset();
  const r = await call(handler, { method: 'POST', body: { action: 'login', pin: PIN } });
  assert.equal(r.status, 200);
  return String(r.headers['set-cookie'] || '').split(';')[0];
}
const quiet = { getSeries: async () => [], getTotals: async () => ({ firstAt: null }) };

test('each cafe\'s dashboard carries its own name, clock and reward', async () => {
  const cafes = [[undefined, 'La Bottega Milanese', 'Europe/London', 9], ['orto', 'Orto', 'Asia/Dubai', 9], ['bistro804', 'Bistro 804', 'Europe/London', 10], ['karakcruiser', 'Karak Cruiser', 'Europe/London', 9]];
  for (const [key, name, tz, cost] of cafes) {
    const env = { ...BASE, ...(key ? { BRAND: key } : {}) };
    const h = createHandler({ env, db: { enabled: () => true }, loadMembers: async () => [], ...quiet });
    const s = await call(h, { url: '/api/dashboard?view=session' });
    assert.equal(s.body.name, name);
    assert.equal(s.body.tz, tz);
    const o = await call(h, { url: '/api/dashboard?view=overview', cookie: await signedIn(h) });
    assert.equal(o.status, 200);
    assert.equal(o.body.name, name);
    assert.equal(o.body.tz, tz);
    assert.equal(o.body.redeemCost, cost, `${name}: stamps for a free drink`);
  }
});

test('a cafe\'s customers are read from its own table with its own access key, and its copy is not another cafe\'s', async () => {
  function world(key) {
    const asked = [];
    const env = { ...BASE, BRAND: key };
    const fetchImpl = async (url, init) => { asked.push({ url: String(url), key: init.headers['x-tenant-key'], body: init.body }); return { ok: true, status: 200, text: async () => '[]' }; };
    return { asked, h: createHandler({ env, db: createDb({ fetchImpl, env }), ...quiet }) };
  }
  data.dropCache();
  const bistro = world('bistro804');
  assert.equal((await call(bistro.h, { url: '/api/dashboard?view=customers', cookie: await signedIn(bistro.h) })).status, 200);
  assert.ok(bistro.asked.length > 0);
  // Two things are read for the list: the customers, and what the scan history says about each of them
  // (their visits), which the cafe's own function counts on the cafe's own clock.
  const own = (a, p) => a.url.startsWith(`https://x.test/rest/v1/${p}members?`) || a.url === `https://x.test/rest/v1/rpc/${p}member_visits`;
  const visits = (w, p) => w.asked.filter((a) => a.url.endsWith(`/rpc/${p}member_visits`)).map((a) => JSON.parse(a.body));
  for (const a of bistro.asked) {
    assert.ok(own(a, 'bistro804_'), a.url);
    assert.equal(a.key, 'tenant-key');
  }
  assert.deepEqual(visits(bistro, 'bistro804_'), [{ tz: 'Europe/London' }]);
  // straight after, in the same process: Orto must not be handed Bistro's customers from the kept copy
  const orto = world('orto');
  assert.equal((await call(orto.h, { url: '/api/dashboard?view=customers', cookie: await signedIn(orto.h) })).status, 200);
  assert.ok(orto.asked.length > 0, 'Orto read its own table rather than the copy kept for Bistro');
  for (const a of orto.asked) assert.ok(own(a, 'orto_'), a.url);
  assert.deepEqual(visits(orto, 'orto_'), [{ tz: 'Asia/Dubai' }], 'a day at Orto is a day in Dubai');
  data.dropCache();
});

// members.js and pass.js read the brand once, at load, and lib/ledger.js reads
// the environment itself, so the whole path is proven in a process of its own.
test('BRAND=bistro804 in a fresh process: trends, history and a points change all stay in its own tables and on its own QR', () => {
  const script = `
    const asked = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = new URL(String(url));
      asked.push(u.pathname + ' ' + ((init.headers || {})['x-tenant-key'] || 'NO KEY'));
      const body = u.pathname.endsWith('scan_totals') ? [{ today: 0, total: 0, first_at: null, live_since: null }] : [];
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    const { createHandler } = require('./api/dashboard');
    const member = { id: '00000000-0000-4000-8000-000000000001', full_name: 'A B', points: 3, status: 'active', source: 'join', passkit_member_id: null, pass_serial: 'B804-AAAA' };
    const sent = [];
    const h = createHandler({
      getById: async () => member,
      scanner: (req, res) => { sent.push(req.body); res.statusCode = 200; res.end(JSON.stringify({ ok: true, points: 4 })); },
    });
    const call = (o) => new Promise((resolve) => {
      const headers = { 'x-forwarded-for': '1.1.1.1' };
      if (o.cookie) headers.cookie = o.cookie;
      if (o.body) headers['content-type'] = 'application/json';
      const out = {};
      const res = { statusCode: 200, setHeader(k, v) { out[k.toLowerCase()] = v; }, end(t) { resolve({ status: this.statusCode, body: t ? JSON.parse(t) : null, headers: out }); } };
      h({ method: o.method || 'GET', url: o.url || '/api/dashboard', headers, body: o.body }, res);
    });
    (async () => {
      const login = await call({ method: 'POST', body: { action: 'login', pin: process.env.DASHBOARD_PIN } });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const over = await call({ url: '/api/dashboard?view=overview', cookie });
      const hist = await call({ url: '/api/dashboard?view=history', cookie });
      const adj = await call({ method: 'POST', cookie, body: { action: 'adjust', id: member.id, delta: 1 } });
      const big = await call({ method: 'POST', cookie, body: { action: 'adjust', id: member.id, delta: 100 } });
      console.log(JSON.stringify({ name: login.body.name, over: over.status, cost: over.body.redeemCost, unavailable: over.body.eventsUnavailable, earlier: over.body.earlier, hist: hist.status, adj: adj.status, big: big.status, sent, asked: [...new Set(asked)].sort() }));
    })();
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    env: { PATH: process.env.PATH, BRAND: 'bistro804', ...BASE },
    encoding: 'utf8',
  }).trim().split('\n').pop());
  assert.equal(out.name, 'Bistro 804');
  assert.equal(out.over, 200);
  assert.equal(out.cost, 10);
  assert.equal(out.unavailable, false, 'the trends were read');
  assert.equal(out.earlier, false, 'nobody was brought over from an earlier card, so nothing is said about earlier data');
  assert.equal(out.hist, 200);
  assert.equal(out.adj, 200);
  assert.equal(out.big, 400, 'the till\'s limit on one change holds here too');
  assert.deepEqual(out.sent, [{ action: 'add_points', points: 1, request_id: out.sent[0].request_id, qr_data: 'B804:00000000-0000-4000-8000-000000000001' }]);
  assert.match(out.sent[0].request_id, /^dash-/);
  assert.deepEqual(out.asked, [
    '/rest/v1/bistro804_members tenant-key',
    '/rest/v1/bistro804_scan_events tenant-key',
    '/rest/v1/rpc/bistro804_member_visits tenant-key',
    '/rest/v1/rpc/bistro804_scan_series tenant-key',
    '/rest/v1/rpc/bistro804_scan_totals tenant-key',
  ]);
});

test('the season timer keeps the cafe\'s own clock', async () => {
  // 00:30 on 1 December in Dubai is still 20:30 on 30 November in London
  const now = new Date('2026-11-30T20:30:00Z');
  const seasons = [{ theme: 'christmas', from: '12-01', to: '12-31' }];
  assert.equal(season._internals.shopMidnight(now, 'Asia/Dubai').toISOString(), '2026-11-30T20:00:00.000Z');
  assert.deepEqual(season._internals.themeChange('auto', now, { timezone: 'Asia/Dubai', seasons }), { changed: true, theme: 'christmas', was: 'default' });
  assert.equal(season._internals.themeChange('auto', now, { timezone: 'Europe/London', seasons }).changed, false);

  // and a run for that cafe asks for the cards not changed since ITS midnight
  let since = null;
  const h = season.createHandler({
    env: { CRON_SECRET: 'cr0n', PASS_THEME: 'auto', BRAND: 'orto' },
    db: { enabled: () => true },
    now: () => now,
    staleCardHolders: async (s) => { since = s.toISOString(); return []; },
  });
  const res = { statusCode: 0, setHeader() {}, end(b) { this.body = b ? JSON.parse(b) : null; } };
  await h({ method: 'GET', url: '/api/cron/season', headers: { authorization: 'Bearer cr0n' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.changeDay, true);
  assert.equal(since, '2026-11-30T20:00:00.000Z');
});

test('every function that chooses a card\'s artwork is deployed with each cafe\'s files', () => {
  // lib/pass.js lists a cafe's themes from its folder. Without the folder in
  // the function the list is ['default'] alone, and the season timer would
  // never see a change day.
  const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  for (const fn of ['api/pass/*.js', 'api/wallet/v1/passes/*/*.js', 'api/u/*.js', 'api/cron/*.js']) {
    const files = String((v.functions[fn] || {}).includeFiles || '');
    assert.match(files, /brands/, fn);
    assert.match(files, /pass-template/, fn);
  }
});

test('every cafe with its own tables has its own member_visits, over those tables and on its own clock', () => {
  // lib/brand.js turns /rpc/member_visits into /rpc/<prefix>member_visits, so each cafe's database needs its copy
  // (016 is La Bottega's, unprefixed). Without it that cafe's customer list shows a dash for visits.
  const fs = require('node:fs');
  const path = require('node:path');
  const { BRANDS } = require('../lib/brand');
  const dir = path.join(__dirname, '..', 'supabase', 'migrations');
  const sql = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  assert.ok(Object.keys(BRANDS).length >= 3);
  for (const [key, b] of Object.entries(BRANDS)) {
    const p = b.dbPrefix;
    assert.ok(p, `${key} has a table prefix`);
    const m = new RegExp(`create or replace function public\\.${p}member_visits\\(tz text default '([^']+)'\\)([\\s\\S]*?)\\$\\$;`).exec(sql);
    assert.ok(m, `${key}: no ${p}member_visits in the migrations`);
    assert.equal(m[1], b.timezone, `${key}: its own clock is the default`);
    assert.ok(m[2].includes(`public.${p}members m`) && m[2].includes(`public.${p}scan_events e`), `${key}: reads its own tables`);
    assert.ok(!/public\.(members|scan_events)\b/.test(m[2]), `${key}: and nobody else's`);
    assert.ok(sql.includes(`grant execute on function public.${p}member_visits(text) to anon, service_role;`), `${key}: its site can call it`);
    assert.ok(sql.includes(`revoke all on function public.${p}member_visits(text) from public, authenticated;`), `${key}: and nobody signed in as anyone else`);
  }
});
