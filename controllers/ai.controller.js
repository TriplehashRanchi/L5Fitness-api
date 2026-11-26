/**
 * The AI coach (see services/ai-coach.js).
 *   GET  /ai/status   is it switched on?
 *   POST /ai/chat     { messages: [{ role: 'user' | 'assistant', content }], requestId?, day? } → { reply }
 * The conversation lives on the phone and is sent with each question; nothing is stored here.
 */
const coach = require('../services/ai-coach');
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
const { HttpError } = require('../middleware/errors');
const { readDay } = require('./validate');

const MAX_MESSAGES = 30;
const MAX_LENGTH = 4000;
const LABEL = {
  goal: { lose: 'lose weight', maintain: 'stay at their weight', gain: 'gain weight' },
  activity: { sedentary: 'mostly sitting', light: 'lightly active', moderate: 'moderately active', active: 'very active', very_active: 'athlete level' },
  diet: { vegetarian: 'vegetarian', non_vegetarian: 'non-vegetarian', eggetarian: 'eggetarian (vegetarian plus eggs)', vegan: 'vegan' },
};

/** The conversation, checked: plain text turns, the member's question last. */
function readMessages(value) {
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, 'NO_QUESTION', 'Write a question first.');
  const turns = value.slice(-MAX_MESSAGES).map((m) => {
    const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'user' ? 'user' : null;
    const content = typeof m?.content === 'string' ? m.content.trim() : '';
    if (!role || !content) throw new HttpError(400, 'INVALID_VALUE', 'Each message needs a role and some text.');
    if (content.length > MAX_LENGTH) throw new HttpError(400, 'MESSAGE_TOO_LONG', `A message can be up to ${MAX_LENGTH} characters.`);
    return { role, content };
  });
  // A conversation starts with the person and ends with their question.
  while (turns.length && turns[0].role !== 'user') turns.shift();
  if (!turns.length || turns[turns.length - 1].role !== 'user') throw new HttpError(400, 'NO_QUESTION', 'Write a question first.');
  return turns;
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
    lines.push(`They are ${role === 'admin' ? 'the admin' : 'a dietitian'} on the gym's staff, not a member with a plan. Help them with their work: client questions, meal and training ideas, explanations.`);
    return lines.join('\n');
  }

  const [profile, care, goal, steps, drunk, training, pause, healthWithheld] = await Promise.all([
    profiles.get(user.id),
    coaching.status(user.id),
    targets.effective(user.id),
    activity.stepsForDay(user.id, day),
    water.summaryForDay(user.id, day),
    coaching.trainingFor(user.id, day),
    pauses.active(user.id),
    consents.isWithdrawn(user.id, 'health_data'),
  ]);
  const accepted = care.status === 'accepted';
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
  lines.push(accepted ? `Dietitian: ${care.dietitianName || 'assigned'} (reachable in the Chat tab)` : 'Dietitian: none assigned yet, so there is no personal plan.');

  const daily = [
    goal.calories ? `${goal.calories} kcal` : null,
    goal.proteinG ? `${goal.proteinG} g protein` : null,
    goal.waterMl ? `${goal.waterMl} ml water` : null,
    goal.steps ? `${goal.steps} steps` : null,
    goal.weeklyWorkouts ? `${goal.weeklyWorkouts} workouts a week` : null,
  ].filter(Boolean);
  if (daily.length) lines.push(`Daily targets: ${daily.join(', ')}`);
  lines.push(`So far today: ${drunk.totalMl} ml water${steps == null ? '' : `, ${steps} steps`}`);

  if (items.length) {
    lines.push("Today's diet plan from the dietitian:");
    for (const i of items) lines.push(`- ${i.mealSlot}: ${i.title}${i.details ? ` (${i.details})` : ''}${i.calories ? `, ${i.calories} kcal` : ''} [${i.done ? 'eaten' : 'not ticked yet'}]`);
  } else if (accepted) {
    lines.push("Today's diet plan: nothing planned for today.");
  }
  if (training) lines.push(`Today's workout from the dietitian: ${training.title}${training.durationMin ? `, ${training.durationMin} min` : ''}${training.instructions ? `. ${training.instructions}` : ''}`);
  return lines.join('\n');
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
  const { errors } = coach;
  try {
    const result = await coach.answer({
      about,
      messages,
      // The answer appears on the phone as it is written, over the live connection it already has.
      onText: requestId ? (text) => realtime.toUser(req.user.id, 'ai:delta', { requestId, text }) : undefined,
    });
    const reply = result.refused || !result.text
      ? fill(language, 'I can’t help with that one. Ask me something else about your food, training or routine.')
      : result.text;
    res.json({ reply });
  } catch (err) {
    // What went wrong is for the server log; the member gets one plain sentence.
    if (err instanceof errors.AuthenticationError || err instanceof errors.PermissionDeniedError) {
      console.error('[ai] the Anthropic key was refused. Check ANTHROPIC_API_KEY:', err.message);
      throw new HttpError(503, 'AI_NOT_CONFIGURED', 'The AI coach is not available right now. Please try again later.');
    }
    if (err instanceof errors.RateLimitError) {
      console.warn('[ai] Anthropic rate limit reached:', err.message);
      throw new HttpError(503, 'AI_BUSY', 'The AI coach is busy right now. Try again in a minute.');
    }
    if (err instanceof errors.APIError) {
      console.error(`[ai] Anthropic answered ${err.status}:`, err.message);
      throw new HttpError(502, 'AI_FAILED', 'The AI coach could not answer just now. Please try again.');
    }
    throw err;
  }
}

module.exports = { status, chat };
