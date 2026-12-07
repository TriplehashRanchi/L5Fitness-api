-- 029: saved plans. A dietitian writes a plan once (a name, some meals, maybe a workout), keeps it in their
-- own list, and later adds it to any client from the client's page. Each dietitian sees only their own.

create table plan_templates (
  id         uuid primary key default gen_random_uuid(),
  owner_id   text not null,                                 -- the dietitian who wrote it
  name       text not null check (char_length(name) between 1 and 60),
  meals      jsonb not null default '[]'::jsonb,            -- [{ mealSlot, title, details, calories }]
  workout    jsonb,                                         -- { title, instructions, durationMin, kcal } or null
  created_at timestamptz not null default now()
);
create index plan_templates_owner_idx on plan_templates (owner_id, created_at desc);
