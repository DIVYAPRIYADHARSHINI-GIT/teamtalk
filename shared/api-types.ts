// The API contract between the TeamTalk backend and frontend.
// Types only: both sides import this file with `import type`, so nothing here exists at runtime.

export type * from './task-types.ts';

export type Role = 'admin' | 'member';
export type ChannelKind = 'channel' | 'dm' | 'group';
export type Visibility = 'public' | 'private';
/** Global notification mode. */
export type NotifyMode = 'all' | 'mentions';
/** Per-channel notification setting. 'default' follows the global mode. */
export type ChannelNotify = 'default' | 'all' | 'mentions' | 'muted';
/** A user's chosen availability; actual connectivity is still tracked separately. */
export type Availability = 'available' | 'away' | 'dnd' | 'in_meeting';

export type UserDto = {
  id: number;
  name: string;
  handle: string;
  title: string;
  role: Role;
  avatarColor: number;
  isActive: boolean;
  /** A shared demo login. Protected from password, role and status changes. */
  isDemo: boolean;
  lastSeenAt: string | null;
  availability?: Availability;
};

export type SettingsDto = {
  notifyMode: NotifyMode;
  dndEnabled: boolean;
  /** Minutes after local midnight, 0 to 1439. */
  dndStart: number;
  dndEnd: number;
};

export type MeDto = UserDto & { email: string; settings: SettingsDto };

export type ChannelDto = {
  id: number;
  kind: ChannelKind;
  /** Channels only; direct messages are named after their members. */
  name: string | null;
  visibility: Visibility;
  isAnnouncement: boolean;
  /** Everyone is a member and nobody can leave or archive it. */
  isDefault: boolean;
  description: string;
  topic: string;
  createdBy: number | null;
  createdAt: string;
  archivedAt: string | null;
  memberCount: number;
  /** Direct messages only. */
  memberIds: number[] | null;
  lastMessageAt: string | null;
};

/** The signed-in user's own state in one channel. */
export type MembershipDto = {
  channelId: number;
  notify: ChannelNotify;
  lastReadId: number;
  /** Unread top-level messages from other people (capped at 100). */
  unread: number;
  /** Unread mentions in top-level messages. */
  mentions: number;
  /** A direct message closed from the sidebar. It returns when a new message arrives. */
  hidden: boolean;
  joinedAt: string;
};

export type ChannelMemberDto = { userId: number; joinedAt: string };

export type FileDto = {
  id: number;
  channelId: number;
  messageId: number | null;
  uploaderId: number;
  name: string;
  ext: string;
  mime: string;
  kind: 'image' | 'document';
  size: number;
  width: number | null;
  height: number | null;
  hasThumb: boolean;
  createdAt: string;
};

export type LinkPreviewDto = {
  url: string;
  title: string;
  description: string;
  siteName: string;
  /** An https image URL, or null. */
  image: string | null;
};

export type ReactionDto = { emoji: string; userIds: number[] };

export type PollOptionDto = {
  id: number;
  text: string;
  count: number;
  /** Absent for anonymous polls. */
  voterIds?: number[];
};

export type PollDto = {
  question: string;
  multiple: boolean;
  anonymous: boolean;
  closedAt: string | null;
  options: PollOptionDto[];
  totalVoters: number;
};

export type MessageKind = 'text' | 'poll' | 'system';

/** What a system message records. The message's `userId` is the person who did it. */
export type SystemEventDto =
  | { type: 'created' }
  | { type: 'join' }
  | { type: 'leave' }
  | { type: 'add'; userIds: number[] }
  | { type: 'remove'; userIds: number[] }
  | { type: 'topic'; topic: string }
  | { type: 'description' }
  | { type: 'rename'; from: string; to: string }
  | { type: 'archive' }
  | { type: 'unarchive' };

export type MessageDto = {
  id: number;
  channelId: number;
  userId: number;
  threadRootId: number | null;
  kind: MessageKind;
  /** Markdown text. For a poll this is the question; for a system message it is empty. */
  body: string;
  createdAt: string;
  editedAt: string | null;
  /** True for a deleted message kept only because its thread has replies. */
  deleted: boolean;
  clientId: string | null;
  /** Ids of users mentioned with @handle. */
  mentions: number[];
  mentionScope: 'channel' | 'here' | null;
  files: FileDto[];
  reactions: ReactionDto[];
  previews: LinkPreviewDto[];
  replyCount: number;
  lastReplyAt: string | null;
  /** The first few people who replied, for the thread summary. */
  replyUserIds: number[];
  pinned: { at: string; by: number } | null;
  poll: PollDto | null;
  system: SystemEventDto | null;
  /** True for a top-level post in an announcement channel (it can be confirmed with "Mark as read"). */
  announcement: boolean;
  /**
   * Viewer-specific data. Present in REST responses only; live events never carry it.
   * `acked`: the viewer confirmed this announcement. `pollVotes`: the option ids the viewer voted for.
   */
  viewer?: { acked?: boolean; pollVotes?: number[] };
  /** Read confirmations for an announcement. Sent to admins only. */
  ack?: AckCountDto;
};

export type AckCountDto = { count: number; total: number };

export type AckDetailDto = {
  messageId: number;
  read: { userId: number; ackedAt: string }[];
  unread: number[];
};

export type NotificationKind = 'mention' | 'thread_reply' | 'announcement';

export type NotificationDto = {
  id: number;
  kind: NotificationKind;
  messageId: number;
  channelId: number;
  threadRootId: number | null;
  actorId: number;
  createdAt: string;
  readAt: string | null;
  excerpt: string;
};

export type ScheduledStatus = 'pending' | 'sent' | 'failed';

export type ScheduledDto = {
  id: number;
  channelId: number;
  body: string;
  sendAt: string;
  status: ScheduledStatus;
  error: string | null;
  sentMessageId: number | null;
  sentAt: string | null;
  createdAt: string;
};

export type LimitsDto = {
  messageMaxLength: number;
  fileMaxBytes: number;
  filesPerMessage: number;
  imageExtensions: string[];
  documentExtensions: string[];
  pollMaxOptions: number;
  groupDmMaxMembers: number;
  pinsPerChannel: number;
};

export type WorkspaceDto = {
  name: string;
  demoMode: boolean;
  allowSignup: boolean;
  /** Present only in verified company-email mode. Demo access is disabled in that mode. */
  employeeAuth?: { allowedDomains: string[]; verificationRequired: true; verificationMethod?: 'otp' | 'link' };
};

// ---- requests and responses ---------------------------------------------------

export type DemoLoginDto = { label: string; name: string; email: string; password: string; role: Role };

/**
 * A short-lived token for file URLs (`/api/files/12?token=...`). Images and downloads cannot send the
 * Authorization header, so they carry this instead. It stops working when the session ends.
 */
export type FileTokenDto = { token: string; expiresAt: string };

export type PublicConfigResponse = {
  workspace: WorkspaceDto;
  /** Demo logins shown on the sign-in page. Empty unless demo mode is on. */
  demoLogins: DemoLoginDto[];
  version: string;
};

export type AuthResponse = { token: string; expiresAt: string; user: MeDto };
/** No session is issued until ownership verification and a subsequent password sign-in. */
export type EmailVerificationResponse = { verificationRequired: true; message: string; method?: 'otp' };
export type SignupResponse = AuthResponse | EmailVerificationResponse;
export type EmailVerifiedResponse = { verified: true; message: string };
/** One-use mailbox proof for password completion only, never an authentication/session token. */
export type OtpProofResponse = { proof: string; expiresAt: string };

// ---- one-to-one calls and meeting invitations ----------------------------------------------
export type CallKind = 'voice' | 'video';
export type CallState = 'ringing' | 'connecting' | 'active' | 'ended' | 'declined' | 'missed' | 'failed';
export type CallDto = {
  id: string; channelId: number; callerId: number; calleeId: number;
  callerClientId: string; calleeClientId: string | null;
  kind: CallKind; state: CallState; meetingId: string | null;
  createdAt: string; answeredAt: string | null; startedAt: string | null; endedAt: string | null;
  expiresAt: string; reason: string | null;
};
export type CallSignalDto =
  | { type: 'offer' | 'answer'; sdp: string }
  | { type: 'candidate'; candidate: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null; usernameFragment?: string | null } };
export type CallResponse = { call: CallDto };
export type CurrentCallResponse = { call: CallDto | null };
/** Participant-scoped display history only: no session/client IDs, signaling or relay credentials. */
export type CallHistoryDto = Pick<CallDto, 'id' | 'channelId' | 'callerId' | 'calleeId' | 'kind' | 'state' | 'createdAt' | 'answeredAt' | 'startedAt' | 'endedAt' | 'reason'>;
export type CallHistoryResponse = { calls: CallHistoryDto[]; nextCursor: string | null };
export type CallConfigResponse = {
  enabled: boolean;
  iceServers: { urls: string[]; username?: string; credential?: string }[];
  relayConfigured: boolean;
  ringSeconds: number;
  maxCallSeconds: number;
};
export type MeetingDto = {
  id: string; channelId: number; organizerId: number; participantIds: number[];
  title: string; kind: CallKind; startsAt: string; endsAt: string; timeZone: string;
  status: 'scheduled' | 'cancelled'; createdAt: string; updatedAt: string;
};
export type MeetingResponse = { meeting: MeetingDto };
export type MeetingsResponse = { meetings: MeetingDto[] };

export type BootstrapResponse = {
  me: MeDto;
  workspace: WorkspaceDto;
  users: UserDto[];
  /** Every channel and direct message the user can see: joined ones plus all public channels. */
  channels: ChannelDto[];
  memberships: MembershipDto[];
  online: number[];
  savedIds: number[];
  notificationsUnread: number;
  scheduledPending: number;
  limits: LimitsDto;
  fileToken: FileTokenDto;
  serverTime: string;
};

export type HealthResponse = { ok: boolean; db: 'ok' | 'down'; version: string; uptimeSeconds: number };

export type ChannelOpenedResponse = { channel: ChannelDto; membership: MembershipDto };
/** `membership` is null when the user is only previewing a public channel. */
export type ChannelDetailResponse = { channel: ChannelDto; membership: MembershipDto | null };
export type ChannelMembersResponse = { members: ChannelMemberDto[] };
export type MembersAddedResponse = { added: number[] };

export type MessageResponse = { message: MessageDto };
export type MessagesResponse = { messages: MessageDto[] };
/** `tombstone` is the empty placeholder kept when the deleted message still has thread replies. */
export type DeleteMessageResponse = { tombstone: MessageDto | null };
export type SavedToggleResponse = { saved: boolean };
export type MembershipResponse = { membership: MembershipDto };
export type ChannelResponse = { channel: ChannelDto };
export type SettingsResponse = { settings: SettingsDto };
export type MeResponse = { user: MeDto };
export type ReactionsResponse = { reactions: ReactionDto[] };
export type PollVoteResponse = { poll: PollDto; votes: number[] };
/** `ack` (the read count) is only present for admins. */
export type AckResponse = { acked: true; ack?: AckCountDto };

export type FileResponse = { file: FileDto };
export type FilesPage = { files: FileDto[]; hasMore: boolean };

export type MessagePage = {
  messages: MessageDto[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
};

export type ThreadResponse = {
  root: MessageDto;
  replies: MessageDto[];
  hasMoreBefore: boolean;
};

export type ReadResponse = {
  membership: MembershipDto;
  notificationsUnread: number;
};

export type SavedItemDto = { savedAt: string; message: MessageDto };
export type SavedResponse = { items: SavedItemDto[] };

export type NotificationsPage = { items: NotificationDto[]; hasMore: boolean; notificationsUnread: number };
export type NotificationsReadResponse = { ids: number[] | 'all'; notificationsUnread: number };

export type ScheduledListResponse = { items: ScheduledDto[] };
export type ScheduledResponse = { item: ScheduledDto };

export type SearchSort = 'newest' | 'relevance';

/** Snippets mark matches with the control characters U+0002 (start) and U+0003 (end). */
export type SearchResponse = {
  query: string;
  type: 'messages' | 'files';
  messages: { message: MessageDto; snippet: string }[];
  files: { file: FileDto; snippet: string }[];
  total: number;
  offset: number;
  hasMore: boolean;
};

export type AdminUserDto = UserDto & {
  /** Masked for non-demo accounts while demo mode is on, because the demo admin login is public. */
  email: string;
  createdAt: string;
  messageCount: number;
};

/** Named-channel management only; never a direct-conversation inventory. */
export type AdminChannelDto =
  | (ChannelDto & {
      kind: 'channel';
      name: string;
      canRead: true;
      messageCount: number;
      fileCount: number;
    })
  | {
      /** Unjoined private channel: archive controls only, no content metadata or counts. */
      id: number;
      kind: 'channel';
      name: string;
      visibility: 'private';
      isDefault: boolean;
      archivedAt: string | null;
      canRead: false;
    };

export type AdminOverviewDto = {
  users: { total: number; active: number; admins: number };
  channels: { total: number; archived: number };
  messages: number;
  files: { count: number; bytes: number; limitBytes: number };
  online: number;
  demoMode: boolean;
  version: string;
  startedAt: string;
  /** The address the server sees for this request (used to check the proxy setting after deploying). */
  clientIp: string;
};

export type CreatedUserResponse = { user: AdminUserDto; temporaryPassword: string };
export type AdminUsersResponse = { users: AdminUserDto[] };
export type AdminUserResponse = { user: AdminUserDto };
export type AdminChannelsResponse = { channels: AdminChannelDto[] };
/** Admin archive/restore response. Regular channel operations still return ChannelResponse. */
export type AdminChannelResponse = { channel: AdminChannelDto };
export type PasswordResetResponse = { temporaryPassword: string };

export type AdminPermissionRuleDto = { id: string; action: string; admin: string; member: string; boundary: string };
export type AdminPermissionsResponse = { roles: Role[]; rules: AdminPermissionRuleDto[]; notice: string };

export type AdminAuditAction =
  | 'account.created'
  | 'account.role_changed'
  | 'account.activated'
  | 'account.deactivated'
  | 'account.profile_changed'
  | 'account.password_reset';

/** Successful admin account-management operations only, starting with migration 006 (no backfill). */
export type AdminAuditEventDto = {
  id: number;
  createdAt: string;
  action: AdminAuditAction;
  actorId: number | null;
  /** Bounded display-name snapshot, not a live join to the current profile. */
  actorName: string;
  targetId: number | null;
  targetName: string;
  changes: {
    role?: { from: Role; to: Role };
    active?: { from: boolean; to: boolean };
    fields?: ('name' | 'title')[];
  };
};
/** Newest ids first. Pass nextCursor as the exclusive `before` id; null means no older matches. */
export type AdminAuditResponse = { events: AdminAuditEventDto[]; nextCursor: number | null };

// ---- request bodies ------------------------------------------------------------------

export type LoginRequest = { email: string; password: string };
export type SignupRequest = { name: string; email: string; password?: string };
export type CheckVerificationOtpRequest = { email: string; code: string };
/** In OTP mode, token is the opaque proof returned by the code check, not the numeric code. */
export type VerifyEmailRequest = { token: string; password: string };
export type ChangePasswordRequest = { currentPassword: string; newPassword: string };
export type ProfileRequest = { name?: string; title?: string };
export type CreateChannelRequest = { name: string; visibility: Visibility; description?: string; isAnnouncement?: boolean; memberIds?: number[] };
export type UpdateChannelRequest = { name?: string; description?: string; topic?: string };
export type SendMessageRequest = { body: string; clientId?: string; threadRootId?: number | null; fileIds?: number[] };
export type CreatePollRequest = { question: string; options: string[]; multiple: boolean; anonymous: boolean; clientId?: string };
export type ScheduleRequest = { channelId: number; body: string; sendAt: string };
export type NotificationsReadRequest = { ids: number[] } | { all: true } | { threadRootId: number };
export type AdminCreateUserRequest = { name: string; email: string; role: Role; title?: string };
export type AdminUpdateUserRequest = { name?: string; title?: string; role?: Role; isActive?: boolean };

// ---- live events (server to client over the WebSocket) ----------------------------

export type ServerEvent =
  | { t: 'ready'; userId: number; online: number[]; serverTime: string }
  | { t: 'pong' }
  | { t: 'error'; code: string }
  | { t: 'presence'; userId: number; online: boolean; lastSeenAt?: string }
  | { t: 'typing'; channelId: number; threadRootId: number | null; userId: number }
  | { t: 'message.created'; message: MessageDto }
  | { t: 'message.updated'; message: MessageDto }
  | { t: 'message.deleted'; id: number; channelId: number; threadRootId: number | null; userId: number; tombstone: MessageDto | null }
  | { t: 'thread.updated'; channelId: number; rootId: number; replyCount: number; lastReplyAt: string | null; replyUserIds: number[] }
  | { t: 'reaction.updated'; channelId: number; messageId: number; reactions: ReactionDto[] }
  | { t: 'poll.updated'; channelId: number; messageId: number; poll: PollDto }
  | { t: 'poll.votes'; messageId: number; optionIds: number[] }
  | { t: 'channel.created'; channel: ChannelDto }
  | { t: 'channel.updated'; channel: ChannelDto }
  | { t: 'channel.joined'; channel: ChannelDto; membership: MembershipDto }
  | { t: 'channel.left'; channelId: number }
  | { t: 'member.joined'; channelId: number; userId: number; memberCount: number }
  | { t: 'member.left'; channelId: number; userId: number; memberCount: number }
  | { t: 'membership.updated'; membership: MembershipDto; notificationsUnread: number }
  | { t: 'user.created'; user: UserDto }
  | { t: 'user.updated'; user: UserDto }
  | { t: 'settings.updated'; settings: SettingsDto }
  | { t: 'notification.created'; notification: NotificationDto; notificationsUnread: number }
  | { t: 'notifications.read'; ids: number[] | 'all'; notificationsUnread: number }
  | { t: 'notifications.removed'; ids: number[]; notificationsUnread: number }
  | { t: 'saved.updated'; messageId: number; saved: boolean }
  | { t: 'ack.mine'; messageId: number }
  | { t: 'ack.count'; messageId: number; channelId: number; ack: AckCountDto }
  | { t: 'scheduled.updated'; pending: number }
  | { t: 'call.updated'; call: CallDto }
  | { t: 'call.signal'; callId: string; fromUserId: number; fromClientId: string; toClientId: string; payload: CallSignalDto }
  | { t: 'meeting.updated'; meeting: MeetingDto }
  /** Invalidation only: task titles, assignees and evaluations never go to an unauthorized audience. */
  | { t: 'tasks.changed' }
  | { t: 'demo.reset' };

export type ClientEvent =
  | { t: 'auth'; token: string }
  | { t: 'ping' }
  | { t: 'typing'; channelId: number; threadRootId?: number | null };

export type ApiErrorBody = {
  error: { code: string; message: string; fields?: Record<string, string> };
};
