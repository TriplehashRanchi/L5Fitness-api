-- 021: more to track (waist, clinical measures, sleep and wellbeing), the week's agreed actions with a
-- coach review, and quiet hours for reminders.

-- Body and clinical measurements. One row per reading, with its unit, who gave it, and whether someone
-- checked it against a report. A reading can be corrected (updated_at changes) but is never silently replaced.
--   waist_cm            value = cm
--   bp                  value = systolic, value2 = diastolic (mmHg)
--   glucose             value = mg/dL, context = fasting | after_meal | random
--   hba1c               value = %
--   ldl, hdl, triglycerides, total_cholesterol    value = mg/dL
create table measurements (
  id          uuid primary key default gen_random_uuid(),
  member_id   text not null references members (user_id) on delete cascade,
  kind        text not null check (kind in ('waist_cm', 'bp', 'glucose', 'hba1c', 'ldl', 'hdl', 'triglycerides', 'total_cholesterol')),
  value       numeric(7,2) not null,
  value2      numeric(7,2),
  unit        text not null check (char_length(unit) <= 12),
  context     text check (context in ('fasting', 'after_meal', 'random')),
  local_day   date not null,
  source      text not null default 'self' check (source in ('self', 'device', 'clinician')),
  entered_by  text not null,                     -- the member, or the dietitian who typed it in
  verified_by text,                              -- who checked it against the report
  verified_at timestamptz,
  note        text check (char_length(note) <= 200),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz
);
create index measurements_member_idx on measurements (member_id, kind, local_day desc);

-- The optional daily check-in: sleep, energy, hunger, stress. Missing days are unknown, not failures.
create table daily_checkins (
  member_id     text not null references members (user_id) on delete cascade,
  local_day     date not null,
  sleep_hours   numeric(3,1) check (sleep_hours between 0 and 24),
  sleep_quality smallint check (sleep_quality between 1 and 5),
  energy        smallint check (energy between 1 and 5),
  hunger        smallint check (hunger between 1 and 5),
  stress        smallint check (stress between 1 and 5),
  updated_at    timestamptz not null default now(),
  primary key (member_id, local_day)
);

-- The actions a dietitian agrees with the member for one week (weeks start on Monday). Most are counted
-- from what the member logs; "custom" ones the member ticks off by hand.
create table weekly_actions (
  id           uuid primary key default gen_random_uuid(),
  member_id    text not null references members (user_id) on delete cascade,
  week_start   date not null,
  metric       text not null check (metric in ('diet', 'water', 'steps', 'workout', 'meal_log', 'weigh_in', 'checkin', 'custom')),
  title        text not null check (char_length(title) between 1 and 100),
  target_count smallint not null check (target_count between 1 and 7),   -- days (or times) in the week
  created_by   text not null,
  created_at   timestamptz not null default now()
);
create index weekly_actions_week_idx on weekly_actions (member_id, week_start);

create table weekly_action_ticks (
  action_id uuid not null references weekly_actions (id) on delete cascade,
  local_day date not null,
  primary key (action_id, local_day)
);

-- The coach's words for a week: what got in the way, and feedback for the member.
create table weekly_reviews (
  member_id      text not null references members (user_id) on delete cascade,
  week_start     date not null,
  barriers       text check (char_length(barriers) <= 600),
  coach_feedback text check (char_length(coach_feedback) <= 1000),
  reviewed_by    text not null,
  reviewed_at    timestamptz not null default now(),
  primary key (member_id, week_start)
);

-- Reminders: quiet hours (minutes after midnight on the member's phone clock), a snooze, and the
-- phone's offset from UTC so "10 pm" means the member's 10 pm. Pushes are held back during quiet hours
-- and a snooze; the message still waits in the app's inbox.
alter table members
  add column quiet_start     smallint check (quiet_start between 0 and 1439),
  add column quiet_end       smallint check (quiet_end between 0 and 1439),
  add column snooze_until    timestamptz,
  add column utc_offset_min  smallint check (utc_offset_min between -840 and 840);
