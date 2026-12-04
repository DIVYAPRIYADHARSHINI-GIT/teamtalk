-- Additive, data-preserving employee authentication. Existing accounts are NOT marked verified.
-- A verified mailbox is required only when EMPLOYEE_AUTH is enabled; legacy local/demo tests retain
-- their existing behavior. No messages, files, accounts or memberships are deleted by this migration.
alter table users add column email_verified_at timestamptz;

-- Only a SHA-256 digest of a 256-bit random token is stored. The usable link is sent by email and
-- never returned in an API response. Tokens are single-use and expire after thirty minutes.
create table email_verifications (
  id uuid primary key,
  email text not null,
  name text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  sent_at timestamptz,
  used_at timestamptz,
  constraint verification_email_lower check (email = lower(email)),
  constraint verification_name_length check (char_length(name) between 2 and 60),
  constraint verification_hash_format check (token_hash ~ '^[a-f0-9]{64}$'),
  constraint verification_expiry check (expires_at > created_at)
);
create index email_verifications_email_time on email_verifications(email, created_at desc);
create index email_verifications_created on email_verifications(created_at);

-- Claim the configured initial administrator once only, on actual mailbox verification. It is
-- never awarded to the first arbitrary signup, nor re-awarded after an administrator changes roles.
create table employee_auth_bootstrap (
  singleton boolean primary key default true check (singleton),
  email text not null,
  user_id bigint not null references users(id),
  claimed_at timestamptz not null default now()
);

-- Once real employee access is enabled, an omitted/false deployment flag must not silently
-- reopen the database as a public demo. No application route can clear this marker.
create table employee_auth_policy (
  singleton boolean primary key default true check (singleton),
  enabled_at timestamptz not null default now()
);
