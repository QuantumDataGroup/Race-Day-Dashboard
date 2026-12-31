/**
 * Trader feed: what a person decided on the Trader Feed page (31 Dec 2026, per Dinesh).
 *   links   - "this Trader meeting is that meeting of ours" (the names differ, e.g. the
 *             Trader's SANDOWN is our SANDOWN PARK). Kept by name, so it also holds
 *             tomorrow and next week.
 *   ignores - "do not count this": a whole Trader meeting (one we do not cover), or one
 *             race's difference (kept with a signature of what was different, so it
 *             comes back if the difference changes).
 * One small JSON file in the activity-log folder. Nothing here touches the database.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const KEEP_RACE_IGNORES_DAYS = 30;

function createTraderLinks({ dir, log = console }) {
  const file = path.join(dir, 'trader-links.json');
  let links = [];
  let ignores = [];
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(j.links)) links = j.links;
    if (Array.isArray(j.ignores)) ignores = j.ignores;
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`[race-dashboard] WARNING: could not read ${file}: ${err.message}`);
  }

  function save() {
    const oldest = new Date(Date.now() - KEEP_RACE_IGNORES_DAYS * 86400000).toISOString().slice(0, 10);
    ignores = ignores.filter((i) => i.type !== 'race' || !i.date || i.date >= oldest);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), links, ignores }, null, 1), 'utf8');
    fs.renameSync(tmp, file);
  }

  return {
    links: () => links.slice(),
    ignores: () => ignores.slice(),
    setLink(entry) {
      links = links.filter((l) => l.key !== entry.key);
      links.push(entry);
      save();
    },
    removeLink(key) {
      const n = links.length;
      links = links.filter((l) => l.key !== key);
      if (links.length !== n) save();
      return links.length !== n;
    },
    setIgnore(entry) {
      ignores = ignores.filter((i) => i.id !== entry.id);
      ignores.push(entry);
      save();
    },
    removeIgnore(id) {
      const n = ignores.length;
      ignores = ignores.filter((i) => i.id !== id);
      if (ignores.length !== n) save();
      return ignores.length !== n;
    },
  };
}

module.exports = { createTraderLinks };
