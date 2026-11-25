const { Router } = require('express');

const authController = require('../controllers/auth.controller');
const uploadController = require('../controllers/upload.controller');
const fitness = require('../controllers/fitness.controller');
const classController = require('../controllers/class.controller');
const wellness = require('../controllers/wellness.controller');
const { health } = require('../controllers/health.controller');
const profile = require('../controllers/profile.controller');
const dietController = require('../controllers/diet.controller');
const adminController = require('../controllers/admin.controller');
const notify = require('../controllers/notification.controller');
const coach = require('../controllers/coach.controller');
const chat = require('../controllers/chat.controller');
const challengeController = require('../controllers/challenge.controller');
const ai = require('../controllers/ai.controller');
const { requireAuth, requireDietitian, requireAdmin } = require('../middleware/require-auth');
const { adminLoginLimiter } = require('../middleware/rate-limit');

const router = Router();

router.get('/health', health);

// The console admin's own sign-in (email + password from the API's .env)
router.post('/staff/login', adminLoginLimiter, adminController.adminLogin);

// Who is signed in? (sign-up, login and Google sign-in are done in the app, with Firebase)
router.get('/auth/me', requireAuth, authController.me);

// Everything below needs a logged-in member.
router.use(requireAuth);

// Targets, settings and account deletion.
router.get('/me/targets', coach.myTargets);
router.get('/me/day', coach.myDay);
router.get('/me/settings', wellness.getSettings);
router.put('/me/settings', wellness.updateSettings);
router.delete('/me', wellness.deleteAccountData);

// Workout catalog
router.get('/workouts', fitness.listWorkouts);
router.get('/workouts/categories', fitness.listCategories);

// Tracking: the workouts a member has done, and their weekly goal
router.post('/workout-logs', fitness.createLog);
router.get('/workout-logs', fitness.listLogs);
router.get('/workout-logs/history', fitness.logHistory);
router.delete('/workout-logs/:id', fitness.removeLog);

// Profile (the setup questions) and weight
router.get('/me/profile', profile.getProfile);
router.put('/me/profile', profile.saveProfile);
router.post('/me/onboarding/complete', profile.completeOnboarding);
router.post('/me/weight', profile.addWeight);

// Diet plan: read what the dietitian posted and tick what was done
router.get('/diet', dietController.getMyDiet);
router.put('/diet/items/:id/done', dietController.markDone);
router.delete('/diet/items/:id/done', dietController.markUndone);

// Chat with the member's dietitian
router.get('/chat', chat.myChat);
router.post('/chat', chat.sendMine);

// The AI coach: answers anything, knowing the member's plan. On only when ANTHROPIC_API_KEY is set.
router.get('/ai/status', ai.status);
router.post('/ai/chat', ai.chat);

// The 90-day challenge and its prize claim
router.get('/challenge', challengeController.mine);
router.post('/challenge/start', challengeController.start);
router.post('/challenge/claim', challengeController.claim);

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
router.get('/dietitian/clients', dietController.listClients);
router.get('/dietitian/chat/unread', chat.unread);
router.get('/dietitian/chats', chat.inbox);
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
router.post('/dietitian/plans/bulk', dietController.bulkPlan);
router.post('/dietitian/clients/:id/plan', dietController.addItem);
router.post('/dietitian/clients/:id/plan/copy', dietController.copyDay);
router.delete('/dietitian/plan-items/:id', dietController.removeItem);

// Admin: the one admin manages dietitians, assignments and the gym's catalog
router.use('/admin', requireAdmin);
router.get('/admin/overview', adminController.overview);
router.get('/admin/chats', chat.staffChats);
router.get('/admin/chats/:dietitianId', chat.staffChat);
router.post('/admin/chats/:dietitianId', chat.sendToDietitian);
router.get('/admin/claims', challengeController.listClaims);
router.patch('/admin/claims/:id', challengeController.decideClaim);
router.get('/admin/search', adminController.search);
router.get('/admin/dietitians', adminController.listDietitians);
router.post('/admin/dietitians', adminController.inviteDietitian);
router.patch('/admin/dietitians/:id', adminController.updateDietitian);
router.delete('/admin/dietitians/:id', adminController.removeDietitian);
router.delete('/admin/dietitian-invites/:email', adminController.removeInvite);
router.get('/admin/members', adminController.listMembers);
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
router.post('/water', wellness.addWater);
router.get('/water', wellness.listWater);
router.delete('/water/:id', wellness.removeWater);
router.post('/meals', wellness.createMeal);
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
