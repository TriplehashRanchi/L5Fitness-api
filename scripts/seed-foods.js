/**
 * Loads the starter South Indian food library (db/data/foods.js). Foods already in the database are left
 * alone, so changes made in the console are never overwritten. `npm run seed:foods -- --update` replaces them
 * with the file's version.
 */
const env = require('../config/env');
const db = require('../services/db');
const { FOODS } = require('../db/data/foods');

const update = process.argv.includes('--update');

(async () => {
  const pool = db.createPool(env.databaseUrlDirect, { max: 1 });
  let added = 0;
  let changed = 0;
  try {
    let order = 0;
    for (const [slug, category, region, diet, names, portions, flags] of FOODS) {
      order += 10;
      const portionsJson = portions.map(({ id, unit, kcal, protein }) => ({ id, unit, kcal, protein }));
      const res = await pool.query(
        `insert into foods (slug, category, region, diet, names, portions, oil_matters, coconut_matters, notes, sort_order)
         values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10)
         on conflict (slug) ${update
           ? `do update set category = excluded.category, region = excluded.region, diet = excluded.diet, names = excluded.names, portions = excluded.portions,
              oil_matters = excluded.oil_matters, coconut_matters = excluded.coconut_matters, notes = excluded.notes, sort_order = excluded.sort_order, updated_at = now()`
           : 'do nothing'}
         returning (xmax = 0) as inserted`,
        [slug, category, region, diet, JSON.stringify(names), JSON.stringify(portionsJson), !!flags.oil, !!flags.coconut, flags.notes ?? null, order]
      );
      if (res.rows[0]?.inserted) added += 1;
      else if (res.rows[0]) changed += 1;
    }
    console.log(`Food library: ${added} added${update ? `, ${changed} updated` : ''}, ${FOODS.length} in the file.`);
  } finally {
    await pool.end();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
