-- 037: a group chat for each community cohort. Members in the cohort read and write it under the display
-- name they chose there; the gym's dietitians and the admin can open every cohort's chat, write in it
-- (shown as staff, by their own name) and remove a message that should not be there.
-- A member's name is looked up when the chat is read, so someone who leaves the community stops being
-- shown by name ("Former member"). Deleting an account deletes its messages.
create table cohort_messages (
  id          uuid primary key default gen_random_uuid(),
  cohort_id   uuid not null references cohorts (id) on delete cascade,
  sender_id   text not null,                                         -- the member, the dietitian or the admin
  sender_role text not null default 'member' check (sender_role in ('member', 'dietitian', 'admin')),
  member_id   text references members (user_id) on delete cascade,  -- set for members and dietitians (for the cascade)
  staff_name  text check (char_length(staff_name) <= 80),           -- what a staff sender is shown as
  body        text not null check (char_length(body) between 1 and 1000),
  client_id   uuid,                                                  -- made by the sender's app, so a retry is stored once
  created_at  timestamptz not null default now()
);
create index cohort_messages_cohort_idx on cohort_messages (cohort_id, created_at desc);
create index cohort_messages_sender_idx on cohort_messages (sender_id, created_at desc);
create unique index cohort_messages_client_idx on cohort_messages (sender_id, client_id) where client_id is not null;
