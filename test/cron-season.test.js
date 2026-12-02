// The season nudge: on the day the artwork changes, cards already in a Wallet
// are told to re-download. 1 Dec 2026 is the day nobody told them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHandler, _internals } = require('../api/cron/season');

function res() { return { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } }; }
const CRON = { authorization: 'Bearer cr0n' };
const at = (iso) => () => new Date(iso);

function world(serials, over = {}) {
  const calls = { stale: 0, touched: [], pushed: [], google: [], klass: 0 };
  const left = new Set(serials);
  const deps = {
    env: { CRON_SECRET: 'cr0n', ADMIN_SECRET: 's3cret', PASS_THEME: 'auto' },
    db: { enabled: () => true },
    now: at('2026-12-01T00:10:00Z'),
    staleCardHolders: async (since) => { calls.stale += 1; calls.since = since.toISOString(); return [...left].sort().map((s) => ({ pass_serial: s })); },
    touchPass: async (s) => { calls.touched.push(s); left.delete(s); return { pass_serial: s, gwallet_object_id: s.startsWith('G') ? 'obj' : null }; },
    pushPassUpdate: async (s) => { calls.pushed.push(s); return { sent: 1, failed: 0, removed: 0 }; },
    syncGoogle: async (row) => { if (!row.gwallet_object_id) return false; calls.google.push(row.pass_serial); return true; },
    gwalletSettings: () => ({ enabled: true }),
    syncClass: async () => { calls.klass += 1; },
    ...over,
  };
  return { calls, deps, left };
}

test('the shop\'s midnight, in winter and in summer', () => {
  assert.equal(_internals.shopMidnight(new Date('2026-12-01T00:10:30Z')).toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(_internals.shopMidnight(new Date('2026-07-01T00:10:00Z')).toISOString(), '2026-06-30T23:00:00.000Z', 'British Summer Time: midnight in the shop is 23:00 UTC');
});

test('a change day is the first day of a different theme, on the shop\'s clock', () => {
  const c = (iso, v = 'auto') => _internals.themeChange(v, new Date(iso));
  assert.deepEqual(c('2026-12-01T00:10:00Z'), { changed: true, theme: 'christmas', was: 'default' });
  assert.equal(c('2026-12-02T00:10:00Z').changed, false);
  assert.equal(c('2026-12-31T05:55:00Z').changed, false);
  assert.deepEqual(c('2027-01-01T00:10:00Z'), { changed: true, theme: 'default', was: 'christmas' });
  assert.equal(c('2026-06-15T00:10:00Z').changed, false);
  assert.equal(c('2026-12-01T00:10:00Z', 'christmas').changed, false, 'a theme fixed by hand never changes by date');
  assert.equal(c('2026-12-01T00:10:00Z', '').changed, false);
});

test('only Vercel\'s cron call gets in, and an unset secret lets nobody in', async () => {
  const w = world(['A1']);
  const h = createHandler(w.deps);
  let r = res(); await h({ method: 'GET', url: '/api/cron/season', headers: {} }, r); assert.equal(r.statusCode, 401);
  r = res(); await h({ method: 'GET', url: '/api/cron/season', headers: { authorization: 'Bearer wrong' } }, r); assert.equal(r.statusCode, 401);
  r = res(); await h({ method: 'POST', url: '/api/cron/season', headers: CRON }, r); assert.equal(r.statusCode, 405);
  const off = createHandler({ ...w.deps, env: { PASS_THEME: 'auto' } });
  r = res(); await off({ method: 'GET', url: '/api/cron/season', headers: { authorization: 'Bearer ' } }, r); assert.equal(r.statusCode, 401);
  r = res(); await off({ method: 'GET', url: '/api/cron/season', headers: { authorization: 'Bearer undefined' } }, r); assert.equal(r.statusCode, 401);
  assert.equal(w.calls.stale, 0); assert.deepEqual(w.calls.touched, []);
});

test('an ordinary day costs nothing: no database read, no push', async () => {
  const w = world(['A1', 'G2'], { now: at('2026-12-02T00:10:00Z') });
  const r = res(); await createHandler(w.deps)({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
  assert.deepEqual(r.body, { ok: true, changeDay: false, theme: 'christmas' });
  assert.equal(w.calls.stale, 0); assert.deepEqual(w.calls.pushed, []); assert.equal(w.calls.klass, 0);
});

test('on 1 December every card on a phone is told once, and the next run finds nothing left', async () => {
  const w = world(['A1', 'A3', 'G2']);
  const h = createHandler(w.deps);
  let r = res(); await h({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { ok: true, changeDay: true, theme: 'christmas', was: 'default', refreshed: 3, sent: 3, failed: 0, google: 1, retrying: 0, left: 0, classSynced: true });
  assert.equal(w.calls.since, '2026-12-01T00:00:00.000Z', 'stale means: not changed since the shop\'s midnight');
  assert.deepEqual(w.calls.pushed, ['A1', 'A3', 'G2']); assert.deepEqual(w.calls.google, ['G2']); assert.equal(w.calls.klass, 1);
  r = res(); await h({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
  assert.deepEqual(r.body, { ok: true, changeDay: true, theme: 'christmas', was: 'default', refreshed: 0, left: 0 });
  assert.deepEqual(w.calls.pushed, ['A1', 'A3', 'G2'], 'nobody is pushed twice'); assert.equal(w.calls.klass, 1);
});

test('a run that runs out of time leaves the rest for the next run', async () => {
  let t = 0;
  const w = world(['A1', 'A2', 'A3', 'A4'], { clock: () => t });
  w.deps.pushPassUpdate = async (s) => { w.calls.pushed.push(s); t += _internals.BUDGET_MS * 0.6; return { sent: 1, failed: 0 }; };
  const h = createHandler(w.deps);
  let r = res(); await h({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
  assert.equal(r.body.refreshed, 2); assert.equal(r.body.left, 2);
  t = 0; r = res(); await h({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
  assert.equal(r.body.refreshed, 2); assert.equal(r.body.left, 0);
  assert.deepEqual(w.calls.pushed, ['A1', 'A2', 'A3', 'A4']);
});

test('?force=1 is the hand-run for any day, and it takes the admin secret, not the cron one', async () => {
  const w = world(['A1'], { now: at('2026-06-15T09:00:00Z') });
  const h = createHandler(w.deps);
  let r = res(); await h({ method: 'GET', url: '/api/cron/season?force=1', headers: { ...CRON, 'x-forwarded-for': '7.7.7.7' } }, r); assert.equal(r.statusCode, 401);
  r = res(); await h({ method: 'GET', url: '/api/cron/season?force=1', headers: { 'x-admin-secret': 's3cret', 'x-forwarded-for': '7.7.7.7' } }, r);
  assert.equal(r.statusCode, 200); assert.equal(r.body.refreshed, 1); assert.equal(r.body.theme, 'default');
});

test('who is stale: card holders only, Google cards and iPhone registrations merged, each once', async () => {
  const queries = [];
  const db = { select: async (table, q) => {
    queries.push(`${table}?${decodeURIComponent(q)}`);
    if (q.includes('offset=0') === false) return [];
    if (table === 'pass_registrations') return [{ pass_serial: 'B' }, { pass_serial: 'B' }, { pass_serial: 'A' }, { pass_serial: 'C' }];
    if (q.includes('gwallet_object_id=not.is.null')) return [{ pass_serial: 'A', gwallet_object_id: 'o' }, { pass_serial: 'Z', gwallet_object_id: 'o' }];
    return [{ pass_serial: 'B' }]; // of the registered B and C, only B has not changed since midnight
  } };
  const out = await _internals.staleCardHolders(new Date('2026-12-01T00:00:00Z'), { db });
  assert.deepEqual(out.map((r) => r.pass_serial), ['A', 'B', 'Z']);
  assert.ok(queries[0].includes('or=(pass_updated_at.is.null,pass_updated_at.lt.2026-12-01T00:00:00Z)'));
  assert.ok(queries.some((q) => q.startsWith('members?') && q.includes('pass_serial=in.("B","C")')), 'A is already in hand from the Google query and is not asked for again');
});

test('the timer is registered and points at a file that exists', () => {
  const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.deepEqual(v.crons, [{ path: '/api/cron/season', schedule: '10,25,40,55 0-5 * * *' }]);
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'api', 'cron', 'season.js')));
  assert.equal(v.functions['api/cron/*.js'].maxDuration, 60);
  // The handler's idea of "the last run tonight" is read from this schedule.
  const [minutes, hours] = v.crons[0].schedule.split(' ');
  const lastMinute = Math.max(...minutes.split(',').map(Number));
  const lastHour = Math.max(...hours.split(/[-,]/).map(Number));
  assert.equal(_internals.LAST_RUN_UTC_MIN, lastHour * 60 + lastMinute);
});

test('a card whose push every device refused is put back, and the next run tries it again', async () => {
  // The card is marked changed before the push, and "not changed since
  // midnight" is the cursor, so a failed push used to be final.
  const w = world(['A1', 'A2']);
  let failing = true;
  w.deps.pushPassUpdate = async (s) => { w.calls.pushed.push(s); return s === 'A1' && failing ? { sent: 0, failed: 1 } : { sent: 1, failed: 0 }; };
  const putBack = [];
  w.deps.untouchPass = async (row, previous) => { putBack.push([row.pass_serial, previous]); w.left.add(row.pass_serial); return true; };
  const h = createHandler(w.deps);
  let r = res(); await h({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
  assert.deepEqual([r.body.refreshed, r.body.retrying, r.body.failed, r.body.left], [1, 1, 1, 1]);
  assert.deepEqual(putBack, [['A1', undefined]]);
  failing = false;
  r = res(); await h({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
  assert.deepEqual([r.body.refreshed, r.body.retrying, r.body.left], [1, 0, 0]);
  assert.deepEqual(w.calls.pushed, ['A1', 'A2', 'A1']);
  // a card with no device left to tell (every token gone) is done, not retried
  const gone = world(['A9']);
  gone.deps.pushPassUpdate = async () => ({ sent: 0, failed: 0, removed: 1 });
  gone.deps.untouchPass = async () => { throw new Error('must not be put back'); };
  r = res(); await createHandler(gone.deps)({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
  assert.deepEqual([r.body.refreshed, r.body.retrying, r.body.left], [1, 0, 0]);
});

test('putting a card back undoes only our own touch, never a scan made since', async () => {
  const asked = [];
  let rows = [{ pass_serial: 'A1' }];
  const db = { update: async (table, q, patch) => { asked.push([table, decodeURIComponent(q), patch]); return rows; } };
  const touched = { pass_serial: 'A1', pass_updated_at: '2026-12-01T00:10:01.123+00:00' };
  assert.equal(await _internals.untouchPass(touched, '2026-11-20T09:00:00+00:00', { db }), true);
  assert.deepEqual(asked[0], ['members', 'pass_serial=eq.A1&pass_updated_at=eq.2026-12-01T00:10:01.123+00:00', { pass_updated_at: '2026-11-20T09:00:00+00:00' }]);
  assert.equal(await _internals.untouchPass(touched, null, { db }), true);
  assert.deepEqual(asked[1][2], { pass_updated_at: null }, 'never changed before: back to never changed');
  rows = []; // a scan moved pass_updated_at after our touch: the filter matches nothing
  assert.equal(await _internals.untouchPass(touched, null, { db }), false);
});

test('the last run of the night says so when cards are still waiting, and only the last', async () => {
  const errors = [];
  const real = console.error; console.error = (x) => errors.push(String(x));
  try {
    for (const [iso, warned] of [['2026-12-01T00:10:00Z', false], ['2026-12-01T05:55:04Z', true]]) {
      let t = 0;
      const w = world(['A1', 'A2', 'A3'], { now: at(iso), clock: () => t });
      w.deps.pushPassUpdate = async (s) => { w.calls.pushed.push(s); t += _internals.BUDGET_MS * 0.6; return { sent: 1, failed: 0 }; };
      const r = res(); await createHandler(w.deps)({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
      assert.equal(r.body.left, 1, iso);
      assert.equal(r.body.warning, warned ? 'cards_still_waiting' : undefined, iso);
    }
    assert.equal(errors.length, 1);
    assert.match(errors[0], /cards_still_waiting/); assert.match(errors[0], /force=1/);
    // the last run with nothing left is quiet
    const done = world(['A1'], { now: at('2026-12-01T05:55:04Z') });
    const r = res(); await createHandler(done.deps)({ method: 'GET', url: '/api/cron/season', headers: CRON }, r);
    assert.deepEqual([r.body.left, r.body.warning, errors.length], [0, undefined, 1]);
  } finally { console.error = real; }
});
