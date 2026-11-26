-- 022: plans and memberships (who is on which programme, and until when). No payments yet: the admin
-- records a membership by hand. Prices are for display only and are never charged by the app.

-- The programmes the gym sells. Nothing is built in: the admin writes them, so prices and terms are
-- whatever the gym has approved. `inclusions`, `refund_terms` and `pause_terms` are shown to the member
-- in plain words before and during the membership.
create table plans (
  id            uuid primary key default gen_random_uuid(),
  name          text not null check (char_length(name) between 1 and 60),
  description   text check (char_length(description) <= 300),
  duration_days int not null check (duration_days between 1 and 1100),
  price_inr     int check (price_inr >= 0),            -- for display only
  inclusions    text check (char_length(inclusions) <= 600),
  refund_terms  text check (char_length(refund_terms) <= 400),
  pause_terms   text check (char_length(pause_terms) <= 400),
  active        boolean not null default true,        -- a retired plan stays on the memberships already using it
  sort_order    int not null default 0,
  created_at    timestamptz not null default now()
);

-- One row per stretch of membership. A renewal is a second row that starts the day after the first ends.
-- The plan's name and length are copied so the history stays right if the plan is later changed.
-- "Ended" is not stored: a membership has ended when its last day has passed.
create table memberships (
  id                  uuid primary key default gen_random_uuid(),
  member_id           text not null references members (user_id) on delete cascade,
  plan_id             uuid references plans (id) on delete set null,
  plan_name           text not null,
  duration_days       int not null,
  starts_on           date not null,
  ends_on             date not null,
  status              text not null default 'active' check (status in ('active', 'cancelled')),
  paused_days         int not null default 0,        -- days added because the plan was paused for illness, injury or a doctor
  note                text check (char_length(note) <= 300),
  assigned_by         text not null,
  cancel_requested_at timestamptz,                   -- the member asked to cancel
  cancel_reason       text check (char_length(cancel_reason) <= 300),
  cancelled_at        timestamptz,
  cancelled_by        text,
  created_at          timestamptz not null default now(),
  check (ends_on >= starts_on)
);
create index memberships_member_idx on memberships (member_id, starts_on desc);
create index memberships_ends_idx on memberships (ends_on) where status = 'active';

-- A case can now also be opened because a membership is ending (a progress review and, only if wanted, a renewal chat).
alter table cases drop constraint cases_trigger_check;
alter table cases add constraint cases_trigger_check check (trigger in (
  'clinical_pause', 'health_review', 'no_first_action', 'no_agreed_action',
  'no_activity', 'low_adherence', 'no_progress', 'renewal_due'));
