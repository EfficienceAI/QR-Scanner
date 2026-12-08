'use strict';

/**
 * GET /qr   (rewritten to /api/qr)                    -> 302 to the sign-up page, wherever it is now
 * GET /api/qr?image=svg|png[&size=<px>][&download=1]   -> the QR code itself, which carries <site>/qr
 *
 * The code a cafe prints leads here and nowhere else, so that where its
 * customers end up can be changed after the printing (lib/signup-link.js).
 *
 * Open, like the sign-up page it leads to: there is nothing private in
 * either answer. The redirect is never cached, so a change is in force for
 * the next phone, and it never fails: with the database down it still sends
 * people to the cafe's own sign-up page.
 */

const signup = require('../lib/signup-link');
const { createDb } = require('../lib/db');
const { brand } = require('../lib/brand');
const { send, query } = require('../lib/wallet');

// A phone is waiting on this redirect: do not hold it for the usual six seconds.
const quickDb = createDb({ timeoutMs: 1500 });

const MIN_PX = 200;
const MAX_PX = 3000;
const PRINT_PX = 1200;

async function picture(res, q, env, deps) {
  const carries = signup.link(env);
  // Without a base URL the code would carry "/qr", which no phone can open.
  if (!/^https?:\/\/[^/]+\/qr$/.test(carries)) {
    return send(res, 503, { ok: false, error: 'not_configured', message: 'PUBLIC_BASE_URL is not set, so the QR would not lead anywhere.', missing: ['PUBLIC_BASE_URL'] });
  }
  const QRCode = deps.QRCode || require('qrcode');
  const kind = String(q.image).toLowerCase() === 'png' ? 'png' : 'svg';
  // For print: the full four-module quiet zone, and enough error correction to survive a scuffed sticker.
  const opts = { margin: 4, errorCorrectionLevel: 'Q', color: { dark: '#000000', light: '#ffffff' } };
  let body;
  if (kind === 'png') {
    const asked = Number.parseInt(q.size, 10);
    const width = Math.max(MIN_PX, Math.min(MAX_PX, Number.isInteger(asked) ? asked : PRINT_PX));
    body = await QRCode.toBuffer(carries, { ...opts, type: 'png', width });
  } else {
    body = await QRCode.toString(carries, { ...opts, type: 'svg' });
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', kind === 'png' ? 'image/png' : 'image/svg+xml');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (q.download) res.setHeader('Content-Disposition', `attachment; filename="${brand(env).passFileName || 'loyalty'}-signup-qr.${kind}"`);
  return res.end(body);
}

function createHandler(deps = {}) {
  const db = deps.db || quickDb;
  return async function handler(req, res) {
    const env = deps.env || process.env;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return send(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    const q = query(req);
    if (q.image) return picture(res, q, env, deps);

    const t = await signup.currentTarget({ db, env });
    let to = t.url;
    // The saved address was checked against the configured site when it was
    // saved. This is the same check against the address the phone actually
    // used, in case the two differ (a second domain on the same site).
    try {
      const host = String((req.headers && req.headers.host) || '').toLowerCase();
      if (signup.isOwnLink(new URL(to, 'https://local.invalid'), host)) to = '/join/';
    } catch { to = '/join/'; }
    console.log(JSON.stringify({ src: 'signup-qr', event: 'open', custom: t.custom, unread: t.unread }));
    res.statusCode = 302;
    res.setHeader('Location', to);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    return res.end();
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
module.exports._internals = { MIN_PX, MAX_PX, PRINT_PX };
