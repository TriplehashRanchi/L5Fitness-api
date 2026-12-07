/**
 * Tracking and results: waist and clinical readings, the daily check-in, the week's agreed actions and
 * result card, the 30/60/90-day summary (a short-lived link to a PDF), and reminder quiet hours.
 */
const crypto = require('node:crypto');
const { SignJWT, jwtVerify } = require('jose');

const env = require('../config/env');
const measurements = require('../models/measurement.model');
const weekly = require('../models/weekly.model');
const consents = require('../models/consent.model');
const notifications = require('../models/notification.model');
const progress = require('../services/progress');
const wellbeing = require('../services/wellbeing');
const { fromRequest } = require('../services/language');
const summaryPdf = require('../services/summary-pdf');
const { record } = require('../middleware/audit');
const { requireClient } = require('./diet.controller');
const { HttpError } = require('../middleware/errors');
const { isUuid, readDay, readToday, addDays, weekdayOf, dayToMs, DAY_MS } = require('./validate');

// ── Small readers ─────────────────────────────────────────────────────────────────────────────

function readNumber(value, name, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw new HttpError(400, 'INVALID_NUMBER', `"${name}" must be a number from ${min} to ${max}.`);
  return Math.round(value * 100) / 100;
}

/** 1 to 5, or null for "not answered". */
function readScale(value, name) {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > 5) throw new HttpError(400, 'INVALID_NUMBER', `"${name}" must be 1 to 5.`);
  return value;
}

/** A date for a reading: up to a year back (a lab report can be old), and not in the future. */
function readReadingDay(value, today) {
  const day = readDay(value, 'day');
  if (day > addDays(today, 1) || dayToMs(day) < dayToMs(today) - 400 * DAY_MS) throw new HttpError(400, 'INVALID_DATE', 'Choose the date of the reading (within the last year, not in the future).');
  return day;
}

function readText(value, max, name) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, 'INVALID_VALUE', `"${name}" must be text.`);
  const t = value.trim();
  if (t.length > max) throw new HttpError(400, 'TEXT_TOO_LONG', `Keep "${name}" under ${max} characters.`);
  return t || null;
}

/** The reading a request describes, checked against what that kind allows. */
function readReading(b, today) {
  const spec = measurements.KINDS[b.kind];
  if (!spec) throw new HttpError(400, 'INVALID_VALUE', 'Choose what you measured.');
  const out = { kind: b.kind, value: readNumber(b.value, 'value', spec.min, spec.max), value2: null, context: null, day: readReadingDay(b.day, today), note: readText(b.note, 200, 'note') };
  if (b.kind === 'bp') {
    out.value2 = readNumber(b.value2, 'value2', spec.min2, spec.max2);
    if (out.value2 >= out.value) throw new HttpError(400, 'INVALID_NUMBER', 'The top number must be higher than the bottom one.');
  }
  if (spec.contexts && b.context != null) {
    if (!spec.contexts.includes(b.context)) throw new HttpError(400, 'INVALID_VALUE', 'Say when it was taken: fasting, after a meal, or any time.');
    out.context = b.context;
  }
  return out;
}

const mondayOnly = (value) => {
  const day = readDay(value, 'weekStart');
  if (weekdayOf(day) !== 1) throw new HttpError(400, 'INVALID_DATE', '"weekStart" must be a Monday.');
  return day;
};

// ── Waist and clinical readings (member) ─────────────────────────────────────────────────────

/** GET /me/measurements?kind= */
async function myMeasurements(req, res) {
  const kind = typeof req.query.kind === 'string' ? req.query.kind : undefined;
  if (kind && !measurements.KINDS[kind]) throw new HttpError(400, 'INVALID_VALUE', 'Unknown measurement.');
  res.json({ measurements: await measurements.list(req.user.id, { kinds: kind ? [kind] : undefined, limit: 200 }) });
}

/** POST /me/measurements { kind, value, value2?, context?, day, note? } */
async function addMine(req, res) {
  const today = readToday(req.body?.today ?? req.body?.day, 'today');
  const reading = readReading(req.body ?? {}, today);
  const saved = await measurements.add({ ...reading, memberId: req.user.id, enteredBy: req.user.id, source: 'self' });
  res.status(201).json({ measurement: saved });
}

/** A reading the member may still change: theirs, typed by them, and not yet checked by anyone. */
async function ownReading(req) {
  const found = isUuid(req.params.mid) ? await measurements.get(req.params.mid) : null;
  if (!found || found.memberId !== req.user.id) throw new HttpError(404, 'NOT_FOUND', 'That reading was not found.');
  if (found.verified) throw new HttpError(409, 'ALREADY_VERIFIED', 'This reading was checked against a report, so it can no longer be changed.');
  return found;
}

/** PUT /me/measurements/:mid: correct a reading. It then shows as edited. */
async function updateMine(req, res) {
  const found = await ownReading(req);
  const today = readToday(req.body?.today ?? req.body?.day, 'today');
  const reading = readReading({ ...req.body, kind: found.kind }, today);
  res.json({ measurement: await measurements.update(found.id, reading) });
}

/** DELETE /me/measurements/:mid */
async function removeMine(req, res) {
  const found = await ownReading(req);
  await measurements.remove(found.id);
  res.json({ deleted: true });
}

// ── Daily check-in (member) ──────────────────────────────────────────────────────────────────

/** GET /me/checkins?to=YYYY-MM-DD&days=14 */
async function myCheckins(req, res) {
  const to = readDay(req.query.to ?? req.query.today, 'to');
  const days = Math.min(60, Math.max(1, Number.parseInt(req.query.days, 10) || 14));
  res.json({ checkins: await weekly.checkins(req.user.id, addDays(to, -(days - 1)), to) });
}

/** One standard drink, in ml, by kind (about 10-14 g of alcohol). */
const DRINK_ML = { beer: 330, wine: 150, spirits: 30 };

/**
 * PUT /me/checkins/:day { sleepHours?, sleepQuality?, energy?, hunger?, stress?, alcoholMl?, alcoholType?, alcoholDrinks? }:
 * every answer is optional. Alcohol is given as ml and kind (beer, wine, spirits); the drinks count is worked out from them.
 * Older apps send alcoholDrinks only.
 */
async function saveCheckin(req, res) {
  readToday(req.params.day, 'day');
  const b = req.body ?? {};
  const fields = {};
  if (b.sleepHours !== undefined) fields.sleepHours = b.sleepHours === null ? null : readNumber(b.sleepHours, 'sleepHours', 0, 24);
  for (const k of ['sleepQuality', 'energy', 'hunger', 'stress']) if (b[k] !== undefined) fields[k] = readScale(b[k], k);
  // Drinks in the last 24 hours (0 = none); null = not answered.
  if (b.alcoholDrinks !== undefined) {
    if (b.alcoholDrinks !== null && (!Number.isInteger(b.alcoholDrinks) || b.alcoholDrinks < 0 || b.alcoholDrinks > 30))
      throw new HttpError(400, 'INVALID_NUMBER', '"alcoholDrinks" must be a whole number from 0 to 30.');
    fields.alcoholDrinks = b.alcoholDrinks;
  }
  if (b.alcoholMl !== undefined) {
    if (b.alcoholMl === null) Object.assign(fields, { alcoholMl: null, alcoholType: null, alcoholDrinks: null });
    else {
      if (!Number.isInteger(b.alcoholMl) || b.alcoholMl < 0 || b.alcoholMl > 5000)
        throw new HttpError(400, 'INVALID_NUMBER', '"alcoholMl" must be a whole number from 0 to 5000.');
      const type = b.alcoholMl === 0 ? null : b.alcoholType ?? 'beer';
      if (type && !DRINK_ML[type]) throw new HttpError(400, 'INVALID_VALUE', '"alcoholType" must be beer, wine or spirits.');
      fields.alcoholMl = b.alcoholMl;
      fields.alcoholType = type;
      fields.alcoholDrinks = b.alcoholMl === 0 ? 0 : Math.min(30, Math.max(1, Math.round(b.alcoholMl / DRINK_ML[type])));
    }
  }
  if (!Object.keys(fields).length) throw new HttpError(400, 'INVALID_VALUE', 'Answer at least one question.');
  const checkin = await weekly.saveCheckin(req.user.id, req.params.day, fields);
  // Several hard days in a row open a case for staff: look straight away rather than at the next run.
  require('../services/rules').refreshMember(req.user.id);
  res.json({ checkin });
}

// ── How you've been (member) ──────────────────────────────────────────────────────────────────

/** GET /me/wellbeing?today=YYYY-MM-DD: the last 30 days of check-ins, the week against last week, links, and the kept read. */
async function myWellbeing(req, res) {
  const today = readToday(req.query.today, 'today');
  res.json(await wellbeing.overview(req.user.id, today, fromRequest(req)));
}

const reading = new Set(); // members whose read is being written right now: a second tap waits for the first
/** POST /me/wellbeing/read { today }: writes L5 Coach's read if it is due (otherwise returns the kept one). */
async function wellbeingRead(req, res) {
  const today = readToday(req.body?.today, 'today');
  if (reading.has(req.user.id)) throw new HttpError(409, 'BUSY', 'L5 Coach is already reading your check-ins. Try again in a moment.');
  reading.add(req.user.id);
  try {
    const out = await wellbeing.writeRead(req.user.id, today, fromRequest(req));
    res.json(out);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    console.error('[wellbeing] could not write the read:', err.status ?? '', err.message);
    throw new HttpError(502, 'AI_FAILED', 'L5 Coach could not read your check-ins just now. Try again later.');
  } finally {
    reading.delete(req.user.id);
  }
}

// ── The week (member) ────────────────────────────────────────────────────────────────────────

/** GET /me/week?today=YYYY-MM-DD&weekStart=(a Monday) → the weekly result card */
async function myWeek(req, res) {
  const today = readToday(req.query.today, 'today');
  const weekStart = req.query.weekStart ? mondayOnly(req.query.weekStart) : progress.mondayOf(today);
  if (weekStart > addDays(today, 7)) throw new HttpError(400, 'INVALID_DATE', 'That week has not started.');
  res.json({ card: await progress.weekCard(req.user.id, weekStart, today) });
}

/** PUT /me/week/actions/:aid/tick { day, done } for the actions the member ticks by hand */
async function tickAction(req, res) {
  if (!isUuid(req.params.aid)) throw new HttpError(404, 'NOT_FOUND', 'That action was not found.');
  const today = readToday(req.body?.today ?? req.body?.day, 'today');
  const day = readDay(req.body?.day, 'day');
  if (day > today) throw new HttpError(400, 'INVALID_DATE', 'You can only tick off today or an earlier day.');
  const week = await weekly.setTick(req.user.id, req.params.aid, day, req.body?.done !== false);
  if (!week) throw new HttpError(404, 'NOT_FOUND', 'That action was not found.');
  if (day < week || day > addDays(week, 6)) {
    await weekly.setTick(req.user.id, req.params.aid, day, false);
    throw new HttpError(400, 'INVALID_DATE', 'That day is not in the action\'s week.');
  }
  res.json({ card: await progress.weekCard(req.user.id, week, today) });
}

// ── The week (dietitian) ─────────────────────────────────────────────────────────────────────

/** GET /dietitian/clients/:id/weekly?today=&weekStart= */
async function clientWeek(req, res) {
  const { id } = await requireClient(req);
  const today = readToday(req.query.today, 'today');
  const weekStart = req.query.weekStart ? mondayOnly(req.query.weekStart) : progress.mondayOf(today);
  res.json({ card: await progress.weekCard(id, weekStart, today) });
}

const METRICS = ['diet', 'water', 'steps', 'workout', 'meal_log', 'weigh_in', 'checkin', 'custom'];

/** PUT /dietitian/clients/:id/weekly/actions { weekStart, actions: [{ id?, metric, title, targetCount }] } replaces the week's list */
async function setActions(req, res) {
  const { id } = await requireClient(req);
  const b = req.body ?? {};
  const today = readToday(b.today, 'today');
  const weekStart = mondayOnly(b.weekStart);
  if (weekStart < progress.mondayOf(today)) throw new HttpError(409, 'WEEK_PAST', 'That week is over. Agree actions for this week or a coming one.');
  if (weekStart > addDays(today, 21)) throw new HttpError(400, 'INVALID_DATE', 'Plan up to three weeks ahead.');
  if (!Array.isArray(b.actions) || b.actions.length > 10) throw new HttpError(400, 'INVALID_VALUE', 'Agree up to 10 actions for a week.');
  const existing = new Map((await weekly.actionsFor(id, weekStart)).map((a) => [a.id, a]));
  const list = b.actions.map((a) => {
    const title = typeof a?.title === 'string' ? a.title.trim() : '';
    if (title.length < 1 || title.length > 100) throw new HttpError(400, 'INVALID_TITLE', 'Give each action a title of up to 100 characters.');
    if (!Number.isInteger(a.targetCount) || a.targetCount < 1 || a.targetCount > 7) throw new HttpError(400, 'INVALID_NUMBER', 'Each action happens 1 to 7 times a week.');
    if (a.id) {
      if (!existing.has(a.id)) throw new HttpError(400, 'INVALID_VALUE', 'One of the actions is not part of this week.');
      return { id: a.id, title, targetCount: a.targetCount };
    }
    if (!METRICS.includes(a.metric)) throw new HttpError(400, 'INVALID_VALUE', 'Choose what the action is about.');
    return { metric: a.metric, title, targetCount: a.targetCount };
  });
  await weekly.replaceActions(id, weekStart, list, req.user.id);
  res.json({ card: await progress.weekCard(id, weekStart, today) });
}

/** PUT /dietitian/clients/:id/weekly/review { weekStart, barriers?, coachFeedback? } */
async function saveReview(req, res) {
  const { id } = await requireClient(req);
  const b = req.body ?? {};
  const today = readToday(b.today, 'today');
  const weekStart = mondayOnly(b.weekStart);
  if (weekStart > progress.mondayOf(today)) throw new HttpError(400, 'INVALID_DATE', 'That week has not started yet.');
  const barriers = readText(b.barriers, 600, 'barriers');
  const coachFeedback = readText(b.coachFeedback, 1000, 'coachFeedback');
  if (!barriers && !coachFeedback) throw new HttpError(400, 'INVALID_VALUE', 'Write what got in the way, or some feedback.');
  await weekly.saveReview(id, weekStart, { barriers, coachFeedback }, req.user.id);
  res.json({ card: await progress.weekCard(id, weekStart, today) });
}

// ── Readings (dietitian) ─────────────────────────────────────────────────────────────────────

/** GET /dietitian/clients/:id/measurements: clinical readings stay hidden when the member withdrew health-data consent */
async function clientMeasurements(req, res) {
  const { id } = await requireClient(req);
  const withheld = await consents.isWithdrawn(id, 'health_data');
  res.json({ measurements: await measurements.list(id, { limit: 300, withClinical: !withheld }), clinicalWithheld: withheld });
}

/** POST /dietitian/clients/:id/measurements { kind, value, ..., verified? }: typed in from a report; `verified` marks it checked */
async function addForClient(req, res) {
  const { id } = await requireClient(req);
  const today = readToday(req.body?.today, 'today');
  const reading = readReading(req.body ?? {}, today);
  const saved = await measurements.add({ ...reading, memberId: id, enteredBy: req.user.id, source: req.body?.verified === true ? 'clinician' : 'self' });
  if (req.body?.verified === true) await measurements.verify(saved.id, req.user.id);
  res.status(201).json({ measurement: await measurements.get(saved.id) });
}

/** POST /dietitian/clients/:id/measurements/:mid/verify: "I checked this against the report" */
async function verifyReading(req, res) {
  const { id } = await requireClient(req);
  const found = isUuid(req.params.mid) ? await measurements.get(req.params.mid) : null;
  if (!found || found.memberId !== id) throw new HttpError(404, 'NOT_FOUND', 'That reading was not found.');
  if (found.verified) return res.json({ measurement: found });
  res.json({ measurement: await measurements.verify(found.id, req.user.id) });
}

// ── The 30/60/90-day summary ─────────────────────────────────────────────────────────────────

const SUMMARY_DAYS = [30, 60, 90];
const LINK_MINUTES = 5;
// Links are signed with the server's secret. Without one configured, a key made at start-up is used (links then end on restart).
const key = new TextEncoder().encode(env.adminSessionSecret.length >= 32 ? `summary:${env.adminSessionSecret}` : crypto.randomBytes(32).toString('hex'));

const readDays = (value) => {
  const days = Number(value);
  if (!SUMMARY_DAYS.includes(days)) throw new HttpError(400, 'INVALID_VALUE', 'Choose 30, 60 or 90 days.');
  return days;
};

async function linkFor(memberId, days, { forStaff }) {
  const token = await new SignJWT({ m: memberId, d: days, s: forStaff })
    .setProtectedHeader({ alg: 'HS256' }).setAudience('summary-pdf').setIssuedAt().setExpirationTime(`${LINK_MINUTES}m`).sign(key);
  return { url: `/files/summary?t=${token}`, expiresInMinutes: LINK_MINUTES };
}

/** GET /me/summaries → which summaries are ready: [{ days, ready, readyOn }] */
async function mySummaries(req, res) {
  const [start, today] = await Promise.all([progress.programmeStart(req.user.id), progress.gymToday()]);
  res.json({
    started: start,
    summaries: SUMMARY_DAYS.map((days) => {
      const readyOn = start ? addDays(start, days - 1) : null;
      return { days, ready: !!start && readyOn <= today, readyOn };
    }),
  });
}

/** The number of days asked for, once the member's programme has reached it. */
async function readyDays(req) {
  const days = readDays(req.params.days);
  const [start, today] = await Promise.all([progress.programmeStart(req.user.id), progress.gymToday()]);
  if (!start || addDays(start, days - 1) > today) throw new HttpError(409, 'NOT_YET', `Your day ${days} summary is ready on day ${days} of your programme.`);
  return days;
}

/** GET /me/summaries/:days → { report }: what the PDF shows, for reading inside the app */
async function mySummary(req, res) {
  const days = await readyDays(req);
  res.json({ report: await progress.summaryData(req.user.id, days) });
}

/** POST /me/summaries/:days/link → { url }: open it to read or save the PDF */
async function mySummaryLink(req, res) {
  const days = await readyDays(req);
  res.json(await linkFor(req.user.id, days, { forStaff: false }));
}

/** POST /dietitian/clients/:id/summaries/:days/link: staff may prepare it at any time ("so far") */
async function clientSummaryLink(req, res) {
  const { id } = await requireClient(req);
  const days = readDays(req.params.days);
  record(req, id, `GET summary-${days}`);
  res.json(await linkFor(id, days, { forStaff: true }));
}

/** GET /files/summary?t=...[&download=1]: the PDF itself. The link is its own proof, so no sign-in is needed. */
async function summaryFile(req, res) {
  let payload;
  try {
    ({ payload } = await jwtVerify(String(req.query.t ?? ''), key, { algorithms: ['HS256'], audience: 'summary-pdf' }));
  } catch {
    throw new HttpError(403, 'LINK_EXPIRED', 'This link has expired. Go back to the app and open the summary again.');
  }
  const data = await progress.summaryData(payload.m, payload.d);
  if (!data) throw new HttpError(404, 'NOT_FOUND', 'There is no programme to summarise yet.');
  // Staff do not see clinical readings of a member who took back consent for health data.
  if (payload.s && (await consents.isWithdrawn(payload.m, 'health_data'))) {
    data.clinician = [];
    data.selfReported = data.selfReported.filter((m) => !measurements.CLINICAL.includes(m.kind));
    data.clinicalWithheld = true;
  }
  const pdf = await summaryPdf.render(data);
  // ?download=1 asks the browser to save the file; without it the file is shown.
  const disposition = req.query.download === '1' ? 'attachment' : 'inline';
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `${disposition}; filename="l5-day-${payload.d}-summary.pdf"`, 'Cache-Control': 'no-store' });
  res.send(pdf);
}

// ── Reminders: quiet hours and snooze (member) ───────────────────────────────────────────────

/** GET /me/reminders */
async function myReminders(req, res) {
  res.json(await notifications.getReminders(req.user.id));
}

/**
 * PUT /me/reminders { quietStart?, quietEnd? (minutes after midnight, both null to switch off),
 *                     snoozeHours? (1 to 72, null to stop snoozing), utcOffsetMin? }
 */
async function setReminders(req, res) {
  const b = req.body ?? {};
  const change = {};
  if ('quietStart' in b || 'quietEnd' in b) {
    const ok = (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 1439);
    if (!ok(b.quietStart) || !ok(b.quietEnd) || (b.quietStart === null) !== (b.quietEnd === null))
      throw new HttpError(400, 'INVALID_VALUE', 'Choose when quiet hours start and end, or switch them off.');
    change.quietStart = b.quietStart;
    change.quietEnd = b.quietEnd;
  }
  if ('snoozeHours' in b) {
    if (b.snoozeHours !== null && (!Number.isFinite(b.snoozeHours) || b.snoozeHours < 1 || b.snoozeHours > 72))
      throw new HttpError(400, 'INVALID_NUMBER', 'Snooze for 1 to 72 hours.');
    change.snoozeUntil = b.snoozeHours === null ? null : new Date(Date.now() + b.snoozeHours * 3_600_000).toISOString();
  }
  if ('utcOffsetMin' in b) {
    if (!Number.isInteger(b.utcOffsetMin) || Math.abs(b.utcOffsetMin) > 840) throw new HttpError(400, 'INVALID_NUMBER', 'Your phone\'s time zone could not be read.');
    change.utcOffsetMin = b.utcOffsetMin;
  }
  await notifications.setReminders(req.user.id, change);
  res.json(await notifications.getReminders(req.user.id));
}

module.exports = {
  myMeasurements, addMine, updateMine, removeMine,
  myCheckins, saveCheckin, myWellbeing, wellbeingRead,
  myWeek, tickAction, clientWeek, setActions, saveReview,
  clientMeasurements, addForClient, verifyReading,
  mySummaries, mySummary, mySummaryLink, clientSummaryLink, summaryFile,
  myReminders, setReminders,
};
