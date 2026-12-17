'use strict';

/**
 * Which cafe this deployment serves.
 *
 * The code was written for La Bottega Milanese and, with BRAND unset, still
 * behaves exactly as it did: every default below is the value that used to be
 * written out where it was used. A second cafe is a folder under brands/
 * (brand.json, its pass artwork, its signup-page images) and one environment
 * variable, BRAND=<folder>, on its own Vercel project.
 *
 * The map is written out rather than read from disk by name so that Vercel's
 * file tracer bundles each brand.json with every function that needs it.
 */

const fs = require('fs');
const path = require('path');

const BRANDS = {
  orto: require('../brands/orto/brand.json'),
  bistro804: require('../brands/bistro804/brand.json'),
  karakcruiser: require('../brands/karakcruiser/brand.json'),
};

const DEFAULTS = {
  key: 'lbm',
  name: 'La Bottega Milanese',
  qrPrefix: 'LBM:',
  serialPrefix: 'LBM-',
  timezone: 'Europe/London',
  phoneCountry: '44',
  countryCode: 'GB',
  website: 'https://www.labottegamilanese.co.uk',
  passFileName: 'la-bottega-milanese',
  passDescription: 'La Bottega Milanese loyalty card',
  passBackgroundColor: 'rgb(0, 0, 0)',
  passForegroundColor: 'rgb(255, 255, 255)',
  passLabelColor: 'rgb(255, 255, 255)',
  walletClassSuffix: 'lbm-loyalty',
  walletBackgroundHex: '#000000',
  dbPrefix: '',
  // false for a cafe that never issued PassKit passes: an unknown QR is then just not its card
  passkit: true,
  // one name field on the left under this label instead of FIRST NAME / LAST NAME (Bistro 804: its name in Urdu)
  passNameLabel: '',
  passStampStyle: '',
  // 'sides': the stamps stand either side of a logo in the middle of the banner (Bistro 804), not across it
  passStampLayout: '',
  // what earns a stamp, as the back of the card words it: "Show this pass when you buy a coffee" (Karak Cruiser: drink)
  purchaseWord: 'coffee',
  // stamps for a free drink; LOYALTY_REDEEM_COST on the server overrides it
  redeemCost: 9,
  passShowReward: true,
  // PASS_THEME=auto: which artwork set on which dates, [{ theme, from: 'MM-DD', to: 'MM-DD' }] (or 'YYYY-MM-DD' for a date that moves, like Eid)
  seasons: [{ theme: 'christmas', from: '12-01', to: '12-31' }],
};

function brand(env = process.env) {
  const key = String(env.BRAND || '').trim().toLowerCase();
  const chosen = key && BRANDS[key] ? { ...BRANDS[key], key } : {};
  const b = { ...DEFAULTS, ...chosen };
  // Where the shop's clock is concerned the environment still wins, as it always has.
  if (env.SHOP_TIMEZONE) b.timezone = env.SHOP_TIMEZONE;
  if (env.DB_TABLE_PREFIX !== undefined && env.DB_TABLE_PREFIX !== '') b.dbPrefix = env.DB_TABLE_PREFIX;
  return b;
}

/** The pass artwork folder: brands/<key>/pass-template when the brand has one, else the original. */
function templateDir(env = process.env) {
  const b = brand(env);
  const own = path.join(__dirname, '..', 'brands', b.key, 'pass-template');
  return b.key !== 'lbm' && fs.existsSync(own) ? own : path.join(__dirname, '..', 'pass-template');
}

/**
 * Tables and functions for a second cafe live beside the first one's in the
 * same database, under a prefix: /members becomes /orto_members and
 * /rpc/scan_totals becomes /rpc/orto_scan_totals. One place, used by both
 * PostgREST clients, so no call site can forget it.
 */
function dbPath(p, env = process.env) {
  const prefix = brand(env).dbPrefix;
  if (!prefix) return p;
  return String(p).replace(/^\/(rpc\/)?/, (m, rpc) => `/${rpc || ''}${prefix}`);
}

/**
 * Extra request headers for the database. DB_ACCESS_KEY is a per-cafe secret
 * the row-level policies on that cafe's tables check, so a deployment can be
 * given the project's public key instead of the service key and still reach
 * its own tables -- and nothing else in the project.
 */
function dbHeaders(env = process.env) {
  const k = String(env.DB_ACCESS_KEY || '').trim();
  return k ? { 'x-tenant-key': k } : {};
}

module.exports = { brand, templateDir, dbPath, dbHeaders, BRANDS, DEFAULTS };
