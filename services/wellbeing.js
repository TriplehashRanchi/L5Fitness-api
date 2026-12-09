/**
 * What the member's daily check-ins (sleep, energy, hunger, stress, alcohol) say over time: the last 30
 * days, this week against last week, links between them worked out here (energy on drinking days, energy
 * and hunger after short nights, how much of the plan they follow on stressful days), and L5 Coach's read
 * of it all in their language.
 *
 * Tokens: the numbers are worked out in code; the AI only writes the read, and only when it is due (3 new
 * check-ins since the last one, a week has passed with something new, or the language changed). One read is
 * kept per member, so opening the screen again costs nothing.
 */
const db = require('./db');
const coach = require('./ai-coach');
const profiles = require('../models/body-profile.model');
const { NAMES } = require('./language');
const { addDays } = require('../controllers/validate');

const MIN_CHECKINS = 3;     // check-ins in the last 14 days before there is anything to read
const NEW_FOR_READ = 3;     // new check-ins that make the read due again
const WEEK_MS = 7 * 86_400_000;

const round1 = (n) => (n == null || Number.isNaN(n) ? null : Math.round(n * 10) / 10);
const avg = (list) => (list.length ? round1(list.reduce((a, b) => a + b, 0) / list.length) : null);
const answered = (c) => c.sleepHours != null || c.sleepQuality != null || c.energy != null || c.hunger != null || c.stress != null || c.alcoholDrinks != null;

/** Each day of the last `days` (oldest first): the check-in (or nulls) and how much of the plan was ticked. */
async function daysOf(memberId, today, days = 30) {
  const from = addDays(today, -(days - 1));
  const [checks, plan] = await Promise.all([
    db.query(
      `select local_day::text as day, sleep_hours::float8 as "sleepHours", sleep_quality as "sleepQuality", energy, hunger, stress,
              alcohol_drinks as "alcoholDrinks"
       from daily_checkins where member_id = $1 and local_day between $2 and $3`, [memberId, from, today]),
    db.query(
      `select i.plan_day::text as day, count(*)::int planned, count(c.item_id)::int done
       from diet_items i left join diet_completions c on c.item_id = i.id
       where i.member_id = $1 and i.plan_day between $2 and $3 group by i.plan_day`, [memberId, from, today]),
  ]);
  const byDay = new Map(checks.rows.filter(answered).map((c) => [c.day, c]));
  const planBy = new Map(plan.rows.map((p) => [p.day, p]));
  return Array.from({ length: days }, (_, n) => {
    const day = addDays(from, n);
    const c = byDay.get(day);
    const p = planBy.get(day);
    return {
      day,
      checkedIn: !!c,
      sleepHours: c?.sleepHours ?? null, sleepQuality: c?.sleepQuality ?? null, energy: c?.energy ?? null,
      hunger: c?.hunger ?? null, stress: c?.stress ?? null, alcoholDrinks: c?.alcoholDrinks ?? null,
      planPercent: p?.planned ? Math.round((p.done / p.planned) * 100) : null,
    };
  });
}

/** Averages for a run of days (only days that answered each question). */
function summary(days) {
  const pick = (k) => days.map((d) => d[k]).filter((v) => v != null);
  const drinks = pick('alcoholDrinks');
  return {
    checkins: days.filter((d) => d.checkedIn).length,
    sleepHours: avg(pick('sleepHours')), sleepQuality: avg(pick('sleepQuality')), energy: avg(pick('energy')),
    hunger: avg(pick('hunger')), stress: avg(pick('stress')),
    alcoholDrinks: drinks.length ? drinks.reduce((a, b) => a + b, 0) : null,
    drinkDays: drinks.filter((n) => n > 0).length,
  };
}

/**
 * Links between the answers, each only with at least 2 days on both sides: { kind, a, b, days } where a is
 * the average in the named situation and b on the other days.
 *   alcoholEnergy  energy on days with alcohol in the last 24 h vs days without
 *   sleepEnergy    energy after under 6 h of sleep vs 7 h or more
 *   sleepHunger    hunger after under 6 h of sleep vs 7 h or more
 *   stressPlan     % of the plan ticked on stressful days (4-5) vs calm days (1-2)
 */
function links(days) {
  const out = [];
  const compare = (kind, inA, inB, value) => {
    const a = days.filter((d) => inA(d) && value(d) != null).map(value);
    const b = days.filter((d) => inB(d) && value(d) != null).map(value);
    const r = (n) => (kind === 'stressPlan' ? Math.round(n) : n);
    if (a.length >= 2 && b.length >= 2) out.push({ kind, a: r(avg(a)), b: r(avg(b)), days: a.length + b.length });
  };
  compare('alcoholEnergy', (d) => d.alcoholDrinks > 0, (d) => d.alcoholDrinks === 0, (d) => d.energy);
  compare('sleepEnergy', (d) => d.sleepHours != null && d.sleepHours < 6, (d) => d.sleepHours >= 7, (d) => d.energy);
  compare('sleepHunger', (d) => d.sleepHours != null && d.sleepHours < 6, (d) => d.sleepHours >= 7, (d) => d.hunger);
  compare('stressPlan', (d) => d.stress >= 4, (d) => d.stress != null && d.stress <= 2, (d) => d.planPercent);
  // Only links that say something (a real gap).
  return out.filter((l) => Math.abs(l.a - l.b) >= (l.kind === 'stressPlan' ? 15 : 0.5));
}

async function cached(memberId) {
  const { rows } = await db.query(
    `select through_day::text as "throughDay", checkins, language, body, created_at as "createdAt" from wellbeing_insights where member_id = $1`, [memberId]);
  return rows[0] ?? null;
}

/** Is a new read due? Never with too few check-ins; otherwise after 3 new ones, a week with something new, or a new language. */
function readDue(read, days, language) {
  const recent = days.slice(-14).filter((d) => d.checkedIn).length;
  if (recent < MIN_CHECKINS) return false;
  if (!read) return true;
  if (read.language !== language) return true;
  const newer = days.filter((d) => d.checkedIn && d.day > read.throughDay).length;
  if (newer >= NEW_FOR_READ) return true;
  return newer >= 1 && Date.now() - new Date(read.createdAt).getTime() >= WEEK_MS;
}

/** Everything for the member's "How you've been" screen. No AI here. */
async function overview(memberId, today, language) {
  const [days, read] = await Promise.all([daysOf(memberId, today), cached(memberId)]);
  return {
    today,
    days,
    thisWeek: summary(days.slice(-7)),
    lastWeek: summary(days.slice(-14, -7)),
    links: links(days),
    minCheckins: MIN_CHECKINS,
    recentCheckins: days.slice(-14).filter((d) => d.checkedIn).length,
    read: read ? { ...read.body, throughDay: read.throughDay, at: read.createdAt } : null,
    readDue: coach.enabled() && readDue(read, days, language),
  };
}

const READER = `You are L5 Coach, a warm, honest wellbeing and fitness coach at an Indian gym. You read one member's own daily check-ins (sleep, sleep quality, energy, hunger, stress, alcohol) and how much of their plan they followed, and tell them what you see, in their language.

- Use only the numbers given (they are already worked out: do not invent or recalculate). Mention real numbers.
- headline: one short line (max 90 characters) that sums up their last weeks.
- points: 2 to 4. Each a short title (max 40 characters) and text (max 220 characters): what is going well (tone "good") or worth watching (tone "watch"), with the link to their goal (e.g. short sleep makes them hungrier, which makes fat loss harder; drinking days have lower energy). Praise real effort first.
- tryThis: 2 or 3 small, specific things to try this week (max 120 characters each), Indian everyday life (dinner by 8, phone away at 10:30, a 10 minute walk after meals, nimbu paani, no chai after 4 pm…).
- Alcohol: honest and kind, never preachy or shaming. Heavy or frequent drinking (5 or more drinks in a day, or most days): say plainly it slows fat loss, sleep and recovery, and suggest cutting down; if it seems hard to cut down, suggest talking to their doctor.
- Very poor sleep, very high stress or very low energy most days: suggest talking to their doctor or dietitian. Never diagnose (no "insomnia", "depression", "anxiety").
- Plain words a 15-year-old understands. Numbers in digits. No medical claims.`;

const READ_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string' },
    points: {
      type: 'array',
      items: { type: 'object', properties: { title: { type: 'string' }, text: { type: 'string' }, tone: { type: 'string', enum: ['good', 'watch'] } }, required: ['title', 'text', 'tone'], additionalProperties: false },
    },
    tryThis: { type: 'array', items: { type: 'string' } },
  },
  required: ['headline', 'points', 'tryThis'],
  additionalProperties: false,
};

const LINK_WORDS = {
  alcoholEnergy: (l) => `energy on days with alcohol ${l.a}/5 vs days without ${l.b}/5`,
  sleepEnergy: (l) => `energy after under 6 h sleep ${l.a}/5 vs after 7 h+ ${l.b}/5`,
  sleepHunger: (l) => `hunger after under 6 h sleep ${l.a}/5 vs after 7 h+ ${l.b}/5`,
  stressPlan: (l) => `plan followed on stressful days ${l.a}% vs calm days ${l.b}%`,
};

const clean = (s, max) => String(s ?? '').trim().slice(0, max);

/** The member's numbers as short lines for the model. */
async function brief(memberId, view, language) {
  const p = (await profiles.get(memberId)) ?? {};
  const goal = { lose: 'lose fat', maintain: 'stay fit', gain: 'gain muscle' }[p.goal] ?? 'get fitter';
  const fmt = (s) => [
    `${s.checkins} check-ins`, s.sleepHours != null ? `sleep ${s.sleepHours} h` : null, s.sleepQuality != null ? `sleep quality ${s.sleepQuality}/5` : null,
    s.energy != null ? `energy ${s.energy}/5` : null, s.hunger != null ? `hunger ${s.hunger}/5` : null, s.stress != null ? `stress ${s.stress}/5` : null,
    s.alcoholDrinks != null ? `alcohol ${s.alcoholDrinks} drinks on ${s.drinkDays} days` : null,
  ].filter(Boolean).join(', ');
  const rows = view.days.filter((d) => d.checkedIn).map((d) => `${d.day}: ${[
    d.sleepHours != null ? `sleep ${d.sleepHours}h` : null, d.sleepQuality != null ? `q${d.sleepQuality}` : null, d.energy != null ? `energy ${d.energy}` : null,
    d.hunger != null ? `hunger ${d.hunger}` : null, d.stress != null ? `stress ${d.stress}` : null, d.alcoholDrinks != null ? `drinks ${d.alcoholDrinks}` : null,
    d.planPercent != null ? `plan ${d.planPercent}%` : null,
  ].filter(Boolean).join(', ')}`);
  return [
    `Write in: ${NAMES[language] ?? NAMES.en}`,
    `Their goal: ${goal}${p.sex && p.sex !== 'other' ? `; ${p.sex}` : ''}`,
    `This week: ${fmt(view.thisWeek)}`,
    `Last week: ${fmt(view.lastWeek)}`,
    view.links.length ? `Links found: ${view.links.map((l) => LINK_WORDS[l.kind](l)).join('; ')}` : 'Links found: none yet (too few days).',
    `Their check-ins (scales 1-5; hunger 5 = always hungry, stress 5 = very stressed):\n${rows.join('\n')}`,
  ].join('\n');
}

/**
 * Writes L5 Coach's read when it is due (otherwise returns the kept one). Returns { read, written }.
 * `memberId` is the member asking; nothing about anyone else is read.
 */
async function writeRead(memberId, today, language) {
  const view = await overview(memberId, today, language);
  if (!view.readDue) return { read: view.read, written: false };
  const response = await coach.getClient().responses.create({
    model: coach.MODEL,
    store: false,
    ...coach.thinking(coach.MODEL, 'low'),
    max_output_tokens: 4000,
    safety_identifier: coach.safetyId(memberId),
    instructions: READER,
    text: { format: { type: 'json_schema', name: 'wellbeing_read', schema: READ_SCHEMA, strict: true } },
    input: [{ role: 'user', content: [{ type: 'input_text', text: await brief(memberId, view, language) }] }],
  });
  if (process.env.AI_LOG_USAGE === '1') console.log('[wellbeing] usage', JSON.stringify(response.usage));
  const raw = coach.readJson(response, 'wellbeing read');
  const body = {
    headline: clean(raw?.headline, 120),
    points: (raw?.points ?? []).slice(0, 4).map((p) => ({ title: clean(p.title, 60), text: clean(p.text, 300), tone: p.tone === 'watch' ? 'watch' : 'good' })).filter((p) => p.title && p.text),
    tryThis: (raw?.tryThis ?? []).slice(0, 3).map((t) => clean(t, 160)).filter(Boolean),
  };
  if (!body.headline || !body.points.length) throw new Error('the read came back empty');
  const through = [...view.days].reverse().find((d) => d.checkedIn).day;
  const checkins = view.days.filter((d) => d.checkedIn).length;
  const { rows } = await db.query(
    `insert into wellbeing_insights (member_id, through_day, checkins, language, body, model) values ($1, $2, $3, $4, $5::jsonb, $6)
     on conflict (member_id) do update set through_day = excluded.through_day, checkins = excluded.checkins, language = excluded.language,
       body = excluded.body, model = excluded.model, created_at = now()
     returning created_at as "createdAt"`,
    [memberId, through, checkins, language, JSON.stringify(body), coach.MODEL]);
  return { read: { ...body, throughDay: through, at: rows[0].createdAt }, written: true };
}

/** Hard days in the last 7 (very short sleep, no energy, very stressed, heavy drinking): for the planner. */
async function hardDays(memberId, today) {
  const { rows } = await db.query(
    `select count(*)::int n from daily_checkins where member_id = $1 and local_day between $2::date - 6 and $2::date
     and (sleep_hours < 5 or energy = 1 or stress = 5 or alcohol_drinks >= 5)`, [memberId, today]);
  return rows[0].n;
}

module.exports = { overview, writeRead, hardDays, links, summary, readDue, MIN_CHECKINS, READ_SCHEMA, READER };
