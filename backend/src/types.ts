// Database row types (snake_case, as returned by PostgreSQL) and the request context.
import type { ChannelKind, ChannelNotify, LinkPreviewDto, NotifyMode, Role, SystemEventDto } from '../../shared/api-types.ts';

export type { ChannelKind, ChannelNotify, NotifyMode, Role };

export type UserRow = {
  id: number;
  email: string;
  handle: string;
  name: string;
  title: string;
  role: Role;
  password_hash: string;
  avatar_color: number;
  is_active: boolean;
  is_demo: boolean;
  email_verified_at: Date | null;
  availability: import('../../shared/api-types.ts').Availability;
  notify_mode: NotifyMode;
  dnd_enabled: boolean;
  dnd_start: number;
  dnd_end: number;
  last_seen_at: Date | null;
  created_at: Date;
};

export type ChannelRow = {
  id: number;
  kind: ChannelKind;
  name: string | null;
  visibility: 'public' | 'private';
  is_announcement: boolean;
  is_default: boolean;
  description: string;
  topic: string;
  dm_key: string | null;
  created_by: number | null;
  created_at: Date;
  archived_at: Date | null;
  archived_by: number | null;
  last_message_at: Date | null;
};

export type MemberRow = {
  channel_id: number;
  user_id: number;
  notify: ChannelNotify;
  hidden: boolean;
  last_read_id: number;
  joined_at: Date;
};

export type MessageRow = {
  id: number;
  channel_id: number;
  user_id: number;
  thread_root_id: number | null;
  kind: 'text' | 'poll' | 'system';
  body: string;
  system: SystemEventDto | null;
  mentions: number[];
  mention_scope: 'channel' | 'here' | null;
  previews: LinkPreviewDto[];
  previews_hidden: boolean;
  client_id: string | null;
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
  reply_count: number;
  last_reply_at: Date | null;
  pinned_at: Date | null;
  pinned_by: number | null;
};

/** Message columns to select (everything except the generated search vector). Expects the alias `m`. */
export const MESSAGE_COLUMNS =
  'm.id, m.channel_id, m.user_id, m.thread_root_id, m.kind, m.body, m.system, m.mentions, m.mention_scope, m.previews, m.previews_hidden, m.client_id, m.created_at, m.edited_at, m.deleted_at, m.reply_count, m.last_reply_at, m.pinned_at, m.pinned_by';

/** The signed-in user attached to each request and WebSocket connection. */
export type AuthUser = {
  id: number;
  email: string;
  handle: string;
  name: string;
  role: Role;
  isDemo: boolean;
  sessionId: string;
  sessionExpiresAt: number;
};
