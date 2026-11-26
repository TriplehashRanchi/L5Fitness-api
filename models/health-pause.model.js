/** Clinical pauses: illness, injury or a clinician's restriction. One open pause per member. */
const db = require('../services/db');

const REASONS = ['illness', 'injury', 'clinician', 'other'];

const COLUMNS = `id, member_id as "memberId", reason, note, status, started_at as "startedAt",
  restart_requested_at as "restartRequestedAt"`;

/** The member's open pause (paused, or waiting for staff to confirm the restart), or null. */
async function active(memberId) {
  const { rows } = await db.query(
    `select ${COLUMNS} from health_pauses where member_id = $1 and status <> 'resumed'`,
    [memberId]
  );
  return rows[0] ?? null;
}

/** Starts a pause. Pausing twice is not an error: the open pause is returned as it is. */
async function start(memberId, { reason, note }, startedBy) {
  await db.query(
    `insert into health_pauses (member_id, reason, note, started_by) values ($1, $2, $3, $4)
     on conflict (member_id) where status <> 'resumed' do nothing`,
    [memberId, reason, note, startedBy]
  );
  return active(memberId);
}

/** The member says they feel ready. Staff still have to confirm. Null when there is no open pause. */
async function requestRestart(memberId) {
  const { rows } = await db.query(
    `update health_pauses set status = 'restart_requested', restart_requested_at = coalesce(restart_requested_at, now())
     where member_id = $1 and status <> 'resumed' returning ${COLUMNS}`,
    [memberId]
  );
  return rows[0] ?? null;
}

/** Staff confirm the restart. Returns { days, medical } (the pause's length in days, rounded, and whether it was for health), or null when there was no open pause. */
async function resume(memberId, resumedBy) {
  const { rows } = await db.query(
    `update health_pauses set status = 'resumed', resumed_at = now(), resumed_by = $2
     where member_id = $1 and status <> 'resumed' returning reason, greatest(0, round(extract(epoch from (now() - started_at)) / 86400))::int as days`,
    [memberId, resumedBy]
  );
  return rows[0] ? { days: rows[0].days, medical: rows[0].reason !== 'other' } : null;
}

module.exports = { REASONS, active, start, requestRestart, resume };
