'use strict';

/**
 * POST /api/admin/passkit-retire  { ids: [<PassKit member id>, ...], apply?: true }   header: x-admin-secret
 *
 * Takes cards out of PassKit while keeping the customer and their points here.
 * Without `apply: true` it is a dry run: it reads and reports, and changes
 * nothing anywhere.
 *
 * For each id, in this order:
 *  1. The customer must already be in our members table. If not, the card is
 *     refused: deleting it would lose the customer.
 *  2. PassKit's balance is read. If it is higher than ours, ours is raised to
 *     it first, so no stamp is lost. Ours is never lowered.
 *  3. The member is deleted in PassKit. THIS CANNOT BE UNDONE THERE.
 *  4. PassKit is asked for the member again. Only a 404 counts as deleted: a
 *     member PassKit still serves stops the batch (`still_in_passkit`).
 *  5. Our row is marked passkit_retired_at, from which the scanner serves the
 *     card (if it is still in a Wallet) from our records: see retiredMember in
 *     api/loyalty.js.
 *
 * A batch stops at the first PassKit answer it does not understand, so a
 * wrong assumption about PassKit costs one card, not two thousand. Step 4 is
 * what makes that true of the delete: lib/passkit.js reads any 2xx as
 * success, even an empty one, and the delete route is not yet proven, so a
 * route PassKit accepts and ignores, or a soft delete, would otherwise mark
 * every card in the run retired while PassKit went on taking its stamps.
 * A member still there straight after the delete is not marked; if PassKit
 * was merely slow to drop it, the next run marks it (`not_in_passkit`).
 * At most 25 ids a call; scripts/retire-passkit.mjs feeds a list through.
 */

const auth = require('../../lib/auth');
const members = require('../../lib/members');
const passkit = require('../../lib/passkit');
const { db: defaultDb } = require('../../lib/db');

const MAX_IDS = 25;

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}
function readBody(req) {
  if (req.body == null) return {};
  if (typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body); } catch { return {}; }
}

function createHandler(deps = {}) {
  const db = deps.db || defaultDb;
  const pk = deps.passkit || passkit;
  const m = deps.members || members;

  /** Gone means PassKit now answers 404 for the id. Throws, with a reason, on anything else. */
  async function confirmGone(id) {
    try {
      await pk.getMember({ id });
    } catch (err) {
      if (err instanceof pk.PassKitError && err.status === 404) return;
      throw err;
    }
    const err = new Error('PassKit accepted the delete but still serves this member, so it was not marked retired.');
    err.reason = 'still_in_passkit';
    throw err;
  }

  return async function handler(req, res) {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { ok: false, error: 'method_not_allowed' }); }
    const env = deps.env || process.env;
    const gate = auth.requireAdmin(req, { env });
    if (gate) return send(res, gate.status, gate.body);
    if (!db.enabled()) return send(res, 503, { ok: false, error: 'not_configured', message: 'The members database is not configured yet.' });

    const body = readBody(req);
    const apply = body.apply === true;
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map((x) => String(x || '').trim()).filter(Boolean))] : [];
    if (!ids.length || ids.length > MAX_IDS) return send(res, 400, { ok: false, error: 'invalid', message: `Send { ids: [...] } with 1 to ${MAX_IDS} PassKit member ids.` });

    // The mark is written after the delete, so without migration 010 the first
    // card would be gone from PassKit before the missing column was found.
    // One read of the column first costs nothing and deletes nothing.
    if (apply) {
      try {
        await db.select('members', 'select=passkit_retired_at&limit=1');
      } catch (err) {
        const missing = err.status === 400;
        return send(res, 503, {
          ok: false,
          error: missing ? 'migration_missing' : 'db_error',
          message: missing
            ? 'members.passkit_retired_at is missing: apply supabase/migrations/010_passkit_retired.sql first. Nothing was changed.'
            : 'The members database did not answer. Nothing was changed.',
        });
      }
    }

    const log = (f) => console.log(JSON.stringify({ src: 'passkit-retire', apply, ...f }));
    const results = [];
    let stopped = null;
    for (const id of ids) {
      const out = { id };
      results.push(out);
      try {
        const member = await m.findByPasskitId(id, { db });
        if (!member) { out.result = 'refused'; out.reason = 'not_in_our_records'; continue; }
        out.ours = Number(member.points) || 0;
        if (member.passkit_retired_at) { out.result = 'already_retired'; continue; }

        let raw = null;
        try {
          raw = await pk.getMember({ id });
        } catch (err) {
          if (!(err instanceof pk.PassKitError) || err.status !== 404) throw err;
        }
        if (!raw) {
          // Not in PassKit any more (deleted by hand there): only our mark is missing.
          out.result = apply ? 'marked' : 'would_mark'; out.reason = 'not_in_passkit';
          if (apply) await m.markPasskitRetired(member.id, { db });
          continue;
        }
        // PassKit leaves `points` off a member who has none.
        const theirs = raw.points === undefined || raw.points === null || raw.points === '' ? 0 : m.readAmount(raw.points);
        if (theirs === null || !Number.isFinite(theirs) || theirs < 0) { out.result = 'refused'; out.reason = 'unreadable_passkit_points'; continue; }
        out.passkit = Math.round(theirs);
        out.keep = Math.max(out.ours, out.passkit);
        if (!apply) { out.result = 'would_delete'; continue; }

        if (out.passkit > out.ours) await m.syncPoints(member.id, out.passkit, { db });
        await pk.deleteMember(id);
        await confirmGone(id);
        await m.markPasskitRetired(member.id, { db });
        out.result = 'deleted';
        log({ event: 'retired', id, member: member.id, ours: out.ours, passkit: out.passkit, keep: out.keep });
      } catch (err) {
        out.result = 'error'; out.status = err.status; out.message = String(err.message || err).slice(0, 300);
        if (err.reason) out.reason = err.reason;
        stopped = id;
        log({ event: 'stopped', id, reason: err.reason, status: err.status, message: out.message });
        break;
      }
    }
    const count = (r) => results.filter((x) => x.result === r).length;
    return send(res, stopped ? 502 : 200, {
      ok: !stopped, apply, stoppedAt: stopped, notReached: ids.length - results.length,
      deleted: count('deleted'), wouldDelete: count('would_delete'), marked: count('marked') + count('would_mark'),
      alreadyRetired: count('already_retired'), refused: count('refused'), results,
    });
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
module.exports.MAX_IDS = MAX_IDS;
