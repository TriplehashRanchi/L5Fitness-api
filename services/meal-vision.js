/**
 * Suggests what is on a plate from a meal photo, as foods and portions from the food library, for the member
 * to check and change. It only suggests: nothing is saved until the member confirms, and the calorie range is
 * worked out by the server from the library, never by the model. It switches on with the AI coach's key.
 */
const nutrition = require('./nutrition');
const { NAMES } = require('./language');
const { thinking } = require('./ai-coach');

/** The answer's shape: OpenAI holds the model to it exactly (strict structured output). */
const SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      description: 'The foods you can see on the plate, using only foods from the library. Empty if none.',
      items: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'The food\'s slug from the library.' },
          portionId: { type: 'string', description: 'One of that food\'s portion ids.' },
          count: { type: 'number', description: 'How many of that portion, in halves (0.5 to 10).' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
        required: ['slug', 'portionId', 'count', 'confidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
};

const SYSTEM = `You help a member of a gym's app in South India log a meal from a photo. Look at the plate and list the foods you can see, using ONLY foods from the library you are given (match by slug). Estimate how many household portions of each (a katori is a small bowl of about 150 ml; "each" means one piece or one item).
Rules: if you are not sure what something is, leave it out rather than guess. Never give calories or nutrition numbers: the app works them out. If the photo is not food, or you cannot see food clearly, report no items. The member will check and change what you suggest.`;

const libraryLines = (library) => library.map((f) => `${f.slug} | ${f.names.en} | portions: ${f.portions.map((p) => `${p.id} (${p.unit})`).join(', ')}`).join('\n');

/**
 * `client` is an OpenAI client. Returns { suggestions: [{ foodId, slug, name, portionId, count, confidence }], totals }.
 * Anything the model names that is not in the library is dropped. `language` is the member's app language.
 */
async function suggest({ client, model, imageUrl, library, language = 'en' }) {
  const response = await client.responses.create({
    model,
    store: false,
    ...thinking(model, 'low'),
    max_output_tokens: 4000,
    instructions: `${SYSTEM}\nThe member's app language is ${NAMES[language] ?? NAMES.en}. Any words meant for the member must be in that language. Slugs and portion ids stay exactly as written in the library.`,
    text: { format: { type: 'json_schema', name: 'report_meal', schema: SCHEMA, strict: true } },
    input: [{
      role: 'user',
      content: [
        { type: 'input_image', image_url: imageUrl, detail: 'high' },
        { type: 'input_text', text: `Library:\n${libraryLines(library)}\n\nWhat is on this plate?` },
      ],
    }],
  });
  let parsed = null;
  try {
    parsed = JSON.parse(response.output_text || 'null');
  } catch {
    parsed = null;
  }
  const call = { input: parsed };
  const bySlug = new Map(library.map((f) => [f.slug, f]));
  const suggestions = [];
  const seen = new Set();
  for (const raw of Array.isArray(call?.input?.items) ? call.input.items : []) {
    const food = bySlug.get(raw?.slug);
    if (!food || seen.has(food.slug)) continue;
    seen.add(food.slug);
    const portion = food.portions.find((p) => p.id === raw.portionId) ?? food.portions[0];
    const count = Math.min(10, Math.max(0.5, Math.round((Number(raw.count) || 1) * 2) / 2));
    suggestions.push({ foodId: food.id, slug: food.slug, name: food.names.en, portionId: portion.id, count, confidence: ['high', 'medium', 'low'].includes(raw.confidence) ? raw.confidence : 'low' });
  }
  const byId = new Map(library.map((f) => [f.id, f]));
  const estimate = suggestions.length ? nutrition.estimateMeal(byId, suggestions) : null;
  return { suggestions, totals: estimate && !estimate.error ? estimate.totals : null };
}

module.exports = { suggest, SCHEMA };
