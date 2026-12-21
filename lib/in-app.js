'use strict';

/**
 * Which app's built-in browser a page or a card is being opened in, read off
 * the user agent.
 *
 * It matters because of Apple Wallet. Instagram, Facebook, Messenger and
 * Threads open links in a browser of their own, and since September 2026 that
 * browser does not hand a card to Wallet on an iPhone: the tap does nothing,
 * or warns that the "connection is not secure", on a card Safari adds at once
 * (https://developer.apple.com/forums/thread/844595). On 21 Dec 2026 Bistro 804
 * put its sign-up link on Instagram: 105 people joined in three hours, 62 of
 * them ended the evening with no card on a phone, and 27 who went back in
 * Safari were told to ask a member of staff.
 *
 * public/join/index.html has no build step, so it carries its own copy of
 * `builtInBrowser`; test/in-app.test.js holds the two together.
 */

function builtInBrowser(ua) {
  ua = String(ua || '');
  var ios = !/Android/i.test(ua) && /iPhone|iPad|iPod/i.test(ua);
  if (/Barcelona/i.test(ua)) return 'Threads';
  if (/Instagram/i.test(ua)) return 'Instagram';
  if (/MessengerForiOS|MessengerLite|Orca-Android/i.test(ua)) return 'Messenger';
  if (/FBAN|FBAV|FB_IAB|IABMV/i.test(ua)) return 'Facebook';
  if (/musical_ly|BytedanceWebview|trill_/i.test(ua)) return 'TikTok';
  if (/Snapchat/i.test(ua)) return 'Snapchat';
  if (ios && /GSA\//.test(ua)) return 'Google';
  // Any other app: its browser leaves out the "Safari/" every real one carries.
  if (ios && /AppleWebKit/i.test(ua) && !/Safari\//i.test(ua)) return 'This app';
  return '';
}

/** True where a tap on "Add to Apple Wallet" is known to go nowhere. */
function walletBlocked(ua) {
  return !/Android/i.test(String(ua || '')) && /iPhone|iPad|iPod/i.test(String(ua || ''))
    && /^(Instagram|Facebook|Messenger|Threads)$/.test(builtInBrowser(ua));
}

/** The address of one card's own page: what the app's "Open in external browser" opens. */
function cardPage(serial, token, { google = false } = {}) {
  return `/join/?card=${encodeURIComponent(serial)}&t=${encodeURIComponent(token)}${google ? '&g=1' : ''}`;
}

module.exports = { builtInBrowser, walletBlocked, cardPage };
