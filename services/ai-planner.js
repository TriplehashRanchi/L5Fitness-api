/**
 * L5 Coach writes members' plans a month at a time, to spend as few AI tokens as possible.
 *
 * One AI call per member writes a week in full (7 meal days, a weekly workout split) and how to progress the
 * workouts over 4 weeks; the server lays that over the next 30 days. The plan is written again ONLY when:
 *   - a member gets AI plans for the first time (a new member, once their profile is done),
 *   - something it was made from changes for that member (goal, body, weight by 1 kg or more, food type,
 *     allergies, fasting, shifts, health answers, targets, a pause, language, a lasting problem they told
 *     L5 Coach) — noticed by comparing a fingerprint every 10 minutes, which costs no tokens, and acted on
 *     10 minutes after the change is first noticed so a burst of edits costs one call,
 *   - the month is about to run out (2 days before its last day).
 * Nothing is rewritten on a schedule otherwise. A member can still ask L5 Coach in chat to re-plan today
 * ("I have fever", "only 20 minutes today"); that rewrites today only.
 *
 * Each plan is written for that person: their goal, body, food habits, allergies, fasting, shift work, health
 * screening (pregnancy, injury, medication, a clinician's restriction), their latest readings (blood
 * pressure, sugar, HbA1c, cholesterol), problems they told L5 Coach, a paused plan, how they sleep and feel,
 * and how the last week went. A day someone else planned (a dietitian) is left alone. Plans are written by
 * 'l5-coach' and a dietitian can change or delete them in the console like any other.
 */

const crypto = require('node:crypto');
const coach = require('./ai-coach');
const notifyMember = require('./notify-member');
const { history } = require('./coach-tools');
const planner = require('../models/ai-planner.model');
const profiles = require('../models/body-profile.model');
const targets = require('../models/targets.model');
const pauses = require('../models/health-pause.model');
const consents = require('../models/consent.model');
const foods = require('../models/food.model');
const diet = require('../models/diet.model');
const measurements = require('../models/measurement.model');
const coaching = require('../models/coaching.model');
const wellbeing = require('./wellbeing');
const { NAMES } = require('./language');

const AUTHOR = 'l5-coach';
const MODEL = process.env.AI_PLANNER_MODEL?.trim() || coach.MODEL;
const DEFAULT_ZONE = process.env.GYM_TIME_ZONE?.trim() || 'Asia/Kolkata';
const EVERY_MS = 10 * 60_000;
const SETTLE_MS = 10 * 60_000;   // wait this long after a change is noticed, so several edits cost one AI call
const CYCLE_DAYS = 30;
const ROLLOVER_DAYS = 2;         // write the next month this many days before the current one ends
const WEIGHT_STEP_KG = 1;        // a smaller change in weight does not rewrite the month
const MAX_REPLANS = 3;
const SLOTS = ['breakfast', 'lunch', 'snack', 'dinner'];

// ── Who gets AI plans ─────────────────────────────────────────────────────────────────────────

/**
 * Are AI plans on for this member under these settings? { on, reason } — the reason is for the console.
 * `member` comes from the planner model (hasDietitian, aiOff, membershipPlanId).
 */
function aiPlansFor(member, settings) {
  if (!member) return { on: false, reason: 'Not a member' };
  if (settings.mode === 'dietitian') return { on: false, reason: 'Dietitians write plans (AI planner is off)' };
  if (settings.mode === 'ai_unassigned' && member.hasDietitian) return { on: false, reason: 'Has a dietitian, who writes the plan' };
  if (member.aiOff) return { on: false, reason: 'AI plans switched off for this member' };
  if (settings.audience === 'plans' && !(settings.planIds ?? []).includes(member.membershipPlanId)) return { on: false, reason: 'Not on a membership plan that includes AI plans' };
  return { on: true, reason: null };
}

/** Does this member get AI plans right now? Never throws (false on any doubt). */
async function isOn(memberId) {
  try {
    const [settings, member] = await Promise.all([planner.settings(), planner.member(memberId)]);
    return aiPlansFor(member, settings).on;
  } catch (err) {
    console.warn('[ai-planner] could not check settings:', err.message);
    return false;
  }
}

/**
 * Can the member see and tick a day plan? With an accepted dietitian, as before; or when L5 Coach plans for
 * them. `care` is coaching.status(). Returns { see, ai } (ai: L5 Coach writes their plans).
 */
async function planAccess(memberId, care) {
  const ai = await isOn(memberId);
  return { see: care?.status === 'accepted' || ai, ai };
}

// ── Time ──────────────────────────────────────────────────────────────────────────────────────

/** The member's own date (YYYY-MM-DD) and hour now. An unknown zone falls back to the gym's. */
function localNow(timeZone, now = new Date()) {
  const read = (zone) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((p) => [p.type, p.value]));
    return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
  };
  try {
    return read(timeZone || DEFAULT_ZONE);
  } catch {
    return read(DEFAULT_ZONE);
  }
}

const weekday = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
const dateText = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** YYYY-MM-DD plus n days. */
function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

// ── What the planner knows about the person ──────────────────────────────────────────────────

const LABEL = {
  goal: { lose: 'lose weight (fat loss)', maintain: 'stay at their weight, get fitter', gain: 'gain weight (muscle)' },
  activity: { sedentary: 'mostly sitting', light: 'lightly active', moderate: 'moderately active', active: 'very active', very_active: 'athlete level' },
  diet: { vegetarian: 'VEGETARIAN (no meat, fish or egg)', non_vegetarian: 'non-vegetarian', eggetarian: 'eggetarian (vegetarian plus eggs; no meat or fish)', vegan: 'VEGAN (no meat, fish, egg, milk, curd, paneer, ghee or honey)' },
  fasting: { none: null, ekadashi: 'keeps Ekadashi fasts', ramadan: 'keeps Ramadan fasts', weekly: 'keeps a weekly fast day', intermittent: 'does intermittent fasting', other: 'keeps fasts sometimes' },
};

function ageOn(birthDate, day) {
  if (!birthDate) return null;
  const [y, m, d] = birthDate.split('-').map(Number);
  const [ty, tm, td] = day.split('-').map(Number);
  const age = ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
  return age > 0 && age < 120 ? age : null;
}

const FACTOR = { sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, very_active: 1.9 };
const UNWELL = /fever|bukhar|bukhaar|ill\b|sick|flu|infection|vomit|diarr|loose motion|unwell|bimar|beemar|tabiyat|tabiyet|covid|dengue|malaria|typhoid/i;

/**
 * Today's calorie and protein target, worked out here rather than by the model (gpt-4o does not do this maths
 * reliably). The dietitian's targets win; otherwise Mifflin-St Jeor x activity, then the goal. Unwell, paused,
 * pregnant or breastfeeding: no deficit. Returns { kcal, protein, why } or null when the body data is missing.
 */
function dayTargets(p, goal, { age, paused = false, reason = null } = {}) {
  const unwell = paused || (reason && UNWELL.test(reason));
  let maintenance = null;
  if (p.weightKg && p.heightCm && age) {
    const base = 10 * p.weightKg + 6.25 * p.heightCm - 5 * age + (p.sex === 'male' ? 5 : p.sex === 'female' ? -161 : -78);
    maintenance = base * (FACTOR[p.activityLevel] ?? 1.375);
  }
  let kcal = goal.calories ?? null;
  let why = goal.calories ? 'their dietitian\'s target' : null;
  if (!kcal && maintenance) {
    kcal = maintenance + (p.goal === 'lose' ? -450 : p.goal === 'gain' ? 300 : 0);
    why = `about ${Math.round(maintenance / 10) * 10} kcal to maintain, ${p.goal === 'lose' ? 'minus about 450 to lose fat' : p.goal === 'gain' ? 'plus about 300 to gain' : 'kept level'}`;
  }
  if (!kcal) return null;
  const floor = p.sex === 'male' ? 1500 : 1200;
  if (unwell || p.pregnancyStatus === 'pregnant' || p.pregnancyStatus === 'breastfeeding') {
    const keep = (maintenance ?? kcal) + (p.pregnancyStatus === 'pregnant' ? 300 : p.pregnancyStatus === 'breastfeeding' ? 450 : 0);
    kcal = Math.max(kcal, keep * (unwell && !p.pregnancyStatus ? 0.9 : 1));
    why = unwell ? 'no deficit while unwell or paused (appetite may be low: smaller, frequent meals)' : p.pregnancyStatus === 'pregnant' ? 'no deficit in pregnancy' : 'extra for breastfeeding';
  }
  kcal = Math.round(Math.max(kcal, floor) / 10) * 10;
  const protein = goal.proteinG ?? (p.weightKg ? Math.round(p.weightKg * (p.goal === 'maintain' ? 1.2 : 1.6)) : null);
  return { kcal, protein, why };
}

/** What the plan is made from, in one load: the profile, targets, a pause, and whether health data is withheld. */
async function load(memberId, today = localNow().day) {
  const [profile, goal, pause, healthWithheld, lasting, hard] = await Promise.all([
    profiles.get(memberId),
    // The dietitian's and member's own targets only: L5 Coach's own numbers must not feed back into the fingerprint.
    targets.effective(memberId, { ai: false }),
    pauses.active(memberId),
    consents.isWithdrawn(memberId, 'health_data'),
    planner.notes(memberId),
    wellbeing.hardDays(memberId, today).catch(() => 0),
  ]);
  return { p: profile ?? {}, goal, pause, healthWithheld, lasting, hardDays: hard };
}

/**
 * A low patch from their own check-ins: 3 or more hard days in the last 7 starts it, and it lasts until
 * they are down to 1 (so a day up and down does not rewrite the month back and forth).
 */
const strained = (hardDays, before) => (before ? hardDays > 1 : hardDays >= 3);

/**
 * Everything that decides the month, as plain values (weight is compared on its own, by WEIGHT_STEP_KG).
 * When any of it changes, the month is written again. Health answers count only while the member shares them.
 */
function planInputs(member, { p, goal, pause, healthWithheld, lasting, hardDays = 0 }, previous = null) {
  return {
    goal: p.goal ?? null, sex: p.sex ?? null, birthDate: p.birthDate ?? null, heightCm: p.heightCm ?? null,
    targetWeightKg: p.targetWeightKg ?? null, activity: p.activityLevel ?? null, food: p.dietType ?? null,
    allergies: p.allergies?.trim() || null, fasting: p.fasting ?? null, shifts: !!p.shiftWork,
    // Only there once answered, so months written before these were asked keep their fingerprint.
    ...(p.goesToGym != null ? { gym: p.goesToGym } : {}),
    ...(p.city || p.state ? { place: [p.city, p.state].filter(Boolean).join(', ') } : {}),
    health: healthWithheld ? null : {
      notes: p.medicalNotes?.trim() || null, medication: !!p.takesMedication, pregnancy: p.pregnancyStatus ?? null,
      injury: p.hasInjury ? p.injuryNotes?.trim() || true : false, restriction: p.hasRestriction ? p.restrictionNotes?.trim() || true : false,
    },
    targets: { calories: goal.calories ?? null, protein: goal.proteinG ?? null, workouts: goal.weeklyWorkouts ?? null },
    paused: pause ? pause.reason : null,
    language: member.language ?? 'en',
    problems: lasting[0]?.day ? `${lasting.length}:${lasting[0].day}:${lasting[0].note.slice(0, 40)}` : null,
    // Only there while it is true, so months written before this existed keep their fingerprint.
    ...(strained(hardDays, !!previous?.strained) ? { strained: true } : {}),
  };
}

const fingerprint = (inputs) => crypto.createHash('sha1').update(JSON.stringify(inputs)).digest('hex');

const CHANGE_NAMES = {
  goal: 'goal', sex: 'sex', birthDate: 'birth date', heightCm: 'height', targetWeightKg: 'target weight', activity: 'activity level',
  food: 'food type', allergies: 'allergies', fasting: 'fasting', shifts: 'shift work', health: 'health answers', targets: 'targets',
  paused: 'paused plan', language: 'language', problems: 'told L5 Coach about a problem', strained: 'check-ins', gym: 'gym or home', place: 'city',
};

/** What changed between two sets of inputs, in a few words for the console ("goal, allergies changed"). */
function whatChanged(before = {}, after = {}) {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])].filter((k) => JSON.stringify(before?.[k] ?? null) !== JSON.stringify(after[k] ?? null));
  if (keys.includes('paused')) return after.paused ? `Plan paused (${after.paused})` : 'Pause ended';
  if (keys.includes('problems') && keys.length === 1) return 'Told L5 Coach about a lasting problem';
  if (keys.includes('strained') && keys.length === 1) return after.strained ? 'Hard days in their check-ins: lighter plan' : 'Feeling better in their check-ins';
  return keys.length ? `${keys.map((k) => CHANGE_NAMES[k] ?? k).join(', ')} changed` : null;
}

const READING = {
  bp: (r) => `blood pressure ${r.value}/${r.value2} mmHg`,
  glucose: (r) => `blood sugar ${r.value} mg/dL${r.context ? ` (${r.context.replace('_', ' ')})` : ''}`,
  hba1c: (r) => `HbA1c ${r.value}%`,
  ldl: (r) => `LDL ${r.value} mg/dL`,
  hdl: (r) => `HDL ${r.value} mg/dL`,
  triglycerides: (r) => `triglycerides ${r.value} mg/dL`,
  total_cholesterol: (r) => `total cholesterol ${r.value} mg/dL`,
  waist_cm: (r) => `waist ${r.value} cm`,
};

/** The member's newest reading of each kind from the last 6 months, as one line (or null). */
async function readings(memberId, day, healthWithheld) {
  const rows = await measurements.list(memberId, { sinceDay: addDays(day, -180), untilDay: day, limit: 60, withClinical: !healthWithheld }).catch(() => []);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (seen.has(r.kind) || !READING[r.kind]) continue;
    seen.add(r.kind);
    out.push(`${READING[r.kind](r)} on ${r.day}`);
  }
  return out.length ? out.join('; ') : null;
}

/** Where the workouts happen, by their answer to "Do you go to a gym?". */
const TRAINS = {
  home: 'AT HOME. They do not go to a gym. Use only bodyweight and household things (a chair, a wall, stairs, a towel, water bottles or a loaded backpack as weights), plus walking or jogging. No barbell, dumbbells, kettlebell, cable, machine, treadmill or gym bike, not even as an option.',
  gym: 'AT A GYM. Build the sessions around its equipment: machines, dumbbells, barbell, cables, treadmill or cycle. Not a home bodyweight routine.',
  unknown: 'not said. Plan for a gym, and after each exercise that needs equipment give a home option.',
};

const GYM_KIT = /\b(barbells?|dumb-?bells?|kettlebells?|cable|machine|treadmill|elliptical|cross[- ]?trainer|leg press|pull[- ]?downs?|pec deck|bench press|squat rack|exercise bike|stationary bike)\b/i;
/** A workout for someone who trains at home that still asks for gym equipment (by its usual English names). */
const needsGym = (workout) => !!workout && GYM_KIT.test(`${workout.title}\n${workout.instructions}`);
const HOME_FIX = 'Your last answer used gym equipment, but they train AT HOME. Write it again with bodyweight and household things only, and do not name any gym equipment.';

/** The lines about the person that every plan needs (a day or a month). Missing things are left out. */
function aboutLines(member, day, { p, goal, pause, healthWithheld, lasting, hardDays = 0, strainedNow = false }, { age, reading, trend, told, skipDaily = false }) {
  const lines = [`Write the plan in: ${NAMES[member.language] ?? NAMES.en}`];
  const body = [age ? `${age} years old` : null, p.sex && p.sex !== 'other' ? p.sex : null, p.heightCm ? `${p.heightCm} cm` : null, p.weightKg ? `${p.weightKg} kg` : null].filter(Boolean);
  if (body.length) lines.push(`Body: ${body.join(', ')}`);
  if (p.goal) lines.push(`Goal: ${LABEL.goal[p.goal] ?? p.goal}${p.targetWeightKg ? `, target ${p.targetWeightKg} kg` : ''}${p.startWeightKg ? ` (started at ${p.startWeightKg} kg)` : ''}`);
  if (p.activityLevel) lines.push(`Daily life: ${LABEL.activity[p.activityLevel] ?? p.activityLevel}`);
  lines.push(`Food: ${LABEL.diet[p.dietType] ?? 'no preference given (assume vegetarian-friendly Indian home food, eggs fine)'}`);
  lines.push(`ALLERGIES (never include): ${p.allergies?.trim() || 'none given'}`);
  if (LABEL.fasting[p.fasting]) lines.push(`Fasting: ${LABEL.fasting[p.fasting]}. On their fast days plan fasting-friendly food (e.g. sabudana, fruit, makhana, milk, potato, kuttu) and no hard training.`);
  if (p.city || p.state) lines.push(`Lives in ${[p.city, p.state].filter(Boolean).join(', ')}, India: prefer that region's everyday dishes and foods easy to buy there.`);
  lines.push(`WHERE THEY TRAIN: ${p.goesToGym === false ? TRAINS.home : p.goesToGym === true ? TRAINS.gym : TRAINS.unknown}`);
  if (p.shiftWork) lines.push('Works shifts / nights: keep meals simple to carry and time them by when they are awake, not by the clock.');

  if (!healthWithheld) {
    const health = [
      p.medicalNotes?.trim() ? `their notes: "${p.medicalNotes.trim()}"` : null,
      p.takesMedication ? 'takes regular medication' : null,
      p.pregnancyStatus === 'pregnant' ? 'IS PREGNANT' : null,
      p.pregnancyStatus === 'breastfeeding' ? 'IS BREASTFEEDING' : null,
      p.hasInjury ? `HAS AN INJURY${p.injuryNotes ? ` (${p.injuryNotes})` : ''}` : null,
      p.hasRestriction ? `HAS A DOCTOR'S RESTRICTION${p.restrictionNotes ? ` (${p.restrictionNotes})` : ''}` : null,
    ].filter(Boolean);
    lines.push(`Health: ${health.length ? health.join('; ') : 'nothing reported'}`);
  }
  if (reading) lines.push(`Latest readings (plan around anything out of the normal range, e.g. high sugar or BP or cholesterol): ${reading}`);
  if (lasting.length) lines.push(`PROBLEMS THEY TOLD L5 COACH (lasting, keep in mind): ${lasting.map((n) => `${n.day}: "${n.note}"`).join('; ')}`);
  if (told.length) lines.push(`Past days they asked L5 Coach to change their plan (already handled on those days; NOT ongoing unless listed under PROBLEMS or the plan is paused): ${told.map((r) => `${r.day}: "${r.reason}"`).join('; ')}`);
  if (strainedNow) lines.push(`LOW PATCH: ${hardDays} hard days in their last 7 check-ins (very short sleep, no energy, very stressed or heavy drinking). Until they recover: moderate training only (fewer sets, no max efforts, more walking and mobility), regular simple meals, early light dinner, plenty of water, no alcohol suggestions.`);
  if (pause) lines.push(`PLAN PAUSED by their gym because of ${pause.reason === 'clinician' ? "a clinician's advice" : pause.reason}${pause.note ? ` (${pause.note})` : ''}. RECOVERY: no training (workout null, or only gentle breathing/stretching if clearly safe), easy-to-digest food at maintenance calories, plenty of fluids.`);

  const daily = [goal.calories ? `${goal.calories} kcal` : null, goal.proteinG ? `${goal.proteinG} g protein` : null, goal.waterMl ? `${goal.waterMl} ml water` : null, goal.steps ? `${goal.steps} steps` : null, goal.weeklyWorkouts ? `${goal.weeklyWorkouts} workouts a week` : null].filter(Boolean);
  if (!skipDaily) lines.push(daily.length ? `Daily targets (from their dietitian or settings): ${daily.join(', ')}` : 'Daily targets: none set. Work out sensible ones from their body and goal.');
  if (trend) lines.push(`Check-ins, last 2 weeks (${trend.days} days, averages): ${[trend.sleepHours != null ? `sleep ${trend.sleepHours} h` : null, trend.sleepQuality ? `sleep quality ${trend.sleepQuality}/5` : null, trend.energy ? `energy ${trend.energy}/5` : null, trend.hunger ? `hunger ${trend.hunger}/5 (high: more protein and fibre, filling foods)` : null, trend.stress ? `stress ${trend.stress}/5` : null, trend.drinkDays ? `alcohol on ${trend.drinkDays} days (${trend.drinks} drinks)` : null].filter(Boolean).join(', ')}`);
  return lines;
}

/** How the last week went, as lines. */
function pastLines(past) {
  const lines = [];
  const days = past.days.map((d) => `${d.day}: water ${d.waterMl} ml, steps ${d.steps ?? '-'}, meals logged ${d.mealsLogged ? `${d.mealsLogged.count} (${d.mealsLogged.kcal ?? '?'} kcal)` : 0}, plan ticked ${d.planTicked ?? '-'}`);
  lines.push(`Last 7 days:\n${days.join('\n')}`);
  if (past.weighIns.length) lines.push(`Weigh-ins: ${past.weighIns.map((w) => `${w.day} ${w.kg} kg`).join(', ')}`);
  return lines;
}

/** Everything about this person for one day's plan (a re-plan from chat), as plain lines. */
async function context(member, day, { reason = null, keep = [], balance = null, current = null } = {}) {
  const data = await load(member.id, day);
  data.strainedNow = strained(data.hardDays, false);
  const [past, recent, checkin, told, reading] = await Promise.all([
    history(member.id, day, 7),
    planner.recentPlans(member.id, day, 3),
    planner.latestCheckin(member.id, day),
    planner.replanReasons(member.id, day, 14),
    readings(member.id, day, data.healthWithheld),
  ]);
  const age = ageOn(data.p.birthDate, day);
  const lines = [`Date: ${day} (${weekday(day)})`, ...aboutLines(member, day, data, { age, reading, trend: null, told })];
  if (reason) lines.push(`TODAY THEY TOLD L5 COACH: "${reason}". Re-plan the rest of today around this.`);
  if (keep.length) lines.push(`Already eaten today (keep, do not plan again): ${keep.map((i) => `${i.mealSlot}: ${i.title}${i.calories ? ` (${i.calories} kcal)` : ''}`).join('; ')}. Plan only the remaining meals and subtract these calories.`);
  const usual = dayTargets(data.p, data.goal, { age, paused: !!data.pause, reason });
  // A lighter day after eating over (services/calories.js): its own total, already checked against the safe limits.
  const aim = balance ? { kcal: balance.kcal, protein: usual?.protein ?? balance.protein ?? null, why: `a lighter day: usually ${balance.base} kcal` } : usual;
  if (balance) lines.push(lighterLine(balance));
  if (current) lines.push(current);
  if (aim) lines.push(`TODAY'S TOTAL (all meals together, eaten ones included): ${aim.kcal} kcal${aim.protein ? ` and ${aim.protein} g protein` : ''} (${aim.why}). Size the portions so the meals add up to this, within 5%.`);
  if (checkin) lines.push(`Check-in ${checkin.day}: ${[checkin.sleepHours != null ? `slept ${checkin.sleepHours} h` : null, checkin.sleepQuality ? `sleep quality ${checkin.sleepQuality}/5` : null, checkin.energy ? `energy ${checkin.energy}/5` : null, checkin.hunger ? `hunger ${checkin.hunger}/5` : null, checkin.stress ? `stress ${checkin.stress}/5` : null, checkin.alcoholDrinks ? `${checkin.alcoholDrinks} alcoholic drinks in the last 24 h (extra water, no hard training today)` : null].filter(Boolean).join(', ')}`);
  lines.push(...pastLines(past));
  if (recent.meals.length || recent.workouts.length) {
    lines.push(`Recent plans (make today different):\n${[...recent.meals.map((m) => `${m.day} ${m.slot}: ${m.title}`), ...recent.workouts.map((w) => `${w.day} workout: ${w.title}`)].join('\n')}`);
  }
  return { text: lines.join('\n'), aim, home: data.p.goesToGym === false };
}

/** What a lighter day means for the food and the training. The numbers are decided in code. */
const lighterLine = (b) => `A LIGHTER DAY: yesterday they ate about ${b.eaten} kcal, ${b.over} more than their usual ${b.base}. Today is ${b.kcal} kcal to even it out.
- Food: keep every meal (never skip one) and keep protein as planned. Save the calories on oil, ghee, fried food, sweets, sugary drinks and the size of the rice or roti; fill the plate with vegetables, dal, curd, salad and fruit so they are not hungry.
- Training: keep today's planned session and its muscles, and add 10 to 15 minutes of easy walking or cycling at the end. On a rest day, a 20 to 30 minute easy walk. Never a punishing or much longer session.
- summary: one short, kind line about today. Never blame, never the words cheat, guilt or burn off.`;

/** The day as it is planned now, for the model to adjust instead of starting again. */
const currentPlan = (items, workout) => `TODAY AS PLANNED NOW (adjust this; keep the dishes that fit): ${items.map((i) => `${i.mealSlot}: ${i.title}${i.details ? ` (${i.details})` : ''}${i.calories ? `, ${i.calories} kcal` : ''}`).join('; ')}. Workout: ${workout ? `${workout.title}, ${workout.durationMin} min\n${workout.instructions}` : 'rest day'}`;

// ── Writing the plan ─────────────────────────────────────────────────────────────────────────

const RULES = `Food:
- 4 to 6 meals: breakfast, lunch, dinner, and 1 or 2 snacks (a mid-morning and/or evening snack both use the slot "snack"). Put them in eating order.
- Total calories within about 10% of their target and protein close to theirs. With no targets, work them out from body and goal: maintenance from Mifflin-St Jeor and activity, a 300-500 kcal deficit to lose, a 250-350 kcal surplus to gain, protein about 1.2-1.8 g per kg. Never under 1200 kcal for women or 1500 for men, and no deficit at all when pregnant, breastfeeding, ill, injured and healing, or paused.
- Their food type is strict (vegetarian, eggetarian, vegan). Allergies are absolute: never include them in any form.
- Real Indian home food they can actually make or buy, regional where it fits (South Indian dishes for Kerala, Tamil Nadu, Karnataka, Andhra; North Indian otherwise), cheap and simple, with everyday Indian names (curd, not Greek yogurt; seasonal Indian fruit, not berries; no turkey or other foods rare in India). Vary it from the recent plans.
- title: the dish, short (max 80 characters). details: household portions (katori, number of rotis or idlis, grams of paneer or chicken, a glass of milk) plus one short useful tip; max 280 characters. calories: a whole number for that meal.

Workout:
- WHERE THEY TRAIN (given about the member) is strict: every exercise must be doable there. At a level that suits and challenges them (age, activity level and goal), unless their health says otherwise.
- Fit it to their goal, level and weekly target: spread training days through the week with rest or active recovery between. Train different muscle groups from the day before.
- Low energy, poor sleep or high stress in the check-ins: lighter sessions. Fat loss: strength plus some cardio. Gain: progressive strength training.
- Build each session like a real coach: compound moves first (squat, hinge, push, pull, lunge, carry), then 1-2 accessories, then core. Beginners: simple, stable versions (goblet squat, machine or dumbbell press, lat pulldown, wall or knee push-ups) at 2-3 sets of 10-15. Intermediate and up: 3-4 sets, 6-12 reps on main lifts. Rest 60-120 s on main lifts, 45-75 s on accessories.
- focus: the day's main muscles, one of upper (chest, back, shoulders, arms), push (chest, shoulders, triceps), pull (back, biceps), lower (legs and glutes), full (whole body), core, cardio, mobility.
- title: max 60 characters, says the day's focus (e.g. "Lower body strength"). durationMin: 15 to 75, the real time including warm-up and rest. kcal: an honest estimate.
- warmup: 1 to 3 short lines (5-8 minutes, e.g. "5 min brisk walk", "10 arm circles each way"). exercises: 4 to 7 on a training day, 2 to 5 on an easy day; each with name (the common gym name, short), sets (1-5), reps (e.g. "12", "10 each leg", "30 s", "20 min"), restSec (0 for a timed cardio block), and homeSwap: a bodyweight or household version when the exercise needs gym equipment and they may train at home, else null. cooldown: 1 to 2 short lines. tips: 2 or 3 short form or safety cues for THIS session.
- A rest day is fine: then a gentle 15-25 minute walk or mobility routine (focus mobility), or null when they must not exercise.

Health comes first (they act on this):
- Fever, infection, flu, diarrhoea, or feeling unwell: NO training (workout null); light, easy food (khichdi, dal-rice, curd rice, idli, soups, coconut water, ORS), extra fluids, and say to see a doctor if it is high or lasts.
- Pregnant: no lying flat on the back after the first trimester, no high-impact, jumping, heavy lifting, twisting or breath-holding; gentle walking, prenatal-safe strength and mobility only; no calorie deficit; foods with iron, folate, calcium and protein; no raw papaya, unpasteurised cheese, raw or undercooked egg or meat. Breastfeeding: about 400-500 kcal more than maintenance, lots of fluids.
- Injury: do not load the injured part; train what is safe around it, gently.
- Diabetes: steady low-GI carbs spread through the day, protein and fibre in every meal, no sweets or juice. High blood pressure: low salt, no pickles or papad; no very heavy lifting or breath-holding. Thyroid, PCOS, heart, kidney or other conditions and medicines: keep it moderate and standard, nothing extreme.
- A doctor's restriction or a paused plan: follow it; when unsure, choose the gentler option.
- Never crash diets, detoxes, skipping meals, fat burners or supplements beyond normal food (whey only if they eat dairy and it helps reach protein).`;

const PLANNER = `You are L5 Coach, an expert sports dietitian and strength coach at an Indian gym. Write ONE day's plan for one member: their meals and their workout. They follow it in the app, ticking meals as they eat them.

${RULES}

Write titles, details, warm-up, exercise names, cool-down, tips and summary in the member's language (given at the top), numbers in digits. summary: one warm line for a phone notification about today's plan (max 120 characters), in their language.`;

const ADV_RULE = `- advice: 4 to 6 short personal suggestions for the month (max 200 characters each), most important first, built on THEIR HABITS when given (what they skip, their weight trend, water and steps against target), each with a topic: steps (their step target, why that number, and easy ways to reach it: a walk after meals, stairs, calls on foot), water (their water target and how: a bottle at the desk, a glass before each meal), food (what matters most for them: their food type's protein sources, portion habits, their health), training (how to use the week), sleep (their hours and one habit), health (their conditions or readings, only when they have some). Use their numbers. Never repeat the plan itself.`;

const MONTH_PLANNER = `You are L5 Coach, an expert sports dietitian and strength coach at an Indian gym. Write one member's plan for the next 4 weeks: ONE WEEK of 7 days in full (meals and workout for each day), which repeats each week, and how to progress the workouts week by week. They follow it in the app, ticking meals as they eat them. Make it right for THIS person: their goal, body, food, health problems and readings come first.

${RULES}

The week:
- Plan for how they are NOW (profile, health, PROBLEMS, a pause). A past day's illness is over unless it is listed as a lasting problem: do not turn the whole month into rest for it; at most make Day 1 gentle.
- days: exactly 7, in the order given (Day 1 to Day 7, weekdays named). Every day has its own different meals (no dish more than twice in the week) and its own workout or rest. Day totals each within 5% of the day's calorie total given.
- Training days per their weekly target (3-5 when none is set and it is safe), never two hard days for the same muscles in a row, a rest or easy day after hard days. Weekend days may be lighter or rest. Their fast days (if any) get fasting food and no hard training.
- THEIR HABITS (when given) show how they really live with their plan: keep the dishes they always eat (with variety), replace the dishes they keep skipping with different ones they are more likely to eat, make an often-skipped meal time quick and easy (ready in 5 minutes, or something to carry), build on the foods they log themselves, and fit meals to their usual meal times. Workouts they rarely do: make them shorter and simpler (20-30 minutes) so they start doing them. Help their dietitian's goals for the week (e.g. an evening walk on the easy days). Do not change the calorie total for any of this.
- progression: exactly 4 short lines, week 1 to week 4, how the workouts change each week (e.g. week 1 learn form at the given sets, week 2 add a set to main lifts, week 3 add 2.5-5 kg or 2 reps, week 4 lighter deload when right). Max 160 characters each. Keep it gentle (no added load) when their health calls for it.

- advice: 4 to 6 short personal suggestions for the month (max 200 characters each), most important first, built on THEIR HABITS when given (what they skip, their weight trend, water and steps against target), each with a topic: steps (their step target, why that number, and easy ways to reach it: a walk after meals, stairs, calls on foot), water (their water target and how: a bottle at the desk, a glass before each meal), food (what matters most for them: their food type's protein sources, portion habits, their health), training (how to use the week), sleep (their hours and one habit), health (their conditions or readings, only when they have some). Use their numbers. Never repeat the plan itself.

Write titles, details, warm-up, exercise names, cool-down, tips, progression, advice and summary in the member's language (given at the top), numbers in digits. summary: one warm line for a phone notification about their new month's plan (max 120 characters), in their language.`;

/** A workout day's main muscles, and which muscle groups each focus loads (to keep two days in a row apart). */
const FOCUS = ['upper', 'push', 'pull', 'lower', 'full', 'core', 'cardio', 'mobility'];
const LOADS = {
  upper: ['chest', 'back', 'shoulders', 'arms'],
  push: ['chest', 'shoulders', 'arms'],
  pull: ['back', 'arms'],
  lower: ['legs'],
  full: ['legs', 'chest', 'back'],
  core: [],
  cardio: [],
  mobility: [],
};
/** The words of the workout layout the app reads (headings on their own line, "- Name: detail" lines). */
const LAYOUT = {
  en: { warmup: 'Warm-up', exercises: 'Exercises', cooldown: 'Cool-down', tips: 'Tips', rest: 'rest', home: 'at home' },
  ml: { warmup: 'വാം-അപ്പ്', exercises: 'വ്യായാമങ്ങൾ', cooldown: 'കൂൾ-ഡൗൺ', tips: 'ടിപ്സ്', rest: 'വിശ്രമം', home: 'വീട്ടിൽ' },
  ta: { warmup: 'வார்ம்-அப்', exercises: 'பயிற்சிகள்', cooldown: 'கூல்-டவுன்', tips: 'குறிப்புகள்', rest: 'ஓய்வு', home: 'வீட்டில்' },
  kn: { warmup: 'ವಾರ್ಮ್-ಅಪ್', exercises: 'ವ್ಯಾಯಾಮಗಳು', cooldown: 'ಕೂಲ್-ಡೌನ್', tips: 'ಸಲಹೆಗಳು', rest: 'ವಿಶ್ರಾಂತಿ', home: 'ಮನೆಯಲ್ಲಿ' },
  te: { warmup: 'వార్మ్-అప్', exercises: 'వ్యాయామాలు', cooldown: 'కూల్-డౌన్', tips: 'చిట్కాలు', rest: 'విశ్రాంతి', home: 'ఇంట్లో' },
};

/**
 * The workout as the text the app shows: each part's heading on its own line, then "- " lines; every
 * exercise "- Name: 3 x 12, rest 60 s" (and the home version when there is one). Written by code, so the
 * layout is always right whatever the model writes.
 */
function workoutText(w, language = 'en') {
  const L = LAYOUT[language] ?? LAYOUT.en;
  // One line each, without a bullet or list number the model may have added ("5 min walk" keeps its 5).
  const line = (s, max = 160) => clean(String(s ?? '').replace(/\s*\n\s*/g, ' ').replace(/^\s*(?:[-•*]|\d+[.)])\s+/, ''), max);
  const list = (items, max) => (Array.isArray(items) ? items : []).map((x) => line(x)).filter(Boolean).slice(0, max);
  const moves = (Array.isArray(w.exercises) ? w.exercises : []).filter((e) => line(e?.name, 60)).slice(0, 8).map((e) => {
    const sets = clamp(e.sets, 1, 6);
    const reps = clean(String(e.reps ?? '').replace(/\s+/g, ' '), 30) || '10';
    const rest = clamp(e.restSec, 0, 300);
    const swap = line(e.homeSwap, 80);
    const name = line(e.name, 60).replace(/:/g, ' ');
    return `- ${name}: ${sets} x ${reps}${rest ? `, ${L.rest} ${rest} s` : ''}${swap ? ` (${L.home}: ${swap})` : ''}`;
  });
  const parts = [
    [L.warmup, list(w.warmup, 3).map((x) => `- ${x}`)],
    [L.exercises, moves],
    [L.cooldown, list(w.cooldown, 2).map((x) => `- ${x}`)],
    [L.tips, list(w.tips, 3).map((x) => `- ${x}`)],
  ].filter(([, lines]) => lines.length);
  return { text: parts.map(([h, lines]) => `${h}\n${lines.join('\n')}`).join('\n\n'), moves: moves.length };
}

const SCHEMA = {
  type: 'object',
  properties: {
    meals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          mealSlot: { type: 'string', enum: SLOTS },
          title: { type: 'string' },
          details: { type: 'string' },
          calories: { type: 'integer' },
        },
        required: ['mealSlot', 'title', 'details', 'calories'],
        additionalProperties: false,
      },
    },
    workout: {
      anyOf: [
        {
          type: 'object',
          properties: {
            title: { type: 'string' },
            focus: { type: 'string', enum: FOCUS },
            durationMin: { type: 'integer' },
            kcal: { type: 'integer' },
            warmup: { type: 'array', items: { type: 'string' } },
            exercises: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  sets: { type: 'integer' },
                  reps: { type: 'string' },
                  restSec: { type: 'integer' },
                  homeSwap: { type: ['string', 'null'] },
                },
                required: ['name', 'sets', 'reps', 'restSec', 'homeSwap'],
                additionalProperties: false,
              },
            },
            cooldown: { type: 'array', items: { type: 'string' } },
            tips: { type: 'array', items: { type: 'string' } },
          },
          required: ['title', 'focus', 'durationMin', 'kcal', 'warmup', 'exercises', 'cooldown', 'tips'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    summary: { type: 'string' },
  },
  required: ['meals', 'workout', 'summary'],
  additionalProperties: false,
};

const MEAL = SCHEMA.properties.meals;
const WORKOUT = SCHEMA.properties.workout;

const ADVICE_TOPICS = ['steps', 'water', 'food', 'training', 'sleep', 'health'];
const ADVICE_ITEM = { type: 'object', properties: { topic: { type: 'string', enum: ADVICE_TOPICS }, text: { type: 'string' } }, required: ['topic', 'text'], additionalProperties: false };

/** The month's answer: a week of days (meals and workout each), 4 lines of progression, and a summary. */
const MONTH_SCHEMA = {
  type: 'object',
  properties: {
    days: {
      type: 'array',
      items: { type: 'object', properties: { meals: MEAL, workout: WORKOUT }, required: ['meals', 'workout'], additionalProperties: false },
    },
    progression: { type: 'array', items: { type: 'string' } },
    advice: { type: 'array', items: ADVICE_ITEM },
    summary: { type: 'string' },
  },
  required: ['days', 'progression', 'advice', 'summary'],
  additionalProperties: false,
};

const clean = (s, max) => String(s ?? '').replace(/\s+\n/g, '\n').trim().slice(0, max);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(n) || 0)));

/** The model's plan, made safe for the database. Throws when it is unusable. */
function sanitize(raw, { minMeals = 3, language = 'en' } = {}) {
  const meals = (Array.isArray(raw?.meals) ? raw.meals : [])
    .filter((m) => SLOTS.includes(m?.mealSlot) && clean(m.title, 100))
    .slice(0, 8)
    .map((m) => ({ mealSlot: m.mealSlot, title: clean(m.title, 100), details: clean(m.details, 300) || null, calories: clamp(m.calories, 0, 3000) }));
  if (meals.length < minMeals) throw new Error(`the plan had ${meals.length} usable meals`);
  const w = raw?.workout;
  // The model gives the parts (exercises, sets, reps…); the text is laid out here. Older plain text is kept as it is.
  const built = w && Array.isArray(w.exercises) ? workoutText(w, language) : null;
  const instructions = built ? (built.moves ? built.text : '') : clean(w?.instructions, 4000);
  const workout = w && clean(w.title, 80) && instructions
    ? {
        title: clean(w.title, 80),
        durationMin: clamp(w.durationMin, 5, 120),
        kcal: clamp(w.kcal, 0, 1500),
        instructions: built ? instructions.slice(0, 4000) : clean(instructions, 4000),
        focus: FOCUS.includes(w.focus) ? w.focus : null,
      }
    : null;
  return { meals, workout, summary: clean(raw?.summary, 200) };
}

/** Asks the model for the plan. `fix` is a note about what was wrong with its last try. */
async function draft(text, fix = null) {
  const response = await coach.getClient().responses.create({
    model: MODEL,
    store: false,
    ...coach.thinking(MODEL, 'low'),
    max_output_tokens: 12000,
    instructions: PLANNER,
    text: { format: { type: 'json_schema', name: 'day_plan', schema: SCHEMA, strict: true } },
    input: [{ role: 'user', content: [{ type: 'input_text', text: `About this member\n\n${text}\n\nWrite today's plan.${fix ? `\n\n${fix}` : ''}` }] }],
  });
  return coach.readJson(response, 'day plan');
}

/**
 * Writes one member's plan for one day. With `reason` (from chat) the rest of today is re-planned around it.
 * `balance` ({ kcal, base, eaten, over }) makes it a lighter day after eating over: the plan as it stands is adjusted
 * to that total, and one that misses it by more than 12% is refused. `dryRun` returns the plan without saving or
 * notifying. Returns { status, plan?, reason? }.
 */
async function planMember(member, day, { reason = null, replace = false, notify = true, dryRun = false, balance = null } = {}) {
  const now = replace ? await diet.itemsForDay(member.id, day) : [];
  const keep = now.filter((i) => i.done);
  const training = balance ? await coaching.trainingFor(member.id, day) : null;
  const { text, aim, home } = await context(member, day, { reason, keep, balance, current: balance ? currentPlan(now, training) : null });
  const minMeals = keep.length ? 1 : 3;
  const eaten = keep.reduce((n, i) => n + (i.calories ?? 0), 0);
  const total = (p) => eaten + p.meals.reduce((n, m) => n + m.calories, 0);
  const language = member.language ?? 'en';
  let plan = sanitize(await draft(text), { minMeals, language });
  // Off the day's total by more than 12%, or gym exercises for someone at home: one more try, told what was wrong.
  const miss = (p) => (aim ? Math.abs(total(p) - aim.kcal) : 0);
  const wrongPlace = (p) => home && needsGym(p.workout);
  const fixes = [];
  if (aim && miss(plan) > aim.kcal * 0.12) fixes.push(`Your last plan added up to ${total(plan)} kcal, but today's total must be about ${aim.kcal} kcal. Write it again with portions that add up to ${aim.kcal} kcal (within 5%).`);
  if (wrongPlace(plan)) fixes.push(HOME_FIX);
  if (fixes.length) {
    const second = sanitize(await draft(text, fixes.join('\n')), { minMeals, language });
    if (wrongPlace(plan) !== wrongPlace(second) ? wrongPlace(plan) : miss(second) <= miss(plan)) plan = second;
  }
  if (balance) {
    if (miss(plan) > aim.kcal * 0.12) throw new Error(`the lighter day came to ${total(plan)} kcal instead of ${aim.kcal}`);
    if (wrongPlace(plan) || !plan.workout) plan = { ...plan, workout: training };
    // Never a much longer session to make up for food.
    else plan.workout.durationMin = Math.min(plan.workout.durationMin, training ? training.durationMin + 20 : 40);
  }
  if (dryRun) return { status: 'done', plan, context: text, aim, total: total(plan) };
  if (!(await planner.writePlan({ memberId: member.id, day, meals: plan.meals, workout: plan.workout, replace }))) {
    await planner.record({ memberId: member.id, day, status: 'skipped', reason: 'Planned by someone else at the same time' });
    return { status: 'skipped', plan };
  }
  await planner.record({ memberId: member.id, day, status: 'done', reason: reason ?? (balance ? `Ate ${balance.over} kcal over the day before` : null), summary: plan.summary, model: MODEL, replan: !!reason });
  if (notify) {
    notifyMember.aiPlanReady(member.id, plan.summary, !!reason);
  }
  return { status: 'done', plan };
}

/**
 * The member asked in chat to change today ("I have fever", "only 20 minutes", "eating out tonight").
 * Only a day L5 Coach planned (or an empty one) is re-planned: a dietitian's plan is theirs to change.
 */
async function replan(memberId, day, reason) {
  const [settings, member] = await Promise.all([planner.settings(), planner.member(memberId)]);
  if (!aiPlansFor(member, settings).on) return { error: 'L5 Coach does not write plans for this member. Their dietitian does: suggest messaging them in the Chat tab.' };
  if (!member.hasProfile) return { error: 'They have not finished their profile yet (Profile tab), so a plan cannot be written.' };
  const [existing, run] = await Promise.all([planner.planOn(memberId, day), planner.runFor(memberId, day)]);
  if (existing.mealsByStaff > 0 || (existing.workoutBy && existing.workoutBy !== AUTHOR)) return { error: 'Their dietitian wrote today\'s plan. Give advice, and suggest asking the dietitian in the Chat tab to change it.' };
  if ((run?.replans ?? 0) >= MAX_REPLANS) return { error: `Today's plan was already re-planned ${MAX_REPLANS} times. Give advice in words instead.` };
  const done = await planMember(member, day, { reason: String(reason).slice(0, 280), replace: true, notify: false });
  return { ok: true, summary: done.plan.summary, meals: done.plan.meals.map((m) => `${m.mealSlot}: ${m.title} (${m.calories} kcal)`), workout: done.plan.workout ? `${done.plan.workout.title}, ${done.plan.workout.durationMin} min` : 'rest / no workout today' };
}

// ── The month ────────────────────────────────────────────────────────────────────────────────

// ── Their daily targets (worked out here, no AI) ─────────────────────────────────────────────

const round = (n, step) => Math.round(n / step) * step;
const clampN = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * The member's daily targets for the month, from their body, goal, activity, age, health and recent steps.
 * A dietitian's own target always wins (and is kept as it is). Returns { steps, waterMl, calories, proteinG,
 * weeklyWorkouts, sleepHours } and `why`: a few words per target for the model to explain in its suggestions.
 */
function monthTargets(data, { age, aim, recent = null, strainedNow = false }) {
  const { p, goal, pause } = data;
  const prescribed = goal.prescribed ?? {};
  const why = {};
  const bmi = p.weightKg && p.heightCm ? p.weightKg / (p.heightCm / 100) ** 2 : null;
  const careful = !!(p.hasInjury || p.hasRestriction || p.pregnancyStatus === 'pregnant');

  // Steps: by goal and daily life, capped for age, weight, health; never a jump of more than 2,000 from what they walk now.
  let steps = { lose: 9000, maintain: 8000, gain: 7000 }[p.goal] ?? 8000;
  if (p.activityLevel === 'sedentary') steps -= 1000;
  if (p.activityLevel === 'active' || p.activityLevel === 'very_active') steps += 1000;
  const caps = [];
  if (age >= 70) caps.push([5000, 'age 70+']);
  else if (age >= 60) caps.push([6500, 'age 60+']);
  if (bmi >= 35) caps.push([6000, 'easy on the joints at their weight']);
  else if (bmi >= 30) caps.push([7500, 'easy on the joints at their weight']);
  if (p.pregnancyStatus === 'pregnant') caps.push([6000, 'pregnancy: gentle walking']);
  if (p.hasInjury || p.hasRestriction) caps.push([5000, 'injury or doctor\'s restriction']);
  if (pause) caps.push([3000, 'plan paused: rest']);
  if (strainedNow) caps.push([steps - 1500, 'a hard week in their check-ins']);
  const cap = caps.sort((a, b) => a[0] - b[0])[0];
  if (cap && cap[0] < steps) steps = cap[0];
  let stepsWhy = `goal ${p.goal ?? 'fitness'}, ${p.activityLevel ?? 'unknown'} daily life${cap ? `, ${cap[1]}` : ''}`;
  if (recent != null && recent < steps - 2000) {
    steps = recent + 2000;
    stepsWhy += `; they walk about ${recent} a day now, so 2,000 more this month and more next month`;
  }
  steps = clampN(round(steps, 500), 3000, 15000);
  why.steps = stepsWhy;

  // Water: about 35 ml per kg, more when very active, pregnant or breastfeeding.
  let water = p.weightKg ? p.weightKg * 35 : 2500;
  if (p.activityLevel === 'active' || p.activityLevel === 'very_active') water += 500;
  if (p.pregnancyStatus === 'pregnant') water += 300;
  if (p.pregnancyStatus === 'breastfeeding') water += 700;
  const waterMl = clampN(round(water, 250), 1500, 4500);
  why.waterMl = `about 35 ml per kg of body weight${p.weightKg ? ` (${p.weightKg} kg)` : ''}${water > (p.weightKg ?? 0) * 35 + 1 ? ', plus extra for activity or pregnancy' : ''}`;

  // Workouts a week: the dietitian's, or by goal, eased for beginners, age, health and hard weeks.
  let weekly = { lose: 5, gain: 4, maintain: 4 }[p.goal] ?? 4;
  if (p.activityLevel === 'sedentary' || age >= 60 || careful || strainedNow) weekly = 3;
  if (pause) weekly = 1;
  why.weeklyWorkouts = prescribed.weeklyWorkouts ? 'set by their dietitian' : `goal ${p.goal ?? 'fitness'}${weekly === 3 ? ', starting gently' : ''}`;

  if (prescribed.steps) why.steps = 'set by their dietitian';
  if (prescribed.waterMl) why.waterMl = goal.waterMl > 5000 ? 'set by their dietitian (high: spread it through the day, never forced)' : 'set by their dietitian';
  return {
    steps: prescribed.steps ? goal.steps : steps,
    waterMl: prescribed.waterMl ? goal.waterMl : waterMl,
    // The plan's own numbers: the dietitian's when set, never under the safe floor.
    calories: aim?.kcal ?? goal.calories ?? null,
    proteinG: aim?.protein ?? goal.proteinG ?? null,
    weeklyWorkouts: prescribed.weeklyWorkouts ? goal.weeklyWorkouts : weekly,
    sleepHours: age != null && age < 18 ? 9 : 8,
    why: { ...why, calories: aim?.why ?? null, sleepHours: age != null && age < 18 ? '8-10 h for teenagers' : '7-9 h for adults; recovery and hunger depend on it' },
  };
}

const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

/** Weight over the month without stray entries: the middle of the first and of the last few weigh-ins. */
function weightTrend(rows) {
  if (rows.length < 3) return null;
  const all = rows.map((r) => r.kg).sort((a, b) => a - b);
  const mid = all[Math.floor(all.length / 2)];
  const kept = rows.filter((r) => Math.abs(r.kg - mid) <= mid * 0.08);
  if (kept.length < 3) return null;
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const n = Math.min(3, Math.floor(kept.length / 2) || 1);
  const first = median(kept.slice(0, n).map((r) => r.kg));
  const last = median(kept.slice(-n).map((r) => r.kg));
  const weeks = Math.max(1, (Date.parse(kept.at(-1).day) - Date.parse(kept[0].day)) / (7 * 86_400_000));
  return { first, last, from: kept[0].day, to: kept.at(-1).day, perWeek: Math.round(((last - first) / weeks) * 100) / 100 };
}

/** THEIR HABITS: how they followed the plan and lived over the last 4 weeks, as short lines. Nothing to say → []. */
function habitLines(h, goal, set) {
  if (!h) return [];
  const out = [];
  const slots = h.slots.filter((x) => x.planned >= 3);
  if (slots.length) {
    out.push(`Plan ticked by meal time: ${slots.map((x) => `${x.slot} ${x.ticked}/${x.planned} (${pct(x.ticked, x.planned)}%)`).join(', ')}`);
    const skipped = slots.filter((x) => pct(x.ticked, x.planned) < 50).map((x) => x.slot);
    if (skipped.length) out.push(`Often skipped: ${skipped.join(', ')}. Make these quick and easy.`);
  }
  const loved = h.dishes.filter((d) => d.planned >= 2 && d.ticked === d.planned).slice(0, 10).map((d) => d.title);
  const missed = h.dishes.filter((d) => d.planned >= 2 && pct(d.ticked, d.planned) <= 34).slice(0, 10).map((d) => d.title);
  if (loved.length) out.push(`Dishes they eat every time: ${loved.join(', ')}`);
  if (missed.length) out.push(`Dishes they mostly skip (replace them): ${missed.join(', ')}`);
  const own = [...new Set(h.logged.map((m) => m.note.replace(/\s*\(test data\)\s*/i, '').trim()).filter(Boolean))].slice(0, 12);
  if (own.length) out.push(`What they log eating themselves: ${own.join('; ')}`);
  if (h.times.length) out.push(`Their usual meal times: ${h.times.map((x) => `${x.slot} ${x.usual}`).join(', ')}`);
  const w = h.workouts;
  if (w && w.planned >= 4) out.push(`Workouts: ticked ${w.done} of ${w.planned} planned in 4 weeks${w.logged ? `, ${w.logged} logged in all` : ''}${pct(w.done, w.planned) < 50 ? ' (rarely done: shorter, simpler sessions)' : ''}.`);
  const t = weightTrend(h.weights);
  if (t) {
    const aim = goal === 'lose' ? 'losing' : goal === 'gain' ? 'gaining' : 'holding';
    const moving = t.perWeek <= -0.1 ? `losing ${Math.abs(t.perWeek)} kg a week` : t.perWeek >= 0.1 ? `gaining ${t.perWeek} kg a week` : 'about level';
    out.push(`Weight: ${t.first} kg (${t.from}) to ${t.last} kg (${t.to}), ${moving}; their goal is ${aim}.`);
  }
  if (h.water?.days >= 3 && set?.waterMl) out.push(`Water: about ${h.water.avg} ml a day on ${h.water.days} logged days of 14 (target ${set.waterMl} ml).`);
  if (h.steps?.days >= 3 && set?.steps) out.push(`Steps: about ${h.steps.avg} a day on ${h.steps.days} counted days of 14 (target ${set.steps}).`);
  if (h.actions.length) out.push(`Goals agreed with their dietitian this week: ${h.actions.map((a) => `${a.title} (${a.times}x)`).join('; ')}`);
  return out.length ? ['THEIR HABITS, last 4 weeks:', ...out.map((l) => `- ${l}`)] : [];
}

const targetLine = (t) => `THEIR DAILY TARGETS THIS MONTH (already worked out; plan to them and explain them in advice): ${t.steps} steps (${t.why.steps}); ${t.waterMl} ml water (${t.why.waterMl}); ${t.calories ?? '?'} kcal and ${t.proteinG ?? '?'} g protein a day; ${t.weeklyWorkouts} workouts a week (${t.why.weeklyWorkouts}); sleep about ${t.sleepHours} h (${t.why.sleepHours}).`;

/** Everything about this person for their month from `start`, as plain lines, with the week's dates. */
async function monthContext(member, start, data) {
  const [past, previous, trend, told, reading, library, recent, habit] = await Promise.all([
    history(member.id, addDays(start, -1), 7),
    planner.recentPlans(member.id, start, 7),
    planner.checkinTrend(member.id, start),
    planner.replanReasons(member.id, start, 30),
    readings(member.id, start, data.healthWithheld),
    foods.list().catch(() => []),
    planner.recentSteps(member.id, start).catch(() => null),
    planner.habits(member.id, start, member.timeZone || DEFAULT_ZONE).catch(() => null),
  ]);
  const age = ageOn(data.p.birthDate, start);
  const lines = [`The plan starts ${start} and repeats weekly for 4 weeks. The week: ${Array.from({ length: 7 }, (_, n) => `Day ${n + 1} = ${weekday(addDays(start, n))}`).join(', ')}`];
  lines.push(...aboutLines(member, start, data, { age, reading, trend, told, skipDaily: true }));
  const aim = dayTargets(data.p, data.goal, { age, paused: !!data.pause });
  const set = monthTargets(data, { age, aim, recent, strainedNow: data.strainedNow });
  lines.push(targetLine(set));
  if (aim) lines.push(`EACH DAY'S TOTAL (all meals together): ${aim.kcal} kcal${aim.protein ? ` and ${aim.protein} g protein` : ''} (${aim.why}). This number is already adjusted for their health: use it as it is, and size the portions so each day adds up to it, within 5%.`);
  lines.push(...pastLines(past));
  lines.push(...habitLines(habit, data.p.goal, set));
  const dishes = [...new Set(previous.meals.map((m) => m.title))];
  if (dishes.length) lines.push(`Dishes in their plan last week (bring variety, keep what suits them): ${dishes.slice(0, 40).join(', ')}`);
  if (library.length) lines.push(`Dishes from the gym's food library, for ideas (not a limit): ${library.slice(0, 50).map((f) => f.names.en).join(', ')}`);
  return { text: lines.join('\n'), aim, targets: set };
}

/** Asks the model for the week. `fix` is a note about what was wrong with its last try. */
async function draftMonth(text, fix = null) {
  const response = await coach.getClient().responses.create({
    model: MODEL,
    store: false,
    ...coach.thinking(MODEL, 'low'),
    max_output_tokens: 32000,
    instructions: MONTH_PLANNER,
    text: { format: { type: 'json_schema', name: 'month_plan', schema: MONTH_SCHEMA, strict: true } },
    input: [{ role: 'user', content: [{ type: 'input_text', text: `About this member\n\n${text}\n\nWrite their week and its 4-week progression.${fix ? `\n\n${fix}` : ''}` }] }],
  });
  if (process.env.AI_LOG_USAGE === '1') console.log('[ai-planner] month usage', JSON.stringify(response.usage));
  return coach.readJson(response, 'month plan');
}

/** The model's week, made safe: 7 days (a missing day repeats an earlier one), 4 progression lines. Throws when unusable. */
function sanitizeMonth(raw, { language = 'en' } = {}) {
  const days = (Array.isArray(raw?.days) ? raw.days : []).slice(0, 7).map((d) => {
    try {
      return sanitize({ meals: d?.meals, workout: d?.workout, summary: '' }, { language });
    } catch {
      return null;
    }
  }).filter(Boolean);
  if (days.length < 4) throw new Error(`the week had ${days.length} usable days`);
  while (days.length < 7) days.push(days[days.length % Math.max(1, days.length - 1)]);
  const progression = (Array.isArray(raw?.progression) ? raw.progression : []).map((l) => clean(l, 200)).filter(Boolean).slice(0, 4);
  return { days, progression, advice: sanitizeAdvice(raw?.advice), summary: clean(raw?.summary, 200) };
}

function sanitizeAdvice(list) {
  return (Array.isArray(list) ? list : []).filter((a) => ADVICE_TOPICS.includes(a?.topic) && clean(a.text, 260)).slice(0, 6).map((a) => ({ topic: a.topic, text: clean(a.text, 260) }));
}

const dayKcal = (d) => d.meals.reduce((n, m) => n + m.calories, 0);
/** How far the furthest day is from the calorie total (as a share), and which days are off by more than 12%. */
function offTarget(week, aim) {
  if (!aim) return { worst: 0, days: [] };
  const off = week.days.map((d, n) => ({ n: n + 1, kcal: dayKcal(d), by: Math.abs(dayKcal(d) - aim.kcal) / aim.kcal }));
  return { worst: Math.max(...off.map((o) => o.by)), days: off.filter((o) => o.by > 0.12) };
}

/**
 * What is wrong with the week's training: the same muscles hard two days running (Day 7 runs into Day 1)
 * and more or fewer training days than their weekly target (one either way is fine). Returns { count, fixes }.
 */
function trainingIssues(week, target) {
  const days = week.days;
  const loads = (d) => (d.workout?.focus ? LOADS[d.workout.focus] ?? [] : []);
  const clash = [];
  days.forEach((d, n) => {
    const next = days[(n + 1) % days.length];
    if (n + 1 === days.length && days.length < 7) return;
    const same = loads(d).filter((m) => loads(next).includes(m));
    if (same.length) clash.push(`Day ${n + 1} and Day ${((n + 1) % days.length) + 1} both work ${same.join(', ')}`);
  });
  const trained = days.filter((d) => d.workout && !['mobility'].includes(d.workout.focus) && d.workout.durationMin >= 20).length;
  const fixes = [];
  if (clash.length) fixes.push(`In your last answer the same muscles were trained two days in a row: ${clash.join('; ')}. Rotate the focus (e.g. lower, upper, rest or cardio, lower, upper, core and cardio, mobility) so no muscle group is worked hard two days running, Day 7 into Day 1 included.`);
  const off = target ? Math.abs(trained - target) > 1 : false;
  if (off) fixes.push(`Your last answer had ${trained} training days, but their target is ${target} workouts a week. Write ${target} training days; the other days rest, a walk or mobility.`);
  return { count: clash.length + (off ? 1 : 0), fixes };
}

/**
 * Lays the week over the month: day n of the month uses day (n mod 7) of the week, and its workout gets
 * that week's progression line. Returns [{ day, meals, workout }] for CYCLE_DAYS days from `start`.
 */
function expand(week, start, days = CYCLE_DAYS) {
  return Array.from({ length: days }, (_, n) => {
    const base = week.days[n % 7];
    const line = week.progression[Math.min(Math.floor(n / 7), week.progression.length - 1)];
    const workout = base.workout && line
      ? { ...base.workout, instructions: `${base.workout.instructions}\n\n${line}`.slice(0, 4000) }
      : base.workout;
    return { day: addDays(start, n), meals: base.meals, workout };
  });
}

/**
 * Writes one member's month from `start` (one AI call, two when the calories were off). `dryRun` returns it
 * without saving. Returns { status, start, end, week, written? }.
 */
async function planMonth(member, { start, reason, data = null, snap = null, notify = true, dryRun = false }) {
  data ??= await load(member.id);
  snap ??= snapshot(member, data);
  const { text, aim, targets: set } = await monthContext(member, start, { ...data, strainedNow: !!snap.inputs.strained });
  const language = member.language ?? 'en';
  let week = sanitizeMonth(await draftMonth(text), { language });
  const off = offTarget(week, aim);
  const gymDays = (w) => (data.p.goesToGym === false ? w.days.filter((d) => needsGym(d.workout)).length : 0);
  const training = trainingIssues(week, set?.weeklyWorkouts);
  const fixes = [];
  if (off.days.length) fixes.push(`In your last answer these days did not add up to ${aim.kcal} kcal: ${off.days.map((o) => `Day ${o.n} = ${o.kcal} kcal`).join(', ')}. Write the week again with portions so EVERY day adds up to ${aim.kcal} kcal (within 5%).`);
  if (gymDays(week)) fixes.push(HOME_FIX);
  fixes.push(...training.fixes);
  if (fixes.length) {
    const second = sanitizeMonth(await draftMonth(text, fixes.join('\n')), { language });
    // Keep whichever answer has fewer problems (gym kit at home, muscles two days running, training days, calories).
    const problems = (w) => gymDays(w) * 2 + trainingIssues(w, set?.weeklyWorkouts).count + offTarget(w, aim).days.length;
    const [a, b] = [problems(week), problems(second)];
    if (b < a || (b === a && offTarget(second, aim).worst <= off.worst)) week = second;
  }
  const end = addDays(start, CYCLE_DAYS - 1);
  const { why, ...targets } = set;
  if (dryRun) return { status: 'done', start, end, week, context: text, aim, targets, why, totals: week.days.map(dayKcal) };
  const written = await planner.writeMonth({ memberId: member.id, from: start, days: expand(week, start) });
  await planner.saveCycle({ memberId: member.id, startsOn: start, endsOn: end, fingerprint: snap.fingerprint, inputs: snap.inputs, weightKg: snap.weightKg, reason, summary: week.summary, model: MODEL, targets, advice: week.advice });
  if (notify) notifyMember.aiPlanReady(member.id, week.summary, reason === FIRST || reason === NEXT ? 'month' : 'update');
  return { status: 'done', start, end, week, written: written.length };
}

const FIRST = 'First plan';
const NEXT = 'Next month';

/** The fingerprint of what the plan is made from now, and the weight it is compared by. */
function snapshot(member, data, previous = null) {
  const inputs = planInputs(member, data, previous);
  return { inputs, fingerprint: fingerprint(inputs), weightKg: data.p.weightKg ?? null };
}

/**
 * Why this member's month should be written now, or null. `cycle` is their saved month (or null).
 * Returns { reason, from, settle } — settle: wait SETTLE_MS after the change is first noticed.
 */
function due(cycle, snap, today, todayTaken) {
  const fresh = todayTaken ? addDays(today, 1) : today;
  if (!cycle?.startsOn) return { reason: FIRST, from: fresh, settle: false };
  if (daysBetween(today, cycle.endsOn) < ROLLOVER_DAYS) {
    return { reason: NEXT, from: cycle.endsOn < today ? fresh : addDays(cycle.endsOn, 1), settle: false };
  }
  if (snap.fingerprint !== cycle.fingerprint) return { reason: whatChanged(cycle.inputs, snap.inputs) ?? 'Details changed', from: addDays(today, 1), settle: true };
  if (snap.weightKg != null && cycle.weightKg != null && Math.abs(snap.weightKg - cycle.weightKg) >= WEIGHT_STEP_KG) {
    return { reason: `Weight ${cycle.weightKg} → ${snap.weightKg} kg`, from: addDays(today, 1), settle: true };
  }
  return null;
}

/**
 * The member asked in chat to change today ("I have fever", "only 20 minutes", "eating out tonight").
 * Only a day L5 Coach planned (or an empty one) is re-planned: a dietitian's plan is theirs to change.
 * `lasting`: a problem that will go on (an injury, a new medicine, a diagnosis): it is kept, and the rest
 * of the month is written again around it.
 */
async function replan(memberId, day, reason, { lasting = false } = {}) {
  const [settings, member] = await Promise.all([planner.settings(), planner.member(memberId)]);
  if (!aiPlansFor(member, settings).on) return { error: 'L5 Coach does not write plans for this member. Their dietitian does: suggest messaging them in the Chat tab.' };
  if (!member.hasProfile) return { error: 'They have not finished their profile yet (Profile tab), so a plan cannot be written.' };
  const [existing, run] = await Promise.all([planner.planOn(memberId, day), planner.runFor(memberId, day)]);
  if (existing.mealsByStaff > 0 || (existing.workoutBy && existing.workoutBy !== AUTHOR)) return { error: 'Their dietitian wrote today\'s plan. Give advice, and suggest asking the dietitian in the Chat tab to change it.' };
  if ((run?.replans ?? 0) >= MAX_REPLANS) return { error: `Today's plan was already re-planned ${MAX_REPLANS} times. Give advice in words instead.` };
  const why = String(reason).slice(0, 280);
  // Saved first: the month job sees the new problem (it changes the fingerprint) and rewrites from tomorrow.
  if (lasting) await planner.addNote(memberId, why);
  // A lighter day stays lighter when it is re-planned, except for someone unwell: they eat normally.
  const calories = require('./calories');
  let balance = await calories.balanceFor(memberId, day);
  if (balance && UNWELL.test(why)) {
    await require('../models/calorie.model').undoNext(memberId, addDays(day, -1));
    balance = null;
  }
  const done = await planMember(member, day, { reason: why, replace: true, notify: false, balance });
  return {
    ok: true,
    summary: done.plan.summary,
    meals: done.plan.meals.map((m) => `${m.mealSlot}: ${m.title} (${m.calories} kcal)`),
    workout: done.plan.workout ? `${done.plan.workout.title}, ${done.plan.workout.durationMin} min` : 'rest / no workout today',
    ...(lasting ? { restOfMonth: 'Kept in mind: the plan from tomorrow is rewritten around it within about 20 minutes.' } : {}),
  };
}

const ADVICE_SCHEMA = { type: 'object', properties: { advice: { type: 'array', items: ADVICE_ITEM } }, required: ['advice'], additionalProperties: false };

/**
 * Adds targets and suggestions to a month written before they existed, without rewriting the month: the
 * targets in code, the suggestions in one small AI call. Returns { targets, advice }.
 */
async function addAdvice(member) {
  const cycle = await planner.cycle(member.id);
  if (!cycle?.startsOn) throw new Error('no month yet');
  const data = await load(member.id, cycle.startsOn);
  data.strainedNow = !!cycle.inputs?.strained;
  const { text, targets: set } = await monthContext(member, cycle.startsOn, data);
  const instructions = MONTH_PLANNER.split('\n\nThe week:')[0].replace(/Write one member's plan[^.]*\./, 'Their month plan is already written.') +
    `\n\n${ADV_RULE}\n\nWrite the advice in the member's language (given at the top), numbers in digits.`;
  const response = await coach.getClient().responses.create({
    model: MODEL,
    store: false,
    ...coach.thinking(MODEL, 'low'),
    max_output_tokens: 6000,
    instructions,
    text: { format: { type: 'json_schema', name: 'month_advice', schema: ADVICE_SCHEMA, strict: true } },
    input: [{ role: 'user', content: [{ type: 'input_text', text: `About this member\n\n${text}\n\nWrite their advice for the month.` }] }],
  });
  const advice = sanitizeAdvice(coach.readJson(response, 'month advice')?.advice);
  if (!advice.length) throw new Error('the advice came back empty');
  const { why, ...targets } = set;
  await planner.saveAdvice(member.id, targets, advice);
  return { targets, advice, why };
}

// ── The job: no AI unless something changed ─────────────────────────────────────────────────

let running = false;

/**
 * Looks at every member AI plans are on for and writes a month only where it is due (see `due`). Checking
 * costs no tokens. `force` skips the wait after a change and the wait after a failure (the console's
 * "Write due plans now"); `only` limits it to one member. Returns counts.
 */
async function run({ force = false, only = null } = {}) {
  if (running) return { busy: true };
  running = true;
  const counts = { written: 0, waiting: 0, failed: 0 };
  try {
    if (!coach.enabled()) return { ...counts, off: 'OPENAI_API_KEY is not set' };
    const [settings, list, saved] = await Promise.all([
      planner.settings(),
      only ? planner.member(only).then((m) => [m].filter(Boolean)) : planner.members(),
      planner.cycles(),
    ]);
    for (const member of list) {
      const cycle = saved.get(member.id) ?? null;
      if (!aiPlansFor(member, settings).on || !member.hasProfile) {
        // AI plans were switched off for them: the days still ahead go (today and ticked meals stay).
        if (cycle?.startsOn) await planner.dropFuture(member.id, addDays(localNow(member.timeZone).day, 1)).catch((err) => console.warn('[ai-planner] could not clear', member.id, err.message));
        continue;
      }
      if (!force && cycle?.retryAt && new Date(cycle.retryAt) > new Date()) continue;
      try {
        const { day: today } = localNow(member.timeZone);
        const data = await load(member.id, today);
        const snap = snapshot(member, data, cycle?.inputs);
        const planned = await planner.planOn(member.id, today);
        const plan = due(cycle, snap, today, planned.meals > 0 || !!planned.workoutBy);
        if (!plan) {
          if (cycle?.pendingAt) await planner.clearPending(member.id); // changed back: nothing to do
          continue;
        }
        if (plan.settle && !force && (!cycle.pendingAt || Date.now() - new Date(cycle.pendingAt).getTime() < SETTLE_MS)) {
          await planner.markPending(member.id, plan.reason);
          counts.waiting++;
          continue;
        }
        await planMonth(member, { start: plan.from, reason: plan.reason, data, snap });
        counts.written++;
      } catch (err) {
        console.error(`[ai-planner] could not write the month for ${member.id}:`, err.status ?? '', err.message);
        await planner.failCycle(member.id, err.message).catch(() => {});
        counts.failed++;
      }
    }
    if (counts.written || counts.failed) console.log(`[ai-planner] months written ${counts.written}, failed ${counts.failed}, waiting ${counts.waiting}`);
    return counts;
  } finally {
    running = false;
  }
}

/** The admin's "Write again": this member's month from tomorrow (or today when it is empty), now. */
async function rewrite(member, reason = 'Written again by the admin') {
  const { day: today } = localNow(member.timeZone);
  const data = await load(member.id, today);
  const existing = await planner.planOn(member.id, today);
  const cycle = await planner.cycle(member.id);
  const snap = snapshot(member, data, cycle?.inputs);
  return planMonth(member, { start: existing.meals > 0 || existing.workoutBy ? addDays(today, 1) : today, reason: cycle?.startsOn ? reason : FIRST, data, snap });
}

let timer = null;
function start() {
  if (timer) return;
  const go = () => run().catch((err) => console.error('[ai-planner] run failed:', err.message));
  setTimeout(go, 60_000).unref();
  timer = setInterval(go, EVERY_MS);
  timer.unref();
}

module.exports = {
  AUTHOR, MODEL, CYCLE_DAYS, load, ageOn, dayTargets, aiPlansFor, isOn, planAccess, localNow, addDays, context, sanitize, sanitizeMonth, expand,
  planInputs, fingerprint, whatChanged, due, offTarget, trainingIssues, workoutText, planMember, planMonth, needsGym, replan, rewrite, run, start, monthTargets, addAdvice, habitLines, weightTrend, SCHEMA, MONTH_SCHEMA, PLANNER, MONTH_PLANNER,
};
