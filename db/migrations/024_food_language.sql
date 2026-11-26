-- 024: a South Indian food library with household portions and calorie ranges, the member's language,
-- and fasting and shift-work preferences.

-- Foods people actually eat, named in the five app languages (en, ml, ta, kn, te). Calories and protein are
-- ranges for one household portion, never a single false-precise number. The admin can edit all of it.
--   names     { "en": "Idli", "ml": "...", "ta": "...", "kn": "...", "te": "...", "alt": ["idly"] }
--   portions  [ { "id": "piece", "label": { "en": "1 idli", "ml": "..." }, "kcal": [35, 55], "protein": [1, 2] }, ... ]
-- oil_matters / coconut_matters say whether how much oil or coconut was used changes the estimate.
create table foods (
  id              uuid primary key default gen_random_uuid(),
  slug            text not null unique check (slug ~ '^[a-z0-9_]{2,60}$'),
  category        text not null check (category in ('rice', 'tiffin', 'bread', 'curry', 'side', 'fish', 'meat', 'egg', 'dairy', 'snack', 'sweet', 'drink', 'fruit', 'other')),
  region          text not null default 'pan_south' check (region in ('kerala', 'tamil_nadu', 'karnataka', 'andhra_telangana', 'pan_south', 'general')),
  diet            text not null default 'veg' check (diet in ('vegan', 'veg', 'egg', 'non_veg')),
  names           jsonb not null,
  portions        jsonb not null,
  oil_matters     boolean not null default false,
  coconut_matters boolean not null default false,
  notes           text check (char_length(notes) <= 300),
  active          boolean not null default true,
  sort_order      int not null default 0,
  updated_at      timestamptz not null default now()
);
create index foods_active_idx on foods (active, category, sort_order);

-- A meal can now list what was eaten (food, portion, how many, oil and coconut), with the range worked out
-- by the server at the time. The items are copied in, so the history stays right if the library changes.
alter table meals
  add column items       jsonb,
  add column kcal_min    int,
  add column kcal_max    int,
  add column protein_min numeric(5,1),
  add column protein_max numeric(5,1);

-- The language the member chose for the app (so a dietitian knows what to write in), and their time zone.
alter table members
  add column language  text check (language in ('en', 'ml', 'ta', 'kn', 'te')),
  add column time_zone text check (char_length(time_zone) <= 64);

-- Eating patterns a dietitian needs to plan around. Empty means "not answered", never "no".
alter table body_profiles
  add column fasting    text check (fasting in ('none', 'ekadashi', 'ramadan', 'weekly', 'intermittent', 'other')),
  add column shift_work boolean;
