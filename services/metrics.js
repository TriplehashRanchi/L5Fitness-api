/**
 * The pilot's measures, worked out from what members actually logged. Each has the blueprint's proposed
 * target, the number of people it was worked out from, and is null (not 0) when there is nobody to measure.
 * Engagement and outcomes are reported apart, so nobody is rewarded for unsafe weight loss.
 *
 * Money measures (paid conversion, unit economics) are not here: there are no payments yet.
 */
const db = require('./db');
const cases = require('../models/case.model');
const lifecycle = require('../models/lifecycle.model');
const { GYM_TODAY } = require('./gym-day');

const pct = (n, d) => (d ? Math.round((n / d) * 100) : null);

/** Every client's programme start and what they logged first and last, as a table to measure against. */
const BASE = `
  with c as (
    select m.user_id, coalesce(a.accepted_at, b.completed_at) as started, b.completed_at,
           (select min(t) from (
              select created_at t from meals where user_id = m.user_id union all select created_at from water_logs where user_id = m.user_id
              union all select created_at from workout_logs where user_id = m.user_id union all select completed_at from diet_completions where member_id = m.user_id
              union all select created_at from weight_logs where user_id = m.user_id and created_at > b.completed_at + interval '2 minutes') x) as first_action
    from members m join body_profiles b on b.user_id = m.user_id and b.share_with_dietitian
    left join client_assignments a on a.member_id = m.user_id and a.accepted_at is not null
    where m.role = 'member' and not m.disabled
  )`;

async function compute() {
  const [activation, d30, adherence, coverage, renewal, churn, sla, stages] = await Promise.all([
    // Activation: a first action within 24 hours of starting (members who started in the last 90 days, and at least a day ago).
    db.query(`${BASE} select count(*)::int as n, count(*) filter (where first_action is not null and first_action <= started + interval '24 hours')::int as ok
              from c where started > now() - interval '90 days' and started < now() - interval '24 hours'`),
    // D30 retention: of members who did something, how many did something between days 28 and 34 (only those whose day 34 has passed).
    db.query(`${BASE} select count(*)::int as n, count(*) filter (where exists (
                select 1 from (select created_at t from meals where user_id = c.user_id union all select created_at from water_logs where user_id = c.user_id
                               union all select created_at from workout_logs where user_id = c.user_id union all select completed_at from diet_completions where member_id = c.user_id) y
                where y.t >= c.started + interval '28 days' and y.t < c.started + interval '35 days'))::int as ok
              from c where first_action is not null and started < now() - interval '35 days'`),
    // Weekly adherence: planned items ticked in the last 7 days, over everything planned in them.
    db.query(`select count(*)::int as planned, count(c.item_id)::int as done from diet_items i left join diet_completions c on c.item_id = i.id
              where i.plan_day between ${GYM_TODAY} - 6 and ${GYM_TODAY}`),
    // Outcome coverage: members 30 days in, with a starting weight and a weigh-in at least two weeks after starting.
    db.query(`${BASE} select count(*)::int as n, count(*) filter (where exists (
                select 1 from weight_logs w where w.user_id = c.user_id and w.created_at >= c.started + interval '14 days'))::int as ok
              from c where started < now() - interval '30 days'`),
    // Renewal: of memberships whose last day passed in the last 90 days, how many were followed by another one.
    db.query(`select count(*)::int as n, count(*) filter (where exists (
                select 1 from memberships n where n.member_id = ms.member_id and n.status = 'active' and n.starts_on > ms.ends_on))::int as ok
              from memberships ms where ms.status = 'active' and ms.ends_on < ${GYM_TODAY} and ms.ends_on >= ${GYM_TODAY} - 90`),
    // Cancellations in the last 90 days.
    db.query(`select count(*)::int as n from memberships where status = 'cancelled' and cancelled_at > now() - interval '90 days'`),
    cases.stats({}),
    lifecycle.counts(),
  ]);
  const a = activation.rows[0];
  const r = d30.rows[0];
  const ad = adherence.rows[0];
  const cv = coverage.rows[0];
  const rn = renewal.rows[0];
  return {
    measures: [
      { key: 'activation', label: 'Activation', detail: 'First action within 24 hours of starting', value: pct(a.ok, a.n), target: 70, of: a.n, unit: 'members' },
      { key: 'adherence', label: 'Weekly adherence', detail: 'Planned meals ticked in the last 7 days', value: pct(ad.done, ad.planned), target: 70, of: ad.planned, unit: 'planned meals' },
      { key: 'd30', label: 'Day-30 retention', detail: 'Still doing something between days 28 and 34', value: pct(r.ok, r.n), target: 50, of: r.n, unit: 'members' },
      { key: 'sla', label: 'Contacted in time', detail: 'Cases someone got in touch about within one business day (last 30 days)', value: sla.slaPercent, target: 90, of: sla.slaCases, unit: 'cases' },
      { key: 'coverage', label: 'Outcome coverage', detail: 'Members 30 days in with a starting weight and a later weigh-in', value: pct(cv.ok, cv.n), target: 80, of: cv.n, unit: 'members' },
      { key: 'renewal', label: 'Renewal', detail: 'Memberships that ended in the last 90 days and were followed by another', value: pct(rn.ok, rn.n), target: null, of: rn.n, unit: 'memberships' },
    ],
    cancellations90: churn.rows[0].n,
    stages,
    cases: { open: sla.open, overdue: sla.overdue, escalated: sla.escalated },
  };
}

module.exports = { compute };
