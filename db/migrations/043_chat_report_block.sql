-- 043: report and block in community chats (App Store guideline 1.2: user-generated content).
--
-- A member can report a message (the team reviews it in the console) and block another member (that
-- member's messages stop being shown to the one who blocked, on their phone only; nothing is deleted).
-- A report keeps a copy of the words and the sender's name, so the team can still judge it after the
-- message is removed or the sender leaves.
create table member_blocks (
  id         uuid primary key default gen_random_uuid(),
  blocker_id text not null references members (user_id) on delete cascade,
  blocked_id text not null references members (user_id) on delete cascade,
  created_at timestamptz not null default now(),
  check (blocker_id <> blocked_id),
  unique (blocker_id, blocked_id)
);
create index member_blocks_blocked_idx on member_blocks (blocked_id);

create table message_reports (
  id          uuid primary key default gen_random_uuid(),
  reporter_id text references members (user_id) on delete set null,
  message_id  uuid references cohort_messages (id) on delete set null,
  cohort_id   uuid not null references cohorts (id) on delete cascade,
  group_id    uuid,
  sender_id   text,                                                 -- who wrote it (a member, a dietitian or the admin)
  sender_role text not null default 'member',
  sender_name text,                                                 -- what the chat showed them as
  body        text not null,                                        -- a copy of the message
  reason      text not null check (reason in ('abuse', 'spam', 'sexual', 'unsafe', 'other')),
  status      text not null default 'open' check (status in ('open', 'removed', 'dismissed')),
  handled_by  text,
  handled_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index message_reports_status_idx on message_reports (status, created_at desc);
create index message_reports_cohort_idx on message_reports (cohort_id);
-- A member reports the same message once.
create unique index message_reports_once_idx on message_reports (reporter_id, message_id) where message_id is not null;
