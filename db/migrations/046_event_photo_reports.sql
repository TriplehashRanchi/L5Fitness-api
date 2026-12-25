-- 046: the photos in an event are seen by everyone who joined it, so a member can report one (App Store guideline
-- 1.2, like community messages in 043; blocking uses the same member_blocks). A reported photo is hidden from the
-- one who reported it; the admin keeps or removes it. Removing or replacing the photo ends the report.
create table event_photo_reports (
  upload_id   uuid not null references uploads (id) on delete cascade,
  reporter_id text not null references members (user_id) on delete cascade,
  reason      text not null check (reason in ('abuse', 'spam', 'sexual', 'unsafe', 'other')),
  status      text not null default 'open' check (status in ('open', 'kept')),
  created_at  timestamptz not null default now(),
  primary key (upload_id, reporter_id)
);
create index event_photo_reports_reporter_idx on event_photo_reports (reporter_id);
