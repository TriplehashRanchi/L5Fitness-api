-- 030: L5 Coach writes members' daily plans. Every morning (in each member's own time zone) the AI writes
-- the day's meals and workout for each member it is switched on for, keeping their health in mind.
-- The admin chooses in the console who plans (AI or dietitians) and which members get AI plans.

-- Gym-wide settings, one row per setting. The AI planner's row:
--   { "mode": "ai" | "ai_unassigned" | "dietitian",  who writes plans
--     "audience": "everyone" | "plans",               every member, or only members on chosen membership plans
--     "planIds": [uuid…],                             those membership plans
--     "hour": 0-23 }                                  when the morning plan is written, member's local time
create table app_settings (
  key        text primary key,
  value      jsonb not null,
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into app_settings (key, value) values
  ('ai_planner', '{"mode": "ai", "audience": "everyone", "planIds": [], "hour": 5}');

-- One row per member per day the planner looked at: what it did, so a day is planned once, a failure is
-- retried a few times only, and the admin can see what happened.
create table ai_plan_runs (
  member_id  text not null references members (user_id) on delete cascade,
  plan_day   date not null,
  status     text not null check (status in ('done', 'skipped', 'failed')),
  reason     text check (char_length(reason) <= 300),     -- why it skipped or failed, or what a re-plan was for
  summary    text check (char_length(summary) <= 300),    -- the plan in one line
  attempts   int not null default 1,
  replans    int not null default 0,                      -- re-plans asked for in chat that day (fever, no time…)
  model      text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (member_id, plan_day)
);
create index ai_plan_runs_day_idx on ai_plan_runs (plan_day);

-- The admin can switch AI plans off for one member (their dietitian plans by hand instead).
alter table members add column ai_plans_off boolean not null default false;
