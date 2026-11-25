/**
 * Who may read and write a chat thread. This one rule is used by the API routes AND by the live
 * connection, so the two can never disagree.
 *
 *   client thread: the member, and the dietitian the member is assigned to RIGHT NOW (accepted, not
 *                  disabled, and the member still agrees to share). Nobody else: not the admin, not a
 *                  dietitian the member used to have.
 *   staff thread:  that dietitian (while they are a dietitian and not disabled), and the admin.
 *
 * Returns the role the person speaks with in that thread ('member', 'dietitian' or 'admin'), or null.
 */
const coaching = require('../models/coaching.model');
const members = require('../models/member.model');

async function roleIn(thread, userId) {
  if (!thread || typeof userId !== 'string' || !userId) return null;
  const { role, disabled } = await members.accessOf(userId);
  if (disabled) return null;

  if (thread.kind === 'client') {
    if (userId !== thread.memberId && userId !== thread.dietitianId) return null;
    const care = await coaching.status(thread.memberId);
    if (care.status !== 'accepted' || care.dietitianId !== thread.dietitianId) return null;
    if (userId === thread.memberId) return role === 'member' ? 'member' : null;
    return role === 'dietitian' ? 'dietitian' : null;
  }
  if (thread.kind === 'staff') {
    if (role === 'admin') return 'admin';
    return role === 'dietitian' && userId === thread.dietitianId ? 'dietitian' : null;
  }
  return null;
}

module.exports = { roleIn };
