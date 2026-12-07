const db = require('../services/db');

const COLUMNS = `id, name, meals, workout, created_at as "createdAt"`;

/** A dietitian's own saved plans, newest first. */
async function list(ownerId) {
  const { rows } = await db.query(`select ${COLUMNS} from plan_templates where owner_id = $1 order by created_at desc limit 200`, [ownerId]);
  return rows;
}

async function create({ ownerId, name, meals, workout }) {
  const { rows } = await db.query(
    `insert into plan_templates (owner_id, name, meals, workout) values ($1, $2, $3::jsonb, $4::jsonb) returning ${COLUMNS}`,
    [ownerId, name, JSON.stringify(meals), workout ? JSON.stringify(workout) : null]
  );
  return rows[0];
}

/** Only the owner can remove a plan. Returns whether one was removed. */
async function remove(id, ownerId) {
  const { rowCount } = await db.query('delete from plan_templates where id = $1 and owner_id = $2', [id, ownerId]);
  return rowCount > 0;
}

async function count(ownerId) {
  const { rows } = await db.query('select count(*)::int as n from plan_templates where owner_id = $1', [ownerId]);
  return rows[0].n;
}

module.exports = { list, create, remove, count };
