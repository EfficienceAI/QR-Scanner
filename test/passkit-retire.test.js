const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../api/admin/passkit-retire');
const realMembers = require('../lib/members');
const realPasskit = require('../lib/passkit');

function res() { return { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } }; }
const H = { 'x-admin-secret': 's3cret' };

function world() {
  const ours = {
    PKAAAAAAAAAA1: { id: 'u1', points: 2, passkit_member_id: 'PKAAAAAAAAAA1' },
    PKAAAAAAAAAA2: { id: 'u2', points: 7, passkit_member_id: 'PKAAAAAAAAAA2' },
    PKAAAAAAAAAA3: { id: 'u3', points: 1, passkit_member_id: 'PKAAAAAAAAAA3', passkit_retired_at: '2026-12-01T00:00:00Z' },
    PKAAAAAAAAAA4: { id: 'u4', points: 4, passkit_member_id: 'PKAAAAAAAAAA4' },
  };
  const theirs = { PKAAAAAAAAAA1: { id: 'PKAAAAAAAAAA1', points: 5 }, PKAAAAAAAAAA2: { id: 'PKAAAAAAAAAA2' }, PKAAAAAAAAAA5: { id: 'PKAAAAAAAAAA5', points: 9 } };
  const calls = [];
  const byId = (id) => Object.values(ours).find((x) => x.id === id);
  const deps = {
    env: { ADMIN_SECRET: 's3cret' },
    db: { enabled: () => true, select: async () => [] },
    members: {
      readAmount: realMembers.readAmount,
      findByPasskitId: async (id) => ours[id] || null,
      syncPoints: async (id, p) => { calls.push(['sync', id, p]); byId(id).points = p; },
      markPasskitRetired: async (id) => { calls.push(['mark', id]); byId(id).passkit_retired_at = 'now'; },
    },
    passkit: {
      PassKitError: realPasskit.PassKitError,
      getMember: async ({ id }) => { if (!theirs[id]) throw new realPasskit.PassKitError(404, 'no member record found', null, '/x'); return theirs[id]; },
      deleteMember: async (id) => { calls.push(['delete', id]); delete theirs[id]; },
    },
  };
  return { ours, theirs, calls, deps };
}

test('passkit-retire: behind the admin gate, and it wants a short list', async () => {
  const w = world(); const h = createHandler(w.deps);
  let r = res(); await h({ method: 'POST', headers: {}, body: { ids: ['PKAAAAAAAAAA1'], apply: true } }, r); assert.equal(r.statusCode, 401);
  r = res(); await h({ method: 'GET', headers: H }, r); assert.equal(r.statusCode, 405);
  r = res(); await h({ method: 'POST', headers: H, body: { ids: [] } }, r); assert.equal(r.statusCode, 400);
  r = res(); await h({ method: 'POST', headers: H, body: { ids: Array.from({ length: 26 }, (_, i) => `PKAAAAAAAAA${100 + i}`) } }, r); assert.equal(r.statusCode, 400);
  assert.deepEqual(w.calls, []);
});

test('passkit-retire: without apply it reads and reports and changes nothing', async () => {
  const w = world(); const h = createHandler(w.deps);
  const r = res();
  await h({ method: 'POST', headers: H, body: { ids: ['PKAAAAAAAAAA1', 'PKAAAAAAAAAA2', 'PKAAAAAAAAAA3', 'PKAAAAAAAAAA4', 'PKAAAAAAAAAA5'] } }, r);
  assert.equal(r.statusCode, 200); assert.equal(r.body.apply, false);
  assert.deepEqual(r.body.results.map((x) => [x.id.slice(-1), x.result, x.keep]), [
    ['1', 'would_delete', 5],          // PassKit holds more than we do: the higher balance is the one kept
    ['2', 'would_delete', 7],          // PassKit leaves points off a member with none: that is 0, ours stands
    ['3', 'already_retired', undefined],
    ['4', 'would_mark', undefined],    // gone from PassKit already: only our mark is missing
    ['5', 'refused', undefined],       // not in our records: deleting it would lose the customer
  ]);
  assert.deepEqual(w.calls, [], 'a dry run touches neither PassKit nor our table');
  assert.equal(Object.keys(w.theirs).length, 3);
});

test('passkit-retire: apply keeps the higher balance, deletes in PassKit, then marks our row - in that order', async () => {
  const w = world(); const h = createHandler(w.deps);
  const r = res();
  await h({ method: 'POST', headers: H, body: { ids: ['PKAAAAAAAAAA1', 'PKAAAAAAAAAA2', 'PKAAAAAAAAAA5'], apply: true } }, r);
  assert.equal(r.statusCode, 200); assert.equal(r.body.deleted, 2); assert.equal(r.body.refused, 1);
  assert.deepEqual(w.calls, [['sync', 'u1', 5], ['delete', 'PKAAAAAAAAAA1'], ['mark', 'u1'], ['delete', 'PKAAAAAAAAAA2'], ['mark', 'u2']]);
  assert.equal(w.ours.PKAAAAAAAAAA1.points, 5); assert.equal(w.ours.PKAAAAAAAAAA2.points, 7, 'ours is never lowered');
  assert.ok(w.theirs.PKAAAAAAAAAA5, 'a customer we do not hold is left alone in PassKit');
});

test('passkit-retire: the batch stops at the first PassKit answer it does not understand', async () => {
  const w = world();
  w.deps.passkit.deleteMember = async (id) => { w.calls.push(['delete', id]); throw new realPasskit.PassKitError(405, 'method not allowed', null, '/members/member'); };
  const h = createHandler(w.deps);
  const r = res();
  await h({ method: 'POST', headers: H, body: { ids: ['PKAAAAAAAAAA2', 'PKAAAAAAAAAA1'], apply: true } }, r);
  assert.equal(r.statusCode, 502); assert.equal(r.body.ok, false); assert.equal(r.body.stoppedAt, 'PKAAAAAAAAAA2'); assert.equal(r.body.notReached, 1);
  assert.deepEqual(w.calls, [['delete', 'PKAAAAAAAAAA2']], 'the second card is never tried and nothing is marked retired');
  assert.equal(w.ours.PKAAAAAAAAAA2.passkit_retired_at, undefined);
});

test('passkit-retire: a delete PassKit answers but does not carry out stops the batch, and nothing is marked', async () => {
  // request() reads any 2xx as success, even an empty body, and the delete
  // route is unproven: a route accepted and ignored, or a soft delete, would
  // otherwise mark every card retired while PassKit went on taking stamps.
  for (const after of ['still there', 'unwell']) {
    const w = world();
    w.deps.passkit.deleteMember = async (id) => { w.calls.push(['delete', id]); return null; }; // 200, empty body, nothing deleted
    if (after === 'unwell') {
      let reads = 0;
      const read = w.deps.passkit.getMember;
      w.deps.passkit.getMember = async (ref) => { reads += 1; if (reads > 1) throw new realPasskit.PassKitError(500, 'internal', null, '/x'); return read(ref); };
    }
    const h = createHandler(w.deps);
    const r = res();
    await h({ method: 'POST', headers: H, body: { ids: ['PKAAAAAAAAAA2', 'PKAAAAAAAAAA1'], apply: true } }, r);
    assert.deepEqual([r.statusCode, r.body.stoppedAt, r.body.deleted, r.body.notReached], [502, 'PKAAAAAAAAAA2', 0, 1], after);
    assert.equal(r.body.results[0].reason, after === 'still there' ? 'still_in_passkit' : undefined, after);
    assert.deepEqual(w.calls, [['delete', 'PKAAAAAAAAAA2']], `${after}: not marked, and the next card is not tried`);
    assert.equal(w.ours.PKAAAAAAAAAA2.passkit_retired_at, undefined);
  }
});

test('passkit-retire: without migration 010 an apply is refused before any card is deleted', async () => {
  // The mark is written after the delete: without the column the first card
  // was gone from PassKit before PostgREST refused to mark it.
  const { DbError } = require('../lib/db');
  for (const [status, error] of [[400, 'migration_missing'], [0, 'db_error']]) {
    const w = world();
    w.deps.db.select = async () => { throw new DbError(status, 'column members.passkit_retired_at does not exist'); };
    const h = createHandler(w.deps);
    let r = res();
    await h({ method: 'POST', headers: H, body: { ids: ['PKAAAAAAAAAA1'], apply: true } }, r);
    assert.deepEqual([r.statusCode, r.body.error], [503, error]);
    assert.deepEqual(w.calls, [], 'nothing deleted, nothing written');
    r = res();
    await h({ method: 'POST', headers: H, body: { ids: ['PKAAAAAAAAAA1'] } }, r);
    assert.equal(r.statusCode, 200, 'a dry run still reads and reports');
  }
});
