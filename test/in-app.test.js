const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const inApp = require('../lib/in-app');
const members = require('../lib/members');
const gwallet = require('../lib/gwallet');
const join = require('../api/join');
const recover = require('../api/recover');
const pass = require('../api/pass/[serial]');

/**
 * Signing up from inside Instagram. Its browser cannot add a card to Apple
 * Wallet, so the card has to survive the trip to Safari: 21 Dec 2026, Bistro
 * 804, 62 of 105 people left without one.
 */

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const ANDROID = 'Mozilla/5.0 (Linux; Android 16; SM-S931B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36';
const UA = {
  safari: [`${IPHONE} Version/26.1 Mobile/15E148 Safari/604.1`, '', false],
  chromeIphone: [`${IPHONE} CriOS/140.0.0.0 Mobile/15E148 Safari/604.1`, '', false],
  instagram: [`${IPHONE} Mobile/22H20 Instagram 417.0.0.30.80 (iPhone17,1; iOS 18_7; en_GB; en-GB; scale=3.00; 1206x2622; IABMV/1; 800000000)`, 'Instagram', true],
  instagramWithSafari: [`${IPHONE} Version/26.1 Mobile/15E148 Safari/604.1 Instagram 440.0.0.1 (iPhone17,1; IABMV/1)`, 'Instagram', true],
  threads: [`${IPHONE} Mobile/22H20 Barcelona 390.0.0.1 (iPhone17,1; iOS 18_7; en_GB) Instagram`, 'Threads', true],
  facebook: [`${IPHONE} Mobile/22H20 [FBAN/FBIOS;FBAV/520.0.0.1;FBDV/iPhone17,1;FBSN/iOS]`, 'Facebook', true],
  messenger: [`${IPHONE} Mobile/22H20 [FBAN/MessengerForiOS;FBAV/520.0.0.1]`, 'Messenger', true],
  tiktok: [`${IPHONE} Mobile/22H20 musical_ly_40.0.0 JsSdk/2.0 NetType/WIFI BytedanceWebview/d8a21c6`, 'TikTok', false],
  snapchat: [`${IPHONE} Version/18.7 Mobile/15E148 Safari/604.1 Snapchat/13.50.0.40`, 'Snapchat', false],
  google: [`${IPHONE} GSA/390.0.1 Mobile/15E148 Safari/604.1`, 'Google', false],
  someApp: [`${IPHONE} Mobile/22H20`, 'This app', false],
  chromeAndroid: [ANDROID.replace('; wv', '').replace('Version/4.0 ', ''), '', false],
  instagramAndroid: [`${ANDROID} Instagram 417.0.0.1 Android (36/16; 480dpi; 1080x2340; samsung)`, 'Instagram', false],
  facebookAndroid: [`${ANDROID} [FB_IAB/FB4A;FBAV/520.0.0.1;]`, 'Facebook', false],
  mac: ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15', '', false],
  wallet: ['Wallet/1.0 CFNetwork/3826.500.131 Darwin/24.5.0', '', false],
  none: [undefined, '', false],
};

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'join', 'index.html'), 'utf8');
/** The page's own copy of a function, by name. */
function fromPage(name) {
  const at = HTML.indexOf(`\n  function ${name}(`);
  assert.ok(at > 0, `${name} is gone from the sign-up page`);
  return HTML.slice(at, HTML.indexOf('\n  }\n', at) + 5);
}
function pageWith({ appName = '', isAndroid = false, search = '' }, expression) {
  const src = ['wayOut', 'cardPage', 'cardFromAddress'].map(fromPage).join('\n');
  return vm.runInNewContext(`${src}\n;(${expression})`, { appName, isAndroid, location: { search }, URLSearchParams, encodeURIComponent, String });
}

test('each app is told apart, and only the ones that cannot add a card are called blocked', () => {
  const page = vm.runInNewContext(`${fromPage('builtInBrowser')};builtInBrowser`, { String });
  for (const [name, [ua, app, blocked]] of Object.entries(UA)) {
    assert.equal(inApp.builtInBrowser(ua), app, name);
    assert.equal(inApp.walletBlocked(ua), blocked, `${name}: blocked`);
    assert.equal(page(ua), app, `${name}: the sign-up page's own copy says something else`);
  }
});

test('the way out of each app', () => {
  const url = 'https://cafe.example/join/?card=B804-ABC&t=tok&g=1';
  const enc = encodeURIComponent(url);
  const out = (o) => JSON.parse(JSON.stringify(pageWith(o, `wayOut(${JSON.stringify(url)})`)));
  assert.deepEqual(out({ appName: 'Instagram' }), { href: `instagram://extbrowser/?url=${enc}` });
  assert.deepEqual(out({ appName: 'Facebook' }), { href: `x-safari-${url}`, window: true });
  assert.deepEqual(out({ appName: 'Threads' }), { href: `x-safari-${url}`, window: true });
  assert.deepEqual(out({ appName: 'Messenger' }), { href: `x-safari-${url}`, window: false });
  assert.equal(out({ appName: 'TikTok' }), null, 'nothing gets out of TikTok: the link is copied');
  const a = out({ appName: 'Instagram', isAndroid: true }).href;
  assert.ok(a.startsWith('intent://cafe.example/join/?card=B804-ABC&t=tok&g=1#Intent;scheme=https;'), a);
  assert.ok(a.endsWith(`S.browser_fallback_url=${enc};end`), a);
});

test('a card travels in its own address, and nothing else gets in through it', () => {
  const at = pageWith({}, `cardPage({ passUrl: '/api/pass/B804-ABCDEF2345?t=${'a'.repeat(32)}', googleUrl: '/x' })`);
  assert.equal(at, `/join/?card=B804-ABCDEF2345&t=${'a'.repeat(32)}&g=1`);
  assert.equal(at, inApp.cardPage('B804-ABCDEF2345', 'a'.repeat(32), { google: true }), 'the page and the server write the same address');
  const back = pageWith({ search: at.slice(at.indexOf('?')) }, 'cardFromAddress()');
  assert.equal(back.passUrl, `/api/pass/B804-ABCDEF2345?t=${'a'.repeat(32)}`);
  assert.equal(back.googleUrl, `/api/gwallet/B804-ABCDEF2345?t=${'a'.repeat(32)}`);
  for (const bad of ['', '?card=B804-ABCDEF2345', `?card=//evil.example&t=${'a'.repeat(32)}`, `?card=../../x&t=${'a'.repeat(32)}`, '?card=B804-ABCDEF2345&t=javascript:alert(1)//aaaaaaaaaa', `?card="><b>&t=${'a'.repeat(32)}`]) {
    assert.equal(pageWith({ search: bad }, 'cardFromAddress()'), null, bad);
  }
});

function res() { return { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.raw = b; try { this.body = JSON.parse(b); } catch { this.body = null; } } }; }
const CARD = { id: 'uuid-1', full_name: 'Sana Khan', email: 'sana@example.com', phone: '+447700900123', points: 0, status: 'active', source: 'join', pass_serial: 'B804-ABCDEF2345', download_token: 'tok_'.repeat(8) };

test('Add to Apple Wallet inside Instagram leads to the way out; everywhere else it is the card', async () => {
  const h = pass.createHandler({ getBySerial: async () => CARD, buildPkpass: async () => Buffer.from('PK'), gwallet: { settings: () => ({ enabled: true }) }, env: {} });
  const get = async (ua, extra = {}) => { const r = res(); await h({ method: 'GET', headers: { 'user-agent': ua }, query: { serial: CARD.pass_serial, t: CARD.download_token, ...extra } }, r); return r; };
  const insta = await get(UA.instagram[0]);
  assert.equal(insta.statusCode, 302);
  assert.equal(insta.headers.location, `/join/?card=B804-ABCDEF2345&t=${CARD.download_token}&g=1`);
  assert.equal((await get(UA.safari[0])).headers['content-type'], 'application/vnd.apple.pkpass');
  assert.equal((await get(UA.chromeIphone[0])).statusCode, 200);
  assert.equal((await get(UA.tiktok[0])).statusCode, 200, 'not known to be blocked: it still gets the card');
  assert.equal((await get(UA.instagram[0], { here: '1' })).headers['content-type'], 'application/vnd.apple.pkpass', '"try adding it here" is honoured');
  assert.match((await get(UA.instagramAndroid[0])).headers.location, /^\/api\/gwallet\//, 'Android still goes to Google Wallet');
  const wrong = await get(UA.instagram[0], { t: 'nope' });
  assert.equal(wrong.statusCode, 404, 'a wrong token learns nothing from the redirect either');
});

/** One stored card, and a sign-up form filled in again. */
async function again(card, { typed = {}, onPhone = false, holder, codes = false } = {}) {
  join._internals.hits.clear();
  const db = {
    enabled: () => true,
    selectOne: async (t, q) => { const v = decodeURIComponent(q.split('=eq.')[1]); return v === card.email || v === card.phone ? card : null; },
    select: async () => (onPhone ? [{ device_library_id: 'd', push_token: 'p' }] : []),
    insert: async () => assert.fail('a second card was made'),
  };
  const sent = [];
  const h = join.createHandler({
    db, env: {},
    gwallet: { settings: () => ({}), hasHolder: async () => { if (holder instanceof Error) throw holder; return holder; } },
    recovery: { settings: () => ({ enabled: codes }), startRecovery: async (m) => { sent.push(m.id); return { sent: true, hint: 's•••@example.com' }; } },
  });
  const r = res();
  await h({ method: 'POST', headers: {}, body: { full_name: 'Sana Khan', email: 'Sana@Example.com ', phone: '07700 900 123', ...typed } }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.existing, true);
  return { body: r.body, wire: r.raw, sent };
}

test('the same email and mobile again: a card nobody has used comes straight back', async () => {
  const { body, sent } = await again(CARD, { codes: true });
  assert.equal(body.passUrl, `/api/pass/B804-ABCDEF2345?t=${CARD.download_token}`);
  assert.equal(body.member.name, 'Sana Khan');
  assert.deepEqual(sent, [], 'and no code is emailed');
  const google = await again({ ...CARD, gwallet_object_id: '338.uuid-1' }, { holder: false });
  assert.ok(google.body.passUrl, 'opened at Google but never saved there: still unused');
});

test('a card anybody has used is never handed over, whoever knows the details', async () => {
  const used = {
    'it is in Apple Wallet on a phone': [CARD, { onPhone: true }],
    'it has stamps': [{ ...CARD, points: 3 }, {}],
    'it had stamps, and the free drink was taken': [{ ...CARD, last_visit_at: '2026-12-01T10:00:00Z' }, {}],
    'it is in Google Wallet': [{ ...CARD, gwallet_object_id: '338.uuid-1' }, { holder: true }],
    'Google did not answer': [{ ...CARD, gwallet_object_id: '338.uuid-1' }, { holder: new Error('down') }],
    'it came over from PassKit': [{ ...CARD, source: 'passkit-import', passkit_member_id: 'pk1' }, {}],
    'it was switched off': [{ ...CARD, status: 'blocked' }, {}],
  };
  for (const [why, [card, how]] of Object.entries(used)) {
    const { body, wire } = await again(card, how);
    assert.equal(body.passUrl, undefined, why);
    assert.equal(body.member, undefined, why);
    for (const secret of [CARD.id, CARD.download_token, CARD.pass_serial, CARD.full_name]) assert.ok(!wire.includes(secret), `${why}: ${secret}`);
  }
});

test('one of the two details is not enough, even for an unused card', async () => {
  for (const typed of [{ phone: '07700 900999' }, { email: 'someone.else@example.com' }]) {
    const { body, wire } = await again(CARD, { typed });
    assert.equal(body.passUrl, undefined);
    assert.ok(!wire.includes(CARD.download_token) && !wire.includes(CARD.id) && !wire.includes('Sana'));
    assert.match(body.message, /first signed up with/, 'and it says what would work');
  }
});

test('with codes switched on, a card in use is still got back by email', async () => {
  const { body, sent } = await again(CARD, { onPhone: true, codes: true });
  assert.equal(body.recovery, true);
  assert.deepEqual(sent, ['uuid-1']);
  assert.equal(body.passUrl, undefined);
});

test('an email service that says no is reported as that, not as a failed sign-up', async () => {
  join._internals.hits.clear();
  const h = join.createHandler({
    db: { enabled: () => true, selectOne: async () => CARD, select: async () => [{}] }, env: {},
    recovery: { settings: () => ({ enabled: true }), startRecovery: async () => { throw Object.assign(new Error('Resend 403: domain is not verified'), { status: 403 }); } },
  });
  const r = res();
  await h({ method: 'POST', headers: {}, body: { full_name: 'Sana Khan', email: CARD.email, phone: CARD.phone } }, r);
  assert.equal(r.statusCode, 200);
  assert.match(r.body.message, /could not email your code/);
  assert.ok(!/Resend|domain/.test(r.raw), 'the reason is for the log, not the customer');
});

test('the page can ask whether codes are emailed here', async () => {
  for (const enabled of [true, false]) {
    const h = recover.createHandler({ db: { enabled: () => true }, recovery: { settings: () => ({ enabled }) }, env: {} });
    const r = res(); await h({ method: 'GET', headers: {} }, r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, { ok: true, codes: enabled });
  }
});

test('Google says whether anyone holds the card', async () => {
  gwallet._internals.resetCaches();
  const { privateKey } = require('node:crypto').generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const s = { issuerId: '338', clientEmail: 'a@b.iam', privateKey };
  const ask = (status, body) => gwallet.hasHolder({ id: 'uuid-1' }, s, { fetchImpl: async (u) => (String(u).includes('oauth2') || String(u).includes('token')
    ? { ok: true, status: 200, json: async () => ({ access_token: 't', expires_in: 3600 }) }
    : { ok: status < 400, status, text: async () => JSON.stringify(body) }) });
  assert.equal(await ask(200, { hasUsers: true }), true);
  assert.equal(await ask(200, { hasUsers: false }), false);
  assert.equal(await ask(200, {}), true, 'not said: treated as held');
  assert.equal(await ask(404, { error: { message: 'not found' } }), false, 'never made: nobody holds it');
  await assert.rejects(ask(500, { error: { message: 'down' } }));
});
