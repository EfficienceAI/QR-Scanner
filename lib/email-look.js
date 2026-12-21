'use strict';

/**
 * How the cafe's emails look: its logo on its own card's colours, the words,
 * and at most one button. Yunus, 21 Dec 2026, on the email to Bistro 804's
 * customers: "is it going to have their logo on the email template and their
 * colours? if not, it should."
 *
 * Mail programs are not browsers. Tables and inline styles, because Outlook on
 * Windows draws an email with Word and Gmail drops most of a <style> block;
 * bgcolor beside the CSS for the same reason. No gradient or picture behind
 * the words: where an app turns a dark email light it turns the text dark with
 * it, and a background it leaves alone would then swallow the text.
 *
 * The logo is the one picture, loaded from the cafe's own site. Its
 * alternative text is the cafe's name in the cafe's colour, so an email with
 * its pictures switched off still says who it is from.
 *
 * Colours come from the card (brand.json), so the next cafe needs nothing here.
 */

const { brand } = require('./brand');

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** 'rgb(22, 42, 31)' as '#162A1F': bgcolor and Outlook read nothing else. */
function hex(colour, fallback) {
  const s = String(colour || '').trim();
  const m = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(s);
  if (m) return `#${m.slice(1).map((n) => Math.min(255, Number(n)).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toUpperCase() : fallback;
}

/** The cafe's name, colours and logo as an email needs them. */
function look(env = process.env) {
  const b = brand(env);
  const site = String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const ink = hex(b.passForegroundColor, '#FFFFFF');
  return {
    name: b.name,
    back: hex(b.passBackgroundColor, '#000000'),
    ink,
    quiet: hex(b.passLabelColor, ink),
    // The first cafe's sign-up page names its logo differently, and its file is still in every other cafe's build.
    logo: site ? `${site}/join/${b.key === 'lbm' ? 'logo-white' : 'logo'}.png` : null,
  };
}

/**
 * The email. `blocks`, top to bottom, each one of:
 *   { text }           a line in the card's own ink
 *   { small }          a quieter, smaller one
 *   { code }           a code to type in, set large
 *   { button, href }   the one thing to tap
 * Everything is escaped here, so no caller can forget to.
 */
function render(blocks, { env = process.env, title = '' } = {}) {
  const l = look(env);
  const row = (html, above) => `<tr><td align="center" style="padding:${above}px 0 0;">${html}</td></tr>`;
  const words = (s, size, colour, extra = '') => `<p style="margin:0;font-family:${FONT};font-size:${size}px;line-height:1.5;color:${colour};${extra}">${esc(s)}</p>`;
  const rows = blocks.map((b) => {
    if (b.button) {
      return row('<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>'
        + `<td align="center" bgcolor="${l.ink}" style="background-color:${l.ink};border-radius:12px;">`
        + `<a href="${esc(b.href)}" style="display:inline-block;padding:16px 34px;font-family:${FONT};font-size:17px;line-height:1.2;font-weight:600;color:${l.back};text-decoration:none;border-radius:12px;">${esc(b.button)}</a>`
        + '</td></tr></table>', 28);
    }
    if (b.code) return row(words(b.code, 36, l.ink, 'font-weight:700;letter-spacing:6px;'), 16);
    if (b.small) return row(words(b.small, 14, l.quiet), 24);
    return row(words(b.text, 17, l.ink), 28);
  });
  const logo = l.logo
    ? `<img src="${esc(l.logo)}" width="128" alt="${esc(l.name)}" style="display:block;width:128px;max-width:128px;height:auto;border:0;font-family:${FONT};font-size:22px;font-weight:600;color:${l.ink};">`
    : words(l.name, 22, l.ink, 'font-weight:600;');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + `<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${esc(title || l.name)}</title></head>`
    + `<body style="margin:0;padding:0;background-color:${l.back};">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${l.back}" style="background-color:${l.back};"><tr><td align="center" style="padding:40px 24px 48px;">`
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:420px;">'
    + row(logo, 0) + rows.join('')
    + '</table></td></tr></table></body></html>';
}

module.exports = { render, look, _internals: { esc, hex } };
