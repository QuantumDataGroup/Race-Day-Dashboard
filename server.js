/**
 * Race Day Dashboard Web Service
 * --------------------------------
 * Grid of meetings x race number x scheduled time for any date, with:
 *   - Missing-jockey / missing-trainer flags (colored outline + count badge)
 *     per race, and missing/zero/duplicate tab number
 *   - Duplicate-jockey flag (orange "D") per race
 *   - Click a race time to see runner-level detail (tab no, horse, jockey,
 *     position (once resulted), issue) in a popup
 *   - Finished-race results: green result line (tab numbers, 1st-4th) under
 *     the time on the grid, full finishing-position table in the popup
 *   - Abandoned meetings get an "ABBN" tag; abandoned races show "Abandoned"
 *     directly inside the race cell (time struck through)
 *   - Schedule-time sanity check (solid red "bad-time"): flags a race
 *     scheduled less than 15 minutes after the previous race at that
 *     meeting, an exact-duplicate scheduled time, or the 00:00 placeholder.
 *     (A separate UTC/local-timezone cross-check used to live here too --
 *     removed 11 Aug 2026 per Dinesh, see raceView.js's removal note near
 *     the top of the file for why and what it used to catch.)
 *   - Client auto-refreshes every 3 minutes (paused while the popup is open)
 *   - Light/Dark theme toggle + a "Search meeting" text box, both remembered
 *     per-browser via localStorage alongside the other grid filters
 *   - Issues report downloadable as CSV, Excel (.xlsx), JSON, or PDF
 *
 * Config: reads the MongoDB connection string from db.json (same file/
 * format used by db-service and race-schedule) -- READ ONLY, never
 * modified or copied by this program.
 *
 * Endpoints:
 *   GET /                    -> the dashboard as an HTML page (default: today)
 *   GET /?date=YYYY-MM-DD     -> dashboard for a specific date
 *   GET /?includeTrials=true  -> include trial meetings (excluded by default)
 *   GET /api/race/:id         -> runner-level detail for one race, as JSON
 *   GET /report.csv|.xlsx|.json|.pdf?date=YYYY-MM-DD -> downloadable issues
 *                                      report (missing/duplicate jockey, tab
 *                                      number problems, missing trainer,
 *                                      bad time, duplicate meetings,
 *                                      missing/duplicate race numbers,
 *                                      abandoned races) across ALL
 *                                      disciplines, not just one tab -- same
 *                                      data, four downloadable formats
 *   GET /meeting-report.csv|.xlsx|.json|.pdf?date=YYYY-MM-DD&meeting=...
 *       &country=...&discipline=T|H|G[&includeTrials=true] -> full race +
 *                                      runner details for ONE meeting (every
 *                                      race, every runner, issue or not),
 *                                      four downloadable formats -- linked
 *                                      from the small download icon next to
 *                                      each meeting name on the grid
 *   GET /meetings-list.csv|.xlsx|.json|.pdf?date=YYYY-MM-DD
 *       [&discipline=T|H|G][&includeTrials=true] -> one row per MEETING for
 *                                      the date (meeting/country/TAB/race
 *                                      count/first race time/trial/
 *                                      abandoned/has issues) -- discipline
 *                                      omitted means all three, not just
 *                                      Thoroughbred; four downloadable formats
 *   GET /health                -> DB connectivity check
 *
 * Login (added 12 Aug 2026 per Dinesh -- see raceView.js's renderLoginPage
 * comment for the full request/scoping history): one username/password per
 * person (29 Sep 2026) protects every page, API and report download, with
 * logins and downloads recorded in the activity log. Only /login, /logout,
 * /health and the static files in public/ stay open (29 Sep 2026, per
 * Dinesh -- the APIs and downloads were previously open and returned data
 * to anyone with the URL). Credentials are never stored in this repo: run
 * `node setup-auth.js` on the hosting machine to add/remove users or change
 * a password -- it writes securely-hashed passwords to a
 * local config file outside the project folder (AUTH_CONFIG_PATH below,
 * same pattern as db.json). This app never sees or logs the plaintext
 * password after setup. The session is a plain browser-session cookie (no
 * "remember me") -- closing the browser logs you out.
 *   GET  /login   -> login form
 *   POST /login   -> checks credentials, starts a session cookie
 *   GET  /logout  -> ends the session
 */

const express = require('express');
const { MongoClient } = require('mongodb');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { loadConfig, extractConnectionString } = require('./db-config');
const { dayIntegrity, idClashes } = require('./integrity-checks');
const { MIN_PASSWORD_LENGTH, USERNAME_RE, loadAuthFile, saveAuthFile, findUserIndex, usersFilePath, activeAuthPath } = require('./auth-store');
const { KEEP_PREVIOUS_MONTHS, activityLogDir, monthKey, monthFilePath, migrateLegacyLog, deleteOldMonths, readEntries } = require('./activity-log');
const { DEFAULT_COUNTRIES: MISSING_DEFAULT_COUNTRIES, pickSourceMeetings, uncheckedFeedCountries, compareMeetings, sameCourse: sameCourseName } = require('./missing-meetings');
const { generateCommentsV2 } = require('./comments-v2');
const { checkClaims } = require('./comment-facts');
const {
  RUNNERS_API_URL, NEDS_SITE_BASE, NEDS_SITE_HEADERS, parseNedsSiteMeetings, parseNedsSiteRunners,
  sameCountry, parseRunnerMeetings, compareRunners, countRunners, stillDiffers, WEIGHT_DIFF_KG,
} = require('./runners-check');
const { KEEP_DAYS: CHANGE_KEEP_DAYS, meetingSnap, raceSnap, diffMeeting, diffRace, appendChanges, readChanges, deleteOldChangeFiles } = require('./change-tracker');
const {
  buildSchedule, buildRaceDetail, renderHtml, renderLoginPage, todayStr, escapeHtml, buildIssuesReport, issuesReportToCsv,
  slugify, countrySlug, raceUrl, DISCIPLINE_SLUGS,
  buildMeetingDetailsReport, meetingDetailsReportToCsv, reportHasJockey, buildMeetingsListReport, meetingsListReportToCsv, disciplineLabel,
  renderMeetingsListPage, groupDocsByDate, buildMeetingsListRowsForRange, parseClock, deriveRaceStatus,
  renderAdminPage, renderAdminDeniedPage, renderChangesPage, renderSystemHealthPage, renderTraderFeedPage, renderMissingMeetingsPage, renderCommentChecksPage,
  renderOverviewPage, renderTicketsPage, collectIssues, ISSUE_LABELS,
} = require('./raceView');
const { createIssueTracker, priorityFor } = require('./issue-tracker');
const { SITES: OFFICIAL_SITES, NO_SITE: OFFICIAL_NO_SITE, siteUrls, DEFAULT_OFF: OFFICIAL_DEFAULT_OFF } = require('./official-sites');
const { createClickUp } = require('./clickup');
const { createPush } = require('./push');
const { createReports } = require('./reports');
const { FileSessionStore } = require('./session-store');
const {
  loadDate: loadPicksDate, summarise: summarisePicks, MAX_PICKS: PICKS_MAX, PLACE_POSITIONS: PICKS_PLACE_POSITIONS, DISCIPLINES: PICKS_DISCIPLINES,
} = require('./picks-report');

// Default config-file location changed 9 Sep 2026, per Dinesh: production's
// WinSW service actually runs out of `C:\Thilina\Dinesh project\project - 1`
// (confirmed already holding real db.json/auth.json/ignore-file data there),
// NOT `C:\Users\Dinesh\projects-config` -- that mismatch is what caused the
// EPERM write failures on the ignore-file save routes (the old default
// pointed at a folder the production service can't write to). Still
// overridable per-file via env var for any other environment (e.g. this
// codebase's own local dev machine, whose files live elsewhere).
const DB_CONFIG_PATH = process.env.DB_CONFIG_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\db.json';
const AUTH_CONFIG_PATH = process.env.AUTH_CONFIG_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\auth.json';
const FORM_IGNORE_PATH = process.env.FORM_IGNORE_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\form-line-ignores.json';
const AGE_IGNORE_PATH = process.env.AGE_IGNORE_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\age-ignores.json';
const DUP_JOCKEY_IGNORE_PATH = process.env.DUP_JOCKEY_IGNORE_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\dup-jockey-ignores.json';
const MISSING_JOCKEY_IGNORE_PATH = process.env.MISSING_JOCKEY_IGNORE_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\missing-jockey-ignores.json';
const TIME_MISMATCH_IGNORE_PATH = process.env.TIME_MISMATCH_IGNORE_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\time-mismatch-ignores.json';
const PORT = process.env.PORT || 3000;
// The dashboard's public address, for links in ClickUp messages and reports.
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://racedaydashboard.troyendata.com').replace(/\/$/, '');
const CONNECTION_NAME = process.env.DB_CONNECTION_NAME || 'mongodb-prod';

// "Missing form lines" runner-level manual overrides (28 Aug 2026, per
// Dinesh: a runner flagged as missing form lines might just be a genuine
// first-starter with no past runs -- someone checks the real source
// (punters.com.au) by hand, and if it's confirmed there's really nothing to
// find, ticks it here so the dashboard stops flagging that runner. Keyed by
// runnerId (the horse's stable identity across races, not per-race), stored
// in the same external-config-file style as auth.json/db.json so it's never
// lost on a redeploy and never committed to the repo.
let formLineIgnores = {};
try {
  if (fs.existsSync(FORM_IGNORE_PATH)) formLineIgnores = JSON.parse(fs.readFileSync(FORM_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${FORM_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}

function saveFormLineIgnores() {
  const dir = path.dirname(FORM_IGNORE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(FORM_IGNORE_PATH, JSON.stringify(formLineIgnores, null, 2), 'utf8');
}

// "Horse age issue" runner-level manual overrides -- same pattern as
// formLineIgnores above, added 7 Sep 2026 per Dinesh: "Age issue vanda ada
// highlight pannunga... Age checked no issue anda madhiri check mark poda
// podunga" (highlight it, but let someone confirm "checked, no issue" to
// clear it). Keyed by runnerId, same external-config-file style.
let ageIgnores = {};
try {
  if (fs.existsSync(AGE_IGNORE_PATH)) ageIgnores = JSON.parse(fs.readFileSync(AGE_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${AGE_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}

function saveAgeIgnores() {
  const dir = path.dirname(AGE_IGNORE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(AGE_IGNORE_PATH, JSON.stringify(ageIgnores, null, 2), 'utf8');
}

// Attaches `runner.ageIssueIgnored` (Thoroughbred only, same as the age
// check itself) so raceView.js's isAgeIssue() can skip a runner someone's
// already manually confirmed. Kept separate from attachFormLineStatus --
// this is a plain local lookup with no DB/racecards involvement, unlike
// that one.
//
// A confirmed race gets RE-SCRAPED sometimes (Dinesh, 11 Sep 2026: confirmed
// "Checked, no issue" on a missing jockey, a later re-scrape put the jockey
// back to missing, but the warning stayed hidden) -- the ignore is a
// judgement about the data AT THE TIME it was made, not a standing order to
// hide this runner forever, so it's treated as stale (and not applied, so
// the warning can reappear if the problem is still there after the
// refresh) once the race document itself has been re-scraped past the
// ignore's `ignoredAt`.
//
// Originally this compared against `updatedAt`, assumed to be AEST
// (UTC+10) based on one sample. Turned out wrong: confirmed 11 Sep 2026 by
// a real ignore-then-rescrape test (TAIF R3 / ISTA'ANAF) that `updatedAt`
// gets bumped by some other, unrelated AEST-clocked background process
// (its value keeps tracking "current AEST time" even when nothing about
// the race changed), so it doesn't reliably mean "this doc was
// re-scraped". `createdAt`, by contrast, gets reset to a fresh plain-UTC
// timestamp every time this specific race document is actually
// re-scraped (the ingest pipeline replaces the whole doc rather than
// patching fields in place -- confirmed by createdAt landing within
// seconds of `fileGeneratedAt`, which is consistently plain UTC, across
// every doc sampled), so that's the reliable "was this re-scraped" signal.
function parseIngestTimestamp(value) {
  if (!value) return null;
  const d = new Date(String(value).replace(' ', 'T') + 'Z');
  return isNaN(d.getTime()) ? null : d;
}

function isIgnoreStale(entry, doc) {
  if (!entry || !entry.ignoredAt || !doc || !doc.createdAt) return false;
  const createdAt = parseIngestTimestamp(doc.createdAt);
  if (!createdAt) return false;
  return createdAt > new Date(entry.ignoredAt);
}

function applyAgeIgnores(docs) {
  for (const doc of docs) {
    if (doc.rDiscipline !== 'T') continue;
    for (const r of (doc.runners || [])) {
      const entry = r.runnerId && ageIgnores[r.runnerId];
      r.ageIssueIgnored = Boolean(entry) && !isIgnoreStale(entry, doc);
    }
  }
}

// "Duplicate jockey" manual overrides -- same pattern as ageIgnores above,
// added 7 Sep 2026 per Dinesh: "Duplicate jockey checked with site podunga
// adau click panna checked podunga". Keyed by raceId + jockey name (NOT
// runnerId) -- being a duplicate is a property of the jockey name shared
// across runners IN THIS RACE, not of any single runner, so confirming it
// once clears it for every runner sharing that name in that race together.
let dupJockeyIgnores = {};
try {
  if (fs.existsSync(DUP_JOCKEY_IGNORE_PATH)) dupJockeyIgnores = JSON.parse(fs.readFileSync(DUP_JOCKEY_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${DUP_JOCKEY_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}

function saveDupJockeyIgnores() {
  const dir = path.dirname(DUP_JOCKEY_IGNORE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(DUP_JOCKEY_IGNORE_PATH, JSON.stringify(dupJockeyIgnores, null, 2), 'utf8');
}

function dupJockeyIgnoreKey(raceId, jockey) {
  return `${raceId}|${String(jockey).trim().toLowerCase()}`;
}

// Attaches `runner.duplicateJockeyIgnored` (Thoroughbred + Harness --
// Greyhound has no jockeys) so raceView.js's jockeyCounts() can exclude a
// confirmed runner from the duplicate tally.
function applyDupJockeyIgnores(docs) {
  for (const doc of docs) {
    if (doc.rDiscipline === 'G') continue;
    for (const r of (doc.runners || [])) {
      const entry = r.jockey && dupJockeyIgnores[dupJockeyIgnoreKey(doc._id, r.jockey)];
      r.duplicateJockeyIgnored = Boolean(entry) && !isIgnoreStale(entry, doc);
    }
  }
}

// "Missing jockey" manual overrides -- same pattern as dupJockeyIgnores
// above, added 7 Sep 2026 per Dinesh: "Missing jockey / Duplicate jockey
// Idukku checked with Site button podunga, pottadu adu issue ignore
// aaganu". Keyed by raceId + runnerId (not runnerId alone) -- whether a
// jockey is assigned is a fact about THIS race's entry, not a durable
// horse attribute, so confirming it must not silently hide a genuinely
// different missing-jockey problem for the same horse in a later race.
let missingJockeyIgnores = {};
try {
  if (fs.existsSync(MISSING_JOCKEY_IGNORE_PATH)) missingJockeyIgnores = JSON.parse(fs.readFileSync(MISSING_JOCKEY_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${MISSING_JOCKEY_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}

function saveMissingJockeyIgnores() {
  const dir = path.dirname(MISSING_JOCKEY_IGNORE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(MISSING_JOCKEY_IGNORE_PATH, JSON.stringify(missingJockeyIgnores, null, 2), 'utf8');
}

function missingJockeyIgnoreKey(raceId, runnerId) {
  return `${raceId}|${runnerId}`;
}

// Attaches `runner.missingJockeyIgnored` (Thoroughbred + Harness -- same
// disciplines countMissingJockeys() itself applies to) so raceView.js can
// skip a confirmed runner.
function applyMissingJockeyIgnores(docs) {
  for (const doc of docs) {
    if (doc.rDiscipline === 'G') continue;
    for (const r of (doc.runners || [])) {
      const entry = r.runnerId && missingJockeyIgnores[missingJockeyIgnoreKey(doc._id, r.runnerId)];
      r.missingJockeyIgnored = Boolean(entry) && !isIgnoreStale(entry, doc);
    }
  }
}

function applyFormLineIgnores(docs) {
  for (const doc of docs) {
    for (const r of (doc.runners || [])) {
      const ignored = r.hasFormLinesRaw === false && Boolean(r.runnerId && formLineIgnores[r.runnerId]);
      r.hasFormLines = r.hasFormLinesRaw !== false || ignored;
      r.formLineIgnored = ignored;
    }
  }
}

// "Time mismatch" ignores (22 Oct 2026, per Dinesh): keyed by raceId + the
// RAS time ignored, so a RAS time that changes again warns again.
let timeMismatchIgnores = {};
try {
  if (fs.existsSync(TIME_MISMATCH_IGNORE_PATH)) timeMismatchIgnores = JSON.parse(fs.readFileSync(TIME_MISMATCH_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${TIME_MISMATCH_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}
function saveTimeMismatchIgnores() {
  const dir = path.dirname(TIME_MISMATCH_IGNORE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(TIME_MISMATCH_IGNORE_PATH, JSON.stringify(timeMismatchIgnores, null, 2), 'utf8');
}

// Every manual "Confirm / Checked" override, applied fresh on each read so
// cached race data reflects a confirm straight away.
function applyAllIgnores(docs) {
  applyFormLineIgnores(docs);
  applyAgeIgnores(docs);
  applyDupJockeyIgnores(docs);
  applyMissingJockeyIgnores(docs);
  applyTimeMismatch(docs);
  applyVideoIgnores(docs);
  applyMeetingType(docs);
  applyIntegrityIgnores(docs);
}

// --- Response cache (1 Oct 2026, per Dinesh: "site a konjo optimize panni
// speed aakunga") -----------------------------------------------------
// The DB and the external feeds are remote and slow (a full dashboard load
// measured 43 s cold). Values are fresh for ttlMs; after that, for up to
// staleMs more, the old value is returned at once while one refresh runs
// in the background, so nobody waits on a refresh that isn't needed yet.
// Concurrent callers share one in-flight load.
const memoCache = new Map();
let memoSets = 0;
function cached(key, ttlMs, staleMs, load) {
  const now = Date.now();
  const hit = memoCache.get(key);
  const hasValue = hit && hit.at !== undefined;
  if (hasValue && now - hit.at < ttlMs) return Promise.resolve(hit.value);
  const usable = hasValue && now - hit.at < ttlMs + staleMs;
  if (hit && hit.pending) return usable ? Promise.resolve(hit.value) : hit.pending;
  const entry = hit || {};
  entry.pending = Promise.resolve().then(load).then((value) => {
    entry.value = value;
    entry.at = Date.now();
    entry.pending = null;
    return value;
  }, (err) => {
    entry.pending = null;
    throw err;
  });
  memoCache.set(key, entry);
  if (++memoSets % 200 === 0) {
    for (const [k, e] of memoCache) if (!e.pending && e.at !== undefined && now - e.at > 60 * 60 * 1000) memoCache.delete(k);
  }
  if (usable) {
    entry.pending.catch((err) => console.warn(`[race-dashboard] WARNING: background refresh of ${key} failed: ${err.message}`));
    return Promise.resolve(hit.value);
  }
  return entry.pending;
}

let clientPromise = null;

function getClient() {
  if (!clientPromise) {
    // MONGODB_URI (Docker/Portainer) wins over the db.json config file.
    const connectionString = process.env.MONGODB_URI
      || extractConnectionString(loadConfig(DB_CONFIG_PATH), CONNECTION_NAME).connectionString;
    const client = new MongoClient(connectionString, { serverSelectionTimeoutMS: 8000 });
    clientPromise = client.connect().then(() => client).catch((err) => {
      clientPromise = null; // allow retry on next request
      throw err;
    });
  }
  return clientPromise;
}

// --- Login config -------------------------------------------------------
//
// One login per person (29 Sep 2026, per Dinesh), managed from the admin
// page or `node setup-auth.js` (file format: auth-store.js). Returns null
// if not set up yet rather than throwing -- the server should still come
// up (so /health keeps working) with the login gate simply refusing
// everyone until a user exists.
function loadAuthConfig(configPath) {
  const config = loadAuthFile(configPath);
  if (config && !config.users.length) {
    throw new Error(`${configPath} has no users -- run "node setup-auth.js" to add one`);
  }
  return config;
}

const AUTH_USERS_PATH = usersFilePath(AUTH_CONFIG_PATH);

let authConfig = null;
let authConfigStamp = '';
function authFileStamp() {
  const p = activeAuthPath(AUTH_CONFIG_PATH);
  try {
    return `${p}|${fs.statSync(p).mtimeMs}`;
  } catch (e) {
    return '';
  }
}
function readAuthConfig() {
  const p = activeAuthPath(AUTH_CONFIG_PATH);
  try {
    authConfigStamp = authFileStamp();
    authConfig = loadAuthConfig(p);
    if (!authConfig) {
      console.warn(`[race-dashboard] WARNING: No dashboard login configured yet at ${p}. Run "node setup-auth.js" once on this machine to add a user -- until then, nobody can log in.`);
    }
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: Could not read login config at ${p}: ${err.message}`);
  }
}
readAuthConfig();

// User changes take effect without a restart: the file in use is re-read
// whenever it (or which file is in use) changes. On a bad edit the last
// good list stays in use.
function refreshAuthConfig() {
  applyAdminBootstrap();
  const stamp = authFileStamp();
  if (!stamp || stamp === authConfigStamp) return;
  const previous = authConfig;
  readAuthConfig();
  if (!authConfig) authConfig = previous;
}

// Every user change goes through here: saved to auth-users.json (see
// auth-store.js for why) and applied to the running server at once.
function saveUsers(config) {
  saveAuthFile(AUTH_USERS_PATH, config);
  authConfig = config;
  authConfigStamp = authFileStamp();
}

function findUser(username) {
  const idx = findUserIndex(authConfig, username);
  return idx === -1 ? null : authConfig.users[idx];
}

function isAdmin(req) {
  const user = findUser(req.session && req.session.username);
  return Boolean(user && user.role === 'admin');
}

// Admin-area sections (30 Sep 2026, per Dinesh): admins get all of them
// plus user management; anyone else only the ones an admin ticked for them.
// 'overview' (Oct 2026): the Overview page and its issue workflow -- a
// top-level page, not an admin-area section, so it doesn't add the Admin link.
// 'commentChecks' (28 Oct 2026, per Dinesh: "inda page a also access
// kudukkura madhri seinga"): the Comment Checks page, given like the others.
const PERMISSIONS = ['activity', 'health', 'changes', 'missing', 'overview', 'commentChecks'];
const ADMIN_AREA_PERMISSIONS = ['activity', 'health', 'changes', 'missing', 'commentChecks'];
// User type (12 Oct 2026, per Dinesh): an admin picks User ('work': can make
// dashboard changes -- Confirm / Ignore, issue status, tickets, alerts) or
// View (looks only) for every non-admin, separate from the sections ticked.
// Stored as `type`; a user saved before then counts as User when they had a
// section ticked, View otherwise (what the dashboard did until that day).
const USER_TYPES = ['work', 'view'];
function userType(user) {
  if (!user) return 'view';
  if (user.role === 'admin') return 'admin';
  if (USER_TYPES.includes(user.type)) return user.type;
  return Array.isArray(user.permissions) && user.permissions.length ? 'work' : 'view';
}
function accessOf(req) {
  const user = findUser(req.session && req.session.username);
  const admin = Boolean(user && user.role === 'admin');
  const granted = new Set(user && Array.isArray(user.permissions) ? user.permissions : []);
  const access = { admin };
  PERMISSIONS.forEach((p) => { access[p] = admin || granted.has(p); });
  access.any = ADMIN_AREA_PERMISSIONS.some((p) => access[p]);
  access.work = userType(user) !== 'view';
  return access;
}
function cleanPermissions(list) {
  return Array.isArray(list) ? PERMISSIONS.filter((p) => list.includes(p)) : [];
}
function requirePermission(permission) {
  return (req, res, next) => {
    if (accessOf(req)[permission]) return next();
    if (req.originalUrl.startsWith('/api/')) return res.status(403).json({ error: 'You do not have access to this' });
    return res.status(403).send(renderAdminDeniedPage());
  };
}
// Every dashboard change (Confirm / Ignore, issue status, tickets) -- User and admin logins only.
const requireWork = requirePermission('work');

// First-admin setup without server (RDP) access: `node setup-auth.js
// --bootstrap` on any PC writes admin-bootstrap.json (hashed password only)
// into the project folder; after it's uploaded by FTP, the next request
// adds/updates that user as an admin in auth.json and deletes the file.
// FTP access already means full control of the server code, so this opens
// no new door.
const ADMIN_BOOTSTRAP_PATH = path.join(__dirname, 'admin-bootstrap.json');
// The service account may not be allowed to delete a file uploaded by FTP
// (seen on production 29 Sep 2026), so a bootstrap file is applied once per
// distinct content rather than on every request, and any problem is written
// to the activity log -- the one server file that can be downloaded by FTP
// to diagnose it.
let lastBootstrapContent = null;
function logSystem(message) {
  console.warn(`[race-dashboard] WARNING: ${message}`);
  appendLog({ time: new Date().toISOString(), user: null, action: 'system-warning', detail: message, ip: null });
}
function applyAdminBootstrap() {
  if (!fs.existsSync(ADMIN_BOOTSTRAP_PATH)) return;
  let content;
  try {
    content = fs.readFileSync(ADMIN_BOOTSTRAP_PATH, 'utf8');
  } catch (err) {
    return;
  }
  if (content === lastBootstrapContent) return;
  lastBootstrapContent = content;
  let boot;
  try {
    boot = JSON.parse(content);
    if (!USERNAME_RE.test(boot.username || '') || !/^\$2[aby]\$/.test(boot.passwordHash || '')) {
      throw new Error('file must have a valid "username" and bcrypt "passwordHash"');
    }
    const config = loadAuthFile(activeAuthPath(AUTH_CONFIG_PATH)) || { sessionSecret: SESSION_SECRET, users: [] };
    const idx = findUserIndex(config, boot.username);
    if (idx === -1) {
      config.users.push({ username: boot.username, passwordHash: boot.passwordHash, role: 'admin', createdAt: new Date().toISOString() });
    } else {
      config.users[idx] = { ...config.users[idx], passwordHash: boot.passwordHash, role: 'admin' };
    }
    saveUsers(config);
  } catch (err) {
    logSystem(`Admin bootstrap failed (${err.code || 'error'}): ${err.message}`);
    return;
  }
  console.log(`[race-dashboard] Admin bootstrap: "${boot.username}" is now an admin.`);
  appendLog({ time: new Date().toISOString(), user: boot.username, action: 'admin-bootstrap', ip: null });
  try {
    fs.unlinkSync(ADMIN_BOOTSTRAP_PATH);
  } catch (err) {
    logSystem('Admin bootstrap applied, but admin-bootstrap.json could not be deleted -- delete it by FTP.');
  }
}

// --- Activity log -------------------------------------------------------
//
// Who logged in and who downloaded what: one file per month next to
// auth.json, files older than about 3 months deleted automatically (see
// activity-log.js). Writes never block or fail a request.
const ACTIVITY_LOG_DIR = activityLogDir(AUTH_CONFIG_PATH);

// Runs once per month (and at startup): folds in the old single log file
// and deletes months past the retention window.
let logsMaintainedMonth = null;
function maintainLogs(now) {
  const key = monthKey(now);
  if (key === logsMaintainedMonth) return;
  logsMaintainedMonth = key;
  const problems = [migrateLegacyLog(ACTIVITY_LOG_DIR), ...deleteOldMonths(ACTIVITY_LOG_DIR, now)].filter(Boolean);
  problems.forEach((p) => logSystem(p));
}

function appendLog(entry) {
  const now = new Date();
  maintainLogs(now);
  fs.appendFile(monthFilePath(ACTIVITY_LOG_DIR, monthKey(now)), JSON.stringify(entry) + '\n', (err) => {
    if (err) console.warn(`[race-dashboard] Could not write activity log: ${err.message}`);
  });
}

function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
}

// Views repeat a lot (the dashboard reloads itself every 3 minutes), so a
// view with the same dedupeKey by the same user is logged at most once per
// dedupeMs.
const lastLoggedAt = new Map();
function logActivity(req, action, detail, dedupe) {
  if (dedupe) {
    const key = `${req.session && req.session.username}|${action}|${dedupe.key}`;
    const now = Date.now();
    if (now - (lastLoggedAt.get(key) || 0) < dedupe.ms) return;
    lastLoggedAt.set(key, now);
  }
  const entry = {
    time: new Date().toISOString(),
    user: (req.session && req.session.username) || null,
    action,
    ...detail,
    ip: clientIp(req),
  };
  appendLog(entry);
}

// --- Data-change tracking (30 Sep 2026, per Dinesh) ---------------------
//
// Every 2 minutes: compare meetings/races for yesterday..today+2 with the
// last snapshot and log what was added/removed/changed (change-tracker.js).
// Only races whose updatedAt moved are re-read, plus a full re-read every
// 30 minutes in case a scrape changes data without touching updatedAt. A
// date entering the window for the first time is recorded silently, so
// data that already existed isn't reported as "added".
const CHANGE_CHECK_MS = 2 * 60 * 1000;
const CHANGE_FULL_SWEEP_MS = 30 * 60 * 1000;
const CHANGE_SNAPSHOT_PATH = path.join(ACTIVITY_LOG_DIR, 'data-changes-snapshot.json');
const TRACK_MEETING_PROJ = { mDate: 1, mCourse: 1, mCourseDisplayName: 1, mCountry: 1, mDiscipline: 1, mTrack: 1, isAbandoned: 1, numberOfRaces: 1, updatedAt: 1 };
const TRACK_RACE_PROJ = {
  rDate: 1, rCourse: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1, rNo: 1, rScheduleTime: 1, rDistance: 1, rClass: 1,
  isAbandoned: 1, resultString: 1, updatedAt: 1, rScheduleTimeUTC: 1, rScheduleTime: 1,
  'runners.runnerId': 1, 'runners.tabNo': 1, 'runners.horseName': 1, 'runners.jockey': 1, 'runners.trainer': 1,
  'runners.isScratched': 1, 'runners.bp': 1, 'runners.weight': 1,
};

// lastScrapeSeenAt: when this server last saw any meeting/race updatedAt
// move, in its own clock -- the DB's updatedAt strings carry no time zone,
// so they can't be compared with "now" directly.
let tracker = { dates: [], meetings: {}, races: {}, lastCheckAt: null, lastFullAt: 0, lastScrapeSeenAt: null, lastChangeCount: 0 };
try {
  if (fs.existsSync(CHANGE_SNAPSHOT_PATH)) tracker = { ...tracker, ...JSON.parse(fs.readFileSync(CHANGE_SNAPSHOT_PATH, 'utf8')), lastFullAt: 0 };
} catch (err) {
  console.warn(`[race-dashboard] WARNING: Could not read ${CHANGE_SNAPSHOT_PATH} (starting a fresh snapshot): ${err.message}`);
}

function trackedDates() {
  const today = Date.parse(`${todayStr()}T00:00:00Z`);
  return [-1, 0, 1, 2].map((n) => new Date(today + n * 86400000).toISOString().slice(0, 10));
}

let changeCheckRunning = false;
let changeCleanupDate = null;
async function checkDataChanges() {
  if (changeCheckRunning || !jobOn('changes')) return;
  changeCheckRunning = true;
  try {
    const db = (await getClient()).db();
    const dates = trackedDates();
    const silent = new Set(dates.filter((d) => !tracker.dates.includes(d)));
    const inWindow = (d) => dates.includes(d);
    const time = new Date().toISOString();
    const full = Date.now() - tracker.lastFullAt >= CHANGE_FULL_SWEEP_MS;
    const entries = [];
    let scrapeSeen = false;

    const meetingDocs = await db.collection('meetings').find({ mDate: { $in: dates }, isHidden: { $ne: true } }).project(TRACK_MEETING_PROJ).toArray();
    const meetings = {};
    meetingDocs.forEach((m) => { meetings[m._id] = meetingSnap(m); });
    for (const id of new Set([...Object.keys(tracker.meetings), ...Object.keys(meetings)])) {
      const prev = tracker.meetings[id];
      const cur = meetings[id];
      const date = (cur || prev).date;
      if (!inWindow(date) || silent.has(date)) continue;
      if (!prev || !cur || prev.updatedAt !== cur.updatedAt) scrapeSeen = true;
      entries.push(...diffMeeting(prev, cur, time));
    }

    const light = await db.collection('races').find({ rDate: { $in: dates }, isHidden: { $ne: true } }).project({ updatedAt: 1 }).toArray();
    const liveIds = new Set(light.map((r) => r._id));
    const toRead = full ? [...liveIds] : light.filter((r) => !tracker.races[r._id] || tracker.races[r._id].updatedAt !== (r.updatedAt || null)).map((r) => r._id);
    const races = { ...tracker.races };
    const raceInfo = {}; // raceId -> start (UTC) and its own changes, for the change alerts
    for (let i = 0; i < toRead.length; i += 500) {
      const docs = await db.collection('races').find({ _id: { $in: toRead.slice(i, i + 500) } }).project(TRACK_RACE_PROJ).toArray();
      for (const doc of docs) {
        const cur = raceSnap(doc);
        const prevSnap = tracker.races[doc._id];
        if (!silent.has(cur.date)) {
          if (!prevSnap || prevSnap.updatedAt !== cur.updatedAt) scrapeSeen = true;
          const diffs = diffRace(prevSnap, cur, time, doc._id);
          entries.push(...diffs);
          if (prevSnap && diffs.length) raceInfo[doc._id] = { startUtc: doc.rScheduleTimeUTC || null, diffs };
        }
        races[doc._id] = cur;
      }
    }
    for (const id of Object.keys(races)) {
      if (liveIds.has(id)) continue;
      const prev = races[id];
      if (inWindow(prev.date) && !silent.has(prev.date)) entries.push(...diffRace(prev, null, time, id));
      delete races[id];
    }

    tracker = {
      dates, meetings, races, lastCheckAt: time, lastFullAt: full ? Date.now() : tracker.lastFullAt,
      lastScrapeSeenAt: scrapeSeen ? time : tracker.lastScrapeSeenAt, lastChangeCount: entries.length,
    };
    if (entries.length) appendChanges(ACTIVITY_LOG_DIR, entries);
    if (Object.keys(raceInfo).length) dispatchChangeAlerts(raceInfo).catch((err) => { changeAlertState.lastError = err.message; });
    if (entries.length || silent.size || full) fs.writeFileSync(CHANGE_SNAPSHOT_PATH, JSON.stringify(tracker));
    if (changeCleanupDate !== dates[1]) {
      changeCleanupDate = dates[1];
      deleteOldChangeFiles(ACTIVITY_LOG_DIR, dates[1]).forEach((p) => logSystem(p));
    }
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: data-change check failed: ${err.message}`);
  } finally {
    changeCheckRunning = false;
  }
}

// Change alerts (B, 1 Dec 2026, per Dinesh: "OK" to "jump time, distance,
// field maarinaa (late scratching thavira) alert"). From the data-change
// check above: in the CHANGE_ALERT_MIN minutes before a race (and up to 5
// after the jump), a change to its time, distance or status, or a runner's
// jockey, barrier, weight, name or tab, a runner added or removed, goes out
// at once -- push to the bell's people and the ClickUp alerts channel -- with
// what changed. Scratchings are left out (the late scratching alert has
// them), and so is a blank being filled in (missing data arriving). A result
// changed after it was in ("result amended": a protest or correction) is
// sent whenever it happens. Each change goes once.
const CHANGE_ALERT_MIN = 60;
const CHANGE_ALERT_RACE_FIELDS = new Set(['Race time', 'Distance', 'Abandoned', 'Race removed']);
const CHANGE_ALERT_RUNNER_FIELDS = new Set(['Jockey', 'Barrier', 'Weight', 'Horse name', 'Tab number', 'Runner added', 'Runner removed']);
const changeAlertState = { lastRunAt: null, lastError: null, sent: 0 };
function parseUtcLoose(raw) {
  const s = String(raw || '');
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(s) ? s : `${s}Z`);
}
async function dispatchChangeAlerts(raceInfo) {
  if (!jobOn('change-alerts')) return;
  const nowMs = Date.now();
  const due = [];
  for (const [raceId, info] of Object.entries(raceInfo)) {
    const start = parseUtcLoose(info.startUtc);
    const mins = Number.isFinite(start) ? (start - nowMs) / 60000 : null;
    const nearJump = mins != null && mins <= CHANGE_ALERT_MIN && mins >= -5;
    const lines = [];
    let amended = false;
    for (const e of info.diffs) {
      if (e.field === 'Result' && e.old && e.new) { amended = true; lines.push(`Result amended: ${e.old} → ${e.new}`); continue; }
      if (!nearJump || e.kind === 'fixed') continue;
      if (CHANGE_ALERT_RACE_FIELDS.has(e.field)) lines.push(`${e.field}: ${e.old || '—'} → ${e.new || '—'}`);
      else if (CHANGE_ALERT_RUNNER_FIELDS.has(e.field)) lines.push(e.field === 'Runner added' || e.field === 'Runner removed' ? `${e.field}: ${e.new || e.old || e.runner}` : `${e.runner}: ${e.field} ${e.old || '—'} → ${e.new || '—'}`);
    }
    if (!lines.length) continue;
    const e0 = info.diffs[0];
    due.push({ raceId, mins, amended, lines, meeting: e0.meeting, country: e0.country, discipline: e0.discipline, raceNo: e0.raceNo, date: e0.date });
  }
  if (!due.length) return;
  const urlOf = (d) => raceUrl({ discipline: d.discipline || 'T', country: d.country, meeting: d.meeting, date: d.date, rNo: d.raceNo });
  const when = (d) => (d.mins == null ? '' : d.mins >= 1 ? ` · ${Math.round(d.mins)} min to the jump` : ' · at the jump');
  const recipients = alertRecipients().filter((u) => push.users().includes(u) && !snoozedAll(u));
  if (recipients.length) {
    const batch = due.length > 3
      ? [{ title: `${due.length} races changed near the jump`, body: due.slice(0, 4).map((d) => `${d.meeting} R${d.raceNo}: ${d.lines[0]}`).join('\n'), url: '/overview', tag: 'change-alerts', snooze: { kind: 'race', ids: due.map((d) => d.raceId) } }]
      : due.map((d) => ({ title: `${d.amended ? 'Result amended' : 'Changed'} · ${d.meeting} R${d.raceNo} (${d.country})`, body: d.lines.join('\n'), url: urlOf(d), tag: `chg-${d.raceId}`, snooze: { kind: 'race', ids: [d.raceId] } }));
    for (const p of batch) await push.sendTo(recipients, p);
  }
  if (clickup.chatEnabled) {
    await clickup.postChat([
      `**[Race Day Dashboard] ${due.every((d) => d.amended) ? 'Result amended' : 'Race changed near the jump'}${due.length > 1 ? ` · ${due.length} races` : ''}**`,
      ...due.map((d) => `- **${d.meeting} R${d.raceNo}** (${d.country})${when(d)}: ${d.lines.join('; ')} — [Open race](${PUBLIC_URL}${urlOf(d)})`),
    ].join('\n'));
  }
  changeAlertState.sent += due.length;
  Object.assign(changeAlertState, { lastRunAt: new Date(nowMs).toISOString(), lastError: null });
}

// --- System health (30 Sep 2026, per Dinesh; admins only) ---------------
//
// Everything the dashboard depends on, checked live. Results are cached for
// HEALTH_CACHE_MS so several open pages don't re-hit the slow feeds.
const SERVER_STARTED_AT = new Date();
const HEALTH_CACHE_MS = 60 * 1000;
const FEED_SLOW_MS = 20 * 1000;
// The new feed host (26 Dec 2026) is slow and uneven: the same day's Speed Map
// took 8 to 37 s and the Scratchings feed 21 to 36 s, sometimes dropping the
// connection. So a request now waits up to 90 s (was 25 s; per Dinesh), the
// System Health probe 60 s so that page doesn't hang, and a dashboard page
// waits for a feed only FEED_WAIT_MS: after that it skips that check and the
// request keeps loading in the background, so the next refresh has the data.
const FEED_TIMEOUT_MS = 90 * 1000;
const FEED_HEALTH_TIMEOUT_MS = 60 * 1000;
const FEED_WAIT_MS = 25 * 1000;
function waitAtMost(promise, ms) {
  let timer;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still loading after ${ms / 1000} s, it keeps loading in the background`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
const SCRAPE_QUIET_WARN_MS = 60 * 60 * 1000;
const CHANGE_CHECK_LATE_MS = 6 * 60 * 1000;
// Files only read at startup: uploading a newer one needs a restart.
const RESTART_FILES = ['server.js', 'raceView.js', 'auth-store.js', 'activity-log.js', 'change-tracker.js', 'views/dashboard.html', 'views/admin.html', 'views/changes.html', 'views/system-health.html', 'views/trader-feed.html', 'trader-feed.js', 'trader-compare.js', 'trader-links.js'];
let healthCache = null;

function ageText(ms) {
  const min = Math.round(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h ${min % 60} min ago` : `${Math.floor(h / 24)} d ago`;
}

async function timed(fn) {
  const start = Date.now();
  try {
    const value = await fn();
    return { ok: true, ms: Date.now() - start, value };
  } catch (err) {
    return { ok: false, ms: Date.now() - start, error: err.message };
  }
}

async function fetchFeedRows(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(FEED_HEALTH_TIMEOUT_MS) });
  if (!res.ok) throw feedHttpError(res, `HTTP ${res.status}`);
  const json = await res.json();
  return Array.isArray(json.data) ? json.data.length : 0;
}

// --- Job switches (9 Nov 2026, per Dinesh: "System Health irukka ellathukku
// ... on off button ... edawadu oru API stop panni vekkanum na") -----------
// Each background job below can be turned off from its System Health row
// (master admins). Off, the job skips every run -- no requests to its source,
// no alerts -- and what it found last stays as it was. Kept in jobs-off.json
// in the data folder, so a restart keeps it off.
const JOB_SWITCHES = new Set(['runners', 'jockeys', 'video', 'racecard-api', 'ras-times', 'missing-alerts', 'video-alerts', 'metro', 'metro-alerts', 'comment-facts', 'alerts', 'reports', 'changes', 'wrong-field-alerts', 'td-pending', 'change-alerts', 'not-ready-alerts', 'rescrape-alerts', 'near-jump', 'official-sites']);
const JOB_OFF_RETRY_MS = 10 * 60 * 1000; // a timer job that's off looks again this often
const JOBS_OFF_PATH = path.join(ACTIVITY_LOG_DIR, 'jobs-off.json');
let jobsOff = {}; // key -> { by, at }
try {
  if (fs.existsSync(JOBS_OFF_PATH)) jobsOff = JSON.parse(fs.readFileSync(JOBS_OFF_PATH, 'utf8')) || {};
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${JOBS_OFF_PATH}: ${err.message} -- every job on`);
}
function jobOn(key) { return !jobsOff[key]; }
function setJob(key, on, by) {
  if (on) delete jobsOff[key];
  else jobsOff[key] = { by, at: new Date().toISOString() };
  fs.writeFileSync(JOBS_OFF_PATH, JSON.stringify(jobsOff), 'utf8');
  healthCache = null;
}

async function runHealthChecks() {
  const now = Date.now();
  const today = todayStr();
  const checks = [];
  const add = (key, name, status, main, sub) => checks.push({ key, name, status, main, sub });

  const uptimeMs = now - SERVER_STARTED_AT.getTime();
  add('server', 'Dashboard server', 'ok', `Up ${ageText(uptimeMs).replace(' ago', '')}`,
    `Started ${SERVER_STARTED_AT.toISOString()} · memory ${Math.round(process.memoryUsage().rss / 1048576)} MB`);

  const [db, speed, scratch, video] = await Promise.all([
    timed(async () => { await (await getClient()).db().admin().ping(); }),
    timed(() => fetchFeedRows(feedUrl('getStatsGrey', today))),
    timed(() => fetchFeedRows(feedUrl('getScratchingsGrey', today))),
    timed(async () => {
      if (!jobOn('video')) return 'off'; // turned off: not asked
      const url = new URL(VIDEO_LIST_URL);
      url.searchParams.set('list-type', '2');
      url.searchParams.set('max-keys', '1');
      const res = await fetch(url.toString(), { signal: AbortSignal.timeout(10000) });
      if (res.status === 403) return 'list-denied'; // files still checked one by one
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return 'listing';
    }),
  ]);
  add('db', 'Database (MongoDB)', db.ok ? (db.ms > 1500 ? 'warn' : 'ok') : 'bad', db.ok ? `${db.ms} ms` : 'Not reachable',
    db.ok ? (db.ms > 1500 ? 'Connected, but slow to answer' : 'Connected') : db.error);

  const seen = tracker.lastScrapeSeenAt ? Date.parse(tracker.lastScrapeSeenAt) : null;
  if (seen) {
    const quiet = now - seen > SCRAPE_QUIET_WARN_MS;
    add('scrape', 'Scraped data', quiet ? 'warn' : 'ok', ageText(now - seen),
      `Last meeting/race update seen ${tracker.lastScrapeSeenAt}${quiet ? ' · nothing updated for over 60 min' : ''}`);
  } else {
    add('scrape', 'Scraped data', uptimeMs > SCRAPE_QUIET_WARN_MS ? 'warn' : 'ok', 'Not seen yet',
      'No meeting/race update seen since the server started');
  }

  const feed = (key, name, r, unit) => add(key, name, r.ok ? (r.ms > FEED_SLOW_MS ? 'warn' : 'ok') : 'bad',
    r.ok ? `${(r.ms / 1000).toFixed(1)} s` : 'Not reachable',
    r.ok ? `${r.ms > FEED_SLOW_MS ? 'Slow (over 20 s) · ' : ''}${r.value} ${unit} today` : r.error);
  feed('speedmap', 'Speed Map feed', speed, 'rows');
  feed('scratchings', 'Scratchings feed', scratch, 'meetings');
  // Trader feed (29 Dec 2026): the Trader's pushes. They push on change with no
  // heartbeat, so "quiet" is only a warning after 30 minutes.
  {
    const got = traderFeed.overall();
    const t = traderFeed.testInfo();
    if (!traderFeed.hasSecret() && !got) {
      add('trader-feed', 'Trader feed', 'off', 'Not set up yet', 'The master admin makes the secret under Setup, then it goes to the Trader developer with the address');
    } else if (!got) {
      if (t) add('trader-feed', 'Trader feed', 'warn', 'Test message received', `The Trader's test message arrived ${ageText(now - Date.parse(t.at))} (key accepted); waiting for the live races`);
      else add('trader-feed', 'Trader feed', 'warn', 'Waiting for the first push', 'The secret is set; nothing has arrived from the Trader yet');
    } else {
      const quiet = now - Date.parse(got.lastAt) > 30 * 60 * 1000;
      const rejected = got.lastRejectedAt && now - Date.parse(got.lastRejectedAt) < 60 * 60 * 1000;
      const types = ['PRICE', 'STATUS', 'RESULT', 'CONDITIONS'].map((k) => `${k} ${(got.byType[k] || {}).count || 0}`).join(' · ');
      add('trader-feed', 'Trader feed', quiet || rejected ? 'warn' : 'ok', `Last message ${ageText(now - Date.parse(got.lastAt))}`,
        `${got.races} races · ${types}` + (quiet ? ' · quiet for over 30 min' : '') + (rejected ? ` · bad message in the last hour (${got.lastRejectedReason})` : ''));
    }
  }
  const runnersLast = runnersCheckState.lastRunAt ? Date.parse(runnersCheckState.lastRunAt) : null;
  const runnersLate = !runnersLast || now - runnersLast > RUNNERS_CHECK_EVERY_MS + 60 * 60 * 1000;
  const ns = runnersCheckState.stats;
  const usedSource = runnersSourceLabel(runnersCheckState.source);
  add('runners', 'Runner check (RAS / Neds)', runnersCheckRunning ? 'ok' : (runnersCheckState.error || (runnersLate && uptimeMs > 5 * 60 * 1000) ? 'warn' : 'ok'),
    runnersCheckRunning ? 'Running now' : (runnersLast ? ageText(now - runnersLast) : 'Not run yet'),
    runnersCheckState.error ? `Last try failed (both sources): ${runnersCheckState.error} · retrying hourly${runnersLast ? ` · last good check ${ageText(now - runnersLast)}` : ''}`
      : ns ? `Every 8 h, RAS + Neds together · last with ${usedSource || '?'}${runnersCheckState.fallbackReason ? ` (other source failed: ${runnersCheckState.fallbackReason})` : ''} · ${ns.racesChecked} races in ${ns.meetings} meetings checked${ns.bySource ? ` (RAS ${ns.bySource.ras == null ? '-' : ns.bySource.ras}, Neds ${ns.bySource.neds == null ? '-' : ns.bySource.neds})` : ''}, ${ns.racesWithDifferences} with differences`
        : 'First run starts a minute after the server starts');
  const jc = jockeyCheckState;
  const jockeyLast = jc.lastRunAt ? Date.parse(jc.lastRunAt) : null;
  const nedsPaused = (jc.nedsPausedUntil || 0) > now;
  add('jockeys', 'Jockey / barrier / weight check (Neds)', jockeyCheckRunning ? 'ok' : (nedsPaused || jc.error ? 'warn' : 'ok'),
    jockeyCheckRunning ? 'Running now' : (jockeyLast ? ageText(now - jockeyLast) : 'Not run yet'),
    nedsPaused ? `Neds website paused until ${new Date(jc.nedsPausedUntil).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' })} -- it ${jc.nedsPauseReason || 'asked us to slow down'}`
      : jc.error ? `Last run failed: ${jc.error}`
        : jockeyLast ? `Every ${JOCKEY_CHECK_EVERY_MS / 3600000} h · ${jc.racesWanted} races (next ${WEIGHT_CHECK_WINDOW_MS / 3600000} h, or missing a jockey in the next 24 h), ${jc.racesChecked} checked on Neds · ${jc.jockeysFound} jockeys, ${jc.barriersMissing || 0} barriers found · ${jc.weightIssues || 0} weight differences of ${WEIGHT_DIFF_KG} kg+ (${WEIGHT_ISSUES_FOR_ALL ? 'shown to everyone' : `to ${MASTER_ADMINS.join(', ')} only`}) · RAS has no barrier / weight`
          : 'First run starts two minutes after the server starts');
  // The full "can't be checked" message lives here only (9 Oct 2026, per
  // Dinesh: System Health, admins only) -- the dashboard just marks today's
  // races Missing Video as before.
  const videoFail = videoCheckErrors.get(today);
  const cantCheck = (why) => `Race videos can't be checked right now -- ${why}. Today's Thoroughbred races in ${[...VIDEO_COUNTRIES].join('/')} show Missing Video until it works again, and video buttons won't show${videoFail ? ` (last failed check ${videoFail.at})` : ''}.`;
  if (!video.ok || videoFail) {
    add('video', 'Race video storage (S3)', 'bad', 'Not reachable', cantCheck(videoFail ? videoFail.error : `the video storage answered ${video.error}`));
  } else {
    // A refused folder listing isn't an issue -- videos are then checked race
    // by race (9 Oct 2026, per Dinesh: "Issue edawadu irundu kaattunda podu").
    add('video', 'Race video storage (S3)', 'ok', `${(video.ms / 1000).toFixed(1)} s`, 'Videos reachable');
  }

  // ClickUp tickets (Oct 2026): a warning only when connected and failing.
  const cu = clickup.status();
  if (!cu.enabled) add('clickup', 'ClickUp tickets', 'ok', 'Not connected', 'Add CLICKUP_API_TOKEN and CLICKUP_LIST_ID to the server settings to turn tickets on');
  else add('clickup', 'ClickUp tickets', cu.lastError ? 'warn' : 'ok', cu.lastError ? 'Problem' : 'Connected', cu.lastError || `New tickets in list ${cu.ticketListId} ("Support related tasks")${cu.ticketListId !== cu.listId ? `, older ones still read from ${cu.listId}` : ''} · reminders every ${TICKET_REMINDER_EVERY_MS / 60000} min`);

  // Racecard API (20 Oct 2026): the comments the warnings check.
  const rcFails = (racecardApi.failed && (!racecardApi.races || racecardApi.failed > racecardApi.races / 4)) || racecardApi.skipped > 0;
  add('racecard-api', 'Racecard API (comments)', !racecardApi.lastRunAt ? 'ok' : rcFails ? 'warn' : 'ok',
    racecardApi.lastRunAt ? `${racecardApi.races} races` : 'Starting',
    [`${RACECARD_API_URL}, else ${RACECARD_API_INTERNAL_URL} · every ${RACECARD_API_EVERY_MS / 60000} min today (resulted hourly), tomorrow every 30 min; races in the next 3 h every ${RACECARD_API_SOON_EVERY_MS / 60000} min${racecardApi.lastSoonAt ? ` (${racecardApi.soonRaces || 0} last time)` : ''}`,
      racecardSources.map((s) => `${s.key} ${s.ok} ok${s.failed ? ` / ${s.failed} failed` : ''}${s.restUntil > Date.now() ? ` (resting till ${new Date(s.restUntil).toLocaleTimeString('en-GB', { timeZone: process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo', hour: '2-digit', minute: '2-digit' })})` : ''}`).join(', '),
      racecardApi.lastRunAt ? `last ${new Date(racecardApi.lastRunAt).toLocaleTimeString('en-GB', { timeZone: process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo', hour: '2-digit', minute: '2-digit' })}` : '',
      racecardApi.failed || racecardApi.skipped ? `${racecardApi.failed || 0} failed: ${racecardApi.lastError}` : ''].filter(Boolean).join(' · '));

  // RAS times (22 Oct 2026): the Time mismatch check; Neds when RAS fails.
  const viaNeds = rasTimes.source === 'Neds';
  add('ras-times', 'Race times (RAS / Neds)', rasTimes.lastError || (rasTimes.nedsPageErrors || []).length ? 'warn' : 'ok',
    rasTimes.lastRunAt ? `${rasTimes.races} races${viaNeds ? ' via Neds' : ''}` : rasTimes.lastError ? 'Failed' : 'Starting',
    [`${TIME_CHECK_COUNTRIES.join(', ')} · RAS every ${RAS_EVERY_MS / 60000} min, today + tomorrow; warns when more than ${TIME_MISMATCH_MIN} min out`,
      viaNeds && rasTimes.rasError ? `RAS not reachable (${rasTimes.rasError}), so Neds day pages every ${NEDS_TIMES_EVERY_MS / 60000} min (no MEX/SPA/ARG/URU/BRZ/SAU there)` : '',
      rasTimes.lastRunAt ? `last ${new Date(rasTimes.lastRunAt).toLocaleTimeString('en-GB', { timeZone: process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo', hour: '2-digit', minute: '2-digit' })}` : '',
      (rasTimes.nedsPageErrors || []).length ? `Neds pages failed: ${rasTimes.nedsPageErrors.join('; ')}` : '',
      rasTimes.lastError ? `failed: ${rasTimes.lastError}` : ''].filter(Boolean).join(' · '));

  // Missing meeting alerts (25 Oct 2026): push + bell, Telegram, ClickUp group.
  const fmtTime = (iso) => new Date(iso).toLocaleTimeString('en-GB', { timeZone: process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo', hour: '2-digit', minute: '2-digit' });
  add('missing-alerts', 'Missing meeting alerts', missingAlertState.lastError || telegramState.lastError || missingAlertState.chatError ? 'warn' : 'ok',
    missingAlertState.lastRunAt ? `${missingAlertState.open.length} missing` : 'Starting',
    [`every ${MISSING_ALERT_EVERY_MS / 60000} min, after ${MISSING_ALERT_AFTER_MS / 60000} min in the feed`,
      `Telegram ${telegramEnabled() ? (telegramState.lastSentAt ? `on, last sent ${fmtTime(telegramState.lastSentAt)}` : 'on') : 'off (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)'}`,
      `ClickUp group ${clickup.enabled && MISSING_CHAT_CHANNEL_ID !== 'off' ? 'on' : 'off (CLICKUP_MISSING_CHANNEL_ID)'}`,
      missingAlertState.lastRunAt ? `last ${fmtTime(missingAlertState.lastRunAt)}` : '',
      telegramState.lastError ? `Telegram failed: ${telegramState.lastError}` : '',
      missingAlertState.chatError || '',
      missingAlertState.lastError ? `failed: ${missingAlertState.lastError}` : ''].filter(Boolean).join(' · '));

  // Missing videos to ClickUp (25 Oct 2026).
  add('video-alerts', 'Missing video alerts', videoAlertState.lastError ? 'warn' : 'ok',
    clickup.enabled && VIDEO_CHAT_CHANNEL_ID !== 'off' ? `${videoAlertState.sent} meeting${videoAlertState.sent === 1 ? '' : 's'} sent` : 'Off',
    ['ClickUp "Missing Videos", 2 h / 1 h / 30 min before a meeting starts, every 5 min',
      videoAlertState.lastRunAt ? `last ${fmtTime(videoAlertState.lastRunAt)}` : '',
      `${Object.keys(videoIgnores).length} race${Object.keys(videoIgnores).length === 1 ? '' : 's'} ignored`,
      videoAlertState.lastError ? `failed: ${videoAlertState.lastError}` : ''].filter(Boolean).join(' · '));

  // Metropolitan meetings from Racing Australia (6 Nov 2026).
  const metroKnown = Object.values(metroState.meetings).filter((v) => v.type);
  const metroPaused = Date.now() < (metroState.pausedUntil || 0);
  add('metro', 'Metropolitan meetings (Racing Australia)', metroPaused || metroState.lastError ? 'warn' : 'ok',
    metroPaused ? 'Paused (track list in use)' : metroState.lastRunAt ? `${metroKnown.filter((v) => v.type === 'Metro').length} metro of ${metroKnown.length}` : 'Starting',
    ['Once a day, today to +2, one page a minute; a meeting read once is kept; without a type there, the metro track list (METRO_TRACKS)',
      metroState.lastRunAt ? `last ${fmtTime(metroState.lastRunAt)} (${metroState.lastRead} page${metroState.lastRead === 1 ? '' : 's'})` : '',
      metroPaused ? `paused until ${fmtTime(new Date(metroState.pausedUntil).toISOString())}: ${metroState.pauseReason}` : '',
      metroState.lastError && !metroPaused ? `failed: ${metroState.lastError}` : ''].filter(Boolean).join(' · '));

  // Change alerts near the jump / result amended (1 Dec 2026).
  add('change-alerts', 'Change alerts', changeAlertState.lastError ? 'warn' : 'ok',
    `${changeAlertState.sent} race${changeAlertState.sent === 1 ? '' : 's'} sent`,
    [`Time / distance / status / jockey / barrier / weight / field changes in the ${CHANGE_ALERT_MIN} min before a race, and results amended: push + ClickUp alerts, from the data-change check`,
      changeAlertState.lastRunAt ? `last ${fmtTime(changeAlertState.lastRunAt)}` : '',
      changeAlertState.lastError ? `failed: ${changeAlertState.lastError}` : ''].filter(Boolean).join(' · '));

  // Wrong field / horse in two races to ClickUp (1 Dec 2026).
  add('wrong-field-alerts', 'Wrong field alerts', wrongFieldAlertState.lastError ? 'warn' : 'ok',
    clickup.enabled && WRONG_FIELD_CHANNEL_ID !== 'off' ? `${wrongFieldAlertState.open} open · ${wrongFieldAlertState.sent} sent` : 'Off',
    ['ClickUp "Wrong field": wrong field / horse in two races, today and tomorrow, races not run yet, every 5 min',
      wrongFieldAlertState.lastRunAt ? `last ${fmtTime(wrongFieldAlertState.lastRunAt)}` : '',
      wrongFieldAlertState.lastError ? `failed: ${wrongFieldAlertState.lastError}` : ''].filter(Boolean).join(' · '));

  // Not ready N min before the race to ClickUp (1 Dec 2026).
  // Re-scrape needed + the near-jump Neds re-read (8 Dec 2026).
  add('rescrape-alerts', 'Re-scrape alerts', rescrapeState.lastError ? 'warn' : 'ok',
    `${rescrapeState.meetings} meeting${rescrapeState.meetings === 1 ? '' : 's'} · ${rescrapeState.sent} sent`,
    [`ClickUp "Wrong field": a meeting whose source changed after it was scraped (scratching, runners / jockey / barrier / weight, time, abandoned, race missing), races not run yet, every 5 min; "all in" after the re-scrape`,
      rescrapeState.lastRunAt ? `last ${fmtTime(rescrapeState.lastRunAt)}` : '',
      rescrapeState.lastError ? `failed: ${rescrapeState.lastError}` : ''].filter(Boolean).join(' · '));
  add('near-jump', 'Near-jump Neds re-read', nearJumpState.lastError ? 'warn' : 'ok',
    nearJumpState.lastRunAt ? `${nearJumpState.today} races today` : 'Starting',
    [`Neds race page read once more when a race is ${NEAR_JUMP_WINDOW_MS / 60000} min from the jump (jockey / barrier / weight / runners), every ${NEAR_JUMP_EVERY_MS / 60000} min, at most ${NEAR_JUMP_MAX} a run`,
      nearJumpState.lastRunAt ? `last ${fmtTime(nearJumpState.lastRunAt)}, ${nearJumpState.racesRead} read` : '',
      nearJumpState.lastError ? `failed: ${nearJumpState.lastError}` : ''].filter(Boolean).join(' · '));

  add('not-ready-alerts', 'Not-ready alerts', notReadyAlertState.lastError ? 'warn' : 'ok',
    clickup.enabled && WRONG_FIELD_CHANNEL_ID !== 'off' ? `${notReadyAlertState.open} open · ${notReadyAlertState.sent} sent` : 'Off',
    [`ClickUp "Wrong field": races starting in the next ${NOT_READY_ALERT_MIN} min that are still Not ready for the Trader (wrong field, race missing, scratching, runners, jockeys, TAB, time, results), every 2 min`,
      notReadyAlertState.lastRunAt ? `last ${fmtTime(notReadyAlertState.lastRunAt)}` : '',
      notReadyAlertState.lastError ? `failed: ${notReadyAlertState.lastError}` : ''].filter(Boolean).join(' · '));

  // TD pending issues to ClickUp (1 Dec 2026).
  add('td-pending', 'TD pending issues', tdPendingState.lastError ? 'warn' : 'ok',
    clickup.enabled && TD_PENDING_CHANNEL_ID !== 'off' ? (tdPendingState.lastRunAt ? `${tdPendingState.recurring} coming back · ${tdPendingState.old} over a week` : `From ${String(TD_PENDING_HOUR).padStart(2, '0')}:00`) : 'Off',
    [`ClickUp "TD Pending Issues": once a day from ${String(TD_PENDING_HOUR).padStart(2, '0')}:00, the last ${TD_PENDING_DAYS} race days re-checked, new groups only`,
      tdPendingState.lastRunAt ? `last ${fmtTime(tdPendingState.lastRunAt)}` : '',
      tdPendingState.lastError ? `failed: ${tdPendingState.lastError}` : ''].filter(Boolean).join(' · '));

  // Metro meeting scratching / runner alerts (9 Nov 2026).
  add('metro-alerts', 'Metro meeting alerts', metroAlertState.lastError ? 'warn' : 'ok',
    metroAlertState.lastRunAt ? `${metroAlertState.open} open · ${metroAlertState.sent} sent` : `From ${String(METRO_ALERT_FROM_HOUR).padStart(2, '0')}:00`,
    ['Scratching not updated / runner missing or mismatched at today\'s Metropolitan meetings, every 5 min from 06:00, push + ClickUp Chat',
      metroAlertState.lastRunAt ? `last ${fmtTime(metroAlertState.lastRunAt)}` : '',
      metroAlertState.lastError ? `failed: ${metroAlertState.lastError}` : ''].filter(Boolean).join(' · '));

  // Comment fact check (27 Oct 2026): master admin only.
  add('comment-facts', 'Comment fact check', commentFactState.lastError ? 'warn' : 'ok',
    commentFactState.lastRunAt ? `${commentFactState.open.filter((a) => a.key).length} race${commentFactState.open.filter((a) => a.key).length === 1 ? '' : 's'} flagged` : 'Starting',
    [`every ${COMMENT_FACT_EVERY_MS / 60000} min, Thoroughbred races in the next ${COMMENT_FACT_WINDOW_MS / 3600000} h · to ${MASTER_ADMINS.join(', ')} only`,
      commentFactState.lastRunAt ? `${commentFactState.races} races checked · last ${fmtTime(commentFactState.lastRunAt)}` : '',
      commentFactState.lastError ? `failed: ${commentFactState.lastError}` : ''].filter(Boolean).join(' · '));

  // Race alerts sent by the server (Oct 2026): push to closed apps / tabs and ClickUp Chat.
  const ps = push.status();
  add('alerts', 'Race alerts (push + ClickUp Chat)', alertDispatch.lastError || ps.lastError ? 'warn' : 'ok',
    `${ps.devices} device${ps.devices === 1 ? '' : 's'}`,
    [`${ps.users} user${ps.users === 1 ? '' : 's'} get pushed alerts · ${ps.sent} sent since start`,
      cu.chat ? `ClickUp Chat at 30 / 10 min · ${alertDispatch.chatSent} message${alertDispatch.chatSent === 1 ? '' : 's'}${alertDispatch.lastChatAt ? `, last ${new Date(alertDispatch.lastChatAt).toLocaleTimeString('en-GB', { timeZone: process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo', hour: '2-digit', minute: '2-digit' })}` : ''}` : 'ClickUp Chat off',
      `UK / US comment issues to admins: ${alertDispatch.commentVersionSent || 0}`,
      alertDispatch.lastError || ps.lastError || ''].filter(Boolean).join(' · '));

  // Weekly report (Oct 2026).
  const rs = reports.status();
  // Official sites (8 Dec 2026): reachability, list on the card's button.
  {
    const os = officialSummary();
    add('official-sites', 'Official sites', 'ok',
      officialState.lastRunAt ? `${os.ok} of ${os.on} reachable` : 'Not checked yet',
      [`${os.total} official racing sites (one per country / code), each opened 3 times a day (every 8 h) to see it can be reached`,
        os.blocked ? `${os.blocked} blocked (left alone for 6 h)` : '', os.error ? `${os.error} not answering` : '',
        os.total - os.on ? `${os.total - os.on} turned off` : '',
        officialState.lastRunAt ? `last ${fmtTime(officialState.lastRunAt)}` : ''].filter(Boolean).join(' · '));
  }

  add('reports', 'Reports to ClickUp', rs.lastError ? 'warn' : 'ok',
    rs.last ? `${rs.last.kind === 'weekly' ? 'Weekly' : 'Daily'} sent ${rs.last.at.slice(0, 10)}` : (rs.enabled ? 'None sent yet' : 'Not connected'),
    rs.lastError || `Weekly every Monday ${rs.sendHour}:00 Sri Lanka time${rs.dailyOn ? ' · daily every day' : ''} · ${rs.chat ? 'ClickUp Chat "Weakly Reports" with the PDF link (no task)' : 'Chat channel off'}`);

  const lastCheck = tracker.lastCheckAt ? Date.parse(tracker.lastCheckAt) : null;
  add('changes', 'Data Changes check', lastCheck && now - lastCheck <= CHANGE_CHECK_LATE_MS ? 'ok' : (uptimeMs < 60000 ? 'ok' : 'warn'),
    lastCheck ? ageText(now - lastCheck) : 'Not run yet',
    lastCheck ? `Runs every ${CHANGE_CHECK_MS / 60000} min · last found ${tracker.lastChangeCount} change${tracker.lastChangeCount === 1 ? '' : 's'}` : 'Starts a few seconds after the server starts');

  const probe = path.join(ACTIVITY_LOG_DIR, '.health-write-test');
  const writable = await timed(async () => { fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe); });
  const users = authConfig ? authConfig.users : [];
  add('logins', 'Logins & logs', writable.ok && users.length ? 'ok' : 'bad', `${users.length} user${users.length === 1 ? '' : 's'}`,
    `${users.filter((u) => u.role === 'admin').length} admin · using ${path.basename(activeAuthPath(AUTH_CONFIG_PATH))} · ` +
    (writable.ok ? 'server can save users and logs' : `server can't write its folder: ${writable.error}`));

  const stale = [];
  let newest = 0;
  for (const rel of RESTART_FILES) {
    try {
      const m = fs.statSync(path.join(__dirname, rel)).mtimeMs;
      newest = Math.max(newest, m);
      if (m > SERVER_STARTED_AT.getTime()) stale.push(rel);
    } catch (e) { /* a file this build doesn't have */ }
  }
  let cssTime = null;
  try { cssTime = fs.statSync(path.join(__dirname, 'public', 'styles.css')).mtime.toISOString(); } catch (e) { /* none */ }
  add('deploy', 'Deployed code', stale.length ? 'warn' : 'ok', newest ? new Date(newest).toISOString() : '-',
    stale.length ? `Uploaded after the server started, restart WinSW to load: ${stale.join(', ')}` : `Latest code file upload${cssTime ? ` · styles.css ${cssTime}` : ''}`);

  for (const c of checks) {
    if (!JOB_SWITCHES.has(c.key)) continue;
    c.switchable = true;
    const off = jobsOff[c.key];
    if (off) Object.assign(c, { status: 'off', main: 'Off', sub: `Turned off by ${off.by} at ${off.at} -- not running, last data kept · ${c.sub || ''}` });
  }
  const bad = checks.filter((c) => c.status === 'bad');
  const warn = checks.filter((c) => c.status === 'warn');
  const overall = bad.length ? 'bad' : warn.length ? 'warn' : 'ok';
  const offCount = checks.filter((c) => c.status === 'off').length;
  const summary = (overall === 'ok' ? 'All systems OK'
    : [bad.length ? `${bad.length} down` : '', warn.length ? `${warn.length} warning${warn.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(', '))
    + (offCount ? ` · ${offCount} turned off` : '');
  return { checkedAt: new Date().toISOString(), overall, summary, problems: [...bad, ...warn].map((c) => c.name), checks };
}

async function getHealth(fresh) {
  if (!fresh && healthCache && Date.now() - Date.parse(healthCache.checkedAt) < HEALTH_CACHE_MS) return healthCache;
  healthCache = await runHealthChecks();
  return healthCache;
}

// Falls back to a random per-process secret if login isn't set up yet, so
// the session middleware always has something to sign cookies with -- those
// sessions just won't matter since login is blocked anyway until setup runs.
const SESSION_SECRET = (authConfig && authConfig.sessionSecret) || crypto.randomBytes(32).toString('hex');

// TAB/Non-TAB lives on the `meetings` collection (`isTAB`), not on the race
// document itself -- join it in here via `meetingId`. Returns a Map of
// meetingId -> { isTAB } (defaults to true for missing/unknown meetings so
// they still render normally rather than vanishing under the TAB filter).
async function fetchMeetingExtrasByMeetingId(meetingIds) {
  const map = new Map();
  if (!meetingIds.length) return map;
  const client = await getClient();
  const meetingDocs = await client.db().collection('meetings')
    .find({ _id: { $in: meetingIds } })
    // rsMeetingId (21 Sep 2026, per Dinesh) -- the external speed-map stats
    // service's own meeting id, needed by attachSpeedMapStatus below to
    // join its per-race EventID ("<rsMeetingId>:<raceNo>") back to one of
    // OUR races. tabMeetingId (21 Sep 2026, per Dinesh) -- a DIFFERENT
    // external id, needed by attachScratchingStatus below to join the
    // scratchings feed's "MeetingID" the same way.
    .project({ _id: 1, isTAB: 1, isHidden: 1, rsMeetingId: 1, tabMeetingId: 1 })
    .toArray();
  for (const m of meetingDocs) map.set(m._id, { isTAB: m.isTAB !== false, isHidden: m.isHidden === true, rsMeetingId: m.rsMeetingId || null, tabMeetingId: m.tabMeetingId || null });
  return map;
}

// Lightweight fetch for the "Meetings List" date-RANGE view (7 Sep 2026,
// per Dinesh -- see raceView.js's renderMeetingsListPage). Deliberately
// does NOT project runners at all -- that view shows no issue detection
// (just meeting/race-count/TAB/trial/abandoned), so skipping the runner
// fields (and the racecards/video joins fetchRaceDocs does for the single-
// date dashboard) keeps a wide date range fast. `doc.runners = []` is set
// so buildSchedule()/buildMeetingsListReport() -- built assuming runners
// exist -- still run cleanly (their issue counts just come back 0/null,
// which this view doesn't render anyway).
async function fetchRaceDocsForDateRange(fromDate, toDate, includeTrials) {
  const client = await getClient();
  // isHidden (16 Sep 2026, per Dinesh) -- the upstream provider's own flag
  // for races it doesn't want published (hiddenReason samples: "Non-TAB",
  // "Extra race", "Abandoned"/"Abended"), left unfiltered until now so
  // these were showing on the dashboard/meetings-list/exports right
  // alongside real races.
  const filter = { rDate: { $gte: fromDate, $lte: toDate }, isHidden: { $ne: true } };
  if (!includeTrials) filter.isTrail = false;

  const docs = await client.db().collection('races')
    .find(filter)
    .project({
      _id: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1, rNo: 1, rScheduleTime: 1,
      meetingId: 1, rStatus: 1, isOpen: 1, isAbandoned: 1, isTrail: 1, resultString: 1, rDate: 1,
    })
    .toArray();

  const meetingIds = [...new Set(docs.map((d) => d.meetingId).filter(Boolean))];
  const meetingExtrasByMeetingId = await fetchMeetingExtrasByMeetingId(meetingIds);
  const visibleDocs = [];
  for (const doc of docs) {
    const extras = meetingExtrasByMeetingId.get(doc.meetingId);
    // A race not individually flagged isHidden can still belong to a
    // meeting the provider hid outright (confirmed 16 Sep 2026 -- several
    // meetings were isHidden:true with no race-level flag to match), so
    // the meeting's own isHidden is checked too, not just the race's.
    if (extras && extras.isHidden) continue;
    doc.isTAB = extras ? extras.isTAB : true;
    doc.runners = [];
    visibleDocs.push(doc);
  }
  return visibleDocs;
}

// Race-replay videos (1 Sep 2026, per Dinesh) -- uploaded to an S3-compatible
// bucket as `client1/{date}/{country}_{course with spaces->underscores}_race
// {rNo}_{date}.mp4` (verified against a real file: AUS_SCONE_race5_2026-09-
// 01.mp4). Only produced for Thoroughbred races in AUS/GB/SAF/IRE so far --
// confirmed the DB's own `rCountry` values match these exact codes. The
// bucket supports a normal S3 ListObjectsV2 listing, so this fetches the
// WHOLE date's folder in one request (paginating if needed) rather than
// probing every race individually with its own HTTP call.
const VIDEO_LIST_URL = 'https://s3.troyendata.com/rob-rp-videos/';
const VIDEO_COUNTRIES = new Set(['AUS', 'GB', 'SAF', 'IRE']);

// The three external feeds are fetched once per date and shared by the
// dashboard, every race popup and the health page (see cached()).
const FEED_FRESH_MS = 2 * 60 * 1000;
const FEED_STALE_MS = 10 * 60 * 1000;

function listVideoKeysForDate(dateStr) {
  return cached(`feed-video|${dateStr}`, FEED_FRESH_MS, FEED_STALE_MS, () => loadVideoKeysForDate(dateStr));
}

async function loadVideoKeysForDate(dateStr) {
  const keys = new Set();
  let continuationToken = null;
  do {
    const url = new URL(VIDEO_LIST_URL);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', `client1/${dateStr}/`);
    url.searchParams.set('max-keys', '1000');
    if (continuationToken) url.searchParams.set('continuation-token', continuationToken);
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(10000) });
    if (res.status === 403) throw Object.assign(new Error('the video storage answered HTTP 403 (Access Denied) to the folder listing'), { listDenied: true });
    if (!res.ok) throw new Error(`the video storage answered HTTP ${res.status}`);
    const xml = await res.text();
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.add(m[1]);
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const tokenMatch = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
    continuationToken = truncated && tokenMatch ? tokenMatch[1] : null;
  } while (continuationToken);
  return keys;
}

// Checks every non-trial Thoroughbred race in the eligible countries against
// the day's video listing, regardless of whether it's resulted yet (1 Sep
// 2026, per Dinesh -- an upcoming race can already have its video uploaded,
// and this is one listing call for the whole date either way, so there's no
// cost to checking all of them rather than only finished ones). Attaches
// `doc.hasVideo`/`doc.videoUrl` to every checked race. Whether a *missing*
// video counts as a real problem (vs. just "hasn't run yet") is decided
// downstream in raceView.js's buildSchedule, which only flags it once the
// race also has a result -- this function itself doesn't gate on that.
// When videos can't be checked at all, the races are marked as having no
// video, so today's show Missing Video as before (9 Oct 2026, per Dinesh:
// "Previous kaattuna madhiri wenu"); the reason is on System Health only,
// kept here per date.
const videoCheckErrors = new Map(); // dateStr -> { error, at }

// Folder listing refused (9 Oct 2026): the bucket started answering 403 to
// the listing while every file stays publicly readable, so each race's own
// file is checked with a HEAD request instead. A file found is remembered
// for 12 hours; one not there yet is re-checked after 3 minutes for today
// and later (it may be uploaded any moment), 6 hours for past days. The
// listing is tried again every 10 minutes.
const VIDEO_LIST_RETRY_MS = 10 * 60 * 1000;
const VIDEO_FOUND_TTL_MS = 12 * 60 * 60 * 1000;
const VIDEO_MISSING_TTL_MS = 3 * 60 * 1000;
const VIDEO_MISSING_PAST_TTL_MS = 6 * 60 * 60 * 1000;
let videoListDeniedUntil = 0;
const videoFileCache = new Map(); // key -> { exists, at } | { pending }

async function videoFileExists(key, dateStr) {
  const hit = videoFileCache.get(key);
  if (hit && hit.pending) return hit.pending;
  const missingTtl = dateStr < todayStr() ? VIDEO_MISSING_PAST_TTL_MS : VIDEO_MISSING_TTL_MS;
  if (hit && Date.now() - hit.at < (hit.exists ? VIDEO_FOUND_TTL_MS : missingTtl)) return hit.exists;
  const pending = fetch(`${VIDEO_LIST_URL}${key}`, { method: 'HEAD', signal: AbortSignal.timeout(10000) }).then((res) => {
    if (res.ok) return true;
    // 404, or 403 for a file that isn't there when listing is refused.
    if (res.status === 404 || res.status === 403) return false;
    throw new Error(`the video storage answered HTTP ${res.status}`);
  });
  videoFileCache.set(key, { pending });
  try {
    const exists = await pending;
    videoFileCache.set(key, { exists, at: Date.now() });
    if (videoFileCache.size > 20000) {
      for (const [k, v] of videoFileCache) if (v.at && Date.now() - v.at > VIDEO_FOUND_TTL_MS) videoFileCache.delete(k);
    }
    return exists;
  } catch (err) {
    if (hit) videoFileCache.set(key, hit); else videoFileCache.delete(key);
    throw err;
  }
}

// A course whose videos are sometimes named with the track it ran on --
// ours TURFFONTEIN, the file SAF_TURFFONTEIN_STANDSIDE_race1_... on 31 Oct
// 2026, plain SAF_TURFFONTEIN_... other days (per Dinesh: "TURFFONTEIN
// STANDSIDE-nu irukku ada add pannunga").
const VIDEO_TRACK_NAMES = { 'SAF|TURFFONTEIN': ['STANDSIDE'] };

// File names to try for a race when there's no listing to match against:
// ours, then with " PARK" added for GB/IRE (ours KEMPTON, the file
// GB_KEMPTON_PARK_... -- see similarVideoKey), then with a track name from
// VIDEO_TRACK_NAMES.
function videoKeyCandidates(dateStr, doc) {
  const course = String(doc.rCourseDisplayName || '').trim();
  const keys = [buildVideoKey(dateStr, doc.rCountry, course, doc.rNo)];
  if ((doc.rCountry === 'GB' || doc.rCountry === 'IRE') && !/\bPARK$/i.test(course)) {
    keys.push(buildVideoKey(dateStr, doc.rCountry, `${course} PARK`, doc.rNo));
  }
  for (const track of VIDEO_TRACK_NAMES[`${doc.rCountry}|${course.toUpperCase()}`] || []) {
    keys.push(buildVideoKey(dateStr, doc.rCountry, `${course} ${track}`, doc.rNo));
  }
  return keys;
}

// The day's listing, or null when the storage refuses listings (then files
// are checked one by one).
async function videoKeysOrNull(dateStr) {
  if (Date.now() < videoListDeniedUntil) return null;
  try {
    return await listVideoKeysForDate(dateStr);
  } catch (err) {
    if (!err.listDenied) throw err;
    videoListDeniedUntil = Date.now() + VIDEO_LIST_RETRY_MS;
    console.warn(`[race-dashboard] WARNING: race video listing refused (${err.message}) -- checking each race's file instead`);
    return null;
  }
}

// One race's video key, or null.
async function findVideoKey(dateStr, doc, existingKeys) {
  if (existingKeys) {
    const exact = buildVideoKey(dateStr, doc.rCountry, doc.rCourseDisplayName, doc.rNo);
    return existingKeys.has(exact) ? exact : similarVideoKey(existingKeys, dateStr, doc);
  }
  for (const key of videoKeyCandidates(dateStr, doc)) {
    if (await videoFileExists(key, dateStr)) return key;
  }
  return null;
}

async function attachVideoStatus(docs, dateStr) {
  // A future day's races have no videos yet (and Missing Video is today
  // only), so there is nothing to look up -- the alerts bell loads tomorrow
  // every minute (Oct 2026).
  if (dateStr > todayStr() || !jobOn('video')) return;
  const eligible = docs.filter((d) => d.rDiscipline === 'T' && VIDEO_COUNTRIES.has(d.rCountry) && !d.isTrail);
  if (!eligible.length) return;

  try {
    const existingKeys = await videoKeysOrNull(dateStr);
    // Up to 8 file checks at a time when there's no listing.
    let next = 0;
    await Promise.all(Array.from({ length: existingKeys ? 1 : 8 }, async () => {
      while (next < eligible.length) {
        const doc = eligible[next++];
        const key = await findVideoKey(dateStr, doc, existingKeys);
        doc.hasVideo = Boolean(key);
        if (key) doc.videoUrl = `${VIDEO_LIST_URL}${key}`;
      }
    }));
    videoCheckErrors.delete(dateStr);
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: could not check race videos for ${dateStr}: ${err.message}`);
    videoCheckErrors.set(dateStr, { error: err.message, at: new Date().toISOString() });
    for (const doc of eligible) if (doc.hasVideo !== true) doc.hasVideo = false;
  }
}

// The video can be named a little differently from our course -- ours
// KEMPTON, the file GB_KEMPTON_PARK_race1_... (5 Oct 2026, per Dinesh:
// "ipdi vanda ada anda meeting nameku podunga"). Same date, country and race
// number, and a course name with every word of ours (sameCourse); used only
// when exactly one course like that has videos that day.
function similarVideoKey(existingKeys, dateStr, doc) {
  const prefix = `client1/${dateStr}/${doc.rCountry}_`;
  const suffix = `_race${doc.rNo}_${dateStr}.mp4`;
  const hits = [...existingKeys].filter((k) => k.startsWith(prefix) && k.endsWith(suffix)
    && sameCourseName(doc.rCourseDisplayName, k.slice(prefix.length, k.length - suffix.length).replace(/_/g, ' ')));
  return hits.length === 1 ? hits[0] : null;
}

function buildVideoKey(dateStr, country, course, raceNo) {
  const courseKey = String(course || '').trim().replace(/\s+/g, '_');
  return `client1/${dateStr}/${country}_${courseKey}_race${raceNo}_${dateStr}.mp4`;
}

// Greyhound speed-map ("pace") predictions come from an external stats
// service (21 Sep 2026, per Dinesh: "Idu da Speed map varra source"). Each
// row there carries an EventID shaped "<rsMeetingId>:<raceNo>" -- and
// meetings.rsMeetingId is that EXACT same id already stored against our
// own meeting docs (verified against a real DUBBO meeting: rsMeetingId
// "527050139" matched EventID "527050139:6" for race 6). So a race present
// in this feed but with no matching doc in our own `speedMaps` collection
// is a genuine sync gap -- not just "no prediction made yet" -- and gets
// flagged as "Missing Speed Map", the same way attachVideoStatus above
// flags a genuinely missing video rather than one that just hasn't been
// uploaded.
// The Speed Map and Scratchings feeds moved (26 Dec 2026, per Dinesh): the old
// address 57.181.204.168:8085 stopped answering, the same service now runs at
// japanvision.co:8085 and wants an API key (`?apiKey=`; without it HTTP 401
// "Missing or wrong API key"). The key is only ever set by Dinesh, in the server
// settings (FEED_API_KEY, Portainer) -- it is not in the code or in git and is
// never logged (errors carry the status only, not the address).
const FEED_BASE_URL = (process.env.FEED_BASE_URL || 'http://japanvision.co:8085').replace(/\/+$/, '');
// Spaces or quotes around the pasted value are dropped.
const cleanFeedKey = (s) => String(s || '').trim().replace(/^["']|["']$/g, '').trim();
const FEED_API_KEY_ENV = cleanFeedKey(process.env.FEED_API_KEY);
// Second way to give the key (26 Dec 2026, per Dinesh, who can't always get at
// the Portainer stack): the master admin pastes it on System Health and it is
// kept in feed-key.json in the data folder (never in git, never logged, never
// sent back to the browser -- only its length). The server setting wins when
// both exist.
const FEED_KEY_PATH = path.join(ACTIVITY_LOG_DIR, 'feed-key.json');
let feedKeySaved = null; // { key, by, at }
try {
  if (fs.existsSync(FEED_KEY_PATH)) {
    const j = JSON.parse(fs.readFileSync(FEED_KEY_PATH, 'utf8'));
    if (j && cleanFeedKey(j.key)) feedKeySaved = { key: cleanFeedKey(j.key), by: j.by || null, at: j.at || null };
  }
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${FEED_KEY_PATH}: ${err.message} -- no saved feed key`);
}
function feedApiKey() { return FEED_API_KEY_ENV || (feedKeySaved && feedKeySaved.key) || ''; }
function feedKeySource() { return FEED_API_KEY_ENV ? 'env' : feedKeySaved ? 'saved' : 'none'; }
function feedUrl(endpoint, dateStr) {
  const url = `${FEED_BASE_URL}/${endpoint}/${dateStr}`;
  const key = feedApiKey();
  return key ? `${url}?apiKey=${encodeURIComponent(key)}` : url;
}
// A refused key says whether the server has one at all (a Portainer variable
// must also be listed in the stack's environment section to reach the
// container) or the feed turned it down; any other status keeps the plain
// wording of its caller. Only the key's length is shown, never the key.
function feedHttpError(res, plain) {
  if (res.status !== 401) return new Error(plain);
  const key = feedApiKey();
  const where = FEED_API_KEY_ENV ? 'FEED_API_KEY is set in the server' : 'saved on System Health';
  return new Error(key
    ? `The feed refused our API key (${where}, ${key.length} characters): the key is wrong or incomplete`
    : 'The feed needs an API key and none is set: the master admin can paste it on System Health (Feed API key), or it can be added as FEED_API_KEY in the Portainer stack (variable plus a line under environment, then redeploy)');
}

function fetchGreyhoundSpeedMapEventKeys(dateStr) {
  return cached(`feed-speedmap|${dateStr}`, FEED_FRESH_MS, FEED_STALE_MS, () => loadGreyhoundSpeedMapEventKeys(dateStr));
}

async function loadGreyhoundSpeedMapEventKeys(dateStr) {
  // A bigger timeout than the video listing's above -- this returns every
  // runner-row for every Greyhound race that date (thousands of rows) in
  // one response, confirmed to genuinely take 8+ seconds even on a plain
  // curl (21 Sep 2026), not just slow from this dev box.
  const res = await fetch(feedUrl('getStatsGrey', dateStr), { signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
  if (!res.ok) throw feedHttpError(res, `Speed map stats request failed (${res.status})`);
  const json = await res.json();
  const rows = Array.isArray(json.data) ? json.data : [];
  const keys = new Set();
  for (const row of rows) {
    if (row && row.EventID) keys.add(String(row.EventID));
  }
  return keys;
}

async function attachSpeedMapStatus(docs, dateStr) {
  // Only Greyhound races have this external source -- `doc.rsMeetingId` is
  // attached in fetchRaceDocs from fetchMeetingExtrasByMeetingId above;
  // no id, no way to build the EventID key, so nothing to check.
  const eligible = docs.filter((d) => d.rDiscipline === 'G' && !d.isTrail && d.rsMeetingId);
  if (!eligible.length) return;

  let upstreamKeys;
  try {
    upstreamKeys = await waitAtMost(fetchGreyhoundSpeedMapEventKeys(dateStr), FEED_WAIT_MS);
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: could not fetch greyhound speed map stats for ${dateStr}: ${err.message} -- skipping speed map check`);
    return;
  }

  const client = await getClient();
  const raceIds = eligible.map((d) => d._id);
  const speedMapDocs = await client.db().collection('speedMaps').find({ rId: { $in: raceIds } }, { projection: { rId: 1 } }).toArray();
  const syncedRaceIds = new Set(speedMapDocs.map((s) => s.rId));

  for (const doc of eligible) {
    const eventKey = `${doc.rsMeetingId}:${doc.rNo}`;
    doc.missingSpeedMap = upstreamKeys.has(eventKey) && !syncedRaceIds.has(doc._id);
  }
}

// Scratchings feed (21 Sep 2026, per Dinesh: "Inda Page'la irundu da
// Scratchings varudu... vanda scratchings ella update aagi irukkanu check
// pannunga, idula irukka scratchings update aagi illan na, warning
// kaattunga"). A different external id space than the speed-map source
// above: each meeting here carries a numeric "MeetingID" that matches
// meetings.tabMeetingId (NOT rsMeetingId) -- verified against real
// meetings (21 Sep 2026: ANGERS FR's tabMeetingId "469588" matched
// MeetingID 469588; Angle Park AUS and FFOS LAS GB matched the same way).
// Also covers ALL disciplines (Thoroughbred/Harness/Greyhound), unlike the
// Greyhound-only speed map feed above. A runner listed there as scratched
// (matched to one of OUR race's runners by tab/box number) but not yet
// marked isScratched in our own race doc is a genuine sync gap, flagged
// "Scratching Not Updated" the same way as the other external-source
// checks. An external RunnerNo with no match in our own runners list
// (checked 21 Sep 2026: several Yonkers Raceway harness races list a
// scratched runner numbered 9, one past our field of 8) is a reserve/
// emergency runner never part of our own field, not a sync gap -- skipped
// rather than flagged.

// The day's feed meetings, shared by the scratching check below and the
// Missing Meetings page. Fresher than the other feeds: a scratching is
// time-critical.
function fetchScratchingsFeed(dateStr) {
  return cached(`feed-scratchings|${dateStr}`, 60 * 1000, 5 * 60 * 1000, () => loadScratchingsFeed(dateStr));
}

// The feed often answers 504 "Upstream timed out after 15s" and then works
// on the next try (seen 1 Oct 2026), so one failed request is retried.
async function loadScratchingsFeed(dateStr) {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(feedUrl('getScratchingsGrey', dateStr), { signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
      if (!res.ok) throw feedHttpError(res, `Scratchings request failed (${res.status})`);
      const json = await res.json();
      return Array.isArray(json.data) ? json.data : [];
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function fetchScratchingsByMeetingRace(dateStr) {
  const meetings = await fetchScratchingsFeed(dateStr);
  const map = new Map(); // "<tabMeetingId>:<raceNo>" -> [{RunnerNo, Runner}, ...]
  for (const m of meetings) {
    if (!m || m.MeetingID == null || !m.races) continue;
    for (const raceNoStr of Object.keys(m.races)) {
      const entry = m.races[raceNoStr];
      if (entry && Array.isArray(entry.scratchings) && entry.scratchings.length) {
        map.set(`${m.MeetingID}:${raceNoStr}`, entry.scratchings);
      }
    }
  }
  return map;
}

async function attachScratchingStatus(docs, dateStr) {
  const eligible = docs.filter((d) => !d.isTrail && d.tabMeetingId);
  if (!eligible.length) return;

  let scratchingsByKey;
  try {
    scratchingsByKey = await waitAtMost(fetchScratchingsByMeetingRace(dateStr), FEED_WAIT_MS);
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: could not fetch scratchings for ${dateStr}: ${err.message} -- skipping scratching check`);
    return;
  }

  for (const doc of eligible) {
    const scratchings = scratchingsByKey.get(`${doc.tabMeetingId}:${doc.rNo}`);
    if (!scratchings) { doc.missingScratching = false; continue; }
    const unsynced = [];
    for (const scr of scratchings) {
      const runner = (doc.runners || []).find((r) => r.tabNo === scr.RunnerNo);
      if (runner && !runner.isScratched) {
        unsynced.push(runner.horseName || scr.Runner);
        // Per-runner flag (22 Sep 2026, per Dinesh: "Scratching update aagi
        // illanna warning waranu... runner name pakkathula like Age, Formline
        // issues") -- buildRaceDetail (raceView.js) reads this to show
        // "Scratching Not Updated" in the same per-runner Issue column as
        // the other checks, not just the race-level grid flag above.
        runner.missingScratching = true;
      }
    }
    doc.missingScratching = unsynced.length > 0;
    doc.missingScratchingNames = unsynced;
  }
}

// --- Runners check (2 Oct 2026, per Dinesh) -------------------------------
// Runners from two sources compared with ours (see runners-check.js), for
// today to 2 days ahead, every 8 hours ("Per day 3 times check panna podu 8
// hours once"): AUS + NZ for every code, plus the Missing Meetings
// countries for thoroughbred. Both sources are read in every run, at the
// same time, and the differences from both are shown, tagged by source (see
// mergeRunnerChecks; 8 Oct 2026 -- before that they took turns). When one fails, the other's
// result is used alone. The RAS API is one request per day; the Neds
// website is one page per day plus one per race we have (two at a time).
// Races already resulted are skipped. The result is kept in memory and in
// runners-check-state.json (so a restart doesn't trigger an extra run), and
// attachRunnersCheck() reads it for the grid and the race popup -- nothing
// waits on a source during a page load. A "Check now" button runs it on
// demand, at most once every 10 minutes.
const RUNNERS_CHECK_EVERY_MS = 8 * 60 * 60 * 1000;
const RUNNERS_CHECK_RETRY_MS = 60 * 60 * 1000; // after a failed run
const RUNNERS_CHECK_MANUAL_GAP_MS = 10 * 60 * 1000;
const RUNNERS_CHECK_STATE_PATH = path.join(ACTIVITY_LOG_DIR, 'runners-check-state.json');
const RUNNERS_API_TIMEOUT_MS = 60 * 1000;
const RUNNERS_SOURCES = { ras: 'RAS API', neds: 'Neds website' };
let runnersCheckState = { lastRunAt: null, lastAttemptAt: null, durationMs: null, dates: [], stats: null, error: null, races: {}, source: null, fallbackReason: null, trigger: null };
let runnersCheckRunning = false;
try {
  if (fs.existsSync(RUNNERS_CHECK_STATE_PATH)) runnersCheckState = { ...runnersCheckState, ...JSON.parse(fs.readFileSync(RUNNERS_CHECK_STATE_PATH, 'utf8')) };
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${RUNNERS_CHECK_STATE_PATH}: ${err.message} -- next runners check starts fresh`);
}

// Node's fetch only says "fetch failed"; the reason is on err.cause.
function networkReason(err) {
  const code = err && err.cause && (err.cause.code || err.cause.name);
  if (code) return `${err.message} (${code})`;
  if (err && err.name === 'TimeoutError') return `no answer within ${RUNNERS_API_TIMEOUT_MS / 1000} s`;
  return String((err && err.message) || err);
}

async function fetchSource(label, url, options = {}) {
  let res;
  try {
    res = await fetch(url, { ...options, signal: AbortSignal.timeout(RUNNERS_API_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`${label} not reachable: ${networkReason(err)}`);
  }
  if (!res.ok) throw new Error(`${label} answered ${res.status}`);
  return res;
}

// --- RAS API politeness (3 Nov 2026, per Dinesh: "RAS Api-la check
// pandrappo konjo slow ha check pannunga, 1h-ku oru thadava check
// pannunga") -------------------------------------------------------------
// Every RAS request goes through fetchRasMeetings(): a day's meeting list is
// read at most once an hour and shared by the time check and the runners
// check ("Check now" included; a failure is also kept for the hour), and
// the requests go one at a time, RAS_GAP_MS apart.
const RAS_EVERY_MS = 60 * 60 * 1000;
const RAS_GAP_MS = 5 * 1000;
const rasDays = new Map(); // dateStr -> { at, pending } | { at, json } | { at, error }
let rasQueue = Promise.resolve();
let rasLastAt = 0;
function fetchRasMeetings(dateStr) {
  const hit = rasDays.get(dateStr);
  if (hit && (hit.pending || Date.now() - hit.at < RAS_EVERY_MS)) {
    return hit.pending || (hit.error ? Promise.reject(hit.error) : Promise.resolve(hit.json));
  }
  for (const [d, v] of rasDays) if (!v.pending && Date.now() - v.at >= RAS_EVERY_MS) rasDays.delete(d);
  const pending = rasQueue.then(async () => {
    const wait = rasLastAt + RAS_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await (await fetchSource(RUNNERS_SOURCES.ras, `${RUNNERS_API_URL}?date=${dateStr}`)).json();
    } finally {
      rasLastAt = Date.now();
    }
  });
  rasQueue = pending.catch(() => {});
  rasDays.set(dateStr, { at: Date.now(), pending });
  pending.then((json) => rasDays.set(dateStr, { at: Date.now(), json }), (error) => rasDays.set(dateStr, { at: Date.now(), error }));
  return pending;
}

// --- Neds website politeness (5 Oct 2026, per Dinesh: "Ipdi panna inda site
// enga IP block pannuma?") -------------------------------------------------
// Every Neds page goes through fetchNeds(): a gap between requests, and if
// the site ever answers 429 (too many) or 403 (blocked) every Neds request
// stops for 6 hours -- so we back off long before a real block. The pause is
// kept in jockey-check-state.json and shown on System Health.
const NEDS_PAUSE_MS = 6 * 60 * 60 * 1000;
const JOCKEY_CHECK_EVERY_MS = 3 * 60 * 60 * 1000; // 5 Oct 2026: 3 h for now; Dinesh will ask for 2 h later
const JOCKEY_CHECK_STATE_PATH = path.join(ACTIVITY_LOG_DIR, 'jockey-check-state.json');
let jockeyCheckState = { lastRunAt: null, durationMs: null, error: null, racesWanted: 0, racesChecked: 0, jockeysFound: 0, issues: 0, nedsPausedUntil: 0, nedsPauseReason: null };
let jockeyCheckRunning = false;
try {
  if (fs.existsSync(JOCKEY_CHECK_STATE_PATH)) jockeyCheckState = { ...jockeyCheckState, ...JSON.parse(fs.readFileSync(JOCKEY_CHECK_STATE_PATH, 'utf8')) };
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${JOCKEY_CHECK_STATE_PATH}: ${err.message} -- starting fresh`);
}
function saveJockeyCheckState() {
  try { fs.writeFileSync(JOCKEY_CHECK_STATE_PATH, JSON.stringify(jockeyCheckState), 'utf8'); } catch (err) { /* in-memory state still works */ }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchNeds(url, timeoutMs = RUNNERS_API_TIMEOUT_MS) {
  if (Date.now() < (jockeyCheckState.nedsPausedUntil || 0)) {
    throw Object.assign(new Error(`${RUNNERS_SOURCES.neds} paused until ${new Date(jockeyCheckState.nedsPausedUntil).toISOString()} (it asked us to slow down)`), { paused: true });
  }
  let res;
  try {
    res = await fetch(url, { headers: NEDS_SITE_HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new Error(`${RUNNERS_SOURCES.neds} not reachable: ${networkReason(err)}`);
  }
  if (res.status === 429 || res.status === 403) {
    jockeyCheckState.nedsPausedUntil = Date.now() + NEDS_PAUSE_MS;
    jockeyCheckState.nedsPauseReason = `answered ${res.status} at ${new Date().toISOString()}`;
    saveJockeyCheckState();
    console.warn(`[race-dashboard] WARNING: ${RUNNERS_SOURCES.neds} answered ${res.status} -- pausing all Neds requests for 6 hours`);
    throw Object.assign(new Error(`${RUNNERS_SOURCES.neds} answered ${res.status} -- paused for 6 hours`), { paused: true });
  }
  if (!res.ok) throw new Error(`${RUNNERS_SOURCES.neds} answered ${res.status}`);
  return res.text();
}

// Race pages, a few workers, a gap after each request. Stops at once when
// the site asks us to slow down.
async function fetchNedsRaceRunners(jobs, { workers, gapMs, stats }) {
  let next = 0;
  let stopped = null;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < jobs.length && !stopped) {
      const job = jobs[next++];
      try {
        job.nr.runners = parseNedsSiteRunners(await fetchNeds(`${NEDS_SITE_BASE}/form/${encodeURIComponent(job.nr.id)}`));
      } catch (err) {
        if (err.paused) stopped = err;
        else stats.pageErrors++;
      }
      if (!stopped) await sleep(gapMs);
    }
  }));
  if (stopped) throw stopped;
}

// Both sources every run, at the same time (8 Oct 2026, per Dinesh: "NEDS
// and RAS same time check pannunga"). Every difference from either source is
// shown, tagged with where it came from (item.src: ras / neds / both) -- "NEDS
// mismatches irundalu kaattunga, Ignore option irukku": a Neds-only one that
// turns out fine gets ignored. The same difference from both shows once.
// Neds' own rules still apply (a runner of ours it doesn't list is not an
// issue -- see compareRunners' fromNeds).
function unionRunnerItems(a, b) {
  const out = a.map((it) => ({ ...it }));
  for (const it of b) {
    const same = out.find((x) => x.field === it.field && x.tab === it.tab && x.text === it.text);
    if (same) same.src = same.src === it.src ? same.src : 'both';
    else out.push({ ...it });
  }
  return out;
}

function mergeRunnerChecks(ras, neds) {
  const races = {};
  const ids = new Set([...Object.keys(ras ? ras.races : {}), ...Object.keys(neds ? neds.races : {})]);
  for (const id of ids) {
    const r = ras && ras.races[id];
    const n = neds && neds.races[id];
    if (!r || !n) { races[id] = r || n; continue; }
    races[id] = { ...r, items: unionRunnerItems(r.items, n.items), source: 'ras+neds' };
  }
  const entries = Object.values(races);
  const pick = (k) => [ras, neds].filter(Boolean).map((x) => x.stats[k]);
  return {
    races,
    stats: {
      meetings: Math.max(...pick('meetings')),
      meetingsNotInDb: (ras || neds).stats.meetingsNotInDb,
      racesChecked: entries.length,
      racesWithDifferences: entries.filter((e) => e.items.length).length,
      differences: entries.reduce((s, e) => s + e.items.length, 0),
      pageErrors: neds ? neds.stats.pageErrors : 0,
      bySource: { ras: ras ? ras.stats.racesChecked : null, neds: neds ? neds.stats.racesChecked : null },
    },
  };
}

// "RAS API + Neds website", or the one that answered.
function runnersSourceLabel(source) {
  return source === 'both' ? `${RUNNERS_SOURCES.ras} + ${RUNNERS_SOURCES.neds}` : (RUNNERS_SOURCES[source] || null);
}

// AUS + NZ for every code, plus the Missing Data countries for thoroughbred.
function runnersCheckScope() {
  const extraCountries = new Set(missingMeetingCountries);
  return {
    countries: ['AUS', 'NZ', 'NZL', ...extraCountries],
    inScope: (country, discipline) => country === 'AUS' || country === 'NZ' || (discipline === 'T' && extraCountries.has(country)),
  };
}

// Our races, yesterday to 2 days ahead (yesterday only so overseas Neds
// meetings can be told apart -- see matchSourceRaces).
async function loadRunnersCheckRaces(countries) {
  return (await getClient()).db().collection('races')
    .find({ rDate: { $in: trackedDates() }, rCountry: { $in: countries }, isHidden: { $ne: true }, isTrail: { $ne: true } })
    .project({
      rDate: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1, rNo: 1, rScheduleTimeUTC: 1, resultString: 1,
      'runners.tabNo': 1, 'runners.horseName': 1, 'runners.isScratched': 1, 'runners.jockey': 1, 'runners.weight': 1, 'runners.bp': 1,
      'runners.runnerId': 1,
    })
    .toArray()
    .then(async (races) => { await attachPedigrees(races); return races; });
}

// Sire / dam (16 Dec 2026, per Dinesh: "Dam and Sire also check pannunga"):
// ours are on the horse record (horses.hSire / hDam, _id = the runner's
// runnerId), not on the race. Read for every runners / jockey check (put on
// each runner as sire / dam for compareRunners), and every
// PEDIGREE_REFRESH_MS for the horses with an open sire / dam flag, so a fix
// clears its flag within minutes (stillDiffers reads pedigreeOf). Sire / dam
// flags stay out of the Re-scrape needed alerts (a horse record, not the race).
const PEDIGREE_REFRESH_MS = 10 * 60 * 1000;
const pedigreeCache = new Map();
const pedigreeOf = (rid) => pedigreeCache.get(rid);
async function readPedigrees(ids) {
  const out = new Map();
  const horses = (await getClient()).db().collection('horses');
  for (let i = 0; i < ids.length; i += 5000) {
    const rows = await horses.find({ _id: { $in: ids.slice(i, i + 5000) } }).project({ hSire: 1, hDam: 1 }).toArray();
    for (const h of rows) out.set(h._id, { sire: String(h.hSire || '').trim(), dam: String(h.hDam || '').trim() });
  }
  return out;
}
async function attachPedigrees(races) {
  const ids = [...new Set(races.flatMap((r) => (r.runners || []).map((x) => x.runnerId).filter(Boolean)))];
  if (!ids.length) return;
  let found;
  try {
    found = await readPedigrees(ids);
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: could not read sires / dams: ${err.message} -- not compared this time`);
    return;
  }
  for (const r of races) {
    for (const x of r.runners || []) {
      const p = found.get(x.runnerId);
      if (p) { x.sire = p.sire; x.dam = p.dam; pedigreeCache.set(x.runnerId, p); }
    }
  }
}
// Keeps only the flagged horses in the cache, re-read.
async function refreshFlaggedPedigrees() {
  const flagged = new Map(); // runnerId -> race date
  for (const e of Object.values(runnersCheckState.races || {})) {
    for (const it of e.items || []) if ((it.field === 'sire' || it.field === 'dam') && it.rid) flagged.set(it.rid, e.date);
  }
  for (const id of [...pedigreeCache.keys()]) if (!flagged.has(id)) pedigreeCache.delete(id);
  if (!flagged.size) return;
  const found = await readPedigrees([...flagged.keys()]);
  const changed = new Set();
  for (const [id, p] of found) {
    const old = pedigreeCache.get(id);
    if (!old || old.sire !== p.sire || old.dam !== p.dam) { pedigreeCache.set(id, p); changed.add(flagged.get(id)); }
  }
  if (changed.size) for (const key of memoCache.keys()) if ([...changed].some((d) => key.startsWith(`docs|${d}|`)) || key.startsWith('race|')) memoCache.delete(key);
}
setTimeout(() => {
  const tick = () => refreshFlaggedPedigrees().catch((err) => console.warn(`[race-dashboard] WARNING: sire / dam re-read failed: ${err.message}`));
  tick();
  setInterval(tick, PEDIGREE_REFRESH_MS);
}, 45 * 1000);

// One source's meeting lists for the given days, merged (a meeting can be
// listed under the day before its local date on the RAS API). The same
// track + day can also be listed twice on one page -- the Neds website had
// two "Globe Derby" meetings on 7 Oct 2026, one with R3 and a second R4 --
// so same-key meetings are merged race by race rather than the later one
// dropped (dropping it lost the real R1-R8 and paired our R4 with the
// wrong one).
async function fetchSourceMeetings(source, listDates, keepDates, inScope) {
  const byKey = new Map();
  for (const dateStr of listDates) {
    const list = source === 'ras'
      ? parseRunnerMeetings(await fetchRasMeetings(dateStr))
      : parseNedsSiteMeetings(await fetchNeds(`${NEDS_SITE_BASE}/${dateStr}`));
    for (const m of list) {
      if (!keepDates.includes(m.date) || !inScope(m.country, m.discipline)) continue;
      const key = `${m.date}|${m.country}|${m.discipline}|${m.track}`;
      const kept = byKey.get(key);
      if (!kept) { byKey.set(key, { ...m, races: [...m.races] }); continue; }
      for (const nr of m.races) {
        const dup = kept.races.some((k) => (k.id && k.id === nr.id) || (k.rNo === nr.rNo && (k.start || null) === (nr.start || null)));
        if (!dup) kept.races.push(nr);
      }
    }
    if (source === 'neds') await sleep(1000);
  }
  return [...byKey.values()];
}

// Two source races can carry the same number (see fetchSourceMeetings);
// ours pairs with the one starting closest to it. One that starts over 3
// hours from ours is a different race, not ours, and is left out.
const MAX_RACE_START_GAP_MS = 3 * 60 * 60 * 1000;
function pickSourceRace(candidates, race) {
  const ourStart = Date.parse(race.rScheduleTimeUTC || '');
  if (isNaN(ourStart)) return candidates[0];
  const gap = (nr) => (nr.start ? Math.abs(nr.start - ourStart) : null);
  const timed = candidates.filter((nr) => gap(nr) != null).sort((a, b) => gap(a) - gap(b));
  if (timed.length && gap(timed[0]) <= MAX_RACE_START_GAP_MS) return timed[0];
  return candidates.find((nr) => gap(nr) == null) || null;
}

// Source meetings -> [{ race (ours), nr (theirs), date }] for races not yet
// resulted on the given dates.
function matchSourceRaces(sourceMeetings, dbRaces, dates, stats) {
  const jobs = [];
  const MAX_DATE_OFFSET_MS = 6 * 60 * 60 * 1000;
  for (const m of sourceMeetings) {
    // Overseas meetings on the Neds website: the site dates them by the AUS
    // day (Canada's 2 Oct evening shows as 3 Oct), so the meeting's date in
    // ours is the one whose races, number by number, start closest to the
    // source's (median gap, within 6 hours) -- our UTC times can be an hour
    // out (LAS AMERICAS, 2 Oct 2026), so races are then paired by number,
    // not by time. Everything else (the RAS API, AUS/NZ on Neds) goes by the
    // meeting's own date + race number.
    const byStart = m.country !== 'AUS' && m.country !== 'NZ' && m.races.some((nr) => nr.start);
    const ours = dbRaces.filter((r) => (byStart || r.rDate === m.date) && r.rDiscipline === m.discipline && sameCountry(r.rCountry, m.country));
    const course = [...new Set(ours.map((r) => r.rCourseDisplayName))].find((name) => sameCourseName(name, m.track));
    if (!course) { stats.meetingsNotInDb.push(`${m.track} (${m.country} ${m.discipline} ${m.date})`); continue; }
    let meetingDate = m.date;
    if (byStart) {
      meetingDate = null;
      let best = Infinity;
      for (const d of [...new Set(ours.filter((r) => r.rCourseDisplayName === course).map((r) => r.rDate))]) {
        const gaps = m.races.map((nr) => {
          const r = ours.find((x) => x.rDate === d && x.rCourseDisplayName === course && x.rNo === nr.rNo);
          return r && nr.start && r.rScheduleTimeUTC ? Math.abs(Date.parse(r.rScheduleTimeUTC) - nr.start) : null;
        }).filter((g) => g != null).sort((a, b) => a - b);
        const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : Infinity;
        if (median <= MAX_DATE_OFFSET_MS && median < best) { best = median; meetingDate = d; }
      }
      if (!meetingDate) { stats.meetingsNotInDb.push(`${m.track} (${m.country} ${m.discipline}, no matching day)`); continue; }
    }
    stats.meetings++;
    for (const rNo of [...new Set(m.races.map((nr) => nr.rNo))]) {
      const race = ours.find((r) => r.rDate === meetingDate && r.rCourseDisplayName === course && r.rNo === rNo);
      if (!race) continue;
      const nr = pickSourceRace(m.races.filter((x) => x.rNo === rNo), race);
      if (nr && !race.resultString && !nr.final && dates.includes(race.rDate)) jobs.push({ race, nr, date: race.rDate });
    }
  }
  return jobs;
}

function runnersCheckEntry(race, date, sourceRunners, source) {
  const src = /^neds/.test(source) ? 'neds' : 'ras';
  return {
    date, items: compareRunners(race, sourceRunners, { fromNeds: src === 'neds' }).map((it) => ({ ...it, src })), source,
    meeting: race.rCourseDisplayName, country: race.rCountry, discipline: race.rDiscipline, rNo: race.rNo,
    counts: countRunners(race, sourceRunners),
  };
}

// One source, all dates -> { races, stats }. Throws when the source can't
// be read at all, so runRunnersCheck() can fall back to the other one.
async function checkRunnersWith(source, dates, dbRaces, inScope) {
  const races = {};
  const stats = { meetings: 0, meetingsNotInDb: [], racesChecked: 0, racesWithDifferences: 0, differences: 0, pageErrors: 0 };
  const sourceMeetings = await fetchSourceMeetings(source, dates, dates, inScope);
  const jobs = matchSourceRaces(sourceMeetings, dbRaces, dates, stats);
  // The Neds website needs each race's own page -- two at a time, a short
  // gap after each.
  if (source === 'neds') {
    await fetchNedsRaceRunners(jobs, { workers: 2, gapMs: 250, stats });
    if (jobs.length && stats.pageErrors === jobs.length) throw new Error(`${RUNNERS_SOURCES.neds}: none of its ${jobs.length} race pages could be read`);
  }
  for (const { race, nr, date } of jobs) {
    if (!Array.isArray(nr.runners) || !nr.runners.length) continue; // no field there yet
    const entry = runnersCheckEntry(race, date, nr.runners, source);
    stats.racesChecked++;
    if (entry.items.length) { stats.racesWithDifferences++; stats.differences += entry.items.length; }
    races[race._id] = entry;
  }
  return { races, stats };
}

async function runRunnersCheck(trigger = 'schedule') {
  if (runnersCheckRunning) return false;
  if (!jobOn('runners')) {
    clearTimeout(runnersCheckTimer);
    runnersCheckTimer = setTimeout(runRunnersCheck, JOB_OFF_RETRY_MS);
    return false;
  }
  runnersCheckRunning = true;
  const startedAt = Date.now();
  const dates = trackedDates().slice(1); // today, tomorrow, day after -- same days as Missing Meetings
  const { countries, inScope } = runnersCheckScope();
  let summary = '';
  try {
    const dbRaces = await loadRunnersCheckRaces(countries);
    // Both at once (see mergeRunnerChecks); one failing still gives a result.
    const [ras, neds] = await Promise.allSettled(['ras', 'neds'].map((source) => checkRunnersWith(source, dates, dbRaces, inScope)));
    const failures = [];
    [['ras', ras], ['neds', neds]].forEach(([source, r]) => {
      if (r.status === 'rejected') {
        console.warn(`[race-dashboard] WARNING: Runners check with ${RUNNERS_SOURCES[source]} failed: ${r.reason.message}`);
        failures.push(r.reason.message);
      }
    });
    if (failures.length === 2) throw new Error(failures.join(' · '));
    const used = failures.length ? (ras.status === 'fulfilled' ? 'ras' : 'neds') : 'both';
    const result = mergeRunnerChecks(ras.status === 'fulfilled' ? ras.value : null, neds.status === 'fulfilled' ? neds.value : null);
    const now = new Date().toISOString();
    runnersCheckState = {
      lastRunAt: now, lastAttemptAt: now, durationMs: Date.now() - startedAt, dates, stats: result.stats, error: null, races: result.races,
      source: used, fallbackReason: failures.length ? failures[0] : null, trigger,
    };
    summary = `${result.stats.racesChecked} races, ${result.stats.racesWithDifferences} with differences (${runnersSourceLabel(used)}${failures.length ? '; the other failed' : ''})`;
    // The grid's cached race docs carry the previous result; reload them.
    for (const key of memoCache.keys()) if (dates.some((d) => key.startsWith(`docs|${d}|`) || key.startsWith('race|'))) memoCache.delete(key);
    dispatchWeightAlerts().catch((err) => console.warn(`[race-dashboard] WARNING: weight alerts failed: ${err.message}`));
  } catch (err) {
    // Keep the last good result on screen; try again in an hour.
    runnersCheckState = { ...runnersCheckState, lastAttemptAt: new Date().toISOString(), durationMs: Date.now() - startedAt, error: err.message, trigger };
    summary = `failed (${err.message})`;
  } finally {
    runnersCheckRunning = false;
    try { fs.writeFileSync(RUNNERS_CHECK_STATE_PATH, JSON.stringify(runnersCheckState), 'utf8'); } catch (err) { /* in-memory state still works */ }
    console.log(`[race-dashboard] Runners check (${trigger}): ${summary} in ${Math.round((Date.now() - startedAt) / 1000)} s`);
    scheduleRunnersCheck();
  }
  return true;
}

// --- Jockey check (5 Oct 2026, per Dinesh) ----------------------------------
// The RAS feed fills jockeys late; the Neds website often has them sooner
// (Palermo 5 Oct: our R4 #17 XA had none, Neds had Juan Pablo Paoloni). Every
// JOCKEY_CHECK_EVERY_MS this reads the Neds pages of the races starting in
// the next 24 hours that still have a running horse with no jockey in ours,
// and since 28 Oct 2026 every race starting in the next
// WEIGHT_CHECK_WINDOW_MS (Barrier Missing, big weight differences) -- one
// page at a time, a second apart -- and updates those races' runners check
// result (Jockey / Barrier Missing, weight, plus the runner checks).
// The RAS API has no barrier or weight, so these come from Neds only.
const WEIGHT_CHECK_WINDOW_MS = 12 * 60 * 60 * 1000;
async function runJockeyCheck() {
  if (jockeyCheckRunning || runnersCheckRunning || !jobOn('jockeys')) { scheduleJockeyCheck(10 * 60 * 1000); return; }
  jockeyCheckRunning = true;
  const startedAt = Date.now();
  const stats = { meetings: 0, meetingsNotInDb: [], pageErrors: 0 };
  let summary = '';
  try {
    const { countries, inScope } = runnersCheckScope();
    const dbRaces = await loadRunnersCheckRaces(countries);
    const now = Date.now();
    // Races missing a jockey in the next 24 h, and (28 Oct 2026, barrier and
    // weight checks) every race in the next WEIGHT_CHECK_WINDOW_MS.
    const wanted = dbRaces.filter((r) => {
      const start = r.rScheduleTimeUTC ? Date.parse(r.rScheduleTimeUTC) : NaN;
      return r.rDiscipline !== 'G' && !r.resultString && inScope(r.rCountry === 'NZL' ? 'NZ' : r.rCountry, r.rDiscipline)
        && start > now - 30 * 60 * 1000 && start < now + 24 * 60 * 60 * 1000
        && (start < now + WEIGHT_CHECK_WINDOW_MS || (r.runners || []).some((x) => !x.isScratched && !String(x.jockey || '').trim()));
    });
    const wantedIds = new Set(wanted.map((r) => r._id));
    let checked = 0;
    let found = 0;
    let issues = 0;
    let barriers = 0;
    let weights = 0;
    if (wanted.length) ({ checked, found, issues, barriers, weights } = await nedsReadRaces(wanted, wantedIds, dbRaces, inScope, stats));
    Object.assign(jockeyCheckState, {
      lastRunAt: new Date().toISOString(), durationMs: Date.now() - startedAt, error: null,
      racesWanted: wanted.length, racesChecked: checked, jockeysFound: found, issues, barriersMissing: barriers, weightIssues: weights,
    });
    summary = `${wanted.length} races wanted, ${checked} checked, ${found} jockeys / ${barriers} barriers found on Neds, ${weights} weight differences`;
    if (checked) dispatchWeightAlerts().catch((err) => console.warn(`[race-dashboard] WARNING: weight alerts failed: ${err.message}`));
  } catch (err) {
    Object.assign(jockeyCheckState, { lastRunAt: new Date().toISOString(), durationMs: Date.now() - startedAt, error: err.message });
    summary = `failed (${err.message})`;
  } finally {
    jockeyCheckRunning = false;
    saveJockeyCheckState();
    console.log(`[race-dashboard] Jockey check: ${summary} in ${Math.round((Date.now() - startedAt) / 1000)} s`);
    scheduleJockeyCheck();
  }
}

// Reads the Neds race pages of `wanted` (one at a time, a second apart) and
// puts the result on runnersCheckState -- shared by the jockey check and the
// near-jump re-read. -> counts
async function nedsReadRaces(wanted, wantedIds, dbRaces, inScope, stats) {
  let checked = 0;
  let found = 0;
  let issues = 0;
  let barriers = 0;
  let weights = 0;
  const raceDates = [...new Set(wanted.map((r) => r.rDate))];
  // Overseas meetings are listed on Neds under the next (AUS) day.
  const listDates = [...new Set(wanted.flatMap((r) => (r.rCountry === 'AUS' || r.rCountry === 'NZ' || r.rCountry === 'NZL'
    ? [r.rDate]
    : [r.rDate, new Date(Date.parse(`${r.rDate}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)])))].sort();
  const sourceMeetings = await fetchSourceMeetings('neds', listDates, listDates, inScope);
  const jobs = matchSourceRaces(sourceMeetings, dbRaces, raceDates, stats).filter((j) => wantedIds.has(j.race._id));
  await fetchNedsRaceRunners(jobs, { workers: 1, gapMs: 1000, stats });
  for (const { race, nr, date } of jobs) {
    if (!Array.isArray(nr.runners) || !nr.runners.length) continue;
    let entry = runnersCheckEntry(race, date, nr.runners, 'neds-jockey');
    // A race RAS checked keeps RAS' flags (see mergeRunnerChecks); the
    // Neds ones are replaced by this fresher read.
    const prev = runnersCheckState.races[race._id];
    if (prev && /^ras/.test(prev.source || '')) {
      // (Saved before items carried src: the jockey ones were Neds'.)
      const rasItems = prev.items.filter((it) => (it.src ? it.src !== 'neds' : it.field !== 'jockey')).map((it) => ({ ...it, src: 'ras' }));
      entry = { ...prev, items: unionRunnerItems(rasItems, entry.items), source: 'ras+neds' };
    }
    entry.checkedAt = new Date().toISOString();
    checked++;
    issues += entry.items.length;
    found += entry.items.filter((it) => it.field === 'jockey' && /^Jockey Missing/.test(it.text)).length;
    barriers += entry.items.filter((it) => it.field === 'barrier').length;
    weights += entry.items.filter((it) => it.field === 'weight' && it.big).length;
    runnersCheckState.races[race._id] = entry;
  }
  if (checked) {
    try { fs.writeFileSync(RUNNERS_CHECK_STATE_PATH, JSON.stringify(runnersCheckState), 'utf8'); } catch (err) { /* in-memory state still works */ }
    for (const key of memoCache.keys()) if (raceDates.some((d) => key.startsWith(`docs|${d}|`)) || key.startsWith('race|')) memoCache.delete(key);
  }
  return { checked, found, issues, barriers, weights };
}

// --- Near-jump Neds re-read (8 Dec 2026, per Dinesh: "90 min check ok") ---
// The jockey check runs every 3 hours, so a late jockey / barrier / weight
// change or a runner added close to the jump can be missed. Every
// NEAR_JUMP_EVERY_MS this reads the Neds page once more for each race that
// is now within NEAR_JUMP_WINDOW_MS of its start (not resulted, and not
// re-read already) -- at most NEAR_JUMP_MAX a run, through the same Neds
// politeness (a second apart, the 6 h pause). What it finds feeds the
// runner mismatch flags and so the Re-scrape list below.
const NEAR_JUMP_WINDOW_MS = 90 * 60 * 1000;
const NEAR_JUMP_EVERY_MS = 10 * 60 * 1000;
const NEAR_JUMP_MAX = 15;
const nearJumpDone = new Map(); // raceId -> ms read
const nearJumpState = { lastRunAt: null, lastError: null, racesRead: 0, today: 0, todayDate: null };
async function runNearJumpCheck() {
  if (!jobOn('near-jump') || jockeyCheckRunning || runnersCheckRunning) return;
  if (Date.now() < (jockeyCheckState.nedsPausedUntil || 0)) return;
  jockeyCheckRunning = true; // one Neds reader at a time
  try {
    const { countries, inScope } = runnersCheckScope();
    const dbRaces = await loadRunnersCheckRaces(countries);
    const now = Date.now();
    for (const [id, t] of nearJumpDone) if (t < now - 6 * 60 * 60 * 1000) nearJumpDone.delete(id);
    const wanted = dbRaces.filter((r) => {
      const start = r.rScheduleTimeUTC ? Date.parse(r.rScheduleTimeUTC) : NaN;
      return r.rDiscipline !== 'G' && !r.resultString && !nearJumpDone.has(r._id) && inScope(r.rCountry === 'NZL' ? 'NZ' : r.rCountry, r.rDiscipline)
        && start > now && start <= now + NEAR_JUMP_WINDOW_MS;
    }).sort((a, b) => Date.parse(a.rScheduleTimeUTC) - Date.parse(b.rScheduleTimeUTC)).slice(0, NEAR_JUMP_MAX);
    let read = 0;
    if (wanted.length) {
      const stats = { meetings: 0, meetingsNotInDb: [], pageErrors: 0 };
      ({ checked: read } = await nedsReadRaces(wanted, new Set(wanted.map((r) => r._id)), dbRaces, inScope, stats));
      // Asked once even when Neds doesn't have the race (no retry loop).
      wanted.forEach((r) => nearJumpDone.set(r._id, now));
      if (read) dispatchWeightAlerts().catch((err) => console.warn(`[race-dashboard] WARNING: weight alerts failed: ${err.message}`));
    }
    const today = todayStr();
    if (nearJumpState.todayDate !== today) Object.assign(nearJumpState, { todayDate: today, today: 0 });
    Object.assign(nearJumpState, { lastRunAt: new Date().toISOString(), lastError: null, racesRead: read, today: nearJumpState.today + read });
  } catch (err) {
    Object.assign(nearJumpState, { lastRunAt: new Date().toISOString(), lastError: err.message });
    console.warn(`[race-dashboard] WARNING: near-jump Neds re-read failed: ${err.message}`);
  } finally {
    jockeyCheckRunning = false;
  }
}
setTimeout(() => {
  runNearJumpCheck();
  setInterval(runNearJumpCheck, NEAR_JUMP_EVERY_MS);
}, 4 * 60 * 1000);

// Every JOCKEY_CHECK_EVERY_MS from the last run (two minutes after start-up
// when overdue, after the runners check's own first run).
let jockeyCheckTimer = null;
function scheduleJockeyCheck(waitMs) {
  clearTimeout(jockeyCheckTimer);
  const last = jockeyCheckState.lastRunAt ? Date.parse(jockeyCheckState.lastRunAt) : 0;
  const wait = waitMs != null ? waitMs : Math.max(2 * 60 * 1000, last + JOCKEY_CHECK_EVERY_MS - Date.now());
  jockeyCheckTimer = setTimeout(runJockeyCheck, wait);
}

// Next run 8 hours after the last good one (an hour after a failed one; a
// minute after start-up when that's already overdue), so restarts don't add
// extra checks.
let runnersCheckTimer = null;
function scheduleRunnersCheck() {
  clearTimeout(runnersCheckTimer);
  const last = runnersCheckState.lastRunAt ? Date.parse(runnersCheckState.lastRunAt) : 0;
  const attempt = runnersCheckState.lastAttemptAt ? Date.parse(runnersCheckState.lastAttemptAt) : 0;
  const due = runnersCheckState.error && attempt > last ? attempt + RUNNERS_CHECK_RETRY_MS : last + RUNNERS_CHECK_EVERY_MS;
  const wait = Math.max(60 * 1000, due - Date.now());
  runnersCheckTimer = setTimeout(runRunnersCheck, wait);
}

// Puts the latest runners check differences on the race docs: runner.runnerCheckDiffs for a
// runner's Issue column, doc.runnerCheckLines for race-level ones (a runner absent
// or scratched on one side), doc.runnerMismatch for the grid flag. A
// difference whose value has changed in our DB since the check is dropped.
// Ignore button on Missing Data > Missing / Mismatched Runners (2 Oct 2026,
// per Dinesh: "Runners Mismatched Ignore option venu"). One entry per issue
// (race + kind + runner + text, so a different count or name shows again);
// entries for dates over a week old are dropped on the next save. An
// ignored issue is left off the grid, the popup and the Runners column.
const RUNNER_CHECK_IGNORE_PATH = process.env.RUNNER_CHECK_IGNORE_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\runner-check-ignores.json';
let runnerCheckIgnores = {};
try {
  if (fs.existsSync(RUNNER_CHECK_IGNORE_PATH)) runnerCheckIgnores = JSON.parse(fs.readFileSync(RUNNER_CHECK_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${RUNNER_CHECK_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}
function runnerIssueKey(raceId, it) {
  return `${raceId}|${it.field}|${it.tab == null ? '' : it.tab}|${it.text}`;
}
function runnerIssueIgnored(raceId, it) {
  return runnerCheckIgnores[runnerIssueKey(raceId, it)] || null;
}
function saveRunnerCheckIgnores() {
  const cutoff = new Date(Date.parse(`${todayStr()}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  for (const [key, e] of Object.entries(runnerCheckIgnores)) if (!e.date || e.date < cutoff) delete runnerCheckIgnores[key];
  const dir = path.dirname(RUNNER_CHECK_IGNORE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(RUNNER_CHECK_IGNORE_PATH, JSON.stringify(runnerCheckIgnores, null, 2), 'utf8');
}

// Big weight differences (28 Oct 2026, per Dinesh: "modalla enakku mattu
// warning podunga, na soldre apram ellarukku podunga"): until WEIGHT_ISSUES=all
// they stay out of the runner issues and go to the master admins only
// (doc.weightChecks: the popup box and dispatchWeightAlerts).
const WEIGHT_ISSUES_FOR_ALL = process.env.WEIGHT_ISSUES === 'all';
function attachRunnersCheck(docs) {
  for (const doc of docs) {
    const entry = runnersCheckState.races[doc._id];
    if (!entry || !entry.items.length) continue;
    const live = entry.items.filter((it) => stillDiffers(doc, it, entry.source, pedigreeOf) && !runnerIssueIgnored(doc._id, it));
    const items = WEIGHT_ISSUES_FOR_ALL ? live : live.filter((it) => it.field !== 'weight');
    doc.weightChecks = WEIGHT_ISSUES_FOR_ALL ? [] : live.filter((it) => it.field === 'weight').map((it) => {
      const r = (doc.runners || []).find((x) => x.tabNo === it.tab);
      return r && !r.isScratched ? { tab: it.tab, horse: r.horseName || '', text: it.text } : null;
    }).filter(Boolean);
    for (const r of doc.runners || []) {
      const mine = items.filter((it) => !it.raceLevel && it.tab === r.tabNo && !r.isScratched);
      if (mine.length) {
        r.runnerCheckDiffs = mine.map((it) => it.text);
        // With keys, for the popup's Ignore buttons.
        r.runnerCheckItems = mine.map((it) => ({ key: runnerIssueKey(doc._id, it), text: it.text }));
      }
    }
    doc.runnerCheckLines = items.filter((it) => it.raceLevel).map((it) => it.text);
    doc.runnerCheckLineItems = items.filter((it) => it.raceLevel).map((it) => ({ key: runnerIssueKey(doc._id, it), text: it.text }));
    doc.runnerMismatch = doc.runnerCheckLines.length > 0 || (doc.runners || []).some((r) => r.runnerCheckDiffs);
    doc.runnersCheckedAt = runnersCheckState.lastRunAt;
  }
}

// Picks the best of several racecards clients' FormLines arrays for the
// same runner. The old rule (whichever array has the most entries) picked
// on race COUNT alone -- but checked against prod data 4 Sep 2026, when
// the two feeds cover the exact same past race they always agree on
// whether they know the jockey (never one filled in where the other left
// it blank), so the real difference is which RACES each feed chose to
// include, and the "WSB" feed's races have a blank jockey 61% of the time
// vs. only 39% for Default's -- so "longest wins" could pick a longer but
// much thinner WSB array over a shorter, mostly-complete Default one
// (Dinesh: "Past runs'ls jockey names irukku, raceday dashboard'la past
// runs'la jockey names missing", 4 Sep 2026). Picking by fewest missing
// jockeys instead (length only as a tie-break) measured a drop from 39.4%
// to 26.6% missing jockeys across real Default/WSB pairs, at the cost of
// ~15% fewer past-race rows for some runners -- a fair trade given the
// complaint was specifically about jockey names, not row count.
function pickBestFormLines(variants) {
  if (!variants.length) return [];
  let best = variants[0];
  let bestMissing = best.filter((fl) => !fl.JockeyName).length;
  for (const v of variants) {
    const missing = v.filter((fl) => !fl.JockeyName).length;
    if (missing < bestMissing || (missing === bestMissing && v.length > best.length)) {
      best = v;
      bestMissing = missing;
    }
  }
  return best;
}

// Runner comments name their horse first: "RICO (10) has been well-beaten...".
// The racecard can be written before the field changes (emergencies in,
// tabs renumbered), and then each comment sits on the RunnerId of whoever
// now has its OLD tab -- seen at Moe R3, 18 Oct 2026: "RICO (10)" was on
// Amsterdam Nights (now tab 10) and Rico (now 13) showed "Missing runner
// comment" (per Dinesh: "Runner comments irukku but ye adu missingnu
// kaattudu"). So the comment that names the horse wins; a RunnerId match
// whose comment names another horse is not this runner's.
function commentHorseKey(comment) {
  const m = /^\s*([^()]+?)\s*\(\d{1,2}\)/.exec(comment || '');
  if (!m) return null;
  // The name is in CAPITALS (mostly -- "ELLE MCFEARsome (9)"), a sentence isn't.
  const letters = m[1].replace(/[^A-Za-z]/g, '');
  if (!letters || letters.replace(/[^A-Z]/g, '').length < letters.length / 2) return null;
  return horseKey(m[1]);
}
function horseKey(name) {
  return String(name || '').replace(/\([^)]*\)/g, '').replace(/ı/g, 'i').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^A-Z0-9]/g, '') || null;
}
// Comments misspell names ("CORONATIONHERUCLES (7)" for Coronationhercules,
// Horsham R6, 18 Oct 2026), so a name a couple of letters off still counts
// as this horse -- unless it is exactly another runner in the race.
// Letters added / dropped / changed / swapped ("AERAILZE" for AERIALIZE = 2).
function editDistance(a, b) {
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}
function sameHorse(a, b) {
  return a === b || editDistance(a, b) <= Math.max(2, Math.floor(Math.min(a.length, b.length) * 0.25));
}
// sameHorse, or a short form of the name ("CRAFTY" for I'm Crafty).
function nameAlike(a, b, minPart) {
  if (sameHorse(a, b)) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  return s.length >= minPart && l.includes(s);
}
// The tab a runner comment gives its horse ("RICO (10) ..." -> 10) when the
// comment names this runner, else null. raceView.js warns when the horse has
// another tab now (19 Oct 2026, per Dinesh -- the Moe R3 comments were
// written before the field changed).
function commentNamedTab(comment, horseName) {
  const m = /^\s*([^()]+?)\s*\((\d{1,2})\)/.exec(comment || '');
  const own = horseKey(horseName);
  const named = m ? horseKey(m[1]) : null;
  return named && own && sameHorse(named, own) ? Number(m[2]) : null;
}

// Only a comment that belongs to ANOTHER runner in this race is taken away
// (per Dinesh, 18 Oct 2026: if Ctrl+F finds the horse in a comment it isn't
// missing) -- a misspelt or unknown name, or the name further in ("On 02
// October 2026, CHARGETHATMOUNTAIN ..."), stays. And a comment naming a
// runner that already has its own is just a wrong name, it stays too
// (Wodonga R2, 17 Oct: "DON'TPUSHSEND (6)" on Don'tmindameeting, tab 6,
// while Don'tpushsend has its own "(10)" comment).
// race = { keys: every runner's horseKey, selfNamed: runners whose own
// RunnerId comment names them }.
function runnerCommentFor(runner, byRunnerId, byName, race) {
  const own = horseKey(runner.horseName);
  if (!own) return byRunnerId || null;
  const named = commentHorseKey(byRunnerId);
  if (byRunnerId && named && sameHorse(named, own)) return byRunnerId;
  if (byName && byName.has(own)) return byName.get(own);
  const isOther = (key) => key !== own && race.keys.has(key);
  if (byRunnerId && !(named && isOther(named) && !race.selfNamed.has(named))) return byRunnerId;
  for (const [key, comment] of (byName || [])) {
    if (!isOther(key) && (sameHorse(key, own) || horseKey(comment).includes(own))) return comment;
  }
  // A name that is no runner here ("NINETYFIVEINA50 (8)") with this horse's tab.
  for (const [key, comment] of (byName || [])) {
    const tab = /^\s*[^()]+?\s*\((\d{1,2})\)/.exec(comment);
    if (tab && runner.tabNo != null && Number(tab[1]) === Number(runner.tabNo) && !race.keys.has(key)) return comment;
  }
  return null;
}
// Comment name checks (19 Oct 2026, per Dinesh, after Comment Tab Wrong:
// "Inda madhiri add pannunga"): race comment tab wrong, unknown horse in the
// race comment, a runner comment about another horse, misspelt names.
// Every CAPITALS name followed by a tab in brackets: "HARVEY'S TURN (2) ...".
const COMMENT_MENTION_RE = /(\p{Lu}[\p{Lu}\d'’.\-]*(?:\s+[\p{Lu}\d'’.\-]+)*)\s*\((\d{1,2})\)/gu;
function commentMentions(text) {
  const out = [];
  for (const m of String(text || '').matchAll(COMMENT_MENTION_RE)) out.push({ wrote: m[1].trim(), tab: Number(m[2]) });
  return out;
}
// The runner a written name means: exact (the whole caps run, or its end
// -- "G1. CEOLWULF"), else a couple of letters off / a short form, judged on
// the part after the last full stop ("JIM MOLONEY. LARA ANTIPOVA").
// { runner, exact, wrote } or { wrote } when no runner fits.
function matchHorse(written, runners) {
  const keys = runners.map((r) => ({ r, k: horseKey(r.horseName) })).filter((x) => x.k);
  const words = written.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const key = horseKey(words.slice(i).join(' '));
    const hit = key && keys.find((x) => x.k === key);
    if (hit) return { runner: hit.r, exact: true, wrote: words.slice(i).join(' ') };
  }
  const wrote = written.split(/\.\s+/).pop().trim();
  const key = horseKey(wrote);
  const near = key && keys.find((x) => sameHorse(x.k, key));
  if (near) return { runner: near.r, exact: false, wrote };
  // A short form ("DARCY" for Dominant Darcy) is that horse, not a misspelling.
  const short = key && keys.find((x) => nameAlike(x.k, key, 4));
  return short ? { runner: short.r, exact: true, wrote } : { wrote };
}
function raceCommentCheck(comment, runners) {
  const tabWrong = [];
  const unknown = [];
  const misspelt = [];
  let placeholders = 0; // "HORSE NAME (3)": the template word, no name
  const seen = new Set();
  for (const m of commentMentions(comment)) {
    if (seen.has(`${m.wrote}|${m.tab}`)) continue;
    seen.add(`${m.wrote}|${m.tab}`);
    if (horseKey(m.wrote.split(/\.\s+/).pop()) === 'HORSENAME') { placeholders++; continue; }
    const hit = matchHorse(m.wrote, runners);
    if (!hit.runner) {
      // 1-3 letters ("V", "ART") is too little to call it a horse.
      if ((horseKey(hit.wrote) || '').length >= 4 && !unknown.includes(hit.wrote)) unknown.push(hit.wrote);
      continue;
    }
    if (!hit.exact) misspelt.push({ wrote: hit.wrote, horse: hit.runner.horseName });
    if (hit.runner.tabNo != null && Number(hit.runner.tabNo) !== m.tab) tabWrong.push({ name: hit.runner.horseName, says: m.tab, now: Number(hit.runner.tabNo) });
  }
  return { tabWrong, unknown, misspelt, placeholders };
}
// A runner comment's lead name vs the horse: { misspelt } a couple of letters
// off, { about } another horse (unless the horse is named further in).
function runnerCommentCheck(runner, comment, runners) {
  const m = /^\s*([^()]+?)\s*\((\d{1,2})\)/.exec(comment || '');
  const own = horseKey(runner.horseName);
  if (!m || !own) return {};
  const caps = /(\p{Lu}[\p{Lu}\d'’.\-]*(?:\s+[\p{Lu}\d'’.\-]+)*)\s*$/u.exec(m[1]);
  const wrote = (caps ? caps[1] : m[1]).trim();
  const key = horseKey(wrote);
  if (!key || key === own) return {};
  // The template word left in, no name at all (Strathalbyn R5 21 Oct 2026:
  // "HORSENAME (1) was always chasing ...").
  if (key === 'HORSENAME') return { placeholder: true };
  if (sameHorse(key, own)) return { misspelt: wrote };
  if (nameAlike(key, own, 3)) return {}; // a short form of the name
  if (horseKey(comment).includes(own)) return {};
  // A name that is no other runner here, with this horse's tab, is this horse
  // badly spelt ("NINETYFIVEINA50 (8)" for Ninetyfiveinafifty, TAB 8).
  const another = (runners || []).some((o) => o !== runner && horseKey(o.horseName) && sameHorse(horseKey(o.horseName), key));
  if (!another && runner.tabNo != null && Number(m[2]) === Number(runner.tabNo)) return { misspelt: wrote };
  return { about: wrote };
}

// The comment checks, on doc.raceComment and each runner's runnerComment:
// race comment names (raceCommentCheck), the tab a runner comment gives,
// a comment about another horse / misspelt, and a running horse whose
// comment says SCRATCHED.
function applyCommentChecks(doc) {
  const runners = doc.runners || [];
  doc.raceCommentCheck = doc.rDiscipline === 'T' && doc.raceComment ? raceCommentCheck(doc.raceComment, runners) : null;
  for (const r of runners) {
    r.runnerCommentTab = commentNamedTab(r.runnerComment, r.horseName);
    const nameCheck = runnerCommentCheck(r, r.runnerComment, runners);
    r.commentAbout = nameCheck.about || null; // the comment is about another horse
    r.commentMisspelt = nameCheck.misspelt || null; // this horse, misspelt
    r.commentPlaceholder = Boolean(nameCheck.placeholder); // "HORSENAME (n)", no name
    r.commentSaysScratched = !r.isScratched && /\bSCRATCHED\b/.test(r.runnerComment || '');
  }
}
// A race's comments from its racecard API card (racecardApi), matched the
// way the API matches them: runner "number" = our TAB. No card: the
// racecards comments stay. Then the checks.
// pending: the racecard API hasn't been read yet since a restart -- the
// racecards copy can be out of date ("HORSENAME (1)" on Te Aroha R8 after
// the card was fixed), so its comments show but raise no comment warnings
// until the API's copy comes (21 Oct 2026, per Dinesh).
function applyRacecardApi(doc, card, pending) {
  doc.commentSource = card && doc.rDiscipline === 'T' ? 'racecard-api' : 'racecards';
  if (!card && pending && doc.rDiscipline === 'T') {
    doc.raceCommentCheck = null;
    for (const r of (doc.runners || [])) {
      Object.assign(r, { runnerCommentTab: null, commentAbout: null, commentMisspelt: null, commentPlaceholder: false, commentSaysScratched: false });
    }
    return;
  }
  if (card && doc.rDiscipline === 'T') {
    const byNo = new Map(card.runners.map((x) => [x.number, x]));
    for (const r of (doc.runners || [])) {
      const x = byNo.get(Number(r.tabNo));
      r.runnerComment = x && x.comment ? x.comment : null;
    }
    doc.raceComment = card.raceComment;
    doc.hasRaceComment = Boolean(card.raceComment);
  }
  applyCommentChecks(doc);
}

// Comment fact check (27 Oct 2026, per Dinesh: "inda madhiri comments vanda
// warning thara mudiuma enakku mattu"): what the race comment and the runner
// comments say about each horse's form (recent win, class up / down, last
// start, first-up, maiden, track / distance record), checked against its
// form lines -- comment-facts.js. Master admin only. In the race comment each
// claim goes with the horse named before it in the same sentence (the
// first horse also takes what comes before it: "Fresh off a win, INCA (11)").
function commentFactsFor(doc, raceClass) {
  if (doc.rDiscipline !== 'T') return [];
  const runners = (doc.runners || []).filter((r) => !r.isScratched);
  const race = { rDate: doc.rDate, rCountry: doc.rCountry, rCourseDisplayName: doc.rCourseDisplayName, rDistance: doc.rDistance, rClass: [doc.rClass, raceClass, doc.rName].filter(Boolean).join(' | ') };
  const out = [];
  // comment: the whole comment, for the ticket (28 Oct 2026).
  const add = (r, where, text, comment) => {
    for (const c of checkClaims(text, r, race)) out.push({ tab: r.tabNo != null ? Number(r.tabNo) : null, horse: r.horseName || '', where, ...c, comment });
  };
  for (const sentence of String(doc.raceComment || '').split(/(?<=[.!?])\s+(?=[A-Z])/)) {
    const ms = [...sentence.matchAll(COMMENT_MENTION_RE)];
    const horses = ms.map((m) => matchHorse(m[1].trim(), runners).runner || null);
    // Where each horse's part starts: the words leading into its name after
    // the last comma / "while" / "and" are about it ("..., while the
    // debutant RÜZGARSELI (7)", Veliefendi R1 30 Oct 2026), not the horse before.
    const starts = ms.map((m, i) => {
      if (i === 0) return 0;
      const prevEnd = ms[i - 1].index + ms[i - 1][0].length;
      let cut = null;
      for (const sep of sentence.slice(prevEnd, m.index).matchAll(/,|;|\b(?:while|and|but|whereas)\b/g)) cut = sep;
      return cut ? prevEnd + cut.index + cut[0].length : m.index;
    });
    ms.forEach((m, i) => {
      if (!horses[i]) return;
      let text = sentence.slice(starts[i], i + 1 < ms.length ? starts[i + 1] : sentence.length);
      // A name not in capitals ("I'mamaterialgirl (2)") still starts another
      // horse's part (Laurel R10 28 Oct 2026): cut at the next "(n)".
      const own = /\(\d{1,2}\)/.exec(text);
      const nextTab = own ? /\(\d{1,2}\)/.exec(text.slice(own.index + own[0].length)) : null;
      if (nextTab) text = text.slice(0, own.index + own[0].length + nextTab.index);
      // "Both A (4) and B (5) ..., with the former coming off a win and the
      // latter ...": the former's part is A's (Will Rogers Downs R4 27 Oct).
      const former = i > 0 ? /\bthe former\b/i.exec(text) : null;
      if (former) {
        const latter = /\bthe latter\b/i.exec(text.slice(former.index));
        const formerText = latter ? text.slice(former.index, former.index + latter.index) : text.slice(former.index);
        if (horses[i - 1]) add(horses[i - 1], 'race comment', formerText, doc.raceComment);
        text = text.slice(0, former.index) + (latter ? text.slice(former.index + latter.index) : '');
      }
      add(horses[i], 'race comment', text, doc.raceComment);
    });
  }
  for (const r of runners) {
    if (r.runnerComment && !r.commentAbout) add(r, 'runner comment', r.runnerComment, r.runnerComment);
  }
  return out.sort((a, b) => (a.tab || 99) - (b.tab || 99));
}

// runnerId -> comment for one version (v = { byRunnerId, byName }) of a race.
function runnerCommentsFrom(runners, v) {
  const race = { keys: new Set(), selfNamed: new Set() };
  for (const r of runners) {
    const key = horseKey(r.horseName);
    if (!key) continue;
    race.keys.add(key);
    const named = commentHorseKey(v && v.byRunnerId.get(r.runnerId));
    if (named && sameHorse(named, key)) race.selfNamed.add(key);
  }
  const out = new Map();
  for (const r of runners) out.set(r.runnerId, v ? runnerCommentFor(r, v.byRunnerId.get(r.runnerId) || null, v.byName, race) : null);
  return out;
}
// Running horses with no comment, and comments giving the horse an old tab.
function commentProblems(runners, comments) {
  const missing = [];
  const tabWrong = [];
  for (const r of [...runners].sort((x, y) => Number(x.tabNo) - Number(y.tabNo))) {
    if (r.isScratched) continue;
    const comment = comments.get(r.runnerId);
    if (!comment) { missing.push(r.horseName || `#${r.tabNo}`); continue; }
    const says = commentNamedTab(comment, r.horseName);
    if (says != null && r.tabNo != null && says !== Number(r.tabNo)) tabWrong.push({ name: r.horseName, says, now: Number(r.tabNo) });
  }
  return { missing, tabWrong: tabWrong.sort((x, y) => x.now - y.now) };
}

// Cross-references each race's runners against the `racecards` collection --
// the same store TD admin's racecard export reads `FormLines` from
// (races._id == racecards.RaceId, runners[].runnerId == Runners[].RunnerId --
// verified against a real Alice Springs R1 racecard, 28 Aug 2026). A prior
// version of this check used the `ingestorRunnerFormCache` collection
// (keyed by horse name) instead -- replaced because it only caught a runner
// with NO cache record at all, and missed the real case: a runner whose
// racecard came out with empty FormLines despite a (stale/unrelated) cache
// record existing for that horse.
//
// A single race can have SEVERAL racecard variant documents, one per
// `Client` (`null` = the generic/no-client feed; e.g. "WSB" = that client's
// own feed) -- and they don't always agree. The Alice Springs R1 case that
// prompted this: the generic (Default) feed had `FormLines: []` for every
// runner while the SAME runners' WSB-client feed had real form-line history.
// So rather than collapsing straight to one yes/no, this attaches
// `formLinesByClient` (client label -> whether THAT client's feed has any
// form lines for this runner) to every runner, and derives `hasFormLines`
// from the Default/generic feed specifically -- since that's the one with
// no client suffix, matching what TD admin's plain racecard export shows.
// options.light (the grid and reports): only whether each runner has form
// lines, plus the comments -- the full past-race history for a whole day
// measured 48.6 MB / 21 s, the light version 2.8 MB / 2 s (1 Oct 2026).
// The race popup (one race) still loads everything.
async function attachFormLineStatus(docs, options = {}) {
  // Thoroughbred only (28 Aug 2026, per Dinesh) -- Harness/Greyhound
  // racecards weren't verified against this check, so skip the join for
  // them entirely rather than querying `racecards` for races that will
  // never be flagged anyway.
  const tRaceIds = docs.filter((d) => d.rDiscipline === 'T').map((d) => d._id).filter(Boolean);
  const raceIds = [...new Set(tRaceIds)];
  if (!raceIds.length) return;

  const client = await getClient();
  const cards = options.light
    ? await client.db().collection('racecards').aggregate([
      { $match: { RaceId: { $in: raceIds } } },
      { $project: {
        RaceId: 1, Client: 1, Style: 1, RaceComment: 1, SexRestriction: 1,
        Runners: { $map: { input: { $ifNull: ['$Runners', []] }, as: 'r', in: {
          RunnerId: '$$r.RunnerId', Comment: '$$r.Comment', formLineCount: { $size: { $ifNull: ['$$r.FormLines', []] } },
          career: '$$r.PerformanceStatistics.career',
        } } },
      } },
    ]).toArray()
    : await client.db().collection('racecards')
      .find({ RaceId: { $in: raceIds } })
      .project({
        RaceId: 1, Client: 1, Style: 1, RaceComment: 1, SexRestriction: 1, 'Runners.RunnerId': 1, 'Runners.FormLines': 1,
        'Runners.Region': 1, 'Runners.Sire': 1, 'Runners.Dam': 1, 'Runners.Colour': 1,
        'Runners.PerformanceStatistics': 1, 'Runners.CurrentOdds': 1, 'Runners.CarryingWeight': 1, 'Runners.Comment': 1, 'Runners.Form': 1,
      })
      .toArray();

  // Prefer the "AU" Style variant's race comment when there is one (9 Sep
  // 2026, per Dinesh -- this dashboard is Australian-racing-first, prize
  // money is always shown in AUD$ regardless of country), rather than
  // whichever Style (UK/US/AU) the DB happens to return first. Only
  // reorders for the comment-selection loop below ("first one wins") --
  // doesn't affect form-line/pedigree merging, which already combines every
  // variant rather than picking one.
  cards.sort((a, b) => (b.Style === 'AU' ? 1 : 0) - (a.Style === 'AU' ? 1 : 0));

  // raceId -> runnerId -> { [clientLabel]: hasFormLines }
  const formByRaceId = new Map();
  // raceId -> comment text -- a race-level field (same for every runner in
  // it), unlike everything else this function tracks. Different client
  // variants reword it slightly (verified against real Warrnambool/Eagle
  // Farm racecards, 7 Sep 2026) but say the same thing, so first one found
  // wins (AU preferred, see the sort above) -- shown as-is, whatever the
  // source text says (9 Sep 2026, per Dinesh: no quality filtering here).
  const raceCommentByRaceId = new Map();
  // raceId -> sex restriction text (e.g. "Fillies", "Colts & Geldings") --
  // race-level, same "first one found wins" pattern as the comment above
  // (9 Sep 2026, per Dinesh: shown in the race info line as "Horse Sex").
  const sexRestrictionByRaceId = new Map();
  // raceId -> runnerId -> { region, sire, dam, colour, formLinesVariants, performanceStatistics }
  // -- pedigree/region are the same horse regardless of which client's feed
  // it came from, so any variant that has them will do; formLines vary by
  // client the same way the missing-form check found, so every variant's
  // array is kept here and the best one picked below (pickBestFormLines) rather
  // than picking a single winner (4 Sep 2026, per Dinesh -- wants country
  // code, pedigree, and full past-race history on click).
  const enrichByRaceId = new Map();
  // raceId -> style ('AU' / 'UK' / 'US' / '*' = any) -> { byRunnerId, byName }.
  const commentsByRaceId = new Map();
  // runnerId -> true when the racecard says no career starts yet.
  const firstStarter = new Map();
  for (const card of cards) {
    const clientLabel = card.Client || 'Default';
    if (!raceCommentByRaceId.has(card.RaceId) && card.RaceComment) raceCommentByRaceId.set(card.RaceId, card.RaceComment);
    if (!sexRestrictionByRaceId.has(card.RaceId) && card.SexRestriction) sexRestrictionByRaceId.set(card.RaceId, card.SexRestriction);
    if (!formByRaceId.has(card.RaceId)) formByRaceId.set(card.RaceId, new Map());
    if (!enrichByRaceId.has(card.RaceId)) enrichByRaceId.set(card.RaceId, new Map());
    const byRunnerId = formByRaceId.get(card.RaceId);
    const enrichByRunnerId = enrichByRaceId.get(card.RaceId);
    for (const r of (card.Runners || [])) {
      if (!byRunnerId.has(r.RunnerId)) byRunnerId.set(r.RunnerId, {});
      const hasLines = options.light ? r.formLineCount > 0 : Array.isArray(r.FormLines) && r.FormLines.length > 0;
      // Different Style/Language docs under the same Client are presentation
      // variants of the same underlying data pull, not independent sources
      // -- OR them together rather than letting whichever comes back last win.
      const perRunner = byRunnerId.get(r.RunnerId);
      perRunner[clientLabel] = perRunner[clientLabel] || hasLines;
      // First starter (21 Oct 2026, per Dinesh): career "0:0-0-0" -- no
      // past races, so no form lines is expected, not missing. Any variant
      // showing a start wins over one showing none.
      const careerText = options.light ? r.career : r.PerformanceStatistics && r.PerformanceStatistics.career;
      const starts = /^\s*(\d+)\s*:/.exec(careerText || '');
      if (starts) firstStarter.set(r.RunnerId, Number(starts[1]) === 0 && firstStarter.get(r.RunnerId) !== false);

      if (!enrichByRunnerId.has(r.RunnerId)) {
        enrichByRunnerId.set(r.RunnerId, { region: null, sire: null, dam: null, colour: null, formLinesVariants: [], performanceStatistics: null, currentOdds: null, weightKg: null, comment: null, form: null });
      }
      const enrich = enrichByRunnerId.get(r.RunnerId);
      if (!enrich.region && r.Region) enrich.region = r.Region;
      if (!enrich.sire && r.Sire) enrich.sire = r.Sire;
      if (!enrich.dam && r.Dam) enrich.dam = r.Dam;
      if (!enrich.colour && r.Colour) enrich.colour = r.Colour;
      if (Array.isArray(r.FormLines) && r.FormLines.length) enrich.formLinesVariants.push(r.FormLines);
      if (!enrich.performanceStatistics && r.PerformanceStatistics) enrich.performanceStatistics = r.PerformanceStatistics;
      // "0.0" is the feed's placeholder for "not priced yet", not a real
      // price (14 Sep 2026, per Dinesh -- confirmed most racecards docs
      // carry this default rather than a genuine quote).
      if (!enrich.currentOdds && r.CurrentOdds && r.CurrentOdds !== '0.0' && r.CurrentOdds !== '0') enrich.currentOdds = r.CurrentOdds;
      // Carrying weight (14 Sep 2026, per Dinesh) -- races.runners[].weight
      // is almost always blank (checked: 0 of 124 T runners sampled today),
      // this racecards field is the reliable source.
      if (!enrich.weightKg && r.CarryingWeight && r.CarryingWeight.WeightKg) enrich.weightKg = r.CarryingWeight.WeightKg;
      // Per-runner narrative comment (18 Sep 2026, per Dinesh -- "Runner
      // comments ongalukku access irukka"), a last-run summary distinct from
      // the race-level RaceComment above. Same "first variant found wins"
      // pattern as sire/dam.
      // Kept per Style (AU / UK / US) and merged ('*'), by RunnerId and by
      // the horse the comment names ("RICO (10) has been...") -- see
      // runnerCommentsFrom below. The dashboard shows AU; UK / US are only
      // checked, for the admin notification (19 Oct 2026, per Dinesh).
      if (r.Comment) {
        const named = commentHorseKey(r.Comment);
        for (const label of [card.Style || 'Default', '*']) {
          if (!commentsByRaceId.has(card.RaceId)) commentsByRaceId.set(card.RaceId, new Map());
          const styles = commentsByRaceId.get(card.RaceId);
          if (!styles.has(label)) styles.set(label, { byRunnerId: new Map(), byName: new Map() });
          const v = styles.get(label);
          if (!v.byRunnerId.has(r.RunnerId)) v.byRunnerId.set(r.RunnerId, r.Comment);
          if (named && !v.byName.has(named)) v.byName.set(named, r.Comment);
        }
      }
      // Compact form-figures string (e.g. "8x61", "34350x153" -- 18 Sep
      // 2026, per Dinesh, a reference screenshot) -- distinct from FormLines
      // above (the structured past-race table); same "first variant found
      // wins" pattern as everything else here.
      if (!enrich.form && r.Form) enrich.form = r.Form;
    }
  }

  for (const enrichByRunnerId of enrichByRaceId.values()) {
    for (const enrich of enrichByRunnerId.values()) {
      enrich.formLines = pickBestFormLines(enrich.formLinesVariants);
    }
  }

  for (const doc of docs) {
    const byRunnerId = formByRaceId.get(doc._id);
    const enrichByRunnerId = enrichByRaceId.get(doc._id);
    // Race-level, set once per doc (not per-runner). `hasRaceComment` stays
    // null for non-Thoroughbred docs -- H/G racecards have this field on
    // only 13%/25% of races (checked 7 Sep 2026), too sparse for "missing"
    // to mean anything there, same reasoning as the T-only form-lines check.
    doc.raceComment = raceCommentByRaceId.get(doc._id) || null;
    doc.hasRaceComment = doc.rDiscipline === 'T' ? Boolean(doc.raceComment) : null;
    doc.sexRestriction = sexRestrictionByRaceId.get(doc._id) || null;
    // Runner comments: the AU version (any version when the race has no AU
    // card). UK / US problems go to commentVersionIssues for the admin
    // notification only, not the dashboard warnings.
    const styles = commentsByRaceId.get(doc._id) || new Map();
    const shownComments = runnerCommentsFrom(doc.runners || [], styles.get('AU') || styles.get('*'));
    doc.commentVersionIssues = [];
    if (doc.rDiscipline === 'T') {
      for (const style of ['UK', 'US']) {
        if (!styles.has(style)) continue;
        const p = commentProblems(doc.runners || [], runnerCommentsFrom(doc.runners || [], styles.get(style)));
        if (p.missing.length || p.tabWrong.length) doc.commentVersionIssues.push({ style, ...p });
      }
    }
    for (const r of (doc.runners || [])) {
      const perClient = byRunnerId ? byRunnerId.get(r.runnerId) : null;
      r.formLinesByClient = perClient || null; // null -- no racecard found for this runner at all
      // no racecard data -> can't confirm a gap, don't flag. The manual
      // "confirm no form" override is applied on top by applyFormLineIgnores.
      // A first starter has no form lines to miss.
      r.firstStarter = firstStarter.get(r.runnerId) === true;
      r.hasFormLinesRaw = perClient && !r.firstStarter ? Boolean(perClient.Default) : true;

      const enrich = enrichByRunnerId ? enrichByRunnerId.get(r.runnerId) : null;
      r.region = enrich ? enrich.region : null;
      r.sire = enrich ? enrich.sire : null;
      r.dam = enrich ? enrich.dam : null;
      r.colour = enrich ? enrich.colour : null;
      r.pastRaces = enrich ? enrich.formLines : [];
      r.performanceStatistics = enrich ? enrich.performanceStatistics : null;
      r.currentOdds = enrich ? enrich.currentOdds : null;
      r.weightKg = enrich ? enrich.weightKg : null;
      r.runnerComment = shownComments.get(r.runnerId) || null;
      r.formFigures = enrich ? enrich.form : null;
    }
    // The horse profile's runs the card doesn't have (profileRunsFor, 13 Nov 2026).
    if (!options.light) {
      const profiles = await profileRunsFor((doc.runners || []).map((r) => r.runnerId)).catch(() => new Map());
      const regions = await courseRegions().catch(() => new Map());
      for (const r of (doc.runners || [])) r.pastRaces = withProfileRuns(r.pastRaces, profiles.get(r.runnerId), doc.rCountry, regions);
    }
    // The racecard API's comments when we have a recent copy (what clients
    // get), then the comment checks on whichever comments the race shows.
    // Only recent: a resulted race is no longer fetched, and its last copy
    // kept a "HORSENAME (n)" version long after the card was fixed (Te
    // Aroha R8 21 Oct 2026, per Dinesh) -- then the racecards copy is used.
    const card = racecardApi.byRace.get(doc._id);
    applyRacecardApi(doc, card && Date.now() - card.at < racecardFreshMs(doc) ? card : null, racecardApiPending(doc));
  }
}

// 28 Aug 2026, per Dinesh ("romba slow-a irukku, innum load aagudhu"): the
// remote DB connection has turned out to be highly volatile -- the SAME
// racecards query measured 56ms server-side execution but 134 SECONDS
// wall-clock in one real page load, purely from network flakiness to the
// remote host, not a query-plan/index problem (that was fixed separately,
// see the races.rDate index). No code change here can fix that network
// path, so a date+trials combo's fully-assembled race docs are cached (see
// cached()): fresh for 60 s, then served while a background refresh runs
// for up to 10 more minutes, so a page load never waits on the refresh.
// The manual confirms are applied on every read, not baked into the cache.
async function fetchRaceDocs(dateStr, includeTrials) {
  const docs = await cached(`docs|${dateStr}|${includeTrials}`, 60 * 1000, 10 * 60 * 1000, () => loadRaceDocs(dateStr, includeTrials));
  applyAllIgnores(docs);
  return docs;
}

// Finish positions from finalResults (1 Oct 2026, per Dinesh: "Inda
// meetings full results kaattudilla"): the scraper sometimes writes a
// race's resultString but never copies each runner's finish position into
// races.runners[].fp -- that day 110 of 244 resulted races (101 AUS, e.g.
// all of Gatton) had no fp, while finalResults had every one of them, and
// agreed with fp wherever both existed. So a resulted race with no fp at
// all gets its positions from finalResults, matched on runnerId (tab
// number only for a runner without one).
async function fillFinishPositions(docs) {
  const needs = docs.filter((d) => d.resultString && (d.runners || []).length && !d.runners.some((r) => r.fp != null));
  if (!needs.length) return;
  const finals = await (await getClient()).db().collection('finalResults')
    .find({ raceId: { $in: needs.map((d) => d._id) } })
    .project({ raceId: 1, 'results.runnerId': 1, 'results.runnerNumber': 1, 'results.finishPosition': 1 })
    .toArray();
  const resultsByRace = new Map(finals.map((f) => [f.raceId, f.results || []]));
  for (const doc of needs) {
    const results = resultsByRace.get(doc._id);
    if (!results) continue;
    const byRunnerId = new Map();
    const byTabNo = new Map();
    for (const x of results) {
      if (!(x.finishPosition > 0)) continue;
      if (x.runnerId) byRunnerId.set(x.runnerId, x.finishPosition);
      if (x.runnerNumber != null) byTabNo.set(x.runnerNumber, x.finishPosition);
    }
    for (const r of doc.runners) {
      if (r.isScratched) continue;
      const fp = r.runnerId ? byRunnerId.get(r.runnerId) : byTabNo.get(r.tabNo);
      if (fp != null) r.fp = fp;
    }
  }
}

// Which result sources have a race that has no result (29 Dec 2026, per Dinesh).
// Results arrive from RAS and SRP (collection raceResults, field sourceId); when
// one doesn't deliver, the result is updated by hand, so the "Results Missing"
// issue names the source that is missing. Only races without a result (not
// abandoned, not trials) of today and earlier get it; one query per day, kept
// for a minute.
const RESULT_SOURCES = ['RAS', 'SRP'];
function loadResultSourceIndex(dateStr) {
  return cached(`result-sources|${dateStr}`, 60 * 1000, 2 * 60 * 1000, async () => {
    const rows = await (await getClient()).db().collection('raceResults')
      .find({ meetingDate: dateStr, sourceId: { $in: RESULT_SOURCES } })
      .project({ sourceId: 1, tabMeetingId: 1, rsMeetingId: 1, eventNumber: 1, 'results.finishPosition': 1 })
      .toArray();
    const races = new Set(); // "SRC|t<tabMeetingId>|<n>" / "SRC|r<rsMeetingId>|<n>"
    const meetings = new Set(); // "SRC|t<tabMeetingId>" / "SRC|r<rsMeetingId>"
    for (const x of rows) {
      if (x.tabMeetingId) meetings.add(`${x.sourceId}|t${x.tabMeetingId}`);
      if (x.rsMeetingId) meetings.add(`${x.sourceId}|r${x.rsMeetingId}`);
      if (!(x.results || []).some((r) => r.finishPosition > 0)) continue;
      if (x.tabMeetingId) races.add(`${x.sourceId}|t${x.tabMeetingId}|${x.eventNumber}`);
      if (x.rsMeetingId) races.add(`${x.sourceId}|r${x.rsMeetingId}|${x.eventNumber}`);
    }
    return { races, meetings };
  });
}
async function attachResultSources(docs, dateStr) {
  if (dateStr > todayStr()) return;
  const eligible = docs.filter((d) => !d.resultString && !d.isAbandoned && !d.isTrail && (d.tabMeetingId || d.rsMeetingId));
  if (!eligible.length) return;
  let idx;
  try {
    idx = await loadResultSourceIndex(dateStr);
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: could not read result sources for ${dateStr}: ${err.message} -- no reason shown for missing results`);
    return;
  }
  for (const d of eligible) {
    const has = (src) => (d.tabMeetingId && idx.races.has(`${src}|t${d.tabMeetingId}|${d.rNo}`)) || (d.rsMeetingId && idx.races.has(`${src}|r${d.rsMeetingId}|${d.rNo}`));
    const inMeeting = (src) => (d.tabMeetingId && idx.meetings.has(`${src}|t${d.tabMeetingId}`)) || (d.rsMeetingId && idx.meetings.has(`${src}|r${d.rsMeetingId}`));
    d.resultSources = { ras: Boolean(has('RAS')), srp: Boolean(has('SRP')), rasMeeting: Boolean(inMeeting('RAS')), srpMeeting: Boolean(inMeeting('SRP')) };
  }
}

async function loadRaceDocs(dateStr, includeTrials) {
  const client = await getClient();
  // NOTE: no longer filtering out isAbandoned here -- the dashboard now has
  // a "Race status" filter (Upcoming/Running/Completed/Abandoned/Resulted)
  // that needs abandoned races present in the payload to filter for them.
  // Default view ("All statuses") now includes abandoned races too.
  // isHidden (16 Sep 2026, per Dinesh) -- the upstream provider's own flag
  // for races it doesn't want published (hiddenReason samples: "Non-TAB",
  // "Extra race", "Abandoned"/"Abended"), left unfiltered until now so
  // these were showing on the dashboard right alongside real races.
  const filter = { rDate: dateStr, isHidden: { $ne: true } };
  if (!includeTrials) filter.isTrail = false;

  const rawDocs = await client.db().collection('races')
    .find(filter)
    .project({
      _id: 1, rCourseDisplayName: 1, rCourse: 1, rCountry: 1, rDiscipline: 1, rNo: 1, rClass: 1, rDistance: 1, rPrizeMoney: 1, rScheduleTime: 1,
      meetingId: 1, rStatus: 1, isOpen: 1, isAbandoned: 1, isTrail: 1, resultString: 1, createdAt: 1, rScheduleTimeUTC: 1, rDate: 1,
      'runners.jockey': 1, 'runners.isScratched': 1, 'runners.tabNo': 1, 'runners.fp': 1,
      'runners.trainer': 1, 'runners.horseName': 1, 'runners.runnerId': 1, 'runners.age': 1, 'runners.sex': 1,
      rName: 1, rDisplayName: 1, 'runners.runnerSlug': 1, // age check: jumps race, foal year (1 Dec 2026)
      'runners.weight': 1, 'runners.bp': 1, // runners check weight / barrier issues (attachRunnersCheck)
    })
    .sort({ rCourseDisplayName: 1, rNo: 1 })
    .toArray();

  const meetingIds = [...new Set(rawDocs.map((d) => d.meetingId).filter(Boolean))];
  const meetingExtrasByMeetingId = await fetchMeetingExtrasByMeetingId(meetingIds);
  // A race not individually flagged isHidden can still belong to a meeting
  // the provider hid outright (confirmed 16 Sep 2026 -- several meetings
  // were isHidden:true with no race-level flag to match), so the meeting's
  // own isHidden is checked too, not just the race's.
  const docs = rawDocs.filter((doc) => {
    const extras = meetingExtrasByMeetingId.get(doc.meetingId);
    return !(extras && extras.isHidden);
  });
  for (const doc of docs) {
    const extras = meetingExtrasByMeetingId.get(doc.meetingId);
    doc.isTAB = extras ? extras.isTAB : true;
    doc.rsMeetingId = extras ? extras.rsMeetingId : null;
    doc.tabMeetingId = extras ? extras.tabMeetingId : null;
  }
  await Promise.all([attachFormLineStatus(docs, { light: true }), attachVideoStatus(docs, dateStr), attachSpeedMapStatus(docs, dateStr), attachScratchingStatus(docs, dateStr), fillFinishPositions(docs), attachResultSources(docs, dateStr)]);
  attachRunnersCheck(docs);
  attachIntegrityChecks(docs, dateStr);
  return docs;
}

// Trader data-integrity checks (26 Nov 2026, per Dinesh; integrity-checks.js
// has the rules and what they found). The same-day ones run on every load;
// the runner-ID one reads ~5 weeks of races (~10 s), so it runs in the
// background and its result is kept 30 minutes -- a fresh day shows it from
// the next refresh on.
const ID_CLASH_FRESH_MS = 30 * 60 * 1000;
const ID_CLASH_DAYS_BACK = 30;
const ID_CLASH_DAYS_AHEAD = 3;
const idClashCache = new Map(); // dateStr -> { at, map, loading }
function shiftDateStr(dateStr, days) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}
async function loadIdClashes(dateStr, docs) {
  const ids = [...new Set(docs.flatMap((d) => (d.runners || []).map((r) => r.runnerId)).filter(Boolean))];
  if (!ids.length) return new Map();
  const hist = await (await getClient()).db().collection('races').aggregate([
    { $match: { rDate: { $gte: shiftDateStr(dateStr, -ID_CLASH_DAYS_BACK), $lte: shiftDateStr(dateStr, ID_CLASH_DAYS_AHEAD) }, isHidden: { $ne: true }, 'runners.runnerId': { $in: ids } } },
    { $project: {
      rDate: 1, rCountry: 1, rDiscipline: 1, rCourseDisplayName: 1, rNo: 1, isAbandoned: 1, rStatus: 1,
      runners: { $map: {
        input: { $filter: { input: '$runners', as: 'x', cond: { $in: ['$$x.runnerId', ids] } } },
        as: 'x', in: { runnerId: '$$x.runnerId', horseName: '$$x.horseName', sex: '$$x.sex', isScratched: '$$x.isScratched' },
      } },
    } },
  ]).toArray();
  return idClashes(docs, hist);
}
function idClashesFor(dateStr, docs) {
  let entry = idClashCache.get(dateStr);
  if (!entry) {
    entry = { at: 0, map: null, loading: null };
    idClashCache.set(dateStr, entry);
    for (const [k, e] of idClashCache) if (k !== dateStr && Date.now() - e.at > 6 * 60 * 60 * 1000 && !e.loading) idClashCache.delete(k);
  }
  if (Date.now() - entry.at > ID_CLASH_FRESH_MS && !entry.loading) {
    entry.loading = loadIdClashes(dateStr, docs)
      .then((map) => { entry.map = map; entry.at = Date.now(); })
      .catch((err) => {
        console.warn(`runner ID check ${dateStr}: ${err.message}`);
        entry.at = Date.now() - ID_CLASH_FRESH_MS + 5 * 60 * 1000; // try again in 5 minutes
      })
      .finally(() => { entry.loading = null; });
  }
  return entry.map;
}
function attachIntegrityChecks(docs, dateStr) {
  try {
    const day = dayIntegrity(docs);
    const clashes = idClashesFor(dateStr, docs) || new Map();
    // Kept whole on the cached doc; applyIntegrityIgnores picks what shows.
    for (const doc of docs) doc.integrityAll = [...(day.get(doc._id) || []), ...(clashes.get(doc._id) || [])];
  } catch (err) {
    console.warn(`integrity checks ${dateStr}: ${err.message}`);
  }
  applyIntegrityIgnores(docs);
}

// Integrity check Ignore (26 Nov 2026, per Dinesh: "Runner ID shared by two
// horses ... Ignore pandradukku option podunga, anda meeting marubadium
// scrape pannadu anda issue irunda marubadium warning waranum"). One entry
// per race + check + horse (runnerId). Like the age/jockey ignores it holds
// only until the race is re-scraped (isIgnoreStale: the doc's createdAt
// moves past ignoredAt); then the warning shows again if it's still there.
// Only the kinds listed here get the button. Entries over a week old are
// dropped on the next save (the route is with the other race Ignore routes).
const INTEGRITY_IGNORABLE = new Set(['runner-id-clash']);
const INTEGRITY_IGNORE_PATH = path.join(ACTIVITY_LOG_DIR, 'integrity-ignores.json');
let integrityIgnores = {};
try {
  if (fs.existsSync(INTEGRITY_IGNORE_PATH)) integrityIgnores = JSON.parse(fs.readFileSync(INTEGRITY_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${INTEGRITY_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}
function integrityIgnoreKey(raceId, code, key) {
  return `${raceId}|${code}|${key}`;
}
function applyIntegrityIgnores(docs) {
  for (const doc of docs) {
    if (!Array.isArray(doc.integrityAll)) continue;
    doc.integrityChecks = [];
    doc.integrityIgnored = [];
    for (const c of doc.integrityAll) {
      const ignorable = INTEGRITY_IGNORABLE.has(c.code) && c.key;
      const entry = ignorable ? integrityIgnores[integrityIgnoreKey(doc._id, c.code, c.key)] : null;
      if (entry && !isIgnoreStale(entry, doc)) doc.integrityIgnored.push({ ...c, ignoredBy: entry.ignoredBy, ignoredAt: entry.ignoredAt });
      else doc.integrityChecks.push(ignorable ? { ...c, ignorable: true } : c);
    }
  }
}

// One race's full detail for the popup: fresh 30 s, then up to 60 s more
// served while a refresh runs.
async function fetchRaceById(id) {
  const doc = await cached(`race|${id}`, 30 * 1000, 60 * 1000, () => loadRaceById(id));
  if (doc) applyAllIgnores([doc]);
  return doc;
}

async function loadRaceById(id) {
  const client = await getClient();
  const doc = await client.db().collection('races').findOne(
    { _id: id },
    {
      projection: {
        rCourseDisplayName: 1, rCourse: 1, rCountry: 1, rDiscipline: 1, rNo: 1, rClass: 1, rDistance: 1, rPrizeMoney: 1, rScheduleTime: 1, resultString: 1,
        rName: 1, rDisplayName: 1, isTrail: 1, rScheduleTimeUTC: 1,
        rDate: 1, createdAt: 1, meetingId: 1,
        'runners.tabNo': 1, 'runners.horseName': 1, 'runners.jockey': 1, 'runners.trainer': 1, 'runners.isScratched': 1, 'runners.fp': 1,
        'runners.runnerId': 1, 'runners.age': 1, 'runners.sex': 1, 'runners.colors': 1, 'runners.bp': 1, 'runners.weight': 1, 'runners.runnerSlug': 1,
      },
    }
  );
  if (doc) {
    // Speed map (8 Sep 2026, per Dinesh -- a separate `speedMaps` collection,
    // one doc per race keyed by `rId` (== races._id), with a `predictions[]`
    // array of per-runner barrier/settling/closing speed measures (0-1) and
    // ratings. Only fetched for the single race a popup is open on (not the
    // whole grid), same as the racecards/video joins above. Everything
    // below runs in parallel -- each is a separate round trip to the remote
    // DB or a (cached) feed.
    const freshCard = doc.rDiscipline === 'T' ? fetchRacecardCard(doc._id).catch(() => racecardApi.byRace.get(doc._id) || null) : null;
    await Promise.all([
      client.db().collection('speedMaps').findOne({ rId: doc._id }, { projection: { predictions: 1 } }).then((speedMapDoc) => {
        doc.speedMapPredictions = speedMapDoc && Array.isArray(speedMapDoc.predictions) ? speedMapDoc.predictions : null;
      }),
      // tabMeetingId (22 Sep 2026) -- needed by attachScratchingStatus, same
      // join as the schedule grid's own Scratching Not Updated check, just
      // scoped to this one race's meeting.
      fetchMeetingExtrasByMeetingId([doc.meetingId]).then((extras) => {
        doc.tabMeetingId = (extras.get(doc.meetingId) || {}).tabMeetingId || null;
        return attachScratchingStatus([doc], doc.rDate);
      }),
      attachFormLineStatus([doc]),
      attachVideoStatus([doc], doc.rDate),
      fillFinishPositions([doc]),
      attachSpotlights(doc),
      attachCommentsV2(doc),
    ]);
    // The racecard API's comments, fresh for the race being opened (fetched
    // alongside the rest above; the background copy if the API doesn't answer).
    if (doc.rDiscipline === 'T') applyRacecardApi(doc, await freshCard);
    attachRunnersCheck([doc]);
    doc.commentFacts = commentFactsFor(doc);
    syncCommentFactsFrom(doc);
  }
  return doc;
}

// Comments V2 (7 Oct 2026, per Dinesh: free, no AI) -- written by
// comments-v2.js from this race's racecard, Thoroughbred only, on each popup
// load (a few ms; nothing saved). Runners scratched in ours are left out
// even when the racecard hasn't caught up.
async function attachCommentsV2(doc) {
  doc.commentsV2 = null;
  if (doc.rDiscipline !== 'T') return;
  try {
    const cards = await (await getClient()).db().collection('racecards')
      .find({ RaceId: doc._id })
      .project({ Style: 1, Course: 1, Date: 1, OffTimeUtc: 1, RaceDistance: 1, Runners: 1 })
      .toArray();
    const card = cards.find((c) => c.Style === 'AU') || cards[0];
    if (!card) return;
    const scratched = new Set((doc.runners || []).filter((r) => r.isScratched).map((r) => r.tabNo));
    doc.commentsV2 = generateCommentsV2(card, scratched);
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: Comments V2 for race ${doc._id} failed: ${err.message}`);
  }
}

// Spotlights (6 Oct 2026, per Dinesh: "Spot light mattu vainga") -- the 3
// "horses to watch" the company pipeline writes alongside its race/runner
// comments in `llmContent` (contentType RACE_CARD_COMMENTS), one doc per
// style (AU/UK/US). A race can have several docs per style after re-runs --
// the newest wins. Kept per style here; buildRaceDetail picks the race
// country's. llmContent has no raceId index, so this is a collection scan
// (~0.4 s), only done for the one race a popup opens.
// Runner and race comments as the clients get them (20 Oct 2026, per Dinesh:
// "API-ku maathunga"): the Troyen racecard API, no key needed
// (RACECARD_API_URL, default the public external.troyendata.com; the same
// API runs on this host at :7503). It can differ from our racecards copy
// (the API matches comments to runners itself), so the comment warnings
// follow it. Today's and tomorrow's Thoroughbred races (today's resulted
// ones too), every 10 minutes, 4 at a time (~1 s each); a popup fetches its
// race fresh. Races with no recent card (older dates) keep the racecards
// comments, which can be out of date.
const RACECARD_API_URL = (process.env.RACECARD_API_URL || 'https://external.troyendata.com').replace(/\/$/, '');
const RACECARD_API_EVERY_MS = 10 * 60 * 1000;
const RACECARD_API_FRESH_MS = 25 * 60 * 1000; // older copies aren't used (see attachFormLineStatus)
const racecardApi = { byRace: new Map(), lastRunAt: null, lastError: null, races: 0, failed: 0, running: false };
// The first full pass after a restart hasn't finished, and this race is one
// it reads (today / tomorrow). Not past 15 minutes, in case the pass never
// finishes -- then the racecards copy's warnings show again.
function racecardApiPending(doc) {
  if (racecardApi.lastRunAt || Date.now() - SERVER_STARTED_AT.getTime() > 15 * 60 * 1000) return false;
  const today = todayStr();
  return doc.rDate === today || doc.rDate === shiftDate(today, 1);
}
// Two copies of the API (16 Nov 2026, per Dinesh: "External use error varra
// some times inda internal a use pannalam"): external first, then internal
// (RACECARD_API_INTERNAL_URL, same card, /api/v1/Races/get-race-card). Both
// sit behind Cloudflare, which answered 429 (too many) to 197 of 315 races:
// a 429 / 403 rests that copy 5, then 10, 20, 30 minutes (reset by an
// answer), and while it rests the other is used. Other errors just try the
// other copy for that race.
const RACECARD_API_INTERNAL_URL = (process.env.RACECARD_API_INTERNAL_URL || 'https://internal.troyendata.com').replace(/\/$/, '');
const RACECARD_REST_STEPS_MS = [5, 10, 20, 30].map((m) => m * 60 * 1000);
const racecardSources = [
  { key: 'external', url: (id) => `${RACECARD_API_URL}/api/v1/Race/racecard/${encodeURIComponent(id)}?language=EN&style=AU&ignoreCache=true` },
  { key: 'internal', url: (id) => `${RACECARD_API_INTERNAL_URL}/api/v1/Races/get-race-card?raceId=${encodeURIComponent(id)}&language=EN&style=AU&ignoreCache=true` },
].map((s) => Object.assign(s, { restUntil: 0, rests: 0, ok: 0, failed: 0, lastError: null }));
// When the next copy is free again, or 0 when one is free now.
function racecardRestingUntil() {
  const now = Date.now();
  if (racecardSources.some((s) => s.restUntil <= now)) return 0;
  return Math.min(...racecardSources.map((s) => s.restUntil));
}
async function fetchRacecardCard(raceId) {
  // ignoreCache=true (21 Oct 2026, per Dinesh / the devs): each URL form has
  // its own cached copy, and a race fixed after a re-scrape kept its old text
  // in ours ("REDFEET (10)" for Redcoat, Mombetsu R6) -- fresh is ~0.7 s too.
  let j = null;
  let source = null;
  let lastErr = null;
  for (const s of racecardSources) {
    if (s.restUntil > Date.now()) continue;
    try {
      const res = await fetch(s.url(raceId), { signal: AbortSignal.timeout(15000) });
      if (res.status === 429 || res.status === 403) {
        s.restUntil = Date.now() + RACECARD_REST_STEPS_MS[Math.min(s.rests, RACECARD_REST_STEPS_MS.length - 1)];
        s.rests++;
        throw new Error(`racecard API (${s.key}) HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`racecard API (${s.key}) HTTP ${res.status}`);
      j = await res.json();
      s.rests = 0;
      s.errStreak = 0;
      s.ok++;
      source = s.key;
      break;
    } catch (err) {
      s.failed++;
      s.lastError = err.message;
      lastErr = err;
      // Three errors in a row (5xx, timeouts) rest it too: the internal copy
      // answered HTTP 500 to 286 races in a row while external rested (16 Nov
      // 2026) -- better to wait than keep asking.
      // A 404 (no card for that race) says nothing about the API.
      s.errStreak = /HTTP 4(?!03|29)\d\d/.test(err.message) ? 0 : (s.errStreak || 0) + 1;
      if (s.errStreak >= 3 && s.restUntil <= Date.now()) {
        s.restUntil = Date.now() + RACECARD_REST_STEPS_MS[Math.min(s.rests, RACECARD_REST_STEPS_MS.length - 1)];
        s.rests++;
        s.errStreak = 0;
      }
    }
  }
  if (!j) {
    if (lastErr) throw lastErr;
    const until = racecardRestingUntil();
    throw new Error(`racecard API resting${until ? ` until ${new Date(until).toISOString().slice(11, 16)} UTC` : ''}`);
  }
  const card = {
    at: Date.now(),
    source,
    raceComment: j.raceComment ? String(j.raceComment) : null,
    runners: (Array.isArray(j.runners) ? j.runners : []).map((x) => ({ number: Number(x.number), comment: x.comment ? String(x.comment) : null })),
  };
  racecardApi.byRace.set(raceId, card);
  while (racecardApi.byRace.size > 3000) racecardApi.byRace.delete(racecardApi.byRace.keys().next().value);
  return card;
}
// soonOnly: just the races jumping in the next 3 hours (every 2 minutes, per
// Dinesh 21 Oct 2026: "10 mts time a reduce panna"); the full pass stays
// every 10 minutes.
const RACECARD_API_SOON_EVERY_MS = 2 * 60 * 1000;
const RACECARD_API_SOON_WINDOW_MS = 3 * 60 * 60 * 1000;
const RACECARD_API_GAP_MS = 150;
// How often the full pass reads a race, and how long its copy is used
// (racecardFreshMs, a little longer so a slow pass doesn't drop it).
function racecardRefreshMs(doc) {
  if (doc.resultString) return 60 * 60 * 1000;
  if (doc.rDate && doc.rDate > todayStr()) return 30 * 60 * 1000;
  return RACECARD_API_EVERY_MS;
}
function racecardFreshMs(doc) {
  if (doc.resultString) return 90 * 60 * 1000;
  if (doc.rDate && doc.rDate > todayStr()) return 50 * 60 * 1000;
  return RACECARD_API_FRESH_MS;
}
async function refreshRacecardApi(soonOnly) {
  if (racecardApi.running || !jobOn('racecard-api')) return;
  racecardApi.running = true;
  try {
    const today = todayStr();
    const now = Date.now();
    let races = 0;
    let failed = 0;
    let lastError = null;
    let skipped = 0;
    let resting = false;
    const due = [];
    for (const dateStr of [today, shiftDate(today, 1)]) {
      // Today's resulted races too in the full pass: without a card they fall
      // back to the racecards copy, which can keep "HORSENAME (n)" after the
      // API is fixed (Te Aroha R8 21 Oct 2026).
      const docs = (await fetchRaceDocs(dateStr, false))
        .filter((d) => d.rDiscipline === 'T' && !d.isAbandoned && String(d.rStatus || '').toUpperCase() !== 'ABANDONED')
        .filter((d) => {
          if (!soonOnly) {
            // Less often where comments rarely change (16 Nov 2026, after the
            // 429s): resulted races hourly, tomorrow's every 30 minutes,
            // today's others every pass (10 min); a race read since by the
            // 2-minute pass isn't read again.
            const card = racecardApi.byRace.get(d._id);
            return !card || Date.now() - card.at >= racecardRefreshMs(d) - 60 * 1000;
          }
          if (d.resultString) return false;
          const start = startMs(d);
          return Number.isFinite(start) && start > now - 10 * 60 * 1000 && start < now + RACECARD_API_SOON_WINDOW_MS;
        });
      due.push(...docs);
    }
    // The soonest first, so a long pass still reads the races about to jump.
    due.sort((a, b) => (startMs(a) || 0) - (startMs(b) || 0));
    // One at a time with a short gap -- 4 at once tripped Cloudflare's limit.
    for (const d of due) {
      if (racecardRestingUntil()) { resting = true; skipped++; continue; }
      try {
        applyRacecardApi(d, await fetchRacecardCard(d._id)); // the cached day docs show it straight away
        races++;
      } catch (err) {
        failed++;
        lastError = err.message;
      }
      await new Promise((r) => setTimeout(r, RACECARD_API_GAP_MS));
    }
    if (resting) lastError = `both copies resting (too many requests) -- ${skipped} races left for the next pass${lastError ? `; ${lastError}` : ''}`;
    if (soonOnly) Object.assign(racecardApi, { lastSoonAt: new Date().toISOString(), soonRaces: races });
    else Object.assign(racecardApi, { lastRunAt: new Date().toISOString(), races, failed, skipped, lastError });
  } catch (err) {
    racecardApi.lastError = err.message;
    console.warn(`[race-dashboard] WARNING: racecard API check failed: ${err.message}`);
  } finally {
    racecardApi.running = false;
  }
}
setTimeout(() => refreshRacecardApi(false), 15 * 1000);

// --- Time mismatch: our race times vs the RAS API (22 Oct 2026, per Dinesh:
// "Time mismatch warning podunga, and Ignore option podunga") -------------
// The RAS meetings API (RUNNERS_API_URL, same one the runners check reads)
// gives every race's start_time in UTC. Its ?date= reply mixes the day
// before and after (Healesville twice: the 22nd's and the 23rd's), so only
// meetings whose local_race_dates has the date are used, and of two with the
// same name the one closest to our times. A race not run yet whose RAS time
// is more than 2 minutes from ours is flagged; once it has started the RAS
// time is its real jump, not a schedule. These countries only.
const TIME_CHECK_COUNTRIES = (process.env.TIME_CHECK_COUNTRIES || 'AUS,MEX,PAN,SPA,CHI,ARG,URU,BRZ,SAU,GB,IRE').split(',').map((s) => s.trim()).filter(Boolean);
const RAS_COUNTRY_ALIAS = { UK: 'GB', ESP: 'SPA', BRA: 'BRZ', URY: 'URU', KSA: 'SAU' };
// RAS course name -> ours, where they differ (checked 22 Oct 2026).
const RAS_COURSE_ALIAS = { 'PAN|PANAMA': 'HIPODROMOPRESIDENTEREMON' };
const TIME_MISMATCH_MIN = 2;
// RAS once an hour (26 Oct 2026, per Dinesh: "1h ku oru thadawa check
// pannunga, appo block aagadu" -- fetchRasMeetings' hourly copy); the timer
// ticks every 10 min for the Neds fallback (NEDS_TIMES_EVERY_MS).
const RAS_TIMES_TICK_MS = 10 * 60 * 1000;
const rasTimes = { byRace: new Map(), lastRunAt: null, lastError: null, races: 0, mismatches: 0, running: false };
const courseKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function utcMs(raw) {
  const s = String(raw || '');
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(s) ? s : `${s.replace(' ', 'T')}Z`);
}
// Neds fallback (22 Oct 2026, per Dinesh: "Neds fallback build pannunga"):
// production can't reach the RAS API ("fetch failed"), so when it fails the
// times come from the Neds day pages instead. Neds has no MEX/SPA/ARG/URU/
// BRZ/SAU, dates overseas meetings by the Australian day (the UK's evening of
// the 22nd is on its 23rd page) and a page takes 40-140 s, so: three pages
// (today to +2), at most every 30 min, through fetchNeds (its 6 h pause).
const NEDS_TIMES_EVERY_MS = 30 * 60 * 1000;
const NEDS_TIMES_TIMEOUT_MS = 150 * 1000;
const sourceKey = (country, course, discipline) => `${country}|${RAS_COURSE_ALIAS[`${country}|${courseKey(course)}`] || courseKey(course)}|${discipline}`;
// Each of our meetings takes the source meeting of its name closest to our
// times; a race over 3 h from ours (MAX_RACE_START_GAP_MS) is another day's.
// Second source (C, 1 Dec 2026, per Dinesh: "Next and last ha ida build
// pannunga"): the same matched meeting also says which of its races we
// don't have (`extra.missing`: our last race of the meeting -> race numbers;
// the gap check can't see races missing at the end) and which it has
// abandoned (`extra.abandoned`, Neds only -- RAS has no status).
async function matchSourceTimes(dateStr, meetings, src, byRace, extra) {
  const byKey = new Map();
  for (const m of meetings) {
    if (!byKey.has(m.key)) byKey.set(m.key, []);
    byKey.get(m.key).push(m);
  }
  const ours = new Map();
  for (const d of await fetchRaceDocs(dateStr, false)) {
    const k = `${d.rCountry}|${courseKey(d.rCourseDisplayName)}|${d.rDiscipline}`;
    if (!byKey.has(k)) continue;
    if (!ours.has(k)) ours.set(k, []);
    ours.get(k).push(d);
  }
  let races = 0;
  for (const [k, docs] of ours) {
    const timeOf = (m, rNo) => { const r = m.races.find((x) => x.rNo === rNo); return r ? r.at : NaN; };
    const cost = (m) => docs.reduce((t, d) => { const diff = Math.abs(timeOf(m, d.rNo) - utcMs(d.rScheduleTimeUTC)) / 60000; return t + (Number.isFinite(diff) ? Math.min(diff, 600) : 600); }, 0);
    const best = byKey.get(k).slice().sort((a, b) => cost(a) - cost(b))[0];
    if (extra) {
      const ourNos = new Set(docs.map((d) => d.rNo));
      const ourTimes = docs.map((d) => utcMs(d.rScheduleTimeUTC)).filter(Number.isFinite);
      const lo = Math.min(...ourTimes) - MAX_RACE_START_GAP_MS;
      const hi = Math.max(...ourTimes) + MAX_RACE_START_GAP_MS;
      const missing = ourTimes.length ? best.races.filter((r) => r.rNo > 0 && !ourNos.has(r.rNo) && !r.abandoned && r.at >= lo && r.at <= hi).map((r) => r.rNo) : [];
      if (missing.length) {
        const last = docs.slice().sort((a, b) => b.rNo - a.rNo)[0];
        extra.missing.set(last._id, { nos: [...new Set(missing)].sort((a, b) => a - b), src });
      }
      for (const d of docs) {
        const r = best.races.find((x) => x.rNo === d.rNo);
        if (r && r.abandoned && Math.abs(r.at - utcMs(d.rScheduleTimeUTC)) <= MAX_RACE_START_GAP_MS) extra.abandoned.set(d._id, src);
      }
    }
    for (const d of docs) {
      const at = timeOf(best, d.rNo);
      const ourAt = utcMs(d.rScheduleTimeUTC);
      if (!Number.isFinite(at) || !Number.isFinite(ourAt) || Math.abs(at - ourAt) > MAX_RACE_START_GAP_MS) continue;
      races++;
      byRace.set(d._id, { rasUtc: new Date(at).toISOString(), mins: Math.round((at - ourAt) / 60000), src });
    }
  }
  return races;
}
async function refreshRasTimes() {
  if (rasTimes.running || !jobOn('ras-times')) return;
  rasTimes.running = true;
  try {
    const today = todayStr();
    const dates = [today, shiftDate(today, 1)];
    const byRace = new Map();
    const extra = { missing: new Map(), abandoned: new Map() };
    let races = 0;
    let rasMeetings = null;
    try {
      rasMeetings = [];
      for (const dateStr of dates) {
        const j = await fetchRasMeetings(dateStr);
        rasMeetings.push((j.meetings || [])
          .map((m) => ({ ...m, country: RAS_COUNTRY_ALIAS[m.country] || m.country }))
          .filter((m) => TIME_CHECK_COUNTRIES.includes(m.country) && (m.local_race_dates || []).includes(dateStr))
          .map((m) => ({ key: sourceKey(m.country, m.course, m.discipline), races: (m.events || []).map((e) => ({ rNo: e.race_no, at: utcMs(e.start_time) })) })));
      }
      rasTimes.rasError = null;
    } catch (err) {
      rasMeetings = null;
      rasTimes.rasError = err.message;
    }
    if (rasMeetings) {
      for (const [i, dateStr] of dates.entries()) races += await matchSourceTimes(dateStr, rasMeetings[i], 'RAS', byRace, extra);
      Object.assign(rasTimes, { byRace, sourceMissing: extra.missing, sourceAbandoned: extra.abandoned, races, source: 'RAS', lastRunAt: new Date().toISOString(), lastError: null, nedsPageErrors: [] });
      return;
    }
    if (rasTimes.nedsTriedAt && Date.now() - rasTimes.nedsTriedAt < NEDS_TIMES_EVERY_MS) return;
    rasTimes.nedsTriedAt = Date.now();
    const pool = [];
    const pageErrors = [];
    for (const [i, dateStr] of [today, shiftDate(today, 1), shiftDate(today, 2)].entries()) {
      if (i) await sleep(1000);
      try {
        pool.push(...parseNedsSiteMeetings(await fetchNeds(`${NEDS_SITE_BASE}/${dateStr}`, NEDS_TIMES_TIMEOUT_MS))
          .filter((m) => TIME_CHECK_COUNTRIES.includes(m.country))
          .map((m) => ({ key: sourceKey(m.country, m.track, m.discipline), races: m.races.map((r) => ({ rNo: r.rNo, at: r.start || NaN, abandoned: Boolean(r.abandoned) })) })));
      } catch (err) {
        pageErrors.push(`${dateStr}: ${err.message}`);
        if (err.paused) break;
      }
    }
    if (!pool.length) throw new Error(`RAS: ${rasTimes.rasError}; Neds: ${pageErrors.join('; ') || 'no meetings'}`);
    for (const dateStr of dates) races += await matchSourceTimes(dateStr, pool, 'Neds', byRace, extra);
    Object.assign(rasTimes, { byRace, sourceMissing: extra.missing, sourceAbandoned: extra.abandoned, races, source: 'Neds', lastRunAt: new Date().toISOString(), lastError: null, nedsPageErrors: pageErrors });
  } catch (err) {
    rasTimes.lastError = err.message;
    console.warn(`[race-dashboard] WARNING: race times check failed: ${err.message}`);
  } finally {
    rasTimes.running = false;
  }
}
// Applied on every read (applyAllIgnores): races not started yet, not
// resulted or abandoned, more than TIME_MISMATCH_MIN out, not ignored.
function applyTimeMismatch(docs) {
  const now = Date.now();
  for (const doc of docs) {
    doc.timeMismatch = null;
    // Second source (C): races the source has and we don't; abandoned there, still open here.
    const miss = rasTimes.sourceMissing && rasTimes.sourceMissing.get(doc._id);
    doc.sourceMissingRaces = miss ? miss.nos : [];
    doc.sourceMissingFrom = miss ? miss.src : null;
    const abd = rasTimes.sourceAbandoned && rasTimes.sourceAbandoned.get(doc._id);
    doc.sourceAbandoned = abd && !doc.resultString && !doc.isAbandoned && !/abandon/i.test(String(doc.rStatus || '')) ? abd : null;
    const t = rasTimes.byRace.get(doc._id);
    if (!t || Math.abs(t.mins) <= TIME_MISMATCH_MIN || doc.resultString || doc.isAbandoned) continue;
    if (!(utcMs(doc.rScheduleTimeUTC) > now)) continue;
    if (timeMismatchIgnores[`${doc._id}|${t.rasUtc}`]) continue;
    doc.timeMismatch = { rasUtc: t.rasUtc, mins: t.mins, src: t.src };
  }
}
setTimeout(refreshRasTimes, 30 * 1000);
setInterval(refreshRasTimes, RAS_TIMES_TICK_MS);
setInterval(() => refreshRacecardApi(false), RACECARD_API_EVERY_MS);
setInterval(() => refreshRacecardApi(true), RACECARD_API_SOON_EVERY_MS);

// --- Metropolitan meetings (6 Nov 2026, per Dinesh: "Metro meetings irunda
// Metronu kaattanu ... oru thadava per day check panni") --------------------
// Racing Australia's meeting pages say "Meeting Type: Metro (TAB MEETING)"
// (or Provincial / Country). Its home page lists the coming week's meetings
// without the type, so once a day this reads that list and then, for each
// AUS Thoroughbred meeting from today to the day after tomorrow without a
// type yet, that meeting's Scratchings page (the smallest page with the
// type, ~33 KB) -- one page a minute: the site showed an "Are you human?"
// page after ~15 quick requests while this was built. A type once read is
// kept (metro-meetings.json, saved after every page); "Are you human?"
// (or 403/429) stops every request to the site for 24 hours.
const RA_BASE = 'https://www.racingaustralia.horse';
const METRO_EVERY_MS = 24 * 60 * 60 * 1000;
const METRO_GAP_MS = 60 * 1000;
const METRO_PAUSE_MS = 24 * 60 * 60 * 1000;
const METRO_STATE_PATH = path.join(ACTIVITY_LOG_DIR, 'metro-meetings.json');
let metroState = { meetings: {}, lastRunAt: null, lastError: null, lastRead: 0, pausedUntil: 0, pauseReason: null };
try {
  if (fs.existsSync(METRO_STATE_PATH)) metroState = { ...metroState, ...JSON.parse(fs.readFileSync(METRO_STATE_PATH, 'utf8')) };
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${METRO_STATE_PATH}: ${err.message} -- starting fresh`);
}
let metroRunning = false;
let metroIndex = null; // `${date}|${state}` -> [{ track, type }]
function saveMetroState() {
  metroIndex = null;
  try { fs.writeFileSync(METRO_STATE_PATH, JSON.stringify(metroState), 'utf8'); } catch (err) { /* in-memory state still works */ }
}

async function fetchRa(url) {
  if (Date.now() < (metroState.pausedUntil || 0)) {
    throw Object.assign(new Error(`Racing Australia paused until ${new Date(metroState.pausedUntil).toISOString()} (${metroState.pauseReason})`), { paused: true });
  }
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html' }, signal: AbortSignal.timeout(60 * 1000) });
  } catch (err) {
    throw new Error(`Racing Australia not reachable: ${networkReason(err)}`);
  }
  const html = await res.text();
  if (res.status === 403 || res.status === 429 || /Are you human\?/i.test(html)) {
    metroState.pausedUntil = Date.now() + METRO_PAUSE_MS;
    metroState.pauseReason = `${res.status === 200 ? '"Are you human?" page' : `answered ${res.status}`} at ${new Date().toISOString()}`;
    saveMetroState();
    console.warn(`[race-dashboard] WARNING: Racing Australia ${metroState.pauseReason} -- no requests for 24 hours`);
    throw Object.assign(new Error(`Racing Australia ${metroState.pauseReason} -- paused for 24 hours`), { paused: true });
  }
  if (!res.ok) throw new Error(`Racing Australia answered ${res.status}`);
  return html;
}

// Home page -> [{ key: "2026Nov07,NSW,Rosehill Gardens", date, state, track }].
// Trials and picnic meetings (a 4th key part) are left out.
const RA_MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
function parseRaMeetingList(html) {
  const out = new Map();
  for (const m of html.matchAll(/FreeFields\/Form\.aspx\?Key=([^"'&]+)/g)) {
    let key;
    try { key = decodeURIComponent(m[1]); } catch (err) { continue; }
    const parts = key.split(',');
    const d = /^(\d{4})([A-Za-z]{3})(\d{2})$/.exec(parts[0] || '');
    if (parts.length !== 3 || !d || !RA_MONTHS[d[2].toLowerCase()]) continue;
    out.set(key, { key, date: `${d[1]}-${RA_MONTHS[d[2].toLowerCase()]}-${d[3]}`, state: parts[1].toUpperCase(), track: parts[2].trim() });
  }
  return [...out.values()];
}
function parseRaMeetingType(html) {
  const text = html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const m = /Meeting Type:\s*([A-Za-z]+)(?:\s*\(([^)]*)\))?/.exec(text);
  return m ? { type: m[1], note: m[2] || null } : null;
}

async function runMetroCheck() {
  if (metroRunning) return;
  if (!jobOn('metro')) {
    clearTimeout(metroTimer);
    metroTimer = setTimeout(runMetroCheck, JOB_OFF_RETRY_MS);
    return;
  }
  metroRunning = true;
  const startedAt = Date.now();
  let read = 0;
  try {
    const today = todayStr();
    const dates = [today, shiftDate(today, 1), shiftDate(today, 2)];
    for (const [k, v] of Object.entries(metroState.meetings)) if (v.date < shiftDate(today, -7)) delete metroState.meetings[k];
    const wanted = parseRaMeetingList(await fetchRa(`${RA_BASE}/`))
      .filter((m) => dates.includes(m.date) && !(metroState.meetings[m.key] && metroState.meetings[m.key].type));
    for (const m of wanted) {
      await sleep(METRO_GAP_MS);
      const found = parseRaMeetingType(await fetchRa(`${RA_BASE}/FreeFields/Scratchings.aspx?Key=${encodeURIComponent(m.key)}`));
      read++;
      // No type on the page yet: tried again on tomorrow's run.
      metroState.meetings[m.key] = { date: m.date, state: m.state, track: m.track, type: found ? found.type : null, note: found ? found.note : null, at: new Date().toISOString() };
      saveMetroState();
    }
    Object.assign(metroState, { lastRunAt: new Date().toISOString(), lastError: null, lastRead: read });
  } catch (err) {
    // A failed run is tried again the next day like any other (the pages
    // already read are kept).
    Object.assign(metroState, { lastRunAt: new Date().toISOString(), lastError: err.message, lastRead: read });
    console.warn(`[race-dashboard] WARNING: metro meetings check failed: ${err.message}`);
  } finally {
    metroRunning = false;
    saveMetroState();
    console.log(`[race-dashboard] Metro meetings check: ${read} meeting page${read === 1 ? '' : 's'} read in ${Math.round((Date.now() - startedAt) / 1000)} s`);
    scheduleMetroCheck();
  }
}
// Once a day from the last run (two minutes after start-up when overdue),
// so restarts don't add extra runs.
let metroTimer = null;
function scheduleMetroCheck() {
  clearTimeout(metroTimer);
  const last = metroState.lastRunAt ? Date.parse(metroState.lastRunAt) : 0;
  metroTimer = setTimeout(runMetroCheck, Math.max(2 * 60 * 1000, last + METRO_EVERY_MS - Date.now()));
}

// The capital-city metro tracks, our names (checked against the DB 6 Nov
// 2026), used when Racing Australia has no type for the meeting -- it
// answered our production server 403 from the first request (6 Nov 2026,
// per Dinesh: "Metro track list + RA").
const METRO_TRACKS = {
  NSW: ['RANDWICK', 'RANDWICK KENSINGTON', 'ROSEHILL', 'WARWICK FARM', 'CANTERBURY'],
  VIC: ['FLEMINGTON', 'CAULFIELD', 'CAULFIELD HEATH', 'MOONEE VALLEY', 'SANDOWN-HILLSIDE', 'SANDOWN-LAKESIDE'],
  QLD: ['EAGLE FARM', 'DOOMBEN'],
  SA: ['MORPHETTVILLE', 'MORPHETTVILLE PARKS'],
  WA: ['ASCOT', 'BELMONT PARK'],
};
const metroTrackKeys = new Set(Object.entries(METRO_TRACKS).flatMap(([state, names]) => names.map((n) => `${state}|${courseKey(n)}`)));

// Applied on every read: doc.meetingType ("Metro" / "Provincial" /
// "Country") for AUS Thoroughbred races. Our course is matched by date,
// state (from rCourse, "ROSEHILL-NSW-AUS") and name (ROSEHILL in "Rosehill
// Gardens"; an exact name first when two of theirs fit); without a Racing
// Australia type, METRO_TRACKS.
function applyMeetingType(docs) {
  if (!metroIndex) {
    metroIndex = new Map();
    for (const v of Object.values(metroState.meetings)) {
      if (!v.type) continue;
      for (const k of [`${v.date}|${v.state}`, `${v.date}|`]) {
        if (!metroIndex.has(k)) metroIndex.set(k, []);
        metroIndex.get(k).push(v);
      }
    }
  }
  for (const doc of docs) {
    doc.meetingType = null;
    if (doc.rCountry !== 'AUS' || doc.rDiscipline !== 'T') continue;
    const state = (/-([A-Z]+)-AUS$/i.exec(String(doc.rCourse || '')) || [])[1] || '';
    // No state on ours: any state that day (the `${date}|` list).
    const fits = (metroIndex.get(`${doc.rDate}|${state.toUpperCase()}`) || []).filter((v) => sameCourseName(doc.rCourseDisplayName, v.track));
    const exact = fits.find((v) => courseKey(v.track) === courseKey(doc.rCourseDisplayName));
    const pick = exact || (fits.length && fits.every((v) => v.type === fits[0].type) ? fits[0] : null);
    if (pick) doc.meetingType = pick.type;
    else if (metroTrackKeys.has(`${state.toUpperCase()}|${courseKey(doc.rCourseDisplayName)}`)) doc.meetingType = 'Metro';
  }
}

async function attachSpotlights(doc) {
  doc.llmSpotlights = null;
  try {
    const rows = await (await getClient()).db().collection('llmContent')
      .find({ raceId: doc._id, contentType: 'RACE_CARD_COMMENTS' })
      .project({ 'contentInfo.style': 1, content: 1, updatedAt: 1 })
      .toArray();
    rows.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
    const byStyle = {};
    for (const row of rows) {
      let parsed = null;
      try {
        parsed = JSON.parse(String(row.content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
      } catch (e) {
        continue;
      }
      const spotlights = (parsed && Array.isArray(parsed.spotlights) ? parsed.spotlights : [])
        .filter((s) => s && (s.horse || s.name))
        .map((s) => ({ horse: String(s.horse || ''), name: String(s.name || ''), explanation: String(s.explanation || '') }));
      if (spotlights.length) byStyle[String((row.contentInfo || {}).style || 'AU').toUpperCase()] = spotlights;
    }
    if (Object.keys(byStyle).length) doc.llmSpotlights = byStyle;
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: llmContent lookup for race ${doc._id} failed: ${err.message}`);
  }
}

// Global search (22 Sep 2026, per Dinesh: "Search panel onnu podunga, Ella
// search aaganum -- Runners, Jockeys, Trainers, Meetings, Races") -- scoped
// to ONE date (same as the rest of this dashboard, which is fundamentally
// per-day), scanning that date's `races` docs in memory rather than a
// separate text index, since a single day's race count is small. A query
// shaped like "R5" or a bare number matches races by race number; anything
// else is a case-insensitive substring match against course name / horse
// name / jockey / trainer. Each result carries a raceId so the client can
// jump straight to that race via the existing `?date=...&race=...` link,
// same as every other race link on this dashboard.
async function fetchSearchResults(dateStr, query) {
  const q = String(query || '').trim();
  const empty = { meetings: [], races: [], runners: [], jockeys: [], trainers: [] };
  if (!q) return empty;
  const qLower = q.toLowerCase();
  const raceNoMatch = /^r?\s*(\d{1,2})$/i.exec(q);
  const raceNoWanted = raceNoMatch ? parseInt(raceNoMatch[1], 10) : null;

  // The day's names are cached, so typing a search doesn't re-read the
  // whole day from the DB on every keystroke.
  const docs = await cached(`search|${dateStr}`, 60 * 1000, 5 * 60 * 1000, async () => (await getClient()).db().collection('races')
    .find({ rDate: dateStr, isHidden: { $ne: true } })
    .project({
      _id: 1, rDate: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1, rNo: 1, rScheduleTime: 1, meetingId: 1,
      'runners.horseName': 1, 'runners.jockey': 1, 'runners.trainer': 1,
    })
    .sort({ rCourseDisplayName: 1, rNo: 1 })
    .toArray());

  const meetingsMap = new Map();
  const races = [];
  const runners = [];
  const jockeysMap = new Map();
  const trainersMap = new Map();

  for (const doc of docs) {
    const course = doc.rCourseDisplayName || '';
    const url = docRaceUrl(doc);
    const courseMatches = course.toLowerCase().includes(qLower);
    const raceNoMatches = raceNoWanted != null && doc.rNo === raceNoWanted;
    const clock = parseClock(doc.rScheduleTime);

    if (courseMatches && !meetingsMap.has(doc.meetingId)) {
      meetingsMap.set(doc.meetingId, { meetingId: doc.meetingId, raceId: doc._id, url, course, country: doc.rCountry, discipline: doc.rDiscipline });
    }
    if (courseMatches || raceNoMatches) {
      races.push({ raceId: doc._id, url, course, rNo: doc.rNo, time: clock ? clock.label : null, discipline: doc.rDiscipline });
    }
    for (const r of (doc.runners || [])) {
      if (r.horseName && r.horseName.toLowerCase().includes(qLower)) {
        runners.push({ raceId: doc._id, url, horseName: r.horseName, course, rNo: doc.rNo });
      }
      if (r.jockey && r.jockey.toLowerCase().includes(qLower) && !jockeysMap.has(r.jockey)) {
        jockeysMap.set(r.jockey, { raceId: doc._id, url, name: r.jockey, course, rNo: doc.rNo });
      }
      if (r.trainer && r.trainer.toLowerCase().includes(qLower) && !trainersMap.has(r.trainer)) {
        trainersMap.set(r.trainer, { raceId: doc._id, url, name: r.trainer, course, rNo: doc.rNo });
      }
    }
  }

  const LIMIT = 8;
  return {
    meetings: [...meetingsMap.values()].slice(0, LIMIT),
    races: races.slice(0, LIMIT),
    runners: runners.slice(0, LIMIT),
    jockeys: [...jockeysMap.values()].slice(0, LIMIT),
    trainers: [...trainersMap.values()].slice(0, LIMIT),
  };
}

// "Upcoming Races" ticker (26 Sep 2026, per Dinesh, an approved draft
// mockup) -- the soonest-starting races across EVERY meeting/discipline on
// one date, for a scrolling countdown strip above the filters. Sorting/
// counting down needs a genuine cross-timezone-comparable timestamp, which
// `rScheduleTime` alone is NOT (it's venue-LOCAL, deliberately never parsed
// as an absolute Date elsewhere in this file -- see the removed
// timezone-mismatch check's comment in raceView.js for why). `rScheduleTimeUTC`
// is the only field that serves that purpose here; it has one known
// historical bad-value case (a single course, confirmed 22 Sep 2026) but
// no substitute exists, so a race with no parseable UTC time is simply
// left out rather than risk a wrong countdown.
function docRaceUrl(doc) {
  return raceUrl({ discipline: doc.rDiscipline, country: doc.rCountry, meeting: doc.rCourseDisplayName, date: doc.rDate, rNo: doc.rNo });
}

async function fetchUpcomingRaces(dateStr) {
  // Every open dashboard polls this each minute; one cached read serves them all.
  const docs = await cached(`upcoming|${dateStr}`, 30 * 1000, 2 * 60 * 1000, async () => (await getClient()).db().collection('races')
    .find({ rDate: dateStr, isHidden: { $ne: true } })
    .project({
      _id: 1, rDate: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1, rNo: 1,
      rScheduleTimeUTC: 1, rStatus: 1, isOpen: 1, isAbandoned: 1, isTrail: 1,
    })
    .toArray());

  const now = Date.now();
  const upcoming = [];
  for (const doc of docs) {
    if (doc.isTrail) continue;
    if (deriveRaceStatus(doc) !== 'upcoming') continue;
    const targetMs = doc.rScheduleTimeUTC ? Date.parse(doc.rScheduleTimeUTC) : NaN;
    if (!Number.isFinite(targetMs) || targetMs < now) continue;
    upcoming.push({
      raceId: doc._id, url: docRaceUrl(doc), course: doc.rCourseDisplayName, country: doc.rCountry,
      discipline: doc.rDiscipline, rNo: doc.rNo, targetTime: new Date(targetMs).toISOString(),
    });
  }
  upcoming.sort((a, b) => Date.parse(a.targetTime) - Date.parse(b.targetTime));
  return upcoming.slice(0, 20);
}

// Fetches every race (all runners, full detail) for ONE specific meeting on
// ONE date -- used by the per-meeting "download this meeting's full details"
// links (10 Aug 2026, per Dinesh: "Alice Springs meeting download pannumna
// anda meeting full race details download pannanu"). Identifies the meeting
// the same way buildSchedule() groups it: course + country + discipline,
// scoped to the one date. Deliberately a much wider projection than
// fetchRaceDocs() (the grid's projection) since this needs everything
// buildMeetingDetailsReport() reports on -- race name, prize money, result,
// full runner list -- not just the fields the grid cells need to render.
async function fetchMeetingRaceDocs(dateStr, meeting, country, discipline, includeTrials) {
  const client = await getClient();
  // isHidden (16 Sep 2026, per Dinesh) -- keeps this report in sync with
  // what the grid actually shows for the meeting (see fetchRaceDocs).
  const filter = { rDate: dateStr, rCourseDisplayName: meeting, rCountry: country, rDiscipline: discipline, isHidden: { $ne: true } };
  if (!includeTrials) filter.isTrail = false;

  const docs = await client.db().collection('races')
    .find(filter)
    .project({
      _id: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1, rNo: 1, rClass: 1, rPrizeMoney: 1, rScheduleTime: 1,
      rName: 1, rDisplayName: 1, resultString: 1, isAbandoned: 1, rStatus: 1, isOpen: 1,
      meetingId: 1, rDate: 1,
      'runners.tabNo': 1, 'runners.horseName': 1, 'runners.jockey': 1, 'runners.trainer': 1, 'runners.isScratched': 1, 'runners.fp': 1,
      'runners.runnerId': 1,
    })
    .sort({ rNo: 1 })
    .toArray();
  await fillFinishPositions(docs);
  return docs;
}

// Builds the issues report as an .xlsx workbook buffer. Kept in server.js
// (not raceView.js) since raceView.js is deliberately kept free of anything
// but plain data/HTML-string logic so it stays trivially unit-testable --
// exceljs/pdfkit are format-rendering libraries, not part of that core logic.
async function buildIssuesReportXlsxBuffer(rows, dateStr) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(`Issues ${dateStr}`.slice(0, 31)); // Excel sheet names cap at 31 chars
  sheet.columns = [
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Country', key: 'country', width: 10 },
    { header: 'Discipline', key: 'discipline', width: 14 },
    { header: 'Meeting', key: 'meeting', width: 24 },
    { header: 'Race No', key: 'rNo', width: 9 },
    { header: 'Scheduled Time', key: 'time', width: 15 },
    { header: 'Issues', key: 'issues', width: 70 },
  ];
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  rows.forEach((r) => sheet.addRow(r));
  if (rows.length) sheet.autoFilter = { from: 'A1', to: 'G1' };
  return workbook.xlsx.writeBuffer();
}

// Builds the issues report as a landscape A4 PDF buffer -- a simple manually
// laid-out table (pdfkit draws primitives, not HTML), with word-wrapped
// "Issues" cells and automatic page breaks for long reports.
function buildIssuesReportPdfBuffer(rows, dateStr) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape' });
      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(16).font('Helvetica-Bold').text(`Race Issues Report - ${dateStr}`);
      doc.moveDown(0.5);

      const startX = doc.page.margins.left;
      const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
      const colWidths = [55, 50, 65, 130, 40, 55, usableWidth - (55 + 50 + 65 + 130 + 40 + 55)];
      const headers = ['Date', 'Country', 'Discipline', 'Meeting', 'R#', 'Time', 'Issues'];
      let y = doc.y;

      function drawRow(cells, bold) {
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
        let x = startX;
        let maxHeight = 12;
        cells.forEach((cell, i) => {
          const text = cell == null ? '' : String(cell);
          const h = doc.heightOfString(text, { width: colWidths[i] - 4 });
          if (h > maxHeight) maxHeight = h;
        });
        cells.forEach((cell, i) => {
          doc.text(cell == null ? '' : String(cell), x, y, { width: colWidths[i] - 4 });
          x += colWidths[i];
        });
        y += maxHeight + 4;
      }

      drawRow(headers, true);
      doc.moveTo(startX, y - 2).lineTo(startX + colWidths.reduce((a, b) => a + b, 0), y - 2).strokeColor('#999').stroke();

      if (!rows.length) {
        doc.font('Helvetica').fontSize(10).text('No issues found for this date.', startX, y + 4);
      }

      rows.forEach((r) => {
        if (y > doc.page.height - doc.page.margins.bottom - 20) {
          doc.addPage();
          y = doc.page.margins.top;
        }
        drawRow([r.date, r.country, r.discipline, r.meeting, r.rNo, r.time, r.issues], false);
      });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// Full meeting-details buffers (10 Aug 2026) -- same 4-format pattern as the
// issues report above, but one row per RUNNER for a single meeting instead
// of one row per race-with-an-issue across the whole date.
async function buildMeetingDetailsXlsxBuffer(rows, meeting, dateStr) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(`${meeting} ${dateStr}`.slice(0, 31)); // Excel sheet names cap at 31 chars
  sheet.columns = [
    { header: 'Race No', key: 'rNo', width: 9 },
    { header: 'Race Name', key: 'raceName', width: 30 },
    { header: 'Class', key: 'rClass', width: 16 },
    { header: 'Prize Money', key: 'prizeMoney', width: 14 },
    { header: 'Scheduled Time', key: 'scheduledTime', width: 14 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Result', key: 'resultString', width: 16 },
    { header: 'Tab No', key: 'tabNo', width: 9 },
    { header: 'Horse', key: 'horseName', width: 22 },
    { header: 'Jockey', key: 'jockey', width: 20 },
    { header: 'Trainer', key: 'trainer', width: 20 },
    { header: 'Scratched', key: 'scratched', width: 11 },
    { header: 'Position', key: 'position', width: 10 },
  ].filter((c) => c.key !== 'jockey' || reportHasJockey(rows)); // greyhounds: no jockey
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  rows.forEach((r) => sheet.addRow(r));
  if (rows.length) sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columns.length } };
  return workbook.xlsx.writeBuffer();
}

function buildMeetingDetailsPdfBuffer(rows, meeting, country, discipline, dateStr) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape' });
      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(16).font('Helvetica-Bold').text(`${meeting} (${country}) - Full Meeting Details - ${dateStr}`);
      doc.moveDown(0.5);

      const startX = doc.page.margins.left;
      const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
      // Race No, Time, Class, Result, Tab, Horse, Jockey, Trainer, Scr, Pos
      // Greyhounds: no Jockey column (index 6), its width goes to Horse.
      const withJockey = reportHasJockey(rows);
      const pick = (list) => (withJockey ? list : list.filter((x, i) => i !== 6));
      const colWidths = withJockey ? [30, 45, 70, 55, 30, 110, 90, 90, 40, usableWidth] : [30, 45, 70, 55, 30, 200, 90, 40, usableWidth];
      colWidths[colWidths.length - 1] = usableWidth - colWidths.slice(0, -1).reduce((a, b) => a + b, 0);
      const headers = pick(['R#', 'Time', 'Class', 'Result', 'Tab', 'Horse', 'Jockey', 'Trainer', 'Scr', 'Pos']);
      let y = doc.y;

      function drawRow(cells, bold) {
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
        let x = startX;
        let maxHeight = 12;
        cells.forEach((cell, i) => {
          const text = cell == null ? '' : String(cell);
          const h = doc.heightOfString(text, { width: colWidths[i] - 4 });
          if (h > maxHeight) maxHeight = h;
        });
        cells.forEach((cell, i) => {
          doc.text(cell == null ? '' : String(cell), x, y, { width: colWidths[i] - 4 });
          x += colWidths[i];
        });
        y += maxHeight + 4;
      }

      drawRow(headers, true);
      doc.moveTo(startX, y - 2).lineTo(startX + colWidths.reduce((a, b) => a + b, 0), y - 2).strokeColor('#999').stroke();

      if (!rows.length) {
        doc.font('Helvetica').fontSize(10).text('No races found for this meeting/date.', startX, y + 4);
      }

      let currentRaceNo = null;
      rows.forEach((r) => {
        if (y > doc.page.height - doc.page.margins.bottom - 20) {
          doc.addPage();
          y = doc.page.margins.top;
        }
        // A light separator line whenever the race number changes, so a
        // multi-runner race reads as one visual block in the flat table.
        if (currentRaceNo !== null && r.rNo !== currentRaceNo) {
          doc.moveTo(startX, y - 2).lineTo(startX + colWidths.reduce((a, b) => a + b, 0), y - 2).strokeColor('#ddd').stroke();
        }
        currentRaceNo = r.rNo;
        drawRow(pick([r.rNo, r.scheduledTime, r.rClass, r.resultString, r.tabNo, r.horseName, r.jockey, r.trainer, r.scratched, r.position]), false);
      });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// Meetings-list buffers (7 Sep 2026) -- same 4-format pattern as the reports
// above, but one row per MEETING for the whole date (or one discipline of
// it), not per race or per runner -- see buildMeetingsListReport in
// raceView.js.
async function buildMeetingsListXlsxBuffer(rows, dateStr, disciplineName) {
  const workbook = new ExcelJS.Workbook();
  const sheetName = `Meetings ${disciplineName ? disciplineName + ' ' : ''}${dateStr}`.slice(0, 31);
  const sheet = workbook.addWorksheet(sheetName);
  sheet.columns = [
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Country', key: 'country', width: 10 },
    { header: 'Discipline', key: 'discipline', width: 14 },
    { header: 'Meeting', key: 'meeting', width: 24 },
    { header: 'TAB/Non-TAB', key: 'tab', width: 12 },
    { header: 'Races', key: 'raceCount', width: 8 },
    { header: 'First Race Time', key: 'firstRaceTime', width: 15 },
    { header: 'Trial', key: 'trial', width: 8 },
    { header: 'Abandoned', key: 'abandoned', width: 11 },
    { header: 'Has Issues', key: 'hasIssues', width: 11 },
  ];
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  rows.forEach((r) => sheet.addRow(r));
  if (rows.length) sheet.autoFilter = { from: 'A1', to: 'J1' };
  return workbook.xlsx.writeBuffer();
}

function buildMeetingsListPdfBuffer(rows, dateStr, disciplineName) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape' });
      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const title = disciplineName ? `${disciplineName} Meetings - ${dateStr}` : `All Meetings - ${dateStr}`;
      doc.fontSize(16).font('Helvetica-Bold').text(title);
      doc.moveDown(0.5);

      const startX = doc.page.margins.left;
      const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
      const colWidths = [55, 50, 65, 130, 60, 40, 65, 40, 55, usableWidth];
      colWidths[colWidths.length - 1] = usableWidth - colWidths.slice(0, -1).reduce((a, b) => a + b, 0);
      const headers = ['Date', 'Country', 'Discipline', 'Meeting', 'TAB', 'Races', 'First Time', 'Trial', 'Abandoned', 'Has Issues'];
      let y = doc.y;

      function drawRow(cells, bold) {
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
        let x = startX;
        let maxHeight = 12;
        cells.forEach((cell, i) => {
          const text = cell == null ? '' : String(cell);
          const h = doc.heightOfString(text, { width: colWidths[i] - 4 });
          if (h > maxHeight) maxHeight = h;
        });
        cells.forEach((cell, i) => {
          doc.text(cell == null ? '' : String(cell), x, y, { width: colWidths[i] - 4 });
          x += colWidths[i];
        });
        y += maxHeight + 4;
      }

      drawRow(headers, true);
      doc.moveTo(startX, y - 2).lineTo(startX + colWidths.reduce((a, b) => a + b, 0), y - 2).strokeColor('#999').stroke();

      if (!rows.length) {
        doc.font('Helvetica').fontSize(10).text('No meetings found for this date.', startX, y + 4);
      }

      rows.forEach((r) => {
        if (y > doc.page.height - doc.page.margins.bottom - 20) {
          doc.addPage();
          y = doc.page.margins.top;
        }
        drawRow([r.date, r.country, r.discipline, r.meeting, r.tab, r.raceCount, r.firstRaceTime, r.trial, r.abandoned, r.hasIssues], false);
      });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// Validates/normalizes the query params for the per-meeting download links
// (meeting/country/discipline identify the meeting the same way
// buildSchedule() groups it -- see fetchMeetingRaceDocs above). Returns
// null if meeting/country are missing so the route can 400 rather than
// silently querying for an empty-string meeting name.
function parseMeetingRequestOptions(req) {
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayStr();
  const includeTrials = req.query.includeTrials === 'true';
  const discipline = ['T', 'H', 'G'].includes(req.query.discipline) ? req.query.discipline : 'T';
  const meeting = (req.query.meeting || '').trim();
  const country = (req.query.country || '').trim();
  if (!meeting || !country) return null;
  return { dateStr, includeTrials, discipline, meeting, country };
}

function parseRequestOptions(req) {
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayStr();
  const includeTrials = req.query.includeTrials === 'true';
  const discipline = ['T', 'H', 'G'].includes(req.query.discipline) ? req.query.discipline : 'T';
  return { dateStr, includeTrials, discipline };
}

const app = express();

// Static assets (styles.css) -- served before the login gate below, since
// the login page itself needs the stylesheet too.
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  name: 'rdd.sid',
  cookie: { httpOnly: true, sameSite: 'lax' }, // no maxAge -> browser-session cookie, cleared on browser close
  // Kept in the data folder so a restart / deploy doesn't log everyone out (Oct 2026).
  store: new FileSessionStore({ file: path.join(ACTIVITY_LOG_DIR, 'sessions.json') }),
}));
// Trader feed receiver (29 Dec 2026, per Dinesh; trader-feed.js): the Trader's
// system pushes what it sends out, to one address. It sits
// ABOVE the login gate (the sender has no login) and is protected by the shared
// secret instead: X-Signature (HMAC-SHA256 of the raw body), Bearer or X-Api-Key.
// Answers fast (the sender waits 5 s). The body and the secret are never logged.
const { createTraderFeed } = require('./trader-feed');
const traderCompare = require('./trader-compare');
const { createTraderLinks } = require('./trader-links');
const traderLinks = createTraderLinks({ dir: ACTIVITY_LOG_DIR });
const traderFeed = createTraderFeed({ dir: ACTIVITY_LOG_DIR, envSecret: process.env.TRADER_FEED_SECRET });
// A redeploy stops the container with SIGTERM: write what was received first.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { traderFeed.save(); } catch (err) { /* nothing more to do */ } process.exit(0); });
// HEAD on the same address: the sender uses it to see we are back after a failure (no key needed, nothing is revealed).
app.head('/api/trader-feed', (req, res) => res.sendStatus(200));
app.post('/api/trader-feed', express.raw({ type: () => true, limit: '2mb' }), (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const auth = traderFeed.verify(raw, req.headers);
  if (auth === 'no-secret') return res.status(503).json({ error: 'The trader feed is not set up yet' });
  if (auth !== 'ok') return res.status(401).json({ error: 'Wrong or missing signature / key' });
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); } catch (err) { return res.status(400).json({ error: 'The body is not valid JSON' }); }
  const r = traderFeed.ingest(payload);
  if (r.result === 'rejected') return res.status(422).json({ error: r.reason });
  res.json({ ok: true, result: r.result });
});

app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Login gate for everything registered below. /health stays open for the
// uptime monitor. API calls get a 401 instead of a redirect so fetch()
// callers see a clear failure rather than the login page's HTML.
// A session whose user has since been removed with setup-auth.js is
// treated as logged out on its next request.
// /api/alerts/snooze-push: a notification's Snooze button, which may come
// with no login cookie -- the device's push subscription says who it is.
const PUBLIC_PATHS = new Set(['/login', '/logout', '/health', '/api/alerts/snooze-push']);
app.use((req, res, next) => {
  if (PUBLIC_PATHS.has(req.path)) return next();
  refreshAuthConfig();
  if (req.session && req.session.loggedIn) {
    // A password reset bumps the user's sessionVersion, logging out every
    // session that logged in with the old password.
    const user = findUser(req.session.username);
    if (user && (user.sessionVersion || 0) === (req.session.sessionVersion || 0)) return next();
    req.session.loggedIn = false;
  }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not logged in' });
  // Remember a shared race link so login lands back on it.
  if (req.method === 'GET' && req.session && req.path.startsWith('/race/')) req.session.returnTo = req.originalUrl;
  return res.redirect('/login');
});

// Every server-built report file (CSV/Excel/JSON/PDF) goes in the
// activity log; client-built race/meeting PDFs report in via /api/activity.
app.use((req, res, next) => {
  if (req.method === 'GET' && /\.(csv|xlsx|json|pdf)$/.test(req.path)) logActivity(req, 'download', { file: req.originalUrl });
  next();
});

app.post('/api/activity', (req, res) => {
  const file = req.body && typeof req.body.file === 'string' ? req.body.file.slice(0, 200) : null;
  if (!file) return res.status(400).json({ error: 'file is required' });
  logActivity(req, 'download', { file });
  res.json({ ok: true });
});

// --- Data Changes page (every logged-in user) ---------------------------
app.get('/changes', requirePermission('changes'), (req, res) => {
  logActivity(req, 'view-changes', {}, { key: 'changes', ms: 30 * 60 * 1000 });
  res.send(renderChangesPage({ username: req.session.username, access: accessOf(req) }));
});

app.get('/api/changes', requirePermission('changes'), (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayStr();
  try {
    res.json({
      date,
      lastCheckAt: tracker.lastCheckAt,
      checkEveryMinutes: CHANGE_CHECK_MS / 60000,
      trackedDates: tracker.dates,
      keepDays: CHANGE_KEEP_DAYS,
      entries: readChanges(ACTIVITY_LOG_DIR, date),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Missing Meetings (1 Oct 2026, per Dinesh) ---------------------------
// Thoroughbred meetings the Scratchings feed lists for today, tomorrow and
// the day after that the dashboard doesn't show (see missing-meetings.js).
// Only for users with the 'missing' section.

// Ignore button (1 Oct 2026, per Dinesh: "Meetings edawadu thewa illa, or
// edukka mudiyallanna Ignore panna"): keyed by the feed's MeetingID, which
// is one meeting on one date. Entries for dates over a week old are dropped
// on the next save.
const MISSING_MEETING_IGNORE_PATH = process.env.MISSING_MEETING_IGNORE_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\missing-meeting-ignores.json';
let missingMeetingIgnores = {};
try {
  if (fs.existsSync(MISSING_MEETING_IGNORE_PATH)) missingMeetingIgnores = JSON.parse(fs.readFileSync(MISSING_MEETING_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${MISSING_MEETING_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}
function saveMissingMeetingIgnores() {
  const cutoff = new Date(Date.parse(`${todayStr()}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  for (const [id, e] of Object.entries(missingMeetingIgnores)) if (!e.date || e.date < cutoff) delete missingMeetingIgnores[id];
  const dir = path.dirname(MISSING_MEETING_IGNORE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(MISSING_MEETING_IGNORE_PATH, JSON.stringify(missingMeetingIgnores, null, 2), 'utf8');
}

// Which countries are checked (1 Oct 2026, per Dinesh: "Additional country
// add panna option wenu"): added/removed on the page, saved here. Until the
// first change, the default list in missing-meetings.js is used.
const MISSING_MEETING_COUNTRIES_PATH = process.env.MISSING_MEETING_COUNTRIES_PATH || 'C:\\Thilina\\Dinesh project\\project - 1\\missing-meeting-countries.json';
const MISSING_DEFAULT_COUNTRY_NAMES = new Map(MISSING_DEFAULT_COUNTRIES);
let missingMeetingCountries = MISSING_DEFAULT_COUNTRIES.map(([code]) => code);
try {
  if (fs.existsSync(MISSING_MEETING_COUNTRIES_PATH)) {
    const saved = JSON.parse(fs.readFileSync(MISSING_MEETING_COUNTRIES_PATH, 'utf8'));
    if (Array.isArray(saved.countries)) missingMeetingCountries = saved.countries.filter((c) => typeof c === 'string');
  }
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${MISSING_MEETING_COUNTRIES_PATH}: ${err.message} -- using the default countries`);
}
function saveMissingMeetingCountries(username) {
  const dir = path.dirname(MISSING_MEETING_COUNTRIES_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(MISSING_MEETING_COUNTRIES_PATH, JSON.stringify({
    countries: missingMeetingCountries, updatedBy: username, updatedAt: new Date().toISOString(),
  }, null, 2), 'utf8');
}

// "Runners" column (2 Oct 2026, per Dinesh): each matched meeting's latest
// runners check result -- row.runners = { checked, missing, mismatched,
// races, lines }. checked is false when none of its races was in the last
// check (already resulted, or no runners in the source yet).
async function attachMeetingRunnerChecks(db, rows, dates) {
  const meetingIds = [...new Set(rows.map((r) => r.dbMeetingId).filter(Boolean))];
  const races = meetingIds.length ? await db.collection('races')
    .find({ meetingId: { $in: meetingIds }, rDate: { $in: dates }, isHidden: { $ne: true } })
    .project({ meetingId: 1, rNo: 1, 'runners.tabNo': 1, 'runners.horseName': 1, 'runners.isScratched': 1, 'runners.jockey': 1, 'runners.weight': 1, 'runners.bp': 1 })
    .toArray() : [];
  for (const row of rows) {
    // byRace: one entry per race with an issue, for the click-to-expand list
    // (2 Oct 2026, per Dinesh: just "3 Missing | 3 Mismatched", the races
    // underneath on click, each opening that race).
    const result = { checked: false, missing: 0, mismatched: 0, races: 0, byRace: [] };
    for (const race of races.filter((r) => r.meetingId === row.dbMeetingId).sort((a, b) => a.rNo - b.rNo)) {
      const entry = runnersCheckState.races[race._id];
      if (!entry) continue;
      result.checked = true;
      const items = entry.items.filter((it) => stillDiffers(race, it, entry.source, pedigreeOf) && !runnerIssueIgnored(race._id, it) && !(race.runners || []).some((x) => x.tabNo === it.tab && x.isScratched && !it.raceLevel));
      if (!items.length) continue;
      result.races++;
      const one = { rNo: race.rNo, missing: 0, mismatched: 0, lines: [], url: entry.meeting ? raceUrl({ discipline: entry.discipline, country: entry.country, meeting: entry.meeting, date: entry.date, rNo: entry.rNo }) : null };
      for (const it of items) {
        if (it.field === 'present' && it.raceLevel) { result.missing++; one.missing++; } else { result.mismatched++; one.mismatched++; }
        // With the horse's name (25 Oct 2026): "#12 HAPPY WARRIOR: Jockey Missing (Reserve 1)".
        const horse = it.tab != null && !it.raceLevel ? ((race.runners || []).find((x) => x.tabNo === it.tab) || {}).horseName : null;
        one.lines.push(`${it.tab != null && !it.raceLevel ? `#${it.tab} ${horse ? `${horse}: ` : ''}` : ''}${it.text}`);
      }
      result.byRace.push(one);
    }
    row.runners = result;
  }
}

// "In feed since" (25 Oct 2026, per Dinesh: WOODBINE was missed and nobody
// knew when it came to the feed). The feed has no timestamps, so the server
// keeps when its own check first saw each feed MeetingID. One first seen on
// the server's first check of that date (after a restart or deploy) may have
// come earlier: firstSeenBefore marks it ("before 14:05").
const MISSING_MEETING_SEEN_PATH = path.join(ACTIVITY_LOG_DIR, 'missing-meeting-seen.json');
let missingMeetingSeen = {};
try {
  if (fs.existsSync(MISSING_MEETING_SEEN_PATH)) missingMeetingSeen = JSON.parse(fs.readFileSync(MISSING_MEETING_SEEN_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${MISSING_MEETING_SEEN_PATH}: ${err.message} -- starting fresh`);
}
const missingSeenDates = new Set();
function noteFirstSeen(rows, checkedDates) {
  const now = new Date().toISOString();
  let changed = false;
  for (const row of rows) {
    for (const id of row.sourceMeetingIds) {
      if (missingMeetingSeen[id]) continue;
      missingMeetingSeen[id] = { at: now, before: !missingSeenDates.has(row.date), date: row.date };
      changed = true;
    }
    const first = row.sourceMeetingIds.map((id) => missingMeetingSeen[id]).sort((a, b) => a.at.localeCompare(b.at))[0];
    row.firstSeenAt = first.at;
    row.firstSeenBefore = first.before;
  }
  checkedDates.forEach((d) => missingSeenDates.add(d));
  if (!changed) return;
  const cutoff = shiftDate(todayStr(), -7);
  for (const [id, e] of Object.entries(missingMeetingSeen)) if (!e.date || e.date < cutoff) delete missingMeetingSeen[id];
  try { fs.writeFileSync(MISSING_MEETING_SEEN_PATH, JSON.stringify(missingMeetingSeen), 'utf8'); } catch (err) { /* next check */ }
}

async function getMissingMeetings(fresh) {
  const dates = trackedDates().slice(1); // today, tomorrow, day after
  if (fresh) dates.forEach((d) => memoCache.delete(`feed-scratchings|${d}`));
  const feeds = await Promise.allSettled(dates.map((d) => fetchScratchingsFeed(d)));
  const countryCodes = new Set(missingMeetingCountries);
  const errors = [];
  const source = [];
  const allFeedMeetings = [];
  feeds.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      source.push(...pickSourceMeetings(r.value, countryCodes));
      allFeedMeetings.push(...r.value);
    } else {
      errors.push({ date: dates[i], error: r.reason && r.reason.message ? r.reason.message : String(r.reason) });
    }
  });
  const db = (await getClient()).db();
  const [dbMeetings, raceCounts] = await Promise.all([
    db.collection('meetings')
      .find({ mDate: { $in: dates }, mDiscipline: 'T' })
      .project({ _id: 1, tabMeetingId: 1, mDate: 1, mCountry: 1, mCourseDisplayName: 1, isHidden: 1, hiddenReason: 1, createdAt: 1 })
      .toArray(),
    db.collection('races').aggregate([
      { $match: { rDate: { $in: dates }, rDiscipline: 'T', isHidden: { $ne: true } } },
      { $group: { _id: '$meetingId', n: { $sum: 1 } } },
    ]).toArray(),
  ]);
  const rows = compareMeetings(source, dbMeetings, new Map(raceCounts.map((r) => [r._id, r.n])));
  for (const row of rows) {
    // A merged surface split (see missing-meetings.js) counts as ignored
    // under any of its feed MeetingIDs.
    const ignore = row.status === 'missing' && row.sourceMeetingIds.map((id) => missingMeetingIgnores[String(id)]).find(Boolean);
    if (ignore) Object.assign(row, { status: 'ignored', ignoredBy: ignore.ignoredBy, ignoredAt: ignore.ignoredAt });
  }
  noteFirstSeen(rows, dates.filter((d, i) => feeds[i].status === 'fulfilled'));
  await attachMeetingRunnerChecks(db, rows, dates);
  return {
    dates,
    checkedAt: new Date().toISOString(),
    countries: missingMeetingCountries.map((code) => ({ code, name: MISSING_DEFAULT_COUNTRY_NAMES.get(code) || null })),
    uncheckedCountries: uncheckedFeedCountries(allFeedMeetings, countryCodes),
    errors,
    total: rows.length,
    missing: rows.filter((r) => r.status === 'missing').length,
    ignored: rows.filter((r) => r.status === 'ignored').length,
    meetings: rows,
  };
}

app.get('/missing-meetings', requirePermission('missing'), (req, res) => {
  logActivity(req, 'view-missing-meetings', {}, { key: 'missing', ms: 30 * 60 * 1000 });
  res.send(renderMissingMeetingsPage({ username: req.session.username, access: accessOf(req) }));
});

// Admins only (1 Oct 2026, per Dinesh: "adminku mattu da country add
// pandra option wenu").
// Missing Data > Missing / Mismatched Runners (2 Oct 2026, per Dinesh): every
// race where the last runners check found a difference that's still true
// in our DB (Runner Missing / Runner Mismatched / Runner Count Mismatched).
app.get('/api/missing-runners', requirePermission('missing'), async (req, res) => {
  try {
    const state = runnersCheckState;
    const ids = Object.keys(state.races || {}).filter((id) => state.races[id].items.length);
    const docs = ids.length ? await (await getClient()).db().collection('races')
      .find({ _id: { $in: ids } })
      .project({ 'runners.tabNo': 1, 'runners.horseName': 1, 'runners.isScratched': 1, 'runners.jockey': 1, 'runners.weight': 1, 'runners.bp': 1 })
      .toArray() : [];
    const races = [];
    for (const doc of docs) {
      const entry = state.races[doc._id];
      const items = entry.items.filter((it) => stillDiffers(doc, it, entry.source, pedigreeOf) && !(!it.raceLevel && (doc.runners || []).some((x) => x.tabNo === it.tab && x.isScratched))
        && (WEIGHT_ISSUES_FOR_ALL || it.field !== 'weight'));
      if (!items.length) continue;
      const horse = (tab) => ((doc.runners || []).find((x) => x.tabNo === tab) || {}).horseName || '';
      races.push({
        raceId: doc._id, date: entry.date, meeting: entry.meeting, country: entry.country, discipline: entry.discipline, rNo: entry.rNo,
        url: entry.meeting ? raceUrl({ discipline: entry.discipline, country: entry.country, meeting: entry.meeting, date: entry.date, rNo: entry.rNo }) : null,
        counts: entry.counts || null,
        issues: items.map((it) => {
          const ignore = runnerIssueIgnored(doc._id, it);
          return {
            // Barrier Missing (28 Oct 2026) goes with Jockey Missing.
            kind: it.field === 'count' ? 'count' : it.field === 'jockey' || it.field === 'weight' || it.field === 'barrier' ? 'jockey' : (it.field === 'present' && it.raceLevel) || it.field === 'field' ? 'missing' : 'mismatched',
            tab: it.raceLevel ? null : it.tab,
            horse: it.raceLevel ? '' : horse(it.tab),
            text: it.text,
            // Saved before items carried src: jockey flags were always Neds'.
            src: it.src || (it.field === 'jockey' || /^neds/.test(entry.source || '') ? 'neds' : /^ras/.test(entry.source || '') ? 'ras' : null),
            key: runnerIssueKey(doc._id, it),
            ignored: Boolean(ignore),
            ignoredBy: ignore ? ignore.ignoredBy : null,
            ignoredAt: ignore ? ignore.ignoredAt : null,
          };
        }),
      });
    }
    races.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.country).localeCompare(String(b.country)) || String(a.meeting).localeCompare(String(b.meeting)) || a.rNo - b.rNo);
    const attempt = state.lastAttemptAt ? Date.parse(state.lastAttemptAt) : 0;
    res.json({
      lastRunAt: state.lastRunAt, lastAttemptAt: state.lastAttemptAt, error: state.error, running: runnersCheckRunning,
      source: state.source, sourceLabel: runnersSourceLabel(state.source), fallbackReason: state.fallbackReason || null, trigger: state.trigger || null,
      canCheckAt: attempt ? new Date(attempt + RUNNERS_CHECK_MANUAL_GAP_MS).toISOString() : null,
      everyHours: RUNNERS_CHECK_EVERY_MS / 3600000, dates: state.dates || [], stats: state.stats, races,
      jockeyCheck: {
        lastRunAt: jockeyCheckState.lastRunAt, everyHours: JOCKEY_CHECK_EVERY_MS / 3600000, error: jockeyCheckState.error,
        racesWanted: jockeyCheckState.racesWanted, racesChecked: jockeyCheckState.racesChecked, jockeysFound: jockeyCheckState.jockeysFound, barriersMissing: jockeyCheckState.barriersMissing || 0,
        nedsPausedUntil: jockeyCheckState.nedsPausedUntil > Date.now() ? new Date(jockeyCheckState.nedsPausedUntil).toISOString() : null,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ignore / Undo for one runner check issue (see runnerIssueKey).
app.post('/api/missing-runners/ignore', requireWork, (req, res) => {
  const { key, ignored } = req.body || {};
  if (typeof key !== 'string' || key.length > 500) return res.status(400).json({ error: 'key is required' });
  const raceId = key.split('|')[0];
  const entry = runnersCheckState.races[raceId];
  const item = entry && entry.items.find((it) => runnerIssueKey(raceId, it) === key);
  const saved = runnerCheckIgnores[key];
  if (ignored && !item) return res.status(404).json({ error: 'That issue is no longer in the last check' });
  const label = `${(entry && entry.meeting) || (saved && saved.meeting) || ''} R${(entry && entry.rNo) || (saved && saved.rNo) || '?'}: ${(item && item.text) || (saved && saved.text) || ''}`;
  if (ignored) {
    runnerCheckIgnores[key] = {
      date: entry.date, meeting: entry.meeting, rNo: entry.rNo, text: item.text,
      ignoredAt: new Date().toISOString(), ignoredBy: req.session.username,
    };
  } else {
    delete runnerCheckIgnores[key];
  }
  try {
    saveRunnerCheckIgnores();
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  // The grid's cached race docs carry the old flags.
  for (const k of memoCache.keys()) if (k.startsWith('docs|') || k === `race|${raceId}`) memoCache.delete(k);
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `Runner issue ${ignored ? 'ignored' : 'un-ignored'}: ${label}` });
  res.json({ ok: true, ignored: Boolean(ignored), ignoredBy: ignored ? req.session.username : null, ignoredAt: ignored ? runnerCheckIgnores[key].ignoredAt : null });
});

// "Check now" (2 Oct 2026, per Dinesh: "Aditiona la check button podunga"):
// runs the runners check straight away with whichever source is available,
// at most once every 10 minutes. The page polls /api/missing-runners until
// it's done.
app.post('/api/missing-runners/check', requirePermission('missing'), (req, res) => {
  if (runnersCheckRunning) return res.status(409).json({ error: 'A check is already running', running: true });
  const attempt = runnersCheckState.lastAttemptAt ? Date.parse(runnersCheckState.lastAttemptAt) : 0;
  const waitMs = attempt + RUNNERS_CHECK_MANUAL_GAP_MS - Date.now();
  if (waitMs > 0) return res.status(429).json({ error: `Checked less than 10 minutes ago -- try again in ${Math.ceil(waitMs / 60000)} min`, retryInMs: waitMs });
  if (!jobOn('runners')) return res.status(409).json({ error: 'The runners check is turned off on System Health' });
  const source = runnersSourceLabel('both');
  logActivity(req, 'runners-check', { detail: `Ran the runners check (${source})` });
  runRunnersCheck('manual');
  res.status(202).json({ started: true, source });
});

app.post('/api/missing-meetings/countries', requireAdmin, (req, res) => {
  const { action } = req.body || {};
  const code = String((req.body && req.body.code) || '').trim().toUpperCase();
  if (!/^[A-Z]{2,4}$/.test(code)) return res.status(400).json({ error: 'Country code must be 2-4 letters, e.g. JPN' });
  if (action === 'add') {
    if (!missingMeetingCountries.includes(code)) missingMeetingCountries = [...missingMeetingCountries, code];
  } else if (action === 'remove') {
    missingMeetingCountries = missingMeetingCountries.filter((c) => c !== code);
  } else {
    return res.status(400).json({ error: 'action must be add or remove' });
  }
  try {
    saveMissingMeetingCountries(req.session.username);
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  logActivity(req, 'missing-countries', { detail: `${action === 'add' ? 'Added' : 'Removed'} country ${code} (Missing Meetings)` });
  res.json({ ok: true, countries: missingMeetingCountries });
});

app.post('/api/missing-meetings/:meetingId/ignore', requirePermission('missing'), requireWork, (req, res) => {
  const { meetingId } = req.params;
  if (!/^\d{1,12}$/.test(meetingId)) return res.status(400).json({ error: 'Bad meeting id' });
  const saved = missingMeetingIgnores[meetingId] || {};
  const { ignored, date = saved.date, country = saved.country, course = saved.course } = req.body || {};
  const label = `${String(course || meetingId).slice(0, 80)}${country ? ` (${String(country).slice(0, 5)})` : ''}${date ? ` ${String(date).slice(0, 10)}` : ''}`;
  if (ignored) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date is required' });
    missingMeetingIgnores[meetingId] = {
      date, country: String(country || '').slice(0, 5), course: String(course || '').slice(0, 80),
      ignoredAt: new Date().toISOString(), ignoredBy: req.session.username,
    };
  } else {
    delete missingMeetingIgnores[meetingId];
  }
  try {
    saveMissingMeetingIgnores();
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `Missing meeting ${ignored ? 'ignored' : 'un-ignored'}: ${label}` });
  res.json({ ok: true, ignored: Boolean(ignored), ignoredBy: req.session.username, ignoredAt: ignored ? missingMeetingIgnores[meetingId].ignoredAt : null });
});

// "In feed since" and "In DB since" are for the master admin only (25 Oct
// 2026, per Dinesh: "Inda rendu times Master main adminku mattu da
// kaattanum"): MASTER_ADMINS (usernames, comma-separated), default Dinesh.
const MASTER_ADMINS = (process.env.MASTER_ADMINS || 'Dinesh').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
function isMasterAdmin(req) {
  return accessOf(req).admin && MASTER_ADMINS.includes(String(req.session.username || '').toLowerCase());
}
app.get('/api/missing-meetings', requirePermission('missing'), async (req, res) => {
  try {
    const data = await getMissingMeetings(req.query.fresh === '1');
    const master = isMasterAdmin(req);
    const meetings = data.meetings.map(({ firstSeenAt, firstSeenBefore, dbAddedAt, ...row }) => (master ? { ...row, firstSeenAt, firstSeenBefore, dbAddedAt } : row));
    res.json({ ...data, meetings, canManageCountries: accessOf(req).admin });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Admin page (29 Sep 2026, per Dinesh) --------------------------------
// Admins manage users and see everyone's activity; normal users never see
// the page or its link.
function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Admins only' });
  return res.status(403).send(renderAdminDeniedPage());
}

// The admin page shows the last 8 days: the current and previous month's
// files cover that, reading at most the end of each.
const ADMIN_LOG_TAIL_BYTES = 6 * 1024 * 1024;
const ADMIN_LOG_DAYS = 8;
function readRecentActivity() {
  const now = new Date();
  const since = now.getTime() - ADMIN_LOG_DAYS * 24 * 60 * 60 * 1000;
  const keys = new Set([monthKey(new Date(since)), monthKey(now)]);
  const entries = [];
  for (const key of keys) {
    for (const e of readEntries(monthFilePath(ACTIVITY_LOG_DIR, key), ADMIN_LOG_TAIL_BYTES)) {
      if (Date.parse(e.time) >= since) entries.push(e);
    }
  }
  return entries.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
}

function adminUserList() {
  return authConfig.users.map((u) => ({
    username: u.username, role: u.role, type: userType(u), createdAt: u.createdAt || null, email: u.email || '',
    permissions: u.role === 'admin' ? PERMISSIONS.slice() : cleanPermissions(u.permissions),
  }));
}

// A user's ClickUp email (Oct 2026): links their dashboard login to their
// ClickUp account, for My tickets.
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
function cleanEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return email && EMAIL_RE.test(email) ? email : (email ? null : '');
}

// The Admin link opens User Activity; someone given only System Health or
// Data Changes lands on that section instead.
app.get('/admin', (req, res) => {
  const access = accessOf(req);
  if (!access.activity) {
    if (access.health) return res.redirect('/system-health');
    if (access.changes) return res.redirect('/changes');
    if (access.missing) return res.redirect('/missing-meetings');
    return res.status(403).send(renderAdminDeniedPage());
  }
  logActivity(req, 'view-admin', {}, { key: 'admin', ms: 30 * 60 * 1000 });
  res.send(renderAdminPage({ username: req.session.username, access }));
});

app.get('/system-health', requirePermission('health'), (req, res) => {
  res.send(renderSystemHealthPage({ username: req.session.username, access: accessOf(req) }));
});

app.get('/api/admin/health', requirePermission('health'), async (req, res) => {
  try {
    res.json({ ...(await getHealth(req.query.fresh === '1')), canSwitch: isMasterAdmin(req) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Job switch (9 Nov 2026): { on: true|false }, master admins only.
app.post('/api/admin/jobs/:key', requireWork, (req, res) => {
  if (!isMasterAdmin(req)) return res.status(403).json({ error: 'Only the master admin can turn jobs on or off' });
  const key = String(req.params.key || '');
  if (!JOB_SWITCHES.has(key)) return res.status(404).json({ error: 'No such job' });
  const on = Boolean(req.body && req.body.on);
  try {
    setJob(key, on, req.session.username);
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  logActivity(req, on ? 'job-on' : 'job-off', { job: key });
  console.log(`[race-dashboard] Job ${key} turned ${on ? 'on' : 'off'} by ${req.session.username}`);
  res.json({ ok: true, key, on });
});

// --- Feed API key (26 Dec 2026, per Dinesh) --------------------------------
// Master admin only. The key is never sent back (only its length) and never
// logged. Saving first asks the feed whether it accepts the key: a refused
// key (HTTP 401) is not saved; if the feed doesn't answer in time the key is
// saved with a note, because it may still be right.
function feedKeyInfo(req) {
  const key = feedApiKey();
  return {
    canEdit: isMasterAdmin(req), source: feedKeySource(), length: key ? key.length : 0,
    by: feedKeySaved && !FEED_API_KEY_ENV ? feedKeySaved.by : null, at: feedKeySaved && !FEED_API_KEY_ENV ? feedKeySaved.at : null,
  };
}
function dropFeedCaches() {
  for (const k of [...memoCache.keys()]) if (k.startsWith('feed-speedmap|') || k.startsWith('feed-scratchings|')) memoCache.delete(k);
  healthCache = null;
}
async function testFeedKey(key) {
  try {
    const url = `${FEED_BASE_URL}/getScratchingsGrey/${todayStr()}?apiKey=${encodeURIComponent(key)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(60 * 1000) });
    try { await res.body.cancel(); } catch (err) { /* already closed */ }
    if (res.status === 401) return 'refused';
    return res.ok ? 'accepted' : 'unclear';
  } catch (err) {
    return 'no-answer';
  }
}
app.get('/api/admin/feed-key', requirePermission('health'), (req, res) => {
  res.json(feedKeyInfo(req));
});
app.post('/api/admin/feed-key', requireWork, async (req, res) => {
  if (!isMasterAdmin(req)) return res.status(403).json({ error: 'Only the master admin can set the feed API key' });
  if (FEED_API_KEY_ENV) return res.status(409).json({ error: 'The key is set in the server settings (FEED_API_KEY), which wins over a saved one. Change it there.' });
  const key = cleanFeedKey(req.body && req.body.key);
  if (!/^\S{8,200}$/.test(key)) return res.status(400).json({ error: 'That does not look like a key (8 to 200 characters, no spaces).' });
  const result = await testFeedKey(key);
  if (result === 'refused') return res.status(422).json({ error: 'The feed refused this key (HTTP 401), so it was not saved. Check that it is copied completely.' });
  try {
    const tmp = `${FEED_KEY_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ key, by: req.session.username, at: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, FEED_KEY_PATH);
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  feedKeySaved = { key, by: req.session.username, at: new Date().toISOString() };
  dropFeedCaches();
  logActivity(req, 'feed-key-set', { detail: `Feed API key saved (${key.length} characters)` });
  console.log(`[race-dashboard] Feed API key saved by ${req.session.username} (${key.length} characters)`);
  res.json({ ...feedKeyInfo(req), check: result });
});
// --- Trader feed admin (29 Dec 2026): master admin makes the secret, everyone with
// the Health permission sees what arrived. The secret is returned once, when made.
// Trader feed compare page (30 Dec 2026, per Dinesh): what the Trader pushed vs our own data.
app.get('/trader-feed', requirePermission('health'), (req, res) => {
  res.send(renderTraderFeedPage({ username: req.session.username, access: accessOf(req) }));
});
function traderCompareDate(q) {
  const d = String(q || '').trim() || todayStr();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  return d;
}
app.get('/api/admin/trader-compare', requirePermission('health'), async (req, res) => {
  const date = traderCompareDate(req.query.date);
  if (!date) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  try {
    const docs = await cached(`trader-compare-docs|${date}`, 30 * 1000, 2 * 60 * 1000, async () => (await getClient()).db().collection('races')
      .find({ rDate: date, isHidden: { $ne: true }, isTrail: false })
      .project({ meetingId: 1, rCourse: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1, rNo: 1, rDate: 1, rStatus: 1, isAbandoned: 1, resultString: 1, rScheduleTimeUTC: 1, rScheduleTime: 1, 'runners.tabNo': 1, 'runners.isScratched': 1 })
      .toArray());
    const msgs = traderFeed.races(date);
    const links = new Map(traderLinks.links().map((l) => [l.key, l]));
    const out = traderCompare.compareDay(msgs, docs, { links, ignores: traderLinks.ignores() });
    res.json({ date, generatedAt: new Date().toISOString(), ourRaces: docs.length, canEdit: Boolean(accessOf(req).work), links: traderLinks.links(), ...out });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// The latest raw messages the Trader sent for one race (the "View" button on the page).
app.get('/api/admin/trader-compare/race', requirePermission('health'), async (req, res) => {
  const guid = String(req.query.guid || '');
  const date = traderCompareDate(req.query.date);
  if (!guid || !date) return res.status(400).json({ error: 'guid and date (YYYY-MM-DD) are needed' });
  const msgs = traderFeed.races(date).get(guid);
  if (!msgs) return res.status(404).json({ error: 'Nothing received for this race' });
  let ours = null;
  const raceId = String(req.query.raceId || '').slice(0, 100);
  if (raceId) {
    try {
      // Everything we hold for the race, without the heavy per-runner statistics.
      ours = await (await getClient()).db().collection('races').findOne({ _id: raceId }, { projection: {
        'runners.performanceStats': 0, 'runners.sectionalTimes': 0, 'runners.spotlight': 0, 'runners.comment': 0, 'runners.notes': 0,
        'runners.silkURL': 0, 'runners.colors': 0, 'runners.form': 0, 'runners.frozenFields': 0 } });
    } catch (err) { return res.status(500).json({ error: err.message }); }
  }
  res.json({ guid, messages: msgs, ours });
});
// What a person decided (31 Dec 2026): "this Trader meeting is that meeting of ours" and "ignore this".
// Both are kept in a small file; nothing is written to the database.
async function traderTarget(date, guid) {
  const msgs = traderFeed.races(date).get(guid);
  if (!msgs) return null;
  const any = msgs.PRICE || msgs.STATUS || msgs.RESULT || msgs.CONDITIONS;
  const p = (any && any.payload) || {};
  const g = require('./trader-feed').parseGuid(guid);
  const course = String(p.Course || (g && g.course) || '');
  return { course, country: String(p.Country || ''), disc: String(p.Discipline || ''), key: traderCompare.linkKey(course, p.Country, p.Discipline) };
}
app.post('/api/admin/trader-compare/link', requirePermission('health'), requireWork, async (req, res) => {
  const date = traderCompareDate(req.body && req.body.date);
  const guid = String((req.body && req.body.guid) || '');
  const meetingId = String((req.body && req.body.meetingId) || '').trim().slice(0, 100);
  if (!date || !guid || !meetingId) return res.status(400).json({ error: 'date, guid and meetingId are needed' });
  try {
    const t = await traderTarget(date, guid);
    if (!t) return res.status(404).json({ error: 'Nothing received for this race' });
    const col = (await getClient()).db().collection('races');
    const proj = { projection: { meetingId: 1, rCourse: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1 } };
    const doc = await col.findOne({ meetingId, rDate: date }, proj) || await col.findOne({ meetingId }, proj);
    if (!doc) return res.status(404).json({ error: 'No meeting with this ID in our data' });
    const entry = {
      key: t.key, traderCourse: t.course, country: t.country, disc: t.disc,
      ourName: doc.rCourseDisplayName || doc.rCourse, ourCountry: doc.rCountry || '', ourDisc: doc.rDiscipline || '', meetingId,
      by: req.session.username, at: new Date().toISOString(),
    };
    traderLinks.setLink(entry);
    logActivity(req, 'trader-link', { detail: `Trader meeting ${t.course} (${t.country} ${t.disc}) linked to our ${entry.ourName} (${meetingId})` });
    res.json({ ok: true, link: entry });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.delete('/api/admin/trader-compare/link', requirePermission('health'), requireWork, (req, res) => {
  const key = String((req.body && req.body.key) || req.query.key || '').slice(0, 200);
  if (!key) return res.status(400).json({ error: 'key is needed' });
  const gone = traderLinks.removeLink(key);
  if (gone) logActivity(req, 'trader-unlink', { detail: `Trader meeting link removed (${key})` });
  res.json({ ok: true, removed: gone });
});
app.post('/api/admin/trader-compare/ignore', requirePermission('health'), requireWork, async (req, res) => {
  const date = traderCompareDate(req.body && req.body.date);
  const guid = String((req.body && req.body.guid) || '');
  const type = (req.body && req.body.type) === 'race' ? 'race' : 'meeting';
  const sig = String((req.body && req.body.sig) || '').slice(0, 2000);
  if (!date || !guid) return res.status(400).json({ error: 'date and guid are needed' });
  if (type === 'race' && !sig) return res.status(400).json({ error: 'sig is needed to ignore one race' });
  try {
    const t = await traderTarget(date, guid);
    if (!t) return res.status(404).json({ error: 'Nothing received for this race' });
    const entry = type === 'meeting'
      ? { id: 'm|' + t.key, type, key: t.key, name: t.course, country: t.country, disc: t.disc }
      : { id: 'r|' + guid, type, guid, date, sig, name: t.course };
    entry.by = req.session.username; entry.at = new Date().toISOString();
    traderLinks.setIgnore(entry);
    logActivity(req, 'trader-ignore', { detail: type === 'meeting' ? `Trader meeting ${t.course} (${t.country} ${t.disc}) ignored` : `Trader race ${guid} difference ignored` });
    res.json({ ok: true, ignore: entry });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.delete('/api/admin/trader-compare/ignore', requirePermission('health'), requireWork, (req, res) => {
  const id = String((req.body && req.body.id) || req.query.id || '').slice(0, 300);
  if (!id) return res.status(400).json({ error: 'id is needed' });
  const gone = traderLinks.removeIgnore(id);
  if (gone) logActivity(req, 'trader-unignore', { detail: `Trader ignore removed (${id})` });
  res.json({ ok: true, removed: gone });
});
app.get('/api/admin/trader-feed', requirePermission('health'), (req, res) => {
  res.json({ canEdit: isMasterAdmin(req), secret: traderFeed.secretInfo(), received: traderFeed.overall(), lastTest: traderFeed.testInfo() });
});
app.post('/api/admin/trader-feed/secret', requireWork, (req, res) => {
  if (!isMasterAdmin(req)) return res.status(403).json({ error: 'Only the master admin can make the trader feed secret' });
  let secret;
  try { secret = traderFeed.generateSecret(req.session.username); } catch (err) {
    return res.status(err.code === 'ENV' ? 409 : 500).json({ error: err.message });
  }
  healthCache = null;
  logActivity(req, 'trader-feed-secret', { detail: 'Trader feed secret created (the old one stops working)' });
  console.log(`[race-dashboard] Trader feed secret created by ${req.session.username}`);
  res.set('Cache-Control', 'no-store');
  res.json({ secret, info: traderFeed.secretInfo() });
});
app.delete('/api/admin/feed-key', requireWork, (req, res) => {
  if (!isMasterAdmin(req)) return res.status(403).json({ error: 'Only the master admin can remove the feed API key' });
  try { fs.unlinkSync(FEED_KEY_PATH); } catch (err) { if (err.code !== 'ENOENT') return res.status(500).json({ error: `Could not remove: ${err.message}` }); }
  feedKeySaved = null;
  dropFeedCaches();
  logActivity(req, 'feed-key-removed', { detail: 'Saved feed API key removed' });
  res.json(feedKeyInfo(req));
});

// --- Official sites (8 Dec 2026, per Dinesh) -------------------------------
// The official racing site per country and code (official-sites.js), listed
// on System Health. Each enabled address is opened once every
// OFFICIAL_EVERY_MS -- one plain GET, one at a time, OFFICIAL_GAP_MS apart --
// to see it can be reached. A site that answers "blocked" (401 / 403 / 406 / 429,
// or a bot-check page) is left alone for OFFICIAL_BLOCK_PAUSE_MS; we never
// try to get past a bot check. The master admin can turn any address off
// (and the whole job off with its switch); the ones that couldn't be checked
// start off (OFFICIAL_DEFAULT_OFF). Nothing is read from a page, only whether
// it answers. Reading race data is added only where a site's terms allow it.
const OFFICIAL_STATE_PATH = path.join(ACTIVITY_LOG_DIR, 'official-sites-state.json');
// The LeTROT and France Galop data checks were taken out on 14 Dec 2026 (per
// Dinesh: "Code-la irundhu eduththudunga"): their terms of use don't allow
// professional use / extraction without written permission. What they had
// saved goes too.
try { fs.unlinkSync(path.join(ACTIVITY_LOG_DIR, 'official-races-state.json')); } catch (err) { /* not there */ }
// 3 times in 24 h (14 Dec 2026, per Dinesh: "24h ku 3 times check pannunga").
const OFFICIAL_EVERY_MS = 8 * 60 * 60 * 1000;
const OFFICIAL_GAP_MS = 3 * 1000;
const OFFICIAL_TIMEOUT_MS = 20 * 1000;
const OFFICIAL_BLOCK_PAUSE_MS = 6 * 60 * 60 * 1000;
const OFFICIAL_CHALLENGE_RE = /cf-chl|challenge-platform|just a moment\.\.\.|attention required|_incapsula_resource|are you a robot|verify you are human|<title>\s*verifying|request unsuccessful|access denied/i;
let officialState = { byUrl: {}, off: {}, on: {}, lastRunAt: null };
try {
  if (fs.existsSync(OFFICIAL_STATE_PATH)) officialState = { ...officialState, ...JSON.parse(fs.readFileSync(OFFICIAL_STATE_PATH, 'utf8')) };
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${OFFICIAL_STATE_PATH}: ${err.message}`);
}
let officialRunning = false;
// Off by the master admin, or off from the start (OFFICIAL_DEFAULT_OFF) until the master admin turns it on.
const siteIsOff = (url) => Boolean(officialState.off[url]) || (OFFICIAL_DEFAULT_OFF.has(url) && !(officialState.on && officialState.on[url]));
function saveOfficialState() {
  try { fs.writeFileSync(OFFICIAL_STATE_PATH, JSON.stringify(officialState), 'utf8'); } catch (err) { /* in memory still works */ }
}
async function checkOfficialSite(url) {
  const startedAt = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), OFFICIAL_TIMEOUT_MS);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RaceDayDashboard/1.0)', Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
    const body = (await res.text()).slice(0, 300000);
    const ms = Date.now() - startedAt;
    const title = ((body.match(/<title[^>]*>([^<]{1,160})/i) || [])[1] || '').replace(/\s+/g, ' ').trim();
    // A bot check is a short page; a normal page can mention "captcha" in a form.
    const challenge = body.length < 40000 && OFFICIAL_CHALLENGE_RE.test(body);
    // 406: a firewall turning automated requests away (Racing Post racecards, 14 Dec 2026).
    if ([401, 403, 406, 429].includes(res.status) || challenge) {
      return { status: 'blocked', httpStatus: res.status, ms, title, error: challenge ? 'Bot check page' : `HTTP ${res.status}`, blockedUntil: Date.now() + OFFICIAL_BLOCK_PAUSE_MS };
    }
    if (!res.ok) return { status: 'error', httpStatus: res.status, ms, title, error: `HTTP ${res.status}` };
    return { status: 'ok', httpStatus: res.status, ms, title, finalUrl: res.url !== url ? res.url : undefined };
  } catch (err) {
    const why = err.name === 'AbortError' ? `No answer in ${OFFICIAL_TIMEOUT_MS / 1000} s` : ((err.cause && (err.cause.code || err.cause.message)) || err.message);
    return { status: 'error', ms: Date.now() - startedAt, error: why };
  } finally {
    clearTimeout(timer);
  }
}
async function runOfficialSitesCheck(only) {
  if (officialRunning || !jobOn('official-sites')) return;
  officialRunning = true;
  try {
    const urls = only ? [only] : siteUrls();
    let first = true;
    for (const url of urls) {
      if (siteIsOff(url)) continue;
      const prev = officialState.byUrl[url];
      if (!only && prev && prev.blockedUntil && prev.blockedUntil > Date.now()) continue;
      if (!first) await new Promise((r) => setTimeout(r, OFFICIAL_GAP_MS));
      first = false;
      const result = await checkOfficialSite(url);
      officialState.byUrl[url] = { ...result, at: new Date().toISOString() };
    }
    if (!only) officialState.lastRunAt = new Date().toISOString();
    saveOfficialState();
  } finally {
    officialRunning = false;
  }
}
setTimeout(() => {
  runOfficialSitesCheck().catch((err) => console.warn(`[race-dashboard] WARNING: official sites check failed: ${err.message}`));
  setInterval(() => runOfficialSitesCheck().catch((err) => console.warn(`[race-dashboard] WARNING: official sites check failed: ${err.message}`)), OFFICIAL_EVERY_MS);
}, 3 * 60 * 1000);
function officialSummary() {
  const urls = siteUrls();
  const on = urls.filter((u) => !siteIsOff(u));
  const st = (u) => (officialState.byUrl[u] || {}).status;
  return { total: urls.length, on: on.length, ok: on.filter((u) => st(u) === 'ok').length, blocked: on.filter((u) => st(u) === 'blocked').length, error: on.filter((u) => st(u) === 'error').length };
}

app.get('/api/admin/official-sites', requirePermission('health'), async (req, res) => {
  try {
    // How many of today's meetings each country + code has here.
    const meetingsToday = {};
    try {
      const docs = await fetchRaceDocs(todayStr(), false);
      const seen = new Set();
      for (const d of docs) {
        const k = `${d.rDiscipline}|${d.rCountry}`;
        const mk = `${k}|${d.meetingId || d.rCourseDisplayName}`;
        if (seen.has(mk)) continue;
        seen.add(mk);
        meetingsToday[k] = (meetingsToday[k] || 0) + 1;
      }
    } catch (err) { /* the list still shows */ }
    const byUrl = {};
    OFFICIAL_SITES.forEach((s) => { (byUrl[s.url] = byUrl[s.url] || []).push(`${s.countryName} ${s.discipline}`); });
    res.json({
      sites: OFFICIAL_SITES.map((s) => ({
        ...s, check: officialState.byUrl[s.url] || null, off: siteIsOff(s.url),
        offBy: officialState.off[s.url] ? officialState.off[s.url].by : null,
        offFromStart: siteIsOff(s.url) && !officialState.off[s.url],
        meetingsToday: meetingsToday[`${s.discipline}|${s.country}`] || 0,
        sharedWith: byUrl[s.url].filter((x) => x !== `${s.countryName} ${s.discipline}`),
      })),
      noSite: OFFICIAL_NO_SITE, summary: officialSummary(), lastRunAt: officialState.lastRunAt, running: officialRunning, today: todayStr(),
      jobOn: jobOn('official-sites'), canSwitch: isMasterAdmin(req),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One address off / on (master admin, like the job switches). Turned on, it's checked straight away.
app.post('/api/admin/official-sites/switch', requireWork, (req, res) => {
  if (!isMasterAdmin(req)) return res.status(403).json({ error: 'Only the master admin can turn a site on or off' });
  const url = String((req.body && req.body.url) || '');
  if (!siteUrls().includes(url)) return res.status(404).json({ error: 'No such site' });
  const on = Boolean(req.body && req.body.on);
  if (on) {
    delete officialState.off[url];
    officialState.on = { ...(officialState.on || {}), [url]: { by: req.session.username, at: new Date().toISOString() } };
    if (officialState.byUrl[url]) delete officialState.byUrl[url].blockedUntil;
  } else {
    if (officialState.on) delete officialState.on[url];
    officialState.off[url] = { by: req.session.username, at: new Date().toISOString() };
  }
  saveOfficialState();
  logActivity(req, on ? 'site-on' : 'site-off', { detail: url });
  if (on) runOfficialSitesCheck(url).catch(() => {});
  res.json({ ok: true, url, on });
});

app.get('/api/admin/overview', requirePermission('activity'), (req, res) => {
  try {
    res.json({ me: findUser(req.session.username).username, canManage: isAdmin(req), users: adminUserList(), entries: readRecentActivity() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function validPassword(p) {
  return typeof p === 'string' && p.length >= MIN_PASSWORD_LENGTH && p.length <= 200;
}

// Every change starts from the list as it is right now and is saved before
// replying, so the admin page never shows a change that didn't stick.
function changeUsers(req, res, action, detail, mutate) {
  refreshAuthConfig();
  const config = { sessionSecret: authConfig.sessionSecret, users: authConfig.users.map((u) => ({ ...u })) };
  const problem = mutate(config);
  if (problem) return res.status(400).json({ error: problem });
  try {
    saveUsers(config);
  } catch (err) {
    logSystem(`Could not save users to ${AUTH_USERS_PATH} (${err.code || 'error'}): ${err.message}`);
    return res.status(500).json({ error: `The server could not save the change (${err.code || err.message}).` });
  }
  logActivity(req, action, { detail });
  res.json({ ok: true, users: adminUserList() });
}

app.post('/api/admin/users', requireAdmin, (req, res) => {
  const username = String((req.body && req.body.username) || '').trim();
  const { password, role } = req.body || {};
  const permissions = cleanPermissions(req.body && req.body.permissions);
  const email = cleanEmail(req.body && req.body.email);
  const type = req.body && req.body.type;
  const accessText = role === 'admin' ? 'admin' : `${type === 'work' ? 'user' : 'view'}: ${permissions.join(', ') || 'dashboard only'}`;
  changeUsers(req, res, 'admin-add-user', `${username} (${accessText})`, (config) => {
    if (!USERNAME_RE.test(username)) return 'Username must be 2-40 characters: letters, numbers, dot, dash or underscore.';
    if (findUserIndex(config, username) !== -1) return `"${username}" already exists.`;
    if (!validPassword(password)) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
    if (email === null) return 'That email address does not look right.';
    if (role !== 'admin' && !USER_TYPES.includes(type)) return 'Pick User or View for this user.';
    const user = {
      username, passwordHash: bcrypt.hashSync(password, 10), role: role === 'admin' ? 'admin' : 'user', permissions, email, createdAt: new Date().toISOString(),
    };
    if (role !== 'admin') user.type = type;
    config.users.push(user);
    return null;
  });
});

app.post('/api/admin/users/:username/email', requireAdmin, (req, res) => {
  const email = cleanEmail(req.body && req.body.email);
  changeUsers(req, res, 'admin-change-email', `${req.params.username}: ${email || '(none)'}`, (config) => {
    const idx = findUserIndex(config, req.params.username);
    if (idx === -1) return 'No such user.';
    if (email === null) return 'That email address does not look right.';
    if (email && config.users.some((u, i) => i !== idx && String(u.email || '').toLowerCase() === email)) return `${email} is already used by another user.`;
    config.users[idx].email = email;
    return null;
  });
});

app.post('/api/admin/users/:username/permissions', requireAdmin, (req, res) => {
  const permissions = cleanPermissions(req.body && req.body.permissions);
  const type = req.body && req.body.type;
  changeUsers(req, res, 'admin-change-access', `${req.params.username}: ${type === 'work' ? 'user' : type === 'view' ? 'view' : ''} ${permissions.join(', ') || 'dashboard only'}`.trim(), (config) => {
    const idx = findUserIndex(config, req.params.username);
    if (idx === -1) return 'No such user.';
    if (config.users[idx].role === 'admin') return 'Admins already have every section.';
    if (type !== undefined && !USER_TYPES.includes(type)) return 'Pick User or View for this user.';
    config.users[idx].permissions = permissions;
    if (type) config.users[idx].type = type;
    return null;
  });
});

app.post('/api/admin/users/:username/password', requireAdmin, (req, res) => {
  const { password } = req.body || {};
  changeUsers(req, res, 'admin-reset-password', req.params.username, (config) => {
    const idx = findUserIndex(config, req.params.username);
    if (idx === -1) return 'No such user.';
    if (!validPassword(password)) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
    const user = config.users[idx];
    user.passwordHash = bcrypt.hashSync(password, 10);
    user.sessionVersion = (user.sessionVersion || 0) + 1;
    // An admin resetting their own password stays logged in here.
    if (findUserIndex(config, req.session.username) === idx) req.session.sessionVersion = user.sessionVersion;
    return null;
  });
});

app.post('/api/admin/users/:username/role', requireAdmin, (req, res) => {
  const role = req.body && req.body.role === 'admin' ? 'admin' : 'user';
  changeUsers(req, res, 'admin-change-role', `${req.params.username} -> ${role}`, (config) => {
    const idx = findUserIndex(config, req.params.username);
    if (idx === -1) return 'No such user.';
    if (findUserIndex(config, req.session.username) === idx) return 'You cannot change your own role.';
    config.users[idx].role = role;
    // An admin taken back to a normal login stays a User (can still make changes).
    if (role === 'user' && !USER_TYPES.includes(config.users[idx].type)) config.users[idx].type = 'work';
    return null;
  });
});

app.delete('/api/admin/users/:username', requireAdmin, (req, res) => {
  changeUsers(req, res, 'admin-delete-user', req.params.username, (config) => {
    const idx = findUserIndex(config, req.params.username);
    if (idx === -1) return 'No such user.';
    if (findUserIndex(config, req.session.username) === idx) return 'You cannot delete your own account.';
    config.users.splice(idx, 1);
    return null;
  });
});

app.get('/login', (req, res) => {
  if (req.session && req.session.loggedIn && findUser(req.session.username)) return res.redirect('/');
  let error = null;
  if (req.query.error === '1') error = 'Incorrect username or password.';
  else if (req.query.error === 'noconfig') error = 'Login is not set up on this server yet. Ask the admin to run "node setup-auth.js".';
  res.send(renderLoginPage({ error }));
});

// Compared against when the username doesn't exist, so a wrong username
// takes as long as a wrong password and doesn't reveal which users exist.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

app.post('/login', (req, res) => {
  refreshAuthConfig();
  if (!authConfig) return res.redirect('/login?error=noconfig');
  const { username, password } = req.body || {};
  const user = findUser(username);
  const passwordOk = typeof password === 'string'
    && bcrypt.compareSync(password, user ? user.passwordHash : DUMMY_PASSWORD_HASH);
  if (!user || !passwordOk) {
    logActivity(req, 'login-failed', { attemptedUser: typeof username === 'string' ? username.slice(0, 100) : null });
    return res.redirect('/login?error=1');
  }
  // New session id on login, so a session id handed out before login can't
  // be reused to ride on this user's login.
  const returnTo = typeof req.session.returnTo === 'string' && /^\/race\/[A-Za-z0-9/_-]+$/.test(req.session.returnTo) ? req.session.returnTo : '/';
  req.session.regenerate((err) => {
    if (err) return res.redirect('/login?error=1');
    req.session.loggedIn = true;
    req.session.username = user.username;
    req.session.sessionVersion = user.sessionVersion || 0;
    // "Keep me signed in on this device" (Oct 2026, for the installed app):
    // a 30-day cookie instead of one that ends with the browser.
    if (req.body && req.body.remember === 'on') req.session.cookie.maxAge = 30 * 24 * 60 * 60 * 1000;
    logActivity(req, 'login', {});
    res.redirect(returnTo);
  });
});

app.get('/logout', (req, res) => {
  if (!req.session) return res.redirect('/login');
  if (req.session.loggedIn) logActivity(req, 'logout', {});
  req.session.destroy(() => res.redirect('/login'));
});

// Keeps today's dashboard data warm while anyone has used the dashboard in
// the last 30 minutes, so a visitor never waits on a cold load.
let lastDashboardUseAt = 0;
function keepTodayWarm() {
  if (Date.now() - lastDashboardUseAt > 30 * 60 * 1000) return;
  fetchRaceDocs(todayStr(), false).catch((err) => console.warn(`[race-dashboard] WARNING: warm-up failed: ${err.message}`));
}

async function sendDashboard(req, res, { dateStr, includeTrials, discipline, initialRaceId }) {
  lastDashboardUseAt = Date.now();
  try {
    const docs = await fetchRaceDocs(dateStr, includeTrials);
    const schedule = buildSchedule(docs, dateStr);
    logActivity(req, 'view-dashboard', { detail: dateStr }, { key: dateStr, ms: 30 * 60 * 1000 });
    res.send(renderHtml(dateStr, schedule, {
      includeTrials, discipline, initialRaceId, username: req.session.username, access: accessOf(req),
      lastScrapeSeenAt: tracker.lastScrapeSeenAt, lastChangeCheckAt: tracker.lastCheckAt, serverStartedAt: SERVER_STARTED_AT.toISOString(),
    }));
  } catch (err) {
    res.status(500).send(`<h1>Error loading dashboard</h1><pre>${escapeHtml(err.message)}</pre>`);
  }
}

app.get('/', (req, res) => sendDashboard(req, res, parseRequestOptions(req)));

// Readable race links: /race/thoroughbred/australia/kalgoorlie/2026-10-01/R1
// (1 Oct 2026, per Dinesh). Matched against that date's races by race
// number + discipline, then by the same slug rules raceView.js uses to
// build the link, and shown as the full-screen race view.
const DISCIPLINE_BY_SLUG = Object.fromEntries(Object.entries(DISCIPLINE_SLUGS).map(([code, slug]) => [slug, code]));
app.get('/race/:discipline/:country/:meeting/:date/:raceNo', async (req, res) => {
  const { country, meeting, date } = req.params;
  const discipline = DISCIPLINE_BY_SLUG[String(req.params.discipline).toLowerCase()];
  const raceNoMatch = /^r?(\d{1,2})$/i.exec(req.params.raceNo);
  if (!discipline || !raceNoMatch || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(404).send(renderRaceNotFound(req.originalUrl));
  try {
    const candidates = await (await getClient()).db().collection('races')
      .find({ rDate: date, rNo: Number(raceNoMatch[1]), rDiscipline: discipline, isHidden: { $ne: true } })
      .project({ _id: 1, rCourseDisplayName: 1, rCountry: 1, isTrail: 1 })
      .toArray();
    const race = candidates.find((r) => slugify(r.rCourseDisplayName) === String(meeting).toLowerCase() && countrySlug(r.rCountry) === String(country).toLowerCase());
    if (!race) return res.status(404).send(renderRaceNotFound(req.originalUrl));
    return sendDashboard(req, res, { dateStr: date, includeTrials: Boolean(race.isTrail), discipline, initialRaceId: race._id });
  } catch (err) {
    return res.status(500).send(`<h1>Error loading race</h1><pre>${escapeHtml(err.message)}</pre>`);
  }
});

function renderRaceNotFound(url) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Race not found</title>` +
    `<link rel="stylesheet" href="/styles.css"></head><body><main class="adm-denied"><h1>Race not found</h1>` +
    `<p>No race matches <code>${escapeHtml(url)}</code>. The meeting name, country, date or race number may be different.</p>` +
    `<p><a class="logout-link" href="/">Back to the dashboard</a></p></main></body></html>`;
}

app.get('/api/race/:id', async (req, res) => {
  try {
    const doc = await fetchRaceById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Race not found' });
    logActivity(req, 'view-race', { detail: `${doc.rCourseDisplayName || doc.rCourse} R${doc.rNo} (${doc.rCountry}) ${doc.rDate}` }, { key: req.params.id, ms: 10 * 60 * 1000 });
    // canIgnoreRunnerCheck: the popup's runner check Ignore buttons, for
    // users with the Missing Data section (same as its Ignore endpoint).
    // commentFacts: users with the Comment Checks page (28 Oct 2026);
    // weightChecks: master admin only (28 Oct 2026).
    res.json({
      ...buildRaceDetail(doc), canIgnoreRunnerCheck: Boolean(accessOf(req).missing),
      // key: for the popup's Ignore (28 Oct 2026); canIgnoreComment: a User login.
      // Not those whose kind of issue has an open ticket (30 Oct 2026).
      commentFacts: accessOf(req).commentChecks && (await refreshCommentTypeTickets())
        ? (doc.commentFacts || []).map((f) => ({ ...f, key: commentFactKey(doc._id, f) })).filter((f) => !commentFactIgnores[f.key] && !commentFactCovered(f)) : [],
      canIgnoreComment: Boolean(accessOf(req).commentChecks && accessOf(req).work),
      weightChecks: isMasterAdmin(req) ? (doc.weightChecks || []) : [],
    });
    prefetchMeetingRaces(doc);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// After one race is opened, the other races at the same meeting are loaded
// in the background, so moving R1 -> R2 -> R3 in the popup doesn't wait.
// Uses the day's race list already in memory; does nothing if it isn't.
function prefetchMeetingRaces(doc) {
  for (const trials of [false, true]) {
    const entry = memoCache.get(`docs|${doc.rDate}|${trials}`);
    if (!entry || entry.at === undefined) continue;
    entry.value
      .filter((d) => d.meetingId === doc.meetingId && d._id !== doc._id)
      .forEach((d) => { fetchRaceById(d._id).catch(() => {}); });
    return;
  }
}

// Global search across Meetings/Races/Runners/Jockeys/Trainers, scoped to
// one date -- see fetchSearchResults above for the matching rules.
app.get('/api/search', async (req, res) => {
  try {
    const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayStr();
    const results = await fetchSearchResults(dateStr, req.query.q);
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// "Upcoming Races" ticker data -- see fetchUpcomingRaces above.
app.get('/api/upcoming', async (req, res) => {
  try {
    const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayStr();
    const races = await fetchUpcomingRaces(dateStr);
    res.json({ races });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A horse's races still to come (12 Nov 2026, per Dinesh: "Horse profile
// open pannadu anda horse upcoming races DB-la irunda, ada add pannunga").
// runnerId is the horse's own id, the same in every race it runs (checked
// 12 Nov 2026 against Dream Shadow and Midnight Special), so this is the
// races from yesterday on (an overseas date can be a day behind ours) with
// that runner, not resulted, not abandoned, not started more than 10 min
// ago, and not the race the profile was opened from (?exclude=). The rDate
// index keeps the scan to the coming days.
app.get('/api/runner/:runnerId/upcoming', async (req, res) => {
  try {
    const runnerId = String(req.params.runnerId || '');
    if (!/^[0-9a-f-]{8,64}$/i.test(runnerId)) return res.status(400).json({ error: 'Bad runner id' });
    const exclude = String(req.query.exclude || '');
    const docs = await cached(`runner-upcoming|${runnerId}`, 60 * 1000, 5 * 60 * 1000, async () => (await getClient()).db().collection('races')
      .find({ rDate: { $gte: shiftDate(todayStr(), -1) }, isHidden: { $ne: true }, 'runners.runnerId': runnerId })
      .project({
        rDate: 1, rNo: 1, rName: 1, rDisplayName: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1, rScheduleTime: 1, rScheduleTimeUTC: 1,
        rDistance: 1, rClass: 1, resultString: 1, isAbandoned: 1, isTrail: 1, 'runners.$': 1,
      })
      .sort({ rDate: 1, rScheduleTimeUTC: 1 })
      .limit(20)
      .toArray());
    const nowMs = Date.now();
    const races = docs
      .filter((d) => d._id !== exclude && !d.resultString && !d.isAbandoned && !(utcMs(d.rScheduleTimeUTC) < nowMs - 10 * 60 * 1000))
      .map((d) => {
        const r = (d.runners || [])[0] || {};
        return {
          id: d._id, date: d.rDate, time: String(d.rScheduleTime || '').slice(11, 16) || null,
          meeting: d.rCourseDisplayName, country: d.rCountry, rNo: d.rNo, name: d.rName || d.rDisplayName || '',
          distance: d.rDistance || null, raceClass: d.rClass || null, trial: Boolean(d.isTrail),
          tab: r.tabNo != null ? r.tabNo : null, barrier: r.bp || null, jockey: r.jockey || null, scratched: Boolean(r.isScratched),
          url: raceUrl({ discipline: d.rDiscipline, country: d.rCountry, meeting: d.rCourseDisplayName, date: d.rDate, rNo: d.rNo }),
        };
      });
    res.json({ races });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The races in our DB a horse ran on given dates (13 Nov 2026, per Dinesh:
// "anda race a click panna appo da anda race open aaganum") -- a past race on
// the runner profile opens that race. ?dates=YYYY-MM-DD,... (up to 20); the
// rDate index keeps it to those days. date -> { url, rNo, name }.
app.get('/api/runner/:runnerId/races', async (req, res) => {
  try {
    const runnerId = String(req.params.runnerId || '');
    if (!/^[0-9a-f-]{8,64}$/i.test(runnerId)) return res.status(400).json({ error: 'Bad runner id' });
    const dates = [...new Set(String(req.query.dates || '').split(',').filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].slice(0, 20);
    if (!dates.length) return res.json({ races: {} });
    const docs = await cached(`runner-races|${runnerId}|${dates.join(',')}`, 5 * 60 * 1000, 30 * 60 * 1000, async () => (await getClient()).db().collection('races')
      .find({ rDate: { $in: dates }, 'runners.runnerId': runnerId })
      .project({ rDate: 1, rNo: 1, rName: 1, rDisplayName: 1, rCourseDisplayName: 1, rCountry: 1, rDiscipline: 1, isHidden: 1, isTrail: 1 })
      .toArray());
    const races = {};
    for (const d of docs.sort((a, b) => (a.isHidden ? 1 : 0) - (b.isHidden ? 1 : 0))) {
      if (races[d.rDate]) continue;
      races[d.rDate] = {
        url: raceUrl({ discipline: d.rDiscipline, country: d.rCountry, meeting: d.rCourseDisplayName, date: d.rDate, rNo: d.rNo }),
        rNo: d.rNo, name: d.rName || d.rDisplayName || '', meeting: d.rCourseDisplayName, trial: Boolean(d.isTrail),
      };
    }
    res.json({ races });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Raw source documents for a race -- "Race Card" (the `racecards` documents,
// one per Style/Client variant) and "Data Dump" (the `datadumps` collection,
// a separate, richer per-runner feed with narrative last-run comments) --
// added 10 Sep 2026, per Dinesh: a debug/verify view showing exactly what's
// upstream, unprocessed, for the race a popup is open on. Requires login,
// unlike the read-only /api/race/:id above, since this exposes the full raw
// documents (not just the fields the dashboard already surfaces).
app.get('/api/race/:id/raw/:kind', async (req, res) => {
  const { id, kind } = req.params;
  const collectionByKind = { racecards: 'racecards', datadump: 'datadumps' };
  const collectionName = collectionByKind[kind];
  if (!collectionName) return res.status(400).json({ error: 'Unknown kind -- expected "racecards" or "datadump"' });
  try {
    const client = await getClient();
    const docs = await client.db().collection(collectionName).find({ RaceId: id }).toArray();
    res.json({ docs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual override for a runner flagged "Missing form lines" -- used after
// someone has actually checked the real source (punters.com.au) and
// confirmed the runner genuinely has no past form (e.g. a first starter),
// so the dashboard stops flagging it. Gated behind login (unlike the mostly-
// open reads above) since it's a write, not a read. Keyed by runnerId, not
// per-race, since a horse's "no form yet" status doesn't depend on which
// race it's currently entered in.
app.post('/api/runner/:runnerId/form-ignore', requireWork, (req, res) => {
  const { runnerId } = req.params;
  const { ignored, horseName } = req.body || {};
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `No form lines: ${horseName || runnerId}` });
  if (ignored) {
    formLineIgnores[runnerId] = {
      horseName: horseName || null,
      ignoredAt: new Date().toISOString(),
      ignoredBy: req.session.username,
    };
  } else {
    delete formLineIgnores[runnerId];
  }
  try {
    saveFormLineIgnores();
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  res.json({ ok: true, ignored: Boolean(ignored) });
});

// Manual override for "Horse age issue" -- same pattern as form-ignore
// above, added 7 Sep 2026 per Dinesh: "Age checked no issue anda madhiri
// check mark poda podunga". Keyed by runnerId (a horse's age doesn't
// depend on which race it's entered in).
app.post('/api/runner/:runnerId/age-ignore', requireWork, (req, res) => {
  const { runnerId } = req.params;
  const { ignored, horseName } = req.body || {};
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `Age checked: ${horseName || runnerId}` });
  if (ignored) {
    ageIgnores[runnerId] = {
      horseName: horseName || null,
      ignoredAt: new Date().toISOString(),
      ignoredBy: req.session.username,
    };
  } else {
    delete ageIgnores[runnerId];
  }
  try {
    saveAgeIgnores();
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  res.json({ ok: true, ignored: Boolean(ignored) });
});

// Manual override for "Duplicate jockey" -- same pattern as age-ignore
// above, added 7 Sep 2026 per Dinesh: "Duplicate jockey checked with site
// podunga adau click panna checked podunga". Keyed by raceId + jockey name
// (not runnerId -- see dupJockeyIgnoreKey/applyDupJockeyIgnores), so one
// confirm clears every runner sharing that jockey in that race.
app.post('/api/race/:raceId/jockey-ignore', requireWork, (req, res) => {
  const { raceId } = req.params;
  const { ignored, jockey } = req.body || {};
  if (!jockey) return res.status(400).json({ error: 'Missing "jockey" in request body' });
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `Duplicate jockey checked: ${jockey}` });
  const key = dupJockeyIgnoreKey(raceId, jockey);
  if (ignored) {
    dupJockeyIgnores[key] = {
      jockey,
      ignoredAt: new Date().toISOString(),
      ignoredBy: req.session.username,
    };
  } else {
    delete dupJockeyIgnores[key];
  }
  try {
    saveDupJockeyIgnores();
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  res.json({ ok: true, ignored: Boolean(ignored) });
});

// Manual override for "Missing jockey" -- same pattern as jockey-ignore
// above, added 7 Sep 2026 per Dinesh: "Missing jockey / Duplicate jockey
// Idukku checked with Site button podunga, pottadu adu issue ignore
// aaganu". Keyed by raceId + runnerId (see missingJockeyIgnoreKey/
// applyMissingJockeyIgnores) -- unlike duplicate jockey, this is per
// RUNNER since it's not a shared-name group.
app.post('/api/race/:raceId/runner/:runnerId/missing-jockey-ignore', requireWork, (req, res) => {
  const { raceId, runnerId } = req.params;
  const { ignored, horseName } = req.body || {};
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `Missing jockey checked: ${horseName || runnerId}` });
  const key = missingJockeyIgnoreKey(raceId, runnerId);
  if (ignored) {
    missingJockeyIgnores[key] = {
      horseName: horseName || null,
      ignoredAt: new Date().toISOString(),
      ignoredBy: req.session.username,
    };
  } else {
    delete missingJockeyIgnores[key];
  }
  try {
    saveMissingJockeyIgnores();
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  res.json({ ok: true, ignored: Boolean(ignored) });
});

// Integrity check Ignore (26 Nov 2026): see applyIntegrityIgnores.
// Issue comments (8 Dec 2026, per Dinesh, approved draft): a short note on
// a race's issue -- "checked the official site, it's the same there, check
// again in a bit" -- so the next person sees someone already looked. Per
// race + issue code, with an optional "check again at". It doesn't change
// the issue, the grid flag or any alert (Ignore / Not at source yet do that).
// Kept in the data folder for ISSUE_COMMENT_KEEP_DAYS after the last comment.
const ISSUE_COMMENTS_PATH = process.env.ISSUE_COMMENTS_PATH || path.join(ACTIVITY_LOG_DIR, 'issue-comments.json');
const ISSUE_COMMENT_KEEP_DAYS = 7;
const ISSUE_COMMENT_RECHECK_MIN = [0, 10, 15, 30];
const ISSUE_COMMENT_SHOW = 3;
// "I checked" marks (14 Dec 2026, per Dinesh, approved draft): one click
// under an issue records who looked, when and what they found, so the next
// person sees "checked 3 times, last Kumar 10:16, still the same" on the
// grid cell and in the popup. Stored in the same thread as the comments
// (kind: 'check'); like comments they change nothing about the issue.
const ISSUE_CHECK_RESULTS = {
  same: 'Checked: still the same',
  fixed: 'Checked: fixed on the official site',
  told: 'Checked: told the data team',
};
const ISSUE_THREAD_KEEP = 30;
let issueComments = {};
try {
  if (fs.existsSync(ISSUE_COMMENTS_PATH)) issueComments = JSON.parse(fs.readFileSync(ISSUE_COMMENTS_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${ISSUE_COMMENTS_PATH}: ${err.message} -- starting with no issue comments`);
}
function saveIssueComments() {
  const cutoff = Date.now() - ISSUE_COMMENT_KEEP_DAYS * 86400000;
  for (const [k, v] of Object.entries(issueComments)) {
    const last = v && v.comments && v.comments[v.comments.length - 1];
    if (!last || Date.parse(last.at) < cutoff) delete issueComments[k];
  }
  fs.mkdirSync(path.dirname(ISSUE_COMMENTS_PATH), { recursive: true });
  const tmp = `${ISSUE_COMMENTS_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(issueComments), 'utf8');
  fs.renameSync(tmp, ISSUE_COMMENTS_PATH);
}
const issueCommentView = (v) => {
  const checks = v.comments.filter((c) => c.kind === 'check');
  return {
    raceId: v.raceId,
    code: v.code,
    count: v.comments.length,
    notes: v.comments.length - checks.length,
    checks: checks.length,
    lastCheck: checks[checks.length - 1] || null,
    comments: v.comments.slice(-ISSUE_COMMENT_SHOW),
  };
};

// ?race=<id> for one race; otherwise everything commented in the last 2 days
// (the grid's comment icons). Every login can read them; work logins post.
app.get('/api/issue-comments', (req, res) => {
  const raceId = String(req.query.race || '');
  const since = Date.now() - 2 * 86400000;
  const comments = {};
  for (const [k, v] of Object.entries(issueComments)) {
    if (!v || !v.comments || !v.comments.length) continue;
    if (raceId ? v.raceId !== raceId : Date.parse(v.comments[v.comments.length - 1].at) < since) continue;
    comments[k] = issueCommentView(v);
  }
  res.json({ comments, canComment: Boolean(accessOf(req).work), me: req.session.username, admin: isAdmin(req) });
});

// Delete one comment (8 Dec 2026, per Dinesh): your own, or any as an admin.
// A comment is picked by its issue key and its `at` time.
app.post('/api/issue-comments/delete', requireWork, (req, res) => {
  const { key, at } = req.body || {};
  const entry = typeof key === 'string' ? issueComments[key] : null;
  const idx = entry ? entry.comments.findIndex((c) => c.at === at) : -1;
  if (idx === -1) return res.status(404).json({ error: 'That comment is already gone' });
  const c = entry.comments[idx];
  if (c.by !== req.session.username && !isAdmin(req)) return res.status(403).json({ error: 'You can delete only your own comments' });
  entry.comments.splice(idx, 1);
  if (!entry.comments.length) delete issueComments[key];
  try {
    saveIssueComments();
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  logActivity(req, 'issue-comment-delete', { detail: `${entry.race || entry.raceId}: ${entry.code}: ${c.by}: ${String(c.text).slice(0, 120)}` });
  res.json({ ok: true, key, ...(issueComments[key] ? issueCommentView(issueComments[key]) : { raceId: entry.raceId, code: entry.code, count: 0, notes: 0, checks: 0, lastCheck: null, comments: [] }) });
});

app.post('/api/issue-comments', requireWork, (req, res) => {
  const { raceId, code, text, recheckMin, race, date, kind, result } = req.body || {};
  if (typeof raceId !== 'string' || !/^[\w-]{1,80}$/.test(raceId)) return res.status(400).json({ error: 'Bad race' });
  if (typeof code !== 'string' || !/^[a-z0-9-]{2,40}$/.test(code)) return res.status(400).json({ error: 'Bad issue' });
  const isCheck = kind === 'check';
  if (isCheck && !Object.prototype.hasOwnProperty.call(ISSUE_CHECK_RESULTS, result)) return res.status(400).json({ error: 'Pick what you found' });
  const note = isCheck ? ISSUE_CHECK_RESULTS[result] : String(text || '').replace(/\s+/g, ' ').trim();
  if (!note) return res.status(400).json({ error: 'Write a comment first' });
  if (note.length > 300) return res.status(400).json({ error: 'Keep it under 300 characters' });
  const mins = Number(recheckMin) || 0;
  if (!ISSUE_COMMENT_RECHECK_MIN.includes(mins)) return res.status(400).json({ error: 'Check again in 10, 15 or 30 min' });
  const key = `${raceId}|${code}`;
  const now = new Date();
  const entry = issueComments[key] || (issueComments[key] = { raceId, code, comments: [] });
  entry.race = String(race || entry.race || '').slice(0, 120);
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) entry.date = date;
  entry.comments.push({
    by: req.session.username,
    at: now.toISOString(),
    text: note,
    ...(isCheck ? { kind: 'check', result } : {}),
    ...(mins ? { recheckAt: new Date(now.getTime() + mins * 60000).toISOString() } : {}),
  });
  entry.comments = entry.comments.slice(-ISSUE_THREAD_KEEP);
  try {
    saveIssueComments();
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  logActivity(req, isCheck ? 'issue-check' : 'issue-comment', { detail: `${entry.race || raceId}: ${code}: ${note.slice(0, 120)}` });
  res.json({ ok: true, key, ...issueCommentView(entry) });
});

app.post('/api/race/:raceId/integrity-ignore', requireWork, (req, res) => {
  const { raceId } = req.params;
  const { code, key, ignored, race, text } = req.body || {};
  if (!INTEGRITY_IGNORABLE.has(code) || !key) return res.status(400).json({ error: 'This check cannot be ignored' });
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `Integrity check ignored: ${race || raceId}: ${text || key}` });
  const k = integrityIgnoreKey(raceId, code, String(key));
  if (ignored) integrityIgnores[k] = { race: race || null, text: text || null, ignoredAt: new Date().toISOString(), ignoredBy: req.session.username };
  else delete integrityIgnores[k];
  for (const [kk, v] of Object.entries(integrityIgnores)) if (Date.parse(v.ignoredAt) < Date.now() - 7 * 86400000) delete integrityIgnores[kk];
  try {
    fs.mkdirSync(path.dirname(INTEGRITY_IGNORE_PATH), { recursive: true });
    fs.writeFileSync(INTEGRITY_IGNORE_PATH, JSON.stringify(integrityIgnores, null, 2), 'utf8');
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  res.json({ ok: true, ignored: Boolean(ignored) });
});

// "Time mismatch" Ignore (22 Oct 2026): for this race and this RAS time.
app.post('/api/race/:raceId/time-mismatch-ignore', requireWork, (req, res) => {
  const { raceId } = req.params;
  const { ignored, rasUtc, race } = req.body || {};
  if (!rasUtc) return res.status(400).json({ error: 'rasUtc is required' });
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `Time mismatch ignored: ${race || raceId}` });
  const key = `${raceId}|${rasUtc}`;
  if (ignored) timeMismatchIgnores[key] = { race: race || null, ignoredAt: new Date().toISOString(), ignoredBy: req.session.username };
  else delete timeMismatchIgnores[key];
  // Older than 3 days: the race is long gone.
  for (const [k, v] of Object.entries(timeMismatchIgnores)) if (Date.parse(v.ignoredAt) < Date.now() - 3 * 86400000) delete timeMismatchIgnores[k];
  try {
    saveTimeMismatchIgnores();
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  res.json({ ok: true, ignored: Boolean(ignored) });
});

// Best-effort video lookup for a horse's PAST races (shown in the pedigree/
// form-history popup). Unlike attachVideoStatus,
// these races come from racecards.Runners[].FormLines, which mostly lacks
// a real race number (~87% of entries, confirmed against prod data 4 Sep
// 2026) and has no country code at all -- the client sends the horse's own
// region as a best guess. A wrong/missing guess just means no icon shows
// (the S3 key simply won't match), never a wrong video, so this degrades
// safely.
app.post('/api/video-check', async (req, res) => {
  if (!jobOn('video')) return res.json({ results: [] }); // turned off on System Health
  const candidates = Array.isArray(req.body && req.body.candidates) ? req.body.candidates : [];
  const keysByDate = new Map();
  const results = [];
  for (const c of candidates) {
    const id = c && c.id;
    const dateStr = c && c.date;
    const country = c && c.country;
    const course = c && c.course;
    const raceNo = Number(c && c.raceNo);
    if (!dateStr || !course || !VIDEO_COUNTRIES.has(country) || !Number.isFinite(raceNo) || raceNo <= 0) {
      results.push({ id, hasVideo: false });
      continue;
    }
    try {
      // The listing, or file-by-file checks when listing is refused.
      if (!keysByDate.has(dateStr)) keysByDate.set(dateStr, await videoKeysOrNull(dateStr));
      const existingKeys = keysByDate.get(dateStr);
      const exact = buildVideoKey(dateStr, country, course, raceNo);
      const hasVideo = existingKeys ? existingKeys.has(exact) : await videoFileExists(exact, dateStr);
      results.push({ id, hasVideo, videoUrl: hasVideo ? `${VIDEO_LIST_URL}${exact}` : undefined });
    } catch (err) {
      results.push({ id, hasVideo: false });
    }
  }
  res.json({ results });
});

app.get('/report.csv', async (req, res) => {
  const { dateStr, includeTrials } = parseRequestOptions(req);
  try {
    // All disciplines/countries for the date -- this is a whole-date issues
    // report, not scoped to whichever discipline tab happens to be selected.
    const docs = await fetchRaceDocs(dateStr, includeTrials);
    const rows = buildIssuesReport(docs, dateStr);
    const csv = issuesReportToCsv(rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="race-issues-${dateStr}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).send(`Error generating report: ${err.message}`);
  }
});

app.get('/report.json', async (req, res) => {
  const { dateStr, includeTrials } = parseRequestOptions(req);
  try {
    const docs = await fetchRaceDocs(dateStr, includeTrials);
    const rows = buildIssuesReport(docs, dateStr);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="race-issues-${dateStr}.json"`);
    res.send(JSON.stringify(rows, null, 2));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/report.xlsx', async (req, res) => {
  const { dateStr, includeTrials } = parseRequestOptions(req);
  try {
    const docs = await fetchRaceDocs(dateStr, includeTrials);
    const rows = buildIssuesReport(docs, dateStr);
    const buffer = await buildIssuesReportXlsxBuffer(rows, dateStr);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="race-issues-${dateStr}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).send(`Error generating report: ${err.message}`);
  }
});

app.get('/report.pdf', async (req, res) => {
  const { dateStr, includeTrials } = parseRequestOptions(req);
  try {
    const docs = await fetchRaceDocs(dateStr, includeTrials);
    const rows = buildIssuesReport(docs, dateStr);
    const buffer = await buildIssuesReportPdfBuffer(rows, dateStr);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="race-issues-${dateStr}.pdf"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).send(`Error generating report: ${err.message}`);
  }
});

// Per-meeting "download this meeting's full details" endpoints (10 Aug
// 2026) -- unlike /report.* above (whole-date ISSUES only), these return
// EVERY race + runner at ONE meeting on ONE date, issue or not. Meeting is
// identified by ?meeting=&country=&discipline=&date= (+ optional
// includeTrials=true), matching the grouping key buildSchedule() uses so
// the export lines up exactly with what's shown for that meeting on the
// grid. A filesystem-unsafe meeting name (e.g. containing a slash or quote)
// is sanitized for the Content-Disposition filename only -- the report
// content itself always uses the real meeting name.
function safeFilenamePart(str) {
  return String(str || '').replace(/[^a-zA-Z0-9 _-]/g, '').trim().replace(/\s+/g, '-') || 'meeting';
}

app.get('/meeting-report.csv', async (req, res) => {
  const opts = parseMeetingRequestOptions(req);
  if (!opts) return res.status(400).send('Missing required "meeting" and "country" query params.');
  const { dateStr, includeTrials, discipline, meeting, country } = opts;
  try {
    const docs = await fetchMeetingRaceDocs(dateStr, meeting, country, discipline, includeTrials);
    const rows = buildMeetingDetailsReport(docs, dateStr);
    const csv = meetingDetailsReportToCsv(rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilenamePart(meeting)}-${dateStr}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).send(`Error generating meeting report: ${err.message}`);
  }
});

app.get('/meeting-report.json', async (req, res) => {
  const opts = parseMeetingRequestOptions(req);
  if (!opts) return res.status(400).json({ error: 'Missing required "meeting" and "country" query params.' });
  const { dateStr, includeTrials, discipline, meeting, country } = opts;
  try {
    const docs = await fetchMeetingRaceDocs(dateStr, meeting, country, discipline, includeTrials);
    const rows = buildMeetingDetailsReport(docs, dateStr);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilenamePart(meeting)}-${dateStr}.json"`);
    res.send(JSON.stringify(rows, null, 2));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/meeting-report.xlsx', async (req, res) => {
  const opts = parseMeetingRequestOptions(req);
  if (!opts) return res.status(400).send('Missing required "meeting" and "country" query params.');
  const { dateStr, includeTrials, discipline, meeting, country } = opts;
  try {
    const docs = await fetchMeetingRaceDocs(dateStr, meeting, country, discipline, includeTrials);
    const rows = buildMeetingDetailsReport(docs, dateStr);
    const buffer = await buildMeetingDetailsXlsxBuffer(rows, meeting, dateStr);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilenamePart(meeting)}-${dateStr}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).send(`Error generating meeting report: ${err.message}`);
  }
});

app.get('/meeting-report.pdf', async (req, res) => {
  const opts = parseMeetingRequestOptions(req);
  if (!opts) return res.status(400).send('Missing required "meeting" and "country" query params.');
  const { dateStr, includeTrials, discipline, meeting, country } = opts;
  try {
    const docs = await fetchMeetingRaceDocs(dateStr, meeting, country, discipline, includeTrials);
    const rows = buildMeetingDetailsReport(docs, dateStr);
    const buffer = await buildMeetingDetailsPdfBuffer(rows, meeting, country, discipline, dateStr);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilenamePart(meeting)}-${dateStr}.pdf"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).send(`Error generating meeting report: ${err.message}`);
  }
});

// Same shape as parseMeetingRequestOptions, plus the specific race's id --
// the standalone full-screen race view's Export Data menu should only
// offer THAT race, not the whole meeting/day (18 Sep 2026, per Dinesh:
// "Download option anda raceku mattu wainga"). Reuses
// fetchMeetingRaceDocs/buildMeetingDetailsReport as-is (same projection,
// same row shape) and just filters the meeting's races down to the one
// asked for, rather than duplicating that fetch/report logic for a
// single-race case.
function parseSingleRaceRequestOptions(req) {
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayStr();
  const includeTrials = req.query.includeTrials === 'true';
  const discipline = ['T', 'H', 'G'].includes(req.query.discipline) ? req.query.discipline : 'T';
  const meeting = (req.query.meeting || '').trim();
  const country = (req.query.country || '').trim();
  const raceId = (req.query.race || '').trim();
  if (!meeting || !country || !raceId) return null;
  return { dateStr, includeTrials, discipline, meeting, country, raceId };
}

async function fetchSingleRaceDoc(opts) {
  const docs = await fetchMeetingRaceDocs(opts.dateStr, opts.meeting, opts.country, opts.discipline, opts.includeTrials);
  return docs.filter((d) => d._id === opts.raceId);
}

app.get('/race-report.csv', async (req, res) => {
  const opts = parseSingleRaceRequestOptions(req);
  if (!opts) return res.status(400).send('Missing required "meeting", "country" and "race" query params.');
  try {
    const docs = await fetchSingleRaceDoc(opts);
    const rows = buildMeetingDetailsReport(docs, opts.dateStr);
    const csv = meetingDetailsReportToCsv(rows);
    const rNoPart = docs[0] ? `-R${docs[0].rNo}` : '';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilenamePart(opts.meeting)}${rNoPart}-${opts.dateStr}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).send(`Error generating race report: ${err.message}`);
  }
});

app.get('/race-report.json', async (req, res) => {
  const opts = parseSingleRaceRequestOptions(req);
  if (!opts) return res.status(400).json({ error: 'Missing required "meeting", "country" and "race" query params.' });
  try {
    const docs = await fetchSingleRaceDoc(opts);
    const rows = buildMeetingDetailsReport(docs, opts.dateStr);
    const rNoPart = docs[0] ? `-R${docs[0].rNo}` : '';
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilenamePart(opts.meeting)}${rNoPart}-${opts.dateStr}.json"`);
    res.send(JSON.stringify(rows, null, 2));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/race-report.xlsx', async (req, res) => {
  const opts = parseSingleRaceRequestOptions(req);
  if (!opts) return res.status(400).send('Missing required "meeting", "country" and "race" query params.');
  try {
    const docs = await fetchSingleRaceDoc(opts);
    const rows = buildMeetingDetailsReport(docs, opts.dateStr);
    const buffer = await buildMeetingDetailsXlsxBuffer(rows, opts.meeting, opts.dateStr);
    const rNoPart = docs[0] ? `-R${docs[0].rNo}` : '';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilenamePart(opts.meeting)}${rNoPart}-${opts.dateStr}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).send(`Error generating race report: ${err.message}`);
  }
});

app.get('/race-report.pdf', async (req, res) => {
  const opts = parseSingleRaceRequestOptions(req);
  if (!opts) return res.status(400).send('Missing required "meeting", "country" and "race" query params.');
  try {
    const docs = await fetchSingleRaceDoc(opts);
    const rows = buildMeetingDetailsReport(docs, opts.dateStr);
    const buffer = await buildMeetingDetailsPdfBuffer(rows, opts.meeting, opts.country, opts.discipline, opts.dateStr);
    const rNoPart = docs[0] ? `-R${docs[0].rNo}` : '';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilenamePart(opts.meeting)}${rNoPart}-${opts.dateStr}.pdf"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).send(`Error generating race report: ${err.message}`);
  }
});

// Same date/includeTrials parsing as parseRequestOptions, but `discipline`
// is OPTIONAL here -- omitted or invalid means "all disciplines", not a
// default to Thoroughbred, since the meetings-list download is meant to
// cover "ella meetings" by default with T/H/G as a narrower option.
function parseMeetingsListRequestOptions(req) {
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayStr();
  const includeTrials = req.query.includeTrials === 'true';
  const discipline = ['T', 'H', 'G'].includes(req.query.discipline) ? req.query.discipline : null;
  return { dateStr, includeTrials, discipline };
}

app.get('/meetings-list.csv', async (req, res) => {
  const { dateStr, includeTrials, discipline } = parseMeetingsListRequestOptions(req);
  try {
    const docs = await fetchRaceDocs(dateStr, includeTrials);
    const rows = buildMeetingsListReport(docs, dateStr, discipline);
    const csv = meetingsListReportToCsv(rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="meetings-${discipline || 'all'}-${dateStr}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).send(`Error generating meetings list: ${err.message}`);
  }
});

app.get('/meetings-list.json', async (req, res) => {
  const { dateStr, includeTrials, discipline } = parseMeetingsListRequestOptions(req);
  try {
    const docs = await fetchRaceDocs(dateStr, includeTrials);
    const rows = buildMeetingsListReport(docs, dateStr, discipline);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="meetings-${discipline || 'all'}-${dateStr}.json"`);
    res.send(JSON.stringify(rows, null, 2));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/meetings-list.xlsx', async (req, res) => {
  const { dateStr, includeTrials, discipline } = parseMeetingsListRequestOptions(req);
  try {
    const docs = await fetchRaceDocs(dateStr, includeTrials);
    const rows = buildMeetingsListReport(docs, dateStr, discipline);
    const buffer = await buildMeetingsListXlsxBuffer(rows, dateStr, discipline ? disciplineLabel(discipline) : '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="meetings-${discipline || 'all'}-${dateStr}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).send(`Error generating meetings list: ${err.message}`);
  }
});

app.get('/meetings-list.pdf', async (req, res) => {
  const { dateStr, includeTrials, discipline } = parseMeetingsListRequestOptions(req);
  try {
    const docs = await fetchRaceDocs(dateStr, includeTrials);
    const rows = buildMeetingsListReport(docs, dateStr, discipline);
    const buffer = await buildMeetingsListPdfBuffer(rows, dateStr, discipline ? disciplineLabel(discipline) : '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="meetings-${discipline || 'all'}-${dateStr}.pdf"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).send(`Error generating meetings list: ${err.message}`);
  }
});

// Meetings List page (date-RANGE view, 7 Sep 2026 per Dinesh -- see
// raceView.js's renderMeetingsListPage for the "why a separate page"
// rationale). `from`/`to` default to today when missing/invalid, and are
// swapped if given backwards so the query never has to fail on that.
function parseMeetingsListViewOptions(req) {
  const today = todayStr();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : today;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : today;
  const [fromDate, toDate] = from <= to ? [from, to] : [to, from];
  const includeTrials = req.query.includeTrials === 'true';
  const discipline = ['T', 'H', 'G'].includes(req.query.discipline) ? req.query.discipline : null;
  const country = (req.query.country || '').trim() || null;
  const tab = ['TAB', 'Non-TAB'].includes(req.query.tab) ? req.query.tab : null;
  return { fromDate, toDate, includeTrials, discipline, country, tab };
}

app.get('/meetings-list-view', async (req, res) => {
  const { fromDate, toDate, includeTrials, discipline, country, tab } = parseMeetingsListViewOptions(req);
  try {
    const docs = await fetchRaceDocsForDateRange(fromDate, toDate, includeTrials);
    const rows = buildMeetingsListRowsForRange(groupDocsByDate(docs), discipline, country, tab);
    const countries = [...new Set(docs.map((d) => d.rCountry).filter(Boolean))].sort();
    logActivity(req, 'view-meetings-list', { detail: `${fromDate} to ${toDate}` }, { key: `${fromDate}|${toDate}`, ms: 30 * 60 * 1000 });
    res.send(renderMeetingsListPage(rows, {
      fromDate, toDate, discipline, country, tab, includeTrials, countries, username: req.session.username, access: accessOf(req),
    }));
  } catch (err) {
    res.status(500).send(`<h1>Error loading meetings list</h1><pre>${escapeHtml(err.message)}</pre>`);
  }
});

app.get('/meetings-list-range.csv', async (req, res) => {
  const { fromDate, toDate, includeTrials, discipline, country, tab } = parseMeetingsListViewOptions(req);
  try {
    const docs = await fetchRaceDocsForDateRange(fromDate, toDate, includeTrials);
    const rows = buildMeetingsListRowsForRange(groupDocsByDate(docs), discipline, country, tab);
    const csv = meetingsListReportToCsv(rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="meetings-${fromDate}-to-${toDate}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).send(`Error generating meetings list: ${err.message}`);
  }
});

app.get('/meetings-list-range.json', async (req, res) => {
  const { fromDate, toDate, includeTrials, discipline, country, tab } = parseMeetingsListViewOptions(req);
  try {
    const docs = await fetchRaceDocsForDateRange(fromDate, toDate, includeTrials);
    const rows = buildMeetingsListRowsForRange(groupDocsByDate(docs), discipline, country, tab);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="meetings-${fromDate}-to-${toDate}.json"`);
    res.send(JSON.stringify(rows, null, 2));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/meetings-list-range.xlsx', async (req, res) => {
  const { fromDate, toDate, includeTrials, discipline, country, tab } = parseMeetingsListViewOptions(req);
  try {
    const docs = await fetchRaceDocsForDateRange(fromDate, toDate, includeTrials);
    const rows = buildMeetingsListRowsForRange(groupDocsByDate(docs), discipline, country, tab);
    const buffer = await buildMeetingsListXlsxBuffer(rows, `${fromDate} to ${toDate}`, discipline ? disciplineLabel(discipline) : '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="meetings-${fromDate}-to-${toDate}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).send(`Error generating meetings list: ${err.message}`);
  }
});

app.get('/meetings-list-range.pdf', async (req, res) => {
  const { fromDate, toDate, includeTrials, discipline, country, tab } = parseMeetingsListViewOptions(req);
  try {
    const docs = await fetchRaceDocsForDateRange(fromDate, toDate, includeTrials);
    const rows = buildMeetingsListRowsForRange(groupDocsByDate(docs), discipline, country, tab);
    const buffer = await buildMeetingsListPdfBuffer(rows, `${fromDate} to ${toDate}`, discipline ? disciplineLabel(discipline) : '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="meetings-${fromDate}-to-${toDate}.pdf"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).send(`Error generating meetings list: ${err.message}`);
  }
});

// --- Overview, issue workflow and ClickUp tickets (Oct 2026, per Dinesh) ---
// Overview: today's data quality at a glance -- KPIs, the races starting in
// the next 60 minutes that still have an open issue, quality by country,
// open issues by type and a 7-day trend -- for admins and anyone given the
// Overview section. Each issue can be marked In progress / Fixed with a note
// (issue-tracker.js). Tickets: a ClickUp ticket can be raised from any issue;
// admins see every ticket assigned to them, everyone sees the ones they
// raised (clickup.js). All state lives in the data folder.
const issueTracker = createIssueTracker({ dir: ACTIVITY_LOG_DIR });
const clickup = createClickUp({ dir: ACTIVITY_LOG_DIR });
const ISSUE_RECORD_EVERY_MS = 5 * 60 * 1000;
const TICKET_REMINDER_EVERY_MS = 10 * 60 * 1000;

function shiftDate(dateStr, days) {
  return new Date(Date.parse(`${dateStr}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

async function currentIssues(dateStr) {
  const docs = await fetchRaceDocs(dateStr, false);
  const schedule = buildSchedule(docs, dateStr);
  const meetings = Object.values(schedule.byDiscipline).flatMap((x) => x.meetings);
  const races = meetings.flatMap((m) => Object.values(m.races).filter(Boolean).map((r) => ({ ...r, meeting: m.meeting, country: m.country })));
  return { issues: collectIssues(schedule), races, meetings };
}

async function recordTodayIssues() {
  const dateStr = todayStr();
  try {
    const { issues, races } = await currentIssues(dateStr);
    issueTracker.recordIssues(dateStr, issues, races.length);
  } catch (err) {
    console.warn(`[race-dashboard] WARNING: recording today's issues failed: ${err.message}`);
  }
}
setTimeout(recordTodayIssues, 90 * 1000);
setInterval(recordTodayIssues, ISSUE_RECORD_EVERY_MS);

setInterval(() => {
  if (!clickup.enabled) return;
  clickup.sendReminders()
    .then((n) => { if (n) console.log(`[race-dashboard] ClickUp: ${n} ticket reminder${n === 1 ? '' : 's'} sent`); })
    .catch((err) => console.warn(`[race-dashboard] WARNING: ClickUp reminders failed: ${err.message}`));
}, TICKET_REMINDER_EVERY_MS);

app.get('/overview', requirePermission('overview'), (req, res) => {
  logActivity(req, 'view-overview', {}, { key: 'overview', ms: 30 * 60 * 1000 });
  res.send(renderOverviewPage({ username: req.session.username, access: accessOf(req) }));
});

app.get('/api/overview', requirePermission('overview'), async (req, res) => {
  try {
    const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayStr();
    const { issues, races, meetings } = await currentIssues(dateStr);
    const nowMs = Date.now();
    const ticketsByIssue = clickup.store().byIssue || {};
    const minsTo = (startUtc) => {
      const t = Date.parse(startUtc || '');
      return Number.isFinite(t) ? Math.round((t - nowMs) / 60000) : null;
    };
    const all = issues.map((i) => {
      const w = issueTracker.statusOf(i.key);
      const startsInMin = minsTo(i.startUtc);
      return {
        ...i,
        workflow: w.status, owner: w.owner || null, note: w.note || '', updatedBy: w.updatedBy || null, updatedAt: w.updatedAt || null,
        firstSeen: issueTracker.firstSeen(dateStr, i.key),
        startsInMin,
        priority: i.resulted ? 'normal' : priorityFor(i.startUtc, nowMs),
        ticketId: ticketsByIssue[i.key] || null,
        raceUrl: raceUrl({ discipline: i.discipline, country: i.country, meeting: i.meeting, date: dateStr, rNo: i.rNo }),
      };
    });
    const open = all.filter((i) => i.workflow !== 'fixed');
    const openRaceIds = new Set(open.map((i) => i.raceId));
    const upcoming = (i) => !i.resulted && i.startsInMin != null && i.startsInMin >= -5 && i.startsInMin <= 60;
    const queue = open.filter(upcoming).sort((a, b) => a.startsInMin - b.startsInMin || a.meeting.localeCompare(b.meeting));
    const nextRaces = races.filter((r) => !r.resultString && minsTo(r.startUtc) != null && minsTo(r.startUtc) >= -5 && minsTo(r.startUtc) <= 60);

    const countries = new Map();
    for (const r of races) {
      const c = countries.get(r.country) || { code: r.country, races: 0, openRaces: 0, open: 0 };
      c.races++;
      if (openRaceIds.has(r.id)) c.openRaces++;
      countries.set(r.country, c);
    }
    for (const i of open) { const c = countries.get(i.country); if (c) c.open++; }
    const byCountry = [...countries.values()]
      .map((c) => ({ ...c, pct: c.races ? Math.round(((c.races - c.openRaces) / c.races) * 100) : 100 }))
      .sort((a, b) => b.races - a.races);

    const typeCounts = new Map();
    for (const i of open) typeCounts.set(i.code, (typeCounts.get(i.code) || 0) + 1);
    const byType = [...typeCounts.entries()].map(([code, count]) => ({ code, label: ISSUE_LABELS[code] || code, count })).sort((a, b) => b.count - a.count);

    const today = issueTracker.dayStats(dateStr);
    const yesterday = issueTracker.dayStats(shiftDate(dateStr, -1));
    const trend = [];
    for (let d = -6; d <= 0; d++) trend.push(issueTracker.dayStats(shiftDate(dateStr, d)));
    const score = races.length ? Math.round(((races.length - openRaceIds.size) / races.length) * 100) : null;

    res.json({
      date: dateStr, isToday: dateStr === todayStr(), generatedAt: new Date(nowMs).toISOString(),
      kpis: {
        score, yesterdayScore: yesterday.score,
        races: races.length, meetings: meetings.length, resulted: races.filter((r) => r.resultString).length,
        openIssues: open.length,
        critical: open.filter((i) => upcoming(i) && i.priority === 'critical').length,
        inProgress: open.filter((i) => i.workflow === 'in_progress').length,
        fixedToday: today.fixed, avgFixMinutes: today.avgFixMinutes,
        next60Races: nextRaces.length, next60WithIssues: new Set(queue.map((i) => i.raceId)).size,
      },
      queue, open: open.sort((a, b) => (a.startsInMin ?? 1e9) - (b.startsInMin ?? 1e9)),
      fixed: all.filter((i) => i.workflow === 'fixed'),
      byCountry, byType, trend,
      ticketsEnabled: clickup.enabled,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Race alerts (Oct 2026, per Dinesh: "Race start aguradukku modalla
// missing edawadu irunda engalukku notification") -------------------------
// What the bell / browser pop-ups show: races starting in the next 3 hours
// with an open issue (the browser pops up at 3h, 2h, 1h, 30 and 10 minutes
// to the jump -- see public/alerts.js), plus any late scratching not yet
// updated in ours, straight away. For a missing jockey it says whether the
// source (the Neds website, via the jockey check) has one: then it just
// needs updating; if the source has none either, it's "not at source".
const ALERT_WINDOW_MIN = 180;
function jockeySourceHint(raceId) {
  const entry = runnersCheckState.races && runnersCheckState.races[raceId];
  if (!entry) return null;
  const found = (entry.items || [])
    .filter((it) => it.field === 'jockey' && /^Jockey Missing \((.+)\)$/.test(it.text || ''))
    .map((it) => `#${it.tab} ${it.text.replace(/^Jockey Missing \((.+)\)$/, '$1')}`);
  if (found.length) return { available: true, text: `Source (Neds) has: ${found.join(', ')}` };
  if (/neds/.test(entry.source || '')) return { available: false, text: 'Not on the source (Neds) either' };
  return null;
}

const ALERT_MILESTONES = [180, 120, 60, 30, 10];
async function buildAlerts() {
  const nowMs = Date.now();
  const today = todayStr();
  // A race 3 hours away can be on tomorrow's date (Australia, early morning here).
  const dates = [today, shiftDate(today, 1)];
  const byRace = new Map();
  for (const dateStr of dates) {
    const { issues } = await currentIssues(dateStr);
    for (const i of issues) {
      if (i.resulted) continue;
      const start = Date.parse(i.startUtc || '');
      if (!Number.isFinite(start)) continue;
      const mins = (start - nowMs) / 60000;
      const lateScratching = i.code === 'missing-scratching';
      // Late scratchings alert at any time on race day; tomorrow's only in
      // the 3-hour window like the rest (12 Oct 2026: a race 19 h away
      // looked like a wrong time).
      const anyTime = lateScratching && dateStr === today;
      // Results missing (21 Oct 2026, per Dinesh): a race that has run with
      // no result while a later race at the meeting has one, or (31 Oct 2026)
      // RESULTS_LATE_MIN after its scheduled time -- alerted then, like a late scratching.
      const missingResult = i.code === 'missing-results' && dateStr === today;
      if ((mins < -5 && !missingResult) || (mins > ALERT_WINDOW_MIN && !anyTime && !missingResult)) continue;
      const w = issueTracker.statusOf(i.key);
      if (w.status === 'fixed') continue;
      const race = byRace.get(i.raceId) || {
        raceId: i.raceId, date: dateStr, meeting: i.meeting, country: i.country, discipline: i.discipline, rNo: i.rNo,
        time: i.time, startUtc: i.startUtc, startsInMin: Math.round(mins), metro: Boolean(i.metro),
        raceUrl: raceUrl({ discipline: i.discipline, country: i.country, meeting: i.meeting, date: dateStr, rNo: i.rNo }),
        issues: [],
      };
      race.issues.push({
        key: i.key, code: i.code, label: i.label, detail: i.detail, lateScratching, missingResult,
        workflow: w.status, owner: w.owner || null, note: w.note || '', updatedBy: w.updatedBy || null,
        source: i.code === 'missing-jockey' ? jockeySourceHint(i.raceId) : null,
      });
      byRace.set(i.raceId, race);
    }
  }
  return {
    generatedAt: new Date(nowMs).toISOString(), today, windowMin: ALERT_WINDOW_MIN, milestones: ALERT_MILESTONES,
    races: [...byRace.values()].sort((a, b) => a.startsInMin - b.startsInMin),
  };
}

app.get('/api/alerts', requirePermission('overview'), async (req, res) => {
  try {
    // Missing meetings (25 Oct 2026) only for users with that section.
    res.json({ ...(await buildAlerts()), missingMeetings: accessOf(req).missing ? missingAlertState.open : [], ...snoozeInfo(req.session.username) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Alerts with the app closed + critical alerts in ClickUp Chat --------
// (Oct 2026, per Dinesh.) Every minute the server works out the same alerts
// as the bell and sends them itself: web push to every device that turned on
// "Keep alerting when the tab is closed" (same 3h/2h/1h/30/10 min times and
// late scratchings), and at 30 and 10 minutes to the jump one message per
// race to the ClickUp Chat channel. alerts-sent.json remembers what went out
// so a restart doesn't repeat it.
const push = createPush({ dir: ACTIVITY_LOG_DIR, subject: PUBLIC_URL });
const CHAT_MILESTONES = [30, 10];
const ALERT_DISPATCH_EVERY_MS = 60 * 1000;
const ALERTS_SENT_PATH = path.join(ACTIVITY_LOG_DIR, 'alerts-sent.json');
let alertsSent = {};
try {
  if (fs.existsSync(ALERTS_SENT_PATH)) alertsSent = JSON.parse(fs.readFileSync(ALERTS_SENT_PATH, 'utf8'));
} catch (err) { alertsSent = {}; }
const alertDispatch = { lastRunAt: null, lastChatAt: null, chatSent: 0, lastError: null };

function milestoneFor(mins) {
  let hit = null;
  for (const x of ALERT_MILESTONES) if (mins <= x) hit = x;
  return hit;
}
function liveAlertIssues(race, milestone) {
  return race.issues.filter((i) => i.workflow !== 'fixed' && (i.workflow !== 'waiting_source' || (milestone != null && milestone <= 30)));
}
function minutesText(m) {
  if (m < 1) return 'now';
  if (m < 60) return `in ${Math.round(m)} min`;
  return `in ${Math.floor(m / 60)} h ${String(Math.round(m % 60)).padStart(2, '0')} m`;
}
const DISCIPLINE_NAMES = { T: 'Thoroughbred', H: 'Harness', G: 'Greyhound' };
// Logins that get pushed alerts: the bell's people (Overview + able to make changes).
function alertRecipients() {
  return (authConfig.users || [])
    .filter((u) => u.role === 'admin' || (userType(u) !== 'view' && Array.isArray(u.permissions) && u.permissions.includes('overview')))
    .map((u) => u.username);
}
function chatMessage(race, milestone, issues) {
  const head = `**[Race Day Dashboard] ${milestone <= 10 ? 'Critical · 10 min to jump' : 'Critical · 30 min to jump'}** — ${race.meeting} R${race.rNo} (${race.country}) · ${DISCIPLINE_NAMES[race.discipline] || race.discipline} · ${race.time || ''} local`;
  const lines = issues.map((i) => {
    const who = i.workflow === 'in_progress' ? ` — ${i.owner} is fixing` : i.workflow === 'waiting_source' ? ' — not at the source yet' : ' — nobody on it yet';
    // The detail usually starts with the label already ("Scratched runner in comment (#5 …)"): say it once.
    const label = i.lateScratching ? 'Late scratching' : i.label;
    const detail = String(i.detail || '');
    const text = !i.lateScratching && detail.toLowerCase().startsWith(String(i.label || '').toLowerCase()) ? detail : `${label}: ${detail}`;
    return `- ${text}${i.source ? ` (${i.source.text})` : ''}${who}`;
  });
  return [head, ...lines, `[Open race](${PUBLIC_URL}${race.raceUrl})`].join('\n');
}

async function dispatchAlerts() {
  if (!jobOn('alerts')) return;
  const recipients = alertRecipients().filter((u) => push.users().includes(u) && !snoozedAll(u));
  if (!recipients.length && !clickup.chatEnabled) return;
  const data = await buildAlerts();
  const nowMs = Date.now();
  const due = [];
  for (const race of data.races) {
    const mins = (Date.parse(race.startUtc) - nowMs) / 60000;
    const disc = DISCIPLINE_NAMES[race.discipline] || race.discipline;
    for (const i of race.issues) {
      if (i.lateScratching && i.workflow !== 'fixed' && !alertsSent[`ls|${i.key}`]) {
        alertsSent[`ls|${i.key}`] = nowMs;
        due.push({ title: `Late scratching not updated · ${disc}`, body: `${race.meeting} R${race.rNo} (${race.country}) ${minutesText(mins)}: ${i.detail}`, url: race.raceUrl, tag: `ls-${race.raceId}`, snooze: { kind: 'race', ids: [race.raceId] } });
      }
      if (i.missingResult && i.workflow !== 'fixed' && !alertsSent[`mr|${i.key}`]) {
        alertsSent[`mr|${i.key}`] = nowMs;
        due.push({ title: `Results missing · ${disc}`, body: `${race.meeting} R${race.rNo} (${race.country}) ${race.time || ''}: ${i.detail}`, url: race.raceUrl, tag: `mr-${race.raceId}`, snooze: { kind: 'race', ids: [race.raceId] } });
      }
    }
    // A race that has run only had its results-missing alert above.
    if (mins < -5) continue;
    const milestone = milestoneFor(mins);
    if (milestone == null || mins < -5) continue;
    const list = liveAlertIssues(race, milestone);
    if (!list.length) continue;
    const key = `${race.raceId}|${milestone}`;
    if (!alertsSent[`p|${key}`]) {
      alertsSent[`p|${key}`] = nowMs;
      due.push({ title: `${race.meeting} R${race.rNo} · ${disc} — ${minutesText(mins)}`, body: list.map((i) => i.detail || i.label).join(', '), url: race.raceUrl, tag: `race-${race.raceId}`, snooze: { kind: 'race', ids: [race.raceId] } });
    }
    if (clickup.chatEnabled && CHAT_MILESTONES.includes(milestone) && !alertsSent[`c|${key}`]) {
      alertsSent[`c|${key}`] = nowMs;
      try {
        await clickup.postChat(chatMessage(race, milestone, list));
        alertDispatch.lastChatAt = new Date().toISOString();
        alertDispatch.chatSent++;
      } catch (err) {
        alertDispatch.lastError = `ClickUp Chat: ${err.message}`;
      }
    }
  }
  if (recipients.length && due.length) {
    const batch = due.length > 3
      ? [{ title: `${due.length} race alerts`, body: due.slice(0, 4).map((d) => d.title).join('\n') + (due.length > 4 ? '\n…' : ''), url: '/overview', tag: 'race-alerts', snooze: { kind: 'race', ids: [...new Set(due.flatMap((d) => d.snooze.ids))] } }]
      : due;
    for (const p of batch) await push.sendTo(recipients, p);
  }
  saveAlertsSent(nowMs);
  alertDispatch.lastRunAt = new Date().toISOString();
}
function saveAlertsSent(nowMs) {
  // Comment-version keys (cv|) live 3 days: tomorrow's race is checked from
  // today; missing meetings (mm|) 4, as they go up to the day after tomorrow.
  for (const [k, t] of Object.entries(alertsSent)) if (t < nowMs - (k.startsWith('mm') ? 96 : k.startsWith('cv|') ? 72 : 24) * 60 * 60 * 1000) delete alertsSent[k];
  try { fs.writeFileSync(ALERTS_SENT_PATH, JSON.stringify(alertsSent), 'utf8'); } catch (err) { /* next run */ }
}
setInterval(() => {
  dispatchAlerts().catch((err) => { alertDispatch.lastError = err.message; console.warn(`[race-dashboard] WARNING: alert dispatch failed: ${err.message}`); });
}, ALERT_DISPATCH_EVERY_MS);

// Metro meeting alerts (9 Nov 2026, per Dinesh: "Metro meetings check
// pannumpodu adoda meetings and Scratching also check pannunga ... Every day
// morning after 6am"). Every 5 min from 06:00 (DASHBOARD_TIMEZONE), today's
// Metropolitan meetings: a race not run yet with a scratching not updated in
// ours or a runner missing / mismatched (the runners check, RAS + Neds) is
// pushed once to the bell's people and posted to the ClickUp Chat alerts
// channel, marked METRO. The same issue alerts again only when its detail
// changes (another scratching). Before 06:00 nothing is sent; at 06:00
// whatever is open goes out.
const METRO_ALERT_EVERY_MS = 5 * 60 * 1000;
const METRO_ALERT_FROM_HOUR = 6;
const METRO_ALERT_CODES = new Set(['missing-scratching', 'runner-mismatch']);
const metroAlertState = { lastRunAt: null, lastError: null, sent: 0, open: 0 };
function localHour() {
  return Number(new Date().toLocaleString('en-GB', { timeZone: process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo', hour: '2-digit', hour12: false }));
}
async function dispatchMetroAlerts() {
  if (localHour() < METRO_ALERT_FROM_HOUR || !jobOn('metro-alerts')) return;
  const nowMs = Date.now();
  const { issues } = await currentIssues(todayStr());
  const open = issues.filter((i) => i.metro && METRO_ALERT_CODES.has(i.code) && !i.resulted
    && !(Date.parse(i.startUtc || '') < nowMs - 5 * 60 * 1000)
    && issueTracker.statusOf(i.key).status !== 'fixed');
  metroAlertState.open = open.length;
  const due = open.filter((i) => !alertsSent[`mt|${i.key}|${i.detail}`]);
  if (due.length) {
    const recipients = alertRecipients().filter((u) => push.users().includes(u) && !snoozedAll(u));
    const urlOf = (i) => raceUrl({ discipline: i.discipline, country: i.country, meeting: i.meeting, date: todayStr(), rNo: i.rNo });
    if (recipients.length) {
      const batch = due.length > 3
        ? [{ title: `METRO · ${due.length} scratching / runner issues`, body: due.slice(0, 4).map((i) => `${i.meeting} R${i.rNo}: ${i.label}`).join('\n') + (due.length > 4 ? '\n…' : ''), url: '/overview', tag: 'metro-alerts', snooze: { kind: 'race', ids: [...new Set(due.map((i) => i.raceId))] } }]
        : due.map((i) => ({ title: `METRO · ${i.label} · ${i.meeting} R${i.rNo}`, body: `${i.meeting} R${i.rNo} (${i.country}) ${i.time || ''}: ${i.detail}`, url: urlOf(i), tag: `mt-${i.raceId}`, snooze: { kind: 'race', ids: [i.raceId] } }));
      for (const p of batch) await push.sendTo(recipients, p);
    }
    metroAlertState.lastError = null;
    if (clickup.chatEnabled) {
      try {
        await clickup.postChat([
          `**[Race Day Dashboard] METRO meeting${due.length > 1 ? ` · ${due.length} issues` : ''}** — scratchings / runners not matching`,
          ...due.map((i) => `- **${i.meeting} R${i.rNo}** (${i.country}) ${i.time || ''} · ${i.label}: ${i.detail} — [Open race](${PUBLIC_URL}${urlOf(i)})`),
        ].join('\n'));
      } catch (err) {
        metroAlertState.lastError = `ClickUp Chat: ${err.message}`;
      }
    }
    due.forEach((i) => { alertsSent[`mt|${i.key}|${i.detail}`] = nowMs; });
    metroAlertState.sent += due.length;
    saveAlertsSent(nowMs);
  }
  metroAlertState.lastRunAt = new Date().toISOString();
}
setInterval(() => {
  dispatchMetroAlerts().catch((err) => { metroAlertState.lastError = err.message; console.warn(`[race-dashboard] WARNING: metro alerts failed: ${err.message}`); });
}, METRO_ALERT_EVERY_MS);

// Wrong field alerts (1 Dec 2026, per Dinesh: Ascot AUS carried the Ascot
// GB fields -- "Wrong field" ClickUp channel, made by him). Every 5 min,
// today's and tomorrow's races not run yet with a Wrong field or Horse in two
// races integrity check go to that channel, once per race and detail (a
// changed detail goes again). An issue marked Fixed isn't sent.
// CLICKUP_WRONG_FIELD_CHANNEL_ID overrides the channel, "off" stops it.
const WRONG_FIELD_CHANNEL_ID = process.env.CLICKUP_WRONG_FIELD_CHANNEL_ID || '2kz0m0zv-13476';
const WRONG_FIELD_ALERT_EVERY_MS = 5 * 60 * 1000;
const WRONG_FIELD_CODES = new Set(['field-mixup', 'horse-two-races']);
const wrongFieldAlertState = { lastRunAt: null, lastError: null, sent: 0, open: 0 };
async function dispatchWrongFieldAlerts() {
  if (!jobOn('wrong-field-alerts') || !clickup.enabled || WRONG_FIELD_CHANNEL_ID === 'off') return;
  const nowMs = Date.now();
  const today = todayStr();
  const open = [];
  for (const dateStr of [today, shiftDateStr(today, 1)]) {
    const { issues } = await currentIssues(dateStr);
    for (const i of issues) {
      if (!WRONG_FIELD_CODES.has(i.code) || i.resulted || Date.parse(i.startUtc || '') < nowMs - 5 * 60 * 1000) continue;
      if (issueTracker.statusOf(i.key).status === 'fixed') continue;
      open.push({ ...i, date: dateStr });
    }
  }
  wrongFieldAlertState.open = open.length;
  const due = open.filter((i) => !alertsSent[`wf|${i.key}|${i.detail}`]);
  if (due.length) {
    const urlOf = (i) => raceUrl({ discipline: i.discipline, country: i.country, meeting: i.meeting, date: i.date, rNo: i.rNo });
    const dayOf = (i) => (i.date === today ? '' : ` (${feedDayText(i.date)})`);
    await clickup.postChat([
      `**[Race Day Dashboard] ${due.some((i) => i.code === 'field-mixup') ? 'Wrong field' : 'Horse in two races'}${due.length > 1 ? ` · ${due.length} races` : ''}** — check before the race`,
      ...due.map((i) => `- **${i.meeting} R${i.rNo}** (${i.country}) ${i.time || ''}${dayOf(i)} · ${i.detail} — [Open race](${PUBLIC_URL}${urlOf(i)})`),
    ].join('\n'), WRONG_FIELD_CHANNEL_ID);
    due.forEach((i) => { alertsSent[`wf|${i.key}|${i.detail}`] = nowMs; });
    wrongFieldAlertState.sent += due.length;
    saveAlertsSent(nowMs);
  }
  Object.assign(wrongFieldAlertState, { lastRunAt: new Date().toISOString(), lastError: null });
}
setInterval(() => {
  dispatchWrongFieldAlerts().catch((err) => { wrongFieldAlertState.lastError = err.message; console.warn(`[race-dashboard] WARNING: wrong field alerts failed: ${err.message}`); });
}, WRONG_FIELD_ALERT_EVERY_MS);

// Not-ready alerts (1 Dec 2026, per Dinesh: to the "Wrong field" channel).
// A race starting in the next NOT_READY_ALERT_MIN minutes that still has a
// critical issue -- the same ones that make the grid's Trader pill "Not
// ready" (dashboard.html TRADER_CRITICAL) -- goes to ClickUp once, grouped
// per run. A new critical issue on the same race goes again. Ignored and
// Fixed issues don't count.
const NOT_READY_ALERT_MIN = 30;
const NOT_READY_ALERT_EVERY_MS = 2 * 60 * 1000;
const NOT_READY_CODES = {
  'field-mixup': 'wrong field', 'horse-two-races': 'horse in two races', 'missing-race': 'race missing',
  'missing-scratching': 'scratching not updated', 'runner-mismatch': 'runner mismatch',
  'missing-jockey': 'jockey missing', 'duplicate-jockey': 'duplicate jockey', 'tab-issue': 'TAB number',
  'time-mismatch': 'time wrong', 'schedule-issue': 'time wrong', 'utc-offset': 'time wrong',
  'missing-results': 'results missing', 'source-abandoned': 'abandoned at source', 'race-data': 'barrier / distance',
};
// A gap to the previous race alone is not a wrong time (the grid's Trader pill
// only counts a bad time, too).
const notReadyIssue = (i) => NOT_READY_CODES[i.code] && !(i.code === 'schedule-issue' && /min after the previous race/.test(i.detail || ''));
const notReadyAlertState = { lastRunAt: null, lastError: null, sent: 0, open: 0 };
// Races starting within windowMin that are still Not ready, soonest first.
async function buildNotReady(nowMs, windowMin) {
  const today = todayStr();
  const byRace = new Map();
  // Tomorrow too: a race just after midnight here is on tomorrow's page.
  for (const dateStr of [today, shiftDateStr(today, 1)]) {
    const { issues } = await currentIssues(dateStr);
    for (const i of issues) {
      if (!notReadyIssue(i) || i.resulted || i.status === 'abandoned') continue;
      const start = Date.parse(i.startUtc || '');
      if (!Number.isFinite(start) || start < nowMs || start - nowMs > windowMin * 60 * 1000) continue;
      if (issueTracker.statusOf(i.key).status === 'fixed') continue;
      if (!byRace.has(i.raceId)) byRace.set(i.raceId, { ...i, date: dateStr, start, items: [] });
      byRace.get(i.raceId).items.push(i);
    }
  }
  return [...byRace.values()].sort((a, b) => a.start - b.start);
}
const notReadyKey = (r) => `nr|${r.raceId}|${[...new Set(r.items.map((i) => i.code))].sort().join(',')}`;
function notReadyMessage(due, nowMs, windowMin) {
  const urlOf = (r) => raceUrl({ discipline: r.discipline, country: r.country, meeting: r.meeting, date: r.date, rNo: r.rNo });
  const why = (r) => [...new Set(r.items.map((i) => NOT_READY_CODES[i.code]))].join(', ');
  const detail = (r) => r.items.map((i) => i.detail).join(' · ');
  return [
    `**[Race Day Dashboard] Not ready${due.length > 1 ? ` · ${due.length} races` : ''}** — starting in the next ${windowMin} min`,
    ...due.map((r) => `- **${r.meeting} R${r.rNo}** (${r.country}) ${r.time || ''} · ${Math.max(0, Math.round((r.start - nowMs) / 60000))} min to go · **${why(r)}**: ${detail(r)} — [Open race](${PUBLIC_URL}${urlOf(r)})`),
  ].join('\n');
}
async function dispatchNotReadyAlerts() {
  if (!jobOn('not-ready-alerts') || !clickup.enabled || WRONG_FIELD_CHANNEL_ID === 'off') return;
  const nowMs = Date.now();
  const open = await buildNotReady(nowMs, NOT_READY_ALERT_MIN);
  notReadyAlertState.open = open.length;
  const keyOf = notReadyKey;
  const due = open.filter((r) => !alertsSent[keyOf(r)]);
  if (due.length) {
    await clickup.postChat(notReadyMessage(due, nowMs, NOT_READY_ALERT_MIN), WRONG_FIELD_CHANNEL_ID);
    due.forEach((r) => { alertsSent[keyOf(r)] = nowMs; });
    notReadyAlertState.sent += due.length;
    saveAlertsSent(nowMs);
  }
  Object.assign(notReadyAlertState, { lastRunAt: new Date().toISOString(), lastError: null });
}
setInterval(() => {
  dispatchNotReadyAlerts().catch((err) => { notReadyAlertState.lastError = err.message; console.warn(`[race-dashboard] WARNING: not-ready alerts failed: ${err.message}`); });
}, NOT_READY_ALERT_EVERY_MS);

// --- Re-scrape needed (8 Dec 2026, per Dinesh, approved draft) -----------
// Every meeting is scraped once in the morning and only scraped again when
// someone asks, so a change on the official / source site after that stays
// out of our data. The source checks already see such changes race by race
// (scratchings feed, Neds jockey / barrier / weight / runners incl. the
// near-jump re-read, RAS / Neds runners and times, the second source); this
// gathers them per meeting -- races not run yet only -- for a "Re-scrape"
// pill on the grid and one ClickUp message per meeting to the "Wrong field"
// channel, sent again only when a new change shows up. Once the meeting is
// re-scraped (its races' createdAt moves past the message) and nothing is
// left, a short "all in" follows.
const RESCRAPE_CODES = {
  'missing-scratching': 'scratching', 'runner-mismatch': 'runners / jockey / barrier / weight', 'time-mismatch': 'time',
  'source-abandoned': 'abandoned at source', 'missing-race': 'race missing',
};
const RESCRAPE_ALERT_EVERY_MS = 5 * 60 * 1000;
const rescrapeState = { lastRunAt: null, lastError: null, meetings: 0, sent: 0, cleared: 0 };
const rsTime = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo', hour: '2-digit', minute: '2-digit' });
const rescrapeItemKey = (c) => `rsi|${c.raceId}|${c.code}|${c.detail}`;
async function buildRescrape(nowMs) {
  const out = [];
  const today = todayStr();
  for (const dateStr of [today, shiftDateStr(today, 1)]) {
    const docs = await fetchRaceDocs(dateStr, false);
    const scraped = new Map(docs.map((d) => [String(d._id), parseIngestTimestamp(d.createdAt)]));
    const schedule = buildSchedule(docs, dateStr);
    const meetings = new Map();
    for (const m of Object.values(schedule.byDiscipline).flatMap((x) => x.meetings)) {
      const raceIds = Object.values(m.races).filter(Boolean).map((r) => String(r.id));
      const times = raceIds.map((id) => scraped.get(id)).filter(Boolean).map((d) => d.getTime());
      meetings.set(`${m.discipline}|${m.country}|${m.meeting}`, { raceIds, scrapedAt: times.length ? Math.max(...times) : null });
    }
    const byMeeting = new Map();
    for (const i of collectIssues(schedule)) {
      if (!RESCRAPE_CODES[i.code] || i.resulted || i.status === 'abandoned') continue;
      // Sire / dam flags are the horse record, not the race (16 Dec 2026): left out.
      const detail = i.code === 'runner-mismatch' ? String(i.detail || '').replace(/( · )?Sire \/ Dam Mismatched \([^)]*\)/, '').replace(/^ · /, '') : i.detail;
      if (!detail && i.code === 'runner-mismatch') continue;
      const start = Date.parse(i.startUtc || '');
      if (Number.isFinite(start) && start < nowMs - 2 * 60 * 1000) continue; // already off
      if (issueTracker.statusOf(i.key).status === 'fixed') continue;
      const mk = `${i.discipline}|${i.country}|${i.meeting}`;
      if (!byMeeting.has(mk)) {
        const info = meetings.get(mk) || { raceIds: [], scrapedAt: null };
        byMeeting.set(mk, { key: `rs|${dateStr}|${mk}`, date: dateStr, meeting: i.meeting, country: i.country, discipline: i.discipline, raceIds: info.raceIds, scrapedAt: info.scrapedAt, changes: [] });
      }
      byMeeting.get(mk).changes.push({
        raceId: i.raceId, rNo: i.rNo, time: i.time || '', start: Number.isFinite(start) ? start : null, code: i.code,
        what: RESCRAPE_CODES[i.code], detail, firstSeen: dateStr === today ? issueTracker.firstSeen(dateStr, i.key) : null,
      });
    }
    for (const m of byMeeting.values()) {
      m.changes.sort((a, b) => a.rNo - b.rNo);
      const seen = m.changes.map((c) => Date.parse(c.firstSeen || '')).filter(Number.isFinite);
      m.firstChangeAt = seen.length ? Math.min(...seen) : null;
      out.push(m);
    }
  }
  return out.sort((a, b) => (a.changes[0].start || 0) - (b.changes[0].start || 0));
}
function rescrapeMessage(m, nowMs, isNew) {
  const name = `${m.meeting} (${m.country})`;
  const lines = m.changes.map((c) => {
    const togo = c.start != null && c.start - nowMs <= 3 * 60 * 60 * 1000 ? ` · ${Math.max(0, Math.round((c.start - nowMs) / 60000))} min to go` : '';
    return `- R${c.rNo}${c.time ? ` (${c.time}${togo})` : ''}: **${c.what}** — ${c.detail}${isNew(c) ? ' **(new)**' : ''}`;
  });
  const first = m.changes[0];
  const url = raceUrl({ discipline: m.discipline, country: m.country, meeting: m.meeting, date: m.date, rNo: first.rNo });
  return [
    `**[Race Day Dashboard] Re-scrape needed — ${name} · ${disciplineLabel(m.discipline)}**`,
    `${m.scrapedAt ? `Scraped ${rsTime(m.scrapedAt)}` : 'Scrape time unknown'}, the source has changed since:`,
    ...lines,
    `[Open meeting](${PUBLIC_URL}${url})`,
  ].join('\n');
}
async function dispatchRescrapeAlerts() {
  if (!jobOn('rescrape-alerts')) return;
  const nowMs = Date.now();
  const list = await buildRescrape(nowMs);
  rescrapeState.meetings = list.length;
  if (clickup.enabled && WRONG_FIELD_CHANNEL_ID !== 'off') {
    for (const m of list) {
      const isNew = (c) => !alertsSent[rescrapeItemKey(c)];
      if (!m.changes.some(isNew)) continue;
      await clickup.postChat(rescrapeMessage(m, nowMs, isNew), WRONG_FIELD_CHANNEL_ID);
      m.changes.forEach((c) => { alertsSent[rescrapeItemKey(c)] = nowMs; });
      alertsSent[`rso|${m.key}`] = nowMs;
      rescrapeState.sent++;
    }
    // A meeting messaged before with nothing left: "all in" once it's been
    // re-scraped after the message (gone some other way -- ignored, races
    // off -- it just drops quietly).
    const open = new Set(list.map((m) => m.key));
    const scrapedNow = new Map();
    for (const [k, sentAt] of Object.entries(alertsSent)) {
      if (!k.startsWith('rso|')) continue;
      const mk = k.slice(4);
      if (open.has(mk)) continue;
      delete alertsSent[k];
      const [, dateStr, disc, country, ...rest] = mk.split('|');
      const meeting = rest.join('|');
      if (!scrapedNow.has(dateStr)) {
        const docs = await fetchRaceDocs(dateStr, false);
        scrapedNow.set(dateStr, docs);
      }
      const docs = scrapedNow.get(dateStr).filter((d) => d.rDiscipline === disc && d.rCountry === country && d.rCourseDisplayName === meeting);
      const times = docs.map((d) => parseIngestTimestamp(d.createdAt)).filter(Boolean).map((d) => d.getTime());
      const last = times.length ? Math.max(...times) : 0;
      if (last > sentAt) {
        await clickup.postChat(`**[Race Day Dashboard] Re-scraped — ${meeting} (${country})** at ${rsTime(last)}: the source changes are in our data now ✓`, WRONG_FIELD_CHANNEL_ID);
        rescrapeState.cleared++;
      }
    }
    saveAlertsSent(nowMs);
  }
  Object.assign(rescrapeState, { lastRunAt: new Date().toISOString(), lastError: null });
}
setInterval(() => {
  dispatchRescrapeAlerts().catch((err) => { rescrapeState.lastError = err.message; console.warn(`[race-dashboard] WARNING: re-scrape alerts failed: ${err.message}`); });
}, RESCRAPE_ALERT_EVERY_MS);

// For the grid's Re-scrape pills (every login).
app.get('/api/rescrape', async (req, res) => {
  try {
    const nowMs = Date.now();
    const list = await buildRescrape(nowMs);
    res.json({ meetings: list.map((m) => ({ ...m, scrapedAt: m.scrapedAt ? new Date(m.scrapedAt).toISOString() : null, firstChangeAt: m.firstChangeAt ? new Date(m.firstChangeAt).toISOString() : null })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin preview of the ClickUp messages; sends nothing.
app.get('/api/rescrape/preview', requireAdmin, async (req, res) => {
  try {
    const nowMs = Date.now();
    const list = await buildRescrape(nowMs);
    res.type('text/plain; charset=utf-8').send(list.map((m) => rescrapeMessage(m, nowMs, (c) => !alertsSent[rescrapeItemKey(c)])).join('\n\n') || 'No meeting needs a re-scrape right now.');
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// TD pending issues (1 Dec 2026, per Dinesh: "Enda oru prachchana thodarndu
// warudo adella podunga, edawadu oru issue thodarndu 1 week-ku mela varudo
// adaum podunga" -- the "TD Pending Issues" ClickUp channel, made by him).
// Once a day from TD_PENDING_HOUR (DASHBOARD_TIMEZONE) the last 14 race days
// are re-checked against the data as it is now -- an issue still there after
// its race day was never fixed:
//   - keeps coming back: the same check at the same course on 3+ race days;
//   - over a week: still wrong 7+ days after the race.
// Only what's new goes to the channel; a group still there a week after it
// was posted goes again. Checks that only mean something on race day (video,
// speed map, RAS times, runners check) are left out, and so is anything the
// team marked Fixed. Posted keys: td-pending-sent.json in the data folder.
// CLICKUP_TD_PENDING_CHANNEL_ID overrides the channel, "off" stops it.
const TD_PENDING_CHANNEL_ID = process.env.CLICKUP_TD_PENDING_CHANNEL_ID || '2kz0m0zv-13496';
const TD_PENDING_HOUR = Number(process.env.TD_PENDING_HOUR || 10);
const TD_PENDING_DAYS = 14;
const TD_PENDING_REPEAT_DAYS = 3;
const TD_PENDING_OLD_DAYS = 7;
const TD_PENDING_REPOST_DAYS = 7;
const TD_PENDING_SKIP = new Set(['missing-video', 'missing-speed-map', 'time-mismatch', 'runner-mismatch']);
const TD_PENDING_SENT_PATH = path.join(ACTIVITY_LOG_DIR, 'td-pending-sent.json');
let tdPendingSent = { lastDay: null, keys: {} };
try {
  if (fs.existsSync(TD_PENDING_SENT_PATH)) tdPendingSent = { lastDay: null, keys: {}, ...JSON.parse(fs.readFileSync(TD_PENDING_SENT_PATH, 'utf8')) };
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${TD_PENDING_SENT_PATH}: ${err.message} -- starting fresh`);
}
const tdPendingState = { lastRunAt: null, lastError: null, running: false, recurring: 0, old: 0, posted: 0 };
function shortDay(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}
async function buildTdPending(today) {
  const rows = [];
  for (let d = 1; d <= TD_PENDING_DAYS; d++) {
    const date = shiftDateStr(today, -d);
    const { issues } = await currentIssues(date);
    for (const i of issues) {
      if (TD_PENDING_SKIP.has(i.code) || issueTracker.statusOf(i.key).status === 'fixed') continue;
      rows.push({ code: i.code, label: i.label, country: i.country, meeting: i.meeting, rNo: i.rNo, detail: i.detail, date });
    }
  }
  // Keeps coming back: per course, then one line per check + country.
  const byCourse = new Map();
  for (const r of rows) {
    const k = `${r.code}|${r.country}|${r.meeting}`;
    const g = byCourse.get(k) || { key: `rec|${k}`, code: r.code, label: r.label, country: r.country, meeting: r.meeting, dates: new Set(), races: 0, detail: r.detail, last: r.date };
    g.dates.add(r.date);
    g.races++;
    if (r.date >= g.last) { g.last = r.date; g.detail = r.detail; }
    byCourse.set(k, g);
  }
  const recurring = [...byCourse.values()].filter((g) => g.dates.size >= TD_PENDING_REPEAT_DAYS)
    .map((g) => ({ key: g.key, code: g.code, label: g.label, country: g.country, meeting: g.meeting, days: g.dates.size, races: g.races, last: g.last, detail: g.detail }));
  // Over a week: per check + country.
  const cutoff = shiftDateStr(today, -TD_PENDING_OLD_DAYS);
  const byCountry = new Map();
  for (const r of rows.filter((x) => x.date <= cutoff)) {
    const k = `${r.code}|${r.country}`;
    const g = byCountry.get(k) || { key: `old|${k}`, code: r.code, label: r.label, country: r.country, races: 0, courses: new Map(), oldest: r.date, detail: r.detail };
    g.races++;
    g.courses.set(r.meeting, (g.courses.get(r.meeting) || 0) + 1);
    if (r.date < g.oldest) g.oldest = r.date;
    byCountry.set(k, g);
  }
  const old = [...byCountry.values()].map((g) => ({
    key: g.key, code: g.code, label: g.label, country: g.country, races: g.races, oldest: g.oldest, detail: g.detail,
    courses: [...g.courses.entries()].sort((a, b) => b[1] - a[1]).map(([meeting, races]) => ({ meeting, races })),
  })).sort((a, b) => b.races - a.races);
  return { today, recurring, old };
}
function tdPendingMessage(data, keys) {
  const due = (x) => !keys || keys.has(x.key);
  const recGroups = new Map();
  for (const g of data.recurring.filter(due)) {
    const k = `${g.label}|${g.country}`;
    if (!recGroups.has(k)) recGroups.set(k, []);
    recGroups.get(k).push(g);
  }
  const clip = (s) => (String(s || '').length > 140 ? `${String(s).slice(0, 137)}...` : String(s || ''));
  // An example only when it says more than the label and a count ("Missing Jockey (1)").
  const eg = (d) => (!d || /^[^()]*\(\d+\)$/.test(String(d).trim()) ? '' : ` — e.g. ${clip(d)}`);
  const MAX = 25;
  const recLines = [...recGroups.values()].sort((a, b) => b.length - a.length).map((list) => {
    list.sort((a, b) => b.days - a.days);
    return `- **${list[0].label} · ${list[0].country}**: ${list.map((g) => `${g.meeting} (${g.days} days)`).join(', ')}${eg(list[0].detail)}`;
  });
  const oldLines = data.old.filter(due).map((g) => `- **${g.label} · ${g.country}**: ${g.races} race${g.races === 1 ? '' : 's'} since ${shortDay(g.oldest)} (${g.courses.slice(0, 4).map((c) => c.meeting).join(', ')}${g.courses.length > 4 ? ` +${g.courses.length - 4} more` : ''})${eg(g.detail)}`);
  if (!recLines.length && !oldLines.length) return null;
  const more = (n) => (n > MAX ? [`- …and ${n - MAX} more (see the Overview for each day)`] : []);
  return [
    `**[Race Day Dashboard] TD pending issues** — ${feedDayText(data.today)}`,
    ...(recLines.length ? ['', `**Keeps coming back** (same problem at the same course on ${TD_PENDING_REPEAT_DAYS}+ race days, last ${TD_PENDING_DAYS} days)`, ...recLines.slice(0, MAX), ...more(recLines.length)] : []),
    ...(oldLines.length ? ['', `**Not fixed for over a week** (still wrong in the data ${TD_PENDING_OLD_DAYS}+ days after the race)`, ...oldLines.slice(0, MAX), ...more(oldLines.length)] : []),
    '', `[Open Overview](${PUBLIC_URL}/overview)`,
  ].join('\n');
}
async function dispatchTdPending({ force = false } = {}) {
  if (!jobOn('td-pending') || tdPendingState.running) return;
  const today = todayStr();
  if (!force && (tdPendingSent.lastDay === today || localHour() < TD_PENDING_HOUR)) return;
  if (!clickup.enabled || TD_PENDING_CHANNEL_ID === 'off') return;
  tdPendingState.running = true;
  try {
    const data = await buildTdPending(today);
    const nowMs = Date.now();
    const items = [...data.recurring, ...data.old];
    const dueKeys = new Set(items.filter((x) => !tdPendingSent.keys[x.key] || nowMs - Date.parse(tdPendingSent.keys[x.key]) >= TD_PENDING_REPOST_DAYS * 86400000).map((x) => x.key));
    const text = dueKeys.size ? tdPendingMessage(data, dueKeys) : null;
    if (text) {
      await clickup.postChat(text, TD_PENDING_CHANNEL_ID);
      const at = new Date(nowMs).toISOString();
      dueKeys.forEach((k) => { tdPendingSent.keys[k] = at; });
      tdPendingState.posted += dueKeys.size;
    }
    // A group gone for 30 days is forgotten, so it counts as new if it comes back.
    for (const [k, at] of Object.entries(tdPendingSent.keys)) if (nowMs - Date.parse(at) > 30 * 86400000) delete tdPendingSent.keys[k];
    tdPendingSent.lastDay = today;
    fs.writeFileSync(TD_PENDING_SENT_PATH, JSON.stringify(tdPendingSent), 'utf8');
    Object.assign(tdPendingState, { lastRunAt: new Date().toISOString(), lastError: null, recurring: data.recurring.length, old: data.old.length });
  } finally {
    tdPendingState.running = false;
  }
}
setInterval(() => {
  dispatchTdPending().catch((err) => { tdPendingState.lastError = err.message; console.warn(`[race-dashboard] WARNING: TD pending issues failed: ${err.message}`); });
}, 10 * 60 * 1000);
// What the next TD pending post would hold, without posting (master admins).
// What the Not-ready alert would post now, nothing sent. ?min= widens the window.
// Noise report (2 Dec 2026, per Dinesh): which checks the team ignores most
// and which issues go away by themselves, to tighten the rules behind them.
// Read only: the activity log's Ignore actions plus the issue history.
// ?days=14 (1-40), ?format=text for a plain summary.
function ignoreActivity(days) {
  const nowMs = Date.now();
  const since = nowMs - days * 86400000;
  const keys = new Set();
  for (let t = since; t < nowMs; t += 86400000) keys.add(monthKey(new Date(t)));
  keys.add(monthKey(new Date(nowMs)));
  const byCheck = {};
  const byUser = {};
  let total = 0;
  let undone = 0;
  const pattern = (d) => String(d || '').replace(/\d+(\.\d+)?/g, '#').replace(/\s+/g, ' ').trim().slice(0, 120);
  for (const key of keys) {
    for (const e of readEntries(monthFilePath(ACTIVITY_LOG_DIR, key), ADMIN_LOG_TAIL_BYTES)) {
      if (Date.parse(e.time) < since) continue;
      if (e.action === 'undo-confirm' || e.action === 'ticket-unignore') { undone++; continue; }
      if (e.action !== 'confirm' && e.action !== 'ticket-ignore') continue;
      const detail = String(e.detail || '');
      const cut = detail.indexOf(':');
      const check = e.action === 'ticket-ignore' ? 'Ticket' : (cut > 0 ? detail.slice(0, cut) : detail).replace(/ (ignored|un-ignored|checked)$/, '').trim();
      const rest = cut > 0 ? detail.slice(cut + 1).trim() : '';
      const c = byCheck[check] || (byCheck[check] = { check, count: 0, users: {}, items: {} });
      c.count++;
      total++;
      if (e.user) { c.users[e.user] = (c.users[e.user] || 0) + 1; byUser[e.user] = (byUser[e.user] || 0) + 1; }
      // Integrity ignores are "<race>: <text>" -- the text says which check.
      const item = check === 'Integrity check' ? pattern(rest.slice(rest.indexOf(':') + 1)) : pattern(rest);
      if (item) c.items[item] = (c.items[item] || 0) + 1;
    }
  }
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([text, count]) => ({ text, count }));
  return {
    total, undone, byUser,
    byCheck: Object.values(byCheck).sort((a, b) => b.count - a.count).map((c) => ({ check: c.check, count: c.count, users: c.users, top: top(c.items, 5) })),
  };
}

function noiseReportText(r) {
  const lines = [`Noise report · last ${r.days} days (${r.from} to ${r.to})`, ''];
  lines.push(`Ignores: ${r.ignores.total} (undone ${r.ignores.undone})`);
  for (const c of r.ignores.byCheck) {
    lines.push(`- ${c.check}: ${c.count}`);
    for (const t of c.top.slice(0, 3)) lines.push(`    ${t.count}x ${t.text}`);
  }
  lines.push('', 'Issues -- found · gone again within 10 min (flicker) · marked Fixed while still in the data · ran with it · median minutes open:');
  for (const c of r.issues) {
    lines.push(`- ${c.code}: ${c.found} on ${c.days} day(s) · flicker ${c.flicker} (${c.flickerPct}%) · fixed-but-still ${c.markedFixedStill} · ran with ${c.ranWith} · median ${c.medianOpenMin == null ? '-' : c.medianOpenMin}`);
    for (const p of c.patterns.slice(0, 3)) lines.push(`    ${p.count}x ${p.text}`);
  }
  return lines.join('\n');
}

app.get('/api/admin/noise-report', requireAdmin, (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 14, 1), 40);
    const to = todayStr();
    const dates = [];
    for (let i = days - 1; i >= 0; i--) dates.push(shiftDateStr(to, -i));
    const report = { days, from: dates[0], to, ignores: ignoreActivity(days), issues: issueTracker.noiseStats(dates) };
    if (req.query.format === 'text') return res.type('text/plain; charset=utf-8').send(noiseReportText(report));
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/not-ready/preview', requireAdmin, async (req, res) => {
  try {
    const nowMs = Date.now();
    const min = Math.min(Math.max(Number(req.query.min) || NOT_READY_ALERT_MIN, 1), 24 * 60);
    const open = await buildNotReady(nowMs, min);
    res.json({ count: open.length, alreadySent: open.filter((r) => alertsSent[notReadyKey(r)]).length, text: open.length ? notReadyMessage(open, nowMs, min) : '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/td-pending/preview', requireAdmin, async (req, res) => {
  try {
    const data = await buildTdPending(todayStr());
    res.json({ ...data, text: tdPendingMessage(data, null) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Missing meeting alerts (25 Oct 2026, per Dinesh: WOODBINE was in the feed
// and nobody picked it up -- "meetings vandu edukkama irunda oru notification
// warning podunga", click -> Missing Meetings page, naming the meeting).
// Every 5 min the server runs the Missing Meetings check; a feed meeting
// still not on the dashboard (and not ignored) MISSING_ALERT_AFTER_MS after
// it first showed in the feed is pushed once to the users with the Missing
// Meetings section, and stays in their bell (/api/alerts) until it's added
// or ignored. The wait lets the scraper add a new meeting the normal way.
const MISSING_ALERT_EVERY_MS = 5 * 60 * 1000;
const MISSING_ALERT_AFTER_MS = Number(process.env.MISSING_ALERT_AFTER_MIN || 30) * 60 * 1000;
const missingAlertState = { lastRunAt: null, lastError: null, chatError: null, open: [] };
// The ClickUp Chat group for missing meetings: "New Meetings Need to Scrape"
// (25 Oct 2026, made by Dinesh); CLICKUP_MISSING_CHANNEL_ID overrides, "off" stops it.
const MISSING_CHAT_CHANNEL_ID = process.env.CLICKUP_MISSING_CHANNEL_ID || '2kz0m0zv-12476';
// Telegram (25 Oct 2026): a bot that messages Dinesh's phone. The bot token
// and his chat id are set in Portainer (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID),
// never in the code; without both it's off. The token is never logged.
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const telegramState = { lastSentAt: null, lastError: null, sent: 0 };
function telegramEnabled() { return Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID); }
async function sendTelegram(text) {
  let res;
  try {
    res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: String(text).slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new Error(`Telegram not reachable: ${networkReason(err)}`);
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(`Telegram answered ${res.status}${j.description ? `: ${j.description}` : ''}`);
  }
  Object.assign(telegramState, { lastSentAt: new Date().toISOString(), lastError: null, sent: telegramState.sent + 1 });
}
function missingMeetingRecipients() {
  return (authConfig.users || [])
    .filter((u) => u.role === 'admin' || (userType(u) !== 'view' && Array.isArray(u.permissions) && u.permissions.includes('missing')))
    .map((u) => u.username);
}
function feedDayText(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`).toLocaleDateString('en-AU', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' });
}
async function dispatchMissingMeetingAlerts() {
  const data = await getMissingMeetings(false);
  const nowMs = Date.now();
  const open = data.meetings
    .filter((m) => m.status === 'missing' && nowMs - Date.parse(m.firstSeenAt) >= MISSING_ALERT_AFTER_MS)
    .map((m) => ({
      key: `mm|${m.date}|${m.sourceMeetingId}`,
      date: m.date,
      country: m.country,
      course: m.course,
      title: `Missing meeting · ${m.course} (${m.country})`,
      // No "in the feed since" in the message (25 Oct 2026, per Dinesh).
      body: `${feedDayText(m.date)} · ${m.races} races in the feed, not on the dashboard${m.note ? ` (${m.note})` : ''}`,
    }));
  Object.assign(missingAlertState, { open, lastRunAt: new Date(nowMs).toISOString(), lastError: null });
  let sent = false;
  const due = open.filter((a) => !alertsSent[a.key]);
  if (due.length) {
    due.forEach((a) => { alertsSent[a.key] = nowMs; });
    sent = true;
    const recipients = missingMeetingRecipients().filter((u) => push.users().includes(u) && !snoozedAll(u));
    if (recipients.length) {
      const batch = due.length > 3
        ? [{ title: `${due.length} missing meetings`, body: due.slice(0, 4).map((a) => `${a.course} (${a.country}) ${feedDayText(a.date)}`).join('\n') + (due.length > 4 ? '\n…' : ''), url: '/missing-meetings', tag: 'missing-meetings', snooze: { kind: 'mm', ids: due.map((a) => a.key) } }]
        : due.map((a) => ({ title: a.title, body: a.body, url: '/missing-meetings', tag: `mm-${a.key}`, snooze: { kind: 'mm', ids: [a.key] } }));
      for (const p of batch) await push.sendTo(recipients, p);
    }
  }
  // Telegram to Dinesh only, and a ClickUp Chat group for the team (25 Oct
  // 2026, per Dinesh: "Telegram enakku mattu, Click up group-podala appo
  // mattavangalukku kaattum"). Own keys, so one that failed is tried again
  // on the next run. One message per run, every new meeting in it.
  const link = `${PUBLIC_URL}/missing-meetings`;
  const tgDue = telegramEnabled() ? open.filter((a) => !alertsSent[`mmt|${a.key}`]) : [];
  if (tgDue.length) {
    try {
      await sendTelegram(`🚨 ${tgDue.length > 1 ? `${tgDue.length} missing meetings` : 'Missing meeting'}\n\n${tgDue.map((a) => `${a.course} (${a.country})\n${a.body}`).join('\n\n')}\n\n${link}`);
      tgDue.forEach((a) => { alertsSent[`mmt|${a.key}`] = nowMs; });
      sent = true;
    } catch (err) {
      telegramState.lastError = err.message;
    }
  }
  const chatDue = clickup.enabled && MISSING_CHAT_CHANNEL_ID !== 'off' ? open.filter((a) => !alertsSent[`mmc|${a.key}`]) : [];
  if (chatDue.length) {
    try {
      await clickup.postChat(`**[Race Day Dashboard] ${chatDue.length > 1 ? `${chatDue.length} missing meetings` : 'Missing meeting'}** — not on the dashboard\n${chatDue.map((a) => `- **${a.course} (${a.country})** · ${a.body}`).join('\n')}\n[Open Missing Meetings](${link})`, MISSING_CHAT_CHANNEL_ID);
      chatDue.forEach((a) => { alertsSent[`mmc|${a.key}`] = nowMs; });
      missingAlertState.chatError = null;
      sent = true;
    } catch (err) {
      missingAlertState.chatError = `ClickUp Chat: ${err.message}`;
    }
  }
  if (sent) saveAlertsSent(nowMs);
}
function runMissingMeetingAlerts() {
  if (!jobOn('missing-alerts')) return;
  dispatchMissingMeetingAlerts().catch((err) => {
    missingAlertState.lastError = err.message;
    console.warn(`[race-dashboard] WARNING: missing meeting alerts failed: ${err.message}`);
  });
}
setTimeout(runMissingMeetingAlerts, 45 * 1000);
setInterval(runMissingMeetingAlerts, MISSING_ALERT_EVERY_MS);

// --- Missing videos in ClickUp (25 Oct 2026, per Dinesh: "Meeting Start
// aguradukku modalla 2h before videos illanna ... inda chat-ku varanum",
// again at 1 h and 30 min, and an Ignore per race so it stops) ----------
// Every 5 min: each of today's meetings whose first race is 2 h / 1 h /
// 30 min away gets one message in the "Missing Videos" ClickUp Chat group
// listing its races (not run yet) with Missing Video. A race the team
// ignored in the popup isn't listed, and isn't flagged on the dashboard.
// Ignores are kept in video-ignores.json in the data folder, 3 days.
const VIDEO_IGNORE_PATH = path.join(ACTIVITY_LOG_DIR, 'video-ignores.json');
let videoIgnores = {};
try {
  if (fs.existsSync(VIDEO_IGNORE_PATH)) videoIgnores = JSON.parse(fs.readFileSync(VIDEO_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${VIDEO_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}
function applyVideoIgnores(docs) {
  for (const doc of docs) doc.videoIgnored = videoIgnores[doc._id] || null;
}
app.post('/api/race/:raceId/video-ignore', requireWork, (req, res) => {
  const { raceId } = req.params;
  const { ignored, race } = req.body || {};
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `Missing video ignored: ${race || raceId}` });
  if (ignored) videoIgnores[raceId] = { race: race || null, ignoredAt: new Date().toISOString(), ignoredBy: req.session.username };
  else delete videoIgnores[raceId];
  for (const [k, v] of Object.entries(videoIgnores)) if (Date.parse(v.ignoredAt) < Date.now() - 3 * 86400000) delete videoIgnores[k];
  try {
    fs.writeFileSync(VIDEO_IGNORE_PATH, JSON.stringify(videoIgnores, null, 2), 'utf8');
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  res.json({ ok: true, ignored: Boolean(ignored) });
});

const VIDEO_CHAT_CHANNEL_ID = process.env.CLICKUP_VIDEO_CHANNEL_ID || '2kz0m0zv-12496';
const VIDEO_ALERT_MILESTONES = (process.env.VIDEO_ALERT_MILESTONES || '120,60,30').split(',').map(Number).filter((n) => n > 0).sort((a, b) => b - a);
const videoAlertState = { lastRunAt: null, lastError: null, sent: 0 };
async function dispatchVideoAlerts() {
  if (!clickup.enabled || VIDEO_CHAT_CHANNEL_ID === 'off') return;
  const today = todayStr();
  const nowMs = Date.now();
  const { meetings } = await currentIssues(today);
  const parts = [];
  const keys = [];
  for (const m of meetings) {
    const races = Object.entries(m.races).filter(([, r]) => r && r.status !== 'abandoned').map(([n, r]) => ({ ...r, rNo: Number(n) }));
    const starts = races.map((r) => Date.parse(r.startUtc || '')).filter(Number.isFinite);
    if (!starts.length) continue;
    const mins = (Math.min(...starts) - nowMs) / 60000;
    if (!(mins > 0)) continue;
    // The latest one passed: a restart in between doesn't send the earlier one.
    const milestone = VIDEO_ALERT_MILESTONES.filter((x) => mins <= x).pop();
    if (milestone == null) continue;
    const key = `mv|${today}|${m.country}|${m.meeting}|${milestone}`;
    if (alertsSent[key]) continue;
    const missing = races.filter((r) => r.missingVideo && !(Date.parse(r.startUtc || '') <= nowMs)).sort((a, b) => a.rNo - b.rNo);
    if (!missing.length) continue;
    keys.push(key);
    const first = races.slice().sort((a, b) => a.rNo - b.rNo)[0];
    const link = first ? `${PUBLIC_URL}${raceUrl({ discipline: m.discipline || 'T', country: m.country, meeting: m.meeting, date: today, rNo: first.rNo })}` : PUBLIC_URL;
    // The races as ranges ("R4–R8", "all races (R1–R8)") and only the first
    // one's start time and how long until it starts (25 Oct 2026, per
    // Dinesh: "Race 4 to R8 missing na Race 4 start agura time mattu podu").
    const left = Math.max(0, Math.round((Date.parse(missing[0].startUtc) - nowMs) / 60000));
    const inText = left >= 60 ? `${Math.floor(left / 60)} h${left % 60 ? ` ${left % 60} min` : ''}` : `${left} min`;
    const runs = [];
    for (const r of missing) {
      const last = runs[runs.length - 1];
      if (last && r.rNo === last[1] + 1) last[1] = r.rNo;
      else runs.push([r.rNo, r.rNo]);
    }
    const list = runs.map(([a, b]) => (a === b ? `R${a}` : `R${a}–R${b}`)).join(', ');
    const all = missing.length === races.length;
    parts.push(`**${m.meeting} (${m.country})** · no video: ${all ? `all races (${list})` : list}\n`
      + `${all ? 'First race ' : ''}R${missing[0].rNo}${missing[0].label ? ` ${missing[0].label}` : ''} · starts in ${inText}\n[Open meeting](${link})`);
  }
  if (!parts.length) return;
  await clickup.postChat(`**[Race Day Dashboard] Missing videos**\n\n${parts.join('\n\n')}`, VIDEO_CHAT_CHANNEL_ID);
  keys.forEach((k) => { alertsSent[k] = nowMs; });
  videoAlertState.sent += parts.length;
  saveAlertsSent(nowMs);
}
function runVideoAlerts() {
  if (!jobOn('video-alerts')) return;
  dispatchVideoAlerts()
    .then(() => Object.assign(videoAlertState, { lastRunAt: new Date().toISOString(), lastError: null }))
    .catch((err) => {
      videoAlertState.lastError = err.message;
      console.warn(`[race-dashboard] WARNING: missing video alerts failed: ${err.message}`);
    });
}
setTimeout(runVideoAlerts, 75 * 1000);
setInterval(runVideoAlerts, 5 * 60 * 1000);

// --- Snooze (25 Oct 2026, per Dinesh: "notification snooz aagura madhiri",
// draft OK'd) --------------------------------------------------------------
// Snooze 10 / 30 min on an alert (the notification's buttons, or the bell)
// brings it back to that user after the time, only if it's still open: the
// race is still in the alerts with an issue, the meeting is still missing.
// "Snooze all" in the bell stops that user's pushes and pop-ups for 30 min,
// 1 h or 2 h; what comes in meanwhile still shows in the bell. Kept in
// alert-snooze.json in the data folder.
const ALERT_SNOOZE_PATH = path.join(ACTIVITY_LOG_DIR, 'alert-snooze.json');
let alertSnooze = { all: {}, items: [] };
try {
  if (fs.existsSync(ALERT_SNOOZE_PATH)) alertSnooze = { ...alertSnooze, ...JSON.parse(fs.readFileSync(ALERT_SNOOZE_PATH, 'utf8')) };
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${ALERT_SNOOZE_PATH}: ${err.message} -- starting with no snoozes`);
}
function saveAlertSnooze() {
  const nowMs = Date.now();
  alertSnooze.items = alertSnooze.items.filter((s) => s.dueAt > nowMs - 24 * 60 * 60 * 1000);
  for (const [u, t] of Object.entries(alertSnooze.all)) if (t <= nowMs) delete alertSnooze.all[u];
  try { fs.writeFileSync(ALERT_SNOOZE_PATH, JSON.stringify(alertSnooze), 'utf8'); } catch (err) { /* next save */ }
}
function snoozedAll(username, nowMs = Date.now()) {
  return (alertSnooze.all[username] || 0) > nowMs;
}
function cleanSnoozeItem(item) {
  if (!item || !['race', 'mm', 'cf'].includes(item.kind)) return null;
  const ids = (Array.isArray(item.ids) ? item.ids : []).map((x) => String(x).slice(0, 120)).filter(Boolean).slice(0, 20);
  if (!ids.length) return null;
  const str = (v, n) => String(v || '').slice(0, n);
  const url = str(item.url, 300);
  return { kind: item.kind, ids, title: str(item.title, 200), body: str(item.body, 600), url: url.startsWith('/') ? url : '/', tag: str(item.tag, 120) };
}
function addSnooze(username, item, minutes) {
  // Snoozing the same alert again moves it, rather than adding a second.
  alertSnooze.items = alertSnooze.items.filter((s) => !(s.user === username && !s.deliveredAt && s.kind === item.kind && s.ids.join('|') === item.ids.join('|')));
  const entry = { id: crypto.randomBytes(6).toString('hex'), user: username, ...item, dueAt: Date.now() + minutes * 60 * 1000, deliveredAt: null, dropped: false };
  alertSnooze.items.push(entry);
  saveAlertSnooze();
  return entry;
}
function snoozeStillOpen(s, alerts) {
  if (s.kind === 'mm') return s.ids.some((k) => missingAlertState.open.some((a) => a.key === k));
  if (s.kind === 'cf') return s.ids.some((k) => commentFactState.open.some((a) => a.key === k));
  return s.ids.some((id) => alerts.races.some((r) => r.raceId === id && r.issues.length));
}
async function deliverSnoozed() {
  const nowMs = Date.now();
  const due = alertSnooze.items.filter((s) => !s.deliveredAt && s.dueAt <= nowMs);
  if (!due.length) return;
  const alerts = due.some((s) => s.kind === 'race') ? await buildAlerts() : { races: [] };
  for (const s of due) {
    if (snoozedAll(s.user, nowMs)) { s.dueAt = alertSnooze.all[s.user]; continue; }
    s.deliveredAt = nowMs;
    s.dropped = !snoozeStillOpen(s, alerts);
    if (!s.dropped && push.users().includes(s.user)) {
      await push.sendTo([s.user], { title: `⏰ ${s.title}`, body: s.body, url: s.url, tag: s.tag, snooze: { kind: s.kind, ids: s.ids } });
    }
  }
  saveAlertSnooze();
}
setInterval(() => {
  deliverSnoozed().catch((err) => console.warn(`[race-dashboard] WARNING: snoozed alerts failed: ${err.message}`));
}, 60 * 1000);
// For /api/alerts: this user's snooze-all, what's snoozed, and snoozed
// alerts that came back in the last 15 min (the page pops those up itself
// when this device has no push).
function snoozeInfo(username) {
  const nowMs = Date.now();
  const mine = alertSnooze.items.filter((s) => s.user === username);
  return {
    snoozedUntil: snoozedAll(username, nowMs) ? new Date(alertSnooze.all[username]).toISOString() : null,
    snoozed: mine.filter((s) => !s.deliveredAt).map((s) => ({ kind: s.kind, ids: s.ids, dueAt: new Date(s.dueAt).toISOString() })),
    reminders: mine.filter((s) => s.deliveredAt && !s.dropped && s.deliveredAt > nowMs - 15 * 60 * 1000)
      .map((s) => ({ id: s.id, kind: s.kind, ids: s.ids, title: s.title, body: s.body, url: s.url, tag: s.tag })),
  };
}
function snoozeRequest(username, body, res) {
  if (body.item) {
    const minutes = [10, 30].includes(Number(body.minutes)) ? Number(body.minutes) : null;
    const item = cleanSnoozeItem(body.item);
    if (!minutes || !item) return res.status(400).json({ error: 'minutes (10 or 30) and an alert are required' });
    const entry = addSnooze(username, item, minutes);
    return res.json({ ok: true, dueAt: new Date(entry.dueAt).toISOString() });
  }
  const minutes = Number(body.minutes);
  if (![0, 30, 60, 120].includes(minutes)) return res.status(400).json({ error: 'minutes must be 0, 30, 60 or 120' });
  if (minutes) alertSnooze.all[username] = Date.now() + minutes * 60 * 1000;
  else delete alertSnooze.all[username];
  saveAlertSnooze();
  return res.json({ ok: true, snoozedUntil: minutes ? new Date(alertSnooze.all[username]).toISOString() : null });
}
// The bell: one alert ({ item, minutes }) or every alert ({ minutes }, 0 = back on).
app.post('/api/alerts/snooze', requirePermission('overview'), (req, res) => {
  snoozeRequest(req.session.username, req.body || {}, res);
});
// A notification's Snooze button (service worker): the login when there is
// one, otherwise whose device the push subscription is. One alert only.
app.post('/api/alerts/snooze-push', (req, res) => {
  const body = req.body || {};
  const sessionUser = req.session && req.session.loggedIn ? findUser(req.session.username) : null;
  const username = sessionUser ? sessionUser.username : push.userOf(String(body.endpoint || ''));
  if (!username) return res.status(401).json({ error: 'Unknown device' });
  if (!body.item) return res.status(400).json({ error: 'an alert is required' });
  snoozeRequest(username, body, res);
});

// UK / US runner-comment problems -> admins only (19 Oct 2026, per Dinesh:
// "UK and US vertionla edawadu issue irunda enakku personal ha admin-ku
// mattu oru notification podunga"). The dashboard shows the AU comments and
// warns about those as usual. Every 5 minutes, today's and tomorrow's races
// not run yet: one push per race + version, again only if what's wrong
// changes. Pushed to the admins' devices that turned alerts on (bell).
const COMMENT_VERSION_EVERY_MS = 5 * 60 * 1000;
function commentVersionText(v) {
  const parts = [];
  if (v.tabWrong.length) parts.push(`Comment tab wrong: ${v.tabWrong.map((c) => `${c.name} says ${c.says}, now ${c.now}`).join('; ')}`);
  if (v.missing.length) parts.push(`Missing comment: ${v.missing.join(', ')}`);
  return parts.join(' · ');
}
async function dispatchCommentVersionAlerts() {
  const admins = (authConfig.users || []).filter((u) => u.role === 'admin').map((u) => u.username).filter((u) => push.users().includes(u) && !snoozedAll(u));
  if (!admins.length) return;
  const nowMs = Date.now();
  const today = todayStr();
  const due = [];
  for (const dateStr of [today, shiftDate(today, 1)]) {
    const { meetings } = await currentIssues(dateStr);
    for (const m of meetings) {
      for (const [rNo, race] of Object.entries(m.races)) {
        if (!race || !race.commentVersionIssues || !race.commentVersionIssues.length || race.resultString) continue;
        if (!(Date.parse(race.startUtc || '') > nowMs)) continue;
        for (const v of race.commentVersionIssues) {
          const text = commentVersionText(v);
          const key = `cv|${race.id}|${v.style}|${crypto.createHash('sha1').update(text).digest('hex').slice(0, 12)}`;
          if (alertsSent[key]) continue;
          alertsSent[key] = nowMs;
          due.push({
            title: `${v.style} comments issue · ${m.meeting} R${rNo} (${m.country})`, body: text,
            url: raceUrl({ discipline: m.discipline, country: m.country, meeting: m.meeting, date: dateStr, rNo: Number(rNo) }), tag: `cv-${race.id}-${v.style}`,
          });
        }
      }
    }
  }
  if (due.length) {
    const batch = due.length > 3
      ? [{ title: `${due.length} UK / US comment issues`, body: due.slice(0, 5).map((d) => d.title.replace(' comments issue', '')).join('\n') + (due.length > 5 ? '\n…' : ''), url: '/', tag: 'comment-versions' }]
      : due;
    for (const p of batch) await push.sendTo(admins, p);
    alertDispatch.commentVersionSent = (alertDispatch.commentVersionSent || 0) + due.length;
  }
  saveAlertsSent(nowMs);
}
setInterval(() => {
  dispatchCommentVersionAlerts().catch((err) => { alertDispatch.lastError = `UK/US comment check: ${err.message}`; });
}, COMMENT_VERSION_EVERY_MS);

// Comment fact check in the background (27 Oct 2026, per Dinesh: "enakku
// mattu"): every 10 min, Thoroughbred races not run yet in the next 12 h,
// today and tomorrow. A race is checked again only when its comments change
// (or after an hour, for new form lines). The findings are on the Comment
// Checks page (per Dinesh: "wera oru pagela", not in the bell); each new one
// is pushed to the master admins only, opening that page.
const COMMENT_FACT_EVERY_MS = 10 * 60 * 1000;
// 48 h, today and tomorrow (28 Oct 2026: Vaal R4 for the next day showed in
// the popup but not on the page with 12 h).
const COMMENT_FACT_WINDOW_MS = 48 * 60 * 60 * 1000;
const commentFactState = { lastRunAt: null, lastError: null, races: 0, open: [], byRace: new Map(), running: false };
// Ignore (28 Oct 2026, per Dinesh: "comments issue adu issue ilannu thonuna
// adukku ignore button podunga"): one finding per key, kept 3 days in
// comment-check-ignores.json. An ignored finding is greyed on the page (with
// Undo), left out of the popup box and never pushed.
const COMMENT_FACT_IGNORE_PATH = path.join(ACTIVITY_LOG_DIR, 'comment-check-ignores.json');
let commentFactIgnores = {};
try {
  if (fs.existsSync(COMMENT_FACT_IGNORE_PATH)) commentFactIgnores = JSON.parse(fs.readFileSync(COMMENT_FACT_IGNORE_PATH, 'utf8'));
} catch (err) {
  console.warn(`[race-dashboard] WARNING: could not read ${COMMENT_FACT_IGNORE_PATH}: ${err.message} -- starting with an empty list`);
}
function commentFactKey(raceId, f) {
  return `${raceId}|${f.tab}|${f.where}|${f.claim}|${f.quote}`;
}
// One ClickUp ticket per kind of comment issue, not per race (30 Oct 2026,
// per Dinesh: "same comment issue naraya racesku warudu"): issue key
// "comment-type|<claim slug>". While it's open, that kind of finding is
// hidden on every race (dashboard, popup, pushes; greyed on the page); once
// it's Done the check shows whatever is still wrong again, ready for a new
// ticket. Read from tickets.json + ClickUp at most once a minute.
function commentTypeSlug(claim) {
  return String(claim || '').toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-+|-+$/g, '');
}
let commentTypeTickets = { at: 0, bySlug: new Map() };
async function refreshCommentTypeTickets(force) {
  if (!clickup.enabled) return commentTypeTickets.bySlug;
  if (!force && Date.now() - commentTypeTickets.at < 60 * 1000) return commentTypeTickets.bySlug;
  const bySlug = new Map();
  for (const key of Object.keys(clickup.store().byIssue || {})) {
    if (!key.startsWith('comment-type|')) continue;
    const t = await clickup.ticketForIssue(key).catch(() => null);
    if (t) bySlug.set(key.slice('comment-type|'.length), { id: t.id, url: t.url, statusLabel: t.statusLabel });
  }
  commentTypeTickets = { at: Date.now(), bySlug };
  return bySlug;
}
function commentFactCovered(f) {
  return commentTypeTickets.bySlug.has(commentTypeSlug(f.claim));
}
function masterAdminUsers() {
  return (authConfig.users || []).filter((u) => u.role === 'admin' && MASTER_ADMINS.includes(String(u.username).toLowerCase())).map((u) => u.username);
}
function commentFactLine(f) {
  return `${f.tab != null ? `#${f.tab} ` : ''}${f.horse} (${f.where}): "${f.quote}" — ${f.why}`;
}
// --- Horse profile past runs (13 Nov 2026, per Dinesh: "Is This Thing On
// ... past runs update pannitte, but dashboardla innu 3 past da kaattudu")
// The admin's horse profile (`horses`, _id = the runnerId, gzipped JSON in
// `data`: data.profileDetailsInfo.previousRun) can have runs the race card's
// FormLines don't -- added or fixed after the card was made (Is This Thing On:
// 9 there, 3 on the card). Those are added to the runner's past races
// (fromProfile), newest first, for the popup and the comment checks. A run
// already on the card (same date) is left as the card has it.
const PROFILE_RUNS_TTL_MS = 5 * 60 * 1000;
const profileRunsCache = new Map(); // runnerId -> { at, runs }
async function profileRunsFor(runnerIds) {
  const out = new Map();
  const need = [];
  for (const id of new Set(runnerIds.filter(Boolean))) {
    const hit = profileRunsCache.get(id);
    if (hit && Date.now() - hit.at < PROFILE_RUNS_TTL_MS) out.set(id, hit.runs);
    else need.push(id);
  }
  if (need.length) {
    const docs = await (await getClient()).db().collection('horses').find({ _id: { $in: need } }).project({ data: 1 }).toArray();
    const byId = new Map(docs.map((d) => [d._id, d]));
    for (const id of need) {
      let runs = [];
      try {
        const raw = byId.get(id) && byId.get(id).data;
        const json = raw ? JSON.parse(zlib.gunzipSync(Buffer.from(String(raw), 'base64')).toString('utf8')) : null;
        const prev = json && json.data && json.data.profileDetailsInfo && json.data.profileDetailsInfo.previousRun;
        runs = (Array.isArray(prev) ? prev : []).filter((p) => p && p.meetingDate).map((p) => ({
          Date: String(p.meetingDate).slice(0, 10),
          Course: p.meetingName || '',
          FinishPosition: Number(p.finishPosition) > 0 ? Number(p.finishPosition) : null,
          Distance: p.eventDistance ? Number(p.eventDistance) || p.eventDistance : null,
          JockeyName: (p.jockey && p.jockey.name) || null,
          Type: p.isTrial ? 'TRIAL' : 'RACE',
          fromProfile: true,
        }));
      } catch (err) { /* a profile that can't be read adds nothing */ }
      profileRunsCache.set(id, { at: Date.now(), runs });
      out.set(id, runs);
    }
    if (profileRunsCache.size > 20000) for (const [k, v] of profileRunsCache) if (Date.now() - v.at > PROFILE_RUNS_TTL_MS) profileRunsCache.delete(k);
  }
  return out;
}
// A namesake's runs (13 Nov 2026, Comment Checks live): some horse profiles,
// and their runnerId, are shared by two horses of the same name in different
// countries -- Barcelo (Panama) had a Brisbane Barcelo's Eagle Farm runs,
// Lady Coco (Uttoxeter) a WA mare's, Silk Sonic (Toowoomba) Gavea's. The
// race card's form lines are the right horse's, so a profile run at a course
// that is only ever in another part of the world than this race and the card's
// runs is left out. Course -> countries comes from the meetings, once a day;
// a course we don't know is kept.
const COUNTRY_ALIAS = { GBR: 'GB', UK: 'GB', 'UNITED KINGDOM': 'GB', IRL: 'IRE', FRA: 'FR', ITA: 'ITY', DEU: 'GER', ARE: 'UAE', ZAF: 'SAF', NZL: 'NZ', PA: 'PAN', 'KOREA, REPUBLIC OF': 'KOR', JAP: 'JPN', HKG: 'HK', BRA: 'BRZ' };
// Horses move between these freely, so they count as one place.
const COUNTRY_REGION = { GB: 'EU', IRE: 'EU', FR: 'EU', GER: 'EU', ITY: 'EU', SPA: 'EU', ESP: 'EU', BEL: 'EU', NOR: 'EU', SWE: 'EU', DEN: 'EU', CZE: 'EU', POL: 'EU', AUS: 'ANZ', NZ: 'ANZ', USA: 'NAM', CAN: 'NAM' };
const regionOf = (country) => {
  const c = String(country || '').trim().toUpperCase();
  if (!c) return null;
  const code = COUNTRY_ALIAS[c] || c;
  return COUNTRY_REGION[code] || code;
};
const COURSE_REGIONS_TTL_MS = 24 * 60 * 60 * 1000;
let courseRegionsCache = { at: 0, map: new Map(), loading: null };
async function courseRegions() {
  if (Date.now() - courseRegionsCache.at < COURSE_REGIONS_TTL_MS) return courseRegionsCache.map;
  if (!courseRegionsCache.loading) {
    courseRegionsCache.loading = (async () => {
      try {
        const rows = await (await getClient()).db().collection('meetings').aggregate([
          { $match: { mCourseDisplayName: { $nin: [null, ''] } } },
          { $group: { _id: '$mCourseDisplayName', c: { $addToSet: '$mCountry' } } },
        ]).toArray();
        const map = new Map();
        for (const row of rows) {
          const key = courseKey(row._id);
          if (!key) continue;
          const set = map.get(key) || new Set();
          for (const c of row.c || []) { const r = regionOf(c); if (r) set.add(r); }
          if (set.size) map.set(key, set);
        }
        courseRegionsCache = { at: Date.now(), map, loading: null };
      } catch (err) {
        // Try again in 10 minutes; until then nothing is left out.
        courseRegionsCache = { at: Date.now() - COURSE_REGIONS_TTL_MS + 10 * 60 * 1000, map: courseRegionsCache.map, loading: null };
      }
    })();
  }
  await courseRegionsCache.loading;
  return courseRegionsCache.map;
}
// The places a course is in: its own name, else a known course it starts or
// is the start of ("Belmont" -> BELMONT PARK, "Sunshine Coast@Inner Track"
// -> SUNSHINE COAST), "Mount" written "Mt". null when not known.
const profileCourseKey = (name) => courseKey(String(name || '').replace(/\bmount\b/gi, 'Mt').replace(/\bsaint\b/gi, 'St'));
const regionsAtCache = new WeakMap();
function regionsAt(regions, course) {
  const key = profileCourseKey(course);
  if (!key) return null;
  if (regions.has(key)) return regions.get(key);
  let memo = regionsAtCache.get(regions);
  if (!memo) { memo = new Map(); regionsAtCache.set(regions, memo); }
  if (memo.has(key)) return memo.get(key);
  let found = null;
  if (key.length >= 5) {
    for (const [k, set] of regions) {
      if (k.length >= 5 && (k.startsWith(key) || key.startsWith(k))) {
        found = found || new Set();
        for (const r of set) found.add(r);
      }
    }
  }
  memo.set(key, found);
  return found;
}
const dayMs = (iso) => Date.parse(String(iso || '').slice(0, 10));
function withProfileRuns(formLines, profileRuns, raceCountry, regions) {
  const lines = Array.isArray(formLines) ? formLines : [];
  if (!profileRuns || !profileRuns.length) return lines;
  const have = new Set(lines.map((x) => String(x.Date || '').slice(0, 10)));
  // The profile can date a run a day off the card (Release The Beast:
  // Cheltenham 12 Mar on the profile, 11 Mar on the card) -- the same run.
  const sameRun = (p) => lines.some((l) => profileCourseKey(l.Course) === profileCourseKey(p.Course) && Math.abs(dayMs(l.Date) - dayMs(p.Date)) <= 86400000);
  let extra = profileRuns.filter((p) => !have.has(p.Date) && !sameRun(p));
  if (extra.length && regions && regions.size) {
    const allowed = new Set();
    const own = regionOf(raceCountry);
    if (own) allowed.add(own);
    for (const l of lines) for (const r of regionsAt(regions, l.Course) || []) allowed.add(r);
    if (allowed.size) {
      extra = extra.filter((p) => {
        const at = regionsAt(regions, p.Course);
        return !at || [...at].some((r) => allowed.has(r));
      });
    }
  }
  if (!extra.length) return lines;
  return [...lines, ...extra].sort((a, b) => String(b.Date || '').localeCompare(String(a.Date || '')));
}

// raceId -> runnerId -> { pastRaces, performanceStatistics }, and the race's
// class, from the racecards (AU variant first; the newest 8 form lines), plus
// the horse profile's runs the card doesn't have (profileRunsFor).
async function racecardFormFor(raceIds, countryByRace = new Map()) {
  const cards = await (await getClient()).db().collection('racecards').aggregate([
    { $match: { RaceId: { $in: raceIds } } },
    { $project: {
      RaceId: 1, Style: 1, RaceClass: 1,
      Runners: { $map: { input: { $ifNull: ['$Runners', []] }, as: 'r', in: {
        RunnerId: '$$r.RunnerId', PerformanceStatistics: '$$r.PerformanceStatistics', Form: '$$r.Form', FormLines: { $slice: [{ $ifNull: ['$$r.FormLines', []] }, 8] },
      } } },
    } },
  ]).toArray();
  cards.sort((a, b) => (b.Style === 'AU' ? 1 : 0) - (a.Style === 'AU' ? 1 : 0));
  const out = new Map();
  for (const card of cards) {
    if (!out.has(card.RaceId)) out.set(card.RaceId, { raceClass: card.RaceClass || '', runners: new Map() });
    const race = out.get(card.RaceId);
    for (const r of card.Runners) {
      const have = race.runners.get(r.RunnerId);
      if (!have) race.runners.set(r.RunnerId, { pastRaces: r.FormLines || [], performanceStatistics: r.PerformanceStatistics || null, formFigures: r.Form || null });
      else {
        if (!have.pastRaces.length && (r.FormLines || []).length) have.pastRaces = r.FormLines;
        if (!have.performanceStatistics && r.PerformanceStatistics) have.performanceStatistics = r.PerformanceStatistics;
        if (!have.formFigures && r.Form) have.formFigures = r.Form;
      }
    }
  }
  const profiles = await profileRunsFor([...out.values()].flatMap((race) => [...race.runners.keys()])).catch(() => new Map());
  const regions = await courseRegions().catch(() => new Map());
  for (const [raceId, race] of out) for (const [id, r] of race.runners) r.pastRaces = withProfileRuns(r.pastRaces, profiles.get(id), countryByRace.get(raceId), regions);
  return out;
}
function startMs(doc) {
  const raw = String(doc.rScheduleTimeUTC || '');
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(raw) ? raw : `${raw}Z`);
}
// A race's line on the Comment Checks page (and its push), or null.
function commentFactEntry(d, facts) {
  if (!facts.length) return null;
  // Ignored ones stay on the page (with Undo) but aren't pushed.
  const lines = facts.filter((f) => !commentFactIgnores[commentFactKey(d._id, f)] && !commentFactCovered(f)).map(commentFactLine);
  return {
    key: lines.length ? `cf|${d._id}|${crypto.createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 12)}` : null,
    raceId: d._id, date: d.rDate, meeting: d.rCourseDisplayName, country: d.rCountry, rNo: d.rNo, time: (parseClock(d.rScheduleTime) || {}).label || '',
    startUtc: new Date(startMs(d)).toISOString(),
    raceUrl: raceUrl({ discipline: d.rDiscipline, country: d.rCountry, meeting: d.rCourseDisplayName, date: d.rDate, rNo: d.rNo }),
    title: `Comment check · ${d.rCourseDisplayName} R${d.rNo} (${d.rCountry})`,
    body: lines.join('\n'),
    lines,
    facts,
  };
}
// A race opened in the popup is checked on its freshest comments: the page
// follows straight away (28 Oct 2026) instead of at the next run.
function syncCommentFactsFrom(doc) {
  const had = commentFactState.byRace.get(doc._id);
  const listed = commentFactState.open.some((a) => a.raceId === doc._id);
  if (!had && !listed && !doc.commentFacts.length) return;
  if (!(startMs(doc) > Date.now())) return;
  commentFactState.byRace.set(doc._id, { hash: null, at: Date.now(), facts: doc.commentFacts });
  const entry = commentFactEntry(doc, doc.commentFacts);
  commentFactState.open = commentFactState.open.filter((a) => a.raceId !== doc._id).concat(entry ? [entry] : [])
    .sort((a, b) => a.startUtc.localeCompare(b.startUtc));
}
async function dispatchCommentFactAlerts() {
  if (commentFactState.running || !jobOn('comment-facts')) return;
  commentFactState.running = true;
  try {
    const nowMs = Date.now();
    const today = todayStr();
    const races = [];
    for (const dateStr of [today, shiftDate(today, 1)]) {
      for (const d of await fetchRaceDocs(dateStr, false)) {
        if (d.rDiscipline !== 'T' || d.isAbandoned || d.resultString || String(d.rStatus || '').toUpperCase() === 'ABANDONED') continue;
        const start = startMs(d);
        if (!(start > nowMs && start < nowMs + COMMENT_FACT_WINDOW_MS)) continue;
        if (!d.raceComment && !(d.runners || []).some((r) => r.runnerComment)) continue;
        races.push(d);
      }
    }
    // Races with findings: their comments fresh from the racecard API first,
    // so a fixed comment leaves the page at the next run (28 Oct 2026, per
    // Dinesh: Dawwaas fixed but still shown -- the 10-minute copy lagged).
    const flagged = races.filter((d) => ((commentFactState.byRace.get(d._id) || {}).facts || []).length);
    // One at a time, not one read in the last 2 minutes, and none while both
    // API copies rest (16 Nov 2026, the 429s).
    for (const d of flagged) {
      const had = racecardApi.byRace.get(d._id);
      if (had && Date.now() - had.at < 2 * 60 * 1000) continue;
      if (racecardRestingUntil()) break;
      await fetchRacecardCard(d._id).then((card) => applyRacecardApi(d, card)).catch(() => null);
      await new Promise((r) => setTimeout(r, RACECARD_API_GAP_MS));
    }
    const hashOf = (d) => crypto.createHash('sha1').update([d.raceComment || '', ...(d.runners || []).map((r) => `${r.tabNo}|${r.isScratched ? 'S' : ''}|${r.runnerComment || ''}`)].join('\n')).digest('hex');
    const todo = races.filter((d) => {
      const had = commentFactState.byRace.get(d._id);
      return !had || had.hash !== hashOf(d) || nowMs - had.at > 60 * 60 * 1000;
    });
    for (let i = 0; i < todo.length; i += 20) {
      const batch = todo.slice(i, i + 20);
      const form = await racecardFormFor(batch.map((d) => d._id), new Map(batch.map((d) => [d._id, d.rCountry])));
      for (const d of batch) {
        const card = form.get(d._id) || { raceClass: '', runners: new Map() };
        const runners = (d.runners || []).map((r) => ({ ...r, ...(card.runners.get(r.runnerId) || { pastRaces: [], performanceStatistics: null, formFigures: null }) }));
        commentFactState.byRace.set(d._id, { hash: hashOf(d), at: nowMs, facts: commentFactsFor({ ...d, runners }, card.raceClass) });
      }
    }
    const live = new Set(races.map((d) => d._id));
    for (const id of commentFactState.byRace.keys()) if (!live.has(id)) commentFactState.byRace.delete(id);
    await refreshCommentTypeTickets(true);
    const open = [];
    for (const d of races) {
      const entry = commentFactEntry(d, (commentFactState.byRace.get(d._id) || {}).facts || []);
      if (entry) open.push(entry);
    }
    open.sort((a, b) => a.startUtc.localeCompare(b.startUtc));
    Object.assign(commentFactState, { open, races: races.length, lastRunAt: new Date(nowMs).toISOString(), lastError: null });
    const due = open.filter((a) => a.key && !alertsSent[a.key]);
    if (!due.length) return;
    due.forEach((a) => { alertsSent[a.key] = nowMs; });
    saveAlertsSent(nowMs);
    const recipients = masterAdminUsers().filter((u) => push.users().includes(u) && !snoozedAll(u));
    if (!recipients.length) return;
    const batch = due.length > 3
      ? [{ title: `${due.length} comment checks`, body: due.slice(0, 5).map((a) => a.title.replace('Comment check · ', '')).join('\n') + (due.length > 5 ? '\n…' : ''), url: '/comment-checks', tag: 'comment-facts', snooze: { kind: 'cf', ids: due.map((a) => a.key) } }]
      : due.map((a) => ({ title: a.title, body: a.body, url: '/comment-checks', tag: `cf-${a.raceId}`, snooze: { kind: 'cf', ids: [a.key] } }));
    for (const p of batch) await push.sendTo(recipients, p);
  } catch (err) {
    commentFactState.lastError = err.message;
    console.warn(`[race-dashboard] WARNING: comment fact check failed: ${err.message}`);
  } finally {
    commentFactState.running = false;
  }
}
setTimeout(dispatchCommentFactAlerts, 90 * 1000);
setInterval(dispatchCommentFactAlerts, COMMENT_FACT_EVERY_MS);

// Big weight differences to the master admins only (28 Oct 2026, per
// Dinesh: "modalla enakku mattu warning podunga"): after each runners /
// jockey check, one push per race not run yet with a weight difference not
// sent before (today and tomorrow). Off once WEIGHT_ISSUES=all makes them
// normal runner issues.
async function dispatchWeightAlerts() {
  if (WEIGHT_ISSUES_FOR_ALL) return;
  const nowMs = Date.now();
  const today = todayStr();
  const due = [];
  for (const dateStr of [today, shiftDate(today, 1)]) {
    for (const d of await fetchRaceDocs(dateStr, false)) {
      if (!d.weightChecks || !d.weightChecks.length || d.resultString || !(startMs(d) > nowMs)) continue;
      const fresh = d.weightChecks.filter((w) => !alertsSent[`wt|${d._id}|${w.tab}|${w.text}`]);
      if (!fresh.length) continue;
      fresh.forEach((w) => { alertsSent[`wt|${d._id}|${w.tab}|${w.text}`] = nowMs; });
      due.push({
        title: `Weight check · ${d.rCourseDisplayName} R${d.rNo} (${d.rCountry})`,
        body: fresh.map((w) => `#${w.tab} ${w.horse}: ${w.text}`).join('\n'),
        url: raceUrl({ discipline: d.rDiscipline, country: d.rCountry, meeting: d.rCourseDisplayName, date: d.rDate, rNo: d.rNo }),
        tag: `wt-${d._id}`,
      });
    }
  }
  if (!due.length) return;
  saveAlertsSent(nowMs);
  const recipients = masterAdminUsers().filter((u) => push.users().includes(u) && !snoozedAll(u));
  if (!recipients.length) return;
  const batch = due.length > 3
    ? [{ title: `${due.length} races with weight differences`, body: due.slice(0, 5).map((p) => p.title.replace('Weight check · ', '')).join('\n') + (due.length > 5 ? '\n…' : ''), url: '/', tag: 'weight-checks' }]
    : due;
  for (const p of batch) await push.sendTo(recipients, p);
}

app.get('/comment-checks', requirePermission('commentChecks'), (req, res) => {
  res.send(renderCommentChecksPage({ username: req.session.username, access: accessOf(req) }));
});
// One row per finding, races in start order.
app.get('/api/comment-checks', requirePermission('commentChecks'), async (req, res) => {
  const items = [];
  for (const a of commentFactState.open) {
    for (const f of a.facts) {
      const key = commentFactKey(a.raceId, f);
      const ignored = commentFactIgnores[key] || null;
      items.push({
        raceId: a.raceId, date: a.date, meeting: a.meeting, country: a.country, rNo: a.rNo, time: a.time, startUtc: a.startUtc, raceUrl: a.raceUrl, ...f,
        key, ignoredBy: ignored ? ignored.ignoredBy : null, ignoredAt: ignored ? ignored.ignoredAt : null,
      });
    }
  }
  // A finding whose kind of issue has an open ticket (30 Oct 2026, see
  // commentTypeTickets) carries it and isn't counted.
  const types = await refreshCommentTypeTickets();
  for (const i of items) {
    const t = types.get(commentTypeSlug(i.claim));
    if (t) i.typeTicket = t;
  }
  res.json({
    lastRunAt: commentFactState.lastRunAt, lastError: commentFactState.lastError, racesChecked: commentFactState.races,
    racesFlagged: new Set(items.filter((i) => !i.ignoredBy && !i.typeTicket).map((i) => i.raceId)).size,
    everyMin: COMMENT_FACT_EVERY_MS / 60000, windowHours: COMMENT_FACT_WINDOW_MS / 3600000, items,
    canTicket: clickup.enabled && accessOf(req).work,
  });
});
app.post('/api/comment-checks/ignore', requirePermission('commentChecks'), requireWork, (req, res) => {
  const { key, ignored, label } = req.body || {};
  if (!key || typeof key !== 'string' || key.length > 400) return res.status(400).json({ error: 'key is required' });
  logActivity(req, ignored ? 'confirm' : 'undo-confirm', { detail: `Comment check ignored: ${String(label || key).slice(0, 200)}` });
  if (ignored) commentFactIgnores[key] = { ignoredAt: new Date().toISOString(), ignoredBy: req.session.username };
  else delete commentFactIgnores[key];
  for (const [k, v] of Object.entries(commentFactIgnores)) if (Date.parse(v.ignoredAt) < Date.now() - 3 * 86400000) delete commentFactIgnores[k];
  try {
    fs.writeFileSync(COMMENT_FACT_IGNORE_PATH, JSON.stringify(commentFactIgnores, null, 2), 'utf8');
  } catch (err) {
    return res.status(500).json({ error: `Could not save: ${err.message}` });
  }
  res.json({ ok: true, ignored: Boolean(ignored), ignoredBy: ignored ? req.session.username : null });
});

// This browser's push subscription (bell panel → "Keep alerting when the tab is closed").
app.get('/api/push/key', requirePermission('overview'), requireWork, (req, res) => {
  res.json({ publicKey: push.publicKey, subscribed: push.has(req.session.username, String(req.query.endpoint || '')) });
});
app.post('/api/push/subscribe', requirePermission('overview'), requireWork, (req, res) => {
  try {
    push.subscribe(req.session.username, req.body && req.body.subscription, req.get('user-agent'));
    logActivity(req, 'push-on', {});
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});
app.post('/api/push/unsubscribe', requirePermission('overview'), requireWork, (req, res) => {
  push.unsubscribe(req.session.username, String((req.body && req.body.endpoint) || ''));
  res.json({ ok: true });
});
app.post('/api/push/test', requirePermission('overview'), requireWork, async (req, res) => {
  const sent = await push.sendTo([req.session.username], { title: 'Race alerts are on', body: 'You will get alerts here even when the dashboard is closed.', url: '/', tag: 'alerts-on' });
  res.json({ ok: true, sent });
});

// --- Comment picks report (picks-report.js, 15 Oct 2026) -----------------
// How the race comment's picks ran: win / place strike rate by pick, by
// discipline and country, over a date range. Results don't change once in,
// so a past date is cached for 6 hours, today's for 5 minutes.
const picksCache = new Map();
async function picksForDate(dateStr) {
  const hit = picksCache.get(dateStr);
  const fresh = dateStr < todayStr() ? 6 * 60 * 60 * 1000 : 5 * 60 * 1000;
  if (hit && Date.now() - hit.at < fresh) return hit.rows;
  const client = await getClient();
  const rows = await loadPicksDate(client.db(), dateStr);
  picksCache.set(dateStr, { at: Date.now(), rows });
  if (picksCache.size > 120) picksCache.delete(picksCache.keys().next().value);
  return rows;
}
async function picksReport(query) {
  const today = todayStr();
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  let to = ok(query.to) ? query.to : shiftDate(today, -1);
  let from = ok(query.from) ? query.from : shiftDate(to, -6);
  if (from > to) [from, to] = [to, from];
  if (to > today) to = today;
  if (shiftDate(from, 92) < to) from = shiftDate(to, -92); // at most ~3 months
  const dates = [];
  for (let d = from; d <= to; d = shiftDate(d, 1)) dates.push(d);
  const all = [];
  for (let i = 0; i < dates.length; i += 4) {
    const chunk = await Promise.all(dates.slice(i, i + 4).map((d) => picksForDate(d)));
    for (const rows of chunk) all.push(...rows);
  }
  const countries = [...new Set(all.map((r) => r.country))].sort();
  const disciplines = [...new Set(all.map((r) => r.discipline))].sort();
  const rows = all.filter((r) => (!query.discipline || r.discipline === query.discipline) && (!query.country || r.country === query.country));
  rows.sort((a, b) => (b.date + String(b.rNo).padStart(2, '0')).localeCompare(a.date + String(a.rNo).padStart(2, '0')));
  return { from, to, discipline: query.discipline || '', country: query.country || '', countries, disciplines, placePositions: PICKS_PLACE_POSITIONS, ...summarisePicks(rows), rows };
}
function picksPickLabel(n) { return n >= PICKS_MAX ? `${PICKS_MAX}th+ pick` : `${n}${['st', 'nd', 'rd'][n - 1] || 'th'} pick`; }
// The Comment picks page is one self-contained file (16 Oct 2026, per Dinesh:
// no "Share as HTML" button, a plain right-click -> Save as must work for
// anyone). CSS, logo, pager and the races for the chosen dates are baked in;
// discipline / country / search / CSV run in the browser, so a saved copy
// opens anywhere without a login or a connection.
const PICKS_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'comment-picks.html'), 'utf8');
const PAGER_JS = fs.readFileSync(path.join(__dirname, 'public', 'pager.js'), 'utf8');
const PICKS_LOGO = `data:image/png;base64,${fs.readFileSync(path.join(__dirname, 'public', 'icons', 'icon-192.png')).toString('base64')}`;
app.get('/comment-picks', requirePermission('overview'), async (req, res) => {
  logActivity(req, 'view-comment-picks', {}, { key: 'comment-picks', ms: 30 * 60 * 1000 });
  try {
    const r = await picksReport({ from: req.query.from, to: req.query.to });
    const rows = r.rows.map((a) => [a.date, a.meeting, a.rNo, a.country, a.discipline, a.picks, a.outcome, a.removed, a.result, a.winnerPick]);
    const generated = new Date().toLocaleString('en-GB', { timeZone: process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    // JSON inside <script>: escape every "<" so nothing can close the tag early.
    const json = JSON.stringify({ site: PUBLIC_URL, from: r.from, to: r.to, yesterday: shiftDate(todayStr(), -1), rows }).split('<').join('\\u003c');
    const html = PICKS_TEMPLATE
      .split('{{FROM}}').join(r.from).split('{{TO}}').join(r.to)
      .split('{{GENERATED}}').join(generated).split('{{LOGO}}').join(PICKS_LOGO)
      .split('{{PAGER_JS}}').join(PAGER_JS)
      .split('{{DATA_JSON}}').join(json);
    res.set('Cache-Control', 'private, no-store').type('html').send(html);
  } catch (err) {
    res.status(500).type('text').send(`Could not build the Comment picks report: ${err.message}`);
  }
});
// Old "Share as HTML" links: the page itself is the shareable file now.
app.get('/comment-picks-offline.html', requirePermission('overview'), (req, res) => {
  const q = new URLSearchParams();
  if (req.query.from) q.set('from', String(req.query.from));
  if (req.query.to) q.set('to', String(req.query.to));
  res.redirect(`/comment-picks${q.toString() ? `?${q}` : ''}`);
});
app.get(['/comment-picks.xlsx', '/comment-picks.csv'], requirePermission('overview'), async (req, res) => {
  try {
    const r = await picksReport(req.query);
    const name = `comment-picks-${r.from}-to-${r.to}${r.discipline ? `-${r.discipline}` : ''}${r.country ? `-${r.country}` : ''}`;
    const raceRow = (a) => [a.date, a.meeting, `R${a.rNo}`, a.country, PICKS_DISCIPLINES[a.discipline] || a.discipline, a.picks.join(', '), a.removed.join(', '), a.result,
      a.outcome[0] === 1 ? 'Won' : (a.outcome[0] != null && a.outcome[0] <= r.placePositions ? 'Placed' : 'Unplaced'), a.winnerPick ? picksPickLabel(a.winnerPick) : 'Not picked'];
    const raceHead = ['Date', 'Meeting', 'Race', 'Country', 'Discipline', 'Picks (scratchings removed)', 'Scratched picks removed', 'Result', '1st pick', 'Winner was'];
    if (req.path.endsWith('.csv')) {
      const csv = [raceHead, ...r.rows.map(raceRow)].map((line) => line.map((v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
      return res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"` }).send(`﻿${csv}`);
    }
    const wb = new ExcelJS.Workbook();
    const pickHead = ['Pick', 'Races', 'Wins', 'Win strike rate %', `Places (top ${r.placePositions})`, 'Place rate %'];
    const pickRows = (s) => s.byPick.map((b) => [picksPickLabel(b.pick), b.races, b.wins, b.winRate, b.places, b.placeRate]);
    const sheet = (title, head, rows) => {
      const ws = wb.addWorksheet(title);
      ws.addRow(head).font = { bold: true };
      rows.forEach((row) => ws.addRow(row));
      ws.columns.forEach((c) => { c.width = 18; });
      return ws;
    };
    const s1 = sheet('Summary', pickHead, pickRows(r.overall));
    s1.addRow([]);
    s1.addRow(['Winner was', 'Races', 'Share %']).font = { bold: true };
    r.overall.winnerFrom.picked.forEach((w) => { if (w.races) s1.addRow([picksPickLabel(w.pick), w.races, w.share]); });
    s1.addRow(['Not picked', r.overall.winnerFrom.none.races, r.overall.winnerFrom.none.share]);
    s1.addRow([]);
    s1.addRow([`${r.from} to ${r.to}${r.discipline ? ` · ${PICKS_DISCIPLINES[r.discipline] || r.discipline}` : ''}${r.country ? ` · ${r.country}` : ''} · ${r.overall.races} races`]);
    const groupRows = (groups) => groups.flatMap((g) => g.byPick.map((b) => [g.label, picksPickLabel(b.pick), b.races, b.wins, b.winRate, b.places, b.placeRate]));
    sheet('By discipline', ['Discipline', ...pickHead], groupRows(r.byDiscipline));
    sheet('By country', ['Country', ...pickHead], groupRows(r.byCountry));
    sheet('Races', raceHead, r.rows.map(raceRow));
    const buf = await wb.xlsx.writeBuffer();
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}.xlsx"` }).send(Buffer.from(buf));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Daily / weekly reports to ClickUp (reports.js) ------------------------
const reports = createReports({
  issueTracker, clickup, issueLabels: ISSUE_LABELS, timezone: process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo',
  dir: ACTIVITY_LOG_DIR, logoPath: path.join(__dirname, 'public', 'logo.png'), siteUrl: PUBLIC_URL,
  ownerEmail: () => ticketOwnerEmail(), daily: process.env.REPORTS_DAILY === 'on',
});
setInterval(() => { if (jobOn('reports')) reports.runDue().catch(() => {}); }, 5 * 60 * 1000);
setTimeout(() => { if (jobOn('reports')) reports.runDue().catch(() => {}); }, 2 * 60 * 1000);
// A sent report's PDF (the link in the Chat message), admins only.
app.get('/reports/:file', requireAdmin, (req, res) => {
  const file = reports.pdfFile(req.params.file);
  if (!file) return res.status(404).send('Report not found');
  res.set('Content-Disposition', `inline; filename="${req.params.file}"`).sendFile(file);
});
// Admins: download a report now (?kind=daily|weekly&date=YYYY-MM-DD) or send it to ClickUp now.
app.get('/api/reports/preview', requireAdmin, async (req, res) => {
  try {
    const kind = req.query.kind === 'weekly' ? 'weekly' : 'daily';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : null;
    const { buf, filename } = await reports.previewPdf(kind, date);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${filename}"` }).send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.post('/api/reports/send', requireAdmin, async (req, res) => {
  if (!clickup.enabled) return notConnected(res);
  try {
    const last = await reports.sendNow((req.body && req.body.kind) === 'daily' ? 'daily' : 'weekly');
    logActivity(req, 'report-sent', { detail: `${last.kind} ${last.from}` });
    res.json({ ok: true, ...last });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Open / In progress (you become the owner) / Fixed, with an optional note.
app.post('/api/issues/status', requirePermission('overview'), requireWork, (req, res) => {
  const { key, status, note } = req.body || {};
  if (typeof key !== 'string' || !/^[^|]{1,100}\|[a-z-]{2,40}$/.test(key)) return res.status(400).json({ error: 'Bad issue key' });
  if (!issueTracker.STATUSES.includes(status)) return res.status(400).json({ error: `Status must be one of ${issueTracker.STATUSES.join(', ')}` });
  try {
    const result = issueTracker.setStatus(key, status, req.session.username, note);
    logActivity(req, 'issue-status', { detail: `${key} -> ${status}${note ? ` (${String(note).slice(0, 80)})` : ''}` });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: `Could not save: ${err.message}` });
  }
});

// Tickets pages: admins see every ticket assigned to them; work users see the
// tickets they raised. View users get no tickets at all.
app.get('/tickets', requireAdmin, (req, res) => {
  logActivity(req, 'view-tickets', {}, { key: 'tickets', ms: 30 * 60 * 1000 });
  res.send(renderTicketsPage({ mode: 'all', username: req.session.username, access: accessOf(req) }));
});
app.use(['/my-tickets', '/api/tickets'], requireWork);
app.get('/my-tickets', (req, res) => {
  logActivity(req, 'view-my-tickets', {}, { key: 'my-tickets', ms: 30 * 60 * 1000 });
  res.send(renderTicketsPage({ mode: 'mine', username: req.session.username, access: accessOf(req) }));
});

// New tickets go to the first admin with a ClickUp email (Dinesh), unless
// CLICKUP_OWNER_EMAIL says otherwise.
function ticketOwnerEmail() {
  if (process.env.CLICKUP_OWNER_EMAIL) return process.env.CLICKUP_OWNER_EMAIL;
  const admin = (authConfig.users || []).find((u) => u.role === 'admin' && u.email);
  return admin ? admin.email : null;
}

function notConnected(res) {
  return res.json({ enabled: false, reason: 'ClickUp is not connected yet: an admin needs to add CLICKUP_API_TOKEN and CLICKUP_LIST_ID to the server settings (Portainer).' });
}

app.get('/api/tickets', async (req, res) => {
  if (!clickup.enabled) return notConnected(res);
  try {
    const mode = req.query.mode === 'all' && isAdmin(req) ? 'all' : 'mine';
    const me = findUser(req.session.username);
    const myEmail = String((me && me.email) || '').toLowerCase();
    const views = (await clickup.tasks(req.query.fresh === '1')).map((t) => {
      const v = clickup.view(t);
      v.dataNow = v.issueKey ? issueTracker.dataNow(v.raceDate, v.issueKey) : null;
      return v;
    });
    let list;
    if (mode === 'all') list = myEmail ? views.filter((v) => v.assignees.some((a) => a.email === myEmail)) : views;
    else list = views.filter((v) => (v.raisedBy && v.raisedBy.toLowerCase() === String(req.session.username).toLowerCase()) || (!v.raisedBy && myEmail && v.creatorEmail === myEmail));
    res.json({
      enabled: true, mode, me: req.session.username, hasEmail: Boolean(myEmail),
      assignedToMeOnly: mode === 'all' && Boolean(myEmail),
      tickets: list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
      members: mode === 'all' ? await clickup.members().catch(() => []) : [],
      reminderHours: [1, 2, 3, 6, 12, 24],
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Tickets already raised for a race's issues (race popup), and who can be
// picked as the developer.
app.get('/api/tickets/for-race/:raceId', async (req, res) => {
  if (!clickup.enabled) return notConnected(res);
  try {
    const byIssue = clickup.store().byIssue || {};
    const prefix = `${req.params.raceId}|`;
    const out = {};
    for (const [key] of Object.entries(byIssue)) {
      if (!key.startsWith(prefix)) continue;
      const t = await clickup.ticketForIssue(key);
      if (t) out[key.slice(prefix.length)] = t;
    }
    res.json({ enabled: true, tickets: out, members: await clickup.members().catch(() => []) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/tickets', async (req, res) => {
  if (!clickup.enabled) return notConnected(res);
  const b = req.body || {};
  const code = String(b.code || '');
  const raceId = String(b.raceId || '');
  const title = String(b.title || '').trim();
  if (!title) return res.status(400).json({ error: 'A title is needed' });
  if (raceId && !/^[A-Za-z0-9-]{8,80}$/.test(raceId)) return res.status(400).json({ error: 'Bad race id' });
  if (code && !/^[a-z-]{2,40}$/.test(code)) return res.status(400).json({ error: 'Bad issue code' });
  try {
    const result = await clickup.createTicket({
      // group 'comment-type': one ticket for a kind of comment issue, every race (30 Oct 2026).
      issueKey: b.group === 'comment-type' && code ? `comment-type|${code}` : raceId && code ? `${raceId}|${code}` : null,
      raceDate: /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : null,
      raceUrl: typeof b.raceUrl === 'string' ? b.raceUrl.slice(0, 300) : null,
      title, details: b.details, priority: b.priority, developerId: b.developerId || null,
      raisedBy: req.session.username, ownerEmail: ticketOwnerEmail(),
      tags: (b.group === 'comment-type' ? ['data-issue', 'comment-check', code] : ['data-issue', code, String(b.country || '').toLowerCase()]).filter(Boolean),
    });
    if (b.group === 'comment-type') commentTypeTickets.at = 0;
    if (!result.duplicate) logActivity(req, 'ticket-create', { detail: `${result.ticket.id}: ${title}` });
    res.status(result.duplicate ? 409 : 201).json(result);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/tickets/:id/developer', requireAdmin, async (req, res) => {
  if (!clickup.enabled) return notConnected(res);
  try {
    const dev = await clickup.addDeveloper(req.params.id, req.body && req.body.developerId, req.session.username);
    logActivity(req, 'ticket-developer', { detail: `${req.params.id}: ${dev.name}` });
    res.json({ ok: true, developer: dev });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/tickets/:id/ignore', requireAdmin, (req, res) => {
  if (!/^[A-Za-z0-9]{3,40}$/.test(req.params.id)) return res.status(400).json({ error: 'Bad ticket id' });
  const ignored = Boolean(req.body && req.body.ignored);
  clickup.setIgnored(req.params.id, ignored, req.session.username);
  logActivity(req, ignored ? 'ticket-ignore' : 'ticket-unignore', { detail: req.params.id });
  res.json({ ok: true, ignored });
});

app.get('/health', async (req, res) => {
  try {
    const client = await getClient();
    const start = Date.now();
    await client.db().admin().ping();
    res.json({ status: 'ok', connected: true, pingMs: Date.now() - start, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ status: 'error', connected: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`[race-dashboard] Listening on http://localhost:${PORT}`);
  console.log(`[race-dashboard] View dashboard: http://localhost:${PORT}/`);
  console.log(`[race-dashboard] Database: ${process.env.MONGODB_URI ? 'MONGODB_URI env' : DB_CONFIG_PATH}`);
  console.log(`[race-dashboard] Login config: ${activeAuthPath(AUTH_CONFIG_PATH)}${authConfig ? ` (${authConfig.users.length} user${authConfig.users.length === 1 ? '' : 's'}: ${authConfig.users.map((u) => u.username).join(', ')})` : ' (NOT SET UP -- run "node setup-auth.js")'}`);
  console.log(`[race-dashboard] Activity logs: ${ACTIVITY_LOG_DIR} (activity-log-YYYY-MM.jsonl, older than ${KEEP_PREVIOUS_MONTHS} months deleted)`);
  maintainLogs(new Date());
  console.log(`[race-dashboard] Data changes: checked every ${CHANGE_CHECK_MS / 60000} min, kept ${CHANGE_KEEP_DAYS} days`);
  setTimeout(checkDataChanges, 5000);
  setInterval(checkDataChanges, CHANGE_CHECK_MS);
  lastDashboardUseAt = Date.now();
  keepTodayWarm();
  setInterval(keepTodayWarm, 60 * 1000);
  scheduleRunnersCheck();
  scheduleJockeyCheck();
  scheduleMetroCheck();
  console.log(`[race-dashboard] Jockey check: every ${JOCKEY_CHECK_EVERY_MS / 3600000} h (Neds website, races missing a jockey)`);
  console.log(`[race-dashboard] Runners check: every ${RUNNERS_CHECK_EVERY_MS / 3600000} h${runnersCheckState.lastRunAt ? `, last run ${runnersCheckState.lastRunAt}` : ', first run in a minute'}`);
});
