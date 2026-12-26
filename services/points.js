/**
 * Points and the weekly leaderboard.
 *
 * A member's points for a day are worked out on the server from what they logged (services/points-rule.js) and
 * kept in `member_points`. Only today and yesterday (gym time) are ever worked out again: a day is final once it is
 * two days old, so ticking or logging an old day later earns nothing. This runs every half hour for members who
 * used the app lately, and for the member themself each time they open the leaderboard.
 *
 * The leaderboard is weekly, Monday to Sunday (gym time), and starts from zero each Monday. On Monday each
 * member who scored last week is told where they finished (once per week, even with several servers).
 * Members who chose to hide, and members whose plan is paused for health, are left off the boards.
 */
const db = require('./db');
const env = require('../config/env');
const rule = require('./points-rule');
const streak = require('./streak');
const aiPlanner = require('./ai-planner');
const notifyMember = require('./notify-member');
const coaching = require('../models/coaching.model');
const targets = require('../models/targets.model');
const activity = require('../models/activity.model');
const water = require('../models/water.model');
const diet = require('../models/diet.model');
const community = require('../models/community.model');
const { mondayOf } = require('./progress');
const { addDays } = require('../controllers/validate');

const EVERY_MS = 30 * 60_000;
/** Monday's results go out from this hour (gym time), not in the middle of the night. */
const ANNOUNCE_HOUR = 9;
/** Name of the whole-app board in messages; a brand name, the same in every language. */
const APP_NAME = 'L5 Fitness';

/** Today's date and the hour at the gym. */
async function gymNow() {
  const { rows } = await db.query(
    `select (now() at time zone $1::text)::date::text as day, extract(hour from now() at time zone $1::text)::int as hour`, [env.gymTimeZone]);
  return rows[0];
}

/** The Monday-to-Sunday week that holds `day`. */
const weekOf = (day) => {
  const start = mondayOf(day);
  return { start, end: addDays(start, 6) };
};

// ── A member's points for one day ─────────────────────────────────────────────────────────────

/** What the member did on `day`, in the numbers the rule needs. Same sources as GET /me/day. */
async function dayFacts(memberId, day) {
  const care = await coaching.status(memberId);
  const { see } = await aiPlanner.planAccess(memberId, care);
  const [goal, steps, waterDay, items, training, checkin, days, swapped] = await Promise.all([
    targets.effective(memberId),
    activity.stepsForDay(memberId, day),
    water.summaryForDay(memberId, day),
    see ? diet.itemsForDay(memberId, day) : [],
    see ? coaching.trainingFor(memberId, day) : null,
    db.query('select 1 from daily_checkins where member_id = $1 and local_day = $2', [memberId, day]),
    streak.daysDone(memberId, day),
    see ? diet.swappedForDay(memberId, day) : 0,
  ]);
  const trainingDone = training ? await activity.planDone(memberId, training.title, day) : false;
  return {
    dietTotal: items.length,
    dietDone: items.filter((i) => i.done).length,
    dietSwapped: swapped,
    training: !!training,
    trainingDone,
    waterMl: waterDay.totalMl,
    waterGoalMl: goal.waterMl,
    steps,
    stepGoal: goal.steps,
    checkedIn: checkin.rowCount > 0,
    // The streak counts only when something was finished on this very day.
    streak: days[0]?.day === day ? streak.streakOf(days, day) : 0,
  };
}

/**
 * Works the day's points out again and saves them. Does nothing for a day older than yesterday or in the future
 * (gym time), which keeps old days final. Returns the saved points, or null when the day is not open.
 */
async function refresh(memberId, day, today) {
  const now = today ?? (await gymNow()).day;
  if (day > now || day < addDays(now, -1)) return null;
  const { points, detail } = rule.score(await dayFacts(memberId, day));
  if (points === 0) {
    // Nothing earned: no row, so the leaderboard does not fill with zeros (a row from earlier in the day goes).
    await db.query('delete from member_points where member_id = $1 and day = $2', [memberId, day]);
    return { points, detail };
  }
  await db.query(
    `insert into member_points (member_id, day, points, detail) values ($1, $2, $3, $4)
     on conflict (member_id, day) do update set points = excluded.points, detail = excluded.detail, updated_at = now()`,
    [memberId, day, points, detail]);
  return { points, detail };
}

/** Today's and yesterday's points again for every member who used the app in the last three days. */
async function refreshActive(today) {
  const { rows } = await db.query(
    `select user_id as id from members where role = 'member' and not disabled and last_seen_at > now() - interval '3 days'`);
  for (const { id } of rows) {
    for (const day of [addDays(today, -1), today]) {
      try {
        await refresh(id, day, today);
      } catch (err) {
        console.warn('[points] could not work out a day:', err.message);
      }
    }
  }
  return rows.length;
}

// ── Boards ────────────────────────────────────────────────────────────────────────────────────

/**
 * Everyone on one board for the week from `from` to `to`, ranked. `cohortId` = one community's active members
 * (all of them, even with no points yet); without it = the whole app (members who scored, plus `viewerId`).
 * Hidden members and members on a health pause are left out. The name shown is the community name, or else
 * the first name only, with their account picture (the one from Google sign-in) when they have one.
 */
async function standings({ from, to, cohortId = null, viewerId = null }) {
  const { rows } = await db.query(
    `select m.user_id as "memberId",
            coalesce(cp.display_name, nullif(split_part(trim(m.name), ' ', 1), '')) as name,
            m.image,
            coalesce(sum(p.points), 0)::int as points
     from members m
     left join community_profiles cp on cp.member_id = m.user_id
     left join member_points p on p.member_id = m.user_id and p.day between $1 and $2
     where m.role = 'member' and not m.disabled and not m.leaderboard_hidden
       and not exists (select 1 from health_pauses h where h.member_id = m.user_id and h.status <> 'resumed')
       and ($3::uuid is null or exists (select 1 from cohort_members cm where cm.cohort_id = $3 and cm.member_id = m.user_id and cm.status = 'active'))
     group by m.user_id, cp.display_name, m.name, m.image
     having $3::uuid is not null or coalesce(sum(p.points), 0) > 0 or m.user_id = $4`,
    [from, to, cohortId, viewerId]);
  return rule.rank(rows);
}

/** Whether the member hid themself, and whether their plan is paused for health. */
async function viewerState(memberId) {
  const { rows } = await db.query(
    `select m.leaderboard_hidden as hidden,
            exists (select 1 from health_pauses h where h.member_id = m.user_id and h.status <> 'resumed') as "onBreak"
     from members m where m.user_id = $1`, [memberId]);
  return rows[0] ?? { hidden: false, onBreak: false };
}

/** The member's points for each day of the week so far, and today's breakdown. */
async function myWeek(memberId, from, to, today) {
  const { rows } = await db.query(
    'select day::text as day, points, detail from member_points where member_id = $1 and day between $2 and $3 order by day', [memberId, from, to]);
  const todayRow = rows.find((r) => r.day === today);
  return {
    days: rows.map((r) => ({ day: r.day, points: r.points })),
    today: todayRow ? { points: todayRow.points, detail: todayRow.detail } : { points: 0, detail: null },
  };
}

const TOP = 10;

/**
 * The board as the member sees it: the top ten, the people just around them, and who is right ahead.
 * No member ids leave the server, only names and points.
 */
function shape(ranked, viewerId, before = null) {
  // How many places each person moved since yesterday: 2 = up two, -1 = down one, null = not known (new, or
  // nothing to compare with on a Monday and on last week's board).
  const was = before ? new Map(before.map((r) => [r.memberId, r.rank])) : null;
  const move = (r) => (was && was.has(r.memberId) ? was.get(r.memberId) - r.rank : null);
  const row = (r) => ({ rank: r.rank, name: r.name, image: r.image ?? null, points: r.points, you: r.memberId === viewerId, move: move(r) });
  const at = ranked.findIndex((r) => r.memberId === viewerId);
  const me = at >= 0 ? ranked[at] : null;
  // The nearest person with more points than the member (skipping anyone level with them).
  let ahead = null;
  for (let i = at - 1; i >= 0 && me; i -= 1) {
    if (ranked[i].points > me.points) {
      ahead = { name: ranked[i].name, by: ranked[i].points - me.points };
      break;
    }
  }
  return {
    count: ranked.length,
    top: ranked.slice(0, TOP).map(row),
    // Two above and two below the member, when they are past the top ten.
    near: at >= TOP ? ranked.slice(Math.max(TOP, at - 2), at + 3).map(row) : [],
    me: me ? { rank: me.rank, points: me.points, name: me.name, image: me.image ?? null, move: move(me) } : null,
    ahead,
  };
}

/**
 * Everything the Leaderboard screen and Home's line show. `scope` 'community' (default when the member is in
 * one) or 'app'; `cohortId` picks one of their communities; `week` 'this' or 'last'.
 */
async function boardFor(memberId, { scope, cohortId, week = 'this' } = {}) {
  const { day: today } = await gymNow();
  // Fresh numbers for the member before they look. Yesterday too: it can still change until tonight.
  await refresh(memberId, today, today);
  await refresh(memberId, addDays(today, -1), today);

  const ids = await community.activeCohortIds(memberId);
  const { rows: names } = ids.length
    ? await db.query('select id, name from cohorts where id = any($1::uuid[]) order by name', [ids])
    : { rows: [] };
  const communities = names.map((c) => ({ id: c.id, name: c.name }));
  const chosenScope = scope === 'app' || !communities.length ? 'app' : 'community';
  const chosen = chosenScope === 'community' ? communities.find((c) => c.id === cohortId) ?? communities[0] : null;

  const current = weekOf(today);
  const range = week === 'last' ? { start: addDays(current.start, -7), end: addDays(current.start, -1) } : current;
  // This week from Tuesday on: the board as it stood at the end of yesterday, for the up and down arrows.
  const compare = week !== 'last' && today > current.start;
  const [ranked, state, mine, before] = await Promise.all([
    standings({ from: range.start, to: range.end, cohortId: chosen?.id ?? null, viewerId: memberId }),
    viewerState(memberId),
    myWeek(memberId, current.start, current.end, today),
    compare ? standings({ from: range.start, to: addDays(today, -1), cohortId: chosen?.id ?? null, viewerId: memberId }) : null,
  ]);
  return {
    week: week === 'last' ? 'last' : 'this',
    weekStart: range.start,
    weekEnd: range.end,
    // Days left in this week, today included (7 on Monday, 1 on Sunday).
    daysLeft: week === 'last' ? 0 : Math.round((Date.parse(current.end) - Date.parse(today)) / 86_400_000) + 1,
    scope: chosenScope,
    community: chosen,
    communities,
    hidden: state.hidden,
    onBreak: state.onBreak,
    ...shape(ranked, memberId, before),
    // The member's own points this week, even when hidden or on a break (only they see these).
    myPoints: mine.days.reduce((n, d) => n + d.points, 0),
    today: mine.today,
    rule: { ...rule.POINTS, dayCap: rule.DAY_CAP },
  };
}

/**
 * What stands at the top of Home: the streak (services/streak.js; a day not done yet does not end it), and XP,
 * which is every point the member has ever earned. Only they see these.
 */
async function scoreFor(memberId) {
  const { day: today } = await gymNow();
  await refresh(memberId, today, today);
  await refresh(memberId, addDays(today, -1), today);
  const [days, { rows }] = await Promise.all([
    streak.daysDone(memberId, today),
    db.query('select coalesce(sum(points), 0)::int as xp from member_points where member_id = $1', [memberId]),
  ]);
  return { streak: streak.streakOf(days, today), xp: rows[0].xp };
}

/** Hides the member from every board, or shows them again. */
async function setHidden(memberId, hidden) {
  await db.query('update members set leaderboard_hidden = $2 where user_id = $1', [memberId, hidden]);
}

// ── Monday: last week's results ───────────────────────────────────────────────────────────────

/**
 * Tells each member who scored last week where they finished: in the community where they placed best, or on
 * the whole-app board when they are in none. Runs once per week; returns how many were told (0 when not due).
 */
async function announce({ day: today, hour }) {
  const thisWeek = weekOf(today);
  const last = { start: addDays(thisWeek.start, -7), end: addDays(thisWeek.start, -1) };
  if (today === thisWeek.start && hour < ANNOUNCE_HOUR) return 0;
  // Claim the week first, so a second server (or a restart) never sends it twice.
  const { rowCount } = await db.query('insert into leaderboard_weeks (week_start) values ($1) on conflict do nothing', [last.start]);
  if (!rowCount) return 0;

  const app = await standings({ from: last.start, to: last.end });
  const scored = app.filter((r) => r.points > 0);
  if (!scored.length) return 0;
  const { rows: memberships } = await db.query(
    `select cm.member_id as "memberId", c.id, c.name from cohort_members cm join cohorts c on c.id = cm.cohort_id
     where cm.status = 'active' and c.active and cm.member_id = any($1::text[])`, [scored.map((r) => r.memberId)]);
  const boards = new Map();
  const boardOf = async (cohortId) => {
    if (!boards.has(cohortId)) boards.set(cohortId, await standings({ from: last.start, to: last.end, cohortId }));
    return boards.get(cohortId);
  };

  for (const me of scored) {
    let best = { rank: me.rank, count: app.length, name: APP_NAME, community: false };
    for (const c of memberships.filter((m) => m.memberId === me.memberId)) {
      const board = await boardOf(c.id);
      const row = board.find((r) => r.memberId === me.memberId);
      if (row && (!best.community || row.rank < best.rank)) best = { rank: row.rank, count: board.length, name: c.name, community: true };
    }
    notifyMember.leaderboardWeek(me.memberId, { rank: best.rank, count: best.count, name: best.name, points: me.points });
  }
  return scored.length;
}

// ── The timer ─────────────────────────────────────────────────────────────────────────────────

async function run() {
  const now = await gymNow();
  const refreshed = await refreshActive(now.day);
  const told = await announce(now);
  return { refreshed, told };
}

let timer = null;
function start() {
  if (timer) return;
  const go = () => run().catch((err) => console.error('[points] run failed:', err.message));
  setTimeout(go, 60_000).unref();
  timer = setInterval(go, EVERY_MS);
  timer.unref();
}

module.exports = { refresh, refreshActive, standings, boardFor, scoreFor, setHidden, announce, run, start, weekOf, shape };
