'use strict';

/**
 * POST /api/admin/card-email   header: x-admin-secret
 *
 *   {}                                   -> how many people it would go to; sends nothing
 *   { before: '2026-12-21T20:06:00Z' }   -> only those who joined before then
 *   { only: ['<member id>'] }            -> only these; for one person, the email itself comes back too
 *   { apply: true, max: 63, limit: 40 }  -> sends, at most `limit` now, and nothing at all if more than `max` are waiting
 *
 * For customers who signed up and never got their card onto a phone
 * (lib/card-email.js: who, and why nobody is ever written to twice). Call it
 * again until `left` is 0.
 *
 * It writes to a cafe's customers in the cafe's name, so it does nothing by
 * default, and `max` has to be said out loud: the number somebody agreed to.
 * Answers and logs carry counts and masked addresses, never a customer's.
 */

const auth = require('../../lib/auth');
const cards = require('../../lib/card-email');
const recovery = require('../../lib/recovery');
const { db: defaultDb } = require('../../lib/db');
const { send, readBody } = require('../../lib/wallet');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const whole = (v) => (Number.isInteger(v) && v > 0 ? v : null);

function createHandler(deps = {}) {
  const db = deps.db || defaultDb;
  return async function handler(req, res) {
    const env = deps.env || process.env;
    const refuse = (status, error, message) => send(res, status, { ok: false, error, message });
    res.setHeader('X-Robots-Tag', 'noindex');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return send(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    const gate = auth.requireAdmin(req, { env });
    if (gate) return send(res, gate.status, gate.body);
    if (!String((req.headers || {})['content-type'] || '').toLowerCase().includes('application/json')) return send(res, 415, { ok: false, error: 'json_only' });
    if (!db.enabled()) return refuse(503, 'not_configured', 'The database is not configured yet. Nothing was sent.');

    const body = readBody(req);
    const apply = body.apply === true;
    let before = null, only = null;
    if (body.before !== undefined) {
      const t = Date.parse(body.before);
      if (!Number.isFinite(t)) return refuse(400, 'invalid_before', '`before` is not a date and time. Nothing was sent.');
      before = new Date(t).toISOString();
    }
    if (body.only !== undefined) {
      if (!Array.isArray(body.only) || !body.only.length || body.only.length > 100 || !body.only.every((id) => UUID.test(id))) {
        return refuse(400, 'invalid_only', '`only` takes 1 to 100 member ids. Nothing was sent.');
      }
      only = body.only.map((id) => id.toLowerCase());
    }
    const max = whole(body.max);
    if (apply && !max) return refuse(400, 'say_how_many', 'To send, say the most people it may go to (`max`). Nothing was sent.');
    if (!/^https?:\/\/\S/.test(cards._internals.site(env))) return refuse(503, 'not_configured', 'PUBLIC_BASE_URL is not set, so the email would have no working link. Nothing was sent.');
    if (apply && !recovery.settings(env).enabled) return refuse(503, 'not_configured', 'This site has no email key or sender (RESEND_API_KEY, RESEND_FROM). Nothing was sent.');

    const log = (f) => console.log(JSON.stringify({ src: 'card-email', ...f }));
    try {
      if (!apply) {
        const list = await cards.waiting({ before, only }, { db });
        const out = { ok: true, applied: false, waiting: list.length };
        if (only && only.length === 1 && list.length === 1) out.email = cards.compose(list[0], { env });
        return send(res, 200, out);
      }
      const r = await cards.run({ before, only, max, limit: Math.min(whole(body.limit) || 40, 60) }, { ...deps, db, env });
      log({ event: 'run', waiting: r.waiting, sent: r.sent, left: r.left, skipped: r.skipped, stopped: r.stopped, failed: r.failed.map((f) => `${f.why} ${f.status}`) });
      if (r.stopped === 'more_than_agreed') return send(res, 409, { ok: false, error: 'more_than_agreed', message: `${r.waiting} people are waiting, more than the ${max} agreed to. Nothing was sent.`, waiting: r.waiting });
      return send(res, 200, { ok: true, applied: true, ...r });
    } catch (err) {
      const missing = err.status === 404 || /schema cache|does not exist/i.test(String(err.message || ''));
      log({ event: 'failed', status: err.status, message: err.message });
      // An email may already have gone when this happens part way: each one has its row, so running it again is safe.
      if (missing) return refuse(409, 'not_set_up', 'This cafe\'s database has no settings table yet: apply its settings migration (supabase/migrations 011 to 015) first.');
      return refuse(err.status === 0 ? 503 : 502, 'db_error', 'The database did not answer. Run it again: nobody is written to twice.');
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
