/** The food library: South Indian dishes with household portions and calorie ranges. */
const db = require('../services/db');

const COLUMNS = `id, slug, category, region, diet, names, portions, oil_matters as "oilMatters", coconut_matters as "coconutMatters",
  notes, active, sort_order as "sortOrder", updated_at as "updatedAt"`;

async function list({ onlyActive = true } = {}) {
  const { rows } = await db.query(`select ${COLUMNS} from foods ${onlyActive ? 'where active' : ''} order by active desc, category, sort_order, names->>'en'`);
  return rows;
}

async function byIds(ids) {
  if (!ids.length) return new Map();
  const { rows } = await db.query(`select ${COLUMNS} from foods where id = any($1::uuid[]) and active`, [ids]);
  return new Map(rows.map((r) => [r.id, r]));
}

/** { id → names in every language } for the foods of saved meals, switched off ones included. */
async function namesFor(ids) {
  if (!ids.length) return new Map();
  const { rows } = await db.query('select id, names from foods where id = any($1::uuid[])', [ids]);
  return new Map(rows.map((r) => [r.id, r.names]));
}

async function get(id) {
  const { rows } = await db.query(`select ${COLUMNS} from foods where id = $1`, [id]);
  return rows[0] ?? null;
}

async function save(id, f) {
  const values = [f.slug, f.category, f.region, f.diet, JSON.stringify(f.names), JSON.stringify(f.portions), f.oilMatters, f.coconutMatters, f.notes, f.active, f.sortOrder];
  if (id) {
    await db.query(
      `update foods set slug = $2, category = $3, region = $4, diet = $5, names = $6::jsonb, portions = $7::jsonb, oil_matters = $8,
         coconut_matters = $9, notes = $10, active = $11, sort_order = $12, updated_at = now() where id = $1`,
      [id, ...values]
    );
    return get(id);
  }
  const { rows } = await db.query(
    `insert into foods (slug, category, region, diet, names, portions, oil_matters, coconut_matters, notes, active, sort_order)
     values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11) returning id`, values);
  return get(rows[0].id);
}

module.exports = { list, byIds, namesFor, get, save };
