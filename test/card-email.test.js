'use strict';

// The email that takes people to a card they signed up for and never got, and
// the look every email from a cafe has. 21 Dec 2026, Bistro 804: 63 people.

const test = require('node:test');
const assert = require('node:assert/strict');

const cards = require('../lib/card-email');
const recovery = require('../lib/recovery');
const { render, look } = require('../lib/email-look');
const auth = require('../lib/auth');
const { DbError } = require('../lib/db');
const endpoint = require('../api/admin/card-email');

const SITE = 'https://bistro804-loyalty.vercel.app';
const google = { GOOGLE_WALLET_ISSUER_ID: '1', GOOGLE_WALLET_SA_JSON_B64: Buffer.from(JSON.stringify({ client_email: 'a@b', private_key: 'k' })).toString('base64') };
const ENV = { BRAND: 'bistro804', PUBLIC_BASE_URL: SITE + '/', ADMIN_SECRET: 's3cret', RESEND_API_KEY: 'key', RESEND_FROM: 'Bistro Loyalty <loyalty@example.com>', ...google };
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.parse('2026-12-21T21:00:00Z');

function person(n, extra = {}) {
  return { id: uuid(n), full_name: `Person${n} Test`, email: `p${n}@example.com`, points: 0, status: 'active', source: 'join', passkit_member_id: null, pass_serial: `B804-P${n}`,
    download_token: `token-of-person-${n}-long-enough`, last_visit_at: null, gwallet_object_id: null, created_at: new Date(Date.parse('2026-12-21T17:00:00Z') + n * 1000).toISOString(), ...extra };
}

/** Three tables that answer the way PostgREST does, strict about any question they do not know. */
function world(people, { registrations = [], resend } = {}) {
  const t = { members: people.map((p) => ({ ...p })), pass_registrations: registrations.map((s) => ({ pass_serial: s })), settings: [] };
  const sent = [];
  const where = (query) => {
    const tests = [];
    for (const part of String(query).split('&')) {
      const at = part.indexOf('='), k = part.slice(0, at), v = decodeURIComponent(part.slice(at + 1));
      if (['select', 'order', 'limit'].includes(k)) continue;
      let m;
      if (v === 'is.null') tests.push((r) => r[k] == null);
      else if (v === 'not.is.null') tests.push((r) => r[k] != null);
      else if ((m = /^eq\.(.*)$/.exec(v))) tests.push((r) => String(r[k]) === m[1]);
      else if ((m = /^lt\.(.*)$/.exec(v))) tests.push((r) => Date.parse(r[k]) < Date.parse(m[1]));
      else if ((m = /^in\.\((.*)\)$/.exec(v))) { const set = m[1].split(',').map((s) => s.replace(/^"|"$/g, '')); tests.push((r) => set.includes(String(r[k]))); }
      else throw new Error(`the stand-in does not know ${part}`);
    }
    return (r) => tests.every((f) => f(r));
  };
  const db = {
    enabled: () => true,
    select: async (name, q) => t[name].filter(where(q)).map((r) => ({ ...r })),
    selectOne: async (name, q) => { const r = t[name].find(where(q)); return r ? { ...r } : null; },
    insert: async (name, row) => {
      if (name === 'settings' && t.settings.some((r) => r.key === row.key)) throw new DbError(409, 'duplicate key value violates unique constraint', null);
      t[name].push({ ...row }); return row;
    },
    update: async (name, q, patch) => { const hit = t[name].filter(where(q)); hit.forEach((r) => Object.assign(r, patch)); return hit; },
    remove: async (name, q) => { const f = where(q); t[name] = t[name].filter((r) => !f(r)); },
  };
  const fetchImpl = async (url, init) => {
    const mail = { ...JSON.parse(init.body), headers: init.headers };
    const say = resend ? resend(mail, sent.length) : { status: 200 };
    if (say === 'silence') throw new Error('socket hang up');
    if (say.status < 300) sent.push(mail);
    return { ok: say.status < 300, status: say.status, text: async () => (say.status < 300 ? `{"id":"re_${sent.length}"}` : '{"message":"no"}') };
  };
  return { t, db, sent, deps: { db, env: ENV, fetchImpl, sleep: async () => {}, now: () => NOW } };
}
const to = (w) => w.sent.map((m) => m.to[0]);

test('it goes to people whose card is on no phone, and to nobody else', async () => {
  const w = world([
    person(1), person(2, { gwallet_object_id: '1.bistro.x' }), person(3, { points: 1 }), person(4, { last_visit_at: '2026-12-21T18:00:00Z' }), person(5, { source: 'import', passkit_member_id: 'M1' }),
    person(6, { status: 'deleted' }), person(7, { email: null }), person(8), person(9), person(10, { created_at: '2026-12-21T20:30:00Z' }),
  ], { registrations: ['B804-P8'] });
  assert.deepEqual((await cards.waiting({}, { db: w.db })).map((m) => m.id), [uuid(1), uuid(9), uuid(10)]);
  assert.deepEqual((await cards.waiting({ before: '2026-12-21T20:06:00.000Z' }, { db: w.db })).map((m) => m.id), [uuid(1), uuid(9)], 'only those who joined before then');
  assert.deepEqual((await cards.waiting({ only: [uuid(9), uuid(8)] }, { db: w.db })).map((m) => m.id), [uuid(9)], 'asking for someone who has a card does not get them an email');
});

test('the email Yunus agreed to, word for word, with the cafe\'s logo and colours', () => {
  const mail = cards.compose(person(1, { full_name: 'sam jones' }), { env: ENV });
  const link = `${SITE}/join/?card=B804-P1&t=token-of-person-1-long-enough&g=1`;
  assert.equal(mail.subject, 'Your Bistro 804 loyalty card');
  assert.equal(mail.text, `Hi Sam, thanks for signing up. Some cards couldn’t be added from Instagram, so here’s yours:\n\n${link}\n\nOpen it on your phone and tap Add to Apple Wallet or Google Wallet.\n`);
  const words = mail.html.replace(/^.*<body[^>]*>/s, '').replace(/<[^>]+>/g, ' ').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  assert.equal(words, 'Hi Sam, thanks for signing up. Some cards couldn’t be added from Instagram, so here’s yours: Add my card Open it on your phone and tap Add to Apple Wallet or Google Wallet.');
  assert.deepEqual([...mail.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&')), [link], 'one link: the card\'s own page');
  assert.ok(mail.html.includes(`<img src="${SITE}/join/logo.png" width="128" alt="Bistro 804"`), 'their logo, named for anyone with pictures off');
  assert.ok(mail.html.includes('bgcolor="#162A1F"') && mail.html.includes('bgcolor="#F0E2C8"'), 'their green, and a button in their cream');
  assert.ok(!/undefined|null|NaN/.test(mail.html + mail.text));
  const appleOnly = cards.compose(person(1), { env: { ...ENV, GOOGLE_WALLET_ISSUER_ID: '' } });
  assert.ok(appleOnly.text.endsWith('tap Add to Apple Wallet.\n') && !appleOnly.text.includes('g=1'), 'a cafe without Google cards does not promise one');
});

test('a name is used as a person would write it, and never as markup', () => {
  for (const [typed, said] of [['SARA KHAN', 'Sara'], ['Mohammed Ali', 'Mohammed'], ['jean-luc p', 'Jean-Luc'], ['AJ Smith', 'AJ'], ['McKenzie Lee', 'McKenzie'], ['علي حسن', 'علي'], ['x', ''], ['123 456', ''], ['', ''], [null, '']]) {
    assert.equal(cards.firstName(typed), said, String(typed));
  }
  assert.ok(cards.compose(person(1, { full_name: '7' }), { env: ENV }).text.startsWith('Hi, thanks for signing up.'));
  const sly = cards.compose(person(1, { full_name: '<img/src=x> y' }), { env: ENV });
  assert.ok(!sly.html.includes('<img/src') && sly.html.includes('&lt;img/src'), 'escaped');
});

test('everybody gets one, and nobody gets two', async () => {
  const w = world([person(1), person(2), person(3)]);
  const r = await cards.run({ max: 3 }, w.deps);
  assert.deepEqual([r.waiting, r.sent, r.left, r.failed, r.stopped], [3, 3, 0, [], null]);
  assert.deepEqual(to(w), ['p1@example.com', 'p2@example.com', 'p3@example.com']);
  assert.equal(w.sent[0].from, 'Bistro Loyalty <loyalty@example.com>');
  assert.equal(w.sent[0].headers['Idempotency-Key'], `card-email:${uuid(1)}`);
  assert.match(w.t.settings[0].value, /^sent 2026-12-21T21:00:00\.000Z re_1$/);
  const second = await cards.run({ max: 3 }, w.deps);
  assert.deepEqual([second.waiting, second.sent, w.sent.length], [0, 0, 3]);
  const both = world([person(1), person(2)]);
  const [a, b] = await Promise.all([cards.run({ max: 2 }, both.deps), cards.run({ max: 2 }, both.deps)]);
  assert.equal(a.sent + b.sent, 2); assert.deepEqual(to(both).sort(), ['p1@example.com', 'p2@example.com'], 'two runs at the same moment');
});

test('someone who got their card since the list was made is left alone', async () => {
  const w = world([person(1)]);
  const [listed] = await cards.waiting({}, { db: w.db });
  w.t.pass_registrations.push({ pass_serial: 'B804-P1' });
  assert.deepEqual(await cards.sendOne(listed, w.deps), { skipped: 'has_card' });
  assert.equal(w.sent.length, 0); assert.equal(w.t.settings.length, 0);
});

test('a plain no from Resend can be tried again; silence is not, in case it went', async () => {
  let mood = { status: 422 };
  const w = world([person(1), person(2)], { resend: (m) => (m.to[0] === 'p1@example.com' ? mood : { status: 200 }) });
  const r = await cards.run({ max: 2 }, w.deps);
  assert.deepEqual([r.sent, r.left, r.stopped], [1, 1, null], 'one bad address does not stop the rest');
  assert.deepEqual(r.failed.map((f) => [f.to, f.why, f.status]), [['p•••@example.com', 'refused', 422]]);
  mood = 'silence';
  const s = await cards.run({ max: 2 }, w.deps);
  assert.deepEqual([s.waiting, s.sent, s.left, s.failed[0].why], [1, 0, 0, 'unsure']);
  mood = { status: 200 };
  assert.equal((await cards.run({ max: 2 }, w.deps)).waiting, 0, 'not written to again');
  for (const status of [401, 403, 429]) {
    const x = world([person(1), person(2), person(3)], { resend: () => ({ status }) });
    const out = await cards.run({ max: 3 }, x.deps);
    assert.deepEqual([out.stopped, out.sent, out.failed.length, out.left, x.t.settings.length], [`resend_${status}`, 0, 1, 3, 0], 'every other one would be refused too');
  }
});

test('never more people than were agreed to, and a few at a time', async () => {
  const w = world([person(1), person(2), person(3)]);
  assert.deepEqual([(await cards.run({ max: 2 }, w.deps)).stopped, w.sent.length, w.t.settings.length], ['more_than_agreed', 0, 0]);
  const first = await cards.run({ max: 3, limit: 2 }, w.deps);
  assert.deepEqual([first.sent, first.left], [2, 1]);
  assert.deepEqual([(await cards.run({ max: 3, limit: 2 }, w.deps)).sent, w.sent.length], [1, 3]);
  const slow = world([person(1), person(2)]);
  let t = NOW;
  const out = await cards.run({ max: 2 }, { ...slow.deps, now: () => { t += 30_000; return t; } });
  assert.equal(out.stopped, 'time'); assert.ok(out.left >= 1, 'it stops before the platform stops it');
});

function call(w, body, { method = 'POST', headers = { 'x-admin-secret': 's3cret', 'content-type': 'application/json' }, env = ENV } = {}) {
  auth._internals.failures.clear();
  const handler = endpoint.createHandler({ ...w.deps, env });
  return new Promise((resolve, reject) => {
    const res = { statusCode: 200, setHeader() {}, end(b) { resolve({ status: this.statusCode, body: b ? JSON.parse(b) : null, raw: String(b) }); } };
    const quiet = console.log; console.log = () => {};
    Promise.resolve(handler({ method, url: '/api/admin/card-email', headers, body }, res)).catch(reject).finally(() => { console.log = quiet; });
  });
}

test('the address it is asked at: the admin secret, nothing sent unless told to, no customer in the answer', async () => {
  const w = world([person(1), person(2)]);
  assert.equal((await call(w, {}, { method: 'GET' })).status, 405);
  assert.equal((await call(w, {}, { headers: { 'content-type': 'application/json' } })).status, 401);
  assert.equal((await call(w, {}, { headers: { 'x-admin-secret': 's3cret' } })).status, 415);
  const look1 = await call(w, {});
  assert.deepEqual(look1.body, { ok: true, applied: false, waiting: 2 });
  assert.equal((await call(w, { apply: 'yes', max: 2 })).body.applied, false, 'only a real true sends');
  for (const bad of [{ apply: true }, { apply: true, max: 0 }, { apply: true, max: '2' }, { before: 'teatime' }, { only: [] }, { only: 'p1' }, { only: ['1 or 1=1'] }]) assert.equal((await call(w, bad)).status, 400, JSON.stringify(bad));
  assert.equal((await call(w, { apply: true, max: 1 })).status, 409);
  assert.equal((await call(w, { apply: true, max: 2 }, { env: { ...ENV, RESEND_API_KEY: '' } })).status, 503);
  assert.equal((await call(w, {}, { env: { ...ENV, PUBLIC_BASE_URL: '' } })).status, 503);
  assert.equal(w.sent.length, 0, 'nothing has gone so far');
  const one = await call(w, { only: [uuid(2)] });
  assert.equal(one.body.email.subject, 'Your Bistro 804 loyalty card');
  const done = await call(w, { apply: true, max: 2 });
  assert.deepEqual([done.status, done.body.sent, done.body.left], [200, 2, 0]);
  assert.ok(!/p1@|p2@|Person/.test(done.raw), 'counts, not customers');
});

test('a cafe with no settings table is told so, and nothing goes', async () => {
  const w = world([person(1)]);
  const select = w.db.select;
  w.db.select = async (name, q) => { if (name === 'settings') throw new DbError(404, "Could not find the table 'public.orto_settings' in the schema cache", null); return select(name, q); };
  const r = await call(w, { apply: true, max: 1 });
  assert.deepEqual([r.status, r.body.error, w.sent.length], [409, 'not_set_up', 0]);
});

test('every cafe\'s email wears its own logo and colours', () => {
  const at = (BRAND) => look({ BRAND, PUBLIC_BASE_URL: 'https://x.example' });
  assert.deepEqual(at('bistro804'), { name: 'Bistro 804', back: '#162A1F', ink: '#F0E2C8', quiet: '#D6C4A0', logo: 'https://x.example/join/logo.png' });
  assert.equal(at('').logo, 'https://x.example/join/logo-white.png');
  assert.equal(at('').name, 'La Bottega Milanese');
  for (const key of ['orto', 'karakcruiser']) {
    const l = at(key);
    assert.equal(l.logo, 'https://x.example/join/logo.png');
    assert.ok([l.back, l.ink, l.quiet].every((c) => /^#[0-9A-F]{6}$/.test(c)) && l.back !== l.ink, key);
  }
  assert.ok(render([{ text: 'Hello' }], { env: { BRAND: 'bistro804' } }).includes('>Bistro 804</p>'), 'no site address, so the name stands in for the logo');
});

test('the code email keeps its words and wears the same look', async () => {
  let mail;
  await recovery.sendCode({ email: 'sam@example.com' }, '482913', { env: ENV, fetchImpl: async (u, i) => { mail = JSON.parse(i.body); return { ok: true }; } });
  assert.equal(mail.subject, '482913 is your Bistro 804 code');
  assert.equal(mail.text, 'Your Bistro 804 code is 482913. It works for 10 minutes. If you did not ask for it, you can ignore this email.');
  assert.ok(mail.html.includes(`${SITE}/join/logo.png`) && mail.html.includes('bgcolor="#162A1F"') && mail.html.includes('>482913</p>'));
  assert.ok(!/href=/.test(mail.html), 'and no link: a code email with one is what a phisher sends');
});
