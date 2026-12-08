'use strict';

/**
 * GET  /api/admin/signup-link                   -> where the sign-up QR code leads now
 * POST /api/admin/signup-link  { url }          -> lead somewhere else
 * POST /api/admin/signup-link  { reset: true }  -> back to this site's own sign-up page
 * header: x-admin-secret
 *
 * The printed code carries <site>/qr for good; this is the one value behind
 * it (lib/signup-link.js). The page at /operator/ is this endpoint with a
 * form on it.
 *
 * The admin secret and not the owner's dashboard PIN, on purpose: whoever
 * can change this can send every customer who scans the cafe's posters to a
 * page of their choosing, and an owner's PIN may be as short as eight
 * characters and is handed round a shop.
 *
 * Every answer carries the state read back from the table after the change,
 * not what was asked for.
 */

const auth = require('../../lib/auth');
const signup = require('../../lib/signup-link');
const { db: defaultDb } = require('../../lib/db');
const { brand } = require('../../lib/brand');
const { send, readBody } = require('../../lib/wallet');

function createHandler(deps = {}) {
  const db = deps.db || defaultDb;
  return async function handler(req, res) {
    const env = deps.env || process.env;
    res.setHeader('X-Robots-Tag', 'noindex');
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return send(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    const gate = auth.requireAdmin(req, { env });
    if (gate) return send(res, gate.status, gate.body);
    const log = (f) => console.log(JSON.stringify({ src: 'signup-link', ...f }));

    const state = async () => {
      const t = await signup.currentTarget({ db, env, fresh: true });
      return { name: brand(env).name, link: signup.link(env), target: t.url, custom: t.custom, own: signup.defaultTarget(env), unread: t.unread };
    };
    if (req.method === 'GET') return send(res, 200, { ok: true, ...(await state()) });

    if (!String((req.headers || {})['content-type'] || '').toLowerCase().includes('application/json')) return send(res, 415, { ok: false, error: 'json_only' });
    if (!db.enabled()) return send(res, 503, { ok: false, error: 'not_configured', message: 'The database is not configured yet. Nothing was changed.' });
    const body = readBody(req);
    try {
      if (body.reset === true) {
        await signup.clearTarget({ db, env });
        log({ event: 'reset' });
      } else {
        const c = signup.checkTarget(body.url, env);
        if (!c.ok) return send(res, 400, { ok: false, error: 'invalid_address', message: c.message });
        await signup.saveTarget(c.url, { db, env });
        log({ event: 'saved', host: new URL(c.url).host });
      }
      const now = await state();
      // Read back and not as asked: say so rather than report a change that is not in force.
      if (now.unread) return send(res, 502, { ok: false, error: 'not_confirmed', message: 'The change was sent but could not be read back. Open this page again in a minute to see where the code leads.', ...now });
      return send(res, 200, { ok: true, ...now });
    } catch (err) {
      const missing = err.status === 404 || /schema cache|does not exist/i.test(String(err.message || ''));
      log({ event: 'failed', status: err.status, message: err.message });
      if (missing) return send(res, 409, { ok: false, error: 'not_set_up', message: 'This cafe\'s database has no settings table yet: apply its settings migration (supabase/migrations 011 to 013) first. Nothing was changed.' });
      return send(res, err.status === 0 ? 503 : 502, { ok: false, error: 'db_error', message: 'The database did not answer. Nothing was changed.' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
