/**
 * Events: where one stands today, who is ahead, and the two messages it sends (it is on; the results are out).
 * Days are the gym's, not the phone's, so nobody can add a photo for another day by changing their clock.
 */
const db = require('./db');
const env = require('../config/env');
const events = require('../models/event.model');
const notifyMember = require('./notify-member');
const { dayToMs, DAY_MS } = require('../controllers/validate');

const EVERY_MS = 30 * 60_000;
/** Messages go out from this hour (gym time), not in the middle of the night. */
const TELL_HOUR = 9;

const daysBetween = (from, to) => Math.round((dayToMs(to) - dayToMs(from)) / DAY_MS);

/** 'upcoming', 'live' or 'ended', with today's place in it ("day 12 of 90"). */
function stateOf(e, today) {
  const status = e.closedAt || today > e.endsOn ? 'ended' : today < e.startsOn ? 'upcoming' : 'live';
  const totalDays = daysBetween(e.startsOn, e.endsOn) + 1;
  return { status, totalDays, day: status === 'live' ? daysBetween(e.startsOn, today) + 1 : status === 'ended' ? totalDays : 0 };
}

/** The most days in a row in a sorted list of days. */
function longestRun(days) {
  let best = 0;
  let run = 0;
  days.forEach((d, i) => {
    run = i && daysBetween(days[i - 1], d) === 1 ? run + 1 : 1;
    best = Math.max(best, run);
  });
  return best;
}

/** Most days first; level on days, the longest run of days in a row; level on both share a place (1, 2, 2, 4). */
function rank(people) {
  const rows = people.map(({ days, ...p }) => ({ ...p, days: days.length, streak: longestRun(days), lastDay: days.at(-1) ?? null }));
  rows.sort((a, b) => b.days - a.days || b.streak - a.streak || String(a.name ?? '').localeCompare(String(b.name ?? '')));
  let place = 0;
  return rows.map((r, i) => {
    if (!i || r.days !== rows[i - 1].days || r.streak !== rows[i - 1].streak) place = i + 1;
    return { ...r, rank: place };
  });
}

/** The results as members see them: people with at least one day, without those who hide from leaderboards. */
const publicBoard = async (id) => rank((await events.people(id)).filter((p) => !p.hidden && p.days.length));

async function gymNow() {
  const { rows } = await db.query(
    `select (now() at time zone $1::text)::date::text as day, extract(hour from now() at time zone $1::text)::int as hour`, [env.gymTimeZone]);
  return rows[0];
}

/** Sends what is due: new events to every member, results to those who took part. Safe to run again. */
async function run(now) {
  const { day, hour } = now ?? (await gymNow());
  if (hour < TELL_HOUR) return { started: 0, ended: 0 };
  const started = await events.claimStarted(day);
  if (started.length) {
    const everyone = await events.audience();
    for (const e of started) for (const id of everyone) notifyMember.eventStarted(id, e);
  }
  const ended = await events.claimEnded(day);
  for (const e of ended) {
    const places = new Map((await publicBoard(e.id)).map((r) => [r.memberId, r]));
    for (const p of await events.people(e.id)) notifyMember.eventEnded(p.memberId, { title: e.title, rank: places.get(p.memberId)?.rank, days: p.days.length });
  }
  return { started: started.length, ended: ended.length };
}

/** Runs now without holding up (or failing) the request that asked. */
const runSoon = () => void run().catch((err) => console.error('[events] run failed:', err.message));

let timer = null;
function start() {
  if (timer) return;
  setTimeout(runSoon, 90_000).unref();
  timer = setInterval(runSoon, EVERY_MS);
  timer.unref();
}

module.exports = { stateOf, longestRun, rank, publicBoard, run, runSoon, start };
