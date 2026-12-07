-- Additive OTP support. Existing challenges remain link challenges; no account/data is removed.
-- OTP codes use a keyed, challenge-bound HMAC, never a plaintext or unkeyed low-entropy hash.
-- token_hash stays required for compatibility, but an OTP row's unused random token cannot verify it.
alter table email_verifications
  add column verification_method text not null default 'link'
    check (verification_method in ('link', 'otp')),
  add column otp_hash text check (otp_hash ~ '^[a-f0-9]{64}$'),
  add column otp_attempts smallint not null default 0 check (otp_attempts between 0 and 5),
  add column otp_expires_at timestamptz,
  add column otp_verified_at timestamptz,
  add column otp_proof_hash text unique check (otp_proof_hash ~ '^[a-f0-9]{64}$'),
  add column otp_proof_expires_at timestamptz;

-- Include used/verified deliveries: a consumed newest code must never reveal an older challenge.
create index email_verifications_latest_otp on email_verifications(email, created_at desc, id desc)
  where verification_method = 'otp' and sent_at is not null;