# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A mobile-first loyalty points scanner for La Bottega Milanese. Staff scan a
customer's QR code (a PassKit member pass, which encodes the member id), then
add stamps or redeem a free drink. The redeem cost is a server setting
(`LOYALTY_REDEEM_COST`, default 9) — never a client constant.

Deployed on Vercel as a static page plus Node functions. There is no framework
and no bundler. There are three runtime dependencies and one dev dependency:

| Package | Why |
|---|---|
| `@vercel/functions` | the `waitUntil` that keeps after-reply work alive (`lib/after.js`, which falls back to the platform's request-context symbol if the package is missing from the bundle) |
| `passkit-generator` | signs the `.pkpass` |
| `qrcode` | the SVG QR on the signup page's desktop view |
| `node-forge` (dev) | the throwaway self-signed certificate the pass tests and the dev server sign with |

`passkit-generator` brings three high-severity advisories (`joi` and
`node-forge`) whose only offered remedy is a breaking downgrade.
`scripts/audit-check.mjs`, which `npm run verify` ends with, holds the
reachability trace for each one and a review date; it fails on any advisory
not assessed there, so a new one surfaces by itself.

One external service beyond PassKit, Supabase and Google Wallet: **Resend**,
called over `fetch` (no npm package) to email a recovery code when someone
has lost their pass, and by hand to take people to a card they signed up for
and never got (`api/admin/card-email.js`). Without `RESEND_API_KEY` and `RESEND_FROM` the recovery
path simply turns itself off and the signup page says to ask a member of
staff, so nothing else breaks.

`npm install` is required before the tests run: `test/pass.test.js` signs a
real pass. The scanner itself ran with no dependencies at all until the native
pass system arrived, and a new one on the scan hot path still needs a reason
as good as `@vercel/functions` has.

Three systems hold data:

- **PassKit** owns the balance of every member who still carries a PassKit
  pass. Every balance shown or changed for them comes from a PassKit call.
- **Supabase** holds our own scan ledger (`scan_events`), which is the source
  of truth for "how many scans" and the foundation for moving off PassKit
  later. It is analytics, never a balance.
- **Supabase `members`** holds *native* members (joined on `/join`, holding a
  pass we signed) and owns their points. The scanner reads it: a `LBM:<uuid>`
  QR is served from here and never touches PassKit, and the `LBM:` prefix is
  what stops the two kinds ever being confused with a PassKit id.

## Layout

| Path | What it is |
|---|---|
| `public/index.html` | The whole client: markup, CSS and JS in one file |
| `public/vendor/jsQR-1.4.0.min.js` | Vendored QR decoder (not a CDN — see the comment on the script tag) |
| `api/loyalty.js` | `lookup_customer`, `add_points`, `remove_points`, `redeem_points` |
| `api/stats.js` | Counters and the time series behind the chart |
| `api/admin/backfill.js` | One-off import of PassKit's event log (the Make.com era) |
| `api/admin/import.js` | Brings PassKit members into the `members` table ahead of the switch-over |
| `api/admin/points.js` | Staff correction of a native member's balance (atomic RPC) |
| `api/admin/member.js` | Looks a native member up for staff, including their pass link |
| `api/admin/refresh.js` | Re-pushes passes after an artwork or theme change |
| `api/admin/passkit-retire.js` | Takes cards out of PassKit, keeping the customer and their points here (see "Cards taken out of PassKit") |
| `api/cron/season.js` | The season nudge: tells cards already in a Wallet to re-download on the day the artwork changes (Vercel Cron) |
| `api/dashboard.js` | The owner's dashboard API: sign-in, customers, history, trends, and a points change (see "The owner's dashboard") |
| `public/dashboard/index.html` | The owner's dashboard page: one file, no framework, text through `textContent` only |
| `lib/dashboard-auth.js` | The dashboard's PIN sign-in, session cookie and wrong-PIN brake |
| `lib/dashboard-data.js` | What the dashboard reads: the members copy, each customer's visits beside it, the lists, the trends, the history |
| `api/qr.js` | `/qr`, the address the printed sign-up QR code carries: a redirect to wherever the sign-up page is now, and the code's own picture (see "The sign-up QR code") |
| `api/admin/signup-link.js` | Where that code leads: read it, change it, put it back (admin secret) |
| `api/admin/card-email.js` | Emails the people who signed up and never got their card onto a phone. Counts them unless told `apply: true`, and then needs `max`, the number somebody agreed to (admin secret) |
| `lib/card-email.js` | Who gets that email, its words, and why nobody gets two: a `card-email:<member id>` row in `settings`, written before the email goes |
| `lib/email-look.js` | How every email looks: the cafe's logo on its card's colours, from `brand.json` |
| `public/operator/index.html` | The page for that: the code to download and a form to change where it leads. For whoever runs the system, not the shop; nothing links to it |
| `lib/signup-link.js` | The link, the check on an address, and the saved value with its fallbacks |
| `api/gwallet/[serial].js` | The Google Wallet "save" link for a member |
| `api/u/[pid].js` | `/u/:pid`, the link on the back of the old PassKit pass: one tap from the old card to the new one |
| `lib/passkit.js` | PassKit Membership REST client (JWT signed per request) |
| `lib/ledger.js` | PostgREST calls against `scan_events` with the service key |
| `lib/time.js` | Timezone helpers, so buckets follow the shop's clock through DST |
| `lib/after.js` | `after()`: registers post-response work with the platform so Vercel cannot freeze the function before it finishes |
| `lib/auth.js` | The admin secret gate for the backfill |
| `public/join/index.html` | The signup page for native members (replaces the Carrd page) |
| `api/join.js` | Creates a native member and answers with the pass download link |
| `api/pass/[serial].js` | The signed `.pkpass` (and an SVG QR of its link, `?qr=1`) |
| `api/wallet/v1/**` | Apple's pass web service: device registration, "what changed", latest pass, logs |
| `lib/db.js` | General PostgREST client (service key) for the members tables |
| `lib/members.js` | Native members: validation, tokens, QR message `LBM:<uuid>`, points RPC, Wallet registrations, `readAmount` |
| `lib/native-scan.js` | The `LBM:` scan path: lookup, add, remove, redeem, and the PassKit mirror both ways |
| `lib/adopt.js` | Creates the record for a PassKit member who joined after the last import, at the upgrade link or at the till |
| `lib/gwallet.js` | Google Wallet: the loyalty class and object, and the JWT for the save link |
| `lib/recovery.js` | Lost-pass recovery: a six-digit code emailed via Resend, hashed at rest, with a resend throttle and an attempt cap |
| `api/recover.js` | Trades a valid recovery code for the pass link |
| `lib/pass.js` | Builds `pass.json` from a member and signs the `.pkpass` (passkit-generator) |
| `lib/apns.js` | Tells Wallet a pass changed (HTTP/2 push with the Pass Type ID certificate) |
| `lib/wallet.js` | Shared helpers for the web service routes (ApplePass auth) |
| `pass-template/` | Pass artwork, generated from `pass-art/` by `scripts/build-pass-art.py` |
| `scripts/import-passkit.mjs` | Feeds `api/admin/import.js` from PassKit's CSV export |
| `scripts/retire-passkit.mjs` | Feeds `api/admin/passkit-retire.js` a list of PassKit ids, 25 at a time; a dry run unless `--apply` |
| `scripts/audit-check.mjs` | `npm audit` against the assessed advisories, with the reason and review date for each |
| `scripts/selfsigned-cert.js` | A throwaway certificate, so the pass suite and the dev server can sign without the real one |
| `certs/AppleWWDRCAG4.pem` | Apple's public WWDR intermediate, needed to sign passes |
| `docs/NATIVE-PASSES.md` | Setup guide and the list of placeholders for the native pass system |
| `supabase/migrations/*.sql` | Table, indexes, RLS and the two RPCs the stats read; `010` adds `members.passkit_retired_at`; `016` adds `member_visits`, which the dashboard's customer list reads (`017` to `019` are the cafes' own copies, each over its own tables) |
| `test/*.test.js` | `node --test`, no test framework |
| `vercel.json` | `outputDirectory: public`, a `buildCommand` that runs `scripts/build-brand.mjs` (nothing at all without `BRAND`; having one also suppresses framework detection), 60s `maxDuration` for the backfill, the import, the retire action, the card email, the scanner, the dashboard, the pass routes and the cron, `includeFiles` so the pass routes and the cron get the templates (every cafe's) and the certificates, the host-scoped redirect of `/` to `/join/`, the two addresses the upgrade flow is made of: `/upgrade` to the signup page's recovery form and `/u/:pid` to `api/u/[pid].js`, `/qr` to `api/qr.js` (the address in the printed sign-up code), and `crons`, the season nudge's timer. The dev server reads this file, so `npm run verify` covers the redirects and the rewrite; it ignores `crons`, which only Vercel runs (`test/cron-season.test.js` checks the entry) |

## A second cafe (`BRAND`)

The same code serves Orto (Dubai) from its own Vercel project, `orto-loyalty`,
with `BRAND=orto`. Unset, everything is La Bottega Milanese exactly as before.

| Path | What it is |
|---|---|
| `lib/brand.js` | Name, QR prefix (`ORTO:`), serial prefix, clock, phone country, pass colours, Google Wallet class, per brand. Also `dbPath` and `dbHeaders`, used by both PostgREST clients |
| `brands/<key>/brand.json` | The brand's values |
| `brands/<key>/pages.json` | `[from, to]` pairs `scripts/build-brand.mjs` applies to the two static pages at build time. Each `from` must be found exactly once, so rewording a page fails that brand's build until its pair is updated |
| `brands/<key>/pass-art/` | Source artwork: `logo.png`, `icon.png`, `stamp.png`, `strip-default.png`. `python3 scripts/build-pass-art.py --brand <key>` builds `pass-template/` and `public/join/` beside it |
| `supabase/migrations/008_orto_cafe.sql` | Orto's tables and functions: the originals under an `orto_` prefix, in the same database |

Orto's deployment does **not** hold the service key. `SUPABASE_SERVICE_KEY`
there is the project's public (anon) key, and `DB_ACCESS_KEY` is a secret the
row-level policies on the `orto_` tables check (`x-tenant-key` header,
`public.orto_access_ok()`). It can reach Orto's rows and none of La Bottega's.
Do not "fix" it by giving it the service key.

**Bistro 804** (West Yorkshire) is the third: `BRAND=bistro804`, Vercel project
`bistro804-loyalty`, tables under `bistro804_` (migration 009), the same
key-checked access. Deploy it from this checkout with
`VERCEL_ORG_ID=... VERCEL_PROJECT_ID=<bistro804-loyalty's id> npx vercel deploy --prod --yes`
(the linked project in `.vercel/` is Orto's).

**Karak Cruiser** (Leeds, The Light) is the fourth, added 17 Dec 2026:
`BRAND=karakcruiser`, Vercel project `karakcruiser-loyalty`
(`prj_DoC7DdxAuF1FeJAHYhtDod34zC0M`), tables under `karakcruiser_` (migrations
014 and 015) in its own Supabase project "Karak Cruiser Loyalty"
(`wkawjsqudbkgunszwmit`, London), the same key-checked access. Deploy with the
project id override and `--regions lhr1`. Two things in its brand.json are its
own: `passStampFill`, because its stamp is its whole logo and not a square
bean (the logo's share of the disc's width, proportions kept; unset keeps the
bean's 0.62), and `purchaseWord` (`drink`), the word on the back of the card
that reads "coffee" for every other cafe. Its `pass-art/` is drawn from the
cafe's logo by `brands/karakcruiser/art-source/draw.py`.

**Seasons.** A brand's artwork sets are the `strip-<theme>.png` files in its
`pass-art/` (and an optional `logo-<theme>.png` beside each). `PASS_THEME=auto`
picks one from `"seasons"` in its brand.json: `{ "theme", "from", "to" }` with
`MM-DD` dates, or `YYYY-MM-DD` for a date that moves (Eid). A season with no
built artwork is skipped. After a change: rebuild the art, deploy, then
`POST /api/admin/refresh` so every phone re-downloads its card.

**Each cafe has its own database** (since 30 Nov 2026): Supabase projects
"Orto Loyalty" (`ugurartjocypaccjdsod`, Mumbai) and "Bistro 804 Loyalty"
(`qixuwxpuamydqqhtteut`, London). Migrations 008 and 009 are applied THERE, not
to La Bottega's project, and the tables keep their `orto_` / `bistro804_`
prefix and key-checked access, so the code is the same as when they shared.
Each site's functions run beside its database (`serverlessFunctionRegion`:
Orto `bom1`, Bistro 804 `lhr1`); deploy with `--regions bom1` / `--regions lhr1`.

Orto has no PassKit history (`"passkit": false`), so a QR that is not `ORTO:`
is answered "not an Orto card" and never reaches the PassKit path.

## Rules that are easy to break

- **The client is not trusted.** The server decides the redeem cost; the
  client's `points_to_remove` is only logged. Keep it that way.
- **The QR string is never the balance.** An early version ran a number
  parser over the raw scanned text, so member id `4829175` displayed as
  4,829,175 points and unlocked a free drink. Only the server's `points`
  field is authoritative.
- **The ledger must never delay or break a scan.** `recordEvent` never
  throws, and handlers respond *before* they record (`respondThenRecord` in
  `api/loyalty.js`). Do not move a ledger call in front of a response.
- **Work that happens after the response must go through `after()`.** Vercel
  can freeze a function the moment `res.end()` flushes, so a bare floating
  promise is simply lost — that is how scans went uncounted. `after()`
  registers it with the platform's `waitUntil`. Two things matter and both are
  covered by tests that fail if you undo them: register **before** `send()`
  (otherwise the guarantee rests on nobody adding an `await` between the two
  lines), and keep returning the promise (the dev server and the tests await
  it, because locally there is no `waitUntil`).
- **The API is deliberately open.** `/api/loyalty` and `/api/stats` take no
  application-level authentication: the scanner has to work the instant a
  staff member picks the device up. Access control is the deployment's job
  (Vercel Deployment Protection, or simply who has the URL), so do not add a
  passcode here without being asked. `/api/admin/*` is the exception: every
  one of those endpoints is gated on `ADMIN_SECRET` through
  `lib/auth.js`'s `requireAdmin`, which also throttles guesses. They move
  balances and expose pass links, so keep them that way. Two more routes are
  gated, each its own way: `/api/dashboard` on the owner's PIN and a session
  cookie (see "The owner's dashboard"), and `/api/cron/*` on Vercel Cron's
  `CRON_SECRET` bearer, with `?force=1` taking `ADMIN_SECRET` instead.
- **The native pass path is live.** `api/loyalty.js` routes a `LBM:<uuid>` QR
  to `lib/native-scan.js`, which answers from the `members` table and never
  calls PassKit. Both systems run at once during the overlap and mirror in
  both directions: a PassKit scan of someone we imported updates their native
  row (`mirrorLegacy`), and a native scan of someone linked to a PassKit
  record sends the same earn or burn on to PassKit (`writeBack`). Neither
  mirror may fail a scan, and neither may invent a balance. Neither touches a
  row taken out of PassKit (`passkit_retired_at`): ours is the only balance
  it has, and runs ahead of anything PassKit still holds, so PassKit's figure
  written over it took the customer back to a number they had passed.
- **A balance that cannot be read must never be written.** This is the "null,
  not 0" rule in the one place it can destroy something. `members.syncPoints`
  and `/api/admin/import` write points as an *absolute* value rather than a
  delta, so an unreadable amount coerced to `0` wipes a customer, and the
  ledger holds the action's delta rather than the overwrite, so the old
  balance cannot be recovered afterwards. Use `members.readAmount`, which
  answers `null` for everything `Number()` quietly turns into `0` (`null`,
  `''`, `[]`, `false`, `'n/a'`). A real `0` is a balance; "we could not read
  it" is not.

  `lib/adopt.js` is the third absolute write and the worst place to get it
  wrong, because it *issues* the card: a customer taps the link on the back of
  a card with nine stamps and walks away with one showing none, and nothing
  about that looks like a failure. So it refuses to create a record at all
  unless the balance is a whole number ≥ 0, and a caller holding a balance it
  has already read passes it in (`mirrorLegacy` does, from the scan) rather
  than letting an odd PassKit record decide.

  The import endpoint cannot enforce that on its own, because a `0` that
  arrives as a readable number is indistinguishable from a customer who has
  nothing. PassKit's export writes no `"0"` at all -- a member on nothing has
  a blank cell, 1,657 of 5,271 on the switch-day export -- so
  `scripts/import-passkit.mjs` has to decide what a blank means, and it reads
  one as zero *only when the points column carries a value somewhere*. A
  column that is present but empty throughout is treated as unreadable, the
  same as a renamed one. Behind that, `/api/admin/import` refuses any batch
  that would write more than half of its existing non-zero balances down to
  zero, and reports `would_zero` either way. Both guards are deliberately
  loose: the first version of the unreadable check refused the real
  switch-day import, and blocking a legitimate import is worse than letting
  an odd small batch through.
- **`/api/join` must not hand back an existing member.** It is public, and
  neither an email address nor a mobile number is a secret. An email *or*
  number already on a card gets `{ ok: true, existing: true }` and nothing
  else: no `member.id` (which *is* the QR payload), no `passUrl` (whose token
  downloads their signed pass and with it their Apple credential), no name,
  no balance. One person, one card.

  To get a card back, `lib/recovery.js` emails a six-digit code to the address
  *on the card* and `/api/recover` trades it for the link — so control of the
  inbox is the proof, rather than knowledge of the address. Where
  `RESEND_API_KEY`/`RESEND_FROM` are unset the customer is sent to the
  counter, where staff have `GET /api/admin/member`.
- **`/u/:pid` takes a PassKit member id and nothing of ours.** It is the link
  on the back of the old PassKit pass, and it serves the signed pass with no
  download token — that is the point of it, and it is safe for a PassKit id
  only because PassKit already serves that pass to anyone holding the same id.
  Our own serials are not like that: `LBM-` and ten characters, printed on the
  card as the QR's alt text (`members.printableSerial`), so a serial lookup on
  that route handed a native member's pass — and the `pass_auth_token` inside
  it — to anyone who had read the front of their card. Look the id up by
  `passkit_member_id` only; `/api/pass/:serial` is where a serial is accepted,
  and it checks the download token.
- **`SUPABASE_SERVICE_KEY` is server-side only.** It bypasses RLS; the page
  must never see it.
- **Amounts that cannot be read are `null`, not `0`.** The backfill parses
  free text written by a system we no longer run; a zero would look like a
  real visit worth nothing.

## The owner's dashboard

`/dashboard/` is for the cafe's owner, not the till: their customers and
balances, the points history, new sign-ups, free drinks redeemed, trends over
7 / 30 / 90 days and by month, and adding or taking off a customer's points.
The scanner page only links to it.

- **It is the one page here that signs in.** The scanner stays open (see
  "The API is deliberately open"); the dashboard lists every customer's name,
  email and mobile and can move any balance, so it wants `DASHBOARD_PIN`, set
  per deployment (each cafe its own). No PIN, or one under eight characters,
  and every dashboard call answers 503: it is off, not open. Eight is not
  taste: the wrong-PIN brake in `lib/dashboard-auth.js` is per instance, like
  the admin gate's. Five wrong PINs from one address, or forty from everyone,
  close sign-in on that instance for fifteen minutes. The second number means
  somebody can keep the owner from signing in by guessing on purpose; that is
  the price of a PIN that cannot be guessed from many addresses, and a session
  already open (twelve hours) is not affected.
- **The session is a cookie** (`HttpOnly`, `Secure`, `SameSite=Strict`, path
  `/api/dashboard`), signed with a key made from the PIN and `ADMIN_SECRET`.
  Changing the PIN signs everyone out. A POST must be JSON.
- **A points change never writes a balance itself.** `api/dashboard.js` calls
  the scanner's own handler (`api/loyalty.js`) in-process as an `add_points`
  or `remove_points`, so every rule above still holds and the change is one
  row in `scan_events`. Its request id starts `dash-`, which is the only thing
  that tells a dashboard change from a till one (`origin()` in
  `lib/dashboard-data.js`); there is no new column and no migration.
- **Which system a change goes to** is decided by the card the customer
  carries, because here there is no QR to decide it: imported from PassKit
  with none of our cards on a phone (no row in `pass_registrations`, no
  `gwallet_object_id`) means PassKit, then the mirror; everyone else means our
  row, then the write-back. Do not send an upgraded customer down the PassKit
  path: `mirrorLegacy` is an absolute set, and PassKit's balance is only a
  copy for them. A card taken out of PassKit takes our row as well, whatever
  is on the phone. A PassKit 404 for anyone else is answered from our row by
  the scanner itself (`retiredMember`); the dashboard does not try twice.
- **A change counts as a stamp.** It is an `add` in the ledger, so it is in
  "Stamps given" and it moves the customer's last-visit date, exactly as a
  stamp at the till does.
- **The customer list is a copy, up to a minute old.** `loadMembers` walks
  `members` once (keyset, 1,000 a page, twelve columns, never a token) and
  keeps it for sixty seconds per instance; search, sorting, totals and the
  sign-up trend are JavaScript over that copy. For a customer still on a
  PassKit card the balance shown is our mirror of PassKit's, as of their last
  scan. Past a few tens of thousands of customers this wants a database
  function instead.
- **The Customer list tab is the same view with every column.** It asks
  `view=customers` for a hundred at a time and shows first name, last name,
  email, mobile, points, visits, free drinks, last visit, joined, and what
  they answered about offers and news. No column is hidden on a phone: the
  table scrolls sideways under a first column that stays put. Yunus asked for
  it on 29 Dec 2026 ("a list format of all the customers with their data").
  The name is split at the first space, because the sign-up page asks for one
  name field.
- **A visit is a day they were given a stamp or claimed a free drink**, on the
  shop's clock, wherever the stamp was added (till or dashboard). Two scans in
  a day are one visit; a lookup or points taken off is none. The counts come
  from `member_visits`, a function in the cafe's database that `loadMembers`
  calls once beside the walk (migration `016`): it answers with one JSON value
  for every customer, found under either id they have had. This is the one
  thing the dashboard needs SQL for, because counting the scan history by
  customer a page at a time would be dozens of requests. Where the function
  is not there, or does not answer, the three columns are `null` and the page
  shows a dash and says so: never a 0 nobody counted. A customer missing from
  an answer that did arrive has 0, which is known.
- **The last stamp is the later of the row's date and the history's.**
  `members.last_visit_at` has only been kept since the cards became ours, so
  a customer whose last stamp was on the earlier card had none and read
  "Never" beside a history that showed the stamp. `withVisits` moves the date
  in the copy up to the newest `add` in the history, and the one-customer
  view does the same from the history it has just read. Nothing is written
  back to `members`.
- **"Offers and news" has three answers, not two.** Yes or No is what they
  ticked on the sign-up page. A customer who was never asked there (moved
  over from the earlier card, or added by staff) is "Not asked": the column
  is `false` for them too, and that is not a no.
- **An imported customer has no join date.** Their `created_at` is the day of
  the import, so they are never counted as a sign-up and the page says
  "Earlier card".
- **Nothing is shown from before the records begin, and the page says so.**
  La Bottega's scan history starts on 14 July 2026 (as far back as PassKit's
  own log went when it was imported) and its sign-up page's first customer is
  9 October 2026. `recordsSince` in `lib/dashboard-data.js` reads both dates
  (the first from `scan_totals`, kept an hour per instance). The by-month view
  runs from the month the records begin to this one, twelve months at most,
  and its button says how many that is. A figure is compared with the period
  before only if the records were already running when that period began;
  otherwise `previous.<figure>` is null and the page says "no earlier data to
  compare with". Never turn that null into 0: "none in the 30 days before"
  would be a claim nobody can make. Where customers came from an earlier card
  (`passkit-import`), the page adds "Data from before then can't be added
  yet", which is Yunus's wording for the owner (3 Dec 2026).
- **Light only.** The page does not follow the device's dark setting, on
  Yunus's word (3 Dec 2026). There is no dark palette to keep in step.
- `node scripts/dev-server.mjs --mock --demo` adds a few hundred invented
  customers so the page has something to show; the PIN is in that file.
- **Every cafe has its own, from the one page.** `DASHBOARD_PIN` on a cafe's
  Vercel project switches that cafe's on (La Bottega 3 Dec 2026; Orto and
  Bistro 804 6 Dec 2026, on Yunus's "Yes, put it on"). Its name, clock and
  reward come from `lib/brand.js` (`shop()` in `api/dashboard.js`), and every
  read goes through `dbPath`, so it is the cafe's own tables under the cafe's
  own access key. A cafe that never had an earlier card has no
  `passkit-import` rows: its page says where the records start and nothing
  about earlier data. To look at one:
  `BRAND=bistro804 node scripts/dev-server.mjs --mock --demo`; the stand-in
  database then refuses any call that forgot the prefix, as the cafe's real
  one would. `test/dashboard-brand.test.js` holds all of this.

## The sign-up QR code

A cafe prints a QR code for its counter and its posters, and print cannot be
changed. So the code does not carry the sign-up page's address: it carries
`<PUBLIC_BASE_URL>/qr`, and `/qr` (a rewrite to `api/qr.js`) redirects to
wherever the sign-up page is now. Yunus, 8 Dec 2026: "I want to be able to
control where that signup page is as well ... if we need to change the URL".

- **The address in print is `/qr` on the site's address at the time of
  printing, for good.** Keep that address attached to the Vercel project for
  as long as codes are out there, whatever domains are added later. Do not
  rename the route or the project's `.vercel.app` name.
- **Where it leads is one saved value**: key `signup_url` in the cafe's
  `settings` table (migrations 011 La Bottega, 012 Orto, 013 Bistro 804; each
  for its own database). Nothing saved means the site's own `/join/`.
- **`/qr` is never a dead end.** No table yet, a database that does not
  answer (1.5 s, not the usual six: a phone is waiting) or a saved value that
  is not a usable address all fall back to the last address read, then to
  `/join/`. A read is kept 15 seconds per instance, so a change reaches every
  phone within that.
- **Changing it takes the admin secret, not the owner's dashboard PIN**
  (`api/admin/signup-link.js`, or the form at `/operator/`). Whoever can
  change it can send every customer who scans a poster to a page of their
  choosing, and a PIN can be eight digits handed round a shop. Do not move
  this control into the owner's dashboard. Only `https://` addresses are
  taken, and never the code's own link (a circle). Every answer is the state
  read back from the table, not what was asked for.
- **The picture**: `/api/qr?image=svg` or `image=png&size=<200 to 3000>`,
  `&download=1` for a file. Full four-module quiet zone and error correction
  Q, for print. It is open like the page it leads to.
- `/operator/` holds the admin secret in a variable while it is open and
  nowhere else; text goes through `textContent` only
  (`test/signup-link.test.js`).
- Live for Bistro 804 since 8 Dec 2026 (migration 013 applied there). Not on
  Orto's or La Bottega's sites yet; their tables are not created.

## Key functions (public/index.html)

| Function | Purpose |
|---|---|
| `startScanner()` / `stopScanner()` | Camera lifecycle |
| `tick()` | rAF loop that feeds frames to jsQR |
| `handleScan(data)` | Processes a decoded QR and triggers the lookup |
| `lookupCustomer(qrData)` | POSTs `lookup_customer`, returns points/member/history |
| `refreshCustomerPoints(qrData)` | Applies a lookup, dropping stale answers |
| `setPointsDisplay(points, message)` | Balance, copy, and whether Redeem is armed |
| `sendPoints()` / `sendRedeem()` | Mutations; both capture state before awaiting |
| `Counter` / `Chart` | The scan counter and the SVG chart, from `/api/stats` |
| `SelfUpdate` | Hashes its own source hourly and reloads when idle |

## Development

```sh
npm install      # required: the pass tests sign a real .pkpass
npm run verify   # unit tests, then end-to-end against a mock backend
npm run dev      # the whole app on localhost:3000, nothing real is touched
npm test         # unit tests alone (node --test, no test framework)
npm run audit    # npm audit against the advisories we have assessed
```

`npm run dev` runs `scripts/dev-server.mjs`, which serves `public/` and
dispatches `/api/*` to the same handlers Vercel runs. Its `--mock` backend
stubs PassKit and Supabase in memory, so no credentials are needed and no real
balance moves. The mock reimplements the two reporting RPCs and `member_visits`
in JavaScript, so it proves the page and the API but **not** the SQL in the
migrations.

Alternatively edit `public/index.html` and open it directly, or deploy to
Vercel (push to deploy). The camera needs a secure context: an `https://`
address, or `http://localhost`, which browsers already treat as secure — a
LAN IP will not work.

Environment variables are listed with their purpose in `.env.example`.
`SUPABASE_URL` and `SUPABASE_SERVICE_KEY` are required for the scan counter
and the chart; without them the scanner still works and only those are
unavailable.

Run migrations in order against the Supabase project before deploying a
change that depends on them.

## Cards taken out of PassKit

`POST /api/admin/passkit-retire` (fed by `scripts/retire-passkit.mjs`) deletes
members in PassKit and keeps the customer and their points here. It is a dry
run unless `apply: true`, refuses a card whose customer is not in `members`,
raises our balance to PassKit's when PassKit holds more (never lowers it), and
stops a batch at the first PassKit answer it does not understand. A card counts
as deleted only when PassKit answers 404 for it straight after the delete:
`lib/passkit.js` reads any 2xx as success, so a route PassKit accepts and
ignores, or a soft delete, would otherwise mark the whole run retired while
PassKit went on taking stamps. A member still there stops the batch
(`still_in_passkit`) unmarked.

A deleted card may still be in the customer's Wallet with the PassKit id as its
QR. A row marked `passkit_retired_at` (migration 010) is served from
`members` before PassKit is asked: `retiredFirst` in `api/loyalty.js` runs
alongside PassKit's reads and ahead of its writes, held to 800 ms. PassKit
cannot be relied on to refuse a member it has deleted (a soft delete, a delete
that did not happen, a restored record), and asked first it took the stamp and
answered with a figure ours had passed. If that check cannot answer in time,
`retiredMember` is the net: it serves the scan on a PassKit 404 for an id we
hold, or on any PassKit failure for a marked row. A PassKit failure for a card
PassKit still holds is NOT served from our copy.

Not yet proven against PassKit itself: the delete route in `lib/passkit.js`
(`deleteMember`), and what PassKit does to the card on the phone. Run one
spare card with `--apply --limit 1` before any batch. Migration 010 must be
applied before the first `--apply`; without it the endpoint refuses an apply
(`migration_missing`) before deleting anything.

## The season nudge (api/cron/season.js)

`PASS_THEME=auto` changes the artwork by date on the server, but a card
already in a Wallet re-downloads only when told to. Vercel Cron calls
`/api/cron/season` every quarter of an hour from 00:10 to 05:55 UTC. On an
ordinary day it answers at once without reading the database. On the first
day of a different theme it refreshes the card holders whose pass has not
changed since the shop's midnight, as many as fit in 40 seconds a run; "not
changed since midnight" is the cursor, so a short or repeated run is harmless.
A card is marked changed before it is pushed, so a card whose push every
device refused is put back (its old `pass_updated_at`, and only if nothing
has changed it since) for the next run to retry. The 05:55 run logs
`cards_still_waiting` as an error if anything is left; after it, only a
hand-run reaches them. `LAST_RUN_UTC_MIN` in the handler is that 05:55, and
the suite compares it with `vercel.json`.

A run keeps the cafe's own clock and seasons (`lib/brand.js`): Orto's
midnight is four hours before London's, and the schedule above is 04:10 to
09:55 there, after its day has changed. `lib/pass.js` lists a cafe's themes
from its artwork folder, which is why `api/cron/*.js` has `includeFiles` in
`vercel.json`: without the folder the list is `['default']` alone and no day
is ever a change day (`test/dashboard-brand.test.js`).

It needs `CRON_SECRET` in the Vercel project (Vercel sends it as the bearer
token); without it every call is refused, so each cafe's timer is off until
its own project has one. `?force=1` with `x-admin-secret` is
the hand-run. A new season added to `resolveTheme` needs nothing here.

Twenty-four runs a night needs a paid Vercel plan: Hobby allows a cron job
once a day. The team that owns `lbm-loyalty` (EfficeicnAI's projects) is on
Pro, read from the Vercel API on 2026-12-02. A cafe deployed from this
repository to a Hobby team needs the schedule cut to one run first, and the
suite's check on `vercel.json` changed with it.
