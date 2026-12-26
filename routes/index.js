const { Router } = require('express');

const authController = require('../controllers/auth.controller');
const uploadController = require('../controllers/upload.controller');
const fitness = require('../controllers/fitness.controller');
const classController = require('../controllers/class.controller');
const wellness = require('../controllers/wellness.controller');
const { health } = require('../controllers/health.controller');
const profile = require('../controllers/profile.controller');
const dietController = require('../controllers/diet.controller');
const planTemplates = require('../controllers/plan-template.controller');
const adminController = require('../controllers/admin.controller');
const notify = require('../controllers/notification.controller');
const coach = require('../controllers/coach.controller');
const chat = require('../controllers/chat.controller');
const challengeController = require('../controllers/challenge.controller');
const ai = require('../controllers/ai.controller');
const aiPlannerController = require('../controllers/ai-planner.controller');
const clinical = require('../controllers/clinical.controller');
const privacy = require('../controllers/privacy.controller');
const caseController = require('../controllers/case.controller');
const progressController = require('../controllers/progress.controller');
const membershipController = require('../controllers/membership.controller');
const communityController = require('../controllers/community.controller');
const sessionController = require('../controllers/session.controller');
const familyController = require('../controllers/family.controller');
const storyController = require('../controllers/story.controller');
const foodController = require('../controllers/food.controller');
const pointsController = require('../controllers/points.controller');
const eventController = require('../controllers/event.controller');
const metrics = require('../services/metrics');
const { auditMember } = require('../middleware/audit');
const { idempotent } = require('../middleware/idempotent');
const { requireAuth, requireDietitian, requireAdmin } = require('../middleware/require-auth');
const { adminLoginLimiter } = require('../middleware/rate-limit');

const router = Router();

router.get('/health', health);

// The privacy policy, terms and account-deletion pages live on the console's site now; old links go there.
for (const page of ['privacy', 'terms', 'delete-account'])
  router.get(`/${page}`, (req, res) => res.redirect(301, `https://app.level5fitness.cloud/${page}`));

// The console admin's own sign-in (email + password from the API's .env)
router.post('/staff/login', adminLoginLimiter, adminController.adminLogin);

// Who is signed in? (sign-up, login and Google sign-in are done in the app, with Firebase)
router.get('/auth/me', requireAuth, authController.me);

// A progress summary PDF. The link carries its own five-minute proof, so it opens in a browser without signing in.
router.get('/files/summary', progressController.summaryFile);

// Everything below needs a logged-in member.
router.use(requireAuth);

// Targets, settings and account deletion.
router.get('/me/targets', coach.myTargets);
router.get('/me/day', coach.myDay);
router.get('/me/calories', coach.myCalories);
router.get('/me/settings', wellness.getSettings);
router.put('/me/settings', wellness.updateSettings);
router.delete('/me', wellness.deleteAccountData);

// Privacy: what the member agreed to, and a copy of everything stored about them
router.get('/me/consents', privacy.myConsents);
router.put('/me/consents', privacy.setConsent);
router.get('/me/export', privacy.exportMine);

// Workout catalog
router.get('/workouts', fitness.listWorkouts);
router.get('/workouts/categories', fitness.listCategories);

// Tracking: the workouts a member has done, and their weekly goal
router.post('/workout-logs', idempotent, fitness.createLog);
router.get('/workout-logs', fitness.listLogs);
router.get('/workout-logs/history', fitness.logHistory);
router.delete('/workout-logs/:id', fitness.removeLog);

// Profile (the setup questions) and weight
router.get('/me/profile', profile.getProfile);
router.put('/me/profile', profile.saveProfile);
router.post('/me/onboarding/complete', profile.completeOnboarding);
router.post('/me/weight', idempotent, profile.addWeight);

// Tracking: waist and clinical readings, the daily check-in, the week's result card, the 30/60/90-day summaries, reminders
router.get('/me/measurements', progressController.myMeasurements);
router.post('/me/measurements', idempotent, progressController.addMine);
router.put('/me/measurements/:mid', progressController.updateMine);
router.delete('/me/measurements/:mid', progressController.removeMine);
router.get('/me/checkins', progressController.myCheckins);
router.put('/me/checkins/:day', progressController.saveCheckin);
// What the check-ins say over time, and L5 Coach's read of them (written only when due)
router.get('/me/wellbeing', progressController.myWellbeing);
router.post('/me/wellbeing/read', progressController.wellbeingRead);
router.get('/me/week', progressController.myWeek);
router.put('/me/week/actions/:aid/tick', progressController.tickAction);
router.get('/me/summaries', progressController.mySummaries);
router.get('/me/summaries/:days', progressController.mySummary);
router.post('/me/summaries/:days/link', progressController.mySummaryLink);
router.get('/me/reminders', progressController.myReminders);
router.put('/me/reminders', progressController.setReminders);

// Membership: what the member has, what it includes, and a request to cancel
router.get('/me/membership', membershipController.mine);
router.post('/me/membership/cancel-request', membershipController.requestCancel);

// Points and the weekly leaderboard (everyone is on it unless they hide)
router.get('/me/leaderboard', pointsController.board);
router.get('/me/score', pointsController.score);
router.get('/me/streak', pointsController.streakPage);
router.put('/me/leaderboard', pointsController.setVisibility);

// Events the admin starts: join, then one photo a day from Home; the results when it is over
router.get('/me/events', eventController.mine);
router.get('/me/events/:id', eventController.detail);
router.get('/me/events/:id/feed', eventController.feed);
router.post('/me/events/photos/:pid/report', eventController.reportPhoto);
router.post('/me/events/photos/:pid/block', eventController.blockOwner);
router.post('/me/events/:id/join', eventController.join);
router.delete('/me/events/:id/join', eventController.leave);
router.post('/me/events/:id/entry', eventController.addEntry);

// Community: the communities the admin made for this member, their chats and missions (all opt-in)
router.get('/me/community', communityController.mine);
router.put('/me/community/profile', communityController.setProfile);
router.post('/me/community/leave', communityController.leave);
router.get('/me/communities/:id', communityController.detail);
router.post('/me/communities/:id/join', communityController.join);
router.post('/me/communities/:id/accept', communityController.accept);
router.post('/me/communities/:id/decline', communityController.decline);
router.post('/me/communities/:id/leave', communityController.leaveOne);
router.get('/me/community-groups/:gid/chat', chat.groupChat);
router.post('/me/community-groups/:gid/chat', chat.sendGroup);
router.delete('/me/community/chat/:mid', chat.deleteMyGroupMessage);
router.post('/me/community/chat/:mid/report', chat.reportMessage);
router.post('/me/community/chat/:mid/block', chat.blockWriter);
router.get('/me/community/blocks', chat.myBlocks);
router.delete('/me/community/blocks/:id', chat.unblockPerson);
router.post('/me/missions/:mid/join', communityController.joinMission);
router.delete('/me/missions/:mid/join', communityController.leaveMission);
router.get('/me/milestones', communityController.milestones);

// Testimonials on Home (the admin adds them): read them and cheer
router.get('/stories', storyController.home);
router.get('/stories/:id/video', storyController.video);
router.post('/stories/:id/cheer', storyController.cheer);
router.delete('/stories/:id/cheer', storyController.uncheer);

// Booked calls with the dietitian, and live group sessions
router.get('/me/calls', sessionController.myCalls);
router.post('/me/calls/:id/book', sessionController.book);
router.post('/me/calls/:id/cancel', sessionController.cancelMine);
router.get('/me/live', sessionController.myLive);
router.post('/me/live/:id/rsvp', sessionController.rsvp);
router.delete('/me/live/:id/rsvp', sessionController.unrsvp);

// Family: invite each other, and choose what (if anything) to show
router.get('/me/family', familyController.mine);
router.post('/me/family', familyController.create);
router.post('/me/family/invites', familyController.invite);
router.delete('/me/family/invites/:id', familyController.removeInvite);
router.post('/me/family/invitations/:id/accept', familyController.accept);
router.post('/me/family/invitations/:id/decline', familyController.decline);
router.put('/me/family/share', familyController.share);
router.post('/me/family/leave', familyController.leave);
router.delete('/me/family/members/:memberId', familyController.removeMember);

// Clinical pause (illness, injury, a clinician's restriction): the member starts it and asks to restart
router.get('/me/pause', clinical.mine);
router.post('/me/pause', clinical.startMine);
router.post('/me/pause/restart', clinical.requestRestart);

// Diet plan: read what the dietitian posted and tick what was done
router.get('/diet', dietController.getMyDiet);
router.get('/me/month', dietController.getMyMonth);
router.put('/diet/items/:id/done', dietController.markDone);
router.delete('/diet/items/:id/done', dietController.markUndone);
// The day's planned workout, ticked as done (a workout log on that day)
router.put('/me/training/:id/done', dietController.markTrainingDone);
router.delete('/me/training/:id/done', dietController.markTrainingUndone);

// Chat with the member's dietitian
router.get('/me/chats', chat.myChats);
router.get('/chat', chat.myChat);
router.post('/chat', chat.sendMine);

// The AI coach: answers anything (photos too), knowing the member's plan, and logs for them. On only when OPENAI_API_KEY is set.
router.get('/ai/status', ai.status);
router.post('/ai/chat', ai.chat);

// The 90-day habit challenge
router.get('/challenge', challengeController.mine);
router.post('/challenge/start', challengeController.start);

// Home screen: plan, today's stats, weekly streak, programs and today's classes in one call
router.get('/home', fitness.home);
router.put('/me/steps', coach.saveSteps);
router.get('/me/steps', coach.myStepHistory);
router.get('/me/activity', coach.myActivity);

// Who am I, for the web console's sign-in gate (works for any signed-in person)
router.get('/staff/me', adminController.staffMe);

// Notifications are sent by the API itself when something happens (see services/notify-member.js).
// Here: register this phone or browser, read the inbox, mute
router.post('/me/push-token', notify.registerToken);
router.post('/me/push-token/remove', notify.removeToken);
router.put('/me/notification-settings', notify.setPreferences);
router.get('/notifications', notify.inbox);
router.post('/notifications/read', notify.markRead);

// Dietitian tools: clients, their details, and their plans (a dietitian sees only their own clients)
router.use('/dietitian', requireDietitian);
// Every look at, or change of, one client's data is written to the access log (see middleware/audit.js).
router.use('/dietitian/clients/:id', auditMember('client'));
// Cases: the work queue the rules engine fills (a dietitian sees their own clients', the admin sees all)
router.get('/dietitian/cases', caseController.list);
router.get('/dietitian/cases/:id', caseController.detail);
router.post('/dietitian/cases/:id/actions', caseController.act);
// Calls a dietitian offers and live sessions (the admin can see everyone's)
router.get('/dietitian/calls', sessionController.staffCalls);
router.post('/dietitian/calls', sessionController.offerTimes);
router.delete('/dietitian/calls/:id', sessionController.withdraw);
router.post('/dietitian/calls/:id/done', sessionController.done);
router.get('/dietitian/live', sessionController.staffLive);
router.post('/dietitian/live', sessionController.createLive);
router.delete('/dietitian/live/:id', sessionController.cancelLive);
router.get('/dietitian/clients', dietController.listClients);
router.get('/dietitian/chat/unread', chat.unread);
router.get('/dietitian/chats', chat.inbox);
// Communities: the admin runs every one, a dietitian the ones they host
router.get('/dietitian/community', communityController.staffList);
router.get('/dietitian/community/groups/:gid/chat', chat.staffGroupChat);
router.post('/dietitian/community/groups/:gid/chat', chat.staffSendGroup);
router.get('/dietitian/community/reports', chat.staffReports);
router.post('/dietitian/community/reports/:id', chat.handleReport);
router.get('/dietitian/community/:cohortId', communityController.staffDetail);
router.get('/dietitian/community/:cohortId/candidates', communityController.candidates);
router.post('/dietitian/community/:cohortId/invite', communityController.invite);
router.post('/dietitian/community/:cohortId/people/:memberId/approve', communityController.approve);
router.put('/dietitian/community/:cohortId/people/:memberId/mute', communityController.mutePerson);
router.delete('/dietitian/community/:cohortId/people/:memberId', communityController.removePerson);
router.post('/dietitian/community/:cohortId/missions', communityController.saveCohortMission);
router.put('/dietitian/community/:cohortId/missions/:mid', communityController.saveCohortMission);
router.post('/dietitian/community/:cohortId/groups', communityController.createGroup);
router.put('/dietitian/community/:cohortId/groups/:gid', communityController.updateGroup);
router.post('/dietitian/community/:cohortId/groups/:gid/move', communityController.moveGroup);
router.delete('/dietitian/community/:cohortId/groups/:gid', communityController.deleteGroup);
router.delete('/dietitian/community/messages/:mid', chat.staffDeleteGroupMessage);
router.get('/dietitian/admin-chat', chat.adminChat);
router.post('/dietitian/admin-chat', chat.sendToAdmin);
router.get('/dietitian/clients/:id/chat', chat.clientChat);
router.post('/dietitian/clients/:id/chat', chat.sendToClient);
router.post('/dietitian/clients/:id/accept', dietController.acceptClient);
router.get('/dietitian/clients/:id/training', dietController.getTraining);
router.put('/dietitian/clients/:id/training', dietController.saveTraining);
router.delete('/dietitian/clients/:id/training', dietController.removeTraining);
router.get('/dietitian/clients/:id', dietController.clientDetail);
router.get('/dietitian/clients/:id/plan', dietController.clientPlan);
router.get('/dietitian/clients/:id/targets', coach.getTargets);
router.put('/dietitian/clients/:id/targets', coach.saveTargets);
router.get('/dietitian/clients/:id/day', coach.clientDay);
router.get('/dietitian/clients/:id/week', coach.clientWeek);
router.get('/dietitian/clients/:id/calories', coach.clientCalories);
router.get('/dietitian/clients/:id/weekly', progressController.clientWeek);
router.put('/dietitian/clients/:id/weekly/actions', progressController.setActions);
router.put('/dietitian/clients/:id/weekly/review', progressController.saveReview);
router.get('/dietitian/clients/:id/measurements', progressController.clientMeasurements);
router.post('/dietitian/clients/:id/measurements', progressController.addForClient);
router.post('/dietitian/clients/:id/measurements/:mid/verify', progressController.verifyReading);
router.post('/dietitian/clients/:id/summaries/:days/link', progressController.clientSummaryLink);
router.get('/dietitian/clients/:id/cases', caseController.forClient);
router.put('/dietitian/clients/:id/lifecycle', caseController.setLifecycle);
router.delete('/dietitian/clients/:id/lifecycle', caseController.clearLifecycle);
router.post('/dietitian/clients/:id/pause', clinical.pauseClient);
router.post('/dietitian/clients/:id/resume', clinical.resumeClient);
router.post('/dietitian/clients/:id/screening/review', clinical.reviewScreening);
router.post('/dietitian/plans/bulk', dietController.bulkPlan);
router.get('/dietitian/plan-templates', planTemplates.list);
router.post('/dietitian/plan-templates', planTemplates.create);
router.delete('/dietitian/plan-templates/:id', planTemplates.remove);
router.post('/dietitian/clients/:id/plan', dietController.addItem);
router.post('/dietitian/clients/:id/plan/copy', dietController.copyDay);
router.delete('/dietitian/plan-items/:id', dietController.removeItem);

// Admin: the one admin manages dietitians, assignments and the gym's catalog
router.use('/admin', requireAdmin);
router.use('/admin/members/:id', auditMember('member'));
router.get('/admin/access-log', privacy.accessLogList);
router.post('/admin/rules/run', caseController.runNow);
router.get('/admin/cohorts', communityController.listCohorts);
router.get('/admin/cohorts/options', communityController.options);
router.post('/admin/cohorts/preview', communityController.preview);
router.post('/admin/cohorts/image', communityController.startImageUpload);
router.post('/admin/cohorts', communityController.createCohort);
router.put('/admin/cohorts/:id', communityController.updateCohort);
router.delete('/admin/cohorts/:id', communityController.deleteCohort);
router.get('/admin/missions', communityController.listMissions);
router.post('/admin/missions', communityController.createMission);
router.put('/admin/missions/:id', communityController.updateMission);
router.get('/admin/stories', storyController.list);
router.post('/admin/stories', storyController.add);
router.post('/admin/stories/video', storyController.startUpload);
router.delete('/admin/stories/:id', storyController.remove);
router.get('/admin/events', eventController.list);
router.post('/admin/events/image', eventController.startImageUpload);
router.post('/admin/events', eventController.create);
router.get('/admin/events/:id', eventController.adminDetail);
router.put('/admin/events/:id', eventController.update);
router.post('/admin/events/:id/end', eventController.end);
router.post('/admin/events/:id/photos/:pid/keep', eventController.keepPhoto);
router.delete('/admin/events/:id', eventController.remove);
router.get('/admin/members/:id/events/:eid', eventController.memberEntries);
router.delete('/admin/members/:id/events/:eid/entries/:day', eventController.removeEntry);
router.get('/admin/foods', foodController.adminList);
router.post('/admin/foods', foodController.create);
router.put('/admin/foods/:id', foodController.update);
router.get('/admin/plans', membershipController.listPlans);
router.post('/admin/plans', membershipController.createPlan);
router.put('/admin/plans/:id', membershipController.updatePlan);
router.get('/admin/memberships', membershipController.listAll);
router.get('/admin/renewals', membershipController.renewals);
router.post('/admin/members/:id/membership', membershipController.assign);
router.post('/admin/members/:id/membership/cancel', membershipController.cancel);
router.get('/admin/metrics', async (req, res) => res.json(await metrics.compute()));
router.get('/admin/lifecycle', caseController.lifecycleCounts);
router.get('/admin/overview', adminController.overview);
router.get('/admin/chats', chat.staffChats);
router.get('/admin/chats/:dietitianId', chat.staffChat);
router.post('/admin/chats/:dietitianId', chat.sendToDietitian);
router.get('/admin/search', adminController.search);
router.get('/admin/dietitians', adminController.listDietitians);
router.post('/admin/dietitians', adminController.inviteDietitian);
router.patch('/admin/dietitians/:id', adminController.updateDietitian);
router.delete('/admin/dietitians/:id', adminController.removeDietitian);
router.delete('/admin/dietitian-invites/:email', adminController.removeInvite);
router.get('/admin/members', adminController.listMembers);
// The AI planner: L5 Coach writes members' daily meals and workouts every morning
router.get('/admin/ai-planner', aiPlannerController.overview);
router.put('/admin/ai-planner', aiPlannerController.save);
router.post('/admin/ai-planner/run', aiPlannerController.runNow);
router.post('/admin/ai-planner/members/:id/plan', aiPlannerController.planOne);
router.put('/admin/ai-planner/members/:id', aiPlannerController.setMember);
router.put('/admin/members/:id/assignment', adminController.setAssignment);
router.post('/admin/assignments/bulk', adminController.bulkAssign);
router.get('/admin/workouts', adminController.listWorkouts);
router.post('/admin/workouts', adminController.createWorkout);
router.put('/admin/workouts/:id', adminController.updateWorkout);
router.delete('/admin/workouts/:id', adminController.deactivateWorkout);
router.post('/admin/categories', adminController.createCategory);
router.get('/admin/plan', adminController.weeklyPlan);
router.put('/admin/plan/:weekday', adminController.setPlanDay);
router.get('/admin/classes', adminController.listClasses);
router.post('/admin/classes', adminController.createClass);
router.put('/admin/classes/:id', adminController.updateClass);
router.delete('/admin/classes/:id', adminController.deactivateClass);

// Settings (goals), water intake, meals with photos, and account deletion
router.post('/water', idempotent, wellness.addWater);
router.get('/water', wellness.listWater);
router.delete('/water/:id', wellness.removeWater);
// The food library (kept on the phone), meal suggestions from a photo, and the member's language
router.get('/foods', foodController.list);
router.post('/meals/suggest', foodController.suggest);
router.post('/meals/analyze', foodController.analyze);
router.get('/me/language', foodController.myLanguage);
router.put('/me/language', foodController.setLanguage);
router.post('/meals', idempotent, wellness.createMeal);
router.get('/meals', wellness.listMeals);
router.delete('/meals/:id', wellness.removeMeal);

// Classes and bookings
router.get('/classes', classController.list);
router.post('/classes/:id/bookings', classController.book);
router.delete('/classes/:id/bookings/:date', classController.cancel);

// Uploads (Postgres row + object in storage)
router.post('/uploads', uploadController.create);
router.get('/uploads', uploadController.list);
router.post('/uploads/:id/complete', uploadController.complete);
router.delete('/uploads/:id', uploadController.remove);

module.exports = router;
