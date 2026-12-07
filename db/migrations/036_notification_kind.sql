-- 036: what a notification is about, so the app can filter it (Meals, Workouts…) and give it the right button.
-- Set by services/notify-member.js for every new one. Older rows: chat messages are known by their screen,
-- the rest stay 'general'.
alter table notifications add column kind text not null default 'general'
  check (kind in ('general', 'message', 'meals', 'workout', 'plan', 'session', 'checkin', 'care'));
update notifications set kind = 'message' where screen = 'diet';
