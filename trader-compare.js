/**
 * Trader feed compare (30 Dec 2026, per Dinesh): what the Trader pushed for a
 * race (trader-feed.js) against what our own database says, so its accuracy can
 * be checked. Three checks per race:
 *   - scratchings: runners the Trader marks Scratched (PRICE) vs our isScratched;
 *   - status: the Trader's STATUS vs ours (abandoned / resulted / closed / open);
 *   - result: the Trader's RESULT placings vs our resultString (first 4 places).
 * A Trader race is matched to ours by date + course name + race number
 * ("2026-12-30-KUROW-R8" = rCourseDisplayName "KUROW" / rCourse "KUROW-NZ-NZ",
 * race 8), narrowed by Discipline (T/H/G) and Country when the same course has
 * more than one code (Bendigo has all three).
 *
 * Pure functions, no database or network access, so they can be tested alone.
 */
'use strict';

const { parseGuid } = require('./trader-feed');

function normName(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Names a course of ours can be known by: the display name and the rCourse
// without its trailing "-STATE-COUNTRY" ("MT GAMBIER-SA-AUS" -> "MT GAMBIER").
function courseKeys(doc) {
  const keys = new Set();
  if (doc.rCourseDisplayName) keys.add(normName(doc.rCourseDisplayName));
  if (doc.rCourse) {
    const parts = String(doc.rCourse).split('-');
    keys.add(normName(parts.length >= 3 ? parts.slice(0, -2).join('-') : doc.rCourse));
  }
  keys.delete('');
  return [...keys];
}

// The same course written differently ("NEWCASTLE AW" / "NEWCASTLE", "TAREE SUPER TRACK" / "TAREE", "THE MEADOWS" / "MEADOWS", "MT GAMBIER" / "MOUNT GAMBIER").
// Only tried when the exact name finds nothing; Discipline and Country still narrow the result.
function looseName(k) {
  let s = String(k || '');
  s = s.replace(/^THE(?=.{3})/, '').replace(/^MT(?=[A-Z]{3})/, 'MOUNT');
  s = s.replace(/(SUPERTRACK|STRAIGHT|AW)$/, (m, g, off) => (off >= 3 ? '' : m));
  return s;
}

function buildIndex(docs) {
  const exact = new Map();
  const loose = new Map();
  const add = (map, key, d) => { const list = map.get(key); if (list) { if (!list.includes(d)) list.push(d); } else map.set(key, [d]); };
  for (const d of docs) {
    for (const k of courseKeys(d)) {
      add(exact, `${d.rDate}|${k}|${d.rNo}`, d);
      add(loose, `${d.rDate}|${looseName(k)}|${d.rNo}`, d);
    }
  }
  return { exact, loose };
}

// -> { doc } | { ambiguous: n } | { none: true }
function matchRace(guid, msgs, idx) {
  const g = parseGuid(guid);
  if (!g) return { none: true };
  const any = msgs.PRICE || msgs.STATUS || msgs.RESULT || msgs.CONDITIONS;
  const p = (any && any.payload) || {};
  const names = new Set([normName(g.course), normName(p.Course)]);
  names.delete('');
  let cands = [];
  for (const n of names) for (const d of idx.exact.get(`${g.date}|${n}|${g.rNo}`) || []) if (!cands.includes(d)) cands.push(d);
  let viaLoose = false;
  if (!cands.length) {
    for (const n of names) for (const d of idx.loose.get(`${g.date}|${looseName(n)}|${g.rNo}`) || []) if (!cands.includes(d)) cands.push(d);
    viaLoose = cands.length > 0;
  }
  if (!cands.length) return { none: true };
  const disc = String(p.Discipline || '').trim().toUpperCase();
  if (cands.length > 1 && disc) { const f = cands.filter((d) => String(d.rDiscipline || '').toUpperCase() === disc); if (f.length) cands = f; }
  const country = String(p.Country || '').trim().toUpperCase();
  if (cands.length > 1 && country) { const f = cands.filter((d) => String(d.rCountry || '').toUpperCase() === country); if (f.length) cands = f; }
  return cands.length === 1 ? { doc: cands[0], viaLoose } : { ambiguous: cands.length };
}

const tabsOf = (list) => [...new Set(list)].sort((a, b) => a - b);

// 'ok' | 'diff' | 'na'
function compareScratchings(price, doc) {
  const runners = price && price.payload && price.payload.Race && Array.isArray(price.payload.Race.Runners) ? price.payload.Race.Runners : null;
  if (!runners) return { state: 'na', note: 'No PRICE message yet' };
  const traderScr = new Set(runners.filter((r) => r && r.Scratched === true).map((r) => Number(r.TabNo)).filter(Number.isFinite));
  const traderAll = new Set(runners.map((r) => Number(r && r.TabNo)).filter(Number.isFinite));
  const ours = doc.runners || [];
  const ourScr = new Set(ours.filter((r) => r.isScratched).map((r) => Number(r.tabNo)).filter(Number.isFinite));
  const ourAll = new Set(ours.map((r) => Number(r.tabNo)).filter(Number.isFinite));
  // A runner only one side lists (e.g. a reserve) cannot "differ": it is reported as not in the other field.
  const onlyTrader = tabsOf([...traderScr].filter((t) => !ourScr.has(t) && ourAll.has(t)));
  const onlyOurs = tabsOf([...ourScr].filter((t) => !traderScr.has(t) && traderAll.has(t)));
  const notInOurs = tabsOf([...traderAll].filter((t) => !ourAll.has(t)));
  const notInTrader = tabsOf([...ourAll].filter((t) => !traderAll.has(t)));
  const suspended = tabsOf(runners.filter((r) => r && r.Suspended === true && r.Scratched !== true).map((r) => Number(r.TabNo)));
  return {
    state: onlyTrader.length || onlyOurs.length ? 'diff' : 'ok',
    trader: tabsOf([...traderScr]), ours: tabsOf([...ourScr]), onlyTrader, onlyOurs, notInOurs, notInTrader, suspended,
    runnersTrader: traderAll.size, runnersOurs: ourAll.size,
  };
}

function traderStatusKind(v) {
  const s = String(v == null ? '' : v).trim().toUpperCase();
  if (!s) return 'unknown';
  if (/ABAND|ABEND|CANCEL/.test(s)) return 'abandoned';
  if (/RESULT|FINAL|INTERIM|PAID|SETTLED/.test(s)) return 'resulted';
  if (/CLOSE|OFF|RUNNING|SUSP|POST|PARAD|BEHIND|JUMP|BARRIER|GOING/.test(s)) return 'closed';
  if (/OPEN/.test(s)) return 'open';
  return 'unknown';
}
function ourStatusKind(doc) {
  if (doc.isAbandoned || /ABAND/i.test(String(doc.rStatus || ''))) return 'abandoned';
  if (doc.resultString || /^RESULT/i.test(String(doc.rStatus || ''))) return 'resulted';
  if (/^CLOSE/i.test(String(doc.rStatus || ''))) return 'closed';
  return 'open';
}
// 'ok' | 'diff' (one says abandoned, the other not) | 'soft' (different, may only be timing) | 'na'
function compareStatus(status, doc) {
  const raw = status && status.payload && status.payload.Race ? status.payload.Race.Status : undefined;
  if (!status) return { state: 'na', note: 'No STATUS message yet' };
  const t = traderStatusKind(raw);
  const o = ourStatusKind(doc);
  const suspended = Boolean(status.payload.Race && status.payload.Race.BettingSuspended);
  const out = { trader: String(raw == null ? '' : raw), traderKind: t, ours: String(doc.rStatus || ''), oursKind: o, suspended };
  if (t === 'unknown') return { ...out, state: 'na', note: 'Status value not recognised' };
  if (t === o) return { ...out, state: 'ok' };
  return { ...out, state: t === 'abandoned' || o === 'abandoned' ? 'diff' : 'soft' };
}

// Groups of tab numbers in finishing order: [[5],[1,11],[13],[2]] (a dead heat shares a group).
function traderGroups(placings) {
  const byPos = new Map();
  for (const p of placings || []) {
    const pos = Number(p && p.Position); const tab = Number(p && p.TabNo);
    if (!Number.isFinite(pos) || !Number.isFinite(tab) || pos < 1) continue;
    if (!byPos.has(pos)) byPos.set(pos, []);
    byPos.get(pos).push(tab);
  }
  return [...byPos.keys()].sort((a, b) => a - b).map((k) => tabsOf(byPos.get(k)));
}
function ourGroups(resultString) {
  return String(resultString || '').split('-').map((t) => tabsOf(t.split('/').map(Number).filter(Number.isFinite))).filter((g) => g.length);
}
const groupsText = (groups) => groups.map((g) => g.join('/')).join('-');

// 'ok' | 'diff' | 'soft' (the Trader only has an interim result) | 'na'
function compareResult(result, doc) {
  if (!result || !result.payload || !result.payload.Race) return { state: 'na', note: 'No RESULT message yet' };
  const r = result.payload.Race;
  const rs = String(r.ResultStatus || '').toUpperCase();
  const base = { resultStatus: rs, amended: Boolean(r.Amended) };
  const ourStr = doc.resultString || '';
  if (rs === 'VOID') {
    const bad = ourStr && !doc.isAbandoned;
    return { ...base, state: bad ? 'diff' : 'ok', trader: 'VOID', ours: ourStr || (doc.isAbandoned ? 'abandoned' : '') };
  }
  const tg = traderGroups(r.Placings);
  if (!tg.length) return { ...base, state: 'na', note: 'RESULT has no placings' };
  const og = ourGroups(ourStr);
  const out = { ...base, trader: groupsText(tg.slice(0, 4)), ours: ourStr };
  if (!og.length) return { ...out, state: rs === 'FINAL' ? 'diff' : 'soft', note: 'We have no result yet' };
  const n = Math.min(4, tg.length, og.length);
  let same = true;
  for (let i = 0; i < n && same; i++) same = groupsText([tg[i]]) === groupsText([og[i]]);
  return { ...out, state: same ? 'ok' : rs === 'FINAL' ? 'diff' : 'soft' };
}

// msgsByGuid: Map guid -> { PRICE, STATUS, RESULT, CONDITIONS } (see traderFeed.races(date)).
function compareDay(msgsByGuid, docs) {
  const idx = buildIndex(docs);
  const races = [];
  const matchedDocs = new Set();
  for (const [guid, msgs] of msgsByGuid) {
    const m = matchRace(guid, msgs, idx);
    const g = parseGuid(guid);
    const any = msgs.PRICE || msgs.STATUS || msgs.RESULT || msgs.CONDITIONS;
    const p = (any && any.payload) || {};
    const row = {
      guid, course: String(p.Course || (g && g.course) || ''), country: String(p.Country || ''), discipline: String(p.Discipline || ''), rNo: g ? g.rNo : null,
      seen: Object.fromEntries(Object.entries(msgs).map(([t, e]) => [t, e.at])),
    };
    if (!m.doc) {
      races.push({ ...row, match: m.ambiguous ? 'ambiguous' : 'none', candidates: m.ambiguous || 0 });
      continue;
    }
    const d = m.doc;
    matchedDocs.add(d);
    races.push({
      ...row, match: 'ok', viaLoose: Boolean(m.viaLoose), raceId: String(d._id), meeting: d.rCourseDisplayName || d.rCourse, ourCountry: d.rCountry, ourDiscipline: d.rDiscipline,
      time: d.rScheduleTimeUTC || d.rScheduleTime || null,
      scratch: compareScratchings(msgs.PRICE, d), status: compareStatus(msgs.STATUS, d), result: compareResult(msgs.RESULT, d),
    });
  }
  const sum = { traderRaces: races.length, matched: 0, notMatched: 0, ourWithoutTrader: 0, scratch: { checked: 0, diff: 0 }, status: { checked: 0, diff: 0, soft: 0 }, result: { checked: 0, diff: 0, soft: 0 } };
  for (const r of races) {
    if (r.match !== 'ok') { sum.notMatched += 1; continue; }
    sum.matched += 1;
    for (const k of ['scratch', 'status', 'result']) {
      const s = r[k].state;
      if (s === 'na') continue;
      sum[k].checked += 1;
      if (s === 'diff') sum[k].diff += 1;
      if (s === 'soft' && sum[k].soft !== undefined) sum[k].soft += 1;
    }
  }
  sum.ourWithoutTrader = docs.filter((d) => !matchedDocs.has(d) && !d.isAbandoned).length;
  return { summary: sum, races };
}

module.exports = { compareDay, buildIndex, matchRace, compareScratchings, compareStatus, compareResult, traderGroups, ourGroups, normName, courseKeys };
