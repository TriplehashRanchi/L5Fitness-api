/**
 * Family groups. Each person keeps their own account, profile and consents. A family is only a way to
 * invite each other and, if each person chooses, to see a small progress summary. Nothing else is shared.
 */
const db = require('../services/db');

const MAX_MEMBERS = 6;

/** The family a person is in, with their role and sharing choice, or null. */
async function of(memberId) {
  const { rows } = await db.query(
    `select f.id, f.name, fm.role, fm.share_progress as "shareProgress" from family_members fm join families f on f.id = fm.family_id where fm.member_id = $1`, [memberId]);
  return rows[0] ?? null;
}

/** Everyone in the family: first name, role and whether they show their progress. Never an email or a surname. */
async function people(familyId) {
  const { rows } = await db.query(
    `select fm.member_id as "memberId", split_part(trim(m.name), ' ', 1) as "firstName", fm.role, fm.share_progress as "shareProgress"
     from family_members fm join members m on m.user_id = fm.member_id where fm.family_id = $1 order by fm.joined_at, m.name`, [familyId]);
  return rows;
}

async function invites(familyId) {
  const { rows } = await db.query('select id, email, created_at as "createdAt" from family_invites where family_id = $1 order by created_at', [familyId]);
  return rows;
}

/** A new family with this person as its owner. Returns null when they are already in one. */
async function create(ownerId, name) {
  return db.transaction(async (client) => {
    if ((await client.query('select 1 from family_members where member_id = $1', [ownerId])).rows[0]) return null;
    const { rows } = await client.query('insert into families (name, created_by) values ($1, $2) returning id', [name, ownerId]);
    await client.query(`insert into family_members (member_id, family_id, role) values ($1, $2, 'owner')`, [ownerId, rows[0].id]);
    return rows[0].id;
  });
}

/** Invites an email. Returns 'FULL', 'ALREADY_IN' or 'ALREADY_INVITED' when it cannot, else null. */
async function invite(familyId, email, by) {
  return db.transaction(async (client) => {
    const { rows } = await client.query(
      `select (select count(*)::int from family_members where family_id = $1) + (select count(*)::int from family_invites where family_id = $1) as n`, [familyId]);
    if (rows[0].n >= MAX_MEMBERS) return 'FULL';
    const inside = await client.query(
      `select 1 from family_members fm join members m on m.user_id = fm.member_id where fm.family_id = $1 and lower(m.email) = $2`, [familyId, email]);
    if (inside.rows[0]) return 'ALREADY_IN';
    const res = await client.query('insert into family_invites (family_id, email, invited_by) values ($1, $2, $3) on conflict do nothing', [familyId, email, by]);
    return res.rowCount ? null : 'ALREADY_INVITED';
  });
}

async function removeInvite(familyId, inviteId) {
  const { rowCount } = await db.query('delete from family_invites where id = $1 and family_id = $2', [inviteId, familyId]);
  return rowCount > 0;
}

/** Invitations waiting for this person's (verified) email: the family's name and who asked. */
async function invitationsFor(email) {
  if (!email) return [];
  const { rows } = await db.query(
    `select i.id, f.name as "familyName", split_part(trim(m.name), ' ', 1) as "invitedBy"
     from family_invites i join families f on f.id = i.family_id left join members m on m.user_id = i.invited_by where i.email = lower($1) order by i.created_at`, [email]);
  return rows;
}

/** Accepts an invitation addressed to `email`. Returns the family id, 'GONE', 'FULL' or 'IN_FAMILY'. */
async function accept(inviteId, memberId, email) {
  return db.transaction(async (client) => {
    const { rows } = await client.query('select family_id as "familyId" from family_invites where id = $1 and email = lower($2) for update', [inviteId, email]);
    if (!rows[0]) return 'GONE';
    if ((await client.query('select 1 from family_members where member_id = $1', [memberId])).rows[0]) return 'IN_FAMILY';
    const n = await client.query('select count(*)::int n from family_members where family_id = $1', [rows[0].familyId]);
    if (n.rows[0].n >= MAX_MEMBERS) return 'FULL';
    await client.query(`insert into family_members (member_id, family_id, role) values ($1, $2, 'member')`, [memberId, rows[0].familyId]);
    await client.query('delete from family_invites where family_id = $1 and email = lower($2)', [rows[0].familyId, email]);
    return rows[0].familyId;
  });
}

async function decline(inviteId, email) {
  const { rowCount } = await db.query('delete from family_invites where id = $1 and email = lower($2)', [inviteId, email]);
  return rowCount > 0;
}

async function setShare(memberId, share) {
  await db.query('update family_members set share_progress = $2 where member_id = $1', [memberId, share]);
}

/** Leaves the family. If the owner leaves, the person who joined next takes over; the last one out closes it. */
async function leave(memberId) {
  await db.transaction(async (client) => {
    const { rows } = await client.query('select family_id as "familyId", role from family_members where member_id = $1', [memberId]);
    if (!rows[0]) return;
    await client.query('delete from family_members where member_id = $1', [memberId]);
    const rest = await client.query('select member_id as "memberId" from family_members where family_id = $1 order by joined_at', [rows[0].familyId]);
    if (!rest.rows.length) await client.query('delete from families where id = $1', [rows[0].familyId]);
    else if (rows[0].role === 'owner') await client.query(`update family_members set role = 'owner' where member_id = $1`, [rest.rows[0].memberId]);
  });
}

/** The owner removes someone else. */
async function remove(familyId, memberId) {
  const { rowCount } = await db.query(`delete from family_members where family_id = $1 and member_id = $2 and role <> 'owner'`, [familyId, memberId]);
  return rowCount > 0;
}

module.exports = { MAX_MEMBERS, of, people, invites, create, invite, removeInvite, invitationsFor, accept, decline, setShare, leave, remove };
