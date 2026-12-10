-- 042: points and the weekly leaderboard.
-- A member earns points each day for doing their plan (services/points-rule.js). The server works a day's points
-- out from what was logged and keeps them here. Only today and yesterday (gym time) are ever worked out again,
-- so a day is final once it is two days old: logging an old day later earns nothing.
create table member_points (
  member_id  text not null references members (user_id) on delete cascade,
  day        date not null,
  points     int  not null check (points >= 0),
  detail     jsonb not null default '{}'::jsonb,   -- what the points were for: plan, bonus, water, steps, checkin, streak
  updated_at timestamptz not null default now(),
  primary key (member_id, day)
);
create index member_points_day_idx on member_points (day);

-- Everyone is on the leaderboard unless they choose to hide (Leaderboard screen).
alter table members add column leaderboard_hidden boolean not null default false;

-- Each finished week is announced once ("You finished #3 of 40 …"), even with several servers running.
create table leaderboard_weeks (
  week_start   date primary key,
  announced_at timestamptz not null default now()
);

-- Notifications about the leaderboard get their own kind, so the app can open the Leaderboard from them.
alter table notifications drop constraint if exists notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind in ('general', 'message', 'meals', 'workout', 'plan', 'session', 'checkin', 'care', 'leaderboard'));
