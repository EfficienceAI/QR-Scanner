const { test } = require('node:test');
const assert = require('node:assert/strict');
const M = require('../lib/members');

test('phone numbers normalise to E.164, UK first', () => {
  assert.equal(M.normalizePhone('07700 900123'), '+447700900123');
  assert.equal(M.normalizePhone('+44 7700 900123'), '+447700900123');
  assert.equal(M.normalizePhone('0044 (0)7700-900123'.replace('(0)', '')), '+447700900123');
  assert.equal(M.normalizePhone('447700900123'), '+447700900123');
  assert.equal(M.normalizePhone('+1 (415) 555-0199'), '+14155550199');
  assert.equal(M.normalizePhone('hello'), null);
  assert.equal(M.normalizePhone('12345'), null);
  assert.equal(M.normalizePhone(''), null);
});

test('join validation returns per-field errors and clean values', () => {
  const bad = M.validateJoin({ full_name: 'A', email: 'nope', phone: 'x' });
  assert.equal(bad.ok, false);
  assert.deepEqual(Object.keys(bad.errors).sort(), ['email', 'full_name', 'phone']);
  const good = M.validateJoin({ full_name: '  Yunus   Tufail ', email: ' Yunus@Example.COM ', phone: '07700 900123', consent: 'on' });
  assert.equal(good.ok, true);
  assert.deepEqual(good.values, { full_name: 'Yunus Tufail', email: 'yunus@example.com', phone: '+447700900123', consent_marketing: true });
});

test('serials, tokens and the QR message', () => {
  const s = M.newSerial();
  assert.match(s, /^LBM-[A-HJ-NP-Z2-9]{10}$/);
  assert.notEqual(M.newSerial(), s);
  assert.ok(M.newToken().length >= 30);
  const id = '3f2a9c7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b';
  assert.equal(M.qrMessage({ id }), 'LBM:' + id);
  assert.equal(M.memberIdFromQr('LBM:' + id.toUpperCase()), id);
  assert.equal(M.memberIdFromQr('16dm9KIQ7haLWTVgchJPHI'), null, 'a PassKit id is not ours');
  assert.equal(M.memberIdFromQr('LBM:not-a-uuid'), null);
  assert.equal(M.timingSafeEqual('abc', 'abc'), true);
  assert.equal(M.timingSafeEqual('abc', 'abd'), false);
  assert.equal(M.timingSafeEqual('', ''), false);
});

test('createMember inserts tokens and adjustPoints maps database errors', async () => {
  const calls = [];
  const db = {
    enabled: () => true,
    insert: async (table, row) => { calls.push(['insert', table, row]); return { id: 'uuid-1', points: 0, ...row }; },
    rpc: async (fn, args) => { calls.push(['rpc', fn, args]); if (args.p_delta < -5) throw new M.DbError(400, 'insufficient_points'); if (args.p_member === 'missing') throw new M.DbError(400, 'member_not_found'); return [{ points: 5 + args.p_delta }]; },
  };
  const m = await M.createMember({ full_name: 'A B', email: 'a@b.co', phone: '+447700900123', consent_marketing: false }, { db });
  assert.equal(calls[0][1], 'members');
  assert.match(m.pass_serial, /^LBM-/);
  assert.ok(m.pass_auth_token.length >= 16, 'Apple needs a 16+ character authenticationToken');
  assert.ok(m.download_token && m.download_token !== m.pass_auth_token);
  assert.equal(await M.adjustPoints('uuid-1', 2, { db }), 7);
  await assert.rejects(() => M.adjustPoints('uuid-1', -9, { db }), M.InsufficientPointsError);
  await assert.rejects(() => M.adjustPoints('missing', 1, { db }), M.NotFoundError);
});

test('readAmount is stricter than Number, so an unknown amount is null and never 0', () => {
  // The rule is CLAUDE.md's: "amounts that cannot be read are null, not 0".
  // Number() is no use for it -- Number(null), Number(''), Number([]) and
  // Number(false) are all 0, and a 0 written over a real balance is the whole
  // problem (H1, H2).
  for (const v of [undefined, null, '', '   ', 'n/a', '4 pts', {}, [], [5], false, true, NaN, Infinity, -Infinity, () => 1]) {
    assert.equal(M.readAmount(v), null, `${JSON.stringify(v) || String(v)} is not an amount`);
  }
  assert.equal(M.readAmount(0), 0, 'a real zero is an amount');
  assert.equal(M.readAmount('0'), 0);
  assert.equal(M.readAmount(13), 13);
  assert.equal(M.readAmount('13'), 13);
  assert.equal(M.readAmount(' 13 '), 13);
  assert.equal(M.readAmount(2.6), 2.6, 'rounding is the caller\'s business');
  assert.equal(M.readAmount(-4), -4, 'as is clamping');
});

test('syncPoints refuses to set a balance it cannot read', async () => {
  // H1. This is the only absolute SET on a balance in the codebase, so it is
  // the one call that can destroy one. It used to coerce anything unreadable
  // to 0 with `Number(points) || 0` and write it.
  const writes = [];
  const db = { enabled: () => true, update: async (t, q, patch) => { writes.push(patch); return [{ id: 'uuid-1', ...patch }]; } };
  for (const bad of [undefined, null, '', 'n/a', {}, [], NaN]) {
    await assert.rejects(() => M.syncPoints('uuid-1', bad, { db }), TypeError, `${JSON.stringify(bad) || String(bad)} must be refused`);
  }
  assert.deepEqual(writes, [], 'and nothing reached the database');
  const row = await M.syncPoints('uuid-1', 0, { db });
  assert.equal(row.points, 0, 'a real zero is still written');
  await M.syncPoints('uuid-1', '7.4', { db });
  assert.equal(writes[1].points, 7, 'a readable amount is rounded and written');
});

test('memberIdFromQr demands a real UUID, not merely 36 of the right characters', () => {
  // L8. /^[0-9a-f-]{36}$/i was a shape check: it accepted 36 hyphens. A
  // damaged or spoofed QR then reached PostgREST as id=eq.------..., which
  // answers 400 "invalid input syntax for type uuid", which the handler maps
  // to 502 "the database did not answer, try again" -- so staff retried a
  // scan that could never work instead of seeing "not one of our codes".
  const real = 'b24101aa-16a1-4d8d-a42f-5610b6cf787a';
  assert.equal(M.memberIdFromQr(`LBM:${real}`), real);
  assert.equal(M.memberIdFromQr(`LBM:${real.toUpperCase()}`), real, 'case is normalised');
  assert.equal(M.memberIdFromQr(` LBM:${real} `), real);

  for (const bad of [
    '------------------------------------',           // 36 hyphens
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',           // 36 hex, no hyphens
    'b24101aa16a1-4d8d-a42f-5610b6cf787a-',           // hyphens in the wrong places
    'b24101aa-16a1-4d8d-a42f-5610b6cf787',            // too short
    'b24101aa-16a1-4d8d-a42f-5610b6cf787ab',          // too long
    'b24101aa-16a1-4d8d-a42f-5610b6cf787g',           // not hex
    '-24101aa-16a1-4d8d-a42f-5610b6cf787a',
  ]) {
    assert.equal(M.memberIdFromQr(`LBM:${bad}`), null, `${bad} is not a member id`);
  }

  // And the 4,829,175 protection is untouched: a PassKit id is neither 36
  // characters nor hyphenated, and there is no LBM: prefix on it anyway.
  assert.equal(M.memberIdFromQr('4829175'), null);
  assert.equal(M.memberIdFromQr('16dm9KIQ7haLWTVgchJPHI'), null);
  assert.equal(M.memberIdFromQr(`LBM:16dm9KIQ7haLWTVgchJPHI`), null);
  assert.equal(M.memberIdFromQr(''), null);
  assert.equal(M.memberIdFromQr(null), null);
});

test('Orto: UAE numbers in every usual spelling are one number, and a visitor needs a country code', () => {
  const uae = (n) => M.normalizePhone(n, '971', [8, 9]);
  for (const n of ['050 123 4567', '0501234567', '501234567', '+971 50 123 4567', '+971501234567', '00971 50 123 4567',
    '971501234567', '+971 050 123 4567', '+971 (0)50 123 4567', '971 050 123 4567', '050-123-4567',
    '٠٥٠١٢٣٤٥٦٧', '+٩٧١ 50 123 4567']) {
    assert.equal(uae(n), '+971501234567', n);
  }
  assert.equal(uae('04 123 4567'), '+97141234567', 'a Dubai landline');
  assert.equal(uae('+44 7700 900123'), '+447700900123', 'a visitor with a country code');
  assert.equal(uae('+1 (415) 555-0199'), '+14155550199');
  assert.equal(uae('07700 900123'), null, 'a UK mobile with no country code is not stored as a UAE number');
  assert.equal(uae('0501234'), null, 'too short');
  assert.equal(uae('+971 50 123 45678'), null, 'too long');
  // La Bottega (no home-number lengths) is exactly as before.
  assert.equal(M.normalizePhone('07700 900123', '44', undefined), '+447700900123');
  assert.equal(M.normalizePhone('٠٧٧٠٠٩٠٠١٢٣', '44', undefined), '+447700900123');
});
