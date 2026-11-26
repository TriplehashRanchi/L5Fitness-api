/**
 * Waist and clinical readings (blood pressure, glucose, HbA1c, cholesterol). Every reading keeps its unit,
 * who gave it and whether someone checked it against a report. Nothing here is interpreted: no "good" or
 * "bad", no diagnosis. Trends are shown as numbers and left to a clinician.
 */
const db = require('../services/db');

/** What can be recorded, in what unit and range. `clinical` readings are health data (the member can withhold them from staff). */
const KINDS = {
  waist_cm: { label: 'Waist', unit: 'cm', min: 40, max: 200, clinical: false },
  bp: { label: 'Blood pressure', unit: 'mmHg', min: 70, max: 260, min2: 40, max2: 160, clinical: true },
  glucose: { label: 'Blood sugar', unit: 'mg/dL', min: 40, max: 600, clinical: true, contexts: ['fasting', 'after_meal', 'random'] },
  hba1c: { label: 'HbA1c', unit: '%', min: 3, max: 15, clinical: true },
  ldl: { label: 'LDL cholesterol', unit: 'mg/dL', min: 10, max: 600, clinical: true },
  hdl: { label: 'HDL cholesterol', unit: 'mg/dL', min: 5, max: 200, clinical: true },
  triglycerides: { label: 'Triglycerides', unit: 'mg/dL', min: 10, max: 2000, clinical: true },
  total_cholesterol: { label: 'Total cholesterol', unit: 'mg/dL', min: 50, max: 800, clinical: true },
};
const CLINICAL = Object.entries(KINDS).filter(([, k]) => k.clinical).map(([kind]) => kind);

const COLUMNS = `id, member_id as "memberId", kind, value::float8 as value, value2::float8 as value2, unit, context,
  local_day::text as day, source, entered_by as "enteredBy", verified_by as "verifiedBy", verified_at as "verifiedAt", note,
  created_at as "createdAt", updated_at as "updatedAt"`;

/** How the app and the PDF name where a reading came from. Never mixed together. */
function withLabel(row) {
  const verified = row.source === 'clinician' || !!row.verifiedAt;
  return { ...row, verified, edited: !!row.updatedAt, origin: verified ? 'verified' : row.source === 'device' ? 'device' : 'self' };
}

async function add({ memberId, kind, value, value2 = null, context = null, day, note = null, source = 'self', enteredBy }) {
  const { rows } = await db.query(
    `insert into measurements (member_id, kind, value, value2, unit, context, local_day, source, entered_by, note)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning ${COLUMNS}`,
    [memberId, kind, value, value2, KINDS[kind].unit, context, day, source, enteredBy, note]
  );
  return withLabel(rows[0]);
}

/** Newest first. `kinds` limits what comes back; `sinceDay` and `untilDay` bound the dates. */
async function list(memberId, { kinds, sinceDay, untilDay, limit = 200, withClinical = true } = {}) {
  const where = ['member_id = $1'];
  const params = [memberId];
  if (kinds?.length) { params.push(kinds); where.push(`kind = any($${params.length}::text[])`); }
  if (!withClinical) { params.push(CLINICAL); where.push(`kind <> all($${params.length}::text[])`); }
  if (sinceDay) { params.push(sinceDay); where.push(`local_day >= $${params.length}`); }
  if (untilDay) { params.push(untilDay); where.push(`local_day <= $${params.length}`); }
  params.push(limit);
  const { rows } = await db.query(
    `select ${COLUMNS} from measurements where ${where.join(' and ')} order by local_day desc, created_at desc limit $${params.length}`, params);
  return rows.map(withLabel);
}

async function get(id) {
  const { rows } = await db.query(`select ${COLUMNS} from measurements where id = $1`, [id]);
  return rows[0] ? withLabel(rows[0]) : null;
}

/** Corrects a reading. The caller has already checked who may. */
async function update(id, { value, value2, context, day, note }) {
  const { rows } = await db.query(
    `update measurements set value = $2, value2 = $3, context = $4, local_day = $5, note = $6, updated_at = now() where id = $1 returning ${COLUMNS}`,
    [id, value, value2, context, day, note]
  );
  return withLabel(rows[0]);
}

async function remove(id) {
  await db.query('delete from measurements where id = $1', [id]);
}

/** Someone checked this reading against the report: it now counts as verified. */
async function verify(id, staffId) {
  const { rows } = await db.query(
    `update measurements set verified_by = $2, verified_at = now() where id = $1 returning ${COLUMNS}`, [id, staffId]);
  return withLabel(rows[0]);
}

module.exports = { KINDS, CLINICAL, add, list, get, update, remove, verify };
