-- 023: community (regional cohorts, Fitathon missions, milestones), booked calls and live sessions, and family groups.
-- Everything here is opt-in. Nothing shows a weight, a health detail or a meal photo to anyone else.

-- A new thing a member can agree to: showing their first name (or a nickname) and their action counts to
-- the other people in their cohort. Taking it back removes them from the cohort and the leaderboards.
alter table consents drop constraint consents_purpose_check;
alter table consents add constraint consents_purpose_check
  check (purpose in ('health_data', 'wearables', 'marketing', 'call_recording', 'community'));

-- ── Cohorts and missions ──────────────────────────────────────────────────────────────────────

-- A group of members from the same region who cheer each other on. A member is in at most one.
create table cohorts (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 60),
  region      text not null default 'general' check (region in ('kerala', 'gulf', 'tamil_nadu', 'karnataka', 'andhra_telangana', 'general')),
  description text check (char_length(description) <= 300),
  active      boolean not null default true,
  created_by  text not null,
  created_at  timestamptz not null default now()
);

create table cohort_members (
  member_id    text primary key references members (user_id) on delete cascade,
  cohort_id    uuid not null references cohorts (id) on delete cascade,
  display_name text not null check (char_length(display_name) between 2 and 24),   -- what others see: never the full name or email
  joined_at    timestamptz not null default now()
);
create index cohort_members_cohort_idx on cohort_members (cohort_id);
-- Two people in one cohort cannot use the same name, so nobody can pose as someone else.
create unique index cohort_members_name_idx on cohort_members (cohort_id, lower(display_name));

-- A Fitathon mission: do something a set number of times between two dates. It counts actions (steps taken,
-- days trained, days water was logged...), never weight. `cohort_id` empty means every cohort can join.
create table missions (
  id          uuid primary key default gen_random_uuid(),
  cohort_id   uuid references cohorts (id) on delete cascade,
  title       text not null check (char_length(title) between 1 and 80),
  description text check (char_length(description) <= 300),
  metric      text not null check (metric in ('steps', 'workout_days', 'water_days', 'meal_log_days', 'checkin_days')),
  goal        int not null check (goal > 0),                  -- what one person aims for in the window
  starts_on   date not null,
  ends_on     date not null,
  active      boolean not null default true,
  created_by  text not null,
  created_at  timestamptz not null default now(),
  check (ends_on >= starts_on)
);
create index missions_window_idx on missions (starts_on, ends_on);

create table mission_joins (
  mission_id uuid not null references missions (id) on delete cascade,
  member_id  text not null references members (user_id) on delete cascade,
  joined_at  timestamptz not null default now(),
  primary key (mission_id, member_id)
);

-- ── Milestones ────────────────────────────────────────────────────────────────────────────────

-- A badge earned once. They celebrate doing things (a streak, a perfect week), never losing weight fast.
create table badges (
  member_id text not null references members (user_id) on delete cascade,
  code      text not null check (char_length(code) <= 40),
  earned_at timestamptz not null default now(),
  primary key (member_id, code)
);

-- ── Booked calls and live sessions ────────────────────────────────────────────────────────────

-- A time a dietitian offers for a one-to-one call. A member books one of their own dietitian's open times.
create table appointment_slots (
  id            uuid primary key default gen_random_uuid(),
  dietitian_id  text not null references members (user_id) on delete cascade,
  starts_at     timestamptz not null,
  duration_min  int not null default 20 check (duration_min between 10 and 120),
  kind          text not null default 'call' check (kind in ('call', 'video')),
  join_note     text check (char_length(join_note) <= 300),   -- how to join: the number to expect a call from, or a meeting link. Only the booked member sees it.
  status        text not null default 'open' check (status in ('open', 'booked', 'cancelled', 'done')),
  member_id     text references members (user_id) on delete set null,
  booked_at     timestamptz,
  reminded_at   timestamptz,
  created_at    timestamptz not null default now(),
  unique (dietitian_id, starts_at)
);
create index appointment_slots_member_idx on appointment_slots (member_id, starts_at);
create index appointment_slots_open_idx on appointment_slots (dietitian_id, starts_at) where status = 'open';

-- A group session (a live workout, a cooking class, a Q&A) at a set time, with a link to join.
create table live_sessions (
  id           uuid primary key default gen_random_uuid(),
  title        text not null check (char_length(title) between 1 and 80),
  description  text check (char_length(description) <= 400),
  starts_at    timestamptz not null,
  duration_min int not null default 45 check (duration_min between 10 and 240),
  host_id      text not null,
  join_url     text check (char_length(join_url) <= 300),
  cohort_id    uuid references cohorts (id) on delete set null,   -- empty = open to everyone
  capacity     int check (capacity > 0),
  status       text not null default 'scheduled' check (status in ('scheduled', 'cancelled')),
  reminded_at  timestamptz,
  created_at   timestamptz not null default now()
);
create index live_sessions_start_idx on live_sessions (starts_at);

create table live_rsvps (
  session_id uuid not null references live_sessions (id) on delete cascade,
  member_id  text not null references members (user_id) on delete cascade,
  joined_at  timestamptz not null default now(),
  primary key (session_id, member_id)
);

-- ── Family groups ─────────────────────────────────────────────────────────────────────────────

-- Everyone in a family keeps their own account, profile and consents. A family only lets each person choose
-- to show the others a small progress summary (agreed actions done this week and their streak). Weight,
-- health details and meal photos are never shared this way.
create table families (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(name) between 1 and 40),
  created_by text not null,
  created_at timestamptz not null default now()
);

create table family_members (
  member_id      text primary key references members (user_id) on delete cascade,   -- a person is in one family
  family_id      uuid not null references families (id) on delete cascade,
  role           text not null default 'member' check (role in ('owner', 'member')),
  share_progress boolean not null default false,                                    -- off until the person turns it on
  joined_at      timestamptz not null default now()
);
create index family_members_family_idx on family_members (family_id);

create table family_invites (
  id         uuid primary key default gen_random_uuid(),
  family_id  uuid not null references families (id) on delete cascade,
  email      text not null check (email = lower(email)),
  invited_by text not null,
  created_at timestamptz not null default now(),
  unique (family_id, email)
);
create index family_invites_email_idx on family_invites (email);
