/** The language a person chose in the app (PUT /me/language). */
const db = require('../services/db');

/** Their saved language, or English: for the admin, and for anyone who never chose (the web console never asks). */
async function languageOf(userId) {
  const { rows } = await db.query(`select language from members where user_id = $1 and role <> 'admin'`, [userId]);
  return rows[0]?.language ?? 'en';
}

module.exports = { languageOf };
