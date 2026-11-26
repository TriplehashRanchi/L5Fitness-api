/** What each member agreed to, purpose by purpose. History is kept; the newest row per purpose counts. */
const db = require('../services/db');

const PURPOSES = ['health_data', 'wearables', 'marketing', 'call_recording', 'community'];
/** The wording version the app shows. Change it when the consent text changes. */
const VERSION = '2026-11';

/** { health_data: { granted, at, version } | null, ... }. null = never asked. */
async function current(memberId) {
  const { rows } = await db.query(
    `select distinct on (purpose) purpose, granted, at, version from consents where member_id = $1 order by purpose, id desc`,
    [memberId]
  );
  const out = Object.fromEntries(PURPOSES.map((p) => [p, null]));
  for (const r of rows) out[r.purpose] = { granted: r.granted, at: r.at, version: r.version };
  return out;
}

/** True only when the member said no (never asked is not a no). */
async function isWithdrawn(memberId, purpose) {
  const { rows } = await db.query('select granted from consents where member_id = $1 and purpose = $2 order by id desc limit 1', [memberId, purpose]);
  return rows[0]?.granted === false;
}

async function set(memberId, purpose, granted) {
  await db.query('insert into consents (member_id, purpose, version, granted) values ($1, $2, $3, $4)', [memberId, purpose, VERSION, granted]);
}

module.exports = { PURPOSES, VERSION, current, isWithdrawn, set };
