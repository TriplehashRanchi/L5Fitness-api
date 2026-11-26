-- 025: safe retries. The phone writes its logs while offline and sends them later, possibly more than once
-- (a connection that drops after the server saved but before the phone heard back). Each such request carries a
-- key made on the phone; the server remembers what it answered, so the same request never saves twice.
create table idempotency_keys (
  user_id    text not null,
  key        uuid not null,
  route      text not null,                 -- "POST /meals": a key is only valid for the route it was first used on
  status     int,                           -- null while the first attempt is still running
  response   jsonb,
  created_at timestamptz not null default now(),
  primary key (user_id, key)
);
create index idempotency_keys_age_idx on idempotency_keys (created_at);
