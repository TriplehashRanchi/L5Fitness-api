-- 047: the calorie tracker (services/calories.js, services/meal-analysis.js).
--
-- meal_analyses: a meal saved with a photo or a note but no calories is looked at by L5 Coach in the background,
-- and the foods and calories it finds are written on the meal. This keeps where each one stands.
create table meal_analyses (
  meal_id    uuid primary key references meals (id) on delete cascade,
  status     text not null default 'pending' check (status in ('pending', 'done', 'none', 'failed')),
  only_foods jsonb,                       -- foods the member's list did not have: only these are worked out
  attempts   int not null default 0,
  claimed_at timestamptz,
  updated_at timestamptz not null default now()
);

-- calorie_days: one row per member and day, closed just after the member's midnight. Eating well over the day's
-- calories makes the next day lighter: `next_kcal` is that day's total ('adjusted': L5 Coach rewrote the day;
-- 'suggested': a dietitian writes the plan, so it is only shown to them).
create table calorie_days (
  member_id  text not null references members (user_id) on delete cascade,
  day        date not null,
  base_kcal  int,
  eaten_kcal int,
  status     text check (status in ('ok', 'unlogged', 'no_target', 'held', 'adjusted', 'suggested', 'late', 'failed')),
  note       text,                        -- why it was held (a code: 'pregnancy', 'two_in_row', …)
  next_kcal  int,
  attempts   int not null default 0,
  claimed_at timestamptz,
  closed_at  timestamptz,
  told_at    timestamptz,
  primary key (member_id, day)
);
create index calorie_days_day_idx on calorie_days (day);
