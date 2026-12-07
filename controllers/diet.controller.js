/** Diet plans: members read and tick them; dietitians write them. */
const coaching = require('../models/coaching.model');
const diet = require('../models/diet.model');
const profiles = require('../models/body-profile.model');
const members = require('../models/member.model');
const logs = require('../models/log.model');
const pauses = require('../models/health-pause.model');
const consents = require('../models/consent.model');
const lifecycle = require('../models/lifecycle.model');
const membershipModel = require('../models/membership.model');
const { record } = require('../middleware/audit');
const { withAge } = require('./profile.controller');
const { fromRequest } = require('../services/language');
const { HttpError } = require('../middleware/errors');
const notifyMember = require('../services/notify-member');
const aiPlanner = require('../services/ai-planner');
const planner = require('../models/ai-planner.model');
const targets = require('../models/targets.model');
const { isUuid, readDay, readInt, dayToMs, DAY_MS } = require('./validate');

const SLOTS = ['breakfast', 'lunch', 'snack', 'dinner', 'supplement'];
const MAX_ITEMS_PER_DAY = 30;
const MAX_DAYS_AWAY = 120;

/** Plans can be written for about four months either side of today. */
function readPlanDay(value, name = 'day') {
  const day = readDay(value, name);
  if (Math.abs(dayToMs(day) - Date.now()) > MAX_DAYS_AWAY * DAY_MS)
    throw new HttpError(400, 'INVALID_DATE', `"${name}" is too far from today.`);
  return day;
}

// ── Member ────────────────────────────────────────────────────────────────────────────────────

/** GET /diet?day=YYYY-MM-DD&weekStart=YYYY-MM-DD */
async function getMyDiet(req, res) {
  const day = readPlanDay(req.query.day);
  const weekStart = req.query.weekStart ? readPlanDay(req.query.weekStart, 'weekStart') : day;
  const care = await coaching.status(req.user.id);
  const access = await aiPlanner.planAccess(req.user.id, care);
  const [items, week, profile] = await Promise.all([
    access.see ? diet.itemsForDay(req.user.id, day) : [],
    access.see ? diet.weekSummary(req.user.id, weekStart) : [],
    profiles.get(req.user.id),
  ]);
  res.json({
    day,
    coaching: { ...care, aiPlans: access.ai },
    items,
    summary: { total: items.length, done: items.filter((i) => i.done).length },
    week,
    // Without consent a dietitian cannot see this member, so no plan will appear.
    sharing: profile?.shareWithDietitian ?? false,
  });
}

/**
 * GET /me/month?today=YYYY-MM-DD: the member's month at a glance: L5 Coach's targets and suggestions, and every
 * day of the month with its meals and workout (ticked or not). Without an AI month, the next 30 days.
 */
async function getMyMonth(req, res) {
  const today = req.query.today ? readPlanDay(req.query.today, 'today') : aiPlanner.localNow().day;
  const care = await coaching.status(req.user.id);
  const access = await aiPlanner.planAccess(req.user.id, care);
  const [cycle, goal] = await Promise.all([access.ai ? planner.cycle(req.user.id) : null, targets.effective(req.user.id)]);
  const month = cycle?.startsOn && cycle.endsOn >= today ? cycle : null;
  const from = month && month.startsOn < today ? month.startsOn : today;
  const to = month ? month.endsOn : aiPlanner.addDays(today, aiPlanner.CYCLE_DAYS - 1);
  const [items, workouts] = access.see
    ? await Promise.all([diet.itemsForRange(req.user.id, from, to), coaching.trainingForRange(req.user.id, from, to)])
    : [[], []];
  const days = new Map();
  for (let d = from; d <= to; d = aiPlanner.addDays(d, 1)) days.set(d, { day: d, meals: [], workout: null, kcal: 0 });
  for (const i of items) {
    const day = days.get(i.day);
    if (!day) continue;
    day.meals.push({ id: i.id, mealSlot: i.mealSlot, title: i.title, details: i.details, calories: i.calories, done: i.done });
    day.kcal += i.calories ?? 0;
  }
  for (const w of workouts) {
    const day = days.get(w.day);
    if (day) day.workout = { id: w.id, title: w.title, durationMin: w.durationMin, kcal: w.kcal, instructions: w.instructions, coach: w.coach, done: w.done };
  }
  const { prescribed, byCoach, ...numbers } = goal;
  res.json({
    today,
    coaching: { ...care, aiPlans: access.ai },
    month: month ? { startsOn: month.startsOn, endsOn: month.endsOn, summary: month.summary, advice: month.advice ?? [] } : null,
    // Calories and protein as the month was planned (never under the safe floor), else the saved ones.
    targets: {
      ...numbers,
      calories: month?.targets?.calories ?? numbers.calories,
      proteinG: month?.targets?.proteinG ?? numbers.proteinG,
      sleepHours: numbers.sleepHours ?? month?.targets?.sleepHours ?? null,
      prescribed,
      byCoach,
    },
    days: access.see ? [...days.values()] : [],
  });
}

async function setItemDone(req, res, done) {
  if (!(await aiPlanner.planAccess(req.user.id, await coaching.status(req.user.id))).see)
    throw new HttpError(403, 'ACCEPTANCE_REQUIRED', 'Your dietitian must accept you before you can use this plan.');
  if (!isUuid(req.params.id) || !(await diet.setDone(req.params.id, req.user.id, done)))
    throw new HttpError(404, 'ITEM_NOT_FOUND', 'That item was not found.');
  res.json({ id: req.params.id, done });
}
/** PUT / DELETE /me/training/:id/done: the day's planned workout, ticked as done or not. */
async function setTrainingDone(req, res, done) {
  if (!(await aiPlanner.planAccess(req.user.id, await coaching.status(req.user.id))).see)
    throw new HttpError(403, 'ACCEPTANCE_REQUIRED', 'Your dietitian must accept you before you can use this plan.');
  const out = isUuid(req.params.id) ? await coaching.setTrainingDone(req.params.id, req.user.id, done) : null;
  if (!out) throw new HttpError(404, 'ITEM_NOT_FOUND', 'That item was not found.');
  res.json({ id: req.params.id, day: out.day, done });
}
const markTrainingDone = (req, res) => setTrainingDone(req, res, true);
const markTrainingUndone = (req, res) => setTrainingDone(req, res, false);
const markDone = (req, res) => setItemDone(req, res, true);
const markUndone = (req, res) => setItemDone(req, res, false);

// ── Dietitian ─────────────────────────────────────────────────────────────────────────────────

/**
 * Can this staff member work with this member? A dietitian: only members assigned to them.
 * The admin: any member. Either way the member must have finished setup AND agreed to share.
 */
async function canManage(req, memberId) {
  if (typeof memberId !== 'string' || !memberId || memberId.length > 128) return null;
  const profile = await profiles.get(memberId);
  if (!profile || !profile.shareWithDietitian) return null;
  if ((await coaching.status(memberId)).status !== 'accepted') return null;
  if (req.staff.role === 'dietitian' && !(await members.isAssigned(memberId, req.user.id))) return null;
  return profile;
}

/** A client of the person asking. Anyone else is "not found" (we do not reveal who exists). */
async function requireClient(req) {
  const profile = await canManage(req, req.params.id);
  if (!profile) throw new HttpError(404, 'CLIENT_NOT_FOUND', 'Client not found.');
  return { id: req.params.id, profile };
}

/** GET /dietitian/clients?q= */
async function listClients(req, res) {
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 60) : '';
  res.json({
    requests: req.staff.role === 'dietitian' ? await coaching.requests(req.user.id) : [],
    clients: await members.listClients({
      search: q || undefined,
      dietitianId: req.staff.role === 'dietitian' ? req.user.id : undefined,
    }),
  });
}

/** A member who took back their consent for health data: staff see no medical notes or screening answers. */
function withoutHealthDetails(profile) {
  return {
    ...profile, medicalNotes: null, takesMedication: null, pregnancyStatus: null, hasInjury: null, injuryNotes: null,
    hasRestriction: null, restrictionNotes: null, reviewReasons: [],
  };
}

/** The language the member chose and their time zone, so a dietitian knows what to write in and when to call. */
async function languageOf(id) {
  const { rows } = await require('../services/db').query('select language, time_zone as "timeZone" from members where user_id = $1', [id]);
  return rows[0] ?? { language: null, timeZone: null };
}

/** GET /dietitian/clients/:id */
async function clientDetail(req, res) {
  const { id, profile } = await requireClient(req);
  const [care, who, history, adherence, history14, pause, healthWithheld, stage, membership] = await Promise.all([
    coaching.status(id),
    members.get(id),
    profiles.weightHistory(id),
    diet.adherence(id),
    logs.history(id, { limit: 7 }),
    pauses.active(id),
    consents.isWithdrawn(id, 'health_data'),
    lifecycle.get(id),
    membershipModel.forMember(id),
  ]);
  res.json({
    pause,
    // Plan name and dates only: what the dietitian needs to talk about renewing, never the price.
    membership: { current: membership.current && { planName: membership.current.planName, endsOn: membership.current.endsOn, daysLeft: membership.current.daysLeft, cancelRequested: !!membership.current.cancelRequestedAt }, next: membership.next && { planName: membership.next.planName, startsOn: membership.next.startsOn } },
    lifecycle: stage,
    healthWithheld,
    client: who ? { id, name: who.name, email: who.email, image: who.image, dietitianName: care.dietitianName, ...(await languageOf(id)) } : { id },
    profile: healthWithheld ? withoutHealthDetails(withAge(profile)) : withAge(profile, fromRequest(req)),
    weightHistory: history,
    adherence,
    recentWorkouts: history14.days,
  });
}

/** GET /dietitian/clients/:id/plan?day=&weekStart= */
async function clientPlan(req, res) {
  const { id } = await requireClient(req);
  const day = readPlanDay(req.query.day);
  const weekStart = req.query.weekStart ? readPlanDay(req.query.weekStart, 'weekStart') : day;
  const [items, week] = await Promise.all([diet.itemsForDay(id, day), diet.weekSummary(id, weekStart)]);
  res.json({ day, items, week });
}

/** POST /dietitian/clients/:id/plan { day, mealSlot, title, details?, calories? } */
async function addItem(req, res) {
  const { id } = await requireClient(req);
  const b = req.body ?? {};
  const day = readPlanDay(b.day);
  if (!SLOTS.includes(b.mealSlot)) throw new HttpError(400, 'INVALID_MEAL_SLOT', 'Choose a meal slot.');
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (title.length < 1 || title.length > 100) throw new HttpError(400, 'INVALID_TITLE', 'Give the item a title of up to 100 characters.');
  const details = typeof b.details === 'string' && b.details.trim() ? b.details.trim() : null;
  if (details && details.length > 300) throw new HttpError(400, 'TEXT_TOO_LONG', 'Keep the details under 300 characters.');
  const calories = b.calories == null || b.calories === '' ? null : readInt(b.calories, 'calories', 0, 3000);
  if ((await diet.countForDay(id, day)) >= MAX_ITEMS_PER_DAY)
    throw new HttpError(409, 'DAY_FULL', `A day can have at most ${MAX_ITEMS_PER_DAY} items.`);

  const itemId = await diet.createItem({ memberId: id, day, mealSlot: b.mealSlot, title, details, calories, createdBy: req.user.id });
  notifyMember.dietUpdated(id, { id: req.user.id, name: req.user.name });
  res.status(201).json({ item: (await diet.itemsForDay(id, day)).find((i) => i.id === itemId) });
}

/** DELETE /dietitian/plan-items/:id */
async function removeItem(req, res) {
  const item = isUuid(req.params.id) ? await diet.findItem(req.params.id) : null;
  if (!item || !(await canManage(req, item.memberId))) throw new HttpError(404, 'ITEM_NOT_FOUND', 'That item was not found.');
  await diet.removeItem(item.id);
  res.status(204).end();
}

/** POST /dietitian/clients/:id/plan/copy { from, to } */
async function copyDay(req, res) {
  const { id } = await requireClient(req);
  const from = readPlanDay(req.body?.from, 'from');
  const to = readPlanDay(req.body?.to, 'to');
  if (from === to) throw new HttpError(400, 'SAME_DAY', 'Choose two different days.');
  const [source, target] = await Promise.all([diet.countForDay(id, from), diet.countForDay(id, to)]);
  if (!source) throw new HttpError(409, 'NOTHING_TO_COPY', 'The day you are copying from has no items.');
  if (source + target > MAX_ITEMS_PER_DAY) throw new HttpError(409, 'DAY_FULL', `A day can have at most ${MAX_ITEMS_PER_DAY} items.`);
  const copied = await diet.copyDay({ memberId: id, from, to, createdBy: req.user.id });
  notifyMember.dietUpdated(id, { id: req.user.id, name: req.user.name });
  res.status(201).json({ copied, items: await diet.itemsForDay(id, to) });
}


/** Only a dietitian can personally accept a request. Admin assignment stays pending. */
async function acceptClient(req, res) {
  if (req.staff.role !== 'dietitian') throw new HttpError(403, 'FORBIDDEN', 'A dietitian must accept this client.');
  const id = req.params.id;
  if (!id || id.length > 128 || !(await coaching.accept(id, req.user.id)))
    throw new HttpError(409, 'CLIENT_UNAVAILABLE', 'This request is no longer available. Refresh your client list.');
  res.json({ accepted: true });
}

async function getTraining(req, res) {
  const { id } = await requireClient(req);
  const day = readPlanDay(req.query.day);
  res.json({ day, plan: await coaching.trainingFor(id, day) });
}

async function saveTraining(req, res) {
  const { id } = await requireClient(req);
  const b = req.body ?? {};
  const day = readPlanDay(b.day);
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  const instructions = typeof b.instructions === 'string' ? b.instructions.trim() : '';
  if (!title || title.length > 80) throw new HttpError(400, 'INVALID_TITLE', 'Enter a workout title of up to 80 characters.');
  if (!instructions || instructions.length > 4000) throw new HttpError(400, 'INVALID_INSTRUCTIONS', 'Add exercises, sets, reps and notes (up to 4000 characters).');
  const durationMin = readInt(b.durationMin, 'durationMin', 1, 600);
  const kcal = b.kcal == null ? 0 : readInt(b.kcal, 'kcal', 0, 5000);
  const plan = await coaching.saveTraining({ memberId: id, day, title, instructions, durationMin, kcal, createdBy: req.user.id });
  notifyMember.trainingUpdated(id, { id: req.user.id, name: req.user.name }, title);
  res.json({ day, plan });
}

async function removeTraining(req, res) {
  const { id } = await requireClient(req);
  await coaching.removeTraining(id, readPlanDay(req.query.day));
  res.status(204).end();
}

// ── One plan for many clients and days ────────────────────────────────────────────────────────

const BULK_MAX_CLIENTS = 100;
const BULK_MAX_DAYS = 31;
const BULK_MAX_MEALS = 12;
/** Clients × days × (meals + workout): enough for a month of a full diet for a dozen clients, and no more. */
const BULK_MAX_WORK = 1500;

/** One meal, checked the same way as when it is added by hand. */
function readMeal(m, at) {
  if (!SLOTS.includes(m?.mealSlot)) throw new HttpError(400, 'INVALID_MEAL_SLOT', `Meal ${at}: choose a meal slot.`);
  const title = typeof m.title === 'string' ? m.title.trim() : '';
  if (title.length < 1 || title.length > 100) throw new HttpError(400, 'INVALID_TITLE', `Meal ${at}: give it a title of up to 100 characters.`);
  const details = typeof m.details === 'string' && m.details.trim() ? m.details.trim() : null;
  if (details && details.length > 300) throw new HttpError(400, 'TEXT_TOO_LONG', `Meal ${at}: keep the details under 300 characters.`);
  const calories = m.calories == null || m.calories === '' ? null : readInt(m.calories, 'calories', 0, 3000);
  return { mealSlot: m.mealSlot, title, details, calories };
}

/** One workout, checked the same way as when it is saved by hand. */
function readWorkout(w) {
  const title = typeof w?.title === 'string' ? w.title.trim() : '';
  const instructions = typeof w?.instructions === 'string' ? w.instructions.trim() : '';
  if (!title || title.length > 80) throw new HttpError(400, 'INVALID_TITLE', 'Enter a workout title of up to 80 characters.');
  if (!instructions || instructions.length > 4000) throw new HttpError(400, 'INVALID_INSTRUCTIONS', 'Add exercises, sets, reps and notes (up to 4000 characters).');
  return { title, instructions, durationMin: readInt(w.durationMin, 'durationMin', 1, 600), kcal: w.kcal == null ? 0 : readInt(w.kcal, 'kcal', 0, 5000) };
}

/**
 * POST /dietitian/plans/bulk { clientIds, days, meals?, workout? }
 * Gives the same meals and/or workout to every listed client on every listed day. Each client is handled
 * on its own and a day that is already full is skipped for that client only, so one problem never stops the
 * rest. Answers with one line per client. A client gets one notification, not one per item.
 */
async function bulkPlan(req, res) {
  const b = req.body ?? {};
  const ids = [...new Set(Array.isArray(b.clientIds) ? b.clientIds.filter((x) => typeof x === 'string' && x) : [])];
  if (ids.length < 1 || ids.length > BULK_MAX_CLIENTS) throw new HttpError(400, 'INVALID_CLIENTS', `Choose 1 to ${BULK_MAX_CLIENTS} clients.`);
  const days = [...new Set((Array.isArray(b.days) ? b.days : []).map((d) => readPlanDay(d, 'day')))].sort();
  if (days.length < 1 || days.length > BULK_MAX_DAYS) throw new HttpError(400, 'INVALID_DAYS', `Choose 1 to ${BULK_MAX_DAYS} days.`);
  const meals = (Array.isArray(b.meals) ? b.meals : []).map((m, i) => readMeal(m, i + 1));
  if (meals.length > BULK_MAX_MEALS) throw new HttpError(400, 'TOO_MANY_MEALS', `Add up to ${BULK_MAX_MEALS} meals at a time.`);
  const workout = b.workout ? readWorkout(b.workout) : null;
  if (!meals.length && !workout) throw new HttpError(400, 'NOTHING_TO_ADD', 'Add at least one meal or a workout.');
  if (ids.length * days.length * (meals.length + (workout ? 1 : 0)) > BULK_MAX_WORK)
    throw new HttpError(400, 'TOO_MUCH', 'That is too much for one go. Use fewer clients, days or meals.');

  const by = { id: req.user.id, name: req.user.name };
  const results = [];
  for (const id of ids) {
    const line = { clientId: id, ok: true, meals: 0, workouts: 0, skipped: [] };
    try {
      if (!(await canManage(req, id))) {
        results.push({ ...line, ok: false, error: 'Not one of your clients.' });
        continue;
      }
      for (const day of days) {
        if (meals.length) {
          if ((await diet.countForDay(id, day)) + meals.length > MAX_ITEMS_PER_DAY) {
            line.skipped.push({ day, reason: `That day already has too many items (the limit is ${MAX_ITEMS_PER_DAY}).` });
          } else {
            for (const m of meals) await diet.createItem({ memberId: id, day, ...m, createdBy: req.user.id });
            line.meals += meals.length;
          }
        }
        if (workout) {
          await coaching.saveTraining({ memberId: id, day, ...workout, createdBy: req.user.id });
          line.workouts += 1;
        }
      }
      if (line.meals || line.workouts) record(req, id, 'POST bulk-plan', { always: true });
      if (line.meals) notifyMember.dietUpdated(id, by);
      if (line.workouts) notifyMember.trainingUpdated(id, by, workout.title);
      // Nothing at all was added: say so rather than pretend it worked.
      if (!line.meals && !line.workouts) line.ok = false;
    } catch (err) {
      console.error('[plans] bulk plan failed for one client:', err.message);
      line.ok = false;
      line.error = 'Something went wrong for this client.';
    }
    results.push(line);
  }
  res.json({ results });
}

module.exports = {
  getMyMonth, readMeal, readWorkout, bulkPlan, canManage, requireClient, acceptClient, getTraining, saveTraining, removeTraining, getMyDiet, markDone, markUndone, markTrainingDone, markTrainingUndone, listClients, clientDetail, clientPlan, addItem, removeItem, copyDay };
