'use strict';

/**
 * Loyalty Scanner API - replaces the Make.com webhook.
 *
 * The scanner page POSTs the same three payloads it always has:
 *   { action: 'lookup_customer', qr_data }
 *   { action: 'add_points',      qr_data, points }
 *   { action: 'redeem_points',   qr_data, points_to_remove }
 *
 * Every response carries a top-level `points` field (the member's balance
 * after the action) because that is the key the page reads.
 */

const passkit = require('../lib/passkit');
const ledger = require('../lib/ledger');
const members = require('../lib/members');
const nativeScan = require('../lib/native-scan');
const { db: defaultDb } = require('../lib/db');
const { after } = require('../lib/after');

const SOURCE_TAG = 'loyalty-scanner';

function positiveInt(value, fallback) {
  const n = typeof value === 'string' ? parseInt(value, 10) : Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * The balance PassKit reported, or null when it cannot be read.
 *
 * num() answers 0 for anything unreadable. That is tolerable in the response
 * the page displays, but it must not reach the legacy mirror: there the value
 * is written over an imported member's row as an absolute balance, so an
 * unreadable answer became a zeroed customer, pushed to their phone, with
 * nothing in the ledger to reconstruct the old balance from. "Amounts that
 * cannot be read are null, not 0" -- CLAUDE.md, and this is why.
 */
const readableBalance = members.readAmount;

/** The scanner's settings. api/dashboard.js reads them too, so a points change there has the till's limit. */
function settings(env = process.env) {
  return {
    redeemCost: positiveInt(env.LOYALTY_REDEEM_COST, positiveInt(require('../lib/brand').brand(env).redeemCost, 9)),
    maxPointsPerScan: positiveInt(env.LOYALTY_MAX_POINTS_PER_SCAN, 99),
    idMode: (env.PASSKIT_ID_MODE || 'id').toLowerCase(),
  };
}

/**
 * The client's idempotency key for this action, namespaced so it can never
 * collide with a PassKit event id in the same unique column. Anything missing
 * or oversized simply means "no key", and the row is written unconditionally.
 */
function requestKey(body) {
  const raw = typeof body.request_id === 'string' ? body.request_id.trim() : '';
  return raw && raw.length <= 64 ? `scan:${raw}` : null;
}

function readBody(req) {
  if (req.body == null) return {};
  if (typeof req.body === 'object') return req.body;
  try {
    return JSON.parse(req.body);
  } catch {
    return {};
  }
}

/**
 * Turn whatever the QR code contained into a PassKit member reference.
 * PassKit member passes encode the member id by default. We also tolerate
 * a JSON blob or a URL whose last path segment is the id.
 */
function memberRefFromQr(raw, idMode) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;

  if (s[0] === '{') {
    try {
      const o = JSON.parse(s);
      const id = o.id || o.memberId || o.member_id || o.passkitId;
      if (typeof id === 'string' && id.trim()) return { id: id.trim() };
      const ext = o.externalId || o.external_id;
      if (typeof ext === 'string' && ext.trim()) return { externalId: ext.trim() };
    } catch {
      /* not JSON, fall through */
    }
  }

  if (/^https?:\/\//i.test(s)) {
    try {
      const last = new URL(s).pathname.split('/').filter(Boolean).pop();
      if (last) s = last;
    } catch {
      /* keep raw string */
    }
  }

  if (s.length > 200) return null;
  return idMode === 'externalid' ? { externalId: s } : { id: s };
}

const EARN_EVENT = 'EVENT_MEMBER_POINTS_EARNED';
const BURN_EVENT = 'EVENT_MEMBER_POINTS_BURNED';

function humanizeTier(tierId) {
  if (!tierId || typeof tierId !== 'string') return null;
  return tierId.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function summarizeMember(m) {
  const p = m.person || {};
  const name = p.displayName || [p.forename, p.surname].filter(Boolean).join(' ') || null;
  const photo = typeof m.profileImage === 'string' && /^https?:\/\//i.test(m.profileImage) ? m.profileImage : null;
  return {
    id: m.id || null,
    externalId: m.externalId || null,
    name,
    tier: m.tierId || null,
    tierName: humanizeTier(m.tierId),
    status: m.status || null,
    points: num(m.points),
    joined: m.created || null,
    photo,
  };
}

/**
 * Visit history from PassKit's member event log. One "visit" is one
 * points-earned event (one Add Points tap), not one point.
 */
function summarizeHistory(events, points, meta) {
  meta = meta || {};
  if (!Array.isArray(events)) {
    return { recorded: false, visits: 0, lastVisit: null, firstVisitOn: null, redemptions: 0, lastRedeem: null, firstVisit: false, retentionDays: null, partial: false };
  }
  const earned = [];
  const burned = [];
  let retentionDays = null;
  for (const e of events) {
    const at = Date.parse((e && (e.date || e.created)) || '');
    if (!Number.isFinite(at)) continue;
    if (e.eventType === EARN_EVENT) earned.push(at);
    else if (e.eventType === BURN_EVENT) burned.push(at);
    // PassKit prunes events after the programme's retention window; the
    // window is visible on each event as retainedUntilDate - date.
    const until = Date.parse(e.retainedUntilDate || '');
    if (Number.isFinite(until) && until > at) {
      const days = Math.round((until - at) / 86400000);
      if (days > 0 && days < 3650 && (retentionDays === null || days < retentionDays)) retentionDays = days;
    }
  }
  earned.sort((a, b) => b - a);
  burned.sort((a, b) => b - a);
  const iso = (ms) => new Date(ms).toISOString();
  return {
    recorded: true,
    partial: Boolean(meta.partial),
    retentionDays,
    visits: earned.length,
    lastVisit: earned.length ? iso(earned[0]) : null,
    firstVisitOn: earned.length ? iso(earned[earned.length - 1]) : null,
    redemptions: burned.length,
    lastRedeem: burned.length ? iso(burned[0]) : null,
    // A member with no earn events and no points has genuinely never bought
    // anything. No events but a balance means history predates the log.
    firstVisit: earned.length === 0 && num(points) === 0,
  };
}

// PassKit does not document which filter field selects a member's events on
// the programme-level list, so we try the likely names once and remember
// the one that works for the life of this function instance.
// Verified in production on 2026-09-22: PassKit accepts `member.id`.
const MEMBER_FILTER_CANDIDATES = ['member.id', 'memberId', 'id'];
const PAGE_SIZE = 1000;
const MAX_PAGES = 5;
let workingMemberFilter = null;
let cachedProgramId = process.env.PASSKIT_PROGRAM_ID || null;

function memberFilter(field, memberId) {
  return {
    condition: 'AND',
    fieldFilters: [{ filterField: field, filterValue: memberId, filterOperator: 'eq' }],
  };
}

function belongsTo(events, memberId) {
  return events.every((e) => !e || !e.member || !e.member.id || e.member.id === memberId);
}

async function fetchAllEventsViaProgram(programId, memberId, field) {
  const all = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await passkit.listProgramEvents(programId, {
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
      filterGroups: [memberFilter(field, memberId)],
    });
    if (!belongsTo(chunk, memberId)) {
      const err = new Error(`filter "${field}" returned other members' events`);
      err.ignoredFilter = true;
      throw err;
    }
    all.push(...chunk);
    if (chunk.length < PAGE_SIZE) break;
  }
  return all;
}

/**
 * Returns { events, partial } or { events: null } when nothing worked.
 */
async function fetchEvents(memberId, programId, log) {
  if (programId) {
    const candidates = workingMemberFilter ? [workingMemberFilter] : MEMBER_FILTER_CANDIDATES;
    for (const field of candidates) {
      try {
        const events = await fetchAllEventsViaProgram(programId, memberId, field);
        if (workingMemberFilter !== field) log({ info: 'member_filter', field });
        workingMemberFilter = field;
        return { events, partial: false };
      } catch (err) {
        const retryable = err.ignoredFilter || (err instanceof passkit.PassKitError && err.status === 400);
        log({ warn: 'member_filter_failed', field, status: err.status, message: err.message });
        if (!retryable) break;
      }
    }
  }
  // Fallback: per-member route, capped at PassKit's default page.
  try {
    const events = await passkit.listEventsForMember(memberId);
    return { events, partial: events.length >= 25 };
  } catch (err) {
    log({ warn: 'events_unavailable', status: err.status, message: err.message });
    return { events: null, partial: false };
  }
}

function eventDetails(action, amount) {
  const sign = action === 'add_points' ? '+' : '-';
  return {
    externalServiceId: SOURCE_TAG,
    notes: `Loyalty Scanner: ${sign}${amount} point${amount === 1 ? '' : 's'}`,
    metaData: { source: SOURCE_TAG, action },
  };
}

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

/**
 * Respond first, record second.
 *
 * The ledger is our own analytics, never the balance, so it must not sit in
 * front of a scan: an unhealthy Supabase used to add its whole timeout to
 * every single scan, and staff who think the tap failed tap again.
 *
 * The write is registered with the platform (lib/after.js) *before* the
 * response goes out, because Vercel may freeze the function the moment
 * res.end() flushes -- registering afterwards would hold only for as long as
 * nobody ever puts an `await` between the two statements. The write itself
 * still starts after the reply: it runs in a microtask, which drains once this
 * function has returned and res.end() has flushed, so the queue waits for
 * PassKit alone.
 *
 * The promise is returned because callers await it to know the write landed:
 * scripts/dev-server.mjs awaits the handler, and test/loyalty.test.js awaits
 * this promise directly. On Vercel, waitUntil is what keeps it alive.
 * recordEvent never throws.
 */
function respondThenRecord(res, payload, event, log, alsoAfter) {
  // `alsoAfter` (optional, a function) is more after-reply work folded into
  // the same registration: the PassKit-to-members mirror during the overlap.
  //
  // allSettled, not all: all rejects on the first rejection, after() catches
  // that, its promise resolves, and the platform may freeze the invocation
  // while the other job is still in flight. recordEvent is documented never
  // to throw and mirrorLegacy catches its own errors, so the two behave the
  // same today -- but that is an invariant written in two other files, and
  // allSettled does not depend on it.
  const recorded = after(
    Promise.resolve().then(() => Promise.allSettled([ledger.recordEvent(event, { log }), alsoAfter ? alsoAfter() : null])),
    { log }
  );
  send(res, 200, payload);
  return recorded;
}

// How long a PassKit scan waits for the retired check below, and no longer.
const RETIRED_CHECK_MS = 800;

/**
 * Our row for a PassKit card we have taken out of PassKit, asked BEFORE
 * PassKit is. A retired card's balance is ours alone, and PassKit cannot be
 * relied on to refuse it: a soft delete, a delete that did not happen or a
 * restored record answers 200, takes the stamp ours never sees, and hands
 * back a figure our stamps have long passed. So the mark decides, not
 * PassKit's answer.
 *
 * Never rejects. null on any doubt (no database, not ours, not retired, an
 * error, slower than RETIRED_CHECK_MS) and the scan goes to PassKit as before:
 * retiredMember still answers a PassKit failure from our row, and
 * mirrorLegacy never writes PassKit's figure over a retired one.
 */
function retiredFirst(ref, log) {
  if (!ref || !ref.id || !defaultDb.enabled()) return Promise.resolve(null);
  let timer;
  const read = members.findByPasskitId(ref.id).then(
    (m) => (m && m.passkit_retired_at ? m : null),
    (e) => { log({ warn: 'retired_check_failed', message: e.message }); return null; }
  );
  const late = new Promise((resolve) => {
    timer = setTimeout(() => { log({ warn: 'retired_check_slow', ms: RETIRED_CHECK_MS }); resolve(null); }, RETIRED_CHECK_MS);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

/**
 * The member behind a PassKit card that PassKit could not serve, when the
 * scan may be answered from our own records instead:
 *  - PassKit says there is no such member (404) and we hold one under that
 *    PassKit id, or
 *  - we marked the card as taken out of PassKit (passkit_retired_at), whatever
 *    PassKit answered. retiredFirst normally serves such a card before
 *    PassKit is asked; this is the net for when that check could not answer.
 * Any other PassKit failure for a card PassKit still holds is NOT answered
 * from our records: PassKit is that card's balance of record, and stamping
 * our copy while PassKit is merely unwell would split the two.
 * Never throws: on any doubt the caller falls through to the PassKit error.
 */
async function retiredMember(ref, err, log) {
  try {
    if (!ref || !ref.id || !defaultDb.enabled()) return null;
    if (err.status === 401 || err.status === 403) return null;
    const member = await members.findByPasskitId(ref.id);
    if (!member) return null;
    if (!member.passkit_retired_at && err.status !== 404) return null;
    log({ passkit_retired: true, marked: Boolean(member.passkit_retired_at), passkitStatus: err.status });
    return member;
  } catch (e) {
    log({ warn: 'retired_lookup_failed', message: e.message });
    return null;
  }
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.end();
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return send(res, 405, { ok: false, error: 'method_not_allowed' });
  }

  const cfg = settings();
  const body = readBody(req);
  const action = String(body.action || '').toLowerCase();
  const ref = memberRefFromQr(body.qr_data, cfg.idMode);
  const requestId = requestKey(body);
  const started = Date.now();
  const log = (extra) =>
    console.log(JSON.stringify({ src: SOURCE_TAG, action, ref, ms: Date.now() - started, ...extra }));

  // Our own passes carry "LBM:<member id>" in the QR and never touch
  // PassKit; everything else is a PassKit pass and takes the path below.
  const nativeId = members.memberIdFromQr(body.qr_data);
  if (nativeId) return nativeScan.handle(nativeId, { action, body, cfg, res, requestId, log });

  // A cafe that never had PassKit passes has nothing below to fall through
  // to, and staff were told "PASSKIT_API_KEY and PASSKIT_API_SECRET must be
  // set" for a code that was simply somebody else's card.
  const shop = require('../lib/brand').brand();
  if (!shop.passkit) {
    log({ warn: 'not_our_card' });
    return send(res, 404, { ok: false, error: 'member_not_found', message: `That is not ${/^[aeio]/i.test(shop.name) ? 'an' : 'a'} ${shop.name} loyalty card.` });
  }

  if (!ref) {
    return send(res, 400, { ok: false, error: 'missing_qr_data', message: 'Scan a customer QR code first.' });
  }

  // Is this a card we have taken out of PassKit? Asked alongside PassKit's
  // reads, and before its writes (an earn or burn cannot be taken back).
  const known = ['lookup_customer', 'add_points', 'remove_points', 'redeem_points'].includes(action);
  const retiredCheck = known ? retiredFirst(ref, log) : Promise.resolve(null);
  const ours = (member) => {
    log({ passkit_retired: true, marked: true, askedPassKit: false });
    return nativeScan.handle(member.id, { action, body, cfg, res, requestId, log });
  };
  // A PassKit read started before the answer is in; dropped for a retired card.
  const readAlongside = () => {
    const p = passkit.getMember(ref);
    p.catch(() => {}); // awaited below, or not at all: never an unhandled rejection
    return p;
  };

  try {
    if (action === 'lookup_customer') {
      // Once we know the programme id (env, or remembered from an earlier
      // scan) the member record and the event log are fetched side by side.
      const eventsEarly = ref.id && cachedProgramId ? fetchEvents(ref.id, cachedProgramId, log) : null;
      const rawRead = readAlongside();
      const retired = await retiredCheck;
      if (retired) return ours(retired);
      const raw = await rawRead;
      const member = summarizeMember(raw);
      if (raw.programId) cachedProgramId = raw.programId;
      const fetched = eventsEarly ? await eventsEarly : member.id ? await fetchEvents(member.id, raw.programId || cachedProgramId, log) : { events: null };
      const history = summarizeHistory(fetched.events, member.points, { partial: fetched.partial });
      log({
        points: member.points,
        events: fetched.events ? fetched.events.length : 'unavailable',
        partial: fetched.partial || false,
        visits: history.visits,
        lastVisit: history.lastVisit,
        retentionDays: history.retentionDays,
      });
      return respondThenRecord(
        res,
        // The page needs these to label its own buttons; the server still
        // decides what a redemption costs and what it will accept.
        {
          ok: true,
          action,
          points: member.points,
          member,
          history,
          settings: { redeemCost: cfg.redeemCost, maxPointsPerScan: cfg.maxPointsPerScan },
        },
        { action: 'lookup', memberId: member.id, requestId },
        log
      );
    }

    if (action === 'add_points') {
      const points = positiveInt(body.points, 0);
      if (!points || points > cfg.maxPointsPerScan) {
        return send(res, 400, {
          ok: false,
          error: 'invalid_points',
          message: `points must be a whole number between 1 and ${cfg.maxPointsPerScan}.`,
        });
      }
      const retired = await retiredCheck;
      if (retired) return ours(retired);
      const result = await passkit.earnPoints(ref, points, eventDetails(action, points));
      const balance = num(result.points);
      log({ added: points, points: balance });
      return respondThenRecord(
        res,
        { ok: true, action, added: points, points: balance },
        { action: 'add', memberId: ref.id || result.id || null, points, requestId },
        log,
        () => nativeScan.mirrorLegacy({ passkitMemberId: ref.id || result.id || null, balance: readableBalance(result.points), visited: true, log })
      );
    }

    if (action === 'remove_points') {
      // Staff correction: take points off a customer (PassKit burn) without a redemption.
      const points = positiveInt(body.points, 0);
      if (!points || points > cfg.maxPointsPerScan) {
        return send(res, 400, {
          ok: false,
          error: 'invalid_points',
          message: `points must be a whole number between 1 and ${cfg.maxPointsPerScan}.`,
        });
      }
      const beforeRead = readAlongside();
      const retired = await retiredCheck;
      if (retired) return ours(retired);
      const before = summarizeMember(await beforeRead);
      if (before.points < points) {
        log({ denied: 'insufficient_points', balance: before.points, remove: points });
        return send(res, 409, {
          ok: false,
          error: 'insufficient_points',
          message: `Customer has ${before.points} point${before.points === 1 ? '' : 's'}, cannot remove ${points}.`,
          points: before.points,
        });
      }
      const result = await passkit.burnPoints(ref, points, eventDetails(action, points));
      const balance = num(result.points);
      log({ removed: points, points: balance });
      return respondThenRecord(
        res,
        { ok: true, action, removed: points, points: balance },
        { action: 'remove', memberId: before.id || ref.id || null, points, requestId },
        log,
        () => nativeScan.mirrorLegacy({ passkitMemberId: before.id || ref.id || null, balance: readableBalance(result.points), log })
      );
    }

    if (action === 'redeem_points') {
      // The server decides the redemption cost; the client value is only logged.
      const cost = cfg.redeemCost;
      const requested = positiveInt(body.points_to_remove, null);
      const beforeRead = readAlongside();
      const retired = await retiredCheck;
      if (retired) return ours(retired);
      const before = summarizeMember(await beforeRead);
      if (before.points < cost) {
        log({ denied: 'insufficient_points', balance: before.points, cost, requested });
        return send(res, 409, {
          ok: false,
          error: 'insufficient_points',
          message: `Customer has ${before.points} point${before.points === 1 ? '' : 's'}, needs ${cost} to redeem.`,
          points: before.points,
          required: cost,
        });
      }
      const result = await passkit.burnPoints(ref, cost, eventDetails(action, cost));
      const balance = num(result.points);
      log({ redeemed: cost, requested, points: balance });
      return respondThenRecord(
        res,
        { ok: true, action, redeemed: cost, points: balance },
        { action: 'redeem', memberId: before.id || ref.id || null, points: cost, requestId },
        log,
        () => nativeScan.mirrorLegacy({ passkitMemberId: before.id || ref.id || null, balance: readableBalance(result.points), log })
      );
    }

    return send(res, 400, {
      ok: false,
      error: 'unknown_action',
      message: 'action must be lookup_customer, add_points, remove_points or redeem_points.',
    });
  } catch (err) {
    if (err instanceof passkit.PassKitError) {
      log({ error: 'passkit', status: err.status, message: err.message, path: err.path });
      // A card we have taken out of PassKit is still in the customer's Wallet
      // and still shows the same QR. PassKit no longer knows it; our members
      // table does, with the balance, so the scan is served from there.
      const retired = await retiredMember(ref, err, log);
      if (retired) return nativeScan.handle(retired.id, { action, body, cfg, res, requestId, log });
      if (err.status === 404) {
        return send(res, 404, { ok: false, error: 'member_not_found', message: 'No loyalty member matches this QR code.' });
      }
      if (err.status === 401 || err.status === 403) {
        return send(res, 502, {
          ok: false,
          error: 'passkit_auth',
          message: 'PassKit rejected our credentials. Check PASSKIT_API_KEY / PASSKIT_API_SECRET.',
        });
      }
      return send(res, 502, { ok: false, error: 'passkit_error', message: err.message });
    }
    if (err instanceof passkit.ConfigError) {
      log({ error: 'config', message: err.message });
      return send(res, 500, { ok: false, error: 'not_configured', message: err.message });
    }
    console.error(err);
    return send(res, 500, { ok: false, error: 'internal', message: 'Unexpected error.' });
  }
};

module.exports.settings = settings;
module.exports._internals = { memberRefFromQr, summarizeMember, summarizeHistory, humanizeTier, positiveInt, requestKey, readableBalance };
