-- 032: the daily check-in also asks about alcohol, and the member gets something back for their answers:
-- tips for the day, their patterns over time, and an AI read of them (written rarely, kept here).

-- Drinks in the last 24 hours. null = not answered, 0 = none. 1 drink = a beer (330 ml), a glass of wine
-- or a small peg (30 ml) of spirits.
alter table daily_checkins add column alcohol_drinks smallint check (alcohol_drinks between 0 and 30);

-- L5 Coach's read of the member's check-ins: one per member, written again only after 3 new check-ins, a
-- week, or a change of language, so it costs very few AI tokens.
create table wellbeing_insights (
  member_id    text primary key references members (user_id) on delete cascade,
  through_day  date not null,          -- the newest check-in it read
  checkins     int not null,           -- how many check-ins it read (last 30 days)
  language     text not null,
  body         jsonb not null,         -- { headline, points: [{ title, text, tone }], tryThis: [text] }
  model        text,
  created_at   timestamptz not null default now()
);

-- A case for staff when a member has several hard days in a week (very short sleep, drained, very stressed
-- or heavy drinking).
alter table cases drop constraint cases_trigger_check;
alter table cases add constraint cases_trigger_check check (trigger in (
  'clinical_pause', 'health_review', 'no_first_action', 'no_agreed_action',
  'no_activity', 'low_adherence', 'no_progress', 'renewal_due', 'wellbeing_low'));
