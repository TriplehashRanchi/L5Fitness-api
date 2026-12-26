/** The weekly leaderboard as a member sees it, and their choice to be on it (services/points.js). */
const points = require('../services/points');
const streak = require('../services/streak');
const { HttpError } = require('../middleware/errors');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /me/leaderboard?scope=community|app&community=<id>&week=this|last → the board, the member's place, and
 * their own points this week. Without a scope: their community, or the whole app when they are in none.
 */
async function board(req, res) {
  const { scope, community, week } = req.query;
  if (scope != null && scope !== 'community' && scope !== 'app') throw new HttpError(400, 'INVALID_VALUE', '"scope" must be community or app.');
  if (week != null && week !== 'this' && week !== 'last') throw new HttpError(400, 'INVALID_VALUE', '"week" must be this or last.');
  if (community != null && !UUID.test(String(community))) throw new HttpError(400, 'INVALID_VALUE', '"community" must be an id.');
  res.json(await points.boardFor(req.user.id, { scope, cohortId: community, week }));
}

/** GET /me/score → { streak, xp } for the top of Home. */
async function score(req, res) {
  res.json(await points.scoreFor(req.user.id));
}

/** GET /me/streak → the Streak page: the streak, the best one and the days that count. */
async function streakPage(req, res) {
  res.json(await streak.pageFor(req.user.id));
}

/** PUT /me/leaderboard { hidden: boolean } → hides the member from every board, or shows them again. */
async function setVisibility(req, res) {
  const hidden = req.body?.hidden;
  if (typeof hidden !== 'boolean') throw new HttpError(400, 'INVALID_VALUE', '"hidden" must be true or false.');
  await points.setHidden(req.user.id, hidden);
  res.json({ hidden });
}

module.exports = { board, score, streakPage, setVisibility };
