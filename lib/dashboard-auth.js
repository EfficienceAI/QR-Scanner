'use strict';

/**
 * Sign-in for the owner's dashboard (/dashboard/, api/dashboard.js).
 *
 * The scanner is deliberately open (see lib/auth.js); the dashboard cannot
 * be. It lists every customer's name, email and mobile and can move any
 * balance, so "who has the link" is not access control here. The owner types
 * a PIN (DASHBOARD_PIN, set per deployment, so each cafe has its own) and
 * gets a session cookie that lasts twelve hours.
 *
 * Without DASHBOARD_PIN, or with one shorter than eight characters, the
 * dashboard is off: every call answers 503. Eight is not a taste: the brake
 * below is per instance, so a short PIN would be guessable across instances.
 */

const crypto = require('crypto');

const COOKIE = 'dash_session';
const SESSION_MS = 12 * 60 * 60 * 1000;
const MIN_PIN = 8;

// Wrong-PIN brake. Per client first; and because a client address is cheap
// to change, a ceiling on wrong PINs from everyone together, which closes the
// sign-in on this instance for the rest of the window.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_CLIENT = 5;
const MAX_ALL = 40;
const MAX_TRACKED = 500;
const failures = new Map(); // client -> { n, first }
let all = { n: 0, first: 0 };

function pin(env = process.env) {
  const p = String((env && env.DASHBOARD_PIN) || '').trim();
  return p.length >= MIN_PIN ? p : '';
}
function configured(env = process.env) {
  return Boolean(pin(env));
}

function clientKey(req) {
  const h = (req && req.headers) || {};
  const fwd = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(h['x-real-ip'] || '') || 'unknown';
}
function throttled(key, now = Date.now()) {
  if (all.n >= MAX_ALL && now - all.first <= WINDOW_MS) return true;
  const rec = failures.get(key);
  if (!rec) return false;
  if (now - rec.first > WINDOW_MS) { failures.delete(key); return false; }
  return rec.n >= MAX_PER_CLIENT;
}
function noteFailure(key, now = Date.now()) {
  if (now - all.first > WINDOW_MS) all = { n: 0, first: now };
  all.n += 1;
  const rec = failures.get(key);
  if (!rec || now - rec.first > WINDOW_MS) {
    if (failures.size >= MAX_TRACKED) failures.clear();
    failures.set(key, { n: 1, first: now });
    return;
  }
  rec.n += 1;
}

/** Both sides hashed first, so the compare is always over 32 bytes (see lib/auth.js). */
function same(a, b) {
  const x = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const y = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(x, y);
}

// The cookie is "<expiry ms>.<hmac>". The key comes from the PIN (and the
// admin secret where there is one), so changing the PIN signs everybody out.
function key(env) {
  return crypto.createHash('sha256').update(`dash-session:${pin(env)}:${String((env && env.ADMIN_SECRET) || '')}`, 'utf8').digest();
}
function sign(exp, env) {
  return crypto.createHmac('sha256', key(env)).update(String(exp)).digest('base64url');
}
function newSession(env = process.env, now = Date.now()) {
  const exp = now + SESSION_MS;
  return `${exp}.${sign(exp, env)}`;
}
function readCookie(req) {
  const raw = String(((req && req.headers) || {}).cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}
function sessionOk(req, env = process.env, now = Date.now()) {
  if (!configured(env)) return false;
  const [exp, mac] = readCookie(req).split('.');
  if (!exp || !mac || !/^\d{13}$/.test(exp) || Number(exp) <= now) return false;
  return same(mac, sign(exp, env));
}
function cookieHeader(value, { clear = false } = {}) {
  // Path is the API only: the page itself holds nothing worth protecting.
  const base = `${COOKIE}=${clear ? '' : value}; Path=/api/dashboard; HttpOnly; Secure; SameSite=Strict`;
  return clear ? `${base}; Max-Age=0` : `${base}; Max-Age=${Math.floor(SESSION_MS / 1000)}`;
}

/**
 * Try a PIN. Returns { ok: true, cookie } or { ok: false, status, body }.
 */
function login(req, given, { env = process.env, now = Date.now() } = {}) {
  if (!configured(env)) return { ok: false, status: 503, body: { ok: false, error: 'not_configured', message: 'The dashboard is not switched on for this site.' } };
  const k = clientKey(req);
  if (throttled(k, now)) return { ok: false, status: 429, body: { ok: false, error: 'too_many_attempts', message: 'Too many wrong PINs. Wait fifteen minutes and try again.' } };
  if (!given || !same(String(given).trim(), pin(env))) {
    noteFailure(k, now);
    return { ok: false, status: 401, body: { ok: false, error: 'wrong_pin', message: 'That PIN is not right.' } };
  }
  failures.delete(k);
  return { ok: true, cookie: cookieHeader(newSession(env, now)) };
}

module.exports = {
  configured, login, sessionOk, cookieHeader, COOKIE, MIN_PIN,
  _internals: { failures, reset: () => { failures.clear(); all = { n: 0, first: 0 }; }, newSession, sign, MAX_PER_CLIENT, MAX_ALL, WINDOW_MS, SESSION_MS },
};
