-- Additive metadata only: no SDP, ICE candidates, media, bearer tokens or relay credentials.
-- 003 supplies users.availability. The existing explicit demo reset's TRUNCATE ... CASCADE
-- reaches these tables through users/channels; no new reset or deletion workflow is introduced.

-- Invitations have exactly two reserved people. Membership and employee eligibility are
-- rechecked by the services; being an administrator never grants access to somebody else's DM.
create table meetings (
  id             uuid primary key,
  channel_id     bigint not null references channels(id) on delete cascade,
  organizer_id   bigint not null references users(id) on delete cascade,
  participant_id bigint not null references users(id) on delete cascade,
  title          text not null,
  kind           text not null,
  starts_at      timestamptz not null,
  ends_at        timestamptz not null,
  time_zone      text not null,
  status         text not null default 'scheduled',
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  revision       integer not null default 0,
  constraint meetings_people_check check (organizer_id <> participant_id),
  constraint meetings_title_check check (char_length(title) between 2 and 100),
  constraint meetings_kind_check check (kind in ('voice', 'video')),
  constraint meetings_duration_check check (ends_at > starts_at and ends_at <= starts_at + interval '4 hours'),
  constraint meetings_zone_check check (char_length(time_zone) between 1 and 100),
  constraint meetings_status_check check (status in ('scheduled', 'cancelled')),
  constraint meetings_revision_check check (revision >= 0)
);
create index meetings_organizer_time_idx on meetings(organizer_id, starts_at, id);
create index meetings_participant_time_idx on meetings(participant_id, starts_at, id);
create index meetings_channel_time_idx on meetings(channel_id, starts_at, id);

create table calls (
  id                      uuid primary key,
  channel_id              bigint not null references channels(id) on delete cascade,
  caller_id               bigint not null references users(id) on delete cascade,
  callee_id               bigint not null references users(id) on delete cascade,
  caller_client_id        text not null,
  callee_client_id        text,
  -- Session ids bind the assigned tab to its live login, not just a user-supplied client id.
  -- They are never returned in DTOs. Session cleanup preserves the call's history.
  caller_session_id       uuid references sessions(id) on delete set null,
  callee_session_id       uuid references sessions(id) on delete set null,
  meeting_id              uuid references meetings(id) on delete set null,
  kind                    text not null,
  state                   text not null default 'ringing',
  created_at              timestamptz not null default now(),
  answered_at             timestamptz,
  started_at              timestamptz,
  ended_at                timestamptz,
  -- A hard phase deadline: 45s ringing, 60s connecting, then the configured call duration.
  -- Heartbeats never extend this deadline.
  expires_at              timestamptz not null,
  caller_connected_at     timestamptz,
  callee_connected_at     timestamptz,
  caller_lease_expires_at  timestamptz,
  callee_lease_expires_at  timestamptz,
  reason                  text,
  constraint calls_people_check check (caller_id <> callee_id),
  constraint calls_kind_check check (kind in ('voice', 'video')),
  constraint calls_state_check check (state in ('ringing', 'connecting', 'active', 'ended', 'declined', 'missed', 'failed')),
  constraint calls_caller_client_check check (caller_client_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  constraint calls_callee_client_check check (callee_client_id is null or callee_client_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  constraint calls_answer_check check ((callee_client_id is null) = (answered_at is null)),
  constraint calls_terminal_check check ((state in ('ended', 'declined', 'missed', 'failed')) = (ended_at is not null)),
  constraint calls_connected_check check (state <> 'active' or (started_at is not null and caller_connected_at is not null and callee_connected_at is not null)),
  constraint calls_connecting_check check (state not in ('connecting', 'active') or (callee_client_id is not null and caller_lease_expires_at is not null and callee_lease_expires_at is not null)),
  constraint calls_reason_check check (reason is null or char_length(reason) <= 100)
);
-- These indexes are intentionally not two independent UNIQUE indexes: that would miss a
-- caller/callee role collision. Creation instead takes sorted, per-user transaction advisory
-- locks, expires old rows, and checks BOTH roles before inserting in the same transaction.
create index calls_live_caller_idx on calls(caller_id) where state in ('ringing', 'connecting', 'active');
create index calls_live_callee_idx on calls(callee_id) where state in ('ringing', 'connecting', 'active');
create index calls_live_deadline_idx on calls(expires_at) where state in ('ringing', 'connecting', 'active');
create index calls_channel_time_idx on calls(channel_id, created_at desc, id);
create index calls_meeting_idx on calls(meeting_id) where meeting_id is not null;
