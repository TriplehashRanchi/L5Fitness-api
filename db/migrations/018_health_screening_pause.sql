-- 018: health screening answers and clinical pauses.

-- Screening: medication, pregnancy, injury and clinician restrictions. Every answer is optional:
-- null means "not answered" (unknown), never "no". A dietitian reviews higher-risk answers before
-- prescribing exercise or calorie targets; any change to the answers asks for a new review.
alter table body_profiles
  add column takes_medication      boolean,
  add column pregnancy_status      text check (pregnancy_status in ('no', 'pregnant', 'breastfeeding')),
  add column has_injury            boolean,
  add column injury_notes          text check (char_length(injury_notes) <= 300),
  add column has_restriction       boolean,
  add column restriction_notes     text check (char_length(restriction_notes) <= 300),
  add column screening_updated_at  timestamptz,
  add column screening_reviewed_at timestamptz,
  add column screening_reviewed_by text;

-- A clinical pause: illness, injury or a clinician's restriction. While it lasts the member's plan
-- reminders stop. The member can start a pause and ask to restart; only staff confirm the restart
-- (the clinical review before restarting). At most one open pause per member.
create table health_pauses (
  id                   uuid primary key default gen_random_uuid(),
  member_id            text not null references members (user_id) on delete cascade,
  reason               text not null check (reason in ('illness', 'injury', 'clinician', 'other')),
  note                 text check (char_length(note) <= 300),
  status               text not null default 'paused' check (status in ('paused', 'restart_requested', 'resumed')),
  started_at           timestamptz not null default now(),
  started_by           text not null,           -- the member, a dietitian or the admin
  restart_requested_at timestamptz,
  resumed_at           timestamptz,
  resumed_by           text
);
create unique index health_pauses_one_open_idx on health_pauses (member_id) where status <> 'resumed';
create index health_pauses_member_idx on health_pauses (member_id, started_at desc);
