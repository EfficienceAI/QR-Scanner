'use strict';

/**
 * Builds and signs the Apple Wallet pass for a member.
 *
 * pass.json is assembled here from the member row and a handful of env
 * settings; the artwork comes from pass-template/ (placeholders until the
 * real design is dropped in); signing uses the Pass Type ID certificate and
 * key from env (PEM, base64-encoded) plus Apple's WWDR G4 intermediate,
 * which is public and bundled in certs/.
 */

const fs = require('fs');
const path = require('path');
const { qrMessage, printableSerial, SERIAL_PREFIX } = require('./members');
const { brand, templateDir } = require('./brand');

const TEMPLATE_DIR = templateDir();
const WWDR_PATH = path.join(__dirname, '..', 'certs', 'AppleWWDRCAG4.pem');
const COMMON_FILES = ['icon.png', 'icon@2x.png', 'icon@3x.png', 'logo.png', 'logo@2x.png', 'logo@3x.png'];
const SCALES = ['', '@2x', '@3x'];
/** Every artwork set this cafe has: the folders beside common/ (La Bottega: default, christmas). */
const THEMES = fs.existsSync(TEMPLATE_DIR)
  ? fs.readdirSync(TEMPLATE_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== 'common').map((d) => d.name).sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)))
  : ['default'];

function pem(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  if (v.startsWith('-----BEGIN')) return v;
  try {
    return Buffer.from(v, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Which artwork set to use. PASS_THEME=<a folder name>, or "auto" for the
 * cafe's seasons on the shop's clock: by default Christmas through December
 * (1 to 31), back to normal on 1 January. A brand lists its own in
 * brand.json ("seasons"); a season whose artwork has not been built yet is
 * skipped, so a date can be written down before the pictures arrive.
 */
function resolveTheme(value, now = new Date(), tz = brand().timezone, seasons = brand().seasons, themes = THEMES) {
  const v = String(value || 'default').toLowerCase();
  if (v === 'auto') {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const get = (t) => parts.find((x) => x.type === t).value;
    const md = `${get('month')}-${get('day')}`;
    const ymd = `${get('year')}-${md}`;
    for (const s of Array.isArray(seasons) ? seasons : []) {
      if (!s || !themes.includes(s.theme)) continue;
      const today = String(s.from).length > 5 ? ymd : md;
      const from = String(s.from); const to = String(s.to);
      // a range written 12-20 to 01-05 runs over the new year
      if (from <= to ? today >= from && today <= to : today >= from || today <= to) return s.theme;
    }
    return 'default';
  }
  return themes.includes(v) ? v : 'default';
}

function settings(env = process.env) {
  const cost = parseInt(env.LOYALTY_REDEEM_COST, 10);
  const b = brand(env);
  return {
    teamId: env.APPLE_TEAM_ID || '',
    passTypeId: env.PASS_TYPE_ID || '',
    baseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    orgName: env.PASS_ORG_NAME || b.name,
    description: env.PASS_DESCRIPTION || b.passDescription,
    // The logo image carries the wordmark, so no logo text by default.
    logoText: env.PASS_LOGO_TEXT || '',
    backgroundColor: env.PASS_BACKGROUND_COLOR || b.passBackgroundColor,
    foregroundColor: env.PASS_FOREGROUND_COLOR || b.passForegroundColor,
    labelColor: env.PASS_LABEL_COLOR || b.passLabelColor,
    theme: resolveTheme(env.PASS_THEME, new Date(), b.timezone, b.seasons),
    nameLabel: env.PASS_NAME_LABEL || b.passNameLabel || '',
    timezone: b.timezone,
    // "strip" (default): a five-over-four stamp grid on the photo, beans where points are earned.
    // "text": nine circles as a text row under the photo (Apple has no image slot there).
    // "none": the banner alone, no stamps drawn anywhere (the points number is the count) - for a banner that is a logo.
    stampStyle: ['text', 'none'].includes(String(env.PASS_STAMP_STYLE || b.passStampStyle || 'strip').toLowerCase())
      ? String(env.PASS_STAMP_STYLE || b.passStampStyle).toLowerCase() : 'strip',
    // false: the front of the card does not say how many stamps are left (the back still does).
    showReward: b.passShowReward !== false,
    purchaseWord: String(b.purchaseWord || 'coffee'),
    supportText: env.PASS_SUPPORT_TEXT || 'Ask a member of staff.',
    redeemCost: Number.isFinite(cost) && cost > 0 ? cost : (Number(b.redeemCost) > 0 ? Math.round(Number(b.redeemCost)) : 9),
    certs: {
      wwdr: pem(env.PASS_WWDR_PEM_B64) || (fs.existsSync(WWDR_PATH) ? fs.readFileSync(WWDR_PATH, 'utf8') : ''),
      signerCert: pem(env.PASS_CERT_PEM_B64),
      signerKey: pem(env.PASS_KEY_PEM_B64),
      signerKeyPassphrase: env.PASS_KEY_PASSPHRASE || undefined,
    },
  };
}

function missingConfig(s = settings()) {
  const missing = [];
  if (!s.teamId) missing.push('APPLE_TEAM_ID');
  if (!s.passTypeId) missing.push('PASS_TYPE_ID');
  if (!s.baseUrl) missing.push('PUBLIC_BASE_URL');
  if (!s.certs.signerCert) missing.push('PASS_CERT_PEM_B64');
  if (!s.certs.signerKey) missing.push('PASS_KEY_PEM_B64');
  if (!s.certs.wwdr) missing.push('PASS_WWDR_PEM_B64');
  return missing;
}

function monthYear(iso, tz = brand().timezone) {
  const d = new Date(iso || Date.now());
  return d.toLocaleString('en-GB', { month: 'short', year: 'numeric', timeZone: tz });
}

function rewardCopy(points, cost) {
  if (points >= cost) return { label: 'REWARD', value: 'Free drink ready' };
  const left = cost - points;
  return { label: 'NEXT FREE DRINK', value: `${left} more stamp${left === 1 ? '' : 's'}` };
}

/** How many of the nine beans are filled: the balance, capped at the reward cost, so 10s or 100s of points stay full. */
function filledStamps(points, cost) {
  return Math.max(0, Math.min(cost, Number(points) || 0));
}

/** The stamp row as text: filled and empty circles, e.g. "● ● ○ ○ ○ ○ ○ ○ ○". */
function stampsText(points, cost) {
  const filled = filledStamps(points, cost);
  return Array.from({ length: cost }, (_, i) => (i < filled ? '\u25CF' : '\u25CB')).join(' ');
}

function splitName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: 'Member', last: '' };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

/**
 * The QR, with the serial printed beneath it only when it is one of our short
 * ones. An imported member's serial is their old PassKit id (kept so Wallet
 * swaps the card in place), and printing it made the new pass look unchanged.
 */
function barcode(member) {
  const code = { message: qrMessage(member), format: 'PKBarcodeFormatQR', messageEncoding: 'iso-8859-1' };
  const printable = printableSerial(member);
  if (printable) code.altText = printable;
  return code;
}

/** The pass.json object for a member. Pure: no I/O. Mirrors the layout of the current PassKit card. */
function buildPassJson(member, s = settings()) {
  const points = Number(member.points) || 0;
  const reward = rewardCopy(points, s.redeemCost);
  const name = splitName(member.full_name);
  const shortId = String(member.pass_serial || '').replace(SERIAL_PREFIX, '');
  const json = {
    formatVersion: 1,
    passTypeIdentifier: s.passTypeId,
    teamIdentifier: s.teamId,
    serialNumber: member.pass_serial,
    authenticationToken: member.pass_auth_token,
    webServiceURL: `${s.baseUrl}/api/wallet`,
    organizationName: s.orgName,
    description: s.description,
    backgroundColor: s.backgroundColor,
    foregroundColor: s.foregroundColor,
    labelColor: s.labelColor,
    sharingProhibited: true,
    barcodes: [barcode(member)],
    barcode: barcode(member),
    storeCard: {
      headerFields: [{ key: 'points', label: 'POINTS', value: points, textAlignment: 'PKTextAlignmentRight' }],
      secondaryFields: s.nameLabel
        ? [
          { key: 'name', label: s.nameLabel, value: member.full_name || 'Member', ...(s.showReward === false ? { textAlignment: 'PKTextAlignmentCenter' } : {}) },
          ...(s.showReward === false ? [] : [{ key: 'next', label: reward.label, value: reward.value, textAlignment: 'PKTextAlignmentRight' }]),
        ]
        : s.stampStyle === 'text'
        ? [{ key: 'name', label: 'NAME', value: member.full_name || 'Member' }]
        : [
          { key: 'first', label: 'FIRST NAME', value: name.first },
          { key: 'last', label: 'LAST NAME', value: name.last || ' ', textAlignment: 'PKTextAlignmentRight' },
        ],
      ...(s.stampStyle === 'text'
        ? { auxiliaryFields: [{ key: 'stamps', label: 'STAMPS', value: stampsText(points, s.redeemCost), textAlignment: s.nameLabel && s.showReward === false ? 'PKTextAlignmentCenter' : 'PKTextAlignmentRight' }] }
        : {}),
      backFields: [
        { key: 'reward', label: reward.label, value: reward.value },
        { key: 'how', label: 'How it works', value: `Show this pass when you buy a ${s.purchaseWord}. Every ${s.purchaseWord} earns a point, and ${s.redeemCost} points earn a free drink.` },
        { key: 'since', label: 'Member since', value: monthYear(member.created_at) },
        { key: 'id', label: 'Member ID', value: shortId },
        { key: 'support', label: 'Questions', value: s.supportText },
      ],
    },
  };
  // Apple (and the library) reject an empty logoText; leave it out unless set.
  if (s.logoText) json.logoText = s.logoText;
  return json;
}

const imageCache = new Map(); // `${theme}:${filled|plain}` -> files
/** logo + icon from pass-template/common, the strip (plain, or with N beans filled) from pass-template/<theme>. */
function templateImages(theme = 'default', filled = 0, style = 'strip') {
  const variant = style === 'strip' ? String(filled) : 'plain';
  const key = `${theme}:${variant}`;
  if (imageCache.has(key)) return imageCache.get(key);
  const out = {};
  for (const f of COMMON_FILES) {
    const p = path.join(TEMPLATE_DIR, 'common', f);
    if (fs.existsSync(p)) out[f] = fs.readFileSync(p);
  }
  if (!out['icon.png']) throw new Error('pass-template/common/icon.png is missing');
  const themeDir = path.join(TEMPLATE_DIR, fs.existsSync(path.join(TEMPLATE_DIR, theme)) ? theme : 'default');
  // a season may bring its own logo: <theme>/logo*.png replaces the usual one
  for (const f of COMMON_FILES.filter((x) => x.startsWith('logo'))) {
    const p = path.join(themeDir, f);
    if (fs.existsSync(p)) out[f] = fs.readFileSync(p);
  }
  for (const scale of SCALES) {
    const candidates = [`strip-${variant}${scale}.png`, `strip-plain${scale}.png`, `strip${scale}.png`];
    for (const c of candidates) {
      const p = path.join(themeDir, c);
      if (fs.existsSync(p)) { out[`strip${scale}.png`] = fs.readFileSync(p); break; }
    }
  }
  imageCache.set(key, out);
  return out;
}

/** Signed .pkpass bytes for a member. */
async function buildPkpass(member, { settings: s = settings(), PKPassImpl } = {}) {
  const missing = missingConfig(s);
  if (missing.length) {
    const err = new Error(`pass signing not configured: ${missing.join(', ')}`);
    err.code = 'not_configured';
    err.missing = missing;
    throw err;
  }
  const PKPass = PKPassImpl || require('passkit-generator').PKPass;
  const json = buildPassJson(member, s);
  const files = { 'pass.json': Buffer.from(JSON.stringify(json)), ...templateImages(s.theme, filledStamps(member.points, s.redeemCost), s.stampStyle) };
  const pass = new PKPass(files, s.certs);
  return pass.getAsBuffer();
}

module.exports = { settings, missingConfig, buildPassJson, buildPkpass, rewardCopy, filledStamps, stampsText, resolveTheme, splitName, _internals: { pem, templateImages, COMMON_FILES, THEMES } };
