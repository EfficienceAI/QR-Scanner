'use strict';

/**
 * The sign-up QR code's link.
 *
 * A printed QR code cannot be changed, so it does not carry the sign-up
 * page's address. It carries `<site>/qr`, and /qr sends the phone on to
 * wherever the sign-up page is at the moment: this site's own /join/, unless
 * another address has been saved in the `settings` table (key `signup_url`).
 * Moving where a cafe's printed codes lead is then one saved value
 * (api/admin/signup-link.js, or the page at /operator/), not a reprint.
 * Yunus, 8 Dec 2026: "I want to be able to control where that signup page is
 * as well. For example, if we need to change the URL".
 *
 * /qr must never be a dead end. A database that does not answer, a table
 * that is not there yet (migrations 011 to 013) and a saved value that is
 * not a usable address all fall back: to the last address that was read,
 * and failing that to this site's own sign-up page.
 */

const { db: defaultDb } = require('./db');

const KEY = 'signup_url';
const TTL_MS = 15 * 1000;
const MAX_LEN = 600;

let cache = null; // { key, at, url }  url: the saved address as stored, or null when none is saved

function base(env = process.env) {
  return String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
}
/** The address the QR code carries. It is in print: it has to keep answering for as long as the codes are out there. */
function link(env = process.env) {
  return `${base(env)}/qr`;
}
/** Where /qr leads when nothing else is saved: this site's own sign-up page. */
function defaultTarget(env = process.env) {
  return `${base(env)}/join/`;
}

/**
 * An address someone wants the code to lead to, checked.
 * { ok: true, url } or { ok: false, message }, the message fit to show.
 *
 * https only: a phone warns on anything else, and it keeps "javascript:" and
 * the like out. The code's own link is refused, or every phone would be sent
 * round in a circle until its browser gave up.
 */
function checkTarget(raw, env = process.env) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { ok: false, message: 'Enter the address of the sign-up page.' };
  if (text.length > MAX_LEN) return { ok: false, message: `That address is too long (${MAX_LEN} characters at most).` };
  let u;
  try { u = new URL(text); } catch { return { ok: false, message: 'That is not a full web address. It should start with https://' }; }
  if (u.protocol !== 'https:') return { ok: false, message: 'The address must start with https://' };
  if (u.username || u.password) return { ok: false, message: 'The address must not carry a user name or a password.' };
  if (!u.hostname.includes('.')) return { ok: false, message: 'That is not a public web address.' };
  if (isOwnLink(u, hostOf(link(env)))) return { ok: false, message: 'That is the QR code\'s own link. Enter the page it should open.' };
  return { ok: true, url: u.href };
}
function hostOf(address) {
  try { return new URL(address).host.toLowerCase(); } catch { return ''; }
}
/** Is this address the code's own link on the given host? */
function isOwnLink(u, host) {
  const path = u.pathname.replace(/\/+$/, '').toLowerCase();
  return Boolean(host) && u.host.toLowerCase() === host && (path === '/qr' || path === '/api/qr');
}

function cacheKey(env = process.env) {
  return `${env.SUPABASE_URL || ''}|${env.BRAND || ''}`;
}

/** The saved address exactly as stored, null when none is saved. Throws when the table cannot be read. */
async function readSaved({ db = defaultDb } = {}) {
  const row = await db.selectOne('settings', `key=eq.${KEY}&select=value`);
  const v = row && typeof row.value === 'string' ? row.value.trim() : '';
  return v || null;
}

/**
 * Where /qr leads now: { url, custom, unread }.
 *   custom  an address was saved and is the one in force
 *   unread  the table could not be read this time, so this is the last
 *           address read (or our own page): true only then
 * Kept for a quarter of a minute per instance, so a poster outside a busy
 * shop is not one database read per phone; `fresh` reads regardless.
 */
async function currentTarget({ db = defaultDb, env = process.env, now = Date.now(), fresh = false } = {}) {
  const key = cacheKey(env);
  const shape = (saved, unread) => {
    const c = saved ? checkTarget(saved, env) : null;
    const out = c && c.ok ? { url: c.url, custom: true } : { url: defaultTarget(env), custom: false };
    if (unread) out.unread = true;
    return out;
  };
  if (!fresh && cache && cache.key === key && now - cache.at < TTL_MS) return shape(cache.url, false);
  try {
    const saved = await readSaved({ db });
    cache = { key, at: now, url: saved };
    return shape(saved, false);
  } catch {
    // Not there or not answering. Do not ask again for every phone in the queue.
    const last = cache && cache.key === key ? cache.url : null;
    cache = { key, at: now, url: last };
    return shape(last, true);
  }
}

/** Save where the code leads (an address checkTarget has passed). Throws when it cannot be stored. */
async function saveTarget(url, { db = defaultDb, env = process.env, now = Date.now() } = {}) {
  await db.upsert('settings', [{ key: KEY, value: url, updated_at: new Date(now).toISOString() }], 'key');
  cache = { key: cacheKey(env), at: now, url };
}

/** Back to this site's own sign-up page. Throws when the table cannot be changed. */
async function clearTarget({ db = defaultDb, env = process.env, now = Date.now() } = {}) {
  await db.remove('settings', `key=eq.${KEY}`);
  cache = { key: cacheKey(env), at: now, url: null };
}

module.exports = {
  KEY, link, defaultTarget, checkTarget, currentTarget, saveTarget, clearTarget, isOwnLink,
  _internals: { TTL_MS, MAX_LEN, readSaved, forget: () => { cache = null; } },
};
