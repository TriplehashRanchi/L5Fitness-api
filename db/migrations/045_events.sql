-- 045: events. The admin starts one for some weeks or months ("Eat a salad every day"); members join it and add
-- one photo a day from Home. When it ends (its last day passes, or the admin ends it early) everyone who
-- took part sees who did it on the most days.
create table events (
  id            uuid primary key default gen_random_uuid(),
  title         text not null check (char_length(title) between 3 and 40),
  description   text not null default '' check (char_length(description) <= 500),
  image_key     text,
  starts_on     date not null,
  ends_on       date not null,
  closed_at     timestamptz,               -- ended early by the admin (ends_on is then that day)
  start_told_at timestamptz,               -- members were told it is on (once, even with several servers)
  end_told_at   timestamptz,               -- those who took part were told the results
  created_by    text not null,
  created_at    timestamptz not null default now(),
  check (ends_on >= starts_on)
);
create index events_ends_on_idx on events (ends_on);

create table event_members (
  event_id  uuid not null references events (id) on delete cascade,
  member_id text not null references members (user_id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (event_id, member_id)
);
create index event_members_member_idx on event_members (member_id);

-- One photo a day. Leaving the event takes the member's days with it.
create table event_entries (
  event_id   uuid not null,
  member_id  text not null,
  day        date not null,
  upload_id  uuid not null unique references uploads (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (event_id, member_id, day),
  foreign key (event_id, member_id) references event_members (event_id, member_id) on delete cascade
);
