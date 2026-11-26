-- 020: intervention cases (the rules engine's work queue) and the member lifecycle.

-- One case = one reason a member needs a person to look at them. The rules engine opens it, the
-- dietitian works it, and it ends resolved. A member has at most one open case per reason (no
-- duplicates, however often the rules run).
create table cases (
  id          uuid primary key default gen_random_uuid(),
  member_id   text not null references members (user_id) on delete cascade,
  trigger     text not null check (trigger in (
                'clinical_pause', 'health_review', 'no_first_action', 'no_agreed_action',
                'no_activity', 'low_adherence', 'no_progress')),
  severity    text not null check (severity in ('urgent', 'high', 'normal', 'low')),
  status      text not null default 'open' check (status in ('open', 'assigned', 'contacted', 'waiting', 'resolved', 'escalated')),
  owner_id    text,                         -- the dietitian looking after the member; null = nobody yet (the admin's queue)
  detail      text check (char_length(detail) <= 300),   -- the facts that opened it ("0 of 6 planned items done in 7 days")
  due_at      timestamptz not null,         -- first contact is expected by then (one business day)
  first_contact_at timestamptz,             -- when someone first got in touch (for the one-business-day measure)
  follow_up_on date,                        -- when to look again
  opened_at   timestamptz not null default now(),
  resolved_at timestamptz,
  outcome     text check (outcome in ('back_on_track', 'plan_changed', 'no_response', 'not_needed', 'condition_cleared', 'other'))
);
create unique index cases_one_open_idx on cases (member_id, trigger) where status <> 'resolved';
create index cases_owner_idx on cases (owner_id, status);
create index cases_status_idx on cases (status, opened_at desc);
create index cases_member_idx on cases (member_id, opened_at desc);

-- What happened on a case: who did what, what the member said, what was agreed. Never edited.
create table case_events (
  id          bigserial primary key,
  case_id     uuid not null references cases (id) on delete cascade,
  at          timestamptz not null default now(),
  actor_id    text,                         -- null = the rules engine
  kind        text not null check (kind in ('opened', 'assigned', 'contacted', 'waiting', 'note', 'escalated', 'resolved', 'auto_resolved')),
  channel     text check (channel in ('chat', 'call', 'in_person', 'other')),
  body        text check (char_length(body) <= 1000),
  follow_up_on date,
  outcome     text
);
create index case_events_case_idx on case_events (case_id, id);

-- Where each member is in their journey: new, activated, active, at_risk, paused, reactivated,
-- maintenance, churned. The rules engine works it out; a coach can override it with a reason that is
-- kept, and the override lapses on its own date.
create table member_lifecycle (
  member_id       text primary key references members (user_id) on delete cascade,
  state           text not null check (state in ('new', 'activated', 'active', 'at_risk', 'paused', 'reactivated', 'maintenance', 'churned')),
  since           timestamptz not null default now(),   -- when the member entered this state
  computed_at     timestamptz not null default now(),
  override_state  text check (override_state in ('new', 'activated', 'active', 'at_risk', 'paused', 'reactivated', 'maintenance', 'churned')),
  override_reason text check (char_length(override_reason) <= 300),
  override_by     text,
  override_until  date,
  check ((override_state is null) = (override_reason is null))
);
