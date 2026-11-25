const db = require('../services/db');

const DAYS = 90;
const GOAL_KG = 10;

/**
 * A member's current entry with where it stands. "Reached" means a weight logged inside the 90 days
 * was at least 10 kg under the starting weight; `finalWeightKg` is the lowest weight logged in them.
 */
const ENTRY = `e.id, e.member_id as "memberId", e.started_on::text as "startedOn",
  (e.started_on + ${DAYS - 1})::text as "endsOn", e.start_weight_kg::float8 as "startWeightKg",
  w.lowest::float8 as "finalWeightKg", w.reached_on::text as "reachedOn"`;
const WINDOW = `left join lateral (
    select min(l.weight_kg) as lowest,
           min(l.local_day) filter (where l.weight_kg <= e.start_weight_kg - ${GOAL_KG}) as reached_on
    from weight_logs l
    where l.user_id = e.member_id and l.local_day between e.started_on and e.started_on + ${DAYS - 1}
  ) w on true`;

async function current(memberId) {
  const { rows } = await db.query(
    `select ${ENTRY} from challenge_entries e ${WINDOW}
     where e.member_id = $1 order by e.created_at desc limit 1`, [memberId]);
  return rows[0] ?? null;
}

async function start(memberId, day, weightKg) {
  const { rows } = await db.query(
    `insert into challenge_entries (member_id, started_on, start_weight_kg) values ($1, $2, $3) returning id`,
    [memberId, day, weightKg]);
  return rows[0].id;
}

/** How many members have joined, and how many of them reached the goal inside their 90 days. */
async function totals() {
  const { rows } = await db.query(
    `select count(distinct e.member_id)::int as joined,
            count(distinct e.member_id) filter (where w.reached_on is not null)::int as completed
     from challenge_entries e ${WINDOW}`);
  return rows[0];
}

const CLAIM = `c.id, c.entry_id as "entryId", c.member_id as "memberId", c.full_name as "fullName", c.phone, c.address,
  c.payout_method as "payoutMethod", c.upi_id as "upiId", c.account_name as "accountName",
  c.account_number as "accountNumber", c.ifsc, c.bank_name as "bankName",
  c.start_weight_kg::float8 as "startWeightKg", c.final_weight_kg::float8 as "finalWeightKg",
  c.reached_on::text as "reachedOn", c.status, c.admin_note as "adminNote",
  c.created_at as "createdAt", c.decided_at as "decidedAt"`;
const PHOTOS = `bb.object_key as "bodyBeforeKey", ba.object_key as "bodyAfterKey",
  sb.object_key as "scaleBeforeKey", sa.object_key as "scaleAfterKey"`;
const PHOTO_JOINS = `join uploads bb on bb.id = c.body_before_id join uploads ba on ba.id = c.body_after_id
  join uploads sb on sb.id = c.scale_before_id join uploads sa on sa.id = c.scale_after_id`;

async function claimForEntry(entryId) {
  const { rows } = await db.query(`select ${CLAIM}, ${PHOTOS} from challenge_claims c ${PHOTO_JOINS} where c.entry_id = $1`, [entryId]);
  return rows[0] ?? null;
}

/** Saves a new claim, or sends a rejected one in again with new details. Returns null if one is already waiting or decided. */
async function saveClaim(entry, c) {
  const { rows } = await db.query(
    `insert into challenge_claims (entry_id, member_id, full_name, phone, address, payout_method, upi_id, account_name,
       account_number, ifsc, bank_name, body_before_id, body_after_id, scale_before_id, scale_after_id,
       start_weight_kg, final_weight_kg, reached_on)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     on conflict (entry_id) do update set
       full_name = excluded.full_name, phone = excluded.phone, address = excluded.address,
       payout_method = excluded.payout_method, upi_id = excluded.upi_id, account_name = excluded.account_name,
       account_number = excluded.account_number, ifsc = excluded.ifsc, bank_name = excluded.bank_name,
       body_before_id = excluded.body_before_id, body_after_id = excluded.body_after_id,
       scale_before_id = excluded.scale_before_id, scale_after_id = excluded.scale_after_id,
       final_weight_kg = excluded.final_weight_kg, reached_on = excluded.reached_on,
       status = 'pending', admin_note = null, decided_at = null, created_at = now()
     where challenge_claims.status = 'rejected'
     returning id`,
    [entry.id, entry.memberId, c.fullName, c.phone, c.address, c.payoutMethod, c.upiId, c.accountName, c.accountNumber,
      c.ifsc, c.bankName, c.photos.bodyBefore, c.photos.bodyAfter, c.photos.scaleBefore, c.photos.scaleAfter,
      entry.startWeightKg, entry.finalWeightKg, entry.reachedOn]);
  return rows[0]?.id ?? null;
}

/** Is this upload one of a claim's proof photos? (Those must not be deleted from under the claim.) */
async function usesUpload(uploadId) {
  const { rowCount } = await db.query(
    `select 1 from challenge_claims where $1 in (body_before_id, body_after_id, scale_before_id, scale_after_id) limit 1`, [uploadId]);
  return rowCount > 0;
}

// ── Admin ─────────────────────────────────────────────────────────────────────────────────────

async function listClaims(status) {
  const { rows } = await db.query(
    `select ${CLAIM}, ${PHOTOS}, m.name as "memberName", m.email as "memberEmail", m.image as "memberImage",
       e.started_on::text as "startedOn", (e.started_on + ${DAYS - 1})::text as "endsOn",
       d.name as "dietitianName"
     from challenge_claims c ${PHOTO_JOINS}
     join challenge_entries e on e.id = c.entry_id
     join members m on m.user_id = c.member_id
     left join client_assignments a on a.member_id = c.member_id
     left join members d on d.user_id = a.dietitian_id
     where ($1::text is null or c.status = $1)
     order by (c.status = 'pending') desc, c.created_at desc limit 200`, [status ?? null]);
  return rows;
}

/** Counts per status, for the console's filter pills. */
async function claimCounts() {
  const { rows } = await db.query(`select status, count(*)::int as n from challenge_claims group by status`);
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

/** Moves a claim on, only from a status that allows it. Returns the claim's member, or null if it could not move. */
async function decide(id, status, note, from) {
  const { rows } = await db.query(
    `update challenge_claims set status = $2, admin_note = $3, decided_at = now()
     where id = $1 and status = any($4::text[]) returning member_id as "memberId"`, [id, status, note, from]);
  return rows[0] ?? null;
}

module.exports = { DAYS, GOAL_KG, current, start, totals, claimForEntry, saveClaim, usesUpload, listClaims, claimCounts, decide };
