'use strict';

/**
 * The email that takes a customer to a card they signed up for and never got.
 *
 * 21 Dec 2026, Bistro 804: 63 of the 106 people who joined from Instagram that
 * afternoon ended with no card on a phone (lib/in-app.js says why). The
 * sign-up page shows a way out now, but they had already left it. Yunus: "Yes,
 * email them". The button opens their card's own page, and a mail app opens
 * that in a real browser, so Instagram is not in the way this time.
 *
 * WHO: somebody who joined on the sign-up page, whose card has never been used
 * and is on no phone (members.neverUsed; a card whose Google page was opened
 * counts as used, because it may have been saved).
 *
 * ONCE EACH: the `settings` table keeps a row per person written to
 * (`card-email:<member id>`), made BEFORE the email goes. A second run, or two
 * at the same moment, cannot write to anyone twice. When Resend's answer never
 * came the row stays, marked unsure: one email missing is better than two in
 * somebody's inbox.
 *
 * It carries the card and nothing else. Most of these customers did not agree
 * to marketing, so no offer belongs in it.
 */

const { db: defaultDb } = require('./db');
const members = require('./members');
const recovery = require('./recovery');
const { render } = require('./email-look');
const { cardPage } = require('./in-app');

const MARK = 'card-email:';
const MAX_LIST = 500;
const GAP_MS = 600; // Resend takes two emails a second from a new account
const BUDGET_MS = 45 * 1000; // inside the function's 60 seconds
const RESEND_URL = 'https://api.resend.com/emails';
const enc = encodeURIComponent;

function site(env = process.env) {
  return String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
}

/** "Hi Sam": the first word of the name, with "SAM" and "sam" as a keyboard left them put right. '' when it is no name. */
function firstName(fullName) {
  const w = (String(fullName || '').trim().split(/\s+/)[0] || '').slice(0, 40);
  if ((w.match(/\p{L}/gu) || []).length < 2) return '';
  const shouted = w === w.toUpperCase() && w.length > 2; // "AJ" is somebody's initials
  return shouted || w === w.toLowerCase() ? w.toLowerCase().replace(/(^|[-'’])\p{L}/gu, (c) => c.toUpperCase()) : w;
}

function compose(member, { env = process.env } = {}) {
  const google = Boolean(require('./gwallet').settings(env).enabled);
  const cafe = recovery.settings(env).brand;
  const name = firstName(member.full_name);
  const link = site(env) + cardPage(member.pass_serial, member.download_token, { google });
  const subject = `Your ${cafe} loyalty card`;
  const hello = `Hi${name ? ` ${name}` : ''}, thanks for signing up. Some cards couldn’t be added from Instagram, so here’s yours:`;
  const how = `Open it on your phone and tap Add to Apple Wallet${google ? ' or Google Wallet' : ''}.`;
  return {
    subject,
    text: `${hello}\n\n${link}\n\n${how}\n`,
    // The last two words stay together: "yours:" alone on a line looks like a mistake.
    html: render([{ text: hello.replace(/ (?=yours:$)/, '\u00a0') }, { button: 'Add my card', href: link }, { text: how }], { env, title: subject }),
  };
}

/** Everyone who would get it, oldest first. `before`: joined before this moment. `only`: these member ids and nobody else. */
async function waiting({ before = null, only = null } = {}, { db = defaultDb } = {}) {
  const q = ['source=eq.join', 'status=eq.active', 'points=eq.0', 'last_visit_at=is.null', 'gwallet_object_id=is.null', 'email=not.is.null'];
  if (before) q.push(`created_at=lt.${enc(before)}`);
  if (only) q.push(`id=in.(${only.join(',')})`);
  const rows = await db.select('members', `select=*&${q.join('&')}&order=created_at.asc&limit=${MAX_LIST}`);
  const list = Array.isArray(rows) ? rows : [];
  const out = [];
  for (let i = 0; i < list.length; i += 25) {
    const some = list.slice(i, i + 25);
    const marks = await db.select('settings', `select=key&key=in.(${enc(some.map((m) => `"${MARK}${m.id}"`).join(','))})`);
    const written = new Set((Array.isArray(marks) ? marks : []).map((r) => r.key));
    const unused = await Promise.all(some.map((m) => members.neverUsed(m, { db })));
    some.forEach((m, j) => { if (unused[j] && !written.has(MARK + m.id)) out.push(m); });
  }
  return out;
}

/** Write to one person. { sent } or { skipped: 'already' | 'has_card' } or { failed: 'refused' | 'unsure', status }. */
async function sendOne(member, { db = defaultDb, env = process.env, fetchImpl = (...a) => fetch(...a), now = Date.now } = {}) {
  const row = `key=eq.${enc(MARK + member.id)}`;
  const mark = (word, id) => ({ value: [word, new Date(now()).toISOString(), id].filter(Boolean).join(' '), updated_at: new Date(now()).toISOString() });
  try {
    await db.insert('settings', { key: MARK + member.id, ...mark('sending') });
  } catch (err) {
    if (err.status === 409) return { skipped: 'already' };
    throw err;
  }
  // They may have got their card in the minutes since the list was made.
  const fresh = await members.getById(member.id, { db });
  if (!(await members.neverUsed(fresh, { db })) || !fresh.email) {
    await db.remove('settings', row);
    return { skipped: 'has_card' };
  }
  const s = recovery.settings(env);
  const mail = compose(fresh, { env });
  let resp, answer;
  try {
    resp = await fetchImpl(RESEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `${MARK}${member.id}` },
      body: JSON.stringify({ from: s.from, to: [fresh.email], subject: mail.subject, text: mail.text, html: mail.html }),
    });
    answer = await resp.text().catch(() => '');
  } catch {
    resp = null;
  }
  if (!resp || resp.status >= 500) {
    await db.update('settings', row, mark('unsure'));
    return { failed: 'unsure', status: resp ? resp.status : 0 };
  }
  if (!resp.ok) {
    // A plain no: nothing went, so the next run may try again.
    await db.remove('settings', row);
    return { failed: 'refused', status: resp.status, message: String(answer || '').slice(0, 200) };
  }
  let id = null;
  try { id = JSON.parse(answer).id || null; } catch { /* sent all the same */ }
  await db.update('settings', row, mark('sent', id));
  return { sent: true };
}

/**
 * Write to everyone waiting, at most `limit` in one go. `max` is the number a
 * person agreed to: when more than that are waiting, nothing is sent at all.
 */
async function run({ before = null, only = null, limit = 40, max } = {}, deps = {}) {
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  const started = now();
  const list = await waiting({ before, only }, deps);
  const out = { waiting: list.length, sent: 0, skipped: { already: 0, has_card: 0 }, failed: [], left: list.length, stopped: null };
  if (list.length > max) return { ...out, stopped: 'more_than_agreed' };
  for (const m of list.slice(0, limit)) {
    if (now() - started > BUDGET_MS) { out.stopped = 'time'; break; }
    if (out.sent || out.failed.length) await sleep(GAP_MS);
    const r = await sendOne(m, deps);
    if (r.sent) out.sent += 1;
    if (r.skipped) out.skipped[r.skipped] += 1;
    if (r.failed) out.failed.push({ id: m.id, to: recovery.maskEmail(m.email), why: r.failed, status: r.status, message: r.message });
    if (r.failed !== 'refused') out.left -= 1;
    // The key, the sender or the pace was refused: every other email would be too.
    if (r.failed === 'refused' && [401, 403, 429].includes(r.status)) { out.stopped = `resend_${r.status}`; break; }
  }
  return out;
}

module.exports = { compose, waiting, sendOne, run, firstName, MARK, _internals: { GAP_MS, BUDGET_MS, MAX_LIST, site } };
