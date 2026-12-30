/**
 * Trader feed (29 Dec 2026, per Dinesh): the Trader's system pushes what it
 * sends out to this dashboard, so it can be compared with our
 * own data (scratchings, results, race status) and checked for accuracy.
 *
 * What the sender does (their reply of 29 Dec):
 *  - HTTPS POST of JSON to one address, no redirects followed, a 2xx answer within 5 s;
 *  - signs the raw body: `X-Signature: sha256=<hex HMAC-SHA256 of the body>`;
 *    a Bearer token or an X-Api-Key header with the same secret works too;
 *  - (30 Dec) their receiver guide: ONE address /api/trader-feed with a Bearer key,
 *    HEAD answered 200, and a test message (RaceGuid "TEST-...", Sequence 0) that is
 *    answered 200 but not stored;
 *  - four message types, each the full picture for its type: PRICE (runners,
 *    scratched / suspended, win and place odds), STATUS, RESULT, CONDITIONS;
 *  - pushes on change, no heartbeat; each message has `Sequence` (per race
 *    and type) and `UtcTimestamp`: keep the highest, ignore equal or lower;
 *  - the race number is the end of `RaceGuid` ("2026-12-04-SANDOWN-R4");
 *  - near race time the race status is repeated about every 3 minutes, from 1 h
 *    before the jump until the result (at most 3 h after).
 *
 * What is kept: the latest message per race + type, in memory and in
 * trader-feed-state.json in the data folder (not in MongoDB: the dashboard only
 * reads the production database). Races older than KEEP_DAYS are dropped.
 * The secret is only ever created from System Health (master admin) or given as
 * TRADER_FEED_SECRET; it is kept in trader-feed-secret.json (mode 600), shown once
 * when created and never logged or sent back.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TYPES = ['PRICE', 'STATUS', 'RESULT', 'CONDITIONS'];
// "2026-12-30-BENDIGO-R1-3342575": date, course, race number and (live feed) an extra id. Any other
// text is still accepted (30 Dec, the Trader asked for no format check); it just cannot be matched to a race.
const GUID_RE = /^(\d{4}-\d{2}-\d{2})-(.+)-R(\d{1,2})(?:-([A-Za-z0-9_]+))?$/;
function parseGuid(guid) {
  const g = GUID_RE.exec(String(guid || ''));
  return g ? { date: g[1], course: g[2], rNo: Number(g[3]), extra: g[4] || null } : null;
}
function dateOf(p) {
  const d = String(p.Date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const t = String(p.UtcTimestamp || '');
  if (/^\d{8}/.test(t)) return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
  return new Date().toISOString().slice(0, 10);
}
const STREAM = 'trader'; // the one stream (the key prefix in the state file)
const MAX_KEYS = 200000;
const KEEP_DAYS = 2;
const SAVE_EVERY_MS = 2 * 60 * 1000;

function safeEqual(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function createTraderFeed({ dir, envSecret, log = console }) {
  const secretPath = path.join(dir, 'trader-feed-secret.json');
  const statePath = path.join(dir, 'trader-feed-state.json');
  const envKey = String(envSecret || '').trim();

  let saved = null; // { secret, by, at }
  try {
    if (fs.existsSync(secretPath)) {
      const j = JSON.parse(fs.readFileSync(secretPath, 'utf8'));
      if (j && typeof j.secret === 'string' && j.secret.length >= 32) saved = { secret: j.secret, by: j.by || null, at: j.at || null };
    }
  } catch (err) {
    log.warn(`[race-dashboard] WARNING: could not read ${secretPath}: ${err.message} -- trader feed has no secret`);
  }
  const secret = () => envKey || (saved && saved.secret) || '';

  // key "trader|raceGuid|TYPE" -> { seq, ts, at, payload }
  const store = new Map();
  // stream -> { firstAt, lastAt, count, ignored, rejected, lastRejectedAt, lastRejectedReason, byType: { TYPE: { count, lastAt } } }
  const meta = new Map();
  let dirty = false;
  // The sender's one-off test message (course "Test Park", country TEST): answered 200 but not stored as a race.
  let lastTest = null; // { at, type, runners }
  try {
    if (fs.existsSync(statePath)) {
      const j = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      for (const [k, v] of j.items || []) store.set(k, v);
      for (const [k, v] of j.meta || []) meta.set(k, v);
      if (j.lastTest && typeof j.lastTest === 'object') lastTest = j.lastTest;
    }
  } catch (err) {
    log.warn(`[race-dashboard] WARNING: could not read ${statePath}: ${err.message} -- trader feed starts empty`);
  }

  function metaOf(name) {
    let m = meta.get(name);
    if (!m) {
      m = { firstAt: null, lastAt: null, count: 0, ignored: 0, rejected: 0, lastRejectedAt: null, lastRejectedReason: null, byType: {} };
      meta.set(name, m);
    }
    return m;
  }

  // 'ok' | 'bad' | 'no-secret'. A wrong X-Signature is never rescued by another header.
  function verify(rawBody, headers) {
    const s = secret();
    if (!s) return 'no-secret';
    const sig = headers['x-signature'];
    if (sig) {
      const m = /^sha256=([0-9a-fA-F]{64})$/.exec(String(sig).trim());
      if (!m) return 'bad';
      const mac = crypto.createHmac('sha256', s).update(rawBody).digest('hex');
      return safeEqual(mac, m[1].toLowerCase()) ? 'ok' : 'bad';
    }
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(headers.authorization || '').trim());
    const tries = [bearer && bearer[1], headers['x-api-key'], headers['x-trader-key']].filter(Boolean);
    return tries.some((t) => safeEqual(String(t).trim(), s)) ? 'ok' : 'bad';
  }

  function reject(reason) {
    const m = metaOf(STREAM);
    m.rejected += 1;
    m.lastRejectedAt = new Date().toISOString();
    m.lastRejectedReason = reason;
    dirty = true;
    return { result: 'rejected', reason };
  }

  // Keeps the highest Sequence per race + type; equal or lower is ignored.
  function ingest(p) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return reject('the body is not a JSON object');
    const type = String(p.PayloadType || '').toUpperCase();
    if (!TYPES.includes(type)) return reject(`unknown PayloadType "${String(p.PayloadType).slice(0, 30)}"`);
    const guid = String(p.RaceGuid == null ? '' : p.RaceGuid).trim();
    if (/^TEST-/i.test(guid) || String(p.Country || '').toUpperCase() === 'TEST') {
      const runners = p.Race && Array.isArray(p.Race.Runners) ? p.Race.Runners.length : null;
      lastTest = { at: new Date().toISOString(), type, runners };
      dirty = true;
      return { result: 'test' };
    }
    if (!guid) return reject('RaceGuid is missing');
    if (guid.length > 200) return reject('RaceGuid is too long');
    const g = parseGuid(guid);
    const seq = Number(p.Sequence);
    if (!Number.isFinite(seq)) return reject('Sequence is missing or not a number');
    const ts = Number(p.UtcTimestamp);
    const key = `${STREAM}|${guid}|${type}`;
    const old = store.get(key);
    const now = new Date().toISOString();
    const m = metaOf(STREAM);
    if (old && seq <= old.seq) {
      m.ignored += 1;
      dirty = true;
      return { result: 'ignored' };
    }
    if (!old && store.size >= MAX_KEYS) return reject('too many races stored');
    store.set(key, { seq, ts: Number.isFinite(ts) ? ts : null, at: now, date: g ? g.date : dateOf(p), payload: p });
    if (!m.firstAt) m.firstAt = now;
    m.lastAt = now;
    m.count += 1;
    const t = m.byType[type] || (m.byType[type] = { count: 0, lastAt: null });
    t.count += 1;
    t.lastAt = now;
    dirty = true;
    return { result: 'stored' };
  }

  // Everything received so far in one object (null when nothing has arrived).
  function overall() {
    const o = { lastAt: null, count: 0, ignored: 0, rejected: 0, lastRejectedAt: null, lastRejectedReason: null, byType: {}, races: 0 };
    let any = false;
    for (const m of meta.values()) {
      if (!m.lastAt) continue;
      any = true;
      o.count += m.count; o.ignored += m.ignored; o.rejected += m.rejected;
      if (!o.lastAt || m.lastAt > o.lastAt) o.lastAt = m.lastAt;
      if (m.lastRejectedAt && (!o.lastRejectedAt || m.lastRejectedAt > o.lastRejectedAt)) { o.lastRejectedAt = m.lastRejectedAt; o.lastRejectedReason = m.lastRejectedReason; }
      for (const [t, v] of Object.entries(m.byType || {})) {
        const x = o.byType[t] || (o.byType[t] = { count: 0, lastAt: null });
        x.count += v.count;
        if (!x.lastAt || v.lastAt > x.lastAt) x.lastAt = v.lastAt;
      }
    }
    if (!any) return null;
    const races = new Set();
    for (const k of store.keys()) races.add(k.split('|')[1]);
    o.races = races.size;
    return o;
  }

  // guid -> { PRICE, STATUS, RESULT, CONDITIONS: { at, seq, payload } } for one date (the latest per type).
  function races(date) {
    const out = new Map();
    for (const [k, v] of store) {
      if (v.date !== date) continue;
      const [, guid, type] = k.split('|');
      let r = out.get(guid);
      if (!r) { r = {}; out.set(guid, r); }
      if (!r[type] || v.at > r[type].at) r[type] = { at: v.at, seq: v.seq, payload: v.payload };
    }
    return out;
  }

  function secretInfo() {
    return { source: envKey ? 'env' : saved ? 'saved' : 'none', by: !envKey && saved ? saved.by : null, at: !envKey && saved ? saved.at : null };
  }

  // Creates (or replaces) the secret and returns it, this once.
  function generateSecret(by) {
    if (envKey) throw Object.assign(new Error('The secret is set in the server settings (TRADER_FEED_SECRET), which wins over a saved one.'), { code: 'ENV' });
    const s = crypto.randomBytes(32).toString('hex');
    const tmp = `${secretPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ secret: s, by, at: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, secretPath);
    saved = { secret: s, by, at: new Date().toISOString() };
    return s;
  }

  function save() {
    if (!dirty) return;
    const d = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
    for (const [k, v] of store) if (v.date < d) store.delete(k);
    try {
      const tmp = `${statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), items: [...store], meta: [...meta], lastTest }), 'utf8');
      fs.renameSync(tmp, statePath);
      dirty = false;
    } catch (err) {
      log.warn(`[race-dashboard] WARNING: could not save ${statePath}: ${err.message}`);
    }
  }
  const timer = setInterval(save, SAVE_EVERY_MS);
  if (timer.unref) timer.unref();

  return { TYPES, verify, ingest, overall, secretInfo, generateSecret, save, hasSecret: () => Boolean(secret()), testInfo: () => lastTest, races, entries: () => store };
}

module.exports = { createTraderFeed, TYPES, parseGuid };
