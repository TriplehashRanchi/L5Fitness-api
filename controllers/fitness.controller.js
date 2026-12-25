const coaching = require('../models/coaching.model');
const workouts = require('../models/workout.model');
const logs = require('../models/log.model');
const profiles = require('../models/profile.model');
const water = require('../models/water.model');
const meals = require('../models/meal.model');
const storage = require('../services/storage');
const classes = require('../models/class.model');
const targetsModel = require('../models/targets.model');
const diet = require('../models/diet.model');
const activity = require('../models/activity.model');
const pauses = require('../models/health-pause.model');
const weekly = require('../models/weekly.model');
const foods = require('../models/food.model');
const nutrition = require('../services/nutrition');
const { fromRequest } = require('../services/language');
const aiPlanner = require('../services/ai-planner');
const { HttpError } = require('../middleware/errors');
const { isUuid, readDay, readToday, readInt, addDays, dayToMs, DAY_MS } = require('./validate');

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * GET /home?today=YYYY-MM-DD&weekStart=YYYY-MM-DD
 * Everything the Home screen shows, in one request. `today` and `weekStart` come from the phone
 * (its time zone and its first day of the week).
 */
async function home(req, res) {
  const today = readToday(req.query.today);
  const weekStart = req.query.weekStart ? readDay(req.query.weekStart, 'weekStart') : addDays(today, -6);
  if (weekStart > today || weekStart < addDays(today, -6))
    throw new HttpError(400, 'INVALID_DATE', '"weekStart" must be within the 7 days up to today.');
  const weekEnd = addDays(weekStart, 6);
  const userId = req.user.id;

  const care = await coaching.status(userId);
  const access = await aiPlanner.planAccess(userId, care);
  const [plan, stats, daysTrained, rawSettings, categories, programs, todaysClasses, waterToday, mealsToday] = await Promise.all([
    access.see ? coaching.trainingFor(userId, today) : null,
    logs.statsForDay(userId, today),
    logs.daysTrained(userId, weekStart, weekEnd),
    profiles.getSettings(userId),
    workouts.categories(),
    workouts.list({ programsOnly: true }),
    classes.gymToday().then((day) => classes.listForDate(day, userId)),
    water.summaryForDay(userId, today),
    meals.listForDay(userId, today),
  ]);
  // The dietitian's targets win over the member's own settings.
  const targets = await targetsModel.effective(userId);
  const settings = { ...rawSettings, stepGoal: targets.steps, waterGoalMl: targets.waterMl, weeklyGoal: targets.weeklyWorkouts };
  const goal = settings.weeklyGoal;
  const [dietToday, stepsToday] = await Promise.all([
    access.see ? diet.itemsForDay(userId, today) : [],
    activity.stepsForDay(userId, today),
  ]);

  const planDone = plan ? await activity.planDone(userId, plan.title, today) : false;

  res.json({
    today,
    coaching: { ...care, aiPlans: access.ai },
    plan: plan ? { ...plan, done: planDone } : null,
    stats,
    week: {
      start: weekStart,
      end: weekEnd,
      goal,
      daysTrained,
      done: daysTrained.length,
      percent: Math.min(100, Math.round((daysTrained.length / goal) * 100)),
    },
    categories,
    programs,
    classes: todaysClasses,
    settings,
    targets,
    diet: {
      total: dietToday.length,
      done: dietToday.filter((i) => i.done).length,
      next: dietToday.find((i) => !i.done) ?? null,
      // today's whole meal list, so the app can show and tick it without another request
      items: dietToday.map(({ id, mealSlot, title, details, calories, done }) => ({ id, mealSlot, title, details, calories, done })),
    },
    // what the server has for today (the phone's own count may be higher)
    steps: { value: stepsToday, goal: settings.stepGoal },
    water: { ...waterToday, goalMl: settings.waterGoalMl },
    meals: await mealViews(mealsToday, req),
    // Set while the plan is paused for illness, injury or a clinician's restriction.
    pause: await pauses.active(userId),
    // Has the optional daily check-in (sleep, energy, hunger, stress) been answered today?
    checkedInToday: (await weekly.checkins(userId, today, today)).length > 0,
  });
}

/** GET /workouts?category=strength&q=legs&programs=1 */
async function listWorkouts(req, res) {
  const search = text(req.query.q).slice(0, 60);
  const category = text(req.query.category).toLowerCase().slice(0, 40);
  res.json({
    workouts: await workouts.list({
      category: category || undefined,
      search: search || undefined,
      programsOnly: req.query.programs === '1',
    }),
  });
}

async function listCategories(req, res) {
  res.json({ categories: await workouts.categories() });
}

/**
 * POST /workout-logs — record a finished workout.
 *   From the catalog: { workoutId, startedAt, durationMin, day, avgHeartRate? }
 *   Anything else:    { title, calories?, startedAt, durationMin, day, avgHeartRate? }
 */
async function createLog(req, res) {
  const body = req.body ?? {};
  const durationMin = readInt(body.durationMin, 'durationMin', 1, 600);
  const day = readDay(body.day, 'day');

  const startedAt = new Date(typeof body.startedAt === 'string' ? body.startedAt : NaN);
  const startedMs = startedAt.getTime();
  if (Number.isNaN(startedMs) || startedMs > Date.now() + 5 * 60_000 || startedMs < Date.now() - 7 * DAY_MS)
    throw new HttpError(400, 'INVALID_START', 'The workout start time must be within the last 7 days.');
  // `day` is the phone's calendar day; it can only be a day either side of the UTC date.
  if (Math.abs(dayToMs(day) - dayToMs(startedAt.toISOString().slice(0, 10))) > DAY_MS)
    throw new HttpError(400, 'INVALID_DATE', '"day" does not match the workout start time.');

  const avgHeartRate = body.avgHeartRate == null ? null : readInt(body.avgHeartRate, 'avgHeartRate', 30, 230);

  let workoutId = null;
  let title;
  let calories;
  if (body.workoutId != null) {
    let workout = isUuid(body.workoutId) ? await workouts.findById(body.workoutId) : null;
    const personal = !workout && isUuid(body.workoutId) ? await coaching.findTraining(body.workoutId, req.user.id) : null;
    if (personal) workout = personal;
    if (!workout) throw new HttpError(404, 'WORKOUT_NOT_FOUND', 'Workout not found.');
    workoutId = personal ? null : workout.id;
    title = workout.title;
    // Worked out here, not sent by the app: the estimate for the part of the workout that was done.
    calories = Math.round((workout.kcal * durationMin) / workout.durationMin);
  } else {
    title = text(body.title);
    if (title.length < 1 || title.length > 80)
      throw new HttpError(400, 'INVALID_TITLE', 'Give the workout a name of up to 80 characters.');
    calories = body.calories == null ? 0 : readInt(body.calories, 'calories', 0, 5000);
  }

  const log = await logs.create({ userId: req.user.id, workoutId, title, startedAt, durationMin, calories, avgHeartRate, day });
  res.status(201).json({ log });
}

async function listLogs(req, res) {
  res.json({ logs: await logs.listRecent(req.user.id) });
}

/** GET /workout-logs/history?before=YYYY-MM-DD&limit=14: every day the member trained, newest first. */
async function logHistory(req, res) {
  const before = req.query.before ? readDay(req.query.before, 'before') : undefined;
  const limit = req.query.limit ? readInt(Number(req.query.limit), 'limit', 1, 30) : 14;
  const [page, summary] = await Promise.all([
    logs.history(req.user.id, { before, limit }),
    before ? Promise.resolve(null) : logs.lifetime(req.user.id), // totals only on the first page
  ]);
  res.json({ summary, ...page });
}

async function removeLog(req, res) {
  const removed = isUuid(req.params.id) && (await logs.remove(req.params.id, req.user.id));
  if (!removed) throw new HttpError(404, 'LOG_NOT_FOUND', 'Workout not found.');
  res.status(204).end();
}

/** A meal as the app sees it: the storage key is swapped for a short-lived link to the photo. */
async function withPhotoUrl({ photoKey, ...meal }) {
  return { ...meal, photoUrl: photoKey ? await storage.signDownload(photoKey) : null };
}

/**
 * Food names in the language of the person asking, including in the note the server wrote itself
 * ("Idli ×3, Sambar ×1"). A note the member typed stays as typed. What is saved does not change.
 */
async function inLanguage(meals, lang) {
  const ids = [...new Set(meals.flatMap((m) => (m.items ?? []).map((i) => i.foodId)).filter(Boolean))];
  if (lang === 'en' || !ids.length) return meals;
  const names = await foods.namesFor(ids);
  return meals.map((m) => {
    if (!m.items) return m;
    const items = m.items.map((i) => ({ ...i, name: names.get(i.foodId)?.[lang] || i.name }));
    return { ...m, items, note: m.note === nutrition.summary(m.items) ? nutrition.summary(items) : m.note };
  });
}

/** A list of meals as the person asking sees them. */
const mealViews = async (meals, req) => Promise.all((await inLanguage(meals, fromRequest(req))).map(withPhotoUrl));

module.exports = { home, listWorkouts, listCategories, createLog, listLogs, logHistory, removeLog, withPhotoUrl, mealViews };
