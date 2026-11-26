-- 019: who looked at a member's data, and what each member agreed to.

-- Every time staff read or change one member's data. Kept even after the member deletes their account
-- (it holds only ids and what kind of access, no health details). member_id is empty for lists that
-- show many members at once (for example the prize claims, which hold bank details).
create table access_log (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  actor_id   text not null,
  actor_role text not null check (actor_role in ('dietitian', 'admin')),
  member_id  text,
  action     text not null check (char_length(action) <= 120)
);
create index access_log_member_idx on access_log (member_id, at desc);
create index access_log_actor_idx on access_log (actor_id, at desc);
create index access_log_at_idx on access_log (at desc);

-- What the member agreed to, one purpose at a time. A row is added each time they say yes or take it
-- back, so the history is kept; the newest row per purpose is the current answer. `version` is the
-- wording they saw. No row means they were never asked.
create table consents (
  id        bigserial primary key,
  member_id text not null references members (user_id) on delete cascade,
  purpose   text not null check (purpose in ('health_data', 'wearables', 'marketing', 'call_recording')),
  version   text not null,
  granted   boolean not null,
  at        timestamptz not null default now()
);
create index consents_member_idx on consents (member_id, purpose, at desc);
