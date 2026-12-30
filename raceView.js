/**
 * Race Day Dashboard - core logic
 * ---------------------------------
 *   - Separate grid per discipline: Thoroughbred, Harness, Greyhound
 *   - Race class + prize money shown per race
 *   - Missing-jockey / duplicate-jockey detection (Thoroughbred + Harness only
 *     -- Greyhound races have no jockey field at all)
 *   - Per-race click-through detail: tab number, horse name, jockey (T/H) or
 *     trainer (G), and a computed "issue" per runner
 *
 * Kept free of the MongoDB driver / express so it can be unit tested with
 * plain sample data.
 */

const fs = require('fs');
const path = require('path');
const { INTEGRITY_CHECKS } = require('./integrity-checks');

const MISSING_JOCKEY_BORDER_THRESHOLD = 0; // strictly more than this -> red border (any missing jockey at all triggers it)
// 4 Sep 2026, per Dinesh, only 4+ runners missing form lines on one race
// were flagged (1-3 treated as first-starter noise). Changed 2 Oct 2026, per
// Dinesh (PERAK R3 / HIPODROMO CHILE R5 each had one runner missing form and
// no grid warning: "Warning missing aagin irukku"): any runner missing form
// lines flags the race. A runner confirmed with "Confirm no form" no longer
// counts (applyFormLineIgnores in server.js).
const MISSING_FORM_BORDER_THRESHOLD = 0; // strictly more than this -> flagged
const GAP_THRESHOLD_MIN = 15; // race scheduled less than this many minutes after the previous race at the same meeting -> highlighted
const LONG_GAP_MIN = 3 * 60; // 3 hours or more between consecutive races -> Schedule Issue (11 Oct 2026)
// 4 Sep 2026, per Dinesh -- flags an unusually old horse as a likely data
// error. Thoroughbred only: most TB careers end by 8-10, but Harness horses
// routinely race well into their teens, so this threshold would be wrong
// (mass false positives) applied there.
const MAX_EXPECTED_HORSE_AGE = 10; // strictly more than this -> flagged

const DISCIPLINE_ORDER = ['T', 'H', 'G'];
const DISCIPLINE_LABELS = { T: 'Thoroughbred', H: 'Harness', G: 'Greyhound' };

// Known legitimate placeholder value -- multiple runners can share this
// without it being a real duplicate-jockey bug (confirmed during the
// 5 Aug 2026 production investigation).
const PLACEHOLDER_JOCKEYS = new Set(['rider tba']);

const STATUS_ORDER = ['upcoming', 'running', 'completed', 'resulted', 'abandoned'];
const STATUS_LABELS = {
  upcoming: 'Upcoming', running: 'Running', completed: 'Completed', resulted: 'Resulted', abandoned: 'Abandoned',
};

// Race lifecycle status, derived from the real fields the DB actually has --
// there's no single "status" field with clean Upcoming/Running/Completed/
// Resulted/Abandoned values, so this maps from `isAbandoned`, `rStatus`
// (seen in production as "RESULT" / "INTERIM" / "ABANDONED" / "OPEN" / "open"
// / blank / null), and `isOpen` (betting still open):
//   - isAbandoned true (or rStatus "ABANDONED")      -> abandoned
//   - rStatus "RESULT"                                -> resulted (final)
//   - rStatus "INTERIM"                                -> completed (provisional, pending confirmation)
//   - isOpen === false (none of the above matched)     -> running (betting closed, no result yet -- in/near its live window)
//   - anything else (isOpen true or missing)           -> upcoming
// Results Missing once a race is this long past its scheduled time with no
// result (31 Oct 2026, per Dinesh: 20 minutes; 1 hour since 6 Nov 2026 --
// races can start later than scheduled); RESULTS_LATE_MIN overrides.
const RESULTS_LATE_MIN = Number(process.env.RESULTS_LATE_MIN || 60);
// Why a result is missing (29 Dec 2026, per Dinesh: results come from two sources,
// RAS and SRP, and when one doesn't deliver the result is updated by hand, so
// say which one is missing). `s` = { ras, srp, rasMeeting, srpMeeting } from the
// server; *Meeting says the source has other races of this meeting, so a source
// with nothing at all for the meeting is not blamed as "missing" but "no results
// for this meeting".
function resultSourceReason(s) {
  if (!s) return '';
  const part = (has, hasMeeting, name) => (has ? `${name} has it` : hasMeeting ? `${name} is missing it` : `${name} has nothing for this meeting`);
  if (s.ras && s.srp) return ' · both RAS and SRP have it, so it did not reach our race (sync gap)';
  if (!s.ras && !s.srp) {
    if (!s.rasMeeting && !s.srpMeeting) return ' · neither RAS nor SRP has any result for this meeting yet';
    if (s.rasMeeting && s.srpMeeting) return ' · neither RAS nor SRP has this race yet';
    return ` · ${part(false, s.rasMeeting, 'RAS')}, ${part(false, s.srpMeeting, 'SRP')}`;
  }
  return ` · ${part(s.ras, s.rasMeeting, 'RAS')}, ${part(s.srp, s.srpMeeting, 'SRP')}`;
}
// Countries whose meetings skip race numbers on purpose (Missing race check).
const RACE_GAP_EXEMPT = new Set(['FR', 'FRA', 'FRANCE']);
// Every issue field of a schedule race, emptied -- what an abandoned race
// gets (buildSchedule; schedule issues are dropped there too).
// Runners check sire / dam lines (runners-check.js, 16 Dec 2026).
const PEDIGREE_TEXT = /^(Sire|Dam) (Missing|Mismatched)/;
const ABANDONED_QUIET = {
  missingJockeyCount: 0, duplicateJockeyCount: 0, tabIssueCount: 0, missingTrainerCount: 0, missingFormCount: 0,
  ageIssueCount: 0, missingRunnerCommentCount: 0, missingRaceComment: false, scratchedInComment: [], commentTabWrong: [],
  commentChecks: [], commentVersionIssues: [], missingVideo: false, missingSpeedMap: false, missingScratching: false, resultSources: null,
  missingScratchingNames: [], runnerMismatch: false, runnerMismatchCount: 0, runnerPedigreeCount: 0, runnerCheckLines: [], timeMismatch: null,
  integrityChecks: [],
};

function deriveRaceStatus(doc) {
  if (doc.isAbandoned) return 'abandoned';
  const rStatus = String(doc.rStatus || '').trim().toUpperCase();
  if (rStatus === 'ABANDONED') return 'abandoned';
  if (rStatus === 'RESULT') return 'resulted';
  if (rStatus === 'INTERIM') return 'completed';
  if (doc.isOpen === false) return 'running';
  return 'upcoming';
}

// The dashboard's "today", in Sri Lanka time whatever the server's own
// timezone (11 Oct 2026, per Dinesh: "ella tomorrow meetings da kaattudu" --
// the Docker server runs on Australia/Sydney, so from 6:30 PM Sri Lanka time
// "today" had already become tomorrow). DASHBOARD_TIMEZONE overrides it.
const DASHBOARD_TIMEZONE = process.env.DASHBOARD_TIMEZONE || 'Asia/Colombo';
const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: DASHBOARD_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

function todayStr(date = new Date()) {
  return dayFormatter.format(date); // en-CA gives YYYY-MM-DD
}

// rScheduleTime looks like "2026-08-06T13:33:00" or "...+05:30" / "...+00:00".
// We only need the clock time as displayed (venue-local), so pull HH:mm
// straight out of the string rather than parsing it as an absolute Date --
// that sidesteps the inconsistent timezone-suffix formats seen in this field.
function parseClock(rScheduleTime) {
  if (!rScheduleTime) return null;
  const match = /T(\d{2}):(\d{2})/.exec(rScheduleTime);
  if (!match) return null;
  const hh = parseInt(match[1], 10);
  const mm = parseInt(match[2], 10);
  return { label: `${match[1]}:${match[2]}`, minutes: hh * 60 + mm };
}

// `createdAt` is a plain "YYYY-MM-DD HH:mm:ss" UTC string, reset fresh every
// time a race document is actually re-scraped (see server.js's
// parseIngestTimestamp for the full reasoning). Returns -Infinity for a
// missing/unparseable value so a doc without one always loses a comparison
// against a doc that has one, rather than throwing off NaN comparisons.
function ingestTime(createdAt) {
  if (!createdAt) return -Infinity;
  const d = new Date(String(createdAt).replace(' ', 'T') + 'Z');
  return isNaN(d.getTime()) ? -Infinity : d.getTime();
}

function disciplineLabel(code) {
  return DISCIPLINE_LABELS[code] || code || '?';
}

function isPlaceholderJockey(name) {
  return PLACEHOLDER_JOCKEYS.has(String(name || '').trim().toLowerCase());
}

function isBlank(value) {
  return !value || !String(value).trim();
}

// Non-scratched runners with no jockey recorded. Not meaningful for
// Greyhound (G) -- dogs don't have jockeys, so the field is always blank
// there and flagging it would just mark every greyhound race. Returns null
// (not applicable) for G.
// `missingJockeyIgnored` is attached server-side (server.js, same
// external-config-file pattern as duplicateJockeyIgnored) -- added 7 Sep
// 2026 per Dinesh: "Missing jockey / Duplicate jockey Idukku checked with
// Site button podunga, pottadu adu issue ignore aaganu". Keyed by raceId +
// runnerId (NOT runnerId alone, unlike age/form-lines) -- whether a jockey
// is assigned is a fact about THIS race's entry, not a durable property of
// the horse, so confirming it here must not silently suppress a genuinely
// different missing-jockey problem for the same horse in a future race.
function countMissingJockeys(runners, discipline) {
  if (discipline === 'G') return null;
  if (!Array.isArray(runners)) return 0;
  return runners.filter((r) => !r.isScratched && isBlank(r.jockey) && !r.missingJockeyIgnored).length;
}

// Map of jockey (lowercased, trimmed) -> count of non-scratched runners
// carrying that jockey in this race, excluding blanks and known placeholders.
// `duplicateJockeyIgnored` is attached server-side (server.js, same
// external-config-file "manual override" pattern as ageIssueIgnored/
// formLineIgnores) -- added 7 Sep 2026, per Dinesh: "Duplicate jockey
// checked with site podunga adau click panna checked podunga" (add a
// "checked with the real source" tick that clears the flag). Keyed by
// raceId + jockey name rather than runnerId, since being a duplicate is a
// property of the JOCKEY NAME shared across runners IN THIS RACE, not of
// any one runner -- so every runner sharing that name in that race carries
// the same ignored flag together, and excluding them from this tally
// clears the whole group at once, not just the runner that was clicked.
function jockeyCounts(runners) {
  const counts = new Map();
  if (!Array.isArray(runners)) return counts;
  for (const r of runners) {
    if (r.isScratched) continue;
    if (isBlank(r.jockey)) continue;
    if (isPlaceholderJockey(r.jockey)) continue;
    if (r.duplicateJockeyIgnored) continue;
    const key = String(r.jockey).trim().toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function hasDuplicateJockey(runners, discipline) {
  if (discipline === 'G') return false; // no jockeys in greyhound racing
  const counts = jockeyCounts(runners);
  for (const c of counts.values()) {
    if (c > 1) return true;
  }
  return false;
}

// Count of DISTINCT jockey names that are assigned to more than one runner
// in this race (e.g. 2 if both "A Smith" and "B Jones" each cover 2+ runners).
// Jockeys for a race on a later day often aren't declared yet (1 Dec 2026,
// per Dinesh, from the 25 Nov noise review: AUS / Abu Dhabi races the next
// day): shown as "pending", not counted as Missing Jockey.
function jockeysPending(doc) {
  if (!doc || !doc.rDate || doc.rDate <= todayStr()) return false;
  // Never within 6 hours of the jump, whatever the date says.
  const raw = String(doc.rScheduleTimeUTC || '');
  const t = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(raw) ? raw : `${raw}Z`);
  return !(Number.isFinite(t) && t - Date.now() < 6 * 60 * 60000);
}
// USA: a jockey named for two horses is normal until the trainers choose
// and one is scratched (same review) -- flagged only from
// USA_DUP_JOCKEY_FROM_MIN minutes before the jump, when both still run.
const USA_DUP_JOCKEY_FROM_MIN = 60;
function dupJockeyTooEarly(doc) {
  if (!doc || String(doc.rCountry || '').toUpperCase() !== 'USA') return false;
  const raw = String(doc.rScheduleTimeUTC || '');
  const t = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(raw) ? raw : `${raw}Z`);
  return Number.isFinite(t) && t - Date.now() > USA_DUP_JOCKEY_FROM_MIN * 60000;
}

function countDuplicateJockeyGroups(runners, discipline) {
  if (discipline === 'G') return 0; // no jockeys in greyhound racing
  const counts = jockeyCounts(runners);
  let n = 0;
  for (const c of counts.values()) {
    if (c > 1) n++;
  }
  return n;
}

// Tab/saddlecloth number is a physical race-day identifier that must be
// present, non-zero, and unique per race -- applies to ALL disciplines
// (Greyhound box numbers included), regardless of scratched status, since a
// bad tab number is a data problem independent of jockey/scratch state.
function isMissingTabNo(tabNo) {
  return tabNo == null || tabNo === '';
}

function isZeroTabNo(tabNo) {
  return !isMissingTabNo(tabNo) && Number(tabNo) === 0;
}

// Map of valid (non-missing, non-zero) tab number -> count of runners
// carrying that number in this race.
function tabNoCounts(runners) {
  const counts = new Map();
  if (!Array.isArray(runners)) return counts;
  for (const r of runners) {
    if (isMissingTabNo(r.tabNo) || isZeroTabNo(r.tabNo)) continue;
    const n = Number(r.tabNo);
    if (!Number.isFinite(n)) continue;
    counts.set(n, (counts.get(n) || 0) + 1);
  }
  return counts;
}

function hasDuplicateTabNo(runners) {
  const counts = tabNoCounts(runners);
  for (const c of counts.values()) {
    if (c > 1) return true;
  }
  return false;
}

// Count of runners with a missing, zero, or duplicate tab number -- used for
// the grid-level red flag/badge.
function countTabNoIssues(runners) {
  if (!Array.isArray(runners)) return 0;
  const counts = tabNoCounts(runners);
  return runners.filter((r) => {
    if (isMissingTabNo(r.tabNo)) return true;
    if (isZeroTabNo(r.tabNo)) return true;
    const n = Number(r.tabNo);
    return Number.isFinite(n) && (counts.get(n) || 0) > 1;
  }).length;
}

// Per-runner tab-number issue label (applies to every discipline).
function tabIssueForRunner(runner, counts) {
  if (isMissingTabNo(runner.tabNo)) return 'Missing tab number';
  if (isZeroTabNo(runner.tabNo)) return 'Invalid tab number (0)';
  const n = Number(runner.tabNo);
  if (Number.isFinite(n) && (counts.get(n) || 0) > 1) return 'Duplicate tab number';
  return '';
}

// Trainer must be present for every non-scratched runner -- applies to ALL
// disciplines (Greyhound runners have a trainer/handler too, unlike jockey).
// Verified against real production data (7 Aug 2026): trainer is reliably
// populated (0% blank in a ~18,700-runner sample), so this is a meaningful
// check, unlike weight/draw which are almost always blank in this collection.
function countMissingTrainers(runners) {
  if (!Array.isArray(runners)) return 0;
  return runners.filter((r) => !r.isScratched && isBlank(r.trainer)).length;
}

// `hasFormLines` is attached server-side (server.js's attachFormLineStatus)
// by cross-referencing the `racecards` collection -- this function stays
// DB-free like the rest of the file and just counts whatever was already
// attached. Thoroughbred only (28 Aug 2026, per Dinesh) -- Harness/Greyhound
// racecards weren't verified against this check and shouldn't be flagged.
function countMissingFormLines(runners, discipline) {
  if (discipline !== 'T') return null;
  if (!Array.isArray(runners)) return 0;
  return runners.filter((r) => !r.isScratched && r.hasFormLines === false).length;
}

// `runnerComment` is attached server-side (server.js's attachFormLineStatus)
// from the racecards join, same as pastRaces/sire/dam above -- Thoroughbred
// only (18 Sep 2026, per Dinesh: "Runner comments ongalukku access irukka" --
// checked the DB: Harness/Greyhound racecards have 0 runners with this field
// populated today vs. 99.7% coverage for Thoroughbred, so "missing" only
// means something there).
function countMissingRunnerComments(runners, discipline) {
  if (discipline !== 'T') return null;
  if (!Array.isArray(runners)) return 0;
  return runners.filter((r) => !r.isScratched && !r.runnerComment).length;
}

// Runner comments that give their horse an old tab number ("RICO (10)" while
// Rico is now 13) -- written before the field changed (19 Oct 2026, per
// Dinesh). `runnerCommentTab` is set server-side (commentNamedTab) only when
// the comment names this horse. Thoroughbred only, like the comments.
function commentTabWrong(runners, discipline) {
  if (discipline !== 'T' || !Array.isArray(runners)) return [];
  return runners
    .filter((r) => !r.isScratched && r.runnerCommentTab != null && r.tabNo != null && Number(r.runnerCommentTab) !== Number(r.tabNo))
    .map((r) => ({ name: r.horseName || '', says: Number(r.runnerCommentTab), now: Number(r.tabNo) }))
    .sort((a, b) => a.now - b.now);
}
function commentTabText(list) {
  return list.map((c) => `${c.name} says ${c.says}, now ${c.now}`).join('; ');
}

// Name checks on the comments (19 Oct 2026, per Dinesh: "Inda madhiri add
// pannunga" after Comment Tab Wrong). Worked out server-side
// (attachFormLineStatus: doc.raceCommentCheck, runner commentAbout /
// commentMisspelt); here they become race issues. code -> grid filter code.
const COMMENT_CHECKS = {
  'race-comment-tab': { label: 'Race comment tab wrong', filter: 'racecommenttab' },
  'race-comment-unknown': { label: 'Unknown horse in race comment', filter: 'racecommentunknown' },
  'comment-wrong-horse': { label: 'Comment names wrong horse', filter: 'commentwronghorse' },
  'name-misspelt': { label: 'Horse name misspelt', filter: 'namemisspelt' },
  // "HORSENAME (1) ..." -- the template word, the name never filled in
  // (Strathalbyn R5 21 Oct 2026, per Dinesh: not a misspelling).
  'name-missing': { label: 'Horse name missing in comment', filter: 'namemissing' },
  // A running horse whose runner comment says it is SCRATCHED. (The code
  // name is from an earlier AI-comment check; shown as "Runner comment
  // problem", per Dinesh 20 Oct 2026: never "AI".)
  'ai-comment': { label: 'Runner comment problem', filter: 'aicomment' },
};
function commentChecks(doc) {
  const out = [];
  if (doc.rDiscipline !== 'T') return out;
  const running = (doc.runners || []).filter((r) => !r.isScratched);
  const rc = doc.raceCommentCheck || { tabWrong: [], unknown: [], misspelt: [] };
  if (rc.tabWrong.length) out.push({ code: 'race-comment-tab', text: `Race comment tab wrong (${commentTabText(rc.tabWrong)})` });
  if (rc.unknown.length) out.push({ code: 'race-comment-unknown', text: `Unknown horse in race comment (${rc.unknown.join(', ')})` });
  const about = running.filter((r) => r.commentAbout).map((r) => `${r.horseName}'s comment is about ${r.commentAbout}`);
  if (about.length) out.push({ code: 'comment-wrong-horse', text: `Comment names wrong horse (${about.join('; ')})` });
  // Runner comments too again (20 Oct 2026, per Dinesh): the racecard API
  // clients get says "BENEFCTOR (1)" for Benefactor as well.
  const misspelt = rc.misspelt.map((x) => `race comment: ${x.wrote} = ${x.horse}`)
    .concat(running.filter((r) => r.commentMisspelt).map((r) => `${r.horseName}'s comment: ${r.commentMisspelt}`));
  if (misspelt.length) out.push({ code: 'name-misspelt', text: `Horse name misspelt (${misspelt.join('; ')})` });
  const noName = running.filter((r) => r.commentPlaceholder).map((r) => r.horseName);
  if (noName.length || rc.placeholders) {
    const where = (rc.placeholders ? ['race comment'] : []).concat(noName.length ? [`runner comments of ${noName.join(', ')}`] : []);
    out.push({ code: 'name-missing', text: `Horse name missing in comment ("HORSENAME" instead of the name: ${where.join('; ')})` });
  }
  const saysScratched = running.filter((r) => r.commentSaysScratched).map((r) => r.horseName);
  if (saysScratched.length) out.push({ code: 'ai-comment', text: `Runner comment problem (says SCRATCHED but running: ${saysScratched.join(', ')})` });
  return out;
}

// --- Timezone/UTC cross-check: REMOVED 11 Aug 2026 -------------------------
//
// A whole timezone/UTC-offset validation feature (within-meeting peer
// comparison, then cross-meeting-same-day, then course-history baseline --
// see git history around 10-11 Aug 2026 for the full three-layer design,
// `computeTimezoneIssuesForMeeting`/`computeCrossMeetingTimezoneIssues`/
// `computeCourseHistoryTimezoneIssues`/`computeTimezoneIssues`,
// `computeUtcOffsetMinutes`/`formatUtcOffset`/`computeMajorityOffset`) was
// built 10-11 Aug 2026 to catch a real NZ - RICCARTON PARK bug where
// `rScheduleTimeUTC` was uniformly wrong for a whole meeting.
//
// Removed per Dinesh, 11 Aug 2026: "Time zone check pandrada remove
// pannunga, Time zone wena summa times mattu check pannunga podu" (remove
// the timezone check, just check the times instead), followed by "Times
// modal'la sonna madhiri <15 minutes gap irukka kudathu, same time wara
// kudathu, duplicate aagi irukka kudathu, na first'ku sonna vishayanga da"
// (like what I originally asked for -- no <15 min gap, no same/duplicate
// time -- those are the things I said first). That original ask is exactly
// the PRE-EXISTING "Schedule Issue" check just below (`GAP_THRESHOLD_MIN`,
// `highlighted`, `badTime`/`badTimeReason` in `buildSchedule()`) -- it
// already flags a race scheduled <15 minutes after the previous one, an
// exact-duplicate scheduled time within a meeting, and the 00:00 placeholder
// time. That check is untouched by this removal and remains the only
// schedule-time validation in this file.
//
// IMPORTANT if a UTC/local-mismatch-style check is ever requested again:
// this removal means the ONLY thing validated now is the LOCAL
// `rScheduleTime` value's shape/spacing -- `rScheduleTimeUTC` is no longer
// read or compared anywhere. That trades away the ability to catch the
// exact Riccarton Park class of bug (local time was correct, only the UTC
// field was wrong -- a purely local-time check cannot see that), which was
// a known, explicitly-accepted tradeoff at removal time, not an oversight.
//
// 26 Nov 2026: a UTC check is back, per Dinesh (data for TD's new Trader):
// integrity-checks.js `utc-offset`, only offsets the country can't have or
// that differ from the rest of the meeting -- see ONBOARDING.md.

// Per-runner issue label used in the click-through detail view. Combines the
// tab-number check (all disciplines), the trainer check (all disciplines),
// and the jockey check (Thoroughbred/Harness only -- Greyhound runners show
// a trainer column instead and have no jockey-based issue to flag beyond the
// trainer check already covering them).
function issueForRunner(runner, discipline, jockeyCountsMap, tabCountsMap, doc) {
  if (runner.isScratched) return '';
  const parts = [];
  const tabIssue = tabIssueForRunner(runner, tabCountsMap || new Map());
  if (tabIssue) parts.push(tabIssue);
  if (discipline !== 'G') {
    if (isBlank(runner.jockey)) {
      if (jockeysPending(doc)) parts.push('Jockey not declared yet');
      else if (!runner.missingJockeyIgnored) parts.push('Missing jockey');
    } else if (!isPlaceholderJockey(runner.jockey)) {
      const key = String(runner.jockey).trim().toLowerCase();
      if ((jockeyCountsMap.get(key) || 0) > 1 && !dupJockeyTooEarly(doc)) parts.push('Duplicate jockey (assigned to more than one runner in this race)');
    }
  }
  if (isBlank(runner.trainer)) parts.push('Missing trainer');
  if (discipline === 'T' && runner.hasFormLines === false) parts.push(formLinesIssueLabel(runner.formLinesByClient));
  if (discipline === 'T' && isAgeIssue(runner, doc)) parts.push(`Horse age issue (${ageProblem(runner, doc)})`);
  if (discipline === 'T' && !runner.runnerComment) parts.push('Missing runner comment');
  if (discipline === 'T' && commentTabWrong([runner], discipline).length) parts.push(`Comment tab wrong (says ${runner.runnerCommentTab}, now ${runner.tabNo})`);
  if (discipline === 'T' && runner.commentAbout) parts.push(`Comment names wrong horse (${runner.commentAbout})`);
  if (discipline === 'T' && runner.commentMisspelt) parts.push(`Name misspelt in comment (${runner.commentMisspelt})`);
  if (discipline === 'T' && runner.commentPlaceholder) parts.push('Horse name missing in comment (says "HORSENAME")');
  if (discipline === 'T' && runner.commentSaysScratched) parts.push('Runner comment says SCRATCHED');
  // 22 Sep 2026, per Dinesh: "Scratching update aagi illanna warning
  // waranu... runner name pakkathula like Age, Formline issues" -- attached
  // server-side (attachScratchingStatus) when the external scratchings feed
  // lists THIS runner as scratched but our own race doc doesn't have it
  // marked isScratched yet. All disciplines (the feed covers Thoroughbred/
  // Harness/Greyhound), unlike the T-only checks above.
  if (runner.missingScratching) parts.push('Scratching not updated');
  // Runner Missing / Mismatched (2 Oct 2026, per Dinesh) -- from the RAS
  // runner check, attached server-side by attachRunnersCheck, AUS + NZ.
  // Labelled (25 Oct 2026, per Dinesh): "Runner mismatched: Jockey Missing (Reserve 1)".
  if (Array.isArray(runner.runnerCheckDiffs)) parts.push(...runner.runnerCheckDiffs.map((t) => (PEDIGREE_TEXT.test(t) ? t : `Runner mismatched: ${t}`)));
  return parts.join(' | ');
}

// `ageIssueIgnored` is attached server-side (server.js, from the same
// external-config-file "manual override" store as formLineIgnores) --
// added 7 Sep 2026, per Dinesh: "Age issue vanda ada highlight pannunga...
// Age checked no issue anda madhiri check mark poda podunga" (highlight the
// age flag, but let someone manually confirm "checked, no issue" to clear
// it, same pattern as the existing "Confirm no form" override).
//
// The foal year rule (1 Dec 2026, per Dinesh, from the 25 Nov noise review:
// every horse flagged at 11-13 was a real old horse -- Punchestown and
// Southwell jumpers, Japan, Chile). The runner's slug ends in its foal year
// ("t-raging_monkey-aus-2015"): an age that doesn't match it (more than a
// year out, for birthdays) is flagged whatever the age. Otherwise only a
// really old horse is: over AGE_LIMIT_JUMPS in a jumps race (hurdle, chase,
// NH flat), over AGE_LIMIT_FLAT on the flat. Without a race (old callers),
// the plain MAX_EXPECTED_HORSE_AGE rule.
const AGE_LIMIT_FLAT = 12;
const AGE_LIMIT_JUMPS = 14;
const JUMPS_RE = /hurdle|chase|steeple|nh flat|bumper|national hunt/i;
function isJumpsRace(doc) {
  return JUMPS_RE.test(`${doc.rName || ''} ${doc.rDisplayName || ''} ${doc.rClass || ''}`);
}
function slugFoalYear(slug) {
  const m = /-(\d{4})$/.exec(String(slug || ''));
  const y = m ? Number(m[1]) : null;
  return y && y > 1975 && y <= new Date().getUTCFullYear() ? y : null;
}
// Why this runner's age is a problem, or null.
function ageProblem(runner, doc) {
  if (runner.ageIssueIgnored) return null;
  const n = Number(runner.age);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (!doc) return n > MAX_EXPECTED_HORSE_AGE ? `${n} years, over ${MAX_EXPECTED_HORSE_AGE}` : null;
  const raceYear = Number(String(doc.rDate || '').slice(0, 4)) || new Date().getUTCFullYear();
  const foal = slugFoalYear(runner.runnerSlug);
  if (foal && Math.abs(raceYear - foal - n) > 1) return `${n} years, but foaled ${foal} (${raceYear - foal})`;
  const jumps = isJumpsRace(doc);
  const limit = jumps ? AGE_LIMIT_JUMPS : AGE_LIMIT_FLAT;
  return n > limit ? `${n} years, over ${limit} for ${jumps ? 'jumps' : 'the flat'}` : null;
}
function isAgeIssue(runner, doc) {
  return Boolean(ageProblem(runner, doc));
}

function countAgeIssues(runners, discipline, doc) {
  if (discipline !== 'T') return null;
  if (!Array.isArray(runners)) return 0;
  return runners.filter((r) => !r.isScratched && isAgeIssue(r, doc)).length;
}

// The Default (no-client) racecard feed can be missing form lines for a
// runner while a specific client's own feed (e.g. "WSB") has real history for
// the exact same runner -- confirmed against a real Alice Springs R1 case,
// 28 Aug 2026. Rather than a flat "Missing form lines", this names which
// feed(s) are actually missing it so it's clear whether it's a total gap or
// just the generic feed.
function formLinesIssueLabel(formLinesByClient) {
  if (!formLinesByClient) return 'Missing form lines (no racecard data found)';
  const present = Object.keys(formLinesByClient).filter((c) => c !== 'Default' && formLinesByClient[c]);
  if (!present.length) return 'Missing form lines (all feeds, including Default)';
  return `Missing form lines (Default) -- present under: ${present.join(', ')}`;
}

/**
 * @param {Array<{_id, rCourseDisplayName, rCountry, rDiscipline, rNo, rClass, rPrizeMoney, rScheduleTime, runners}>} docs
 * @returns {{ byDiscipline: { T: {meetings, maxRaceNo}, H: {...}, G: {...} } }}
 */
function buildSchedule(docs, dateStr) {
  const groups = new Map();
  // 4 Sep 2026, per Dinesh -- videos only ever get uploaded for TODAY's
  // races (the pipeline runs same-day), so flagging a future date's races
  // as "missing" would just be permanent noise for every meeting that
  // hasn't happened yet. Restricted to today regardless of whether the race
  // has resulted -- a race can pick up its video before the DB shows a
  // result, so "hasn't resulted yet" alone isn't a safe reason to skip it.
  const isToday = dateStr === todayStr();

  for (const doc of docs) {
    const key = `${doc.rCourseDisplayName}|${doc.rCountry}|${doc.rDiscipline}`;
    if (!groups.has(key)) {
      groups.set(key, {
        meeting: doc.rCourseDisplayName,
        country: doc.rCountry,
        discipline: doc.rDiscipline,
        // TAB / Non-TAB is a meeting-level designation (from the `meetings`
        // collection's `isTAB` field, joined in by server.js via meetingId).
        // Defaults to true (TAB) when unknown so older callers/tests that
        // don't pass it still render normally.
        isTAB: doc.isTAB !== false,
        races: new Map(),
      });
    }
    // Racing Australia's meeting type (server.js applyMeetingType, 6 Nov 2026).
    if (doc.meetingType && !groups.get(key).meetingType) groups.get(key).meetingType = doc.meetingType;
    // Duplicate race documents for the same meeting+race number do happen
    // (confirmed 15 Sep 2026, per Dinesh -- Greyhound MANDURAH had a full
    // second doc per race, an older one whose rScheduleTime never got
    // corrected sitting alongside a freshly re-scraped one with the real
    // time). Without this check, whichever doc the DB query happened to
    // return LAST for that race number silently won -- not necessarily the
    // freshest one -- so one meeting could show a random mix of stale and
    // current times across its races. Always keep the doc with the newer
    // createdAt.
    const group = groups.get(key);
    const existingRace = group.races.get(doc.rNo);
    if (existingRace && ingestTime(existingRace.createdAt) >= ingestTime(doc.createdAt)) {
      continue;
    }
    const entry = {
      id: doc._id,
      createdAt: doc.createdAt || null,
      clock: parseClock(doc.rScheduleTime),
      rScheduleTime: doc.rScheduleTime || null,
      startUtc: doc.rScheduleTimeUTC || null, // Overview countdown (Oct 2026)
      rClass: doc.rClass || '',
      rPrizeMoney: doc.rPrizeMoney || '',
      // Second source (server.js applyTimeMismatch, 1 Dec 2026).
      sourceMissingRaces: Array.isArray(doc.sourceMissingRaces) ? doc.sourceMissingRaces : [],
      sourceMissingFrom: doc.sourceMissingFrom || null,
      sourceAbandoned: doc.sourceAbandoned || null,
      missingJockeyCount: jockeysPending(doc) ? 0 : countMissingJockeys(doc.runners, doc.rDiscipline),
      pendingJockeyCount: jockeysPending(doc) ? countMissingJockeys(doc.runners, doc.rDiscipline) || 0 : 0,
      duplicateJockeyCount: dupJockeyTooEarly(doc) ? 0 : countDuplicateJockeyGroups(doc.runners, doc.rDiscipline),
      tabIssueCount: countTabNoIssues(doc.runners),
      missingTrainerCount: countMissingTrainers(doc.runners),
      missingFormCount: countMissingFormLines(doc.runners, doc.rDiscipline),
      ageIssueCount: countAgeIssues(doc.runners, doc.rDiscipline, doc),
      missingRunnerCommentCount: countMissingRunnerComments(doc.runners, doc.rDiscipline),
      // Race-level (not per-runner), attached server-side the same way as
      // hasVideo -- `doc.hasRaceComment` is null for non-Thoroughbred races
      // (see attachFormLineStatus), so this stays false for them too rather
      // than flagging a check that was never actually run.
      missingRaceComment: doc.hasRaceComment === false,
      scratchedInComment: commentScratchCheck(doc, dateStr),
      commentTabWrong: commentTabWrong(doc.runners, doc.rDiscipline),
      commentChecks: commentChecks(doc),
      // UK / US runner-comment problems (server.js) -- not a dashboard
      // warning, only the admin notification (19 Oct 2026, per Dinesh).
      commentVersionIssues: Array.isArray(doc.commentVersionIssues) ? doc.commentVersionIssues : [],
      status: deriveRaceStatus(doc),
      resultString: doc.resultString || '',
      isTrial: Boolean(doc.isTrail), // `isTrail` is the DB's field name
      // `hasVideo` is attached server-side (server.js's attachVideoStatus) for
      // every Thoroughbred race in AUS/GB/SAF/IRE, checked or not yet run --
      // undefined means "not checked at all" (different discipline/country).
      // `videoUrl` (the icon/link) shows for ANY race with a video, any date,
      // any status. The "missing" WARNING is restricted to today (see
      // `isToday` above), resulted or not.
      // An ignored race (server.js video-ignore, 25 Oct 2026) isn't flagged.
      missingVideo: doc.hasVideo === false && !doc.videoIgnored && isToday,
      videoUrl: doc.videoUrl || null,
      // `missingSpeedMap` is attached server-side (attachSpeedMapStatus) for
      // Greyhound races only, and only when the external stats source
      // actually has this race's prediction data but our own `speedMaps`
      // collection doesn't -- a genuine sync gap, not "no prediction made
      // yet" (21 Sep 2026, per Dinesh, re: a Greyhound race with no Speed
      // Map tab even though the source had data for it).
      missingSpeedMap: Boolean(doc.missingSpeedMap),
      // `resultSources` (29 Dec 2026): which of the two result sources (RAS, SRP)
      // already have this race, attached server-side (attachResultSources) only
      // for races without a result; used for the "Results Missing" reason.
      resultSources: doc.resultSources || null,
      // `missingScratching`/`missingScratchingNames` are attached server-side
      // (attachScratchingStatus) for every discipline, when the external
      // scratchings feed lists a runner as scratched that our own race doc
      // doesn't yet have marked isScratched (21 Sep 2026, per Dinesh).
      missingScratching: Boolean(doc.missingScratching),
      missingScratchingNames: Array.isArray(doc.missingScratchingNames) ? doc.missingScratchingNames : [],
      // Runners check (server.js attachRunnersCheck): runners whose details
      // differ, plus race-level lines (a runner absent/scratched on one side).
      runnerMismatch: Boolean(doc.runnerMismatch),
      // Sire / dam flags (16 Dec 2026) counted on their own: they're the
      // horse record, not the field, and stay out of the Re-scrape alerts.
      runnerMismatchCount: (doc.runners || []).filter((r) => Array.isArray(r.runnerCheckDiffs) && !r.isScratched && r.runnerCheckDiffs.some((t) => !PEDIGREE_TEXT.test(t))).length,
      runnerPedigreeCount: (doc.runners || []).filter((r) => Array.isArray(r.runnerCheckDiffs) && !r.isScratched && r.runnerCheckDiffs.some((t) => PEDIGREE_TEXT.test(t))).length,
      runnerCheckLines: Array.isArray(doc.runnerCheckLines) ? doc.runnerCheckLines : [],
      // Our time vs the RAS API's, a race not run yet (server.js applyTimeMismatch).
      timeMismatch: doc.timeMismatch || null,
      // Trader data-integrity checks (server.js attachIntegrityChecks, integrity-checks.js).
      integrityChecks: Array.isArray(doc.integrityChecks) ? doc.integrityChecks : [],
    };
    // An abandoned race raises no issues at all (20 Oct 2026, per Dinesh:
    // "Abandoned meeting-la edawadu issue irunda ignore pannunga, Missing
    // Jockey and Scratching anda madhiri enda issue wandalu").
    if (entry.status === 'abandoned') Object.assign(entry, ABANDONED_QUIET);
    group.races.set(doc.rNo, entry);
  }

  const meetings = [];
  for (const g of groups.values()) {
    const raceNos = [...g.races.keys()].sort((a, b) => a - b);

    // Detect races that share the exact same clock time within this meeting
    // -- a strong signal of a bad/placeholder scheduled time, not a real gap.
    const labelCounts = new Map();
    for (const rNo of raceNos) {
      const clock = g.races.get(rNo).clock;
      if (clock) labelCounts.set(clock.label, (labelCounts.get(clock.label) || 0) + 1);
    }

    const races = {};
    let prevMinutes = null;
    let prevLabel = null;
    let prevRNo = null;

    for (const rNo of raceNos) {
      const {
        id, clock, startUtc, rClass, rPrizeMoney, sourceMissingRaces, sourceMissingFrom, sourceAbandoned, missingJockeyCount, pendingJockeyCount, duplicateJockeyCount, tabIssueCount,
        missingTrainerCount, missingFormCount, ageIssueCount, missingRunnerCommentCount, missingRaceComment, scratchedInComment, commentTabWrong, commentChecks, commentVersionIssues, status, resultString, isTrial, missingVideo, videoUrl, missingSpeedMap, resultSources,
        missingScratching, missingScratchingNames, runnerMismatch, runnerMismatchCount, runnerPedigreeCount, runnerCheckLines, timeMismatch, integrityChecks,
      } = g.races.get(rNo);

      let gapMinutes = null;
      let highlighted = false;
      // Uncommon schedules (11 Oct 2026, per Dinesh: "edawadu uncommen ha
      // irunda ada indicate pannunga"): a race starting before the one
      // numbered before it -- previously folded into a 23-hour "gap" and
      // missed -- and a gap of 3 hours or more between races.
      let startsEarly = false;
      if (clock && prevMinutes !== null) {
        const raw = clock.minutes - prevMinutes;
        // A real midnight rollover is late evening -> early morning.
        startsEarly = raw < 0 && !(prevMinutes >= 20 * 60 && clock.minutes < 6 * 60);
        gapMinutes = raw < 0 ? raw + 24 * 60 : raw;
        highlighted = !startsEarly && gapMinutes < GAP_THRESHOLD_MIN;
      }

      let badTimeReason = null;
      if (clock) {
        const isDuplicateTime = labelCounts.get(clock.label) > 1;
        const isPlaceholderTime = clock.label === '00:00';
        if (isPlaceholderTime) badTimeReason = 'Time not set (00:00)';
        else if (isDuplicateTime) badTimeReason = `Same time as another race at this meeting (${clock.label})`;
        else if (startsEarly) badTimeReason = `Starts before R${prevRNo} (${prevLabel})`;
        else if (gapMinutes != null && gapMinutes >= LONG_GAP_MIN) {
          badTimeReason = `${Math.floor(gapMinutes / 60)}h ${String(gapMinutes % 60).padStart(2, '0')}m after R${prevRNo} (${prevLabel})`;
        }
      }
      if (status === 'abandoned') { badTimeReason = null; highlighted = false; }

      races[rNo] = clock
        ? {
            id,
            label: clock.label,
            startUtc,
            rClass,
            rPrizeMoney,
            gapMinutes,
            highlighted,
            missingJockeyCount,
            pendingJockeyCount,
            sourceMissingRaces,
            sourceMissingFrom,
            sourceAbandoned,
            missingJockeysFlagged: missingJockeyCount > MISSING_JOCKEY_BORDER_THRESHOLD,
            duplicateJockeyCount,
            badTime: Boolean(badTimeReason),
            badTimeReason,
            tabIssueCount,
            missingTrainerCount,
            missingFormCount,
            missingFormFlagged: missingFormCount > MISSING_FORM_BORDER_THRESHOLD,
            ageIssueCount,
            ageIssueFlagged: ageIssueCount > 0,
            missingRunnerCommentCount,
            missingRunnerCommentFlagged: missingRunnerCommentCount > 0,
            missingRaceComment,
            scratchedInComment,
            commentTabWrong,
            commentChecks,
            commentVersionIssues,
            status,
            resultString,
            isTrial,
            missingVideo,
            videoUrl,
            missingSpeedMap,
            resultSources,
            missingScratching,
            missingScratchingNames,
            runnerMismatch,
            runnerMismatchCount,
            runnerPedigreeCount,
            runnerCheckLines,
            timeMismatch,
            integrityChecks,
          }
        : null;
      if (clock) {
        prevMinutes = clock.minutes;
        prevLabel = clock.label;
        prevRNo = rNo;
      }
    }

    // Whole-meeting time problems, shown as a tag on the meeting name.
    const timed = raceNos.map((n) => races[n]).filter(Boolean);
    let scheduleNote = null;
    if (timed.length >= 2 && timed.every((r) => r.label === '00:00')) scheduleNote = 'Times not set';
    else if (timed.length >= 3 && timed.every((r) => r.label === timed[0].label)) scheduleNote = `All races at ${timed[0].label}`;

    // Missing Results gap detection (24 Sep 2026, per Dinesh, re: ANKARA --
    // "R1 and R3 Results update aagi irukku, R2 results missing" -- flags a
    // race with NO result when a LATER race at the SAME meeting already has
    // one, since a later race couldn't genuinely have resulted before an
    // earlier one -- that only happens when the earlier race's result is
    // missing from our feed, a real sync gap. Abandoned races (and trials,
    // which don't get published results either) are excluded -- no result
    // is ever expected there, so that's not a gap to flag ("Without
    // abandoned, or canceled race ha irunda ignore pannunga").
    // Also (31 Oct 2026, per Dinesh: BARCALDINE R1-R3 ran with no results
    // and no later race had any): no result RESULTS_LATE_MIN minutes after
    // its scheduled time.
    {
      let laterHasResult = false;
      const nowMs = Date.now();
      for (let i = raceNos.length - 1; i >= 0; i--) {
        const race = races[raceNos[i]];
        if (!race) continue;
        const hasResult = Boolean(race.resultString);
        const raw = String(race.startUtc || '');
        const start = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(raw) ? raw : `${raw}Z`);
        const minsSince = Number.isFinite(start) ? Math.floor((nowMs - start) / 60000) : null;
        const late = minsSince != null && minsSince >= RESULTS_LATE_MIN;
        race.missingResult = !hasResult && race.status !== 'abandoned' && !race.isTrial && (laterHasResult || late);
        race.missingResultText = !race.missingResult ? null
          : (laterHasResult ? 'no results yet, a later race already has them' : `no results ${minsSince} min after its scheduled time`)
            + resultSourceReason(race.resultSources);
        if (hasResult) laterHasResult = true;
      }
    }

    // Races missing from the meeting (1 Dec 2026, per Dinesh: Japan OHI's R2
    // was missing until he fixed it -- "except FR thawara, matta ella
    // countrykku check pannunga naduvula races missing irukkanu"): a gap in
    // the race numbers from R1 up to the last race. The issue sits on the
    // race after the gap (so the Overview, tickets and popup get it); the
    // grid's empty cell shows "Missing". France skips race numbers in its
    // own programme (11 FR meetings in Nov 2026, no other country had a gap).
    const missingRaceNos = [];
    if (!RACE_GAP_EXEMPT.has(String(g.country || '').toUpperCase())) {
      let prev = 0;
      for (const n of raceNos) {
        const race = races[n];
        if (n - prev > 1 && race && race.status !== 'abandoned') {
          race.missingRaceNos = [];
          for (let k = prev + 1; k < n; k++) race.missingRaceNos.push(k);
          missingRaceNos.push(...race.missingRaceNos);
        }
        prev = n;
      }
    }
    // The second source's races we don't have (the last races of a meeting too).
    for (const n of raceNos) {
      const race = races[n];
      if (!race || !race.sourceMissingRaces || !race.sourceMissingRaces.length || race.status === 'abandoned') continue;
      // (not one we have by now: an official site's count is read every 8 h)
      const extraNos = race.sourceMissingRaces.filter((k) => !missingRaceNos.includes(k) && !races[k]);
      if (!extraNos.length) continue;
      race.missingRaceNos = [...new Set([...(race.missingRaceNos || []), ...extraNos])].sort((a, b) => a - b);
      race.missingRaceSource = race.sourceMissingFrom;
      missingRaceNos.push(...extraNos);
    }

    // Meeting-level issue summary -- true if ANY race at this meeting has
    // that kind of issue. Drives the "Issue" filter dropdown (Missing Jockey
    // / Duplicate Jockey / Missing TAB / Missing Trainer / Schedule Issue /
    // Meetings with Issues / Healthy Meetings), which filters whole
    // meeting-rows since the grid can't hide individual cells without
    // breaking the table shape. hasAbandoned is tracked separately (drives
    // the "ABBN" tag, not the Issue filter/hasAnyIssue -- an abandoned race
    // isn't a DATA problem to fix, just a status to show).
    let hasMissingJockey = false;
    let hasDuplicateJockey = false;
    let hasMissingTab = false;
    let hasMissingTrainer = false;
    let hasMissingForm = false;
    let hasAgeIssue = false;
    let hasMissingRunnerComment = false;
    let hasMissingVideo = false;
    let hasMissingSpeedMap = false;
    let hasMissingScratching = false;
    let hasRunnerMismatch = false;
    let hasMissingResults = false;
    let hasTimeMismatch = false;
    let hasMissingRaceComment = false;
    let hasScratchedInComment = false;
    let hasCommentTabWrong = false;
    const commentCheckCodes = new Set();
    const integrityCodes = new Set();
    let hasScheduleIssue = false;
    let hasAbandoned = false;
    let hasSourceAbandoned = false;
    for (const rNo of raceNos) {
      const race = races[rNo];
      if (!race) continue;
      if (race.missingJockeyCount > 0) hasMissingJockey = true;
      if (race.duplicateJockeyCount > 0) hasDuplicateJockey = true;
      if (race.tabIssueCount > 0) hasMissingTab = true;
      if (race.missingTrainerCount > 0) hasMissingTrainer = true;
      if (race.missingFormFlagged) hasMissingForm = true;
      if (race.ageIssueFlagged) hasAgeIssue = true;
      if (race.missingRunnerCommentFlagged) hasMissingRunnerComment = true;
      if (race.missingVideo) hasMissingVideo = true;
      if (race.missingSpeedMap) hasMissingSpeedMap = true;
      if (race.missingScratching) hasMissingScratching = true;
      if (race.runnerMismatch) hasRunnerMismatch = true;
      if (race.missingResult) hasMissingResults = true;
      if (race.timeMismatch) hasTimeMismatch = true;
      if (race.missingRaceComment) hasMissingRaceComment = true;
      if (race.scratchedInComment && race.scratchedInComment.length) hasScratchedInComment = true;
      if (race.commentTabWrong && race.commentTabWrong.length) hasCommentTabWrong = true;
      (race.commentChecks || []).forEach((c) => commentCheckCodes.add(c.code));
      (race.integrityChecks || []).forEach((c) => integrityCodes.add(c.code));
      if (race.badTime) hasScheduleIssue = true;
      if (race.status === 'abandoned') hasAbandoned = true;
      if (race.sourceAbandoned) hasSourceAbandoned = true;
    }
    const hasMissingRace = missingRaceNos.length > 0;
    const hasAnyIssue = hasSourceAbandoned || hasMissingRace || hasMissingJockey || hasDuplicateJockey || hasMissingTab || hasMissingTrainer || hasMissingForm || hasAgeIssue || hasMissingRunnerComment || hasMissingVideo || hasMissingSpeedMap || hasMissingScratching || hasRunnerMismatch || hasMissingResults || hasTimeMismatch || hasMissingRaceComment || hasScratchedInComment || hasCommentTabWrong || commentCheckCodes.size > 0 || integrityCodes.size > 0 || hasScheduleIssue;

    meetings.push({
      meeting: g.meeting, country: g.country, discipline: g.discipline, isTAB: g.isTAB, meetingType: g.meetingType || null,
      hasMissingJockey, hasDuplicateJockey, hasMissingTab, hasMissingTrainer, hasMissingForm, hasAgeIssue, hasMissingRunnerComment, hasMissingVideo, hasMissingSpeedMap, hasMissingScratching, hasRunnerMismatch, hasMissingResults, hasTimeMismatch, hasMissingRaceComment, hasScratchedInComment, hasCommentTabWrong, commentCheckCodes: [...commentCheckCodes], integrityCodes: [...integrityCodes], hasScheduleIssue, hasAnyIssue, hasAbandoned,
      hasMissingRace, missingRaceNos, hasSourceAbandoned,
      scheduleNote,
      races,
    });
  }

  const byDiscipline = {};
  for (const disc of DISCIPLINE_ORDER) {
    const discMeetings = meetings
      .filter((m) => m.discipline === disc)
      // country-wise grouping first, then meeting name within each country;
      // Metropolitan meetings at the top of theirs (6 Nov 2026, per Dinesh:
      // "Metropolitan meetings ella AUS listala Topku konduvanga").
      .sort((a, b) => a.country.localeCompare(b.country)
        || (b.meetingType === 'Metro') - (a.meetingType === 'Metro')
        || a.meeting.localeCompare(b.meeting));
    const maxRaceNo = discMeetings.reduce((max, m) => {
      const nums = Object.keys(m.races).map(Number);
      return Math.max(max, nums.length ? Math.max(...nums) : 0);
    }, 0);
    byDiscipline[disc] = { meetings: discMeetings, maxRaceNo };
  }

  const countries = [...new Set(meetings.map((m) => m.country))].sort();

  return { byDiscipline, countries };
}

// Our DB uses inconsistent country strings for the same country across
// records (confirmed 9 Sep 2026 via a distinct-values query) -- normalize
// them all to one canonical code before routing to a site below.
const COUNTRY_ALIASES = {
  GBR: 'GB', 'UNITED KINGDOM': 'GB',
  NZL: 'NZ',
  'KOREA, REPUBLIC OF': 'KOR',
  JAPAN: 'JPN',
  ARE: 'UAE',
  SA: 'SAU',
  BAH: 'BHR',
  MAS: 'MAL', MYS: 'MAL',
  IRL: 'IRE',
  ZAF: 'SAF',
};

function canonicalCountry(rCountry) {
  if (!rCountry) return null;
  const upper = String(rCountry).toUpperCase().trim();
  return COUNTRY_ALIASES[upper] || upper;
}

// racing.hkjc.com keys its racecard by course code, not name.
function hkCourseCode(course) {
  const c = String(course || '').toUpperCase();
  if (c.includes('HAPPY VALLEY')) return 'HV';
  if (c.includes('SHA TIN')) return 'ST';
  return null;
}

// "Site for check" link, extended to every country this dashboard sees (9
// Sep 2026, per Dinesh -- a list of official racing-authority sites, one
// per country/discipline). Only a handful of these key their race pages by
// date + race number alone (UAE, Saudi Arabia, Bahrain, Hong Kong) -- for
// those a deep link straight to the race is built below. Every other site
// (Australia's own Racing Australia included, as of 9 Sep 2026) needs an
// internal ID/hash/session this dashboard has no way to generate, OR
// (Racing Australia specifically) simply doesn't have the meeting's form
// published even when the URL itself is right -- confirmed 8-9 Sep 2026
// against two different real meetings (Belmont Park and Randwick, both
// with the correct short course name) that still showed "Form information
// for this meeting is not currently available". Rather than keep chasing
// one-off naming/availability fixes, this links to the site's general
// racing/meetings page instead of guessing a specific race URL and landing
// on a dead link (Dinesh's call, 9 Sep 2026: a working general link beats
// a guessed-wrong -- or simply unpublished -- deep one).
const GENERAL_CHECK_SITE_BY_COUNTRY = {
  AUS_T: 'https://www.racingaustralia.horse/home.aspx',
  FR_H: 'https://www.letrot.com/',
  FR: 'https://www.france-galop.com/en/racing',
  NZ: 'https://loveracing.nz/',
  ITY: 'https://ippica.snai.it/',
  KOR: 'https://race.kra.co.kr/globalEn/raceCardsDetailSeoul.do',
  MAL: 'https://www.selangorturfclub.com/horse-racing/local-racing/race-card/',
  GB: 'https://www.racingpost.com/racecards/',
  GER: 'https://www.deutscher-galopp.de/',
  TUR: 'https://www.tjk.org/EN/YarisSever/Info/Page/GunlukYarisProgrami',
  ARG: 'https://www.studbook.org.ar/reuniones',
  IRE: 'https://www.racingpost.com/racecards/',
  USA: 'https://www.equibase.com/static/entry/index.html',
};

function buildExternalCheckUrl(doc) {
  const country = canonicalCountry(doc.rCountry);
  if (!country) return null;
  const dateStr = doc.rDate;
  const raceNo = doc.rNo;
  const course = doc.rCourseDisplayName || doc.rCourse || '';

  if (country === 'AUS') {
    if (doc.rDiscipline === 'H') return 'https://www.harness.org.au/racing/';
    if (doc.rDiscipline === 'G') return 'https://www.thedogs.com.au/';
    return GENERAL_CHECK_SITE_BY_COUNTRY.AUS_T;
  }
  // gallop.co.za keys its racecard purely by date + race number, no course
  // (confirmed 9 Sep 2026, per Dinesh's example URL) -- South Africa mostly
  // runs one meeting/day, so this is safe most days, but on the rarer
  // multi-meeting day (confirmed via our own data -- e.g. Fairview +
  // Greyville both racing 4 Sep 2026) race N could exist at either meeting,
  // and this link may land on the wrong one. Accepted trade-off, same as
  // the deep links below.
  if (country === 'SAF' && dateStr && raceNo) {
    return `https://www.gallop.co.za/#meeting#${dateStr.replace(/-/g, '')}#${raceNo}`;
  }
  if (country === 'UAE' && dateStr && raceNo) {
    return `https://emiratesracing.com/racecard/${dateStr}/${raceNo}/declarations`;
  }
  if (country === 'SAU' && dateStr && raceNo) {
    return `https://jcsa.sa/en/races/${dateStr.replace(/-/g, '')}/${raceNo}/declared`;
  }
  if (country === 'BHR' && dateStr && raceNo) {
    return `https://bahrainturfclub.com/racecard/${dateStr}/${raceNo}/results`;
  }
  if (country === 'HK' && dateStr && raceNo) {
    const code = hkCourseCode(course);
    return code
      ? `https://racing.hkjc.com/en-us/local/information/racecard?racedate=${dateStr.replace(/-/g, '/')}&Racecourse=${code}&RaceNo=${raceNo}`
      : 'https://racing.hkjc.com/';
  }
  if (country === 'FR') {
    return GENERAL_CHECK_SITE_BY_COUNTRY[doc.rDiscipline === 'H' ? 'FR_H' : 'FR'];
  }
  return GENERAL_CHECK_SITE_BY_COUNTRY[country] || null;
}

// The comment style (AU / UK / US) written for that country's punters;
// everyone else gets AU, the company's home style.
function commentStyleFor(country) {
  const c = String(country || '').toUpperCase();
  if (['USA', 'US', 'CAN', 'MEX', 'PR'].includes(c)) return 'US';
  if (['GB', 'GBR', 'UK', 'IRE', 'IRL', 'FR', 'GER', 'ITY', 'SPA', 'SWE'].includes(c)) return 'UK';
  return 'AU';
}

function pickSpotlights(byStyle, country) {
  if (!byStyle) return [];
  return byStyle[commentStyleFor(country)] || byStyle.AU || Object.values(byStyle)[0] || [];
}

// Builds the click-through detail payload for one race document (full runners).
// When the race has finished (resultString and/or per-runner finish position
// "fp" present), runners are sorted by finishing position instead of tab
// number, and each runner carries its finishing position for display.
// The popup's own race issues, worked out from the race it just loaded (the
// grid cell's copy can be minutes old -- Te Aroha R8 21 Oct 2026 offered a
// "Horse name missing" ticket the fresh popup no longer had). Kinds that
// need the whole meeting (gaps between races, later races' results) are
// left out; the page keeps those from the grid.
// The integrity checks need the whole day's races (and weeks of history).
const MEETING_WIDE_ISSUES = new Set(['schedule-issue', 'missing-results', 'missing-race', ...Object.keys(INTEGRITY_CHECKS)]);
function popupIssues(doc) {
  try {
    const schedule = buildSchedule([doc], doc.rDate);
    const race = Object.values(schedule.byDiscipline).flatMap((x) => x.meetings)
      .flatMap((m) => Object.values(m.races)).find((r) => r && r.id === doc._id);
    return race ? raceIssueList(race).filter((i) => !MEETING_WIDE_ISSUES.has(i.code)) : null;
  } catch (e) {
    return null;
  }
}

function buildRaceDetail(doc) {
  // Abandoned: no issues in the popup either (see ABANDONED_QUIET).
  const abandoned = deriveRaceStatus(doc) === 'abandoned';
  const counts = jockeyCounts(doc.runners);
  const tabCounts = tabNoCounts(doc.runners);
  const clock = parseClock(doc.rScheduleTime);
  const hasResult = Boolean(doc.resultString) || (doc.runners || []).some((r) => r.fp != null);
  const runners = (doc.runners || [])
    .slice()
    .sort((a, b) => {
      // Scratched runners always sink to the bottom of the list (9 Sep 2026,
      // per Dinesh), regardless of finish position or tab number.
      const aScr = Boolean(a.isScratched);
      const bScr = Boolean(b.isScratched);
      if (aScr !== bScr) return aScr ? 1 : -1;
      if (hasResult) {
        const fa = a.fp != null ? a.fp : Infinity;
        const fb = b.fp != null ? b.fp : Infinity;
        if (fa !== fb) return fa - fb;
      }
      return (a.tabNo || 0) - (b.tabNo || 0);
    })
    .map((r) => ({
      runnerId: r.runnerId || null,
      tabNo: r.tabNo != null ? r.tabNo : null,
      position: r.fp != null ? r.fp : null,
      horseName: r.horseName || '',
      jockey: r.jockey || '',
      trainer: r.trainer || '',
      age: r.age != null ? r.age : null,
      sex: r.sex || null,
      // Barrier/box position (14 Sep 2026, per Dinesh) -- native field on
      // the runner subdocument (`bp`, no join needed), reliably populated
      // for every discipline: a real barrier draw for Thoroughbred/Harness,
      // and the box number for Greyhound (same as tabNo there by nature).
      barrierPosition: r.bp != null ? r.bp : null,
      // region/sire/dam/colour/pastRaces/performanceStatistics come from the
      // racecards join (server.js's attachFormLineStatus) -- Thoroughbred
      // only, so these are null for Harness/Greyhound runners.
      region: r.region || null,
      sire: r.sire || null,
      dam: r.dam || null,
      colour: r.colour || null,
      // Racing silk description (9 Sep 2026, per Dinesh) -- e.g. "Purple,
      // White Star, White And Purple Stars Sleeves And Cap". Native field on
      // the runner subdocument itself (no join needed). The DB also has a
      // matching `silkURL` image, but that S3 bucket returns AccessDenied
      // for anonymous reads, so the client renders an SVG silk from this
      // text instead of trying to load an image.
      silkDescription: r.colors || null,
      pastRaces: Array.isArray(r.pastRaces) ? r.pastRaces : [],
      performanceStatistics: r.performanceStatistics || null,
      // Per-runner narrative comment (18 Sep 2026, per Dinesh) -- same
      // racecards join as sire/dam/pastRaces above, Thoroughbred only.
      runnerComment: r.runnerComment || null,
      // Current/live odds (14 Sep 2026, per Dinesh) -- same racecards join
      // as region/sire/dam above, Thoroughbred only. A decimal-odds string
      // (e.g. "4.4"), or null when this runner's market isn't priced yet.
      currentOdds: r.currentOdds || null,
      // Carrying weight in kg (14 Sep 2026, per Dinesh) -- same racecards
      // join as currentOdds above, Thoroughbred only.
      weightKg: r.weightKg || null,
      // Compact form-figures string (e.g. "8x61") -- same racecards join,
      // Thoroughbred only (18 Sep 2026, per Dinesh).
      formFigures: r.formFigures || null,
      isScratched: Boolean(r.isScratched),
      issue: abandoned ? '' : issueForRunner(r, doc.rDiscipline, counts, tabCounts, doc),
      // Runner check issues with their keys (popup Ignore buttons).
      runnerCheckItems: Array.isArray(r.runnerCheckItems) && !r.isScratched && !abandoned ? r.runnerCheckItems : [],
    }));

  // Marks the single lowest-priced non-scratched runner as the market
  // favourite (14 Sep 2026, per Dinesh, matching reference punting sites)
  // -- only when at least one runner actually has a real price; most races
  // have none yet (see currentOdds comment above), and this stays unset then.
  let favouriteIdx = -1;
  let favouriteOdds = Infinity;
  runners.forEach((r, i) => {
    if (r.isScratched || !r.currentOdds) return;
    const val = parseFloat(String(r.currentOdds).replace(/^\$+/, ''));
    if (!isNaN(val) && val > 0 && val < favouriteOdds) {
      favouriteOdds = val;
      favouriteIdx = i;
    }
  });
  if (favouriteIdx !== -1) runners[favouriteIdx].isFavourite = true;

  return {
    id: doc._id,
    date: doc.rDate,
    url: raceUrl({ discipline: doc.rDiscipline, country: doc.rCountry, meeting: doc.rCourseDisplayName, date: doc.rDate, rNo: doc.rNo }),
    meeting: doc.rCourseDisplayName,
    meetingType: doc.meetingType || null,
    rName: doc.rName || doc.rDisplayName || '',
    country: doc.rCountry,
    discipline: doc.rDiscipline,
    disciplineLabel: disciplineLabel(doc.rDiscipline),
    rNo: doc.rNo,
    rClass: doc.rClass || '',
    rDistance: doc.rDistance || '',
    rPrizeMoney: doc.rPrizeMoney || '',
    timeLabel: clock ? clock.label : null,
    startUtc: doc.rScheduleTimeUTC || null, // ticket priority (Oct 2026)
    resultString: doc.resultString || null,
    hasResult,
    isTrial: Boolean(doc.isTrail), // `isTrail` is the DB's field name
    // Matches buildSchedule's rule: the "missing" warning only applies to
    // today's races (videos only ever get uploaded same-day).
    missingVideo: !abandoned && doc.hasVideo === false && !doc.videoIgnored && doc.rDate === todayStr(),
    // Missing video Ignore (25 Oct 2026): who ignored it, or whether it can be.
    videoIgnored: !abandoned && doc.hasVideo === false && doc.videoIgnored ? doc.videoIgnored : null,
    canIgnoreVideo: !abandoned && doc.hasVideo === false && doc.rDate === todayStr(),
    videoUrl: doc.videoUrl || null,
    // Race-level runners check differences (a runner absent or scratched on one
    // side); per-runner ones are in each runner's issue text.
    runnerCheckLines: Array.isArray(doc.runnerCheckLines) && !abandoned ? doc.runnerCheckLines : [],
    runnerCheckLineItems: Array.isArray(doc.runnerCheckLineItems) && !abandoned ? doc.runnerCheckLineItems : [],
    runnersCheckedAt: doc.runnersCheckedAt || null,
    // Race-level preview commentary from the racecards join (Thoroughbred
    // only -- see server.js's attachFormLineStatus). `hasRaceComment` is
    // null (not false) for non-T races, so this stays false for them too.
    raceComment: doc.raceComment || null,
    missingRaceComment: !abandoned && doc.hasRaceComment === false,
    // Scratched runners the comment still mentions (15 Oct 2026): warned and highlighted in the popup.
    scratchedInComment: abandoned ? [] : commentScratchCheck(doc),
    // Time mismatch with the RAS API (22 Oct 2026): the popup's line and Ignore button.
    timeMismatch: !abandoned && doc.timeMismatch ? { ...doc.timeMismatch, text: timeMismatchText(clock ? clock.label : null, doc.timeMismatch) } : null,
    // This race's issues, fresh (ticket buttons; see popupIssues).
    issues: abandoned ? [] : popupIssues(doc),
    // Spotlights from `llmContent` (server.js's attachSpotlights), in the
    // race country's style, falling back to any style the race has:
    // [{ horse, name, explanation }].
    spotlights: pickSpotlights(doc.llmSpotlights, doc.rCountry),
    // Comments V2 (comments-v2.js via server.js's attachCommentsV2):
    // { AU|UK|US: { overview, runners: { tab: text }, spotlights } }, and the
    // style the Comments V2 tab opens with.
    commentsV2: doc.commentsV2 || null,
    commentStyle: commentStyleFor(doc.rCountry),
    // Sex restriction (e.g. "Fillies", "Colts & Geldings") -- same
    // racecards join as raceComment above, same "Thoroughbred only" scope.
    sexRestriction: doc.sexRestriction || null,
    // "Site for check" link -- see buildExternalCheckUrl above.
    externalCheckUrl: buildExternalCheckUrl(doc),
    // Speed map (8 Sep 2026, per Dinesh -- a screenshot + a reference site,
    // https://forms.tddatastream.com/race-card/...). One prediction per
    // runner from the `speedMaps` collection (server.js) -- kept as its own
    // array rather than merged onto `runners` since it's shown as a
    // separate "Speed Map" tab in the popup, not part of the main table.
    speedMap: Array.isArray(doc.speedMapPredictions)
      ? doc.speedMapPredictions.map((p) => ({
          runnerId: p.runnerId || null,
          runnerNumber: p.runnerNumber != null ? p.runnerNumber : null,
          runnerName: p.runnerName || '',
          barrierSpeedMeasure: p.barrierSpeedMeasure != null ? p.barrierSpeedMeasure : null,
          barrierSpeedRating: p.barrierSpeedRating || null,
          settlingSpeedMeasure: p.settlingSpeedMeasure != null ? p.settlingSpeedMeasure : null,
          settlingSpeedName: p.settlingSpeedName || null,
          closingSpeedMeasure: p.closingSpeedMeasure != null ? p.closingSpeedMeasure : null,
          closingSpeedRating: p.closingSpeedRating || null,
          paceRating: p.paceRating != null ? p.paceRating : null,
          paceCode: p.paceCode || null,
          paceCategory: p.paceCategory || null,
        }))
      : null,
    runners,
  };
}

/**
 * Flat, downloadable issues report across every meeting/race for one date --
 * everything the grid highlights (missing/duplicate jockey, tab number
 * problems, bad/placeholder times) PLUS meeting/race-level integrity checks
 * that only make sense across the whole date (duplicate meetings, duplicate
 * race numbers within a meeting, missing/gapped race numbers).
 *
 * @param {Array} docs - same race docs buildSchedule() takes (ALL disciplines
 *   for the date, not just the currently selected tab -- Dinesh asked for
 *   "ella meetings and races", i.e. every meeting/race with any issue).
 * @param {string} dateStr
 * @returns {Array<{date, country, discipline, meeting, rNo, time, issues}>}
 */
function buildIssuesReport(docs, dateStr) {
  // meetingKey (course|country|discipline) -> Set of distinct meetingIds seen.
  // More than one distinct meetingId for the same course/country/discipline
  // on this date is itself a data problem (the same meeting ingested twice).
  const meetingIdsByMeetingKey = new Map();
  // meetingId (or a fallback key if meetingId is missing) -> aggregate info
  // used for missing/duplicate race-number and duplicate-time detection.
  const meetingAgg = new Map();

  for (const doc of docs) {
    const meetingKey = `${doc.rCourseDisplayName}|${doc.rCountry}|${doc.rDiscipline}`;
    if (!meetingIdsByMeetingKey.has(meetingKey)) meetingIdsByMeetingKey.set(meetingKey, new Set());
    if (doc.meetingId) meetingIdsByMeetingKey.get(meetingKey).add(doc.meetingId);

    const midKey = doc.meetingId || meetingKey;
    if (!meetingAgg.has(midKey)) {
      meetingAgg.set(midKey, {
        meeting: doc.rCourseDisplayName, country: doc.rCountry, discipline: doc.rDiscipline,
        raceNoCounts: new Map(), labelCounts: new Map(),
      });
    }
    const agg = meetingAgg.get(midKey);
    agg.raceNoCounts.set(doc.rNo, (agg.raceNoCounts.get(doc.rNo) || 0) + 1);
    const clock = parseClock(doc.rScheduleTime);
    if (clock) agg.labelCounts.set(clock.label, (agg.labelCounts.get(clock.label) || 0) + 1);
  }

  const duplicateMeetingKeys = new Set();
  for (const [key, ids] of meetingIdsByMeetingKey.entries()) {
    if (ids.size > 1) duplicateMeetingKeys.add(key);
  }

  const rows = [];

  for (const doc of docs) {
    const meetingKey = `${doc.rCourseDisplayName}|${doc.rCountry}|${doc.rDiscipline}`;
    const midKey = doc.meetingId || meetingKey;
    const agg = meetingAgg.get(midKey);
    const clock = parseClock(doc.rScheduleTime);

    const missingJockeyCount = countMissingJockeys(doc.runners, doc.rDiscipline) || 0;
    const duplicateJockeyGroups = countDuplicateJockeyGroups(doc.runners, doc.rDiscipline);
    const tabIssueCount = countTabNoIssues(doc.runners);
    const missingTrainerCount = countMissingTrainers(doc.runners);
    const missingFormCount = countMissingFormLines(doc.runners, doc.rDiscipline) || 0;
    const ageIssueCount = countAgeIssues(doc.runners, doc.rDiscipline, doc) || 0;
    const isDuplicateRaceNo = (agg.raceNoCounts.get(doc.rNo) || 0) > 1;
    const isPlaceholderTime = Boolean(clock) && clock.label === '00:00';
    const isDuplicateTime = Boolean(clock) && !isPlaceholderTime && (agg.labelCounts.get(clock.label) || 0) > 1;
    const isDuplicateMeeting = duplicateMeetingKeys.has(meetingKey);

    const issues = [];
    if (isDuplicateMeeting) issues.push('Duplicate meeting (same course/country/discipline under more than one meeting ID)');
    if (isDuplicateRaceNo) issues.push('Duplicate race number within this meeting');
    if (missingJockeyCount > 0) issues.push(`Missing jockey x${missingJockeyCount}`);
    if (duplicateJockeyGroups > 0) issues.push(`Duplicate jockey x${duplicateJockeyGroups}`);
    if (tabIssueCount > 0) issues.push(`Tab number issue x${tabIssueCount} (missing/zero/duplicate)`);
    if (missingTrainerCount > 0) issues.push(`Missing trainer x${missingTrainerCount}`);
    if (missingFormCount > MISSING_FORM_BORDER_THRESHOLD) issues.push(`Missing form lines x${missingFormCount}`);
    if (ageIssueCount > 0) issues.push(`Horse age issue x${ageIssueCount}`);
    if (isPlaceholderTime) issues.push('Placeholder scheduled time (00:00)');
    if (isDuplicateTime) issues.push(`Duplicate scheduled time (${clock.label}) with another race at this meeting`);
    if (deriveRaceStatus(doc) === 'abandoned') issues.push('Race abandoned');

    if (issues.length) {
      rows.push({
        date: dateStr,
        country: doc.rCountry,
        discipline: disciplineLabel(doc.rDiscipline),
        meeting: doc.rCourseDisplayName,
        rNo: doc.rNo,
        time: clock ? clock.label : '',
        issues: issues.join('; '),
      });
    }
  }

  // Missing race numbers (gaps in the sequence, e.g. R1, R2, R4 -> R3 missing)
  // have no race document at all, so they're added as their own rows here.
  for (const [, agg] of meetingAgg.entries()) {
    const raceNos = [...agg.raceNoCounts.keys()].sort((a, b) => a - b);
    for (let i = 1; i < raceNos.length; i++) {
      const gap = raceNos[i] - raceNos[i - 1];
      if (gap > 1) {
        for (let n = raceNos[i - 1] + 1; n < raceNos[i]; n++) {
          rows.push({
            date: dateStr,
            country: agg.country,
            discipline: disciplineLabel(agg.discipline),
            meeting: agg.meeting,
            rNo: n,
            time: '',
            issues: 'Missing race number (gap in sequence -- no race document found)',
          });
        }
      }
    }
  }

  rows.sort((a, b) => a.country.localeCompare(b.country) || a.meeting.localeCompare(b.meeting) || a.rNo - b.rNo);
  return rows;
}

function csvEscape(value) {
  const s = value == null ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function issuesReportToCsv(rows) {
  const headers = ['Date', 'Country', 'Discipline', 'Meeting', 'Race No', 'Scheduled Time', 'Issues'];
  const lines = [headers.map(csvEscape).join(',')];
  for (const r of rows) {
    lines.push([r.date, r.country, r.discipline, r.meeting, r.rNo, r.time, r.issues].map(csvEscape).join(','));
  }
  return lines.join('\r\n');
}

// Meetings list download -- added 7 Sep 2026 per Dinesh: "Anda datela irukka
// ella meetings list a download pandradukku option wenu... Select pannanu
// Thoroughbred ha Harness ha and Greyhound hanu or All metings ha nu" (a
// downloadable list of every meeting on a date, with a discipline filter --
// one discipline, or all). One row per MEETING (not per race or runner),
// reusing buildSchedule()'s own grouping so the export always matches what
// the grid would show for the same date/discipline. `disciplineFilter` is
// one of DISCIPLINE_ORDER, or falsy for every discipline.
function buildMeetingsListReport(docs, dateStr, disciplineFilter) {
  const schedule = buildSchedule(docs, dateStr);
  const disciplines = DISCIPLINE_ORDER.includes(disciplineFilter) ? [disciplineFilter] : DISCIPLINE_ORDER;

  const rows = [];
  for (const disc of disciplines) {
    for (const m of schedule.byDiscipline[disc].meetings) {
      const raceNos = Object.keys(m.races).map(Number).sort((a, b) => a - b);
      const races = raceNos.map((n) => m.races[n]).filter(Boolean);
      let firstRaceTime = '';
      for (const n of raceNos) {
        if (m.races[n] && m.races[n].label) { firstRaceTime = m.races[n].label; break; }
      }
      rows.push({
        date: dateStr,
        country: m.country,
        discipline: disciplineLabel(disc),
        disciplineCode: disc,
        meeting: m.meeting,
        tab: m.isTAB ? 'TAB' : 'Non-TAB',
        raceCount: raceNos.length,
        firstRaceTime,
        trial: races.some((r) => r.isTrial) ? 'Yes' : 'No',
        abandoned: (m.hasAbandoned || races.some((r) => r.status === 'abandoned')) ? 'Yes' : 'No',
        hasIssues: m.hasAnyIssue ? 'Yes' : 'No',
      });
    }
  }

  rows.sort((a, b) => a.country.localeCompare(b.country) || a.meeting.localeCompare(b.meeting));
  return rows;
}

function meetingsListReportToCsv(rows) {
  const headers = ['Date', 'Country', 'Discipline', 'Meeting', 'TAB/Non-TAB', 'Races', 'First Race Time', 'Trial', 'Abandoned', 'Has Issues'];
  const lines = [headers.map(csvEscape).join(',')];
  for (const r of rows) {
    lines.push([r.date, r.country, r.discipline, r.meeting, r.tab, r.raceCount, r.firstRaceTime, r.trial, r.abandoned, r.hasIssues].map(csvEscape).join(','));
  }
  return lines.join('\r\n');
}

// Full meeting details download -- added 10 Aug 2026 per Dinesh: "Edwadu oru
// meeting full details download panna option wenu... Alice Springs meeting
// download pannumna anda meeting full race details download pannanu", same
// 4 formats as the issues report. Unlike buildIssuesReport (one row per
// RACE, only when something's wrong), this is one row per RUNNER across
// EVERY race at ONE specific meeting, wrong-or-not -- it's a full export of
// what's on the grid + modal for that meeting, not a validation report.
// `docs` must already be scoped to a single meeting (course+country+
// discipline+date) by the caller (server.js queries by those four fields).
function buildMeetingDetailsReport(docs, dateStr) {
  const rows = [];
  const sorted = docs.slice().sort((a, b) => a.rNo - b.rNo);

  for (const doc of sorted) {
    const clock = parseClock(doc.rScheduleTime);
    const hasResult = Boolean(doc.resultString) || (doc.runners || []).some((r) => r.fp != null);
    const runners = (doc.runners || []).slice().sort((a, b) => {
      if (hasResult) {
        const fa = a.fp != null ? a.fp : Infinity;
        const fb = b.fp != null ? b.fp : Infinity;
        if (fa !== fb) return fa - fb;
      }
      return (a.tabNo || 0) - (b.tabNo || 0);
    });

    const base = {
      date: dateStr,
      country: doc.rCountry,
      discipline: disciplineLabel(doc.rDiscipline),
      meeting: doc.rCourseDisplayName,
      rNo: doc.rNo,
      raceName: doc.rName || doc.rDisplayName || '',
      rClass: doc.rClass || '',
      prizeMoney: doc.rPrizeMoney || '',
      scheduledTime: clock ? clock.label : '',
      status: STATUS_LABELS[deriveRaceStatus(doc)] || deriveRaceStatus(doc),
      resultString: doc.resultString || '',
    };

    if (!runners.length) {
      // Still emit one row so a race with zero runner records isn't
      // silently dropped from the export.
      const row = Object.assign({}, base, { tabNo: '', horseName: '', jockey: '', trainer: '', scratched: '', position: '' });
      if (doc.rDiscipline === 'G') delete row.jockey;
      rows.push(row);
      continue;
    }

    for (const r of runners) {
      const row = Object.assign({}, base, {
        tabNo: r.tabNo != null ? r.tabNo : '',
        horseName: r.horseName || '',
        jockey: r.jockey || '',
        trainer: r.trainer || '',
        scratched: r.isScratched ? 'Yes' : 'No',
        position: r.fp != null ? r.fp : '',
      });
      // Greyhounds have no jockey (22 Oct 2026, per Dinesh): no field, and
      // the CSV / Excel / PDF leave the column out (reportHasJockey).
      if (doc.rDiscipline === 'G') delete row.jockey;
      rows.push(row);
    }
  }

  return rows;
}

// The Jockey column, unless every row is a greyhound's (no jockey field).
function reportHasJockey(rows) {
  return !rows.length || rows.some((r) => 'jockey' in r);
}

function meetingDetailsReportToCsv(rows) {
  const withJockey = reportHasJockey(rows);
  const headers = [
    'Date', 'Country', 'Discipline', 'Meeting', 'Race No', 'Race Name', 'Class', 'Prize Money',
    'Scheduled Time', 'Status', 'Result', 'Tab No', 'Horse', ...(withJockey ? ['Jockey'] : []), 'Trainer', 'Scratched', 'Position',
  ];
  const lines = [headers.map(csvEscape).join(',')];
  for (const r of rows) {
    lines.push([
      r.date, r.country, r.discipline, r.meeting, r.rNo, r.raceName, r.rClass, r.prizeMoney,
      r.scheduledTime, r.status, r.resultString, r.tabNo, r.horseName, ...(withJockey ? [r.jockey] : []), r.trainer, r.scratched, r.position,
    ].map(csvEscape).join(','));
  }
  return lines.join('\r\n');
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// Country flags (22 Sep 2026, per Dinesh: "Idella podunga Country name
// munnukku" -- a flag before every country name/code) -- this DB's own
// `rCountry` codes are a messy mix of 2/3-letter codes (some countries have
// two: "GB"/"GBR", "IRE"/"IRL", "NZ"/"NZL", "SAF"/"ZAF", "CA"/"CAN",
// "PA"/"PAN", all seen in real data), none of them the real ISO 3166-1
// alpha-2 code flag image CDNs expect, so this maps each one seen in the DB
// to its ISO2. Images come from flagcdn.com (a free, public flag-image CDN
// -- confirmed reachable, and its 40x27/40x20-px file sizes exactly match
// the reference flag images Dinesh attached, i.e. that's already his
// source) at a fixed 20x15 box so every flag lines up regardless of the
// country's own flag aspect ratio, with a 2x (40x30) srcset for sharpness.
const COUNTRY_FLAG_ISO = {
  ARE: 'ae', ARG: 'ar', AUS: 'au', BRZ: 'br', CA: 'ca', CAN: 'ca', CHI: 'cl',
  DEN: 'dk', FR: 'fr', GB: 'gb', GBR: 'gb', GER: 'de', HK: 'hk', IRE: 'ie',
  IRL: 'ie', ITY: 'it', JPN: 'jp', KOR: 'kr', MAL: 'my', MEX: 'mx', MUS: 'mu',
  NZ: 'nz', NZL: 'nz', PA: 'pa', PAN: 'pa', SAF: 'za', SAU: 'sa', SPA: 'es',
  SRB: 'rs', SWE: 'se', TUR: 'tr', UAE: 'ae', URU: 'uy', USA: 'us', ZAF: 'za',
};
function countryFlagImg(countryCode) {
  const iso = COUNTRY_FLAG_ISO[String(countryCode || '').toUpperCase()];
  if (!iso) return '';
  return `<img class="country-flag" src="https://flagcdn.com/20x15/${iso}.png" srcset="https://flagcdn.com/40x30/${iso}.png 2x" width="20" height="15" alt="">`;
}

// Readable race links (1 Oct 2026, per Dinesh, like racingandsports.com.au):
// /race/thoroughbred/australia/kalgoorlie/2026-10-01/R1. Country names come
// through the same ISO mapping as the flags, so GB and GBR both become
// great-britain; a code with no name stays as the lowercase code. The same
// rules are duplicated in dashboard.html (raceUrlClient) for links built in
// the browser -- keep the two in step.
const COUNTRY_SLUG_BY_ISO = {
  ae: 'uae', ar: 'argentina', au: 'australia', br: 'brazil', ca: 'canada', cl: 'chile', de: 'germany', dk: 'denmark',
  es: 'spain', fr: 'france', gb: 'great-britain', hk: 'hong-kong', ie: 'ireland', it: 'italy', jp: 'japan',
  kr: 'south-korea', mu: 'mauritius', mx: 'mexico', my: 'malaysia', nz: 'new-zealand', pa: 'panama', rs: 'serbia',
  sa: 'saudi-arabia', se: 'sweden', tr: 'turkey', us: 'usa', uy: 'uruguay', za: 'south-africa',
};
const DISCIPLINE_SLUGS = { T: 'thoroughbred', H: 'harness', G: 'greyhound' };

function slugify(text) {
  return String(text || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function countrySlug(code) {
  const upper = String(code || '').toUpperCase();
  return COUNTRY_SLUG_BY_ISO[COUNTRY_FLAG_ISO[upper]] || slugify(upper);
}

function raceUrl({ discipline, country, meeting, date, rNo }) {
  return `/race/${DISCIPLINE_SLUGS[discipline] || slugify(discipline)}/${countrySlug(country)}/${slugify(meeting)}/${date}/R${rNo}`;
}

function formatDateHeading(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-AU', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

// UTC-based so a day offset never lands on the wrong date around a DST
// transition -- used for the date-picker's Yesterday/Tomorrow/Next 2 Days
// shortcuts (7 Sep 2026, per Dinesh -- see renderHtml's datePickerHtml).
function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

// Short "07 Sep 2026" label for the date-picker trigger button --
// formatDateHeading's full "Monday, 7 September 2026" is for the page
// heading, too long for a small button.
function formatDatePickerLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

// HTML page skeletons live in views/*.html (styles in public/styles.css,
// served statically by server.js) -- read once at startup and filled in per
// request via renderTemplate() below. Only the meeting/race grid itself is
// still built as an HTML string here, since that part is genuinely dynamic
// (one row per DB result) and can't be a static file.
const DASHBOARD_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'dashboard.html'), 'utf8');
const LOGIN_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'login.html'), 'utf8');
const MEETINGS_LIST_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'meetings-list.html'), 'utf8');
const ADMIN_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'admin.html'), 'utf8');
const ADMIN_DENIED_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'admin-denied.html'), 'utf8');
const CHANGES_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'changes.html'), 'utf8');
const SYSTEM_HEALTH_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'system-health.html'), 'utf8');
const TRADER_FEED_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'trader-feed.html'), 'utf8');
const MISSING_MEETINGS_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'missing-meetings.html'), 'utf8');
const COMMENT_CHECKS_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'comment-checks.html'), 'utf8');
const OVERVIEW_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'overview.html'), 'utf8');
const TICKETS_TEMPLATE = fs.readFileSync(path.join(__dirname, 'views', 'tickets.html'), 'utf8');

// styles.css is served with a long cache lifetime in production, so the
// pages link it as /styles.css?v=<file mtime>: a new upload gets a new URL
// and browsers can't keep using a stale copy.
const STYLES_PATH = path.join(__dirname, 'public', 'styles.css');
function stylesVersion() {
  try {
    return Math.floor(fs.statSync(STYLES_PATH).mtimeMs).toString(36);
  } catch (e) {
    return '0';
  }
}

// "Logged in as X | Logout", plus an Admin link for anyone with at least
// one admin-area section (see accessOf in server.js).
function renderUserBlock(username, access) {
  if (!username) return '';
  // Overview for whoever has it; Tickets for admins (every ticket), My
  // tickets for work users (Oct 2026); view users get neither.
  const overviewLink = access && access.overview ? `<a class="meetings-list-link" href="/overview"><i class="fa-solid fa-gauge-high"></i> Overview</a>` : '';
  let ticketsLink = '';
  if (access && access.admin) ticketsLink = `<a class="meetings-list-link" href="/tickets"><i class="fa-solid fa-ticket"></i> Tickets</a>`;
  else if (access && access.work) ticketsLink = `<a class="meetings-list-link" href="/my-tickets"><i class="fa-solid fa-ticket"></i> My tickets</a>`;
  const adminLink = access && access.any ? `<a class="meetings-list-link admin-link" href="/admin"><i class="fa-solid fa-user-shield"></i> Admin</a>` : '';
  // Race alerts bell + browser pop-ups (public/alerts.js): Overview users who
  // can make changes (its buttons mark issues fixed).
  const alertsBell = access && access.overview && access.work
    ? `<button type="button" class="alerts-bell" id="alertsBell" aria-label="Race alerts" aria-expanded="false" aria-controls="alertsPanel" hidden><i class="fa-solid fa-bell" aria-hidden="true"></i><span class="alerts-count" hidden>0</span></button><script src="/alerts.js?v=${stylesVersion()}" defer></script>`
    : '';
  // View logins (12 Oct 2026): every page hides its change buttons (styles.css
  // .view-only); the server refuses the changes anyway.
  const viewOnly = access && !access.work ? `<script>document.documentElement.classList.add('view-only');</script>` : '';
  // Install the dashboard as an app (public/app.js shows it when the browser can).
  const installBtn = `<button type="button" class="install-app-btn" id="installAppBtn" title="Install RacingHub as an app" aria-label="Install app" hidden><i class="fa-solid fa-mobile-screen-button" aria-hidden="true"></i><span class="install-label">Install app</span></button>`;
  return `${viewOnly}${installBtn}${alertsBell}${overviewLink}${ticketsLink}${adminLink}<span class="session-info">Logged in as <strong>${escapeHtml(username)}</strong> | <a class="logout-link" href="/logout"><i class="fa-solid fa-right-from-bracket"></i> Logout</a></span>`;
}

// User Activity | System Health | Data Changes | Missing Data buttons
// across the admin-area pages, only the sections this user has.
const ADMIN_SECTIONS = [
  { key: 'activity', href: '/admin', icon: 'fa-users', label: 'User Activity' },
  { key: 'health', href: '/system-health', icon: 'fa-heart-pulse', label: 'System Health' },
  // Same permission as System Health (30 Dec 2026): the Trader's pushes against our data.
  { key: 'health', id: 'trader', href: '/trader-feed', icon: 'fa-scale-balanced', label: 'Trader Feed' },
  { key: 'changes', href: '/changes', icon: 'fa-clock-rotate-left', label: 'Data Changes' },
  { key: 'missing', href: '/missing-meetings', icon: 'fa-triangle-exclamation', label: 'Missing Data' },
  // Given like the others since 28 Oct 2026 (master admins only before).
  { key: 'commentChecks', href: '/comment-checks', icon: 'fa-magnifying-glass', label: 'Comment Checks' },
];
function renderAdminTabs(active, access) {
  return `<nav class="adm-tabs" aria-label="Admin sections">${ADMIN_SECTIONS.filter((s) => access && access[s.key]).map((s) =>
    `<a class="adm-tab${(s.id || s.key) === active ? ' on' : ''}" href="${s.href}"${(s.id || s.key) === active ? ' aria-current="page"' : ''}><i class="fa-solid ${s.icon}"></i> ${s.label}</a>`).join('')}</nav>`;
}

function renderAdminPage(options = {}) {
  return renderTemplate(ADMIN_TEMPLATE, { USERNAME_BLOCK: renderUserBlock(options.username, options.access), ADMIN_TABS_HTML: renderAdminTabs('activity', options.access) });
}

function renderAdminDeniedPage() {
  return renderTemplate(ADMIN_DENIED_TEMPLATE, {});
}

function renderChangesPage(options = {}) {
  return renderTemplate(CHANGES_TEMPLATE, { USERNAME_BLOCK: renderUserBlock(options.username, options.access), ADMIN_TABS_HTML: renderAdminTabs('changes', options.access) });
}

function renderSystemHealthPage(options = {}) {
  return renderTemplate(SYSTEM_HEALTH_TEMPLATE, { USERNAME_BLOCK: renderUserBlock(options.username, options.access), ADMIN_TABS_HTML: renderAdminTabs('health', options.access) });
}

function renderTraderFeedPage(options = {}) {
  return renderTemplate(TRADER_FEED_TEMPLATE, { USERNAME_BLOCK: renderUserBlock(options.username, options.access), ADMIN_TABS_HTML: renderAdminTabs('trader', options.access) });
}

function renderMissingMeetingsPage(options = {}) {
  return renderTemplate(MISSING_MEETINGS_TEMPLATE, { USERNAME_BLOCK: renderUserBlock(options.username, options.access), ADMIN_TABS_HTML: renderAdminTabs('missing', options.access) });
}

function renderCommentChecksPage(options = {}) {
  return renderTemplate(COMMENT_CHECKS_TEMPLATE, { USERNAME_BLOCK: renderUserBlock(options.username, options.access), ADMIN_TABS_HTML: renderAdminTabs('commentChecks', options.access) });
}

function renderOverviewPage(options = {}) {
  return renderTemplate(OVERVIEW_TEMPLATE, { USERNAME_BLOCK: renderUserBlock(options.username, options.access) });
}

// mode "all" (admins: every ticket assigned to them) or "mine" (the tickets
// this user raised).
function renderTicketsPage(options = {}) {
  const all = options.mode === 'all';
  return renderTemplate(TICKETS_TEMPLATE, {
    USERNAME_BLOCK: renderUserBlock(options.username, options.access),
    TICKETS_MODE: all ? 'all' : 'mine',
    TICKETS_TITLE: all ? 'All tickets' : 'My tickets',
  });
}

function renderTemplate(template, vars) {
  const allVars = { STYLES_VERSION: stylesVersion(), ...vars };
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => (key in allVars ? allVars[key] : match));
}

// "Time mismatch (ours 14:25, RAS 14:37, +12 min)" -- both in the venue's
// local time: the RAS one is ours moved by the difference.
function timeMismatchText(label, t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(label || '');
  let ras = `${String(t.rasUtc).slice(11, 16)} UTC`;
  if (m) {
    const x = (((Number(m[1]) * 60 + Number(m[2]) + t.mins) % 1440) + 1440) % 1440;
    ras = `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
  }
  return `Time mismatch (ours ${label || '?'}, ${t.src || 'RAS'} ${ras}, ${t.mins > 0 ? '+' : ''}${t.mins} min)`;
}

// One race's data issues as { code, text } -- the grid's issue icon/tooltip
// and the Overview page / issue workflow / tickets (Oct 2026) all use this,
// so they always agree. `code` is stable per kind of issue (it keys the
// workflow status and ClickUp tickets: `${raceId}|${code}`).
function raceIssueList(race) {
  const out = [];
  const add = (code, text) => out.push({ code, text });
  if (race.missingJockeyCount > 0) add('missing-jockey', `Missing Jockey (${race.missingJockeyCount})`);
  if (race.duplicateJockeyCount > 0) add('duplicate-jockey', `Duplicate Jockey (${race.duplicateJockeyCount})`);
  if (race.tabIssueCount > 0) add('tab-issue', `Missing/Duplicate TAB number (${race.tabIssueCount})`);
  if (race.missingTrainerCount > 0) add('missing-trainer', `Missing Trainer (${race.missingTrainerCount})`);
  if (race.missingFormFlagged) add('missing-form', `Missing Form Lines (${race.missingFormCount})`);
  if (race.ageIssueFlagged) add('age-issue', `Horse Age Issue (${race.ageIssueCount})`);
  if (race.missingRunnerCommentFlagged) add('missing-runner-comment', `Missing Runner Comment (${race.missingRunnerCommentCount})`);
  if (race.missingVideo) add('missing-video', 'Missing Video');
  if (race.missingSpeedMap) add('missing-speed-map', 'Missing Speed Map');
  if (race.missingScratching) add('missing-scratching', `Scratching Not Updated (${race.missingScratchingNames.join(', ')})`);
  if (race.runnerMismatch) {
    const lines = [...(race.runnerCheckLines || [])];
    if (race.runnerMismatchCount) lines.push(`Runner Mismatched (${race.runnerMismatchCount} runner${race.runnerMismatchCount === 1 ? '' : 's'})`);
    if (race.runnerPedigreeCount) lines.push(`Sire / Dam Mismatched (${race.runnerPedigreeCount} runner${race.runnerPedigreeCount === 1 ? '' : 's'})`);
    lines.forEach((line) => add('runner-mismatch', line));
  }
  if (race.missingResult) add('missing-results', `Results Missing (${race.missingResultText || 'no results yet'})`);
  if (race.timeMismatch) add('time-mismatch', timeMismatchText(race.label, race.timeMismatch));
  if (race.missingRaceComment) add('missing-race-comment', 'Missing Race Comment');
  if (race.scratchedInComment && race.scratchedInComment.length) {
    add('scratched-in-comment', `Scratched runner in comment (${race.scratchedInComment.map((s) => `${s.tab != null ? `#${s.tab} ` : ''}${s.name}`).join(', ')})`);
  }
  if (race.commentTabWrong && race.commentTabWrong.length) add('comment-tab', `Comment tab wrong (${commentTabText(race.commentTabWrong)})`);
  (race.commentChecks || []).forEach((c) => add(c.code, c.text));
  // An ignorable one carries its key for the popup's Ignore button.
  (race.integrityChecks || []).forEach((c) => out.push({
    code: c.code, text: `${INTEGRITY_CHECKS[c.code] ? INTEGRITY_CHECKS[c.code].label : c.code} (${c.text})`, ...(c.ignorable ? { key: c.key } : {}),
  }));
  if (race.missingRaceNos && race.missingRaceNos.length) add('missing-race', `Race missing (${race.missingRaceNos.map((n) => `R${n}`).join(', ')} not in the meeting${race.missingRaceSource ? `, ${race.missingRaceSource} has ${race.missingRaceNos.length === 1 ? 'it' : 'them'}` : ''})`);
  if (race.sourceAbandoned) add('source-abandoned', `Abandoned at source (${race.sourceAbandoned} says abandoned, open in ours)`);
  if (race.badTime) add('schedule-issue', `Schedule Issue (${race.badTimeReason})`);
  else if (race.highlighted) add('schedule-issue', `Schedule Issue (${race.gapMinutes} min after the previous race)`);
  return out;
}

// Scratched runners the race comment still talks about (15 Oct 2026, per
// Dinesh): by tab number in brackets -- "ORMARINS (5)" -- or by the horse's
// name in capitals, the way the comments write names (capitals only, so a
// scratched "RAIN" doesn't match the word "rain"). -> [{ tab, name }]
function scratchedInComment(comment, runners) {
  const text = String(comment || '');
  if (!text) return [];
  const tabs = new Set([...text.matchAll(/\((\d{1,2})\)/g)].map((m) => Number(m[1])));
  const out = [];
  for (const r of runners || []) {
    if (!r || !r.isScratched) continue;
    const tab = r.tabNo != null ? Number(r.tabNo) : null;
    const name = String(r.horseName || '').trim().toUpperCase();
    const byTab = tab != null && tabs.has(tab);
    const byName = name.length >= 3 && new RegExp(`(^|[^A-Z0-9'])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Z0-9'])`).test(text);
    if (byTab || byName) out.push({ tab, name: r.horseName || '' });
  }
  return out;
}

// Which races get the check (15 Oct 2026, per Dinesh): every race on a later
// day than today (tomorrow's meetings), and today's races still more than
// 12 hours from the jump. A runner scratched closer to the race than that
// is a late scratching the comment couldn't know about -- not an issue.
// dateStr: the schedule's date (the grid's docs don't carry rDate).
const COMMENT_SCRATCH_MIN_HOURS = 12;
function commentScratchCheck(doc, dateStr) {
  if (!doc || !doc.raceComment) return [];
  const laterDay = String(doc.rDate || dateStr || '') > todayStr();
  const start = Date.parse(doc.rScheduleTimeUTC || '');
  const farAway = Number.isFinite(start) && start - Date.now() > COMMENT_SCRATCH_MIN_HOURS * 60 * 60 * 1000;
  if (!laterDay && !farAway) return [];
  return scratchedInComment(doc.raceComment, doc.runners);
}

// Friendly names for the issue codes (Overview, tickets).
const ISSUE_LABELS = {
  'missing-jockey': 'Missing jockey', 'duplicate-jockey': 'Duplicate jockey', 'tab-issue': 'Missing/duplicate TAB number',
  'missing-trainer': 'Missing trainer', 'missing-form': 'Missing form lines', 'age-issue': 'Horse age issue',
  'missing-runner-comment': 'Missing runner comment', 'missing-video': 'Missing video', 'missing-speed-map': 'Missing speed map',
  'missing-scratching': 'Scratching not updated', 'runner-mismatch': 'Runner missing / mismatched', 'missing-results': 'Results missing', 'time-mismatch': 'Time mismatch',
  'missing-race-comment': 'Missing race comment', 'schedule-issue': 'Schedule issue', 'missing-race': 'Race missing', 'source-abandoned': 'Abandoned at source',
  'scratched-in-comment': 'Scratched runner in comment', 'comment-tab': 'Comment tab wrong',
  ...Object.fromEntries(Object.entries(COMMENT_CHECKS).map(([code, c]) => [code, c.label])),
  ...Object.fromEntries(Object.entries(INTEGRITY_CHECKS).map(([code, c]) => [code, c.label])),
};

// Every issue on a day's schedule, one entry per race + kind (several
// runner-check lines of one race are one entry with all of them as detail).
function collectIssues(schedule) {
  const out = [];
  for (const disc of Object.keys(schedule.byDiscipline)) {
    for (const m of schedule.byDiscipline[disc].meetings) {
      for (const [rNo, race] of Object.entries(m.races)) {
        if (!race) continue;
        const byCode = new Map();
        for (const i of raceIssueList(race)) {
          if (!byCode.has(i.code)) byCode.set(i.code, []);
          byCode.get(i.code).push(i.text);
        }
        for (const [code, texts] of byCode) {
          out.push({
            key: `${race.id}|${code}`, raceId: race.id, code, label: ISSUE_LABELS[code] || code, detail: texts.join(' · '),
            meeting: m.meeting, country: m.country, discipline: m.discipline, rNo: Number(rNo),
            time: race.label, startUtc: race.startUtc || null, status: race.status, resulted: Boolean(race.resultString),
            metro: m.meetingType === 'Metro',
          });
        }
      }
    }
  }
  return out;
}

function renderMeetingsTable(meetings, maxRaceNo, dateStr, includeTrials) {
  const cols = Array.from({ length: maxRaceNo }, (_, i) => i + 1);
  const headerCells = cols.map((n) => `<th>R${n}</th>`).join('') + '<th class="trader-col" title="Ready for the Trader? Races not run yet only">Trader</th><th class="status-col">Status</th>';

  let lastCountry = null;
  const rows = meetings.length
    ? meetings.map((m) => {
        // Per-race issue breakdown for this meeting (15 Sep 2026, per Dinesh
        // -- "Edawadu missing issues... Dash board'la Status-la mattu
        // warning waranu... Warning click panna enda racela enna
        // issues-nu kaattanu"). Every data-quality flag (jockey/tab/
        // trainer/form/age/video/comment/schedule) used to show up as its
        // own coloured outline + superscript badge directly on the
        // race-time cell -- all removed below, replaced by one row per
        // affected race here, shown when the meeting's Status icon (built
        // further down) is clicked.
        const meetingRaceIssues = [];
        const cells = cols.map((n) => {
          const race = m.races[n];
          if (!race) {
            // A race missing from the middle of the meeting (Missing race check).
            if ((m.missingRaceNos || []).includes(n)) return `<td class="cell empty missing-race-cell" title="R${n} is missing from this meeting">R${n}<br>Missing</td>`;
            return '<td class="cell empty">&mdash;</td>';
          }

          let cls = 'cell time clickable';
          if (race.resultString) cls += ' has-result';
          if (race.status === 'abandoned') cls += ' abandoned-race';
          if (race.isTrial) cls += ' trial-race';
          if (race.badTime) cls += ' bad-time-cell'; // time shown in red (11 Oct 2026)

          const raceIssues = raceIssueList(race);
          const raceIssueLines = raceIssues.map((i) => i.text);
          if (raceIssueLines.length) meetingRaceIssues.push({ rNo: n, lines: raceIssueLines });

          // These used to be readable straight off the cell's CSS classes
          // (removed above) -- dashboard.html's popup race-nav bar (the
          // R1/R2/R3... strip inside an open race popup, unrelated to this
          // grid) still needs to know which OTHER races at this meeting
          // have an issue, so that data moves to explicit data-attributes
          // instead of piggy-backing on now-gone presentation classes.
          const otherIssueFlags = [];
          if (race.missingJockeysFlagged) otherIssueFlags.push('missing-jockeys');
          if (race.duplicateJockeyCount > 0) otherIssueFlags.push('duplicate-jockey');
          if (race.tabIssueCount > 0) otherIssueFlags.push('tab-issue');
          if (race.missingTrainerCount > 0) otherIssueFlags.push('missing-trainer');
          if (race.badTime) otherIssueFlags.push('bad-time');
          if (race.missingVideo) otherIssueFlags.push('missing-video');
          if (race.missingSpeedMap) otherIssueFlags.push('missing-speed-map');
          if (race.missingScratching) otherIssueFlags.push('missing-scratching');
          if (race.runnerMismatch) otherIssueFlags.push('runner-mismatch');
          if (race.missingResult) otherIssueFlags.push('missing-results');
          if (race.timeMismatch) otherIssueFlags.push('time-mismatch');
          if (race.ageIssueFlagged) otherIssueFlags.push('horse-age-issue');
          if (race.missingRunnerCommentFlagged) otherIssueFlags.push('missing-runner-comment');
          if (race.missingRaceComment) otherIssueFlags.push('missing-race-comment');
          if (race.missingRaceNos && race.missingRaceNos.length) otherIssueFlags.push('missing-race');
          if (race.sourceAbandoned) otherIssueFlags.push('source-abandoned');
          if (race.scratchedInComment && race.scratchedInComment.length) otherIssueFlags.push('scratched-in-comment');
          if (race.commentTabWrong && race.commentTabWrong.length) otherIssueFlags.push('comment-tab');
          (race.commentChecks || []).forEach((c) => otherIssueFlags.push(c.code));
          (race.integrityChecks || []).forEach((c) => otherIssueFlags.push(c.code));

          const titleParts = [];
          if (race.isTrial) titleParts.push('Trial race');
          titleParts.push(`Status: ${STATUS_LABELS[race.status] || race.status}`);
          if (race.rClass) titleParts.push(`Class: ${race.rClass}`);
          if (race.rPrizeMoney) titleParts.push(`Prize: ${race.rPrizeMoney}`);
          if (race.resultString) titleParts.push(`Result (tab numbers, 1st-4th): ${race.resultString}`);
          if (race.pendingJockeyCount) titleParts.push(`Jockeys not declared yet (${race.pendingJockeyCount})`);
          if (raceIssueLines.length) titleParts.push(`Issues: ${raceIssueLines.join(', ')}`);
          titleParts.push('Click for runner details');

          // "R5 16:05" instead of just "16:05" (15 Sep 2026, per Dinesh --
          // "Race number kandu pudikka konja kastam" -- hard to tell which
          // column is which race for a meeting with lots of races), plus a
          // small warning icon right on the cell for races that DO have an
          // issue (a quick at-a-glance signal -- the full race-by-race
          // breakdown still lives on the meeting's Status icon).
          const raceNoLabel = `<span class="race-no-label">R${n}</span> `;
          const cellIssueIcon = raceIssueLines.length
            ? ` <i class="fa-solid fa-triangle-exclamation cell-issue-icon" title="${escapeHtml(raceIssueLines.join(', '))}"></i>`
            : '';
          const resultLine = race.resultString ? `<div class="result-line">${escapeHtml(race.resultString)}</div>` : '';
          const abandonedLine = race.status === 'abandoned' ? `<div class="abandoned-line">Abandoned</div>` : '';
          const trialLine = race.isTrial ? `<div class="trial-line">Trial</div>` : '';
          // Once a race has resulted, the scheduled time is no longer useful
          // on the grid -- just the race number and the result (17 Sep 2026,
          // per Dinesh: "Race mudinjadu Race Times remove pannunga...
          // Race number and Results mattu kaattunga").
          const timeLabel = race.resultString ? '' : race.label;
          // A real <a target="_blank" href> -- right-click -> "Open in new
          // tab" and ctrl/cmd/middle-click open this race in its own
          // full-screen tab (see .race-standalone-view in styles.css). A
          // PLAIN click goes back to the original in-place popup instead
          // (18 Sep 2026, per Dinesh: "Right Click Panni open panna mattu
          // da new Tab open aganu" / "Normal Click panna, Palaya madhiri
          // open aganu" -- every click opening a new tab, from the
          // previous pass at this, was one step too far). handleRaceCellClick
          // (dashboard.html) does the preventDefault for that plain-click
          // case; modifier-clicks/right-click bypass it entirely, same as
          // any other link.
          const raceHref = raceUrl({ discipline: m.discipline, country: m.country, meeting: m.meeting, date: dateStr, rNo: n });
          return `<td class="${cls}" data-status="${race.status}" data-rno="${n}" data-race-id="${escapeHtml(race.id)}" data-formissue="${Boolean(race.missingFormFlagged)}" data-otherissue-flags="${otherIssueFlags.join(' ')}"${raceIssues.length ? ` data-issues="${escapeHtml(JSON.stringify(raceIssues))}"` : ''} title="${escapeHtml(titleParts.join(' | '))}"><a class="race-cell-link" href="${escapeHtml(raceHref)}" target="_blank" onclick="return handleRaceCellClick(event, '${escapeHtml(race.id)}', this)">${raceNoLabel}${timeLabel}${cellIssueIcon}${trialLine}${resultLine}${abandonedLine}</a></td>`;
        }).join('');

        let countryHeaderRow = '';
        if (m.country !== lastCountry) {
          lastCountry = m.country;
          countryHeaderRow = `<tr class="country-header-row" data-country="${escapeHtml(m.country)}"><td colspan="${cols.length + 3}">${countryFlagImg(m.country)} ${escapeHtml(m.country)}</td></tr>\n`;
        }

        const tabMeetingValue = m.isTAB ? 'tab' : 'nontab';
        const tabMeetingTag = `<span class="tabmeeting-tag ${tabMeetingValue}">${m.isTAB ? 'TAB' : 'Non-TAB'}</span>`;

        const issueCodes = [];
        if (m.hasMissingJockey) issueCodes.push('missingjockey');
        if (m.hasDuplicateJockey) issueCodes.push('duplicatejockey');
        if (m.hasMissingTab) issueCodes.push('missingtab');
        if (m.hasMissingTrainer) issueCodes.push('missingtrainer');
        if (m.hasMissingForm) issueCodes.push('missingform');
        if (m.hasAgeIssue) issueCodes.push('ageissue');
        if (m.hasMissingRunnerComment) issueCodes.push('missingrunnercomment');
        if (m.hasMissingVideo) issueCodes.push('missingvideo');
        if (m.hasMissingSpeedMap) issueCodes.push('missingspeedmap');
        if (m.hasMissingScratching) issueCodes.push('missingscratching');
        if (m.hasRunnerMismatch) issueCodes.push('runnermismatch');
        if (m.hasMissingResults) issueCodes.push('missingresults');
        if (m.hasTimeMismatch) issueCodes.push('timemismatch');
        if (m.hasMissingRaceComment) issueCodes.push('missingracecomment');
        if (m.hasScratchedInComment) issueCodes.push('scratchedincomment');
        if (m.hasCommentTabWrong) issueCodes.push('commenttab');
        (m.commentCheckCodes || []).forEach((code) => issueCodes.push(COMMENT_CHECKS[code].filter));
        (m.integrityCodes || []).forEach((code) => issueCodes.push(INTEGRITY_CHECKS[code].filter));
        if (m.hasMissingRace) issueCodes.push('missingrace');
        if (m.hasSourceAbandoned) issueCodes.push('sourceabandoned');
        if (m.hasScheduleIssue) issueCodes.push('scheduleissue');
        // Tooltip lists exactly which category(ies) triggered the "Issue"
        // pill -- added 10 Aug 2026 after a real support ticket where the
        // pill was assumed to mean a timezone problem when it was actually
        // an unrelated Duplicate Jockey flag (the timezone feature itself
        // was removed entirely 11 Aug 2026, see the removal note near the
        // top of this file).
        const issueReasons = [];
        if (m.hasMissingJockey) issueReasons.push('Missing Jockey');
        if (m.hasDuplicateJockey) issueReasons.push('Duplicate Jockey');
        if (m.hasMissingTab) issueReasons.push('Missing TAB number');
        if (m.hasMissingTrainer) issueReasons.push('Missing Trainer');
        if (m.hasMissingForm) issueReasons.push('Missing Form Lines');
        if (m.hasAgeIssue) issueReasons.push('Horse Age Issue');
        if (m.hasMissingRunnerComment) issueReasons.push('Missing Runner Comment');
        if (m.hasMissingVideo) issueReasons.push('Missing Video');
        if (m.hasMissingSpeedMap) issueReasons.push('Missing Speed Map');
        if (m.hasMissingScratching) issueReasons.push('Scratching Not Updated');
        if (m.hasRunnerMismatch) issueReasons.push('Runner Missing / Mismatched');
        if (m.hasMissingResults) issueReasons.push('Results Missing');
        if (m.hasTimeMismatch) issueReasons.push('Time mismatch');
        if (m.hasMissingRaceComment) issueReasons.push('Missing Race Comment');
        if (m.hasScratchedInComment) issueReasons.push('Scratched runner in comment');
        if (m.hasCommentTabWrong) issueReasons.push('Comment tab wrong');
        (m.commentCheckCodes || []).forEach((code) => issueReasons.push(COMMENT_CHECKS[code].label));
        (m.integrityCodes || []).forEach((code) => issueReasons.push(INTEGRITY_CHECKS[code].label));
        if (m.hasMissingRace) issueReasons.push(`Race missing (${m.missingRaceNos.map((n) => `R${n}`).join(', ')})`);
        if (m.hasSourceAbandoned) issueReasons.push('Abandoned at source');
        if (m.hasScheduleIssue) issueReasons.push('Schedule Issue');
        const abandonedTag = m.hasAbandoned ? '<span class="abandoned-tag" title="At least one race at this meeting is abandoned">ABBN</span>' : '';
        // Trailing "Status" column (15 Sep 2026, per Dinesh, a reference
        // mockup) -- a single check/warning icon replacing the old inline
        // "Issue"/"Healthy" text tag, moved out of the crowded meeting-name
        // cell into its own column at the end of the row. The warning icon
        // is clickable (a <details> disclosure, same zero-JS pattern as the
        // per-meeting download widget) -- opens a race-by-race breakdown of
        // exactly which race(s) have which issue(s), since every one of
        // those used to be its own badge/outline directly on the race-time
        // cell and is no longer shown there at all.
        const statusIcon = m.hasAnyIssue
          ? `<details class="status-detail"><summary class="status-icon status-issue" title="${escapeHtml(issueReasons.join(', ') || 'Issue')} -- click for a race-by-race breakdown"><i class="fa-solid fa-triangle-exclamation"></i></summary>` +
            `<div class="status-detail-menu">${meetingRaceIssues.map((ri) => `<div class="status-detail-row"><strong>R${ri.rNo}:</strong> ${escapeHtml(ri.lines.join(', '))}</div>`).join('') || '<div class="status-detail-row">No per-race detail available</div>'}</div>` +
            `</details>`
          : `<span class="status-icon status-ok" title="Healthy -- no missing/duplicate jockey, missing TAB, missing trainer, missing form lines, horse age issue, missing runner comment, missing video, missing speed map, missing race comment, or schedule issue"><i class="fa-solid fa-circle-check"></i></span>`;

        // Per-meeting "download this meeting's full details" widget -- added
        // 10 Aug 2026 per Dinesh ("Edwadu oru meeting full details download
        // panna option wenu... Alice Springs meeting download pannumna anda
        // meeting full race details download pannanu"), same 4 formats
        // (CSV/Excel/JSON/PDF) as the top "Download report" button, but
        // scoped to just this one meeting's races+runners rather than the
        // whole date's issues. Query params identify the meeting the same
        // way buildSchedule groups it (course+country+discipline+date).
        const dlQuery = `?date=${encodeURIComponent(dateStr || '')}&meeting=${encodeURIComponent(m.meeting || '')}&country=${encodeURIComponent(m.country || '')}&discipline=${encodeURIComponent(m.discipline || '')}${includeTrials ? '&includeTrials=true' : ''}`;
        // onclick on each link closes this dropdown right after the download
        // starts (10 Aug 2026) -- without it the menu stayed open after a
        // download since the download itself doesn't navigate the page away.
        const closeOnClick = `onclick="this.closest('details').removeAttribute('open')"`;
        const downloadWidget = `<details class="meeting-download"><summary title="Download this meeting's full race &amp; runner details (CSV / Excel / JSON / PDF)">&#11015;</summary><div class="meeting-download-menu"><a href="/meeting-report.csv${dlQuery}" ${closeOnClick}>CSV</a><a href="/meeting-report.xlsx${dlQuery}" ${closeOnClick}>Excel</a><a href="/meeting-report.json${dlQuery}" ${closeOnClick}>JSON</a><a href="#" onclick="return startMeetingPdfDownload(this)">PDF</a></div></details>`;

        // Meeting cell (15 Sep 2026, per Dinesh, a reference mockup) --
        // name+country on the left, TAB/Non-TAB pill on the right, flexed
        // apart rather than all run together on one line.
        // Whole-meeting time problem (11 Oct 2026): "Times not set" / "All races at HH:MM".
        const scheduleNoteTag = m.scheduleNote
          ? ` <span class="schedule-note-tag" title="Schedule Issue: ${escapeHtml(m.scheduleNote)} -- the scheduled times look wrong"><i class="fa-solid fa-clock" aria-hidden="true"></i> ${escapeHtml(m.scheduleNote)}</span>`
          : '';
        // Phone view (14 Oct 2026, per Dinesh): the race columns are hidden and
        // a "+" at the end of the meeting opens its races as a grid under the
        // name (dashboard.html toggleMeetingRaces builds it from this row's
        // cells). The issue count shows next to it.
        const mIssueCount = meetingRaceIssues.length
          ? `<span class="m-issue-count" title="${meetingRaceIssues.length} race${meetingRaceIssues.length === 1 ? '' : 's'} with an issue"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i> ${meetingRaceIssues.length}</span>`
          : '';
        // Metropolitan meeting (6 Nov 2026, per Dinesh: "Metropolitan-nu
        // podunga meeting keela") -- under the name.
        const metroTag = m.meetingType === 'Metro'
          ? '<span class="metro-tag" title="Metropolitan meeting">Metropolitan</span>'
          : '';
        const mToggle = `<button type="button" class="m-toggle" aria-expanded="false" aria-label="Show races at ${escapeHtml(m.meeting)}" onclick="toggleMeetingRaces(this)">+</button>`;
        const meetingCell = `<td class="meeting"><div class="meeting-cell-inner">` +
          `<span class="meeting-name-group">${escapeHtml(m.meeting)} <span class="country">${escapeHtml(m.country)}</span>${scheduleNoteTag}${metroTag}</span>` +
          `<span class="meeting-tags-group">${tabMeetingTag}${abandonedTag}${downloadWidget}${mIssueCount}${mToggle}</span>` +
          `</div><div class="m-races" hidden></div></td>`;

        return `${countryHeaderRow}<tr class="meeting-row" data-country="${escapeHtml(m.country)}" data-tabmeeting="${tabMeetingValue}" data-issues="${issueCodes.join(' ')}" data-hasissue="${m.hasAnyIssue}" data-meeting="${escapeHtml(String(m.meeting || '').toLowerCase())}" data-meeting-name="${escapeHtml(m.meeting || '')}">${meetingCell}${cells}<td class="trader-cell"></td><td class="status-cell">${statusIcon}</td></tr>`;
      }).join('\n')
    : `<tr><td class="empty-state" colspan="${cols.length + 3}">No meetings.</td></tr>`;

  const noMatchRow = `<tr class="no-match-row" hidden><td class="empty-state" colspan="${cols.length + 3}">No meetings match the selected filters.</td></tr>`;

  return `<div class="table-scroll"><table style="--race-cols:${maxRaceNo}">
    <thead><tr><th style="text-align:left;">Meeting</th>${headerCells}</tr></thead>
    <tbody>
${rows}
${noMatchRow}
    </tbody>
  </table></div>`;
}

function renderHtml(dateStr, schedule, options = {}) {
  const { byDiscipline, countries } = schedule;
  const heading = formatDateHeading(dateStr);
  const includeTrials = Boolean(options.includeTrials);
  const selectedDiscipline = DISCIPLINE_ORDER.includes(options.discipline) ? options.discipline : DISCIPLINE_ORDER[0];

  const countryOptions = ['<option value="">All countries</option>']
    .concat(countries.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`))
    .join('\n');

  // Custom calendar date picker (7 Sep 2026, per Dinesh -- "Date'la calender
  // kudunga... date range upto 3 days range kaattanu", 2 reference
  // screenshots). Kept to a SINGLE date (this dashboard shows one day's
  // races at a time, not a range) -- just replaces the plain native
  // <input type="date"> with shortcut links spanning a 3-day window
  // (Yesterday/Today/Tomorrow/Next 2 Days) plus a full month calendar for
  // picking any other date directly. The month grid itself is built
  // client-side (dashboard.html's renderDatePickerCalendar) so opening it
  // and paging months doesn't need a server round trip; only the shortcut
  // row's "active" state is computed here, straight off dateStr vs. today.
  const today = todayStr();
  const dateShortcuts = [
    { label: 'Yesterday', date: addDaysToDateStr(today, -1) },
    { label: 'Today', date: today },
    { label: 'Tomorrow', date: addDaysToDateStr(today, 1) },
    { label: 'Next 2 Days', date: addDaysToDateStr(today, 2) },
  ];
  const dateShortcutsHtml = dateShortcuts.map((s) => {
    const active = s.date === dateStr ? ' active' : '';
    return `<button type="button" class="date-picker-shortcut${active}" data-date="${escapeHtml(s.date)}" onclick="selectPickerDate('${escapeHtml(s.date)}')">${escapeHtml(s.label)}</button>`;
  }).join('\n');
  const datePickerHtml = `<div class="date-picker-wrap" id="datePickerWrap" data-today="${escapeHtml(today)}">
      <button type="button" class="date-picker-trigger" id="datePickerTrigger" onclick="toggleDatePicker()"><span id="datePickerLabel">${escapeHtml(formatDatePickerLabel(dateStr))}</span> <svg class="date-picker-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg></button>
      <input type="hidden" name="date" id="dateInput" value="${escapeHtml(dateStr)}">
      <div class="date-picker-panel" id="datePickerPanel">
        <div class="date-picker-shortcuts">${dateShortcutsHtml}</div>
        <div class="date-picker-calendar">
          <div class="date-picker-cal-header">
            <button type="button" class="date-picker-nav" onclick="shiftCalendarMonth(-1)" title="Previous month">&lsaquo;</button>
            <span id="datePickerMonthLabel"></span>
            <button type="button" class="date-picker-nav" onclick="shiftCalendarMonth(1)" title="Next month">&rsaquo;</button>
          </div>
          <div class="date-picker-cal-grid" id="datePickerCalGrid"></div>
        </div>
      </div>
    </div>`;

  // Icons per discipline (15 Sep 2026, per Dinesh -- a reference mockup
  // used FontAwesome's horse/trophy/dog icons for these same 3 tabs, and a
  // later revision of that same reference dropped the "(count)" suffix
  // shown on each button -- kept as a hover title instead of losing the
  // info entirely).
  // Swapped from FontAwesome's generic horse/trophy/dog glyphs to Dinesh's
  // own silhouette images, one per discipline (18 Sep 2026). Rendered as a
  // CSS mask (see .disc-icon in styles.css) rather than a plain <img> so the
  // silhouette still recolours with the button's text colour on hover/
  // active/theme changes, the same way the FontAwesome glyphs used to via
  // `color` -- a plain <img> would stay flat black and vanish against the
  // dark inactive tab background.
  const DISC_ICON = { T: 'thoroughbred', H: 'harness', G: 'greyhound' };
  const tabs = DISCIPLINE_ORDER.map((disc) => {
    const { meetings } = byDiscipline[disc];
    const active = disc === selectedDiscipline ? ' active' : '';
    return `<button type="button" class="tab-btn${active}" data-disc="${disc}" title="${meetings.length} meeting(s)" onclick="switchDiscipline('${disc}')">` +
      `<span class="disc-icon disc-icon-${DISC_ICON[disc]}"></span> ${escapeHtml(disciplineLabel(disc))}</button>`;
  }).join('\n');

  const sections = DISCIPLINE_ORDER.map((disc) => {
    const { meetings, maxRaceNo } = byDiscipline[disc];
    const hidden = disc === selectedDiscipline ? '' : ' hidden';
    return `
  <section class="disc-section" id="section-${disc}"${hidden}>
    <div class="disc-section-card-header">
      <h2><i class="fa-regular fa-calendar-days"></i> ${escapeHtml(disciplineLabel(disc))} Race Schedule</h2>
      <span class="disc-section-count">Showing ${meetings.length} meeting${meetings.length === 1 ? '' : 's'}</span>
    </div>
    <div class="trader-summary" hidden></div>
    ${renderMeetingsTable(meetings, maxRaceNo, dateStr, includeTrials)}
  </section>`;
  }).join('\n');

  const usernameBlock = renderUserBlock(options.username, options.access);

  const todayLinkHtml = `<a class="today-link" href="/${includeTrials ? '?includeTrials=true' : ''}" onclick="clearSavedFilters()">Jump to today</a>`;

  const reportLinksHtml = `<span class="report-links">
      <span class="report-links-label">&#11015; Download report:</span>
      <a class="report-link" href="/report.csv?date=${escapeHtml(dateStr)}${includeTrials ? '&includeTrials=true' : ''}">CSV</a>
      <a class="report-link" href="/report.xlsx?date=${escapeHtml(dateStr)}${includeTrials ? '&includeTrials=true' : ''}">Excel</a>
      <a class="report-link" href="/report.json?date=${escapeHtml(dateStr)}${includeTrials ? '&includeTrials=true' : ''}">JSON</a>
      <a class="report-link" href="/report.pdf?date=${escapeHtml(dateStr)}${includeTrials ? '&includeTrials=true' : ''}">PDF</a>
    </span>`;

  // Meetings-list download (7 Sep 2026, per Dinesh -- "ella meetings list a
  // download pandradukku option... Select pannanu Thoroughbred ha Harness ha
  // and Greyhound hanu or All metings ha nu"). The discipline <select>
  // doesn't reload the page -- updateMeetingsListLinks() in dashboard.html
  // just rewrites each format link's `discipline` query param client-side
  // off each link's `data-base` (the date/includeTrials-only href rendered
  // here, matching "All meetings" -- the select's default).
  const meetingsListQuery = `date=${escapeHtml(dateStr)}${includeTrials ? '&includeTrials=true' : ''}`;
  const meetingsListLinksHtml = `<span class="report-links meetings-list-links">
      <span class="report-links-label">&#11015; Download meetings list:</span>
      <select id="meetingsListDiscipline" onchange="updateMeetingsListLinks()">
        <option value="">All meetings</option>
        <option value="T">Thoroughbred</option>
        <option value="H">Harness</option>
        <option value="G">Greyhound</option>
      </select>
      <a class="report-link" id="meetingsListCsv" data-base="/meetings-list.csv?${meetingsListQuery}" href="/meetings-list.csv?${meetingsListQuery}">CSV</a>
      <a class="report-link" id="meetingsListXlsx" data-base="/meetings-list.xlsx?${meetingsListQuery}" href="/meetings-list.xlsx?${meetingsListQuery}">Excel</a>
      <a class="report-link" id="meetingsListJson" data-base="/meetings-list.json?${meetingsListQuery}" href="/meetings-list.json?${meetingsListQuery}">JSON</a>
      <a class="report-link" id="meetingsListPdf" data-base="/meetings-list.pdf?${meetingsListQuery}" href="/meetings-list.pdf?${meetingsListQuery}">PDF</a>
    </span>`;

  return renderTemplate(DASHBOARD_TEMPLATE, {
    DATE_STR: escapeHtml(dateStr),
    TODAY_STR: escapeHtml(todayStr()),
    HEADING: escapeHtml(heading),
    USERNAME_BLOCK: usernameBlock,
    INCLUDE_TRIALS_CHECKED: includeTrials ? 'checked' : '',
    DATE_PICKER_HTML: datePickerHtml,
    TODAY_LINK_HTML: todayLinkHtml,
    REPORT_LINKS_HTML: reportLinksHtml,
    MEETINGS_LIST_LINKS_HTML: meetingsListLinksHtml,
    TABS: tabs,
    // A race id only ever has hex digits and dashes; anything else is dropped
    // so it can sit inside the page's script safely.
    INITIAL_RACE_ID: /^[A-Za-z0-9-]+$/.test(options.initialRaceId || '') ? options.initialRaceId : '',
    COUNTRY_OPTIONS: countryOptions,
    SECTIONS: sections,
    HEALTH_STRIP_HTML: renderHealthStrip(options),
  });
}

// Bottom-of-dashboard strip (30 Sep 2026, per Dinesh): page update time and
// when data was last scraped for everyone; the health status/link and the
// Data Changes check time only for users with those sections. Times are
// ISO here and shown in the viewer's local time by dashboard.html.
function renderHealthStrip(options) {
  const access = options.access || {};
  const t = (iso) => (iso ? `<b data-local-time="${escapeHtml(iso)}">-</b>` : null);
  const scraped = t(options.lastScrapeSeenAt) || `<b>not seen since the server started</b>`;
  const checked = access.changes ? `<span>Changes checked ${t(options.lastChangeCheckAt) || '<b>not yet</b>'}</span>` : '';
  const pill = access.health
    ? `<a class="hs-pill hs-loading" id="healthPill" href="/system-health"><i></i>Checking health...</a>`
    : '';
  const link = access.health ? `<a class="hs-link" href="/system-health">Health details &rarr;</a>` : '';
  return `<footer class="health-strip" id="healthStrip">
    <div class="hs-group">${pill}<span>Data last scraped ${scraped}</span>${checked}</div>
    <div class="hs-group"><span>Page updated <b id="pageUpdatedAt">-</b></span>${link}</div>
  </footer>`;
}

// --- Login page -------------------------------------------------------------
//
// Added 12 Aug 2026 per Dinesh: "Enakku inda dash boardku user logins seiyanu,
// Ippodakku, User name Password kuduthu ullukku pora madhiri" (add a
// username/password login to the dashboard). Scoped via follow-up questions
// to: a single shared username/password, guarding ONLY the main dashboard
// page ("/") -- report downloads and the JSON API stay open -- with the
// password stored as a securely-hashed value in a local config file outside
// the project folder (see setup-auth.js, AUTH_CONFIG_PATH in server.js),
// never in plaintext and never committed to git. The session is a plain
// browser-session cookie -- closing the browser logs you out.
//
// This function is pure HTML (no DB/session code, consistent with the rest
// of this file) -- server.js supplies `error` based on session/query-string
// state and handles the actual credential check and session cookie.
function renderLoginPage(options = {}) {
  const error = options.error ? escapeHtml(options.error) : null;
  const errorBlock = error ? `<div class="login-error">${error}</div>` : '';
  return renderTemplate(LOGIN_TEMPLATE, { ERROR_BLOCK: errorBlock });
}

// --- Meetings List page (date-RANGE view) -----------------------------------
//
// Added 7 Sep 2026 per Dinesh: "Date range slelect pannanu... anda madhiri
// selct panni meetings filter pannanu" (a screenshot reference of a From/To
// date range + Country + Discipline filter bar). Deliberately kept SEPARATE
// from the main "/" dashboard grid -- that grid is one day's races laid out
// as meeting x race-number columns, which has no sane meaning across
// multiple dates (same course on two different days would collide into one
// row). This is a flat, no-issues-detection meeting list instead: one row
// per meeting, across however many days are selected -- see server.js's
// fetchRaceDocsForDateRange (deliberately NOT fetching runners, so a wide
// date range stays fast) and buildMeetingsListReport (already built for the
// single-date "Download meetings list" feature, reused here per-date and
// concatenated).
function renderMeetingsListPage(rows, options = {}) {
  const { fromDate, toDate, country, discipline, tab, includeTrials, countries = [], username } = options;
  const heading = fromDate === toDate
    ? formatDateHeading(fromDate)
    : `${formatDateHeading(fromDate)} to ${formatDateHeading(toDate)}`;

  const usernameBlock = renderUserBlock(username, options.access);

  const countryOptionsHtml = countries
    .map((c) => `<option value="${escapeHtml(c)}"${c === country ? ' selected' : ''}>${escapeHtml(c)}</option>`)
    .join('\n');

  const disciplineOptionsHtml = DISCIPLINE_ORDER
    .map((d) => `<option value="${d}"${d === discipline ? ' selected' : ''}>${escapeHtml(disciplineLabel(d))}</option>`)
    .join('\n');

  const tabOptionsHtml = ['TAB', 'Non-TAB']
    .map((t) => `<option value="${t}"${t === tab ? ' selected' : ''}>${t}</option>`)
    .join('\n');

  const rowsHtml = rows.length
    ? rows.map((r) => `<tr><td>${escapeHtml(r.date)}</td><td>${countryFlagImg(r.country)} ${escapeHtml(r.country)}</td><td>${escapeHtml(r.disciplineCode || r.discipline)}</td>` +
        `<td class="meeting">${escapeHtml(r.meeting)}</td><td>${escapeHtml(r.tab)}</td><td>${r.raceCount}</td>` +
        `<td>${escapeHtml(r.firstRaceTime)}</td><td>${escapeHtml(r.trial)}</td><td>${escapeHtml(r.abandoned)}</td></tr>`).join('\n')
    : `<tr><td class="empty-state" colspan="9">No meetings found for this date range/filters.</td></tr>`;

  const query = `from=${encodeURIComponent(fromDate)}&to=${encodeURIComponent(toDate)}` +
    (country ? `&country=${encodeURIComponent(country)}` : '') +
    (discipline ? `&discipline=${encodeURIComponent(discipline)}` : '') +
    (tab ? `&tab=${encodeURIComponent(tab)}` : '') +
    (includeTrials ? '&includeTrials=true' : '');
  const downloadLinksHtml = `<span class="report-links">
      <span class="report-links-label">&#11015; Download this list:</span>
      <a class="report-link" href="/meetings-list-range.csv?${query}">CSV</a>
      <a class="report-link" href="/meetings-list-range.xlsx?${query}">Excel</a>
      <a class="report-link" href="/meetings-list-range.json?${query}">JSON</a>
      <a class="report-link" href="/meetings-list-range.pdf?${query}">PDF</a>
    </span>`;

  return renderTemplate(MEETINGS_LIST_TEMPLATE, {
    HEADING: escapeHtml(heading),
    USERNAME_BLOCK: usernameBlock,
    FROM_DATE: escapeHtml(fromDate),
    TO_DATE: escapeHtml(toDate),
    COUNTRY_OPTIONS: countryOptionsHtml,
    DISCIPLINE_OPTIONS: disciplineOptionsHtml,
    TAB_OPTIONS: tabOptionsHtml,
    INCLUDE_TRIALS_CHECKED: includeTrials ? 'checked' : '',
    RESULT_COUNT: String(rows.length),
    ROWS_HTML: rowsHtml,
    DOWNLOAD_LINKS_HTML: downloadLinksHtml,
  });
}

// Groups race docs by their own rDate -- buildSchedule()/buildMeetingsListReport()
// can only be called with ONE date's docs at a time (their internal grouping
// key is course|country|discipline, which doesn't include date), so a
// multi-day range must be split back out per date before either is called.
function groupDocsByDate(docs) {
  const map = new Map();
  for (const doc of docs) {
    if (!map.has(doc.rDate)) map.set(doc.rDate, []);
    map.get(doc.rDate).push(doc);
  }
  return map;
}

// Builds the combined meetings-list rows for a date range -- one
// buildMeetingsListReport() call per distinct date in `docsByDate`,
// concatenated, then filtered by country (buildMeetingsListReport itself
// only knows about discipline) and sorted date-first.
function buildMeetingsListRowsForRange(docsByDate, disciplineFilter, countryFilter, tabFilter) {
  const rows = [];
  for (const [dateStr, docs] of docsByDate.entries()) {
    rows.push(...buildMeetingsListReport(docs, dateStr, disciplineFilter));
  }
  let filtered = countryFilter ? rows.filter((r) => r.country === countryFilter) : rows;
  if (tabFilter) filtered = filtered.filter((r) => r.tab === tabFilter);
  filtered.sort((a, b) => a.date.localeCompare(b.date) || a.country.localeCompare(b.country) || a.meeting.localeCompare(b.meeting));
  return filtered;
}

module.exports = {
  buildSchedule, buildRaceDetail, renderHtml, renderLoginPage, todayStr, parseClock, disciplineLabel, escapeHtml,
  slugify, countrySlug, raceUrl, DISCIPLINE_SLUGS,
  countMissingJockeys, hasDuplicateJockey, countDuplicateJockeyGroups, issueForRunner, jockeyCounts,
  tabNoCounts, hasDuplicateTabNo, countTabNoIssues, tabIssueForRunner,
  countMissingTrainers,
  buildIssuesReport, issuesReportToCsv, buildMeetingDetailsReport, meetingDetailsReportToCsv, reportHasJockey, deriveRaceStatus,
  buildMeetingsListReport, meetingsListReportToCsv,
  renderMeetingsListPage, groupDocsByDate, buildMeetingsListRowsForRange, renderAdminPage, renderAdminDeniedPage, renderChangesPage, renderSystemHealthPage, renderTraderFeedPage, renderMissingMeetingsPage, renderCommentChecksPage,
  renderOverviewPage, renderTicketsPage, raceIssueList, collectIssues, ISSUE_LABELS,
  MISSING_JOCKEY_BORDER_THRESHOLD, MISSING_FORM_BORDER_THRESHOLD, MAX_EXPECTED_HORSE_AGE, GAP_THRESHOLD_MIN, DISCIPLINE_ORDER, STATUS_ORDER, STATUS_LABELS,
};
