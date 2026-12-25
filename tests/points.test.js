/** Points for a day and ranking (services/points-rule.js, no database) and the board's shape (services/points.js). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { score, rank, DAY_CAP } = require('../services/points-rule');

const day = (over = {}) => ({
  dietTotal: 4, dietDone: 0, training: false, trainingDone: false,
  waterMl: 0, waterGoalMl: 2500, steps: 0, stepGoal: 8000, checkedIn: false, streak: 0, ...over,
});

test('an empty day earns nothing', () => {
  assert.deepEqual(score(day()), { points: 0, detail: { plan: 0, bonus: 0, water: 0, steps: 0, checkin: 0, streak: 0 } });
});

test('ticks earn 10 each, like the Daily quest, and the bonus needs every one', () => {
  assert.equal(score(day({ dietDone: 3 })).points, 30);
  assert.equal(score(day({ dietDone: 4 })).points, 40 + 50);
  // A planned workout is one more thing to tick before the bonus.
  assert.equal(score(day({ dietDone: 4, training: true })).points, 40);
  assert.equal(score(day({ dietDone: 4, training: true, trainingDone: true })).points, 50 + 50);
  // No plan at all: no bonus for "finishing" nothing.
  assert.equal(score(day({ dietTotal: 0 })).detail.bonus, 0);
});

test('a meal swapped for something else earns 5 instead of 10, and the day can still be finished', () => {
  assert.equal(score(day({ dietDone: 1, dietSwapped: 1 })).points, 5);
  assert.equal(score(day({ dietDone: 4, dietSwapped: 1 })).points, 35 + 50);
  assert.equal(score(day({ dietDone: 0, dietSwapped: 2 })).points, 0);
});

test('water and steps are measured against the member\'s own targets', () => {
  assert.equal(score(day({ waterMl: 1250 })).detail.water, 10);
  assert.equal(score(day({ waterMl: 9000 })).detail.water, 20);
  // A small step goal reached scores the same as a big one reached.
  assert.equal(score(day({ steps: 4000, stepGoal: 4000 })).detail.steps, score(day({ steps: 12000, stepGoal: 12000 })).detail.steps);
  assert.equal(score(day({ steps: null })).detail.steps, 0);
  assert.equal(score(day({ steps: 5000, stepGoal: 0 })).detail.steps, 0);
});

test('check-in and streak bonuses', () => {
  assert.equal(score(day({ checkedIn: true })).points, 10);
  assert.equal(score(day({ checkedIn: true, streak: 6 })).detail.streak, 0);
  assert.equal(score(day({ checkedIn: true, streak: 7 })).detail.streak, 50);
  assert.equal(score(day({ checkedIn: true, streak: 14 })).detail.streak, 50);
  assert.equal(score(day({ checkedIn: true, streak: 30 })).detail.streak, 200);
  assert.equal(score(day({ checkedIn: true, streak: 210 })).detail.streak, 250);
});

test('a day is capped before streak bonuses', () => {
  const big = score(day({ dietTotal: 20, dietDone: 20, waterMl: 3000, steps: 9000, checkedIn: true, streak: 7 }));
  assert.equal(big.points, DAY_CAP + 50);
  // More ticks than planned items never count.
  assert.equal(score(day({ dietTotal: 2, dietDone: 5 })).detail.plan, 20);
});

test('equal points share a rank', () => {
  const ranked = rank([{ name: 'b', points: 50 }, { name: 'a', points: 90 }, { name: 'c', points: 50 }, { name: 'd', points: 10 }]);
  assert.deepEqual(ranked.map((r) => [r.name, r.rank]), [['a', 1], ['b', 2], ['c', 2], ['d', 4]]);
  assert.deepEqual(rank([]), []);
});

test('the board shows how far each person moved since yesterday', () => {
  const { shape } = require('../services/points');
  const now = rank([{ memberId: 'a', points: 90 }, { memberId: 'b', points: 80 }, { memberId: 'c', points: 70 }, { memberId: 'd', points: 5 }]);
  const before = rank([{ memberId: 'b', points: 60 }, { memberId: 'c', points: 50 }, { memberId: 'a', points: 40 }]);
  const board = shape(now, 'a', before);
  assert.deepEqual(board.top.map((r) => r.move), [2, -1, -1, null]);
  assert.equal(board.me.move, 2);
  // No comparison (Monday, or last week): no arrows.
  assert.deepEqual(shape(now, 'a').top.map((r) => r.move), [null, null, null, null]);
});
