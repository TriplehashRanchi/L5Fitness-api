/**
 * The AI coach (see services/ai-coach.js).
 *   GET  /ai/status   is it switched on?
 *   POST /ai/chat     { messages: [{ role: 'user' | 'assistant', content, uploadId? }], requestId?, day? } → { reply, actions }
 * The conversation lives on the phone and is sent with each question; nothing is stored here. A photo is
 * uploaded first (POST /uploads) and its id travels with the question. `actions` lists what the coach changed
 * (water, weight, a meal, a plan tick), so the app can show each one with an undo.
 */
const coach = require('../services/ai-coach');
const coachTools = require('../services/coach-tools');
const { isUrgent } = require('../services/urgency');
const aiPlanner = require('../services/ai-planner');
const uploads = require('../models/upload.model');
const storage = require('../services/storage');
const realtime = require('../services/realtime');
const members = require('../models/member.model');
const profiles = require('../models/body-profile.model');
const pauses = require('../models/health-pause.model');
const consents = require('../models/consent.model');
const targets = require('../models/targets.model');
const activity = require('../models/activity.model');
const water = require('../models/water.model');
const diet = require('../models/diet.model');
const coaching = require('../models/coaching.model');
const { NAMES, fromRequest, fill } = require('../services/language');
const weekly = require('../models/weekly.model');
const { addDays } = require('./validate');
const { HttpError } = require('../middleware/errors');
const { readDay, isUuid } = require('./validate');

const MAX_MESSAGES = 30;
const MAX_LENGTH = 4000;
// Photos further back than this are not sent again (each one costs as much as a long message).
const MAX_PHOTOS = 3;
// Kinds of picture the model can read.
const READABLE = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const LABEL = {
  goal: { lose: 'lose weight', maintain: 'stay at their weight', gain: 'gain weight' },
  activity: { sedentary: 'mostly sitting', light: 'lightly active', moderate: 'moderately active', active: 'very active', very_active: 'athlete level' },
  diet: { vegetarian: 'vegetarian', non_vegetarian: 'non-vegetarian', eggetarian: 'eggetarian (vegetarian plus eggs)', vegan: 'vegan' },
};

/** The conversation, checked: text turns (a question may carry a photo), the member's question last. */
function readMessages(value) {
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, 'NO_QUESTION', 'Write a question first.');
  const turns = value.slice(-MAX_MESSAGES).map((m) => {
    const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'user' ? 'user' : null;
    const content = typeof m?.content === 'string' ? m.content.trim() : '';
    const uploadId = role === 'user' && isUuid(m?.uploadId) ? m.uploadId : null;
    if (!role || (!content && !uploadId)) throw new HttpError(400, 'INVALID_VALUE', 'Each message needs a role and some text.');
    if (content.length > MAX_LENGTH) throw new HttpError(400, 'MESSAGE_TOO_LONG', `A message can be up to ${MAX_LENGTH} characters.`);
    return uploadId ? { role, content, uploadId } : { role, content };
  });
  // A conversation starts with the person and ends with their question.
  while (turns.length && turns[0].role !== 'user') turns.shift();
  if (!turns.length || turns[turns.length - 1].role !== 'user') throw new HttpError(400, 'NO_QUESTION', 'Write a question first.');
  return turns;
}

/**
 * The conversation in OpenAI's form. The newest few photos go along as pictures (a short-lived signed link
 * the model downloads); older ones, other people's, or ones it cannot read become a short note instead.
 */
async function toInput(turns, userId) {
  const photoTurns = new Set(turns.filter((t) => t.uploadId).slice(-MAX_PHOTOS));
  return Promise.all(turns.map(async (t) => {
    if (t.role === 'assistant') return { role: 'assistant', content: t.content };
    const parts = [];
    if (t.uploadId) {
      const upload = photoTurns.has(t) ? await uploads.findForUser(t.uploadId, userId) : null;
      if (upload?.status === 'ready' && READABLE.includes(upload.contentType)) {
        parts.push({ type: 'input_image', image_url: await storage.signDownload(upload.key), detail: 'auto' });
      } else if (upload?.status === 'ready') {
        parts.push({ type: 'input_text', text: '[They sent a photo in a format you cannot open (HEIC). Ask them to send it again as a screenshot or from the gallery.]' });
      } else {
        parts.push({ type: 'input_text', text: '[They sent a photo here earlier; you saw it then.]' });
      }
    }
    parts.push({ type: 'input_text', text: t.content || (t.uploadId ? 'What do you see in this photo, and what does it mean for me?' : '') });
    return { role: 'user', content: parts };
  }));
}

function ageFrom(birthDate, day) {
  if (!birthDate) return null;
  const [y, m, d] = birthDate.split('-').map(Number);
  const [ty, tm, td] = day.split('-').map(Number);
  const age = ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
  return age > 0 && age < 120 ? age : null;
}

/** What the coach should know about this person today, as plain lines. Missing things are simply left out. */
async function describe(user, day, language = 'en') {
  const { role } = await members.accessOf(user.id);
  const lines = [`Name: ${user.name || 'not given'}`, `Today's date for them: ${day}`, `App language: ${NAMES[language]}. Reply in ${NAMES[language]} unless they write in another language.`];
  if (role !== 'member') {
    lines.push(`They are ${role === 'admin' ? 'the admin' : 'a dietitian'} on the gym's staff, not a member with a plan. Help them with their work: client questions, meal and training ideas, diet chart drafts, explanations. The logging tools are not available for staff.`);
    return { text: lines.join('\n'), member: false, accepted: false };
  }

  const [profile, care, goal, steps, drunk, training, pause, healthWithheld, checks] = await Promise.all([
    profiles.get(user.id),
    coaching.status(user.id),
    targets.effective(user.id),
    activity.stepsForDay(user.id, day),
    water.summaryForDay(user.id, day),
    coaching.trainingFor(user.id, day),
    pauses.active(user.id),
    consents.isWithdrawn(user.id, 'health_data'),
    weekly.checkins(user.id, addDays(day, -6), day).catch(() => []),
  ]);
  const access = await aiPlanner.planAccess(user.id, care);
  const accepted = access.see;
  const items = accepted ? await diet.itemsForDay(user.id, day) : [];

  if (profile) {
    const age = ageFrom(profile.birthDate, day);
    const body = [
      age ? `${age} years old` : null,
      profile.sex && profile.sex !== 'other' ? profile.sex : null,
      profile.heightCm ? `${profile.heightCm} cm` : null,
      profile.weightKg ? `${profile.weightKg} kg now` : null,
    ].filter(Boolean);
    if (body.length) lines.push(`Body: ${body.join(', ')}`);
    if (profile.goal) lines.push(`Goal: ${LABEL.goal[profile.goal] ?? profile.goal}${profile.targetWeightKg ? `, target ${profile.targetWeightKg} kg` : ''}${profile.startWeightKg ? ` (started at ${profile.startWeightKg} kg)` : ''}`);
    if (profile.activityLevel) lines.push(`Daily life: ${LABEL.activity[profile.activityLevel] ?? profile.activityLevel}`);
    if (profile.goesToGym != null) lines.push(profile.goesToGym ? 'Trains at a gym: suggest gym exercises.' : 'Trains at home, not at a gym: suggest only exercises that need no gym equipment.');
    if (profile.dietType) lines.push(`Eats: ${LABEL.diet[profile.dietType] ?? profile.dietType}`);
    lines.push(`Allergies: ${profile.allergies?.trim() || 'none given'}`);
    if (!healthWithheld && profile.medicalNotes?.trim()) lines.push(`Medical notes they wrote: ${profile.medicalNotes.trim()}`);
    // Screening answers: only what they said yes to. Not answering is unknown, not "no".
    const screening = [
      profile.takesMedication ? 'takes regular medication' : null,
      profile.pregnancyStatus === 'pregnant' ? 'is pregnant' : null,
      profile.pregnancyStatus === 'breastfeeding' ? 'is breastfeeding' : null,
      profile.hasInjury ? `has an injury${profile.injuryNotes ? ` (${profile.injuryNotes})` : ''}` : null,
      profile.hasRestriction ? `has a clinician's restriction${profile.restrictionNotes ? ` (${profile.restrictionNotes})` : ''}` : null,
    ].filter(Boolean);
    if (!healthWithheld && screening.length) lines.push(`Health screening: ${screening.join('; ')}. Keep every exercise and food suggestion safe for this and send anything beyond general advice to their dietitian or doctor.`);
  } else {
    lines.push('They have not filled in their fitness profile yet (goal, weight, food preference). You can suggest doing it from the Profile tab so advice fits them.');
  }

  if (pause) lines.push(`Their plan is PAUSED because of ${pause.reason === 'clinician' ? "a clinician's advice" : pause.reason}. Do not push training, steps or calorie targets. Encourage rest and recovery, and say that their dietitian confirms when to restart.`);
  lines.push(care.status === 'accepted' ? `Dietitian: ${care.dietitianName || 'assigned'} (reachable in the Chat tab)` : 'Dietitian: none assigned yet.');
  if (access.ai) lines.push("Plans: YOU (L5 Coach) write their meals and workout, a month at a time (rewritten by itself when their profile, weight or health changes). If today should change (fever or feeling unwell, an injury, period pain, no time, eating out, travelling, a missed meal), offer to re-plan today and use replan_today when they agree or ask. A plan their dietitian wrote is the dietitian's to change.");
  else if (!accepted) lines.push('There is no personal plan for them yet.');

  const daily = [
    goal.calories ? `${goal.calories} kcal` : null,
    goal.proteinG ? `${goal.proteinG} g protein` : null,
    goal.waterMl ? `${goal.waterMl} ml water` : null,
    goal.steps ? `${goal.steps} steps` : null,
    goal.weeklyWorkouts ? `${goal.weeklyWorkouts} workouts a week` : null,
  ].filter(Boolean);
  if (daily.length) lines.push(`Daily targets: ${daily.join(', ')}`);
  const energy = await require('../services/calories').forDay(user.id, day);
  if (energy?.target) lines.push(`Calories today: about ${energy.eaten} eaten of ${energy.target} kcal${energy.unknown ? ` (${energy.unknown} logged without calories)` : ''}${energy.lighter ? `. Today is a lighter day (usually ${energy.base}) because yesterday was about ${energy.yesterday.eaten} kcal; be kind about it, never blame, and never suggest going lower or skipping a meal` : ''}`);
  lines.push(`So far today: ${drunk.totalMl} ml water${steps == null ? '' : `, ${steps} steps`}`);
  // How they feel, from their own daily check-in (scales 1-5): fit advice and plan changes to it.
  const feel = (c) => [c.sleepHours != null ? `slept ${c.sleepHours} h` : null, c.sleepQuality ? `sleep quality ${c.sleepQuality}/5` : null,
    c.energy ? `energy ${c.energy}/5` : null, c.hunger ? `hunger ${c.hunger}/5` : null, c.stress ? `stress ${c.stress}/5` : null,
    c.alcoholDrinks != null ? (c.alcoholDrinks ? `${c.alcoholMl ? `${c.alcoholMl} ml ${c.alcoholType ?? ''}, about ` : ''}${c.alcoholDrinks} standard drink(s) in the last 24 h` : 'no alcohol') : null].filter(Boolean).join(', ');
  const todayCheck = checks.find((c) => c.day === day);
  if (todayCheck && feel(todayCheck)) lines.push(`Their check-in today: ${feel(todayCheck)}. Take it into account (e.g. short sleep, low energy or alcohol: suggest a lighter workout, water, proper meals; high stress: something calming).`);
  const earlier = checks.filter((c) => c.day !== day && feel(c));
  if (earlier.length) lines.push(`Check-ins this week: ${earlier.map((c) => `${c.day}: ${feel(c)}`).join('; ')}`);

  if (items.length) {
    lines.push("Today's diet plan from the dietitian:");
    for (const i of items) lines.push(`- ${i.mealSlot}: ${i.title}${i.details ? ` (${i.details})` : ''}${i.calories ? `, ${i.calories} kcal` : ''} [${i.done ? 'eaten' : 'not ticked yet'}] (item_id ${i.id})`);
  } else if (accepted) {
    lines.push("Today's diet plan: nothing planned for today.");
  }
  if (training) lines.push(`Today's workout from the dietitian: ${training.title}${training.durationMin ? `, ${training.durationMin} min` : ''}${training.instructions ? `. ${training.instructions}` : ''}`);
  return { text: lines.join('\n'), member: true, accepted, aiPlans: access.ai };
}

/** GET /ai/status */
async function status(req, res) {
  res.json({ enabled: coach.enabled(), name: 'L5 Coach' });
}

/** POST /ai/chat */
async function chat(req, res) {
  if (!coach.enabled()) throw new HttpError(503, 'AI_NOT_CONFIGURED', 'The AI coach is not switched on yet. Please check back soon.');
  const messages = readMessages(req.body?.messages);
  const day = req.body?.day ? readDay(req.body.day, 'day') : new Date().toISOString().slice(0, 10);
  const requestId = typeof req.body?.requestId === 'string' ? req.body.requestId.slice(0, 64) : null;

  const wait = coach.waitMinutes(req.user.id);
  if (wait != null) throw new HttpError(429, 'AI_LIMIT', `You have asked a lot for now. You can ask again in about ${wait} minute${wait === 1 ? '' : 's'}.`);
  coach.countQuestion(req.user.id);

  const language = fromRequest(req);
  const about = await describe(req.user, day, language);
  const actions = [];
  // An emergency is answered at once: no tools, no web search.
  const urgent = isUrgent(messages[messages.length - 1].content);
  const tools = about.member && !urgent ? coachTools.forMember({ userId: req.user.id, day, accepted: about.accepted, aiPlans: about.aiPlans, actions }) : [];
  const { errors } = coach;
  try {
    const result = await coach.answer({
      userId: req.user.id,
      about: about.text,
      input: await toInput(messages, req.user.id),
      tools,
      webSearch: urgent ? false : undefined,
      // The answer appears on the phone as it is written, over the live connection it already has.
      onText: requestId ? (text) => realtime.toUser(req.user.id, 'ai:delta', { requestId, text }) : undefined,
    });
    const reply = result.refused || !result.text
      ? fill(language, 'I can’t help with that one. Ask me something else about your food, training or routine.')
      : result.text;
    if (process.env.AI_LOG_USAGE) console.log(`[ai] ${coach.MODEL} in ${result.usage?.input} (cached ${result.usage?.cached}) out ${result.usage?.output} actions ${actions.length}`);
    res.json({ reply, actions });
  } catch (err) {
    // What went wrong is for the server log; the member gets one plain sentence.
    if (err instanceof errors.AuthenticationError || err instanceof errors.PermissionDeniedError) {
      console.error('[ai] the OpenAI key was refused. Check OPENAI_API_KEY:', err.message);
      throw new HttpError(503, 'AI_NOT_CONFIGURED', 'The AI coach is not available right now. Please try again later.');
    }
    if (err instanceof errors.RateLimitError) {
      console.warn('[ai] OpenAI rate limit or quota reached:', err.message);
      throw new HttpError(503, 'AI_BUSY', 'The AI coach is busy right now. Try again in a minute.');
    }
    if (err instanceof errors.APIError) {
      console.error(`[ai] OpenAI answered ${err.status}:`, err.message);
      throw new HttpError(502, 'AI_FAILED', 'The AI coach could not answer just now. Please try again.');
    }
    // Anything else (a tool that could not reach the database, a dropped stream) is logged, and the member
    // still gets a plain sentence; if a change was already made, its card shows it.
    console.error('[ai] could not answer:', err);
    throw new HttpError(502, 'AI_FAILED', 'The AI coach could not answer just now. Please try again.');
  }
}

module.exports = { status, chat };
