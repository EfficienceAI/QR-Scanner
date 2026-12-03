'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dauth = require('../lib/dashboard-auth');
const data = require('../lib/dashboard-data');
const { createHandler } = require('../api/dashboard');

const PIN = '48151623';
const ENV = { DASHBOARD_PIN: PIN, ADMIN_SECRET: 'admin', SUPABASE_URL: 'https://x.test', SUPABASE_SERVICE_KEY: 'k' };
const DAY = 86400000;

function call(handler, { method = 'GET', url = '/api/dashboard', body, cookie, ip = '1.2.3.4', type = 'application/json' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'x-forwarded-for': ip };
    if (cookie) headers.cookie = cookie;
    if (body) headers['content-type'] = type;
    const out = { headers: {} };
    const res = {
      statusCode: 200,
      setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null, headers: out.headers }); },
    };
    Promise.resolve(handler({ method, url, headers, body }, res)).catch(reject);
  });
}
const cookieOf = (r) => String(r.headers['set-cookie'] || '').split(';')[0];
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const now = Date.now();
const MEMBERS = [
  { id: uuid(1), full_name: 'Zara Khan', email: 'zara@example.com', phone: '+447700900111', points: 12, status: 'active', source: 'join', passkit_member_id: null, pass_serial: 'LBM-A', last_visit_at: new Date(now - 2 * DAY).toISOString(), created_at: new Date(now - 5 * DAY).toISOString() },
  { id: uuid(2), full_name: 'Marco Bianchi', email: 'marco@example.com', phone: null, points: 3, status: 'active', source: 'passkit-import', passkit_member_id: 'PK2', pass_serial: 'LBM-B', last_visit_at: new Date(now - 200 * DAY).toISOString(), created_at: new Date(now - 3 * DAY).toISOString() },
  { id: uuid(3), full_name: 'Amira Jones', email: null, phone: '+447700900333', points: 0, status: 'active', source: 'join', passkit_member_id: null, pass_serial: 'LBM-C', last_visit_at: null, created_at: new Date(now - 45 * DAY).toISOString() },
];
function handlerWith(extra = {}) {
  return createHandler({
    env: ENV,
    db: { enabled: () => true },
    loadMembers: async () => MEMBERS,
    getById: async (id) => MEMBERS.find((m) => m.id === id) || null,
    getSeries: async () => [],
    getTotals: async () => ({ firstAt: null }),
    listMemberEvents: async () => [],
    rest: async () => [],
    registrationsForSerial: async () => [],
    ...extra,
  });
}
async function signedIn(handler) {
  dauth._internals.reset();
  const r = await call(handler, { method: 'POST', body: { action: 'login', pin: PIN } });
  assert.equal(r.status, 200);
  return cookieOf(r);
}

test('the dashboard is off without a PIN of eight characters or more', async () => {
  for (const pin of [undefined, '', '1234567']) {
    const h = createHandler({ env: { ...ENV, DASHBOARD_PIN: pin }, db: { enabled: () => true } });
    assert.equal((await call(h, { url: '/api/dashboard?view=session' })).body.on, false);
    assert.equal((await call(h, { method: 'POST', body: { action: 'login', pin: pin || 'x' } })).status, 503);
    assert.equal((await call(h, { url: '/api/dashboard?view=customers' })).status, 503);
  }
});

test('nothing is readable or changeable without the session cookie', async () => {
  const h = handlerWith({ scanner: () => { throw new Error('must not be reached'); } });
  for (const url of ['?view=overview', '?view=customers', '?view=history', `?view=customer&id=${uuid(1)}`]) {
    const r = await call(h, { url: '/api/dashboard' + url });
    assert.equal(r.status, 401, url);
    assert.equal(r.body.error, 'signed_out');
  }
  assert.equal((await call(h, { method: 'POST', body: { action: 'adjust', id: uuid(1), delta: 1 } })).status, 401);
  // a cookie that was not signed by us, and one whose time has passed
  const forged = `${dauth.COOKIE}=${now + DAY}.${'a'.repeat(43)}`;
  assert.equal((await call(h, { url: '/api/dashboard?view=customers', cookie: forged })).status, 401);
  const old = now - 1000;
  assert.equal((await call(h, { url: '/api/dashboard?view=customers', cookie: `${dauth.COOKIE}=${old}.${dauth._internals.sign(old, ENV)}` })).status, 401);
});

test('the right PIN signs in with a cookie held to the API; another PIN would not accept it', async () => {
  const h = handlerWith();
  dauth._internals.reset();
  const r = await call(h, { method: 'POST', body: { action: 'login', pin: PIN } });
  const set = String(r.headers['set-cookie']);
  for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/api/dashboard']) assert.ok(set.includes(part), part);
  assert.equal((await call(h, { url: '/api/dashboard?view=customers', cookie: cookieOf(r) })).status, 200);
  const other = createHandler({ env: { ...ENV, DASHBOARD_PIN: '99999999' }, db: { enabled: () => true }, loadMembers: async () => MEMBERS });
  assert.equal((await call(other, { url: '/api/dashboard?view=customers', cookie: cookieOf(r) })).status, 401);
  // a form post from another site cannot be JSON
  assert.equal((await call(h, { method: 'POST', body: 'action=adjust', type: 'application/x-www-form-urlencoded', cookie: cookieOf(r) })).status, 415);
});

test('wrong PINs are braked per client, and then for everyone', async () => {
  const h = handlerWith();
  dauth._internals.reset();
  for (let i = 0; i < dauth._internals.MAX_PER_CLIENT; i += 1) {
    assert.equal((await call(h, { method: 'POST', body: { action: 'login', pin: '00000000' }, ip: '9.9.9.9' })).status, 401);
  }
  // the right PIN from the braked address is refused too; another address still gets in
  assert.equal((await call(h, { method: 'POST', body: { action: 'login', pin: PIN }, ip: '9.9.9.9' })).status, 429);
  assert.equal((await call(h, { method: 'POST', body: { action: 'login', pin: PIN }, ip: '8.8.8.8' })).status, 200);
  dauth._internals.reset();
  for (let i = 0; i < dauth._internals.MAX_ALL; i += 1) await call(h, { method: 'POST', body: { action: 'login', pin: '00000000' }, ip: `10.0.0.${i}` });
  assert.equal((await call(h, { method: 'POST', body: { action: 'login', pin: PIN }, ip: '7.7.7.7' })).status, 429);
  dauth._internals.reset();
});

test('a points change goes through the scanner, by the card the customer carries', async () => {
  const sent = [];
  const scanner = async (req, res) => { sent.push(req.body); res.statusCode = 200; res.end(JSON.stringify({ ok: true, points: 7 })); };
  // PassKit keys present: the imported customer is changed on their PassKit card, the sign-up customer on ours
  const PK = { ...ENV, PASSKIT_API_KEY: 'k', PASSKIT_API_SECRET: 's' };
  const h = handlerWith({ env: PK, scanner });
  const cookie = await signedIn(h);
  let r = await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: uuid(2), delta: 2 } });
  assert.deepEqual([r.status, r.body.points], [200, 7]);
  assert.deepEqual([sent[0].action, sent[0].qr_data, sent[0].points], ['add_points', 'PK2', 2]);
  assert.match(sent[0].request_id, /^dash-[0-9a-f-]{36}$/);
  r = await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: uuid(1), delta: -3 } });
  assert.deepEqual([sent[1].action, sent[1].qr_data, sent[1].points], ['remove_points', `LBM:${uuid(1)}`, 3]);

  // no PassKit keys (a cafe that never had PassKit): always our own card
  sent.length = 0;
  const h2 = handlerWith({ scanner });
  await call(h2, { method: 'POST', cookie: await signedIn(h2), body: { action: 'adjust', id: uuid(2), delta: 1 } });
  assert.equal(sent[0].qr_data, `LBM:${uuid(2)}`);

  // an imported customer who now has one of OUR cards on a phone: ours is their balance, PassKit only a copy.
  // The PassKit path would set our row to whatever PassKit holds.
  for (const extra of [{ registrationsForSerial: async (serial) => (serial === 'LBM-B' ? [{ push_token: 't' }] : []) }, { getById: async () => ({ ...MEMBERS[1], gwallet_object_id: 'issuer.obj' }) }]) {
    sent.length = 0;
    const h3 = handlerWith({ env: PK, scanner, ...extra });
    await call(h3, { method: 'POST', cookie: await signedIn(h3), body: { action: 'adjust', id: uuid(2), delta: 1 } });
    assert.deepEqual(sent.map((b) => b.qr_data), [`LBM:${uuid(2)}`]);
  }
});

test('the reply waits for the work the scanner does after its own reply, but not for ever', async () => {
  let landed = false;
  const scanner = (req, res) => {
    res.statusCode = 200; res.end(JSON.stringify({ ok: true, points: 1 }));
    return new Promise((r) => setTimeout(() => { landed = true; r(); }, 30)); // the history row, the mirror, the push
  };
  const h = handlerWith({ scanner });
  const r = await call(h, { method: 'POST', cookie: await signedIn(h), body: { action: 'adjust', id: uuid(1), delta: 1 } });
  assert.deepEqual([r.status, landed], [200, true], 'the change is in the history before the page reads it back');
  const { settledOrTimeout } = require('../api/dashboard')._internals;
  const t0 = Date.now();
  await settledOrTimeout(new Promise(() => {}), 40);
  assert.ok(Date.now() - t0 < 1000, 'a stalled history write cannot hold the reply');
  // work that fails after the reply must not fail the change that was made
  const h4 = handlerWith({ scanner: (req, res) => { res.statusCode = 200; res.end(JSON.stringify({ ok: true, points: 2 })); return Promise.reject(new Error('ledger down')); } });
  assert.equal((await call(h4, { method: 'POST', cookie: await signedIn(h4), body: { action: 'adjust', id: uuid(1), delta: 1 } })).status, 200);
});

test('a card taken out of PassKit is changed on our own records, and PassKit is never asked', async () => {
  // The PassKit path ends in the mirror, an absolute set from PassKit's answer;
  // for a retired card that answer is nothing, or a figure our stamps have passed.
  const sent = [];
  const scanner = async (req, res) => { sent.push(req.body.qr_data); res.statusCode = 200; res.end(JSON.stringify({ ok: true, points: 4 })); };
  const retired = { ...MEMBERS[1], passkit_retired_at: '2026-12-01T00:00:00Z' };
  const h = handlerWith({ env: { ...ENV, PASSKIT_API_KEY: 'k', PASSKIT_API_SECRET: 's' }, scanner, getById: async () => retired });
  const r = await call(h, { method: 'POST', cookie: await signedIn(h), body: { action: 'adjust', id: uuid(2), delta: 1 } });
  assert.deepEqual([r.status, r.body.points, sent], [200, 4, [`LBM:${uuid(2)}`]]);
});

// --- the real scanner behind the dashboard -----------------------------------
// Every other test here hands the dashboard a stand-in scanner. These leave it
// out, so api/loyalty.js and lib/native-scan.js run for real behind
// callScanner's fake `res`, with only fetch stubbed (PostgREST and PassKit) as
// in test/loyalty-native.test.js. A change to the scanner that the in-process
// call cannot follow breaks every dashboard points change and nothing at the
// till; this is where that shows.
const REAL_PK = '16dm9KIQ7haLWTVgchJPHI';
function realScannerWorld({ ours, theirs = null, linked = true, retired = false }) {
  Object.assign(process.env, { PASSKIT_API_KEY: 'k', PASSKIT_API_SECRET: 's', SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_KEY: 'service' });
  const member = {
    id: uuid(7), full_name: 'Real Chain', points: ours, status: 'active', source: linked ? 'passkit-import' : 'join',
    pass_serial: linked ? REAL_PK : 'LBM-REAL000007', passkit_member_id: linked ? REAL_PK : null,
    passkit_retired_at: retired ? '2026-12-01T00:00:00Z' : null, created_at: '2026-10-09T15:12:36Z',
  };
  const pk = theirs === null ? null : { id: REAL_PK, programId: 'P', points: theirs, person: { forename: 'Real' } };
  const ledger = []; const passkitCalls = [];
  const json = (status, b) => ({ ok: status < 400, status, text: async () => (typeof b === 'string' ? b : JSON.stringify(b)) });
  global.fetch = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl)); const p = url.pathname; const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    if (p === '/rest/v1/members' && method === 'GET') {
      const q = url.searchParams;
      const hit = q.get('id') === `eq.${member.id}` || (member.passkit_member_id && q.get('passkit_member_id') === `eq.${member.passkit_member_id}`);
      return json(200, hit ? [{ ...member }] : []);
    }
    if (p === '/rest/v1/members' && method === 'PATCH') { Object.assign(member, body); return json(200, [{ ...member }]); }
    if (p === '/rest/v1/rpc/adjust_member_points') { member.points += body.p_delta; return json(200, [{ points: member.points }]); }
    if (p === '/rest/v1/scan_events') { if (method === 'POST') ledger.push(...[].concat(body)); return method === 'GET' ? json(200, []) : json(201, ''); }
    if (p === '/rest/v1/pass_registrations') return json(200, []);
    if (p.startsWith('/members/')) {
      passkitCalls.push(`${method} ${p.replace(REAL_PK, ':id')}`);
      if (!pk) return json(404, { message: 'no member record found' });
      if (p.startsWith('/members/member/id/')) return json(200, pk);
      if (p === '/members/member/points/earn') { pk.points += body.points; return json(200, { id: pk.id, points: pk.points }); }
      if (p === '/members/member/points/burn') { pk.points -= body.points; return json(200, { id: pk.id, points: pk.points }); }
    }
    return json(404, { message: 'no route ' + p });
  };
  const h = createHandler({
    env: { ...ENV, PASSKIT_API_KEY: 'k', PASSKIT_API_SECRET: 's' },
    db: { enabled: () => true },
    getById: async (id) => (id === member.id ? { ...member } : null),
    registrationsForSerial: async () => [],
  });
  const adjust = async (delta) => call(h, { method: 'POST', cookie: await signedIn(h), body: { action: 'adjust', id: member.id, delta } });
  return { member, pk, ledger, passkitCalls, adjust };
}

test('the real scanner: a change on our own card lands on our row, as one dashboard row in the history', async () => {
  const w = realScannerWorld({ ours: 3, linked: false });
  const r = await w.adjust(2);
  assert.deepEqual([r.status, r.body.points, w.member.points], [200, 5, 5]);
  assert.deepEqual(w.passkitCalls, []);
  assert.deepEqual(w.ledger.map((x) => [x.action, x.member_id, x.points]), [['add', w.member.id, 2]]);
  assert.match(w.ledger[0].external_id, /^scan:dash-/, 'the request id is what marks it as a dashboard change');
  assert.equal(data.origin(w.ledger[0]), 'dashboard');
});

test('the real scanner: a PassKit card is changed in PassKit and our copy follows', async () => {
  const w = realScannerWorld({ ours: 4, theirs: 5 });
  let r = await w.adjust(1);
  assert.deepEqual([r.status, r.body.points, w.pk.points, w.member.points], [200, 6, 6, 6], 'PassKit answered, and the mirror set our row to it');
  r = await w.adjust(-2);
  assert.deepEqual([r.status, r.body.points, w.pk.points, w.member.points], [200, 4, 4, 4]);
  assert.deepEqual(w.passkitCalls, ['PUT /members/member/points/earn', 'GET /members/member/id/:id', 'PUT /members/member/points/burn']);
  assert.deepEqual(w.ledger.map((x) => [x.action, x.member_id]), [['add', REAL_PK], ['remove', REAL_PK]]);
});

test('the real scanner: a retired card keeps our balance though PassKit still answers with less, and PassKit is not asked', async () => {
  // H1 end to end: this was 12 -> 6, PassKit's stale figure written over ours.
  const w = realScannerWorld({ ours: 12, theirs: 5, retired: true });
  const r = await w.adjust(1);
  assert.deepEqual([r.status, r.body.points, w.member.points, w.pk.points], [200, 13, 13, 5]);
  assert.deepEqual(w.passkitCalls, [], 'no change and no write-back for a card that is out of PassKit');
});

test('the real scanner: a customer PassKit no longer knows is changed on our row, by the scanner itself', async () => {
  const w = realScannerWorld({ ours: 12, theirs: null });
  const r = await w.adjust(1);
  assert.deepEqual([r.status, r.body.points, w.member.points], [200, 13, 13]);
  // The scanner's earn, refused with a 404; then the write-back, which still
  // follows an unmarked row's PassKit id and fails quietly after the reply.
  // No third call: the dashboard does not try again on its own.
  assert.deepEqual(w.passkitCalls, ['PUT /members/member/points/earn', 'PUT /members/member/points/earn']);
  assert.deepEqual(w.ledger.map((x) => [x.action, x.member_id]), [['add', w.member.id]]);
});

test('a refused change says why in plain words, and never repeats a supplier error', async () => {
  let reply = { status: 409, body: { ok: false, error: 'insufficient_points', message: 'Customer has 3 points, cannot remove 5.', points: 3 } };
  const scanner = async (req, res) => { res.statusCode = reply.status; res.end(JSON.stringify(reply.body)); };
  const h = handlerWith({ scanner });
  const cookie = await signedIn(h);
  let r = await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: uuid(1), delta: -5 } });
  assert.deepEqual([r.status, r.body.points], [409, 3]);
  assert.match(r.body.message, /cannot remove 5/);
  reply = { status: 502, body: { ok: false, error: 'passkit_auth', message: 'PassKit rejected our credentials. Check PASSKIT_API_KEY / PASSKIT_API_SECRET.' } };
  r = await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: uuid(1), delta: 1 } });
  assert.equal(r.status, 502);
  assert.doesNotMatch(r.body.message, /PassKit|API_KEY/);
  reply = { status: 403, body: { ok: false, error: 'member_inactive', message: 'This pass has been deactivated.' } };
  assert.match((await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: uuid(1), delta: 1 } })).body.message, /deactivated/);
  // not a whole number between 1 and 99 either way: refused here, and the scanner is never asked
  reply = { status: 500, body: { ok: false } };
  for (const delta of [0, 100, -100, 'x', 1.5, '1.5', '', null, true, [2], undefined]) {
    const bad = await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: uuid(1), delta } });
    assert.deepEqual([bad.status, bad.body.error], [400, 'invalid_points'], JSON.stringify(delta));
  }
  assert.equal((await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: 'not-an-id', delta: 1 } })).status, 400);
  assert.equal((await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: uuid(99), delta: 1 } })).status, 404);
});

test('the limit on one change is the scanner\'s own setting, and the page is told it', async () => {
  // A copy of 99 here offered a cafe that had lowered LOYALTY_MAX_POINTS_PER_SCAN
  // a number the scanner would then refuse.
  const sent = [];
  const scanner = async (req, res) => { sent.push(req.body.points); res.statusCode = 200; res.end(JSON.stringify({ ok: true, points: 9 })); };
  const h = handlerWith({ env: { ...ENV, LOYALTY_MAX_POINTS_PER_SCAN: '5' }, scanner });
  const cookie = await signedIn(h);
  const view = await call(h, { url: `/api/dashboard?view=customer&id=${uuid(1)}`, cookie });
  assert.equal(view.body.maxDelta, 5);
  assert.equal((await call(h, { url: '/api/dashboard?view=customers', cookie })).body.maxDelta, 5);
  const over = await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: uuid(1), delta: 6 } });
  assert.deepEqual([over.status, over.body.error], [400, 'invalid_points']);
  assert.match(over.body.message, /between 1 and 5\./);
  assert.equal((await call(h, { method: 'POST', cookie, body: { action: 'adjust', id: uuid(1), delta: -5 } })).status, 200);
  assert.deepEqual(sent, [5], 'only the change within the limit reached the scanner');
  const plain = handlerWith();
  assert.equal((await call(plain, { url: `/api/dashboard?view=customer&id=${uuid(1)}`, cookie: await signedIn(plain) })).body.maxDelta, 99, 'the scanner\'s default when nothing is set');
});

test('customers: search, the four lists, sorting, and no secrets in a row', () => {
  const list = (o) => data.listCustomers(MEMBERS, { now, ...o });
  assert.deepEqual(list({}).rows.map((r) => r.name), ['Amira Jones', 'Marco Bianchi', 'Zara Khan']);
  assert.deepEqual(list({ q: 'ZARA' }).rows.map((r) => r.name), ['Zara Khan']);
  assert.deepEqual(list({ q: 'marco@' }).rows.map((r) => r.name), ['Marco Bianchi']);
  assert.deepEqual(list({ q: '07700 900333' }).rows.map((r) => r.name), ['Amira Jones']);
  assert.deepEqual(list({ filter: 'new' }).rows.map((r) => r.name), ['Zara Khan'], 'a customer moved from the old cards is not a new sign-up');
  assert.deepEqual(list({ filter: 'ready', redeemCost: 9 }).rows.map((r) => r.name), ['Zara Khan']);
  assert.deepEqual(list({ filter: 'ready', redeemCost: 3 }).rows.map((r) => r.name), ['Marco Bianchi', 'Zara Khan']);
  assert.deepEqual(list({ filter: 'quiet' }).rows.map((r) => r.name), ['Amira Jones', 'Marco Bianchi']);
  assert.deepEqual(list({ sort: 'points' }).rows.map((r) => r.points), [12, 3, 0]);
  assert.deepEqual(list({ sort: 'joined', dir: 'desc' }).rows.map((r) => r.name), ['Zara Khan', 'Amira Jones', 'Marco Bianchi']);
  const page = list({ size: 2, page: 2 });
  assert.deepEqual([page.total, page.rows.length], [3, 1]);
  const row = list({ q: 'marco' }).rows[0];
  assert.deepEqual(Object.keys(row).sort(), ['active', 'email', 'id', 'imported', 'joined', 'lastVisit', 'name', 'phone', 'points']);
  assert.equal(row.joined, null, 'an import date is not offered as the day they joined');
  assert.ok(!data._internals.COLUMNS.includes('token'), 'the pass tokens are never read');
  assert.deepEqual(data.standing(MEMBERS, { redeemCost: 9, now }), { customers: 3, pointsHeld: 15, rewardReady: 1, visited30: 1 });
});

test('overview: this period against the one before, on the shop clock', async () => {
  const at = new Date('2026-12-02T14:00:00Z');
  const rows = [
    { source: 'join', created_at: '2026-12-02T00:30:00Z' },            // today
    { source: 'join', created_at: '2026-11-27T10:00:00Z' },            // inside the 7 days
    { source: 'join', created_at: '2026-11-22T10:00:00Z' },            // the 7 days before
    { source: 'join', created_at: '2026-10-09T10:00:00Z' },            // the first sign-up there is
    { source: 'passkit-import', created_at: '2026-12-01T10:00:00Z' },  // not a sign-up
  ];
  const getTotals = async () => ({ firstAt: '2026-07-14T08:30:00Z' });
  const asked = [];
  const getSeries = async (bucket, from, to) => {
    asked.push([bucket, from, to]);
    return [{ bucket_start: '2026-12-01T00:00:00Z', scans: 9, redeems: 2, points_stamped: 11 }, { bucket_start: '2026-11-20T00:00:00Z', scans: 1, redeems: 1, points_stamped: 4 }];
  };
  const o = await data.overview(rows, { range: '7d', tz: 'Europe/London', now: at, getSeries, getTotals });
  assert.deepEqual(asked[0], ['day', '2026-11-19T00:00:00.000Z', '2026-12-03T00:00:00.000Z']);
  assert.equal(o.buckets.length, 7);
  assert.deepEqual([o.buckets[0].key, o.buckets[6].key], ['2026-11-26', '2026-12-02']);
  assert.deepEqual(o.totals, { signups: 2, stamps: 11, redeems: 2, scans: 9 });
  assert.deepEqual(o.previous, { signups: 1, stamps: 4, redeems: 1, scans: 1 });
  // the scan history is down: the sign-ups still come back, and the page is told
  const down = await data.overview(rows, { range: '7d', tz: 'Europe/London', now: at, getSeries: async () => { throw new Error('down'); }, getTotals });
  assert.deepEqual([down.eventsUnavailable, down.totals.signups], [true, 2]);
});

test('overview: no figure is compared with a period the records do not reach back to', async () => {
  // Yunus, 3 Dec 2026: "only also make it the past few month. And say the data from before isn't able to be added yet."
  // La Bottega's dates: the scan history starts 14 Jul 2026, the sign-up page's first customer is 9 Oct 2026.
  const at = new Date('2026-12-03T12:00:00Z');
  const rows = [
    { source: 'join', created_at: '2026-10-09T10:00:00Z' },
    { source: 'join', created_at: '2026-11-20T10:00:00Z' },
    { source: 'passkit-import', created_at: '2026-10-15T11:00:00Z' },
  ];
  const getTotals = async () => ({ firstAt: '2026-07-14T08:30:00Z' });
  const getSeries = async () => [{ bucket_start: '2026-11-25T00:00:00Z', scans: 3, redeems: 1, points_stamped: 5 }, { bucket_start: '2026-10-20T00:00:00Z', scans: 2, redeems: 1, points_stamped: 7 }];
  const run = (range, extra = {}) => data.overview(rows, { range, tz: 'Europe/London', now: at, getSeries, getTotals, ...extra });

  // 30 days: the period before starts 5 Oct. The scan history was running then; the sign-up page was not (9 Oct).
  const month = await run('30d');
  assert.deepEqual(month.previous, { signups: null, stamps: 7, redeems: 1, scans: 2 });
  assert.deepEqual(month.since, { events: '2026-07-14T08:30:00.000Z', signups: '2026-10-09T10:00:00.000Z' });
  assert.equal(month.earlier, true, 'some customers came from an earlier card, so there is older history that is not here');
  // 90 days: the period before starts in June, ahead of everything we hold. null, never 0: "none before" would be untrue.
  const quarter = await run('90d');
  assert.deepEqual(quarter.previous, { signups: null, stamps: null, redeems: null, scans: null });
  assert.deepEqual(quarter.totals, { signups: 2, stamps: 12, redeems: 2, scans: 5 });

  // by month: from the month the records begin to this one, and nothing before it to compare with
  const byMonth = await run('months');
  assert.deepEqual([byMonth.range, byMonth.bucket, byMonth.months], ['months', 'month', 6]);
  assert.deepEqual(byMonth.buckets.map((b) => b.key), ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
  assert.deepEqual(byMonth.previous, { signups: null, stamps: null, redeems: null, scans: null });
  assert.deepEqual(byMonth.totals, { signups: 2, stamps: 12, redeems: 2, scans: 5 });
  assert.equal((await run('12m')).range, 'months', 'the old name still answers, with the months there are');
  assert.equal(month.months, 6, 'every range says how long the by-month view is, for the button');

  // more than a year of records: twelve months, no further
  const old = await run('months', { getTotals: async () => ({ firstAt: '2024-03-01T09:00:00Z' }) });
  assert.deepEqual([old.months, old.buckets.length, old.buckets[0].key], [12, 12, '2026-01']);
  // a cafe with no earlier card and nothing recorded yet: one month, no claim about earlier data
  const fresh = await data.overview([], { range: 'months', tz: 'Europe/London', now: at, getSeries: async () => [], getTotals: async () => ({ firstAt: null }) });
  assert.deepEqual([fresh.months, fresh.buckets.length, fresh.earlier, fresh.since], [1, 1, false, { events: null, signups: null }]);
  // the date the history starts cannot be read: no comparison is claimed for stamps, and nothing throws
  const blind = await run('30d', { getTotals: async () => { throw new Error('ledger down'); } });
  assert.deepEqual([blind.since.events, blind.previous.stamps, blind.totals.stamps], [null, null, 5]);
  // a stub's answer is never kept for the next caller (only the real ledger call is)
  assert.equal((await run('30d', { getTotals: async () => ({ firstAt: '2026-01-01T00:00:00Z' }) })).since.events, '2026-01-01T00:00:00.000Z');
  assert.equal((await run('30d')).since.events, '2026-07-14T08:30:00.000Z');
});

test('the overview tells the page how many months there are and where the records begin', async () => {
  const h = handlerWith({ getTotals: async () => ({ firstAt: new Date(Date.now() - 100 * DAY).toISOString() }) });
  const r = await call(h, { url: '/api/dashboard?view=overview&range=months', cookie: await signedIn(h) });
  assert.equal(r.status, 200);
  assert.equal(r.body.range, 'months');
  assert.ok(r.body.months >= 4 && r.body.months <= 5, String(r.body.months));
  assert.equal(r.body.buckets.length, r.body.months);
  assert.equal(r.body.earlier, true);          // Marco came from the earlier card
  assert.ok(r.body.since.events && r.body.since.signups);
  assert.deepEqual(r.body.previous, { signups: null, stamps: null, redeems: null, scans: null });
});

test('history: names by either id, where a change was made, lookups never listed', async () => {
  const asked = [];
  const rest = async (p) => {
    asked.push(p);
    return [
      { id: 5, action: 'remove', points: 2, member_id: uuid(1), occurred_at: '2026-12-02T10:00:00Z', source: 'scanner', external_id: 'scan:dash-abc' },
      { id: 4, action: 'add', points: 1, member_id: 'PK2', occurred_at: '2026-12-01T10:00:00Z', source: 'scanner', external_id: 'scan:xyz' },
      { id: 3, action: 'redeem', points: 9, member_id: 'GONE', occurred_at: '2026-08-01T10:00:00Z', source: 'passkit-backfill', external_id: 'ev1' },
    ];
  };
  const h = await data.history(MEMBERS, { type: 'all', size: 2, rest });
  assert.ok(asked[0].includes(encodeURIComponent('(add,remove,redeem)')) && !asked[0].includes('lookup'));
  assert.ok(asked[0].includes('limit=3') && asked[0].includes('offset=0'));
  assert.deepEqual([h.more, h.rows.length], [true, 2]);
  assert.deepEqual(h.rows.map((r) => [r.customer && r.customer.name, r.origin]), [['Zara Khan', 'dashboard'], ['Marco Bianchi', 'till']]);
  assert.equal(data.origin({ source: 'passkit-backfill', external_id: 'ev1' }), 'old');
  const none = await data.history(MEMBERS, { type: 'nonsense; drop', page: 3, size: 10, rest });
  assert.equal(none.type, 'all');
  assert.ok(asked[1].includes('offset=20'));
});

test('history: an amount the old system did not give us is null, not 0, in both lists', async () => {
  // The backfill stores an unparseable note as points null. Number(null) || 0
  // put "Stamp added +0" and "Free drink redeemed -0" in front of the owner.
  const rows = [
    { id: 2, action: 'add', points: null, member_id: 'PK2', occurred_at: '2026-08-02T10:00:00Z', source: 'passkit-backfill', external_id: 'ev2' },
    { id: 1, action: 'redeem', points: 9, member_id: 'PK2', occurred_at: '2026-08-01T10:00:00Z', source: 'passkit-backfill', external_id: 'ev1' },
  ];
  const h = await data.history(MEMBERS, { rest: async () => rows });
  assert.deepEqual(h.rows.map((r) => [r.action, r.points, r.origin]), [['add', null, 'old'], ['redeem', 9, 'old']]);
  const mine = await data.customerHistory(MEMBERS[1], { listMemberEvents: async () => [{ action: 'redeem', points: null, occurred_at: '2026-08-02T10:00:00Z' }, { action: 'add', points: 0, occurred_at: '2026-08-01T10:00:00Z' }] });
  assert.deepEqual(mine.map((r) => r.points), [null, 0], 'a real 0 is still a 0');
});

test('the page: text only ever through textContent, SVG icons, no outside scripts', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard', 'index.html'), 'utf8');
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(html), 'customer names and emails must never be parsed as HTML');
  assert.ok(!/<script[^>]+src=|<link[^>]+href=["']https?:/.test(html), 'no CDN');
  assert.ok(!/\p{Extended_Pictographic}/u.test(html), 'icons are SVG, never emoji');
  assert.ok(html.includes('noindex'));
  // light only (Yunus, 3 Dec 2026): the page must not follow the device's dark setting
  assert.ok(!/prefers-color-scheme/.test(html), 'no dark theme');
  assert.ok(html.includes('<meta name="color-scheme" content="light">'));
  // and it says, in these words, that what came before the records cannot be added yet
  assert.ok(html.includes("Data from before then can't be added yet."));
  assert.ok(!html.includes('12 months'), 'no fixed year view: by month runs from where the records begin');
  assert.ok(!/\b99\b/.test(html), 'the per-change limit comes from the server (maxDelta), not a number in the page');
  const scanner = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(scanner.includes('href="/dashboard/"'), 'the scanner links to the dashboard and nothing more');
});
