/**
 * Trader feed (29 Dec 2026, per Dinesh): the Trader's system pushes what it
 * sends to each bookmaker to this dashboard, so it can be compared with our
 * own data (scratchings, results, race status) and checked for accuracy.
 *
 * What the sender does (their reply of 29 Dec):
 *  - HTTPS POST of JSON to one URL per bookmaker (the bookmaker's name is not in
 *    the JSON), no redirects followed, a 2xx answer within 5 s;
 *  - signs the raw body: `X-Signature: sha256=<hex HMAC-SHA256 of the body>`;
 *    a Bearer token or an X-Api-Key header with the same secret works too;
 *  - (30 Dec) their receiver guide: ONE address /api/trader-feed with a Bearer key (no
 *    bookmaker name, so the stream is called "trader"), HEAD answered 200, and a test
 *    message (RaceGuid "TEST-...", Sequence 0) that is answered 200 but not stored;
 *  - four message types, each the full picture for its type: PRICE (runners,
 *    scratched / suspended, win and place odds), STATUS, RESULT, CONDITIONS;
 *  - pushes on change, no heartbeat; each message has `Sequence` (per bookmaker,
 *    race and type) and `UtcTimestamp`: keep the highest, ignore equal or lower;
 *  - the race number is the end of `RaceGuid` ("2026-12-04-SANDOWN-R4");
 *  - near race time the race status is repeated about every 3 minutes, from 1 h
 *    before the jump until the result (at most 3 h after).
 *
 * What is kept: the latest message per bookmaker + race + type, in memory and in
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
const GUID_RE = /^(\d{4}-\d{2}-\d{2})-(.+)-R(\d{1,2})$/;
const BOOKMAKER_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const MAX_KEYS = 200000;
const KEEP_DAYS = 2;
const SAVE_EVERY_MS = 2 * 60 * 1000;

function safeEqual(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function cleanBookmaker(s) {
  const slug = String(s || '').trim().toLowerCase().replace(/[\s.]+/g, '-');
  return BOOKMAKER_RE.test(slug) ? slug : null;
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

  // key "bookmaker|raceGuid|TYPE" -> { seq, ts, at, payload }
  const store = new Map();
  // bookmaker -> { firstAt, lastAt, count, ignored, rejected, lastRejectedAt, lastRejectedReason, byType: { TYPE: { count, lastAt } } }
  const meta = new Map();
  let dirty = false;
  // The sender's one-off test message (course "Test Park", country TEST): answered 200 but not stored as a race.
  let lastTest = null; // { at, bookmaker, type, runners }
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

  function metaOf(bookmaker) {
    let m = meta.get(bookmaker);
    if (!m) {
      m = { firstAt: null, lastAt: null, count: 0, ignored: 0, rejected: 0, lastRejectedAt: null, lastRejectedReason: null, byType: {} };
      meta.set(bookmaker, m);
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

  function reject(bookmaker, reason) {
    const m = metaOf(bookmaker);
    m.rejected += 1;
    m.lastRejectedAt = new Date().toISOString();
    m.lastRejectedReason = reason;
    dirty = true;
    return { result: 'rejected', reason };
  }

  // Keeps the highest Sequence per bookmaker + race + type; equal or lower is ignored.
  function ingest(bookmaker, p) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return reject(bookmaker, 'the body is not a JSON object');
    const type = String(p.PayloadType || '').toUpperCase();
    if (!TYPES.includes(type)) return reject(bookmaker, `unknown PayloadType "${String(p.PayloadType).slice(0, 30)}"`);
    const guid = String(p.RaceGuid || '');
    if (/^TEST-/i.test(guid) || String(p.Country || '').toUpperCase() === 'TEST') {
      const runners = p.Race && Array.isArray(p.Race.Runners) ? p.Race.Runners.length : null;
      lastTest = { at: new Date().toISOString(), bookmaker, type, runners };
      dirty = true;
      return { result: 'test' };
    }
    const g = GUID_RE.exec(guid);
    if (!g) return reject(bookmaker, 'RaceGuid is not like 2026-12-04-SANDOWN-R4');
    const seq = Number(p.Sequence);
    if (!Number.isFinite(seq)) return reject(bookmaker, 'Sequence is missing or not a number');
    const ts = Number(p.UtcTimestamp);
    const key = `${bookmaker}|${guid}|${type}`;
    const old = store.get(key);
    const now = new Date().toISOString();
    const m = metaOf(bookmaker);
    if (old && seq <= old.seq) {
      m.ignored += 1;
      dirty = true;
      return { result: 'ignored' };
    }
    if (!old && store.size >= MAX_KEYS) return reject(bookmaker, 'too many races stored');
    store.set(key, { seq, ts: Number.isFinite(ts) ? ts : null, at: now, date: g[1], payload: p });
    if (!m.firstAt) m.firstAt = now;
    m.lastAt = now;
    m.count += 1;
    const t = m.byType[type] || (m.byType[type] = { count: 0, lastAt: null });
    t.count += 1;
    t.lastAt = now;
    dirty = true;
    return { result: 'stored' };
  }

  function summary() {
    const out = [];
    for (const [name, m] of meta) {
      const races = new Set();
      for (const k of store.keys()) if (k.startsWith(`${name}|`)) races.add(k.split('|')[1]);
      out.push({ name, ...m, races: races.size });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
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

  return { TYPES, cleanBookmaker, verify, ingest, summary, secretInfo, generateSecret, save, hasSecret: () => Boolean(secret()), testInfo: () => lastTest, entries: () => store };
}

module.exports = { createTraderFeed, cleanBookmaker, TYPES };
