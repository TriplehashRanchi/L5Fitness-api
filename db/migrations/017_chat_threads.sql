-- 017: chat grows up. A conversation now belongs to a PAIR of people, not to a member:
--   client thread: one member and one dietitian. If the member gets another dietitian, that is a new,
--                  empty thread; the new dietitian never sees what was said to the old one.
--   staff thread:  one dietitian and the admin.
-- Also: an id the app gives each message it sends, so a message sent twice (a retry) is stored once.

create table chat_threads (
  id           uuid primary key default gen_random_uuid(),
  kind         text not null check (kind in ('client', 'staff')),
  member_id    text references members (user_id) on delete cascade,
  dietitian_id text not null references members (user_id) on delete cascade,
  created_at   timestamptz not null default now(),
  check ((kind = 'client') = (member_id is not null))
);
create unique index chat_threads_client_idx on chat_threads (member_id, dietitian_id) where kind = 'client';
create unique index chat_threads_staff_idx on chat_threads (dietitian_id) where kind = 'staff';

alter table chat_messages add column thread_id uuid references chat_threads (id) on delete cascade;
alter table chat_messages add column client_id uuid;

-- What was written so far goes to the thread of the member and the dietitian they have now.
insert into chat_threads (kind, member_id, dietitian_id)
  select distinct 'client', m.member_id, a.dietitian_id
  from chat_messages m
  join client_assignments a on a.member_id = m.member_id
  join members d on d.user_id = a.dietitian_id;
update chat_messages c set thread_id = t.id
  from chat_threads t where t.kind = 'client' and t.member_id = c.member_id;
delete from chat_messages where thread_id is null;

alter table chat_messages alter column thread_id set not null;
drop index chat_messages_thread_idx;
drop index chat_messages_unread_idx;
alter table chat_messages drop column member_id;

create index chat_messages_thread_idx on chat_messages (thread_id, created_at desc);
create index chat_messages_unread_idx on chat_messages (thread_id, sender_role) where read_at is null;
create unique index chat_messages_client_id_idx on chat_messages (sender_id, client_id) where client_id is not null;
