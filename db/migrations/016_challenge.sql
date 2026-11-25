-- 016: the 90-day challenge (lose 10 kg, win the prize) and the prize claims.

-- A member starting the challenge. A member can start again once an earlier try has run out, so the
-- newest row is their current one.
create table challenge_entries (
  id              uuid primary key default gen_random_uuid(),
  member_id       text not null references members (user_id) on delete cascade,
  started_on      date not null,                      -- day 1, on the member's phone
  start_weight_kg numeric(4,1) not null check (start_weight_kg between 25 and 300),
  created_at      timestamptz not null default now()
);
create index challenge_entries_member_idx on challenge_entries (member_id, created_at desc);

-- A member who reached the goal asks for the prize. One claim per entry; a rejected claim can be sent again.
-- Payout details are what the gym needs to pay: either a UPI id or a bank account.
create table challenge_claims (
  id               uuid primary key default gen_random_uuid(),
  entry_id         uuid not null unique references challenge_entries (id) on delete cascade,
  member_id        text not null references members (user_id) on delete cascade,
  full_name        text not null check (char_length(full_name) between 2 and 80),
  phone            text not null check (phone ~ '^[0-9+ -]{8,16}$'),
  address          text not null check (char_length(address) between 10 and 300),
  payout_method    text not null check (payout_method in ('upi', 'bank')),
  upi_id           text check (char_length(upi_id) <= 80),
  account_name     text check (char_length(account_name) <= 80),
  account_number   text check (account_number ~ '^[0-9]{9,18}$'),
  ifsc             text check (ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),
  bank_name        text check (char_length(bank_name) <= 80),
  -- proof: the body before and after, and the weighing scale before and after
  body_before_id   uuid not null references uploads (id),
  body_after_id    uuid not null references uploads (id),
  scale_before_id  uuid not null references uploads (id),
  scale_after_id   uuid not null references uploads (id),
  -- what the app's own numbers said when the claim was made
  start_weight_kg  numeric(4,1) not null,
  final_weight_kg  numeric(4,1) not null,
  reached_on       date not null,
  status           text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'paid')),
  admin_note       text check (char_length(admin_note) <= 300),
  created_at       timestamptz not null default now(),
  decided_at       timestamptz,
  check ((payout_method = 'upi' and upi_id is not null)
      or (payout_method = 'bank' and account_name is not null and account_number is not null and ifsc is not null))
);
create index challenge_claims_status_idx on challenge_claims (status, created_at desc);
create index challenge_claims_member_idx on challenge_claims (member_id);
