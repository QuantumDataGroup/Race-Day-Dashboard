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

// A person's decision is kept against the Trader's own wording: name + country + code.
function linkKey(course, country, disc) {
  return normName(course) + '|' + String(country || '').trim().toUpperCase() + '|' + String(disc || '').trim().toUpperCase();
}

const STOP_WORDS = new Set(['PARK', 'RACEWAY', 'DOWNS', 'AT', 'THE', 'OF', 'AW', 'STRAIGHT', 'SUPER', 'TRACK', 'RACECOURSE', 'SPEEDWAY', 'RACING', 'GREYHOUNDS']);
function tokens(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
}
function lev(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0]; prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = tmp;
    }
  }
  return prev[b.length];
}
// How alike a Trader course name and one of ours look (0 = not alike): SANDOWN / SANDOWN PARK, SIRINYER / SIRINYER AT IZMIR.
function similarity(traderName, ourName) {
  const a = normName(traderName); const b = normName(ourName);
  if (!a || !b) return 0;
  if (a === b) return 100;
  if (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a) || a.includes(b) || b.includes(a))) return 80;
  const ta = tokens(traderName).filter((x) => !STOP_WORDS.has(x));
  const tb = tokens(ourName).filter((x) => !STOP_WORDS.has(x));
  if (ta.some((x) => x.length >= 4 && tb.includes(x))) return 60;
  if (Math.min(a.length, b.length) >= 5 && lev(a, b) <= Math.max(1, Math.floor(Math.min(a.length, b.length) / 5))) return 50;
  return 0;
}

const DISC_WORD = { T: 'thoroughbred', H: 'harness', G: 'greyhound' };

// Our meetings of the day (one entry per meeting).
function ourMeetingsOf(docs) {
  const map = new Map();
  for (const d of docs) {
    const k = String(d.meetingId || d.rCourse || d.rCourseDisplayName);
    let m = map.get(k);
    if (!m) { m = { meetingId: d.meetingId || null, name: d.rCourseDisplayName || d.rCourse, country: d.rCountry || '', disc: d.rDiscipline || '', rNos: [] }; map.set(k, m); }
    m.rNos.push(d.rNo);
  }
  return [...map.values()].map((m) => ({ meetingId: m.meetingId, name: m.name, country: m.country, disc: m.disc, races: m.rNos.length, rNos: m.rNos.sort((a, b) => a - b) }))
    .sort((a, b) => String(a.country).localeCompare(String(b.country)) || String(a.name).localeCompare(String(b.name)));
}

// Why a Trader meeting found no race of ours, in words a person can act on.
function explainMiss(course, country, disc, traderRNos, meetings) {
  const c = String(country || '').toUpperCase(); const d = String(disc || '').toUpperCase();
  const code = DISC_WORD[d] || '';
  const pool = meetings.filter((m) => (!c || String(m.country).toUpperCase() === c) && (!d || String(m.disc).toUpperCase() === d));
  const scored = pool.map((m) => ({ m, s: similarity(course, m.name) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  const suggest = scored.slice(0, 3).map((x) => ({ meetingId: x.m.meetingId, name: x.m.name, country: x.m.country, disc: x.m.disc, races: x.m.races, sameRaceCount: x.m.races === traderRNos.length, score: x.s }));
  // The same name exists, but as another country or code (THE MEADOWS: Trader USA harness, ours AUS greyhound).
  const elsewhere = meetings.filter((m) => !pool.includes(m) && similarity(course, m.name) >= 80);
  if (elsewhere.length && !scored.some((x) => x.s >= 80)) {
    const e = elsewhere[0];
    return { why: 'otherCode', text: 'We have ' + e.name + ' but it is ' + e.country + ' ' + (DISC_WORD[String(e.disc).toUpperCase()] || e.disc) + ', and the Trader says ' + (c ? c + ' ' : '') + (code || 'another code') + '. Different meetings with the same name', suggest };
  }
  const exact = scored.find((x) => x.s === 100 || x.s === 80 && looseName(normName(x.m.name)) === looseName(normName(course)));
  if (exact) {
    const have = exact.m.rNos;
    const missing = traderRNos.filter((n) => !have.includes(n));
    if (missing.length) return { why: 'raceMissing', text: 'We have ' + exact.m.name + ' (' + exact.m.races + ' races: R' + have[0] + '-R' + have[have.length - 1] + ') but not ' + missing.map((n) => 'R' + n).join(', '), suggest };
  }
  if (suggest.length) return { why: 'nameDiffers', text: 'No meeting called ' + course + ' in ours. Closest: ' + suggest[0].name + (suggest[0].sameRaceCount ? ' (same number of races)' : ''), suggest };
  const where = (c ? c + ' ' : '') + code + ' meetings';
  if (!pool.length) return { why: 'notCovered', text: 'Not in our dashboard: we have no ' + where + ' on this date', suggest: [] };
  return { why: 'noneSimilar', text: 'We have ' + pool.length + ' ' + where + ' on this date but none looks like ' + course, suggest: [] };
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

// links: Map linkKey -> { ourName, ourCountry, ourDisc } (a person said "this Trader meeting is that one of ours")
// -> { doc, linked? } | { ambiguous: n } | { none: true }
function matchRace(guid, msgs, idx, links) {
  const g = parseGuid(guid);
  if (!g) return { none: true };
  const any = msgs.PRICE || msgs.STATUS || msgs.RESULT || msgs.CONDITIONS;
  const p = (any && any.payload) || {};
  const names = new Set([normName(g.course), normName(p.Course)]);
  names.delete('');
  if (links && links.size) {
    for (const n of names) {
      const link = links.get(linkKey(n, p.Country, p.Discipline)) || links.get(linkKey(n, '', ''));
      if (!link) continue;
      let c = idx.exact.get(`${g.date}|${normName(link.ourName)}|${g.rNo}`) || [];
      if (link.ourCountry) c = c.filter((d) => String(d.rCountry || '').toUpperCase() === String(link.ourCountry).toUpperCase());
      if (link.ourDisc) c = c.filter((d) => String(d.rDiscipline || '').toUpperCase() === String(link.ourDisc).toUpperCase());
      if (c.length === 1) return { doc: c[0], viaLoose: false, linked: link };
    }
  }
  // Same name is not enough: THE MEADOWS (USA harness) is not THE MEADOWS (Melbourne greyhounds),
  // NEWCASTLE (GB greyhounds) is not NEWCASTLE AW (GB thoroughbreds). When the Trader says the code
  // or the country, ours must be the same.
  const disc = String(p.Discipline || '').trim().toUpperCase();
  const country = String(p.Country || '').trim().toUpperCase();
  const narrow = (list) => list.filter((d) => (!disc || !d.rDiscipline || String(d.rDiscipline).toUpperCase() === disc)
    && (!country || !d.rCountry || String(d.rCountry).toUpperCase() === country));
  let cands = [];
  for (const n of names) for (const d of idx.exact.get(`${g.date}|${n}|${g.rNo}`) || []) if (!cands.includes(d)) cands.push(d);
  cands = narrow(cands);
  let viaLoose = false;
  if (!cands.length) {
    for (const n of names) for (const d of idx.loose.get(`${g.date}|${looseName(n)}|${g.rNo}`) || []) if (!cands.includes(d)) cands.push(d);
    cands = narrow(cands);
    viaLoose = cands.length > 0;
  }
  if (!cands.length) return { none: true };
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
  if (!og.length) return { ...out, state: 'soft', note: 'We have no result yet' };
  const n = Math.min(4, tg.length, og.length);
  let same = true;
  for (let i = 0; i < n && same; i++) same = groupsText([tg[i]]) === groupsText([og[i]]);
  return { ...out, state: same ? 'ok' : rs === 'FINAL' ? 'diff' : 'soft' };
}

// What was different, as one string: an ignore only holds while this stays the same.
function signature(row) {
  if (row.match !== 'ok') return 'none';
  const s = row.scratch; const st = row.status; const r = row.result;
  return JSON.stringify([s.state, s.onlyTrader, s.onlyOurs, st.state, st.trader, st.ours, r.state, r.trader, r.ours]);
}

// msgsByGuid: Map guid -> { PRICE, STATUS, RESULT, CONDITIONS } (see traderFeed.races(date)).
// opts.links: Map linkKey -> link; opts.ignores: array of { id, type: 'meeting'|'race', key|guid, sig, by, at }
function compareDay(msgsByGuid, docs, opts = {}) {
  const idx = buildIndex(docs);
  const links = opts.links || new Map();
  const ignoreById = new Map((opts.ignores || []).map((i) => [i.id, i]));
  const meetings = ourMeetingsOf(docs);
  const races = [];
  const matchedDocs = new Set();
  const missRNos = new Map(); // Trader meeting -> race numbers it sent
  for (const [guid, msgs] of msgsByGuid) {
    const m = matchRace(guid, msgs, idx, links);
    const g = parseGuid(guid);
    const any = msgs.PRICE || msgs.STATUS || msgs.RESULT || msgs.CONDITIONS;
    const p = (any && any.payload) || {};
    const row = {
      guid, course: String(p.Course || (g && g.course) || ''), country: String(p.Country || ''), discipline: String(p.Discipline || ''), rNo: g ? g.rNo : null,
      seen: Object.fromEntries(Object.entries(msgs).map(([t, e]) => [t, e.at])),
    };
    row.mkey = linkKey(row.course, row.country, row.discipline);
    if (!m.doc) {
      Object.assign(row, { match: m.ambiguous ? 'ambiguous' : 'none', candidates: m.ambiguous || 0 });
      if (!missRNos.has(row.mkey)) missRNos.set(row.mkey, []);
      if (row.rNo != null) missRNos.get(row.mkey).push(row.rNo);
    } else {
      const d = m.doc;
      matchedDocs.add(d);
      Object.assign(row, {
        match: 'ok', viaLoose: Boolean(m.viaLoose), linked: m.linked ? { by: m.linked.by, at: m.linked.at } : null,
        raceId: String(d._id), meetingId: d.meetingId || null, meeting: d.rCourseDisplayName || d.rCourse, ourCountry: d.rCountry, ourDiscipline: d.rDiscipline,
        time: d.rScheduleTimeUTC || d.rScheduleTime || null,
        scratch: compareScratchings(msgs.PRICE, d), status: compareStatus(msgs.STATUS, d), result: compareResult(msgs.RESULT, d),
      });
    }
    // A person's "ignore": the whole Trader meeting, or this race while its difference stays the same.
    const sig = signature(row);
    const ig = ignoreById.get('m|' + row.mkey) || (ignoreById.get('r|' + guid) && ignoreById.get('r|' + guid).sig === sig ? ignoreById.get('r|' + guid) : null);
    if (ig) row.ignored = { id: ig.id, type: ig.type, by: ig.by, at: ig.at };
    row.sig = sig;
    races.push(row);
  }
  const misses = {};
  for (const r of races) {
    if (r.match === 'ok' || misses[r.mkey]) continue;
    misses[r.mkey] = explainMiss(r.course, r.country, r.discipline, (missRNos.get(r.mkey) || []).sort((x, y) => x - y), meetings);
  }
  const sum = { traderRaces: races.length, matched: 0, notMatched: 0, ignored: 0, ourWithoutTrader: 0, scratch: { checked: 0, diff: 0 }, status: { checked: 0, diff: 0, soft: 0 }, result: { checked: 0, diff: 0, soft: 0 } };
  for (const r of races) {
    if (r.ignored) { sum.ignored += 1; continue; }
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
  return { summary: sum, races, misses, ourMeetings: meetings };
}

module.exports = { compareDay, buildIndex, matchRace, compareScratchings, compareStatus, compareResult, traderGroups, ourGroups, normName, courseKeys, linkKey, similarity, explainMiss, ourMeetingsOf, signature };
