-- 041: every community has its own chat.
--
-- Opening a community opens this chat, with no group to make first. It is kept as a hidden "main" group: it is
-- never listed, renamed, moved or deleted as a group, and shows the community's own name. Groups are only the
-- ones the admin or a host adds.

alter table community_groups add column main boolean not null default false;
create unique index community_groups_main_idx on community_groups (cohort_id) where main;

insert into community_groups (cohort_id, name, chat_mode, position, main)
select id, left(name, 40), 'everyone', -1, true from cohorts;
