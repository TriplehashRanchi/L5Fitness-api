/** The 90-day habit challenge: a member starts it, and the app follows the habits they log. */
const challenge = require('../models/challenge.model');
const profiles = require('../models/body-profile.model');
const pauses = require('../models/health-pause.model');
const { HttpError } = require('../middleware/errors');
const { readToday, addDays, dayToMs, DAY_MS } = require('./validate');

const daysBetween = (from, to) => Math.round((dayToMs(to) - dayToMs(from)) / DAY_MS);

/** Everything the app shows about the challenge for this member. */
async function state(memberId, today) {
  const [entry, joined, pause] = await Promise.all([challenge.current(memberId), challenge.joined(), pauses.active(memberId)]);
  const base = {
    rules: { days: challenge.DAYS, goalDays: challenge.GOAL_DAYS, habitsNeeded: challenge.HABITS_NEEDED, waterMl: challenge.WATER_ML, steps: challenge.STEPS },
    totals: { joined },
    paused: !!pause,
  };
  if (!entry) return { ...base, entry: null };

  const endsOn = await challenge.endDay(memberId, entry.startedOn, today);
  const days = await challenge.habitDays(memberId, entry.startedOn, today < endsOn ? today : endsOn);
  const active = days.filter((d) => d.habits.length >= challenge.HABITS_NEEDED);
  const completedOn = active[challenge.GOAL_DAYS - 1]?.day ?? null;
  const pausedDays = daysBetween(addDays(entry.startedOn, challenge.DAYS - 1), endsOn);
  return {
    ...base,
    entry: {
      ...entry,
      endsOn,
      // The day of the 90, not counting days paused for health.
      day: Math.min(challenge.DAYS, Math.max(1, daysBetween(entry.startedOn, today) + 1 - pausedDays)),
      daysLeft: Math.max(0, daysBetween(today, endsOn)),
      over: today > endsOn,
      reached: !!completedOn,
      completedOn,
      activeDays: active.length,
      todayHabits: days.find((d) => d.day === today)?.habits ?? [],
    },
  };
}

/** GET /challenge?today=YYYY-MM-DD */
async function mine(req, res) {
  res.json(await state(req.user.id, readToday(req.query.today)));
}

/** POST /challenge/start { today } */
async function start(req, res) {
  const today = readToday(req.body?.today);
  const profile = await profiles.get(req.user.id);
  if (!profile) throw new HttpError(409, 'PROFILE_REQUIRED', 'Complete your fitness profile before starting the challenge.');
  const now = await state(req.user.id, today);
  if (now.paused) throw new HttpError(409, 'PAUSED', 'Your plan is paused. You can start once it is running again.');
  // One try at a time. A completed one is finished for good.
  if (now.entry && (!now.entry.over || now.entry.reached))
    throw new HttpError(409, 'ALREADY_STARTED', now.entry.reached ? 'You have already completed the challenge.' : 'Your 90 days are already running.');
  await challenge.start(req.user.id, today, profile.weightKg);
  res.status(201).json(await state(req.user.id, today));
}

module.exports = { mine, start };
