/**
 * Calorie and protein RANGES for what a member ate. Foods are counted in household portions (a katori, a
 * piece, a glass), and how the dish was made nudges the range: how much oil, how much coconut. The result is
 * always a range, shown as "about 180 to 240 kcal": an estimate, never a measurement, so nobody is nudged to
 * trust a number that looks more exact than it is.
 */

/** How the dish was made. "usual" changes nothing. Only foods marked oil_matters / coconut_matters react. */
const OIL = { light: 0.9, usual: 1, heavy: 1.25 };
const COCONUT = { none: 0.9, usual: 1, extra: 1.15 };
const MAX_ITEMS = 12;

const round5 = (n) => Math.round(n / 5) * 5;
const round1 = (n) => Math.round(n * 10) / 10;

/**
 * The range for one item of a meal. `food` is a library row, `item` is { portionId, count, oil?, coconut? }.
 * Returns { error } for something the library does not allow, else the item with its range.
 */
function estimateItem(food, item) {
  const portion = food.portions.find((p) => p.id === item.portionId);
  if (!portion) return { error: 'PORTION' };
  const count = item.count;
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0.5 || count > 10 || Math.round(count * 2) !== count * 2) return { error: 'COUNT' };
  const oil = item.oil ?? 'usual';
  const coconut = item.coconut ?? 'usual';
  if (!(oil in OIL) || !(coconut in COCONUT)) return { error: 'STYLE' };
  const factor = (food.oilMatters ? OIL[oil] : 1) * (food.coconutMatters ? COCONUT[coconut] : 1);
  return {
    foodId: food.id,
    slug: food.slug,
    name: food.names.en,
    portionId: portion.id,
    unit: portion.unit,
    count,
    oil: food.oilMatters ? oil : null,
    coconut: food.coconutMatters ? coconut : null,
    kcalMin: round5(portion.kcal[0] * count * factor),
    kcalMax: round5(portion.kcal[1] * count * factor),
    proteinMin: round1(portion.protein[0] * count),
    proteinMax: round1(portion.protein[1] * count),
  };
}

/** The household measures a food can be counted in. */
const UNITS = ['katori', 'piece', 'cup', 'glass', 'plate', 'handful', 'ball', 'spoons2', 'each'];
const MAX_KCAL = 3000;
const MAX_PROTEIN = 200;

/** A low and a high number within 0 to `max`, low one first; null when it is not a pair of numbers. */
function readRange(value, max) {
  if (!Array.isArray(value) || value.length !== 2 || !value.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= max)) return null;
  return value[0] <= value[1] ? value : [value[1], value[0]];
}

/**
 * The range for a food that is not in the library: { name, unit, count, kcal: [low, high], protein: [low, high] },
 * the numbers being for ONE unit. The AI estimated them and the member checked them (POST /meals/analyze).
 */
function estimateCustom(item) {
  const name = typeof item.name === 'string' ? item.name.replace(/\s+/g, ' ').trim() : '';
  const kcal = readRange(item.kcal, MAX_KCAL);
  const protein = readRange(item.protein, MAX_PROTEIN);
  if (!name || name.length > 60 || !kcal || !protein) return { error: 'FOOD' };
  if (!UNITS.includes(item.unit)) return { error: 'PORTION' };
  const count = item.count;
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0.5 || count > 10 || Math.round(count * 2) !== count * 2) return { error: 'COUNT' };
  return {
    foodId: null,
    name,
    unit: item.unit,
    count,
    estimated: true,
    kcalMin: round5(kcal[0] * count),
    kcalMax: round5(kcal[1] * count),
    proteinMin: round1(protein[0] * count),
    proteinMax: round1(protein[1] * count),
  };
}

/** The total range for a list of items, from the foods in `libraryById`. Returns { items, totals } or { error }. */
function estimateMeal(libraryById, wanted) {
  if (!Array.isArray(wanted) || wanted.length < 1 || wanted.length > MAX_ITEMS) return { error: 'ITEMS' };
  const items = [];
  for (const w of wanted) {
    // No food id: a food outside the library, with its own numbers.
    const custom = w && w.foodId == null && w.name != null;
    const food = custom ? null : libraryById.get(w?.foodId);
    if (!custom && !food) return { error: 'FOOD' };
    const done = custom ? estimateCustom(w) : estimateItem(food, w);
    if (done.error) return done;
    items.push(done);
  }
  return {
    items,
    totals: {
      kcalMin: items.reduce((n, i) => n + i.kcalMin, 0),
      kcalMax: items.reduce((n, i) => n + i.kcalMax, 0),
      proteinMin: round1(items.reduce((n, i) => n + i.proteinMin, 0)),
      proteinMax: round1(items.reduce((n, i) => n + i.proteinMax, 0)),
    },
  };
}

/** "Idli x3, Sambar x1" for the meal's note when the member wrote none. */
const summary = (items) => items.map((i) => `${i.name} ×${i.count}`).join(', ').slice(0, 200);

module.exports = { OIL, COCONUT, MAX_ITEMS, UNITS, MAX_KCAL, MAX_PROTEIN, estimateItem, estimateMeal, summary };
