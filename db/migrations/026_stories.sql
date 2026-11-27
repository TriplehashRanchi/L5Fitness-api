-- 026: member stories. A member writes a few words about their journey and agrees to show them; the admin
-- reads each one before anyone else sees it; Home shows one approved story a day, taking turns.
-- Deleting the member (or the story) takes its days and cheers with it.

create table stories (
  id            uuid primary key default gen_random_uuid(),
  member_id     text not null unique references members (user_id) on delete cascade,   -- one story each
  display_name  text not null check (char_length(display_name) between 2 and 24),      -- what others see
  body          text not null check (char_length(body) between 20 and 280),
  programme_day int  check (programme_day > 0),            -- which day of their programme they wrote it on
  status        text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  consented_at  timestamptz not null default now(),        -- when they agreed to show it to other members
  created_at    timestamptz not null default now(),
  reviewed_by   text,
  reviewed_at   timestamptz
);
create index stories_status_idx on stories (status, created_at);

-- Which story each day showed. The next one is whichever has waited longest.
create table story_days (
  day      date primary key,
  story_id uuid not null references stories (id) on delete cascade
);
create index story_days_story_idx on story_days (story_id);

-- "Cheer": one per member per story.
create table story_cheers (
  story_id   uuid not null references stories (id) on delete cascade,
  member_id  text not null references members (user_id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (story_id, member_id)
);
