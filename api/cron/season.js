'use strict';

/**
 * GET /api/cron/season      called by Vercel Cron (vercel.json), header: Authorization: Bearer <CRON_SECRET>
 *
 * The artwork set changes by date (PASS_THEME=auto: Christmas through
 * December, see resolveTheme in lib/pass.js), and the server switches by
 * itself at the shop's midnight. A card already in a Wallet does not: it
 * re-downloads only when it is told to. On 1 Dec 2026 nothing told it, and
 * every customer's card kept the old picture until the refresh was run by
 * hand that afternoon. This is that nudge, on a timer.
 *
 * Each run:
 *  1. Is today (shop clock) the first day of a different theme from
 *     yesterday's? If not, it answers and does nothing. That is every run on
 *     every ordinary day.
 *  2. Otherwise it finds the customers who hold a card (an iPhone
 *     registration or a Google card) whose pass has not changed since the
 *     shop's midnight, and refreshes as many as fit in its time budget:
 *     the same three steps as /api/admin/refresh (mark changed, push, Google).
 *
 * It keeps no cursor: "not changed since midnight" is the cursor, so a run
 * that is cut short, fails half way or is repeated simply leaves the rest
 * for the next run, and a card already refreshed is never pushed twice.
 * Customers without a card on a phone are skipped: there is nothing to tell.
 *
 * The card is marked changed before the push (the phone asks "what changed"
 * when pushed, so it must already be), which made a failed push final: the
 * card was no longer stale and no later run tried it again. A card whose push
 * every device refused is put back (pass_updated_at as it was), so the next
 * run retries it. The last run of the night (05:55 UTC, vercel.json) logs an
 * error if any card is still waiting, since nothing else will reach it until
 * someone runs ?force=1.
 *
 * ?force=1 with the admin secret (x-admin-secret) treats today as a change
 * day: the hand-run for a theme changed by env var, or a missed day.
 */

const crypto = require('crypto');
const auth = require('../../lib/auth');
const members = require('../../lib/members');
const apns = require('../../lib/apns');
const gwallet = require('../../lib/gwallet');
const passLib = require('../../lib/pass');
const { db: defaultDb } = require('../../lib/db');
const { brand } = require('../../lib/brand');

const BUDGET_MS = 40000;          // the function may run 60 s; stop taking new cards well before
// Minutes past midnight UTC of the last run in vercel.json's schedule
// ("10,25,40,55 0-5"); test/cron-season.test.js fails if the two part.
const LAST_RUN_UTC_MIN = 5 * 60 + 55;
// La Bottega's clock. A handler run reads the cafe's own (lib/brand.js): Orto's midnight is four hours before London's.
const TZ = 'Europe/London';
const DAY_MS = 24 * 60 * 60 * 1000;
const enc = encodeURIComponent;

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

/** The instant of the most recent midnight on the shop's clock. */
function shopMidnight(now = new Date(), tz = TZ) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' }).formatToParts(now);
  const n = (t) => Number(parts.find((x) => x.type === t).value);
  const since = ((n('hour') * 60 + n('minute')) * 60 + n('second')) * 1000 + now.getMilliseconds();
  return new Date(now.getTime() - since);
}

/** { changed, theme, was }: today's theme against yesterday's, both on the shop's clock. */
function themeChange(value, now = new Date(), b = brand()) {
  const theme = passLib.resolveTheme(value, now, b.timezone, b.seasons);
  const was = passLib.resolveTheme(value, new Date(now.getTime() - DAY_MS), b.timezone, b.seasons);
  return { changed: theme !== was, theme, was };
}

function bearerOk(req, env) {
  const expected = String((env && env.CRON_SECRET) || '');
  const h = req.headers || {};
  const got = String(h.authorization || h.Authorization || '');
  if (!expected || !got.startsWith('Bearer ')) return false;
  const a = crypto.createHash('sha256').update(got.slice(7)).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Every row of a query, 1000 at a time (PostgREST caps a page). */
async function selectAll(db, table, query) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const rows = await db.select(table, `${query}&limit=1000&offset=${offset}`);
    if (!Array.isArray(rows) || !rows.length) break;
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

/**
 * Members who hold a card on a phone and whose pass has not changed since
 * `since`: the ones a theme change still has to reach. Ordered by serial so
 * two overlapping runs start on the same cards rather than different ones.
 */
async function staleCardHolders(since, { db = defaultDb } = {}) {
  const stale = `or=(pass_updated_at.is.null,pass_updated_at.lt.${enc(since.toISOString().replace(/\.\d{3}Z$/, 'Z'))})`;
  const cols = 'select=id,pass_serial,points,full_name,gwallet_object_id,pass_updated_at';
  const byserial = new Map();
  for (const r of await selectAll(db, 'members', `${cols}&gwallet_object_id=not.is.null&${stale}&order=pass_serial.asc`)) byserial.set(r.pass_serial, r);
  const regs = await selectAll(db, 'pass_registrations', 'select=pass_serial&order=pass_serial.asc');
  const serials = [...new Set(regs.map((r) => r.pass_serial).filter(Boolean))].filter((s) => !byserial.has(s));
  for (let i = 0; i < serials.length; i += 80) {
    const list = serials.slice(i, i + 80).map((s) => `"${String(s).replace(/["\\]/g, '')}"`).join(',');
    for (const r of await selectAll(db, 'members', `${cols}&pass_serial=in.(${enc(list)})&${stale}&order=pass_serial.asc`)) byserial.set(r.pass_serial, r);
  }
  return [...byserial.values()].sort((a, b) => (a.pass_serial < b.pass_serial ? -1 : 1));
}

/**
 * Put a card back among the stale ones: pass_updated_at as it was before this
 * run touched it. Only while it is still our touch -- a scan in between sets
 * pass_updated_at too, and undoing that would hide a new balance from the
 * phone. Answers whether the card was put back.
 */
async function untouchPass(row, previous, { db = defaultDb } = {}) {
  if (!row || !row.pass_serial || !row.pass_updated_at) return false;
  const rows = await db.update('members', `pass_serial=eq.${enc(row.pass_serial)}&pass_updated_at=eq.${enc(row.pass_updated_at)}`, { pass_updated_at: previous || null });
  return Array.isArray(rows) ? rows.length > 0 : Boolean(rows);
}

function createHandler(deps = {}) {
  const db = deps.db || defaultDb;
  return async function handler(req, res) {
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { ok: false, error: 'method_not_allowed' }); }
    const env = deps.env || process.env;
    const now = deps.now ? deps.now() : new Date();
    const clock = deps.clock || Date.now;
    const started = clock();
    const log = (f) => console.log(JSON.stringify({ src: 'cron-season', ...f }));

    const force = /[?&]force=1(&|$)/.test(String(req.url || ''));
    if (force) {
      const gate = auth.requireAdmin(req, { env });
      if (gate) return send(res, gate.status, gate.body);
    } else if (!bearerOk(req, env)) {
      // No CRON_SECRET set means nobody can call this, which is the safe way to be unconfigured.
      return send(res, 401, { ok: false, error: 'unauthorized' });
    }
    if (!db.enabled()) return send(res, 503, { ok: false, error: 'not_configured', message: 'The members database is not configured yet.' });

    const cafe = brand(env);
    const change = themeChange(env.PASS_THEME, now, cafe);
    if (!change.changed && !force) return send(res, 200, { ok: true, changeDay: false, theme: change.theme });

    try {
      const since = shopMidnight(now, cafe.timezone);
      const stale = await (deps.staleCardHolders || staleCardHolders)(since, { db });
      if (!stale.length) {
        log({ event: 'nothing_left', theme: change.theme });
        return send(res, 200, { ok: true, changeDay: true, theme: change.theme, was: change.was, refreshed: 0, left: 0 });
      }
      // The Google card's design lives on its class; one PUT covers every card.
      let classSynced = false;
      const gw = (deps.gwalletSettings || gwallet.settings)(env);
      if (gw && gw.enabled) {
        try { await (deps.syncClass || gwallet.syncClass)(gw, deps); classSynced = true; } catch (err) { log({ warn: 'class_sync_failed', status: err.status, message: err.message }); }
      }
      const touch = deps.touchPass || members.touchPass;
      const push = deps.pushPassUpdate || apns.pushPassUpdate;
      const syncGoogle = deps.syncGoogle || gwallet.syncAfterChange;
      const untouch = deps.untouchPass || untouchPass;
      const totals = { refreshed: 0, sent: 0, failed: 0, google: 0, retrying: 0 };
      for (const m of stale) {
        if (clock() - started > BUDGET_MS) break;
        const row = await touch(m.pass_serial, { ...deps, db });
        if (!row) continue;
        const summary = await push(m.pass_serial, { ...deps, db, log });
        const google = await syncGoogle(row, { ...deps, db, log });
        totals.sent += summary.sent || 0; totals.failed += summary.failed || 0; if (google) totals.google += 1;
        // Every device refused it: the phone still shows the old artwork.
        if (!summary.sent && summary.failed > 0) {
          let back = false;
          try { back = await untouch(row, m.pass_updated_at, { ...deps, db }); } catch (err) { log({ warn: 'untouch_failed', serial: m.pass_serial, message: err.message }); }
          if (back) { totals.retrying += 1; continue; }
        }
        totals.refreshed += 1;
      }
      const left = stale.length - totals.refreshed;
      log({ event: 'refreshed', theme: change.theme, was: change.was, ...totals, left, classSynced, forced: force });
      const reply = { ok: true, changeDay: true, theme: change.theme, was: change.was, ...totals, left, classSynced };
      if (left > 0 && now.getUTCHours() * 60 + now.getUTCMinutes() >= LAST_RUN_UTC_MIN) {
        // No scheduled run follows this one tonight: say so where a failure is seen.
        console.error(JSON.stringify({ src: 'cron-season', event: 'cards_still_waiting', theme: change.theme, left, retrying: totals.retrying, message: 'Cards still show the old artwork after the last run. Run /api/cron/season?force=1 with the admin secret.' }));
        reply.warning = 'cards_still_waiting';
      }
      return send(res, 200, reply);
    } catch (err) {
      log({ event: 'failed', status: err.status, message: err.message });
      return send(res, err.status === 0 ? 503 : 502, { ok: false, error: 'db_error', message: err.message });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
module.exports._internals = { shopMidnight, themeChange, bearerOk, staleCardHolders, untouchPass, BUDGET_MS, LAST_RUN_UTC_MIN };
