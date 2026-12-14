/**
 * France Galop (www.france-galop.com), the official French gallop site -- read
 * only (14 Dec 2026, per Dinesh: "France Galop data check start pannunga").
 *
 * robots.txt (checked 14 Dec 2026) shuts /en/racing/ (meeting pages) and
 * /en/course/ (race pages) to automated readers and allows only the day lists
 * /en/racing/yesterday, /today and /tomorrow -- so runners, non-partants and
 * jockeys can't be checked here, only which meetings a day has and how many
 * races each has. A day list has one card per meeting:
 *   <div class="card event ..."><h2>CHANTILLY</h2><p class="start"> Time : 10h55 ...</p>
 *   <p class="prog">Plat : 3 , Obstacle : 4</p> ...
 * The card's "Time" isn't the first race's (30 min ahead of it at Chantilly,
 * Durtal and Dortmund, 13-14 Dec 2026), so it isn't used. Foreign meetings on
 * the list (Sha Tin, Santiago...) carry only the races PMU bets on.
 */
const FRANCE_GALOP_BASE = 'https://www.france-galop.com';

const ENTITIES = { quot: '"', '#039': "'", '#39': "'", lt: '<', gt: '>', amp: '&', nbsp: ' ' };
const text = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&(quot|#0?39|lt|gt|amp|nbsp);/g, (m, k) => ENTITIES[k]).replace(/\s+/g, ' ').trim();

// A day list -> { date: 'YYYY-MM-DD' | '', meetings: [{ name, races, cancelled }] }, or null.
function parseFranceGalopDay(html) {
  const h = String(html || '');
  const list = h.indexOf('id="race__list"');
  if (list < 0) return null;
  const date = (h.match(/id="race__datepicker"[^>]*data-date="(\d{4}-\d{2}-\d{2})"/) || h.match(/data-date="(\d{4}-\d{2}-\d{2})"/) || [])[1] || '';
  const meetings = [];
  const cards = h.slice(list).split(/<div class="card event/).slice(1);
  for (const card of cards) {
    const name = text((card.match(/<h2>([\s\S]*?)<\/h2>/) || [])[1]);
    if (!name) continue;
    const prog = text((card.match(/<p class="prog">([\s\S]*?)<\/p>/) || [])[1]);
    const counts = [...prog.matchAll(/:\s*(\d+)/g)].map((m) => Number(m[1]));
    const head = card.split(/<div class="more-hidden"/)[0];
    meetings.push({
      name,
      races: counts.length ? counts.reduce((a, b) => a + b, 0) : null,
      cancelled: /annul|cancel|abandon/i.test(text(head)),
    });
  }
  return { date, meetings };
}

// France Galop shortens course names ("MAR.P VIVAUX" = Marseille Pont de
// Vivaux): every word of theirs (2+ letters) has to start a different word of ours.
const words = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .split(/[^a-z0-9]+/).filter(Boolean).map((w) => (w === 'st' ? 'saint' : w === 'ste' ? 'sainte' : w));
function franceGalopSameCourse(ours, theirs, sameCourse) {
  if (sameCourse && sameCourse(ours, theirs)) return true;
  const a = words(ours);
  const b = words(theirs).filter((w) => w.length >= 2 && !['de', 'du', 'la', 'le', 'les', 'sur'].includes(w));
  if (!b.length) return false;
  const used = new Set();
  return b.every((w) => {
    const i = a.findIndex((x, k) => !used.has(k) && x.startsWith(w));
    if (i < 0) return false;
    used.add(i);
    return true;
  });
}

module.exports = { FRANCE_GALOP_BASE, parseFranceGalopDay, franceGalopSameCourse };
