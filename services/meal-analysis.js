/**
 * Gives every logged meal its calories, without the member doing anything. A meal saved with only a photo or a
 * note is looked at just after it is saved, tried again by the ten-minute job if that fails, and once more
 * before the day is closed at midnight. What a member chose or corrected themselves is never changed: only a
 * meal with no calories is filled in, and foods missing from the food list are added beside theirs.
 */
const calorie = require('../models/calorie.model');
const foods = require('../models/food.model');
const coach = require('./ai-coach');
const vision = require('./meal-vision');
const nutrition = require('./nutrition');
const storage = require('./storage');

const round1 = (n) => Math.round(n * 10) / 10;
const sum = (items, key) => items.reduce((n, i) => n + (Number(i[key]) || 0), 0);

/** Looks at one meal. Returns 'done', 'none', 'failed', or null when another server has it. */
async function look(meal) {
  if (!(await calorie.claimMeal(meal.id))) return null;
  try {
    const only = Array.isArray(meal.onlyFoods) && meal.onlyFoods.length ? meal.onlyFoods : null;
    const library = await foods.list();
    const found = await vision.analyze({
      client: coach.getClient(), model: coach.MODEL, library, language: meal.language, userId: meal.userId,
      text: only ? null : meal.note, only, imageUrl: meal.photoKey ? await storage.signDownload(meal.photoKey) : null,
    });
    const byId = new Map(library.map((f) => [f.id, f]));
    const added = found.length ? nutrition.estimateMeal(byId, found.map(({ foodId, portionId, name, unit, count, kcal, protein }) => (foodId ? { foodId, portionId, count } : { name, unit, count, kcal, protein }))) : null;
    if (!added || added.error) {
      await calorie.nothingFound(meal.id);
      return 'none';
    }
    const items = [...(only ? meal.items ?? [] : []), ...added.items].slice(0, nutrition.MAX_ITEMS);
    const totals = { kcalMin: sum(items, 'kcalMin'), kcalMax: sum(items, 'kcalMax'), proteinMin: round1(sum(items, 'proteinMin')), proteinMax: round1(sum(items, 'proteinMax')) };
    await calorie.saveFound(meal.id, { items, totals, note: nutrition.summary(items) });
    return 'done';
  } catch (err) {
    console.error('[meal-analysis] could not read a meal:', err.message);
    await calorie.mealFailed(meal.id).catch(() => {});
    return 'failed';
  }
}

/** Looks at the meals that are waiting (all, one member's day, or one meal). Returns how many were read. */
async function run(which = {}) {
  if (!coach.enabled() || !(await calorie.ready())) return 0;
  let read = 0;
  for (const meal of await calorie.waitingMeals(which)) if ((await look(meal)) === 'done') read++;
  return read;
}

/** After a meal is saved: never holds up or fails the request. `unlisted`: foods in the photo the food list lacks. */
async function mealSaved(meal, unlisted = []) {
  try {
    if (!coach.enabled() || !(await calorie.ready())) return;
    if (unlisted.length) await calorie.queueFoods(meal.id, unlisted);
    else if (meal.kcalMin != null) return;
    // The hourly limit on AI questions counts here too; over it, the job looks at the meal later.
    if (coach.waitMinutes(meal.userId) != null) return;
    coach.countQuestion(meal.userId);
    await run({ mealId: meal.id });
  } catch (err) {
    console.error('[meal-analysis] could not start:', err.message);
  }
}

module.exports = { run, look, mealSaved };
