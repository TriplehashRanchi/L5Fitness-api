/**
 * What L5 Coach can do in the app for a member, as OpenAI function tools (see services/ai-coach.js).
 *
 * Every tool works only on the member asking, through the same models the app's own screens use, and
 * each change is recorded in `actions` so the app can show it under the answer with an undo button.
 * The coach never writes calories of its own: a meal's range is worked out from the food library.
 */
const db = require('./db');
const nutrition = require('./nutrition');
const water = require('../models/water.model');
const diet = require('../models/diet.model');
const profiles = require('../models/body-profile.model');
const targets = require('../models/targets.model');
const meals = require('../models/meal.model');
const foods = require('../models/food.model');
const activity = require('../models/activity.model');
const coaching = require('../models/coaching.model');
const { isUuid, readDay, addDays } = require('../controllers/validate');

const MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack'];

/** A tool's mistake the model should read and fix (a wrong id, a number out of range). */
class ToolError extends Error {}

// The food library changes rarely; it is read again every few minutes.
let library = { at: 0, rows: [] };
async function foodLibrary() {
  if (Date.now() - library.at > 5 * 60_000) library = { at: Date.now(), rows: await foods.list() };
  return library.rows;
}

const words = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);

/** Foods whose name (in any language) or slug matches the words of the query, best first. */
async function searchFoods(query) {
  const wanted = words(query);
  if (!wanted.length) return [];
  const scored = [];
  for (const f of await foodLibrary()) {
    const hay = words([f.slug.replace(/_/g, ' '), ...Object.values(f.names ?? {})].join(' '));
    const hits = wanted.filter((w) => hay.some((h) => h.startsWith(w) || (w.length > 3 && h.includes(w)))).length;
    if (hits) scored.push({ f, score: hits / wanted.length });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 8).map(({ f }) => ({
    slug: f.slug,
    name: f.names.en,
    category: f.category,
    diet: f.diet,
    portions: f.portions.map((p) => ({ id: p.id, unit: p.unit, kcal: `${p.kcal[0]}-${p.kcal[1]}`, proteinG: `${p.protein[0]}-${p.protein[1]}` })),
  }));
}

/** Day by day: water, steps, meals logged, plan ticked; and the weigh-ins. */
async function history(userId, day, days) {
  const from = addDays(day, -(days - 1));
  const [w, s, m, p, kg, goal] = await Promise.all([
    db.query(`select local_day::text as day, sum(amount_ml)::int as ml from water_logs where user_id = $1 and local_day between $2 and $3 group by 1`, [userId, from, day]),
    activity.stepsBetween(userId, from, day),
    db.query(`select local_day::text as day, count(*)::int as n, sum(kcal_min)::int as kmin, sum(kcal_max)::int as kmax, sum(protein_min)::float8 as pmin, sum(protein_max)::float8 as pmax
              from meals where user_id = $1 and local_day between $2 and $3 group by 1`, [userId, from, day]),
    db.query(`select i.plan_day::text as day, count(i.id)::int as total, count(c.item_id)::int as done
              from diet_items i left join diet_completions c on c.item_id = i.id
              where i.member_id = $1 and i.plan_day between $2 and $3 group by 1`, [userId, from, day]),
    db.query(`select local_day::text as day, weight_kg::float8 as kg from weight_logs where user_id = $1 and local_day between $2 and $3 order by local_day, created_at`, [userId, from, day]),
    targets.effective(userId),
  ]);
  const by = (rows) => new Map(rows.map((r) => [r.day, r]));
  const water_ = by(w.rows), meal_ = by(m.rows), plan_ = by(p.rows);
  return {
    from,
    to: day,
    targets: { calories: goal.calories ?? null, proteinG: goal.proteinG ?? null, waterMl: goal.waterMl ?? null, steps: goal.steps ?? null },
    days: s.map(({ day: d, steps }) => {
      const meal = meal_.get(d);
      const plan = plan_.get(d);
      return {
        day: d,
        waterMl: water_.get(d)?.ml ?? 0,
        steps,
        mealsLogged: meal ? { count: meal.n, kcal: meal.kmin != null ? `${meal.kmin}-${meal.kmax}` : null, proteinG: meal.pmin != null ? `${Math.round(meal.pmin)}-${Math.round(meal.pmax)}` : null } : null,
        planTicked: plan ? `${plan.done}/${plan.total}` : null,
      };
    }),
    weighIns: kg.rows,
  };
}

/**
 * The tools for one question. `day` is the member's own today. Members get everything; staff (who have no
 * plan of their own) get none. Changes made are pushed onto `actions`.
 */
function forMember({ userId, day, accepted, aiPlans = false, actions }) {
  const tool = (name, description, properties, run) => ({
    name,
    description,
    parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    run: async (args) => {
      try {
        return await run(args);
      } catch (err) {
        if (err instanceof ToolError) return { error: err.message };
        throw Object.assign(err, { expose: false });
      }
    },
  });

  const replanTool = aiPlans
    ? [tool('replan_today', 'Rewrite the rest of TODAY\'s meals and workout around something they told you (fever or illness, an injury, period pain, only 20 minutes, eating out tonight, travelling). Meals they already ticked as eaten stay. Use when they ask or agree. When the problem will LAST (an injury or pain for weeks, a new diagnosis or medicine, their doctor\'s advice, pregnancy, a new food rule), set lasting: it is remembered and the rest of their month is rewritten around it.',
        {
          reason: { type: 'string', description: 'What changed, in their words, e.g. "fever since morning", "only 20 minutes, at home", "knee pain, doctor said no squats for 6 weeks".' },
          lasting: { type: 'boolean', description: 'true when it will go on for days or weeks and the coming weeks\' plans should change too; false for today only.' },
        },
        async ({ reason, lasting }) => {
          // Required here, not at the top: the planner itself uses this file.
          const planner = require('./ai-planner');
          const out = await planner.replan(userId, day, reason, { lasting: lasting === true });
          if (out.error) throw new ToolError(out.error);
          actions.push({ kind: 'replan', id: day, day, summary: out.summary });
          return out;
        })]
    : [];

  return [
    ...replanTool,
    tool('log_water', 'Log water the person has drunk today. Use when they say they drank water (1 glass is about 250 ml, a bottle usually 500 ml or 1 L).',
      { amount_ml: { type: 'integer', description: 'How much, in ml (50 to 2000).' } },
      async ({ amount_ml }) => {
        if (!Number.isInteger(amount_ml) || amount_ml < 50 || amount_ml > 2000) throw new ToolError('amount_ml must be between 50 and 2000. Log a bigger amount in parts.');
        const entry = await water.add({ userId, amountMl: amount_ml, day });
        const [total, goal] = await Promise.all([water.summaryForDay(userId, day), targets.effective(userId)]);
        actions.push({ kind: 'water', id: entry.id, day, amountMl: amount_ml });
        return { logged: true, todayTotalMl: total.totalMl, goalMl: goal.waterMl ?? null };
      }),

    tool('log_weight', 'Record the person\'s body weight as weighed today. Use only when they tell you their weight now.',
      { weight_kg: { type: 'number', description: 'Kilograms, e.g. 72.4' } },
      async ({ weight_kg }) => {
        if (typeof weight_kg !== 'number' || weight_kg < 25 || weight_kg > 300) throw new ToolError('weight_kg must be between 25 and 300.');
        const before = (await profiles.get(userId))?.weightKg ?? null;
        const entry = await profiles.addWeight(userId, Math.round(weight_kg * 10) / 10, day);
        if (!entry) throw new ToolError('They have not finished their profile yet, so weight cannot be saved. Tell them to finish it in the Profile tab.');
        actions.push({ kind: 'weight', id: entry.id, day, weightKg: entry.weightKg });
        return { logged: true, weightKg: entry.weightKg, previousKg: before };
      }),

    tool('mark_plan_item', 'Tick (or untick) an item of TODAY\'s diet plan from the dietitian as eaten. item_id comes from "Today\'s diet plan" in About this person.',
      { item_id: { type: 'string' }, done: { type: 'boolean', description: 'true = eaten, false = take the tick back' } },
      async ({ item_id, done }) => {
        if (!accepted) throw new ToolError('They have no diet plan from a dietitian yet.');
        const item = isUuid(item_id) ? (await diet.itemsForDay(userId, day)).find((i) => i.id === item_id) : null;
        if (!item) throw new ToolError('That item is not in today\'s plan. Use an id from Today\'s diet plan.');
        await diet.setDone(item.id, userId, done);
        actions.push({ kind: 'plan', id: item.id, day, title: item.title, done });
        return { ok: true, title: item.title, done };
      }),

    tool('find_foods', 'Search the app\'s food library (mostly Indian dishes, with household portions). Use before log_meal to get slugs and portion ids.',
      { query: { type: 'string', description: 'One food, in any language, e.g. "masala dosa", "paneer", "chai"' } },
      async ({ query }) => {
        const found = await searchFoods(query);
        return found.length ? { foods: found } : { foods: [], note: 'Nothing matched. Try another name or a simpler word.' };
      }),

    tool('log_meal', 'Log a meal the person has eaten, from food library items (get slugs and portion ids from find_foods first). The app works out the calorie range.',
      {
        meal_type: { type: 'string', enum: MEAL_TYPES },
        items: {
          type: 'array',
          description: 'What they ate, 1 to 12 foods.',
          items: {
            type: 'object',
            properties: {
              slug: { type: 'string' },
              portion_id: { type: 'string' },
              count: { type: 'number', description: 'How many of that portion, in halves (0.5 to 10).' },
            },
            required: ['slug', 'portion_id', 'count'],
            additionalProperties: false,
          },
        },
      },
      async ({ meal_type, items }) => {
        if (!MEAL_TYPES.includes(meal_type)) throw new ToolError('meal_type must be breakfast, lunch, dinner or snack.');
        const lib = await foodLibrary();
        const bySlug = new Map(lib.map((f) => [f.slug, f]));
        const missing = (items ?? []).filter((i) => !bySlug.has(i?.slug)).map((i) => i?.slug);
        if (missing.length) throw new ToolError(`Not in the library: ${missing.join(', ')}. Use find_foods for the right slug, or leave it out.`);
        const wanted = items.map((i) => ({ foodId: bySlug.get(i.slug).id, portionId: i.portion_id, count: Math.min(10, Math.max(0.5, Math.round(Number(i.count) * 2) / 2)) }));
        const done = nutrition.estimateMeal(new Map(lib.map((f) => [f.id, f])), wanted);
        if (done.error) throw new ToolError(done.error === 'PORTION' ? 'One portion_id is not one of that food\'s portions. Check find_foods.' : `The meal could not be added (${done.error}).`);
        const meal = await meals.create({ userId, mealType: meal_type, note: nutrition.summary(done.items), uploadId: null, day, eatenAt: new Date(), items: done.items, totals: done.totals });
        const range = (a, b, unit) => `${a}-${b}${unit}`;
        actions.push({ kind: 'meal', id: meal.id, day, mealType: meal_type, name: nutrition.summary(done.items), kcal: range(done.totals.kcalMin, done.totals.kcalMax, '') });
        return { logged: true, meal: nutrition.summary(done.items), kcal: range(done.totals.kcalMin, done.totals.kcalMax, ' kcal'), proteinG: range(done.totals.proteinMin, done.totals.proteinMax, ' g') };
      }),

    tool('get_history', 'Their day-by-day record for recent days: water, steps, meals logged (calorie range), diet plan items ticked, and weigh-ins. Use for progress, trends, "how was my week".',
      { days: { type: 'integer', description: 'How many days back including today, 3 to 60.' } },
      async ({ days }) => history(userId, day, Math.min(60, Math.max(3, Number(days) || 7)))),

    tool('get_plan', 'Their diet plan and workout from the dietitian for another day (e.g. tomorrow or yesterday).',
      { day: { type: 'string', description: 'YYYY-MM-DD' } },
      async ({ day: wanted }) => {
        let d;
        try {
          d = readDay(wanted);
        } catch {
          throw new ToolError('day must be a date written YYYY-MM-DD.');
        }
        if (!accepted) return { plan: null, note: 'No dietitian plan yet.' };
        const [items, training] = await Promise.all([diet.itemsForDay(userId, d), coaching.trainingFor(userId, d)]);
        return {
          day: d,
          diet: items.map((i) => ({ slot: i.mealSlot, title: i.title, details: i.details, calories: i.calories, eaten: i.done })),
          workout: training ? { title: training.title, minutes: training.durationMin, instructions: training.instructions } : null,
        };
      }),
  ];
}

module.exports = { forMember, searchFoods, history, ToolError };
