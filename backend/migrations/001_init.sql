-- TeamTalk schema, version 1.
-- Plain PostgreSQL (no extensions), so it runs the same on Neon and on a local Postgres.
-- Works through a pooled (PgBouncer, transaction mode) connection: nothing here needs session state.

create table users (
  id            bigint generated always as identity primary key,
  email         text        not null,
  handle        text        not null,
  name          text        not null,
  title         text        not null default '',
  role          text        not null default 'member',
  password_hash text        not null,
  avatar_color  smallint    not null default 0,
  is_active     boolean     not null default true,
  is_demo       boolean     not null default false,
  -- notification settings
  notify_mode   text        not null default 'all',
  dnd_enabled   boolean     not null default false,
  dnd_start     smallint    not null default 1320,  -- minutes after local midnight (22:00)
  dnd_end       smallint    not null default 480,   -- minutes after local midnight (08:00)
  last_seen_at  timestamptz,
  created_at    timestamptz not null default now(),
  constraint users_email_key unique (email),
  constraint users_handle_key unique (handle),
  constraint users_email_lower check (email = lower(email)),
  constraint users_handle_format check (handle ~ '^[a-z0-9][a-z0-9._-]{0,28}[a-z0-9]$'),
  constraint users_role_check check (role in ('admin', 'member')),
  constraint users_notify_mode_check check (notify_mode in ('all', 'mentions')),
  constraint users_dnd_range check (dnd_start between 0 and 1439 and dnd_end between 0 and 1439)
);

-- One row per sign-in. The JWT carries the session id, so sign-out and deactivation revoke it server-side.
create table sessions (
  id           uuid        primary key,
  user_id      bigint      not null references users (id) on delete cascade,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  user_agent   text        not null default ''
);
create index sessions_user_idx on sessions (user_id);
create index sessions_expires_idx on sessions (expires_at);

-- kind = 'channel': a named channel (public or private; may be announcement-only).
-- kind = 'dm' / 'group': a direct conversation identified by dm_key (the sorted member ids).
create table channels (
  id              bigint generated always as identity primary key,
  kind            text        not null,
  name            text,
  visibility      text        not null default 'public',
  is_announcement boolean     not null default false,
  is_default      boolean     not null default false,
  description     text        not null default '',
  topic           text        not null default '',
  dm_key          text,
  created_by      bigint      references users (id),
  created_at      timestamptz not null default now(),
  archived_at     timestamptz,
  archived_by     bigint      references users (id),
  last_message_at timestamptz,
  constraint channels_kind_check check (kind in ('channel', 'dm', 'group')),
  constraint channels_visibility_check check (visibility in ('public', 'private')),
  constraint channels_dm_key_key unique (dm_key),
  constraint channels_shape check (
    (kind = 'channel' and name is not null and dm_key is null)
    or (kind <> 'channel' and name is null and dm_key is not null and visibility = 'private'
        and not is_announcement and not is_default)
  ),
  constraint channels_name_format check (name is null or name ~ '^[a-z0-9][a-z0-9_-]{1,39}$')
);
create unique index channels_name_key on channels (name) where kind = 'channel';

create table channel_members (
  channel_id   bigint      not null references channels (id) on delete cascade,
  user_id      bigint      not null references users (id) on delete cascade,
  notify       text        not null default 'default',
  hidden       boolean     not null default false,
  last_read_id bigint      not null default 0,
  joined_at    timestamptz not null default now(),
  primary key (channel_id, user_id),
  constraint channel_members_notify_check check (notify in ('default', 'all', 'mentions', 'muted'))
);
create index channel_members_user_idx on channel_members (user_id);

create table messages (
  id              bigint generated always as identity primary key,
  channel_id      bigint      not null references channels (id) on delete cascade,
  user_id         bigint      not null references users (id),
  thread_root_id  bigint      references messages (id) on delete cascade,
  kind            text        not null default 'text',
  body            text        not null default '',
  -- what a system message records, for example {"type":"join"} (null for other kinds)
  system          jsonb,
  -- ids of users mentioned with @handle, as a JSON array of numbers
  mentions        jsonb       not null default '[]'::jsonb,
  mention_scope   text,
  previews        jsonb       not null default '[]'::jsonb,
  previews_hidden boolean     not null default false,
  client_id       text,
  created_at      timestamptz not null default now(),
  edited_at       timestamptz,
  -- a deleted message is kept as an empty placeholder only while its thread still has replies
  deleted_at      timestamptz,
  reply_count     integer     not null default 0,
  last_reply_at   timestamptz,
  pinned_at       timestamptz,
  pinned_by       bigint      references users (id),
  search          tsvector generated always as (to_tsvector('english', body)) stored,
  constraint messages_kind_check check (kind in ('text', 'poll', 'system')),
  constraint messages_scope_check check (mention_scope is null or mention_scope in ('channel', 'here')),
  constraint messages_reply_count_check check (reply_count >= 0)
);
-- Channel history and unread counts read top-level messages newest first.
create index messages_channel_idx on messages (channel_id, id desc) where thread_root_id is null;
create index messages_thread_idx on messages (thread_root_id, id) where thread_root_id is not null;
-- Every message of a channel in order, replies included (history export and per-channel counts).
create index messages_channel_all_idx on messages (channel_id, id);
-- Makes a retried send (same client_id) return the first message instead of creating a duplicate.
create unique index messages_client_key on messages (user_id, client_id) where client_id is not null;
create index messages_search_idx on messages using gin (search);
create index messages_pinned_idx on messages (channel_id, pinned_at desc) where pinned_at is not null;
create index messages_user_idx on messages (user_id, id desc);

create table reactions (
  message_id bigint      not null references messages (id) on delete cascade,
  user_id    bigint      not null references users (id) on delete cascade,
  emoji      text        not null,
  created_at timestamptz not null default now(),
  primary key (message_id, user_id, emoji)
);

create table saved_messages (
  user_id    bigint      not null references users (id) on delete cascade,
  message_id bigint      not null references messages (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, message_id)
);
create index saved_messages_message_idx on saved_messages (message_id);

-- "Mark as read" confirmations for announcements.
create table message_acks (
  message_id bigint      not null references messages (id) on delete cascade,
  user_id    bigint      not null references users (id) on delete cascade,
  acked_at   timestamptz not null default now(),
  primary key (message_id, user_id)
);

-- Uploaded files are stored in the database because free hosts have no permanent disk.
-- A file starts unattached (message_id is null) and is attached when its message is sent.
create table files (
  id           bigint generated always as identity primary key,
  uploader_id  bigint      not null references users (id),
  channel_id   bigint      not null references channels (id) on delete cascade,
  message_id   bigint      references messages (id) on delete cascade,
  name         text        not null,
  ext          text        not null,
  mime         text        not null,
  kind         text        not null,
  size         integer     not null,
  width        integer,
  height       integer,
  sha256       text        not null,
  data         bytea       not null,
  thumb        bytea,
  thumb_mime   text,
  content_text text,
  created_at   timestamptz not null default now(),
  search       tsvector generated always as (
    to_tsvector('english', regexp_replace(name, '[._-]+', ' ', 'g') || ' ' || coalesce(left(content_text, 100000), ''))
  ) stored,
  constraint files_kind_check check (kind in ('image', 'document')),
  constraint files_size_check check (size > 0)
);
create index files_channel_idx on files (channel_id, id desc) where message_id is not null;
create index files_message_idx on files (message_id) where message_id is not null;
create index files_orphan_idx on files (created_at) where message_id is null;
create index files_search_idx on files using gin (search);

create table polls (
  message_id bigint  primary key references messages (id) on delete cascade,
  question   text    not null,
  multiple   boolean not null default false,
  anonymous  boolean not null default false,
  closed_at  timestamptz,
  closed_by  bigint  references users (id)
);

create table poll_options (
  id         bigint generated always as identity primary key,
  message_id bigint   not null references polls (message_id) on delete cascade,
  position   smallint not null,
  text       text     not null,
  constraint poll_options_position_key unique (message_id, position)
);

create table poll_votes (
  option_id  bigint      not null references poll_options (id) on delete cascade,
  user_id    bigint      not null references users (id) on delete cascade,
  message_id bigint      not null references polls (message_id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (option_id, user_id)
);
create index poll_votes_message_idx on poll_votes (message_id, user_id);

create table notifications (
  id             bigint generated always as identity primary key,
  user_id        bigint      not null references users (id) on delete cascade,
  kind           text        not null,
  message_id     bigint      not null references messages (id) on delete cascade,
  channel_id     bigint      not null references channels (id) on delete cascade,
  thread_root_id bigint,
  actor_id       bigint      not null references users (id) on delete cascade,
  created_at     timestamptz not null default now(),
  read_at        timestamptz,
  constraint notifications_kind_check check (kind in ('mention', 'thread_reply', 'announcement')),
  constraint notifications_once unique (user_id, message_id)
);
create index notifications_user_idx on notifications (user_id, id desc);
create index notifications_unread_idx on notifications (user_id, channel_id) where read_at is null;
create index notifications_message_idx on notifications (message_id);

create table scheduled_messages (
  id              bigint generated always as identity primary key,
  user_id         bigint      not null references users (id) on delete cascade,
  channel_id      bigint      not null references channels (id) on delete cascade,
  body            text        not null,
  send_at         timestamptz not null,
  status          text        not null default 'pending',
  error           text,
  sent_message_id bigint      references messages (id) on delete set null,
  sent_at         timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  -- cancelling a scheduled message deletes its row
  constraint scheduled_status_check check (status in ('pending', 'sent', 'failed'))
);
create index scheduled_due_idx on scheduled_messages (send_at) where status = 'pending';
create index scheduled_user_idx on scheduled_messages (user_id, send_at);

-- Cache of fetched link previews, keyed by a hash of the normalised URL.
create table link_previews (
  url_hash   text        primary key,
  url        text        not null,
  status     text        not null,
  data       jsonb,
  fetched_at timestamptz not null default now(),
  constraint link_previews_status_check check (status in ('ok', 'none'))
);
create index link_previews_fetched_idx on link_previews (fetched_at);
