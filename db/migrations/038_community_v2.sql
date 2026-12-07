-- 038: communities the admin controls.
--
-- * Who may join: 'open' (anyone the audience fits joins at once), 'request' (they ask, a host or the admin
--   approves) or 'invite' (hidden; staff invite people, who accept).
-- * Who sees it: `audience` rules on the member's profile (goal, sex, age, state, city, gym, diet, their
--   dietitian, their membership plan). Empty rules = every member. Checked in models/community.model.js.
-- * A size limit, house rules, and what the chat allows ('everyone', 'staff' = announcements only, 'off').
-- * Host dietitians (cohort_staff): they run that community. The admin runs every one.
-- * A member can be in several communities, with ONE community name used in all of them.
--
-- At the time of writing no member had joined a community, so cohort_members is simply made again.

create table community_profiles (
  member_id    text primary key references members (user_id) on delete cascade,
  display_name text not null check (char_length(display_name) between 2 and 24),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
-- Nobody can pose as someone else: a name is used once across the gym.
create unique index community_profiles_name_idx on community_profiles (lower(display_name));

alter table cohorts
  add column join_mode  text not null default 'open' check (join_mode in ('open', 'request', 'invite')),
  add column audience   jsonb not null default '{}'::jsonb,
  add column capacity   int check (capacity between 2 and 100000),
  add column chat_mode  text not null default 'everyone' check (chat_mode in ('everyone', 'staff', 'off')),
  add column rules      text check (char_length(rules) <= 600),
  add column updated_at timestamptz;

drop table cohort_members;
create table cohort_members (
  cohort_id    uuid not null references cohorts (id) on delete cascade,
  member_id    text not null references members (user_id) on delete cascade,
  status       text not null check (status in ('active', 'requested', 'invited')),
  invited_by   text,                       -- the staff member who invited them
  muted_until  timestamptz,                -- set by staff: may read, may not write until then
  last_read_at timestamptz,                -- for the member's unread count
  created_at   timestamptz not null default now(),
  joined_at    timestamptz,                -- when they became an active member
  primary key (cohort_id, member_id)
);
create index cohort_members_member_idx on cohort_members (member_id);
create index cohort_members_status_idx on cohort_members (cohort_id, status);

-- The dietitians who host a community.
create table cohort_staff (
  cohort_id uuid not null references cohorts (id) on delete cascade,
  staff_id  text not null references members (user_id) on delete cascade,
  added_at  timestamptz not null default now(),
  primary key (cohort_id, staff_id)
);
create index cohort_staff_staff_idx on cohort_staff (staff_id);
