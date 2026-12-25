-- 044: "I ate something else" and "I ate something more" on Today's plan.
--
-- A meal can stand in for one item of the day's plan (the member had dosa instead of the planned idli): the
-- item then counts as done, for fewer points, and the plan shows what was really eaten. If the item is taken
-- off the plan, the meal stays in the member's log. `is_extra` marks food eaten on top of the plan.
alter table meals
  add column replaces_item_id uuid references diet_items (id) on delete set null,
  add column is_extra boolean not null default false;
create unique index meals_replaces_item_idx on meals (replaces_item_id) where replaces_item_id is not null;
