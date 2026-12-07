/** Saved plans: a dietitian writes a plan once and keeps it, then adds it to clients from their pages. */
const templates = require('../models/plan-template.model');
const { HttpError } = require('../middleware/errors');
const { isUuid } = require('./validate');
const { readMeal, readWorkout } = require('./diet.controller');

const MAX_PLANS = 100;
const MAX_MEALS = 12;

/** GET /dietitian/plan-templates: this dietitian's own saved plans. */
async function list(req, res) {
  res.json({ plans: await templates.list(req.user.id) });
}

/** POST /dietitian/plan-templates { name, meals?, workout? } */
async function create(req, res) {
  const b = req.body ?? {};
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (name.length < 1 || name.length > 60) throw new HttpError(400, 'INVALID_NAME', 'Give the plan a name of up to 60 characters.');
  const meals = (Array.isArray(b.meals) ? b.meals : []).map((m, i) => readMeal(m, i + 1));
  if (meals.length > MAX_MEALS) throw new HttpError(400, 'TOO_MANY_MEALS', `Add up to ${MAX_MEALS} meals.`);
  const workout = b.workout ? readWorkout(b.workout) : null;
  if (!meals.length && !workout) throw new HttpError(400, 'NOTHING_TO_SAVE', 'Add at least one meal or a workout.');
  if ((await templates.count(req.user.id)) >= MAX_PLANS) throw new HttpError(400, 'TOO_MANY_PLANS', `You can keep up to ${MAX_PLANS} plans. Remove one first.`);
  res.status(201).json({ plan: await templates.create({ ownerId: req.user.id, name, meals, workout }) });
}

/** DELETE /dietitian/plan-templates/:id */
async function remove(req, res) {
  if (!isUuid(req.params.id)) throw new HttpError(404, 'NOT_FOUND', 'That plan was not found.');
  if (!(await templates.remove(req.params.id, req.user.id))) throw new HttpError(404, 'NOT_FOUND', 'That plan was not found.');
  res.json({ ok: true });
}

module.exports = { list, create, remove };
