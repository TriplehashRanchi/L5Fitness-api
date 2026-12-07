/** The setup answers a dietitian needs, plus weight tracking. */
const db = require('../services/db');
const profiles = require('../models/body-profile.model');
const members = require('../models/member.model');
const realtime = require('../services/realtime');
const { fromRequest, fill } = require('../services/language');
const { HttpError } = require('../middleware/errors');
const { readDay, readToday } = require('./validate');

const GOALS = ['lose', 'maintain', 'gain'];
const SEXES = ['female', 'male', 'other'];
const ACTIVITY = ['sedentary', 'light', 'moderate', 'active', 'very_active'];
const DIETS = ['vegetarian', 'non_vegetarian', 'eggetarian', 'vegan'];

const readEnum = (value, list, name) => {
  if (!list.includes(value)) throw new HttpError(400, 'INVALID_VALUE', `Choose a valid ${name}.`);
  return value;
};

/** A number with at most one decimal, within a range: 72.5 */
function readKg(value, name, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw new HttpError(400, 'INVALID_NUMBER', `"${name}" must be a number from ${min} to ${max}.`);
  return Math.round(value * 10) / 10;
}

function readText(value, max, name) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, 'INVALID_VALUE', `"${name}" must be text.`);
  const text = value.trim();
  if (text.length > max) throw new HttpError(400, 'TEXT_TOO_LONG', `Keep "${name}" under ${max} characters.`);
  return text || null;
}

function ageOf(birthDate, now = new Date()) {
  const [y, m, d] = birthDate.split('-').map(Number);
  let age = now.getUTCFullYear() - y;
  if (now.getUTCMonth() + 1 < m || (now.getUTCMonth() + 1 === m && now.getUTCDate() < d)) age -= 1;
  return age;
}

/**
 * Why a dietitian must look at this member's screening answers before prescribing exercise or calorie
 * targets. Empty when nothing needs a look, or when a dietitian already reviewed these exact answers.
 * Written in `lang`.
 */
function reviewReasons(profile, lang = 'en') {
  if (profile.screeningReviewedAt) return [];
  const reasons = [];
  if (profile.pregnancyStatus === 'pregnant') reasons.push('Pregnant');
  if (profile.pregnancyStatus === 'breastfeeding') reasons.push('Breastfeeding');
  if (profile.hasInjury) reasons.push('Injury');
  if (profile.hasRestriction) reasons.push('Clinician restriction');
  if (profile.takesMedication) reasons.push('Takes medication');
  return reasons.map((reason) => fill(lang, reason));
}

const withAge = (profile, lang) => (profile ? { ...profile, age: ageOf(profile.birthDate), reviewReasons: reviewReasons(profile, lang) } : null);

const FASTING = ['none', 'ekadashi', 'ramadan', 'weekly', 'intermittent', 'other'];

/** How they eat: a fasting pattern and whether they work night shifts. A request without these (an older app) keeps what is saved. */
function readEating(b, existing) {
  if (!('fasting' in b) && !('shiftWork' in b)) return { fasting: existing?.fasting ?? null, shiftWork: existing?.shiftWork ?? null };
  return { fasting: b.fasting == null ? null : readEnum(b.fasting, FASTING, 'fasting pattern'), shiftWork: readYesNo(b.shiftWork, 'shiftWork') };
}

/** Where they live and whether they go to a gym. A request without these (an older app) keeps what is saved. */
function readPlace(b, existing) {
  const keep = (key) => (key in b ? undefined : existing?.[key] ?? null);
  return {
    city: keep('city') !== undefined ? keep('city') : readText(b.city, 80, 'city'),
    state: keep('state') !== undefined ? keep('state') : readText(b.state, 80, 'state'),
    goesToGym: keep('goesToGym') !== undefined ? keep('goesToGym') : readYesNo(b.goesToGym, 'goesToGym'),
  };
}

const SCREENING_KEYS = ['takesMedication', 'pregnancyStatus', 'hasInjury', 'injuryNotes', 'hasRestriction', 'restrictionNotes'];
const PREGNANCY = ['no', 'pregnant', 'breastfeeding'];

/** true, false, or null for "not answered". */
function readYesNo(value, name) {
  if (value == null) return null;
  if (typeof value !== 'boolean') throw new HttpError(400, 'INVALID_VALUE', `"${name}" must be yes or no.`);
  return value;
}

/**
 * The screening answers from a saved form. Every answer is optional: a missing one stays unknown (null),
 * never "no". Notes only count with a "yes", and pregnancy is only asked of women.
 * A request without any screening field (an older app) keeps what is already saved.
 */
function readScreening(b, sex, existing) {
  if (!SCREENING_KEYS.some((k) => k in b)) {
    return {
      takesMedication: existing?.takesMedication ?? null,
      pregnancyStatus: existing?.pregnancyStatus ?? null,
      hasInjury: existing?.hasInjury ?? null,
      injuryNotes: existing?.injuryNotes ?? null,
      hasRestriction: existing?.hasRestriction ?? null,
      restrictionNotes: existing?.restrictionNotes ?? null,
    };
  }
  const pregnancy = b.pregnancyStatus == null ? null : readEnum(b.pregnancyStatus, PREGNANCY, 'pregnancy answer');
  const hasInjury = readYesNo(b.hasInjury, 'hasInjury');
  const hasRestriction = readYesNo(b.hasRestriction, 'hasRestriction');
  return {
    takesMedication: readYesNo(b.takesMedication, 'takesMedication'),
    pregnancyStatus: sex === 'female' ? pregnancy : null,
    hasInjury,
    injuryNotes: hasInjury ? readText(b.injuryNotes, 300, 'injuryNotes') : null,
    hasRestriction,
    restrictionNotes: hasRestriction ? readText(b.restrictionNotes, 300, 'restrictionNotes') : null,
  };
}

/** GET /me/profile → { role, completed, profile, weightHistory } */
async function getProfile(req, res) {
  const [role, profile, history, onboarding] = await Promise.all([
    members.roleOf(req.user.id),
    profiles.get(req.user.id),
    profiles.weightHistory(req.user.id),
    db.query('select onboarding_completed_at from members where user_id = $1', [req.user.id]),
  ]);
  // Dietitians and the admin have no weight goal of their own, so they skip the member setup questions.
  res.json({ role, completed: !!profile || !!onboarding.rows[0]?.onboarding_completed_at || role !== 'member', profile: withAge(profile, fromRequest(req)), weightHistory: history });
}

/** PUT /me/profile: the setup form (and "Edit details" later). */
async function saveProfile(req, res) {
  const b = req.body ?? {};
  const day = readToday(b.day, 'day');
  const goal = readEnum(b.goal, GOALS, 'goal');
  const weightKg = readKg(b.weightKg, 'weightKg', 25, 300);
  let targetWeightKg = readKg(b.targetWeightKg, 'targetWeightKg', 25, 300);

  if (goal === 'lose' && targetWeightKg >= weightKg)
    throw new HttpError(400, 'INVALID_TARGET', 'To lose weight, your target must be lower than your current weight.');
  if (goal === 'gain' && targetWeightKg <= weightKg)
    throw new HttpError(400, 'INVALID_TARGET', 'To gain weight, your target must be higher than your current weight.');
  if (goal === 'maintain') {
    if (Math.abs(targetWeightKg - weightKg) > 5)
      throw new HttpError(400, 'INVALID_TARGET', 'To maintain your weight, your target should be within 5 kg of it.');
  }

  const birthDate = readDay(b.birthDate, 'birthDate');
  const age = ageOf(birthDate);
  if (age < 12 || age > 100) throw new HttpError(400, 'INVALID_AGE', 'Age must be between 12 and 100.');

  if (typeof b.shareWithDietitian !== 'boolean')
    throw new HttpError(400, 'INVALID_VALUE', 'Say whether you agree to share this with your dietitian.');

  const sex = readEnum(b.sex, SEXES, 'sex');
  const existing = await profiles.get(req.user.id);
  const screening = { ...readScreening(b, sex, existing), ...readEating(b, existing), ...readPlace(b, existing) };
  const profile = await profiles.save(
    req.user.id,
    {
      ...screening,
      goal,
      sex,
      birthDate,
      heightCm: readKg(b.heightCm, 'heightCm', 100, 250),
      weightKg,
      targetWeightKg,
      activityLevel: readEnum(b.activityLevel, ACTIVITY, 'activity level'),
      dietType: readEnum(b.dietType, DIETS, 'diet type'),
      allergies: readText(b.allergies, 300, 'allergies'),
      medicalNotes: readText(b.medicalNotes, 500, 'medicalNotes'),
      shareWithDietitian: b.shareWithDietitian,
    },
    day
  );
  // Sharing switched off (or on): whoever sits in this member's chat is asked again whether they may.
  void realtime.resetMember(req.user.id);
  // New health answers may need a dietitian's review: bring the work queue up to date.
  require('../services/rules').refreshMember(req.user.id);
  res.json({ completed: true, profile: withAge(profile, fromRequest(req)), weightHistory: await profiles.weightHistory(req.user.id) });
}

/** POST /me/weight { weightKg, day } */
async function addWeight(req, res) {
  const weightKg = readKg(req.body?.weightKg, 'weightKg', 25, 300);
  const day = readToday(req.body?.day, 'day');
  const entry = await profiles.addWeight(req.user.id, weightKg, day);
  if (!entry) throw new HttpError(409, 'PROFILE_REQUIRED', 'Finish your profile setup first.');
  res.status(201).json({
    entry,
    profile: withAge(await profiles.get(req.user.id), fromRequest(req)),
    weightHistory: await profiles.weightHistory(req.user.id),
  });
}

// Completing onboarding does not invent body measurements or consent.
async function completeOnboarding(req, res) {
  await db.query('update members set onboarding_completed_at = coalesce(onboarding_completed_at, now()) where user_id = $1', [req.user.id]);
  return getProfile(req, res);
}

module.exports = { completeOnboarding, getProfile, saveProfile, addWeight, ageOf, withAge, reviewReasons };
