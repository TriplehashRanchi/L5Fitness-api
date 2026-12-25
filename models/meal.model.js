const db = require('../services/db');

const SELECT = `m.id, m.meal_type as "mealType", m.note, m.local_day::text as "day",
  m.eaten_at as "eatenAt", u.object_key as "photoKey", m.items,
  m.kcal_min as "kcalMin", m.kcal_max as "kcalMax", m.protein_min::float8 as "proteinMin", m.protein_max::float8 as "proteinMax",
  m.replaces_item_id as "replacesItemId", m.is_extra as "isExtra"`;

/**
 * Throws a Postgres 23505 error when the photo already belongs to another meal (or the planned item already has
 * something eaten in its place). `replacesItemId` is a planned item this was eaten instead of: it is ticked in the
 * same step, so the plan never shows one without the other.
 */
async function create({ userId, mealType, note, uploadId, day, eatenAt, items = null, totals = null, replacesItemId = null, isExtra = false }) {
  const id = await db.transaction(async (client) => {
    const { rows } = await client.query(
      `insert into meals (user_id, meal_type, note, upload_id, local_day, eaten_at, items, kcal_min, kcal_max, protein_min, protein_max, replaces_item_id, is_extra)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13) returning id`,
      [userId, mealType, note, uploadId, day, eatenAt, items ? JSON.stringify(items) : null,
       totals?.kcalMin ?? null, totals?.kcalMax ?? null, totals?.proteinMin ?? null, totals?.proteinMax ?? null, replacesItemId, isExtra]
    );
    if (replacesItemId)
      await client.query('insert into diet_completions (item_id, member_id) values ($1, $2) on conflict (item_id) do nothing', [replacesItemId, userId]);
    return rows[0].id;
  });
  return findForUser(id, userId);
}

async function findForUser(id, userId) {
  const { rows } = await db.query(
    `select ${SELECT}, m.upload_id as "uploadId" from meals m
     left join uploads u on u.id = m.upload_id where m.id = $1 and m.user_id = $2`,
    [id, userId]
  );
  return rows[0] ?? null;
}

const listForDay = async (userId, day) =>
  (
    await db.query(
      `select ${SELECT} from meals m left join uploads u on u.id = m.upload_id
       where m.user_id = $1 and m.local_day = $2 order by m.eaten_at limit 50`,
      [userId, day]
    )
  ).rows;

/** Removes a meal. When it stood in for a planned item, that item is open again. */
async function remove(id, userId) {
  return db.transaction(async (client) => {
    const { rows } = await client.query('delete from meals where id = $1 and user_id = $2 returning replaces_item_id as item', [id, userId]);
    if (rows[0]?.item) await client.query('delete from diet_completions where item_id = $1 and member_id = $2', [rows[0].item, userId]);
    return rows.length > 0;
  });
}

module.exports = { create, findForUser, listForDay, remove };
