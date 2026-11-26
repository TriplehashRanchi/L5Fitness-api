/** Where each member is in their journey, and a coach's recorded override of it. */
const db = require('../services/db');
const { GYM_TODAY } = require('../services/gym-day');

const STATES = ['new', 'activated', 'active', 'at_risk', 'paused', 'reactivated', 'maintenance', 'churned'];

/** The stage to show: the coach's override while it lasts, otherwise what the rules worked out. */
const EFFECTIVE = `case when l.override_state is not null and l.override_until >= ${GYM_TODAY} then l.override_state else l.state end`;

/** { state, auto, since, override: { state, reason, until, byName } | null } or null when the rules have not run for this member yet. */
async function get(memberId) {
  const { rows } = await db.query(
    `select ${EFFECTIVE} as state, l.state as auto, l.since, l.override_state as "overrideState", l.override_reason as "overrideReason",
            l.override_until::text as "overrideUntil", o.name as "overrideBy", (l.override_state is not null and l.override_until >= ${GYM_TODAY}) as "overrideActive"
     from member_lifecycle l left join members o on o.user_id = l.override_by where l.member_id = $1`,
    [memberId]
  );
  const r = rows[0];
  if (!r) return null;
  return {
    state: r.state, auto: r.auto, since: r.since,
    override: r.overrideActive ? { state: r.overrideState, reason: r.overrideReason, until: r.overrideUntil, by: r.overrideBy || 'Admin' } : null,
  };
}

/** A coach says "this is where they really are", with a reason, for a number of days. */
async function setOverride(memberId, { state, reason, days, by }) {
  await db.query(
    `insert into member_lifecycle (member_id, state, override_state, override_reason, override_by, override_until)
     values ($1, 'active', $2, $3, $4, ${GYM_TODAY} + $5::int)
     on conflict (member_id) do update set override_state = excluded.override_state, override_reason = excluded.override_reason,
       override_by = excluded.override_by, override_until = excluded.override_until`,
    [memberId, state, reason, by, days]
  );
}

async function clearOverride(memberId) {
  await db.query(
    `update member_lifecycle set override_state = null, override_reason = null, override_by = null, override_until = null where member_id = $1`,
    [memberId]
  );
}

/** Number of members in each stage (overrides counted), for the dashboard. */
async function counts() {
  const { rows } = await db.query(`select ${EFFECTIVE} as state, count(*)::int as n from member_lifecycle l group by 1`);
  return Object.fromEntries(rows.map((r) => [r.state, r.n]));
}

module.exports = { STATES, EFFECTIVE, get, setOverride, clearOverride, counts };
