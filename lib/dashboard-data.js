'use strict';

/**
 * What the owner's dashboard reads (api/dashboard.js).
 *
 * Customers: the whole `members` table is walked once (a keyset scan, 1,000
 * rows a page, the columns below only) and kept for a minute per instance.
 * Search, sorting, the totals and the sign-up trend are then plain
 * JavaScript over that copy. There is no SQL to add for it, which matters
 * because every cafe has its own database; the cost is that a list can be up
 * to a minute behind the till. A balance changed from the dashboard itself is
 * patched into the copy at once (see patchMember).
 *
 * Beside that copy goes what the scan history says about each customer: the
 * days they were given a stamp or claimed a free drink (their visits), how
 * many free drinks, and when the last of each was. That is one call to
 * member_visits, a function in the cafe's database (migration 016, and each
 * cafe's own copy of it): tens of thousands of rows are counted by customer
 * where they are kept, not read here a page at a time. Where the function is
 * not there yet, or does not answer, the counts are null and the page shows a
 * dash. Never a 0 that nobody counted.
 *
 * History and the stamp / free-drink trends come from `scan_events`, through
 * lib/ledger.js: scan_series for the trends, a paged read for the list, and
 * scan_totals for the date the history starts (see recordsSince).
 */

const { db: defaultDb } = require('./db');
const ledger = require('./ledger');
const { readAmount } = require('./members');
const T = require('./time');

const COLUMNS = 'id,full_name,email,phone,points,status,source,passkit_member_id,pass_serial,consent_marketing,last_visit_at,created_at';
const VISITS_FN = 'member_visits';
const PAGE = 1000;
const MAX_PAGES = 100;
const TTL_MS = 60 * 1000;

let cache = null; // { at, key, rows, promise }

function cacheKey(env = process.env) {
  return `${env.SUPABASE_URL || ''}|${env.BRAND || ''}`;
}

async function walk(db) {
  const rows = [];
  let after = null;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const cursor = after ? `&id=gt.${encodeURIComponent(after)}` : '';
    const page = await db.select('members', `select=${COLUMNS}&order=id.asc&limit=${PAGE}${cursor}`);
    if (!Array.isArray(page) || !page.length) break;
    rows.push(...page);
    if (page.length < PAGE) break;
    after = page[page.length - 1].id;
  }
  return rows;
}

/**
 * What the scan history says about each customer, as member_visits returns
 * it: { "<member id>": [visits, free drinks, last stamp, last visit] }, days
 * counted on the shop's clock. A customer with nothing in the history is not
 * in it. null when it cannot be read; it never throws, because the customers
 * themselves must still list.
 */
async function loadVisits({ db = defaultDb, tz = 'Europe/London' } = {}) {
  try {
    const got = await db.rpc(VISITS_FN, { tz });
    return got && typeof got === 'object' && !Array.isArray(got) ? got : null;
  } catch (err) {
    console.log(JSON.stringify({ src: 'dashboard', event: 'visits_unavailable', status: err && err.status, message: err && err.message }));
    return null;
  }
}

/** The later of two dates, either of which may be missing. */
function later(a, b) {
  const x = Date.parse(a), y = Date.parse(b);
  if (!Number.isFinite(x)) return Number.isFinite(y) ? b : null;
  if (!Number.isFinite(y)) return a;
  return y > x ? b : a;
}
function sameDay(a, b, tz) {
  if (!a || !b) return false;
  try { return T.dateKey(T.localParts(new Date(a), tz)) === T.dateKey(T.localParts(new Date(b), tz)); } catch { return false; }
}

/**
 * Write onto each row what the scan history says about that customer:
 *
 *   visits        days they were given a stamp or claimed a free drink
 *   redeems       free drinks claimed
 *   last_seen_at  the last such day
 *
 * and move last_visit_at (the last stamp) forward where the history holds a
 * later stamp than the row does. The row's own date has only been kept since
 * the cafe's cards became ours, so a customer whose last stamp was on the
 * earlier card had none, and the page said "Never" over a history that showed
 * the stamp.
 *
 * `seen` null (not readable) leaves the three as null, which is "not known";
 * a customer missing from a history that was read has 0, which is known.
 */
function withVisits(rows, seen) {
  for (const m of rows) {
    if (!seen) { m.visits = null; m.redeems = null; m.last_seen_at = m.last_visit_at || null; continue; }
    const v = Array.isArray(seen[m.id]) ? seen[m.id] : [];
    m.visits = Number(v[0]) || 0;
    m.redeems = Number(v[1]) || 0;
    m.last_visit_at = later(m.last_visit_at, v[2]);
    m.last_seen_at = later(m.last_visit_at, v[3]);
  }
  return rows;
}

/** Every member row, newest copy at most a minute old, each with what the scan history says about them. `force` re-reads. */
async function loadMembers({ db = defaultDb, env = process.env, tz = 'Europe/London', now = Date.now(), force = false } = {}) {
  const key = cacheKey(env);
  if (!force && cache && cache.key === key && now - cache.at < TTL_MS) return cache.promise;
  const promise = Promise.all([walk(db), loadVisits({ db, tz })]).then(([rows, seen]) => withVisits(rows, seen));
  const entry = { at: now, key, tz, promise };
  cache = entry;
  // A failed walk must not be served for a minute.
  promise.catch(() => { if (cache === entry) cache = null; });
  return promise;
}

/**
 * Put a balance the dashboard just changed into the kept copy. A change that
 * adds points is a stamp (CLAUDE.md, "A change counts as a stamp"), so it is
 * a visit today as well: one more day, unless they were already in today.
 */
async function patchMember(id, patch) {
  if (!cache) return;
  const entry = cache;
  try {
    const rows = await entry.promise;
    const row = rows.find((r) => r.id === id);
    if (!row) return;
    const before = row.last_seen_at || null;
    Object.assign(row, patch);
    if (patch && patch.last_visit_at) {
      row.last_seen_at = later(before, patch.last_visit_at);
      if (typeof row.visits === 'number' && !sameDay(before, patch.last_visit_at, entry.tz)) row.visits += 1;
    }
  } catch { /* the next read walks again */ }
}
function dropCache() { cache = null; }

/** A name as the list shows it: the first word, and the rest. The sign-up page asks for one name field. */
function nameParts(full) {
  const words = String(full || '').trim().split(/\s+/).filter(Boolean);
  return { first: words[0] || '', last: words.slice(1).join(' ') };
}

/**
 * The shape a customer has on the page. An imported customer's created_at is
 * the import date, not the day they joined, so it is not offered as one.
 *
 * visits / redeems are null where the scan history was not read (see
 * withVisits). marketing is what they answered to "Keep me posted about
 * offers and news" on the sign-up page: true, false, or null for a customer
 * who was never asked there (moved over from the earlier card, or added by
 * staff). The column is false for those too, which is not a "no".
 */
function customer(m) {
  const imported = m.source === 'passkit-import';
  const { first, last } = nameParts(m.full_name);
  return {
    id: m.id,
    name: m.full_name || 'Member',
    first,
    last,
    email: m.email || null,
    phone: m.phone || null,
    points: Number(m.points) || 0,
    joined: imported ? null : m.created_at || null,
    imported,
    lastVisit: m.last_visit_at || null,
    lastSeen: m.last_seen_at || m.last_visit_at || null,
    visits: typeof m.visits === 'number' ? m.visits : null,
    redeems: typeof m.redeems === 'number' ? m.redeems : null,
    marketing: m.consent_marketing === true ? true : (m.source === 'join' ? false : null),
    active: m.status === 'active',
  };
}

const DAY = 86400000;

/**
 * A page of customers.
 * filter: all | new (joined on the sign-up page in the last 30 days) | ready (enough points for a free drink) | quiet (no visit in 90 days)
 * sort:   name | first | surname | points | visits | drinks | joined | last (stamp) | seen (visit)
 */
function listCustomers(rows, { q = '', filter = 'all', sort = 'name', dir = '', page = 1, size = 50, redeemCost = 9, now = Date.now() } = {}) {
  const needle = String(q || '').trim().toLowerCase().slice(0, 80);
  const digits = needle.replace(/[^0-9]/g, '');
  let out = rows;
  if (filter === 'new') out = out.filter((m) => m.source !== 'passkit-import' && Date.parse(m.created_at) >= now - 30 * DAY);
  else if (filter === 'ready') out = out.filter((m) => (Number(m.points) || 0) >= redeemCost);
  else if (filter === 'quiet') out = out.filter((m) => !m.last_visit_at || Date.parse(m.last_visit_at) < now - 90 * DAY);
  if (needle) {
    out = out.filter((m) => String(m.full_name || '').toLowerCase().includes(needle)
      || String(m.email || '').toLowerCase().includes(needle)
      || (digits.length >= 3 && String(m.phone || '').replace(/[^0-9]/g, '').includes(digits.replace(/^0/, ''))));
  }
  const WORDS = ['name', 'first', 'surname'];
  const s = [...WORDS, 'points', 'visits', 'drinks', 'joined', 'last', 'seen'].includes(sort) ? sort : 'name';
  const down = dir ? dir === 'desc' : !WORDS.includes(s);
  const val = {
    name: (m) => String(m.full_name || '').toLowerCase(),
    first: (m) => nameParts(m.full_name).first.toLowerCase(),
    surname: (m) => nameParts(m.full_name).last.toLowerCase(),
    points: (m) => Number(m.points) || 0,
    // a count nobody has is below every count there is
    visits: (m) => (typeof m.visits === 'number' ? m.visits : -1),
    drinks: (m) => (typeof m.redeems === 'number' ? m.redeems : -1),
    // imported customers have no join date of their own: they sort as the oldest
    joined: (m) => (m.source === 'passkit-import' ? 0 : Date.parse(m.created_at) || 0),
    last: (m) => Date.parse(m.last_visit_at) || 0,
    seen: (m) => Date.parse(m.last_seen_at || m.last_visit_at) || 0,
  }[s];
  out = out.slice().sort((a, b) => {
    const x = val(a), y = val(b);
    const c = x < y ? -1 : x > y ? 1 : String(a.id).localeCompare(String(b.id));
    return down ? -c : c;
  });
  const per = Math.max(1, Math.min(Number(size) || 50, 200));
  const p = Math.max(1, Math.floor(Number(page) || 1));
  return { total: out.length, page: p, size: per, rows: out.slice((p - 1) * per, p * per).map(customer) };
}

function standing(rows, { redeemCost = 9, now = Date.now() } = {}) {
  let points = 0, ready = 0, visited30 = 0;
  for (const m of rows) {
    const n = Number(m.points) || 0;
    points += n;
    if (n >= redeemCost) ready += 1;
    if (m.last_visit_at && Date.parse(m.last_visit_at) >= now - 30 * DAY) visited30 += 1;
  }
  return { customers: rows.length, pointsHeld: points, rewardReady: ready, visited30 };
}

const RANGES = { '7d': { days: 7 }, '30d': { days: 30 }, '90d': { days: 90 }, months: { months: true } };
const MAX_MONTHS = 12;

/**
 * Where a cafe's records begin. `events` is the first row in the scan history
 * and `signups` the first customer who joined on the sign-up page; either is
 * null when there is none yet. `earlier` says the cafe had a card scheme
 * before this one (customers were brought over from it), so there is older
 * history that is not in our records.
 *
 * The dashboard shows nothing from before these dates and says so. An empty
 * month in a chart reads as "nobody came", and "none in the period before"
 * as a fact, when the truth is that the old scheme's history is not here:
 * La Bottega's scan history starts on 14 July 2026, which is as far back as
 * PassKit's own log went on the day it was imported.
 *
 * The first scan-history date comes from scan_totals and is kept for an hour
 * per instance. It only moves if older history is ever loaded.
 */
const SINCE_TTL_MS = 60 * 60 * 1000;
let sinceCache = null; // { key, at, firstAt }

async function recordsSince(rows, { tz = 'Europe/London', env = process.env, now = Date.now(), getTotals = ledger.getTotals } = {}) {
  let signups = null, earlier = false;
  for (const m of rows) {
    if (m.source === 'passkit-import') { earlier = true; continue; }
    const at = Date.parse(m.created_at);
    if (at && (signups === null || at < signups)) signups = at;
  }
  // Only the real ledger call is kept: a stub in a test must not answer for the next test.
  const keep = getTotals === ledger.getTotals;
  const key = cacheKey(env);
  let events = null;
  if (keep && sinceCache && sinceCache.key === key && now - sinceCache.at < SINCE_TTL_MS) {
    events = sinceCache.firstAt;
  } else {
    try {
      const t = await getTotals(tz);
      const at = t && t.firstAt ? Date.parse(t.firstAt) : NaN;
      events = Number.isFinite(at) ? at : null;
      // An empty history is asked again next time: the first scan may be minutes away.
      if (keep && events !== null) sinceCache = { key, at: now, firstAt: events };
    } catch {
      events = null;
    }
  }
  return {
    events: events === null ? null : new Date(events).toISOString(),
    signups: signups === null ? null : new Date(signups).toISOString(),
    earlier,
  };
}

/** How many months the by-month view covers: from the month the records begin to this one, twelve at most. */
function monthsSpan(since, tz, now = new Date()) {
  const first = [since && since.events, since && since.signups].filter(Boolean).map((iso) => Date.parse(iso)).filter(Number.isFinite).sort((x, y) => x - y)[0];
  if (first === undefined) return 1;
  const a = T.localParts(new Date(first), tz), b = T.localParts(now, tz);
  return Math.max(1, Math.min(MAX_MONTHS, (b.y - a.y) * 12 + (b.m - a.m) + 1));
}

/**
 * The window for a range on the shop's clock. `buckets` are oldest first.
 *
 * A range of days carries the same number of days before it, for the
 * comparison: the first `before` buckets are that earlier period and the rest
 * the range itself. The by-month range has no period before it (`before` is
 * 0): it starts in the month the records do, `months` long.
 */
function plan(range, tz, now = new Date(), months = MAX_MONTHS) {
  const r = range === '12m' ? 'months' : (RANGES[range] ? range : '30d');
  const today = T.localParts(now, tz);
  const buckets = [];
  if (RANGES[r].months) {
    const n = Math.max(1, Math.min(MAX_MONTHS, Math.floor(Number(months)) || 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      const c = T.addMonths(today.y, today.m, -i);
      buckets.push({ key: T.monthKey(c), label: T.monthLabel(c), start: T.localMidnight(c.y, c.m, 1, tz) });
    }
    const next = T.addMonths(today.y, today.m, 1);
    return { range: r, bucket: 'month', n, before: 0, buckets, from: buckets[0].start, to: T.localMidnight(next.y, next.m, 1, tz), keyOf: (parts) => T.monthKey(parts) };
  }
  const n = RANGES[r].days;
  for (let i = 2 * n - 1; i >= 0; i -= 1) {
    const c = T.addDays(today.y, today.m, today.d, -i);
    buckets.push({ key: T.dateKey(c), label: `${c.d} ${T.monthLabel(c).slice(0, 3)}`, start: T.localMidnight(c.y, c.m, c.d, tz) });
  }
  const next = T.addDays(today.y, today.m, today.d, 1);
  return { range: r, bucket: 'day', n, before: n, buckets, from: buckets[0].start, to: T.localMidnight(next.y, next.m, next.d, tz), keyOf: (parts) => T.dateKey(parts) };
}

/**
 * Sign-ups, stamps and free drinks for a range, and the same figures for the
 * period before it where the records reach that far. Sign-ups are counted
 * from the members copy (the sign-up page only: a customer moved over from
 * the old cards did not join that day); the rest from scan_series. When the
 * scan history cannot be read the sign-ups still come back and
 * `eventsUnavailable` says so.
 *
 * `previous.<figure>` is null, not 0, when the period before starts earlier
 * than that figure's records do, and always by month. The page then says
 * there is nothing earlier to compare with. A 0 would be "none before", which
 * nobody knows.
 */
async function overview(rows, { range = '30d', tz = 'Europe/London', now = new Date(), getSeries = ledger.getSeries, getTotals = ledger.getTotals, env = process.env } = {}) {
  const since = await recordsSince(rows, { tz, env, now: now.getTime(), getTotals });
  const months = monthsSpan(since, tz, now);
  const pl = plan(range, tz, now, months);
  const slots = new Map(pl.buckets.map((b) => [b.key, { key: b.key, label: b.label, signups: 0, stamps: 0, redeems: 0, scans: 0 }]));
  const fromMs = pl.from.getTime(), toMs = pl.to.getTime();
  for (const m of rows) {
    if (m.source === 'passkit-import') continue;
    const at = Date.parse(m.created_at);
    if (!(at >= fromMs && at < toMs)) continue;
    const slot = slots.get(pl.keyOf(T.localParts(new Date(at), tz)));
    if (slot) slot.signups += 1;
  }
  let eventsUnavailable = false;
  try {
    const series = await getSeries(pl.bucket, pl.from.toISOString(), pl.to.toISOString(), tz);
    for (const r of series) {
      const slot = slots.get(pl.keyOf(T.localParts(new Date(r.bucket_start), tz)));
      if (!slot) continue;
      slot.stamps += Number(r.points_stamped) || 0;
      slot.redeems += Number(r.redeems) || 0;
      slot.scans += Number(r.scans) || 0;
    }
  } catch {
    eventsUnavailable = true;
  }
  const all = [...slots.values()];
  const sum = (list) => list.reduce((a, b) => ({ signups: a.signups + b.signups, stamps: a.stamps + b.stamps, redeems: a.redeems + b.redeems, scans: a.scans + b.scans }), { signups: 0, stamps: 0, redeems: 0, scans: 0 });
  const current = all.slice(pl.before), before = sum(all.slice(0, pl.before));
  // The period before is a comparison only if the records were already running when it began.
  const reaches = (iso) => Boolean(pl.before && iso && Date.parse(iso) <= fromMs);
  const ev = reaches(since.events), su = reaches(since.signups);
  const previous = { signups: su ? before.signups : null, stamps: ev ? before.stamps : null, redeems: ev ? before.redeems : null, scans: ev ? before.scans : null };
  return { range: pl.range, bucket: pl.bucket, buckets: current, totals: sum(current), previous, months, since: { events: since.events, signups: since.signups }, earlier: since.earlier, eventsUnavailable };
}

const TYPES = { all: '(add,remove,redeem)', add: '(add)', redeem: '(redeem)', remove: '(remove)' };

/** Where a row in the history came from, in the owner's words. */
function origin(row) {
  if (row.source === 'passkit-backfill') return 'old';
  return String(row.external_id || '').startsWith('scan:dash-') ? 'dashboard' : 'till';
}

/**
 * A page of the points history, newest first, with each row's customer
 * looked up in the members copy (by our id, or by the old card's id).
 *
 * An amount nobody could read stays null here and in customerHistory: the
 * backfill stores the old system's unparseable notes that way, and a 0 showed
 * the owner "Stamp added +0", a real visit worth nothing (CLAUDE.md, "null,
 * not 0"). The page says "not recorded".
 */
async function history(rows, { type = 'all', page = 1, size = 50, rest = ledger._internals.rest } = {}) {
  const t = TYPES[type] ? type : 'all';
  const per = Math.max(1, Math.min(Number(size) || 50, 100));
  const p = Math.max(1, Math.min(Math.floor(Number(page) || 1), 2000));
  const got = await rest(`/scan_events?action=in.${encodeURIComponent(TYPES[t])}&select=id,action,points,member_id,occurred_at,source,external_id&order=occurred_at.desc,id.desc&limit=${per + 1}&offset=${(p - 1) * per}`);
  const list = Array.isArray(got) ? got : [];
  const byId = new Map();
  for (const m of rows) {
    byId.set(String(m.id), m);
    if (m.passkit_member_id) byId.set(String(m.passkit_member_id), m);
  }
  return {
    type: t, page: p, size: per, more: list.length > per,
    rows: list.slice(0, per).map((e) => {
      const m = byId.get(String(e.member_id || ''));
      return { id: e.id, at: e.occurred_at, action: e.action, points: readAmount(e.points), origin: origin(e), customer: m ? { id: m.id, name: m.full_name || 'Member' } : null };
    }),
  };
}

/** One customer's own history, newest first (their rows under either id). */
async function customerHistory(member, { listMemberEvents = ledger.listMemberEvents } = {}) {
  const rows = await listMemberEvents([member.id, member.passkit_member_id], { limit: 200 });
  return rows.filter((r) => r.action !== 'lookup').map((r) => ({ at: r.occurred_at, action: r.action, points: readAmount(r.points) }));
}

module.exports = {
  loadMembers, loadVisits, withVisits, patchMember, dropCache, customer, nameParts, later, listCustomers, standing, plan, overview, recordsSince, monthsSpan, history, customerHistory, origin,
  _internals: { COLUMNS, VISITS_FN, PAGE, TTL_MS, RANGES, MAX_MONTHS, forgetSince: () => { sinceCache = null; } },
};
