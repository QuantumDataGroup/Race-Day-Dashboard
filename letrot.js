/**
 * LeTROT (www.letrot.com), the official French trotting site -- read only
 * (14 Dec 2026, per Dinesh: "LeTROT data check start pannunga").
 *
 * Its pages carry their data as JSON in Vue props (HTML-escaped attribute
 * values), so nothing needs a browser:
 *   /courses/aujourd-hui, /courses/demain   :program -> the day's meetings
 *       (date, numHippodrome, nomHippodrome, races with their start times)
 *   /courses/programme/<date>/<numHippodrome>   :current-meeting -> that
 *       meeting's races with every runner ("partants"): saddle number
 *       (leavingNumber), name, driver, nonPartant (scratched).
 * robots.txt (checked 14 Dec 2026) allows /courses/. Times are Paris time.
 */
const LETROT_BASE = 'https://www.letrot.com';

const ENTITIES = { quot: '"', '#039': "'", '#39': "'", lt: '<', gt: '>', amp: '&' };
const decodeAttr = (s) => s.replace(/&(quot|#0?39|lt|gt|amp);/g, (m, k) => ENTITIES[k]);

// One Vue prop (` :name="..."`) as JSON, or null.
function vueProp(html, name) {
  const m = String(html || '').match(new RegExp(` :${name}="([^"]*)"`));
  if (!m) return null;
  try {
    return JSON.parse(decodeAttr(m[1]));
  } catch (err) {
    return null;
  }
}

// "2026-12-14 12:00:00.000000" in a named zone -> UTC ms.
function zonedToUtcMs(local, timeZone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(local || ''));
  if (!m) return NaN;
  const asUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  if (!timeZone || /^(UTC|Z|GMT)$/i.test(timeZone)) return asUtc;
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const offset = (t) => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute)) - t;
  };
  const first = asUtc - offset(asUtc);
  return asUtc - offset(first); // second pass gets the change-over hours right
}
function raceStart(hour) {
  if (!hour) return NaN;
  if (typeof hour === 'string') return zonedToUtcMs(hour, 'Europe/Paris');
  return zonedToUtcMs(hour.date, hour.timezone || 'Europe/Paris');
}

// /courses/aujourd-hui or /courses/demain -> [{ date, id, name, annule, races: [{ rNo, start }] }]
// (qualification sessions left out).
function parseLetrotDay(html) {
  // The day page has { meetings: [...] }, a meeting page the bare list.
  const prop = vueProp(html, 'program');
  const list = Array.isArray(prop) ? prop : prop && prop.meetings;
  if (!Array.isArray(list)) return null;
  return list
    .filter((m) => m && m.numHippodrome && !/qualif/i.test(String(m.type || '')) && Array.isArray(m.races) && m.races.length)
    .map((m) => ({
      date: String(m.dateReunion || ''),
      id: String(m.numHippodrome),
      name: String(m.nomHippodrome || ''),
      annule: Boolean(m.annule),
      races: m.races.map((r) => ({ rNo: Number(r.numCourse), start: raceStart(r.hour) })),
    }));
}

// /courses/programme/<date>/<id> -> { date, id, name, annule, races: [{ rNo, start, status, runners }] }
// Runners are in the shape runners-check.js compareRunners reads: { name, scratched, jockey }.
function parseLetrotMeeting(html) {
  const m = vueProp(html, 'current-meeting');
  if (!m || !Array.isArray(m.races)) return null;
  return {
    date: String(m.dateReunion || ''),
    id: String(m.numHippodrome || ''),
    name: String(m.nomHippodrome || ''),
    annule: Boolean(m.annule),
    races: m.races.map((r) => ({
      rNo: Number(r.numCourse),
      start: raceStart(r.hour),
      status: String(r.statut || r.status || ''),
      runners: (Array.isArray(r.partants) ? r.partants : []).map((p) => ({
        tab: Number(p.leavingNumber) || null,
        name: String(p.name || '').trim(),
        scratched: Boolean(p.nonPartant),
        jockey: String(p.driver || '').trim(),
      })).filter((p) => p.name),
    })),
  };
}

module.exports = { LETROT_BASE, parseLetrotDay, parseLetrotMeeting, zonedToUtcMs };
