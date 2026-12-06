'use strict';

/**
 * Minimal PassKit Membership REST client.
 *
 * Auth: HS256 JWT signed with the REST API key + secret from
 * app.passkit.com > Developer Tools > REST Credentials, sent as the
 * Authorization header (this mirrors PassKit's own sample code). A new
 * token is signed per request; PassKit rejects tokens issued more than a
 * few minutes earlier.
 *
 * Docs: https://docs.passkit.io/protocols/member/
 */

const crypto = require('crypto');

class PassKitError extends Error {
  constructor(status, message, body, path) {
    super(message);
    this.name = 'PassKitError';
    this.status = status;
    this.body = body;
    this.path = path;
  }
}

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

// PassKit rejects any token whose `iat` is more than a couple of minutes old
// ("jwt was issued too long ago"), so a fresh token is signed for every
// request. Signing is a single HMAC, so there is nothing worth caching.
const TOKEN_TTL_SECONDS = 300;

function env(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function baseUrl() {
  return env('PASSKIT_API_BASE', 'https://api.pub1.passkit.io').replace(/\/+$/, '');
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function getToken() {
  const key = env('PASSKIT_API_KEY');
  const secret = env('PASSKIT_API_SECRET');
  if (!key || !secret) {
    throw new ConfigError('PASSKIT_API_KEY and PASSKIT_API_SECRET must be set.');
  }
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ uid: key, iat: now, exp: now + TOKEN_TTL_SECONDS }));
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${signature}`;
}

function authHeader() {
  // PassKit's sample sends the bare JWT. Set PASSKIT_AUTH_SCHEME=Bearer if
  // your account expects "Bearer <token>" instead.
  const scheme = env('PASSKIT_AUTH_SCHEME', '').trim();
  const token = getToken();
  return scheme ? `${scheme} ${token}` : token;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Parse a grpc-gateway server-streaming body: one JSON object per line,
 * each shaped { result: ... } or { error: ... }.
 */
function parseStream(text, path) {
  const items = [];
  for (const line of String(text || '').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let obj;
    try {
      obj = JSON.parse(s);
    } catch {
      continue;
    }
    if (obj && obj.error) {
      throw new PassKitError(
        Number(obj.error.code) || 500,
        obj.error.message || 'PassKit stream error',
        obj,
        path
      );
    }
    items.push(obj && Object.prototype.hasOwnProperty.call(obj, 'result') ? obj.result : obj);
  }
  return items;
}

function errorMessage(data, status) {
  const candidate = data && (data.message || data.error);
  if (typeof candidate === 'string' && candidate) return candidate;
  if (candidate && typeof candidate === 'object') {
    if (typeof candidate.message === 'string' && candidate.message) return candidate.message;
    return JSON.stringify(candidate).slice(0, 300);
  }
  return `PassKit responded ${status}`;
}

async function request(method, path, body, opts = {}, attempt = 0) {
  const headers = { Authorization: authHeader(), Accept: 'application/json' };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let resp;
  try {
    resp = await fetch(baseUrl() + path, init);
  } catch (err) {
    if (attempt < 2) {
      await sleep(250 * (attempt + 1));
      return request(method, path, body, opts, attempt + 1);
    }
    throw new PassKitError(0, `PassKit unreachable: ${err.message}`, null, path);
  }

  // PassKit docs: on 503 back off 250ms and retry.
  if (resp.status === 503 && attempt < 3) {
    await sleep(250);
    return request(method, path, body, opts, attempt + 1);
  }

  const text = await resp.text();

  if (!resp.ok) {
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    throw new PassKitError(resp.status, errorMessage(data, resp.status), data, path);
  }

  if (opts.stream) return parseStream(text, path);

  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

/**
 * A member reference is either { id } (PassKit member id, what the pass
 * barcode encodes by default) or { externalId, programId }.
 */
function normalizeRef(ref) {
  if (ref && typeof ref.id === 'string' && ref.id) return { id: ref.id };
  if (ref && typeof ref.externalId === 'string' && ref.externalId) {
    const programId = ref.programId || env('PASSKIT_PROGRAM_ID');
    if (!programId) {
      throw new ConfigError('PASSKIT_PROGRAM_ID is required when looking members up by external ID.');
    }
    return { externalId: ref.externalId, programId };
  }
  throw new ConfigError('Member reference must contain an id or externalId.');
}

async function getMember(ref) {
  const r = normalizeRef(ref);
  if (r.id) {
    return request('GET', `/members/member/id/${encodeURIComponent(r.id)}`);
  }
  return request(
    'GET',
    `/members/member/externalId/${encodeURIComponent(r.programId)}/${encodeURIComponent(r.externalId)}`
  );
}

async function earnPoints(ref, points, eventDetails) {
  const body = { ...normalizeRef(ref), points };
  if (eventDetails) body.eventDetails = eventDetails;
  return request('PUT', '/members/member/points/earn', body);
}

async function burnPoints(ref, points, eventDetails) {
  const body = { ...normalizeRef(ref), points };
  if (eventDetails) body.eventDetails = eventDetails;
  return request('PUT', '/members/member/points/burn', body);
}

/**
 * Delete a member from PassKit, by PassKit member id. Cannot be undone there.
 * NOT YET PROVEN against PassKit: the route follows the REST mapping of the
 * deleteMember RPC (DELETE /members/member with the member in the body), the
 * same shape as the earn / burn routes above. Prove it on one spare card
 * before a batch; api/admin/passkit-retire.js stops a batch at the first
 * answer it does not understand.
 */
async function deleteMember(id) {
  const r = normalizeRef({ id });
  return request('DELETE', '/members/member', { id: r.id });
}

/**
 * Events for one member via the per-member route. Undocumented REST mapping
 * of the listEventsForMember RPC. It takes no paging, so PassKit returns at
 * most its default page (25 events, oldest first). Kept as a fallback only.
 */
async function listEventsForMember(memberId) {
  // The gateway registers this as POST and ignores the body.
  return request(
    'POST',
    `/members/member/list/events/${encodeURIComponent(memberId)}`,
    {},
    { stream: true }
  );
}

/**
 * Events for a programme with PassKit filters + paging.
 * `filters` = { limit, offset, filterGroups: [{ condition, fieldFilters: [{ filterField, filterValue, filterOperator }] }] }
 */
async function listProgramEvents(programId, filters) {
  return request(
    'POST',
    `/members/program/list/events/${encodeURIComponent(programId)}`,
    { filters },
    { stream: true }
  );
}

/** The account's programmes (streamed). La Bottega has one. */
async function listPrograms() {
  return request('POST', '/members/programs/list', { limit: 10, offset: 0 }, { stream: true });
}

module.exports = {
  listPrograms,
  getMember,
  earnPoints,
  burnPoints,
  deleteMember,
  listEventsForMember,
  listProgramEvents,
  PassKitError,
  ConfigError,
  _internals: { getToken, normalizeRef, baseUrl, parseStream },
};
