'use strict';

/**
 * The owner's dashboard API. One file, so the session cookie has one path.
 *
 *   POST {action:'login', pin}             -> sets the session cookie
 *   POST {action:'logout'}
 *   POST {action:'adjust', id, delta}      -> add or take off points (cookie)
 *   GET  ?view=session                     -> is the dashboard on, am I signed in
 *   GET  ?view=overview&range=7d|30d|90d|months   (months: by month, from the month the records begin)
 *   GET  ?view=customers&q=&filter=&sort=&dir=&page=&size=   (the Customers tab, and the Customer list tab at 100 a page)
 *   GET  ?view=customer&id=
 *   GET  ?view=history&type=all|add|redeem|remove&page=
 *
 * Everything but login and session needs the cookie (lib/dashboard-auth.js).
 *
 * A points change does not write a balance itself. It goes through the
 * scanner's own handler (api/loyalty.js) as an add_points or remove_points
 * for that customer's card, so the same rules hold as at the till and the
 * change is one row in the scan history. The request id starts "dash-", which
 * is how the history can say a change was made on the dashboard and not at
 * the till.
 *
 * At the till the QR decides which system is changed. Here there is no QR, so
 * the card the customer carries decides (CLAUDE.md: "PassKit owns the balance
 * of every member who still carries a PassKit pass"):
 *
 *  - imported from PassKit and with none of our cards on a phone (no Wallet
 *    registration, no Google Wallet card): changed in PassKit, as their
 *    PassKit QR would be, and mirrored to our row. PassKit's answer is the
 *    reply, so a refusal is seen here and not lost after the response;
 *  - everyone else: changed in our row, as their "LBM:" QR would be, their
 *    phone told, and written back to PassKit where they have a record there.
 *    Taking the PassKit path for these would let PassKit's balance, which is
 *    only a copy for them, overwrite ours.
 *
 * A card taken out of PassKit (passkit_retired_at) is on the second path
 * whatever is on the phone: PassKit holds nothing for it, or a stale figure.
 * If PassKit no longer knows a customer we hold (404), the scanner itself
 * answers from our row (retiredMember in api/loyalty.js), so there is no
 * second attempt here.
 */

const crypto = require('crypto');
const dauth = require('../lib/dashboard-auth');
const data = require('../lib/dashboard-data');
const members = require('../lib/members');
const { db: defaultDb } = require('../lib/db');
const { settings: scannerSettings } = require('./loyalty');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function send(res, status, payload, headers = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(payload));
}
function readBody(req) {
  if (req.body == null) return {};
  if (typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body); } catch { return {}; }
}
function positiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** The cafe's settings. lib/brand.js exists once the multi-cafe branch is merged; until then this is La Bottega's. */
function shop(env = process.env) {
  let b = {};
  try { b = require('../lib/brand').brand(env) || {}; } catch { /* single-cafe code */ }
  return {
    name: env.PASS_ORG_NAME || b.name || 'La Bottega Milanese',
    tz: env.SHOP_TIMEZONE || b.timezone || 'Europe/London',
    redeemCost: positiveInt(env.LOYALTY_REDEEM_COST, positiveInt(b.redeemCost, 9)),
    // The scanner's own limit (LOYALTY_MAX_POINTS_PER_SCAN), read where the
    // scanner reads it: a copy here offered 99 to a cafe that had set 20, and
    // the scanner then refused the change.
    maxDelta: scannerSettings(env).maxPointsPerScan,
  };
}

/**
 * Run the scanner's handler in this process and hand back what it answered.
 * `settled` is the work the scanner does after its reply (the history row,
 * the mirror to the other system, the push to the phone): it never rejects.
 */
function callScanner(handler, body) {
  return new Promise((resolve, reject) => {
    let returned = null;
    let ended = false;
    const res = {
      statusCode: 200,
      setHeader() {},
      getHeader() { return undefined; },
      end(text) {
        let payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
        // end() is called inside the handler, before it returns: read its promise on the next tick
        const status = this.statusCode;
        ended = true;
        setImmediate(() => resolve({ status, payload, settled: Promise.resolve(returned).catch(() => {}) }));
      },
    };
    try {
      returned = handler({ method: 'POST', headers: { 'content-type': 'application/json' }, body, url: '/api/loyalty' }, res);
      // Once it has answered, a failure in its later work is not a failure of the change.
      Promise.resolve(returned).catch((err) => { if (!ended) reject(err); });
    } catch (err) { if (!ended) reject(err); }
  });
}

// How long a reply waits for that work, so the owner's change is already in
// the history when the page reads it back. Vercel keeps the work alive past
// the reply either way (lib/after.js); this only bounds the wait.
const SETTLE_WAIT_MS = 4000;
function settledOrTimeout(p, ms = SETTLE_WAIT_MS) {
  let timer;
  return Promise.race([p, new Promise((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
}

function createHandler(deps = {}) {
  const db = deps.db || defaultDb;
  const env = deps.env || process.env;
  const scanner = deps.scanner || ((...a) => require('./loyalty')(...a));
  const getById = deps.getById || ((id) => members.getById(id, { db }));
  const loadMembers = deps.loadMembers || ((o = {}) => data.loadMembers({ db, env, tz: shop(env).tz, ...o }));
  const registrations = deps.registrationsForSerial || ((serial) => members.registrationsForSerial(serial, { db }));

  /** Is one of our own cards on a phone for this customer? */
  async function hasOurCard(member) {
    if (member.gwallet_object_id) return true;
    const regs = await registrations(member.pass_serial);
    return Array.isArray(regs) && regs.length > 0;
  }
  const log = (f) => console.log(JSON.stringify({ src: 'dashboard', ...f }));

  async function adjust(body, res, cfg) {
    const id = String(body.id || '');
    // A whole number or nothing: parseInt would read "1.5" as 1 and move a point nobody asked for.
    const delta = typeof body.delta === 'number' || typeof body.delta === 'string' ? Number(body.delta) : NaN;
    if (!UUID.test(id)) return send(res, 400, { ok: false, error: 'invalid', message: 'Choose a customer first.' });
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > cfg.maxDelta) {
      return send(res, 400, { ok: false, error: 'invalid_points', message: `Points must be a whole number between 1 and ${cfg.maxDelta}.` });
    }
    const member = await getById(id);
    if (!member) return send(res, 404, { ok: false, error: 'member_not_found', message: 'That customer is not on the list any more.' });

    const request = { action: delta > 0 ? 'add_points' : 'remove_points', points: Math.abs(delta), request_id: `dash-${crypto.randomUUID()}` };
    const ours = members.qrMessage(member);
    const viaPassKit = Boolean(member.passkit_member_id && !member.passkit_retired_at && env.PASSKIT_API_KEY && env.PASSKIT_API_SECRET) && !(await hasOurCard(member));
    const out = await callScanner(scanner, { ...request, qr_data: viaPassKit ? member.passkit_member_id : ours });
    await settledOrTimeout(out.settled);

    const ok = out.status === 200 && out.payload && out.payload.ok;
    log({ event: 'adjust', member: id, delta, via: viaPassKit ? 'passkit' : 'ours', status: out.status, points: ok ? out.payload.points : undefined });
    if (!ok) {
      const p = out.payload || {};
      // What the scanner tells staff about a wrong amount is fit for the owner; its other messages name our suppliers and settings.
      const plain = out.status === 409 || out.status === 400 || out.status === 403;
      return send(res, out.status >= 400 ? out.status : 502, { ok: false, error: p.error || 'failed', message: (plain && p.message) || 'The points could not be changed. Try again in a moment.', points: p.points });
    }
    const points = Number(out.payload.points) || 0;
    await data.patchMember(id, { points, ...(delta > 0 ? { last_visit_at: new Date().toISOString() } : {}) });
    return send(res, 200, { ok: true, id, delta, points });
  }

  return async function handler(req, res) {
    const cfg = shop(env);
    const q = new URL(req.url || '/', 'http://local').searchParams;
    const view = String(q.get('view') || '');

    if (req.method === 'GET' && view === 'session') {
      return send(res, 200, { ok: true, on: dauth.configured(env), signedIn: dauth.sessionOk(req, env), name: cfg.name, tz: cfg.tz });
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return send(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    if (!dauth.configured(env)) return send(res, 503, { ok: false, error: 'not_configured', message: 'The dashboard is not switched on for this site.' });

    const body = req.method === 'POST' ? readBody(req) : {};
    const action = String(body.action || '');
    if (req.method === 'POST') {
      // A form on another site cannot send JSON, and SameSite=Strict keeps the cookie off it anyway.
      if (!String((req.headers || {})['content-type'] || '').toLowerCase().includes('application/json')) return send(res, 415, { ok: false, error: 'json_only' });
      if (action === 'login') {
        const r = dauth.login(req, body.pin, { env });
        if (!r.ok) { log({ event: 'login_refused', status: r.status }); return send(res, r.status, r.body); }
        log({ event: 'login' });
        return send(res, 200, { ok: true, name: cfg.name, tz: cfg.tz }, { 'Set-Cookie': r.cookie });
      }
      if (action === 'logout') return send(res, 200, { ok: true }, { 'Set-Cookie': dauth.cookieHeader('', { clear: true }) });
    }

    if (!dauth.sessionOk(req, env)) return send(res, 401, { ok: false, error: 'signed_out', message: 'Sign in again.' });
    if (!db.enabled()) return send(res, 503, { ok: false, error: 'not_configured', message: 'The members database is not configured yet.' });

    try {
      if (req.method === 'POST') {
        if (action === 'adjust') return await adjust(body, res, cfg);
        return send(res, 400, { ok: false, error: 'unknown_action' });
      }

      if (view === 'overview') {
        const rows = await loadMembers({ force: q.get('fresh') === '1' });
        const o = await data.overview(rows, { range: String(q.get('range') || '30d'), tz: cfg.tz, env, getSeries: deps.getSeries, getTotals: deps.getTotals });
        return send(res, 200, { ok: true, name: cfg.name, redeemCost: cfg.redeemCost, maxDelta: cfg.maxDelta, tz: cfg.tz, standing: data.standing(rows, { redeemCost: cfg.redeemCost }), ...o });
      }
      if (view === 'customers') {
        const rows = await loadMembers();
        return send(res, 200, {
          ok: true, redeemCost: cfg.redeemCost, maxDelta: cfg.maxDelta,
          ...data.listCustomers(rows, { q: q.get('q') || '', filter: q.get('filter') || 'all', sort: q.get('sort') || 'name', dir: q.get('dir') || '', page: q.get('page') || 1, size: q.get('size') || 50, redeemCost: cfg.redeemCost }),
        });
      }
      if (view === 'customer') {
        const id = String(q.get('id') || '');
        if (!UUID.test(id)) return send(res, 400, { ok: false, error: 'invalid' });
        const member = await getById(id);
        if (!member) return send(res, 404, { ok: false, error: 'member_not_found' });
        let events = null;
        try { events = await data.customerHistory(member, { listMemberEvents: deps.listMemberEvents }); } catch { events = null; }
        // Their last stamp is the later of the row's own date and the newest stamp in the history just read:
        // the row's date has only been kept since the cards became ours (see withVisits in lib/dashboard-data.js).
        const stamp = (events || []).find((e) => e.action === 'add');
        const shown = stamp ? { ...member, last_visit_at: data.later(member.last_visit_at, stamp.at) } : member;
        return send(res, 200, { ok: true, redeemCost: cfg.redeemCost, maxDelta: cfg.maxDelta, customer: data.customer(shown), history: events });
      }
      if (view === 'history') {
        const rows = await loadMembers();
        return send(res, 200, { ok: true, ...(await data.history(rows, { type: q.get('type') || 'all', page: q.get('page') || 1, size: q.get('size') || 50, rest: deps.rest })) });
      }
      return send(res, 400, { ok: false, error: 'unknown_view' });
    } catch (err) {
      log({ event: 'failed', view, action, status: err.status, message: err.message });
      return send(res, err.status === 0 ? 503 : 502, { ok: false, error: 'db_error', message: 'The loyalty records did not answer. Try again in a moment.' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
module.exports._internals = { shop, callScanner, settledOrTimeout };
