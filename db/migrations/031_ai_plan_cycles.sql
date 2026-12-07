-- 031: L5 Coach plans a month at a time instead of every morning, to spend as few AI tokens as possible.
-- One AI call writes a member's week (7 meal days, a weekly workout split and 4 weeks of progression); the
-- server lays it over 30 days. It is written again only when something about that member changes (weight,
-- goal, food, allergies, health, targets, a pause, language…), when the month is about to run out, or when
-- the member tells L5 Coach about a lasting problem. A new member gets theirs once their profile is done.

-- The member's current month. `fingerprint` is a hash of everything the plan was made from; `inputs` keeps
-- those values so the console can say what changed. `pending_*` is a change noticed but not yet acted on:
-- the plan is rewritten 10 minutes after a change is first noticed, so several edits in a row cost one AI call.
create table ai_plan_cycles (
  member_id      text primary key references members (user_id) on delete cascade,
  starts_on      date,                -- null until the first month is written (a failed first try keeps its count here)
  ends_on        date,
  fingerprint    text,
  inputs         jsonb not null default '{}',
  weight_kg      numeric(5,1),
  reason         text,
  summary        text,
  model          text,
  pending_reason text,
  pending_at     timestamptz,
  failures       int not null default 0,
  last_error     text,
  retry_at       timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- Lasting problems the member told L5 Coach in chat ("knee pain for weeks", "started thyroid tablets").
-- The planner keeps them in mind every month; a new one rewrites the month.
create table ai_member_notes (
  id         uuid primary key default gen_random_uuid(),
  member_id  text not null references members (user_id) on delete cascade,
  note       text not null check (char_length(note) <= 280),
  created_at timestamptz not null default now()
);
create index ai_member_notes_member_idx on ai_member_notes (member_id, created_at desc);

-- The morning hour no longer applies.
update app_settings set value = value - 'hour' where key = 'ai_planner';
