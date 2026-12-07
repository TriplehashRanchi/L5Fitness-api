-- 039: groups inside a community.
--
-- A community is no longer one chat. It holds several groups (like "Announcements", "General", "Recipes"),
-- each with its own chat. Everyone who is in the community can open all of its groups. The admin and the
-- community's hosts add, rename and remove groups, and say per group who may write: everyone, or only the
-- team (announcements). Muting stays community-wide: a muted member may read every group, write in none.
--
-- Every existing community gets "Announcements" (team only) and "General" (everyone); the messages it
-- already had move to "General". cohorts.chat_mode is no longer used.

create table community_groups (
  id          uuid primary key default gen_random_uuid(),
  cohort_id   uuid not null references cohorts (id) on delete cascade,
  name        text not null check (char_length(name) between 1 and 40),
  description text check (char_length(description) <= 200),
  chat_mode   text not null default 'everyone' check (chat_mode in ('everyone', 'staff')),
  position    int not null default 0,
  created_by  text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz
);
create index community_groups_cohort_idx on community_groups (cohort_id, position);

-- How far each member has read each group, for unread counts.
create table community_group_reads (
  group_id     uuid not null references community_groups (id) on delete cascade,
  member_id    text not null references members (user_id) on delete cascade,
  last_read_at timestamptz not null default now(),
  primary key (group_id, member_id)
);
create index community_group_reads_member_idx on community_group_reads (member_id);

alter table cohort_messages add column group_id uuid references community_groups (id) on delete cascade;

insert into community_groups (cohort_id, name, description, chat_mode, position)
select id, 'Announcements', 'News and updates from the L5 team.', 'staff', 0 from cohorts;
insert into community_groups (cohort_id, name, description, chat_mode, position)
select id, 'General', 'Talk with everyone in the community.', case when chat_mode = 'staff' then 'staff' else 'everyone' end, 1 from cohorts;

update cohort_messages m set group_id = g.id
from community_groups g where g.cohort_id = m.cohort_id and g.position = 1;

insert into community_group_reads (group_id, member_id, last_read_at)
select g.id, cm.member_id, cm.last_read_at
from cohort_members cm join community_groups g on g.cohort_id = cm.cohort_id
where cm.last_read_at is not null;

alter table cohort_messages alter column group_id set not null;
create index cohort_messages_group_idx on cohort_messages (group_id, created_at desc);
