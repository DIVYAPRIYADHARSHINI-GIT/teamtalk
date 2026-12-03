// WebSocket hub: authenticated connections, presence, typing and event fan-out.
//
// Protocol (JSON text frames):
//   client -> server  {t:'auth', token}            must be the first message, within 10 seconds
//                     {t:'typing', channelId, threadRootId?}
//                     {t:'ping'}
//   server -> client  {t:'ready', userId, online:[ids], serverTime}
//                     {t:'pong'} and every event broadcast by the REST handlers
// All changes go through the REST API; the socket only pushes events.
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ServerEvent } from '../api.ts';
import { authenticate } from '../auth/tokens.ts';
import { one, query } from '../db.ts';
import type { AuthUser } from '../types.ts';

export type WsEvent = ServerEvent;
/** Who receives a channel event: everyone (public channels) or a list of member ids. */
export type Audience = 'all' | number[];

type Client = {
  ws: WebSocket;
  user: AuthUser | null;
  alive: boolean;
  lastTypingAt: number;
  /** The conversation the last typing signal was for ("channelId:threadRootId"). */
  lastTypingKey: string;
  windowStart: number;
  windowCount: number;
  authTimer: NodeJS.Timeout | null;
};

const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 25_000;
const OFFLINE_GRACE_MS = 4_000;
const MAX_SOCKETS_PER_USER = 8;
const MAX_SOCKETS = 600;
const MAX_BUFFERED = 2 * 1024 * 1024;

export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_REPLACED = 4409;

export class Hub {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });
  private clients = new Set<Client>();
  private byUser = new Map<number, Set<Client>>();
  private offlineTimers = new Map<number, NodeJS.Timeout>();
  private heartbeat: NodeJS.Timeout | null = null;
  private allowedOrigins: Set<string>;

  constructor(allowedOrigins: string[]) {
    this.allowedOrigins = new Set(allowedOrigins);
  }

  /** Handles HTTP upgrade requests for /ws on the given server. */
  attach(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      const path = (req.url ?? '').split('?')[0];
      if (path !== '/ws') return reject(socket, 404, 'Not Found');
      // Browsers always send Origin; only the configured frontends may connect.
      const origin = req.headers.origin;
      if (origin && !this.allowedOrigins.has(origin)) return reject(socket, 403, 'Forbidden');
      if (this.clients.size >= MAX_SOCKETS) return reject(socket, 503, 'Service Unavailable');
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    });
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private onConnection(ws: WebSocket): void {
    const client: Client = { ws, user: null, alive: true, lastTypingAt: 0, lastTypingKey: '', windowStart: Date.now(), windowCount: 0, authTimer: null };
    this.clients.add(client);
    client.authTimer = setTimeout(() => {
      if (!client.user) ws.close(CLOSE_UNAUTHORIZED, 'auth timeout');
    }, AUTH_TIMEOUT_MS);

    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('error', () => undefined);
    ws.on('close', () => this.onClose(client));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return ws.close(1003, 'text only');
      // Flood guard: at most 40 messages in any 10 second window.
      const now = Date.now();
      if (now - client.windowStart > 10_000) {
        client.windowStart = now;
        client.windowCount = 0;
      }
      if (++client.windowCount > 40) return ws.close(1008, 'too many messages');
      let msg: { t?: unknown; token?: unknown; channelId?: unknown; threadRootId?: unknown };
      try {
        msg = JSON.parse(String(data));
      } catch {
        return ws.close(1007, 'invalid json');
      }
      if (!msg || typeof msg !== 'object') return ws.close(1007, 'invalid message');
      this.onMessage(client, msg).catch((err) => {
        console.warn(`[ws] message failed: ${(err as Error).message}`);
      });
    });
  }

  private async onMessage(client: Client, msg: { t?: unknown; token?: unknown; channelId?: unknown; threadRootId?: unknown }): Promise<void> {
    if (!client.user) {
      if (msg.t !== 'auth' || typeof msg.token !== 'string') return client.ws.close(CLOSE_UNAUTHORIZED, 'auth required');
      let user: AuthUser | null;
      try {
        user = await authenticate(msg.token);
      } catch {
        return client.ws.close(1013, 'try again later'); // database not reachable; the client retries
      }
      if (!user) {
        send(client.ws, { t: 'error', code: 'unauthorized' });
        return client.ws.close(CLOSE_UNAUTHORIZED, 'invalid token');
      }
      if (client.ws.readyState !== client.ws.OPEN) return;
      this.register(client, user);
      return;
    }
    if (msg.t === 'ping') return send(client.ws, { t: 'pong' });
    if (msg.t === 'typing') return this.onTyping(client, msg.channelId, msg.threadRootId);
    // Unknown message types are ignored so older and newer clients can coexist.
  }

  private register(client: Client, user: AuthUser): void {
    if (client.authTimer) clearTimeout(client.authTimer);
    client.authTimer = null;
    client.user = user;
    // Read this before the connection is added below; afterwards the person always counts as online.
    const wasOnline = this.isOnline(user.id);
    let set = this.byUser.get(user.id);
    if (!set) this.byUser.set(user.id, (set = new Set()));
    // Too many tabs: close the oldest connection.
    if (set.size >= MAX_SOCKETS_PER_USER) {
      const oldest = set.values().next().value;
      if (oldest) oldest.ws.close(CLOSE_REPLACED, 'too many connections');
    }
    set.add(client);
    const pending = this.offlineTimers.get(user.id);
    if (pending) {
      clearTimeout(pending);
      this.offlineTimers.delete(user.id);
    }
    send(client.ws, { t: 'ready', userId: user.id, online: this.onlineUserIds(), serverTime: new Date().toISOString() });
    if (!wasOnline) this.broadcast({ t: 'presence', userId: user.id, online: true });
  }

  private onClose(client: Client): void {
    if (client.authTimer) clearTimeout(client.authTimer);
    this.clients.delete(client);
    const user = client.user;
    if (!user) return;
    const set = this.byUser.get(user.id);
    if (!set) return;
    set.delete(client);
    if (set.size > 0) return;
    this.byUser.delete(user.id);
    // Short grace period so a page reload or a reconnect does not flicker "offline".
    const timer = setTimeout(() => {
      this.offlineTimers.delete(user.id);
      if (this.byUser.has(user.id)) return;
      this.broadcast({ t: 'presence', userId: user.id, online: false, lastSeenAt: new Date().toISOString() });
      query('update users set last_seen_at = now() where id = $1', [user.id]).catch(() => undefined);
    }, OFFLINE_GRACE_MS);
    timer.unref();
    this.offlineTimers.set(user.id, timer);
  }

  private async onTyping(client: Client, rawChannelId: unknown, threadRootId: unknown): Promise<void> {
    const user = client.user;
    if (!user || typeof rawChannelId !== 'number' || !Number.isSafeInteger(rawChannelId) || rawChannelId <= 0) return;
    const channelId = rawChannelId;
    const rootId = typeof threadRootId === 'number' && Number.isSafeInteger(threadRootId) && threadRootId > 0 ? threadRootId : null;
    // At most one signal per second for the same conversation. A signal for another conversation is not held
    // back, so the indicator appears at once after switching (the flood guard still limits the total).
    const key = `${channelId}:${rootId ?? 0}`;
    const now = Date.now();
    if (key === client.lastTypingKey && now - client.lastTypingAt < 1000) return;
    client.lastTypingAt = now;
    client.lastTypingKey = key;
    // Only people who can post may show "typing", and only readers of the channel see it.
    const row = await one<{ public: boolean }>(
      `select (c.kind = 'channel' and c.visibility = 'public') as public
         from channels c join channel_members cm on cm.channel_id = c.id and cm.user_id = $2
        where c.id = $1 and c.archived_at is null`,
      [channelId, user.id],
    );
    if (!row) return;
    const audience: Audience = row.public
      ? 'all'
      : (await query<{ user_id: number }>('select user_id from channel_members where channel_id = $1', [channelId])).rows.map((r) => r.user_id);
    this.toAudience(audience, { t: 'typing', channelId, threadRootId: rootId, userId: user.id }, user.id);
  }

  private beat(): void {
    const now = Date.now();
    for (const client of this.clients) {
      if (!client.alive) {
        client.ws.terminate();
        continue;
      }
      if (client.user && client.user.sessionExpiresAt <= now) {
        client.ws.close(CLOSE_UNAUTHORIZED, 'session expired');
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        client.ws.terminate();
      }
    }
  }

  // ---- queries -------------------------------------------------------------

  isOnline(userId: number): boolean {
    return this.byUser.has(userId) || this.offlineTimers.has(userId);
  }

  onlineUserIds(): number[] {
    return [...new Set([...this.byUser.keys(), ...this.offlineTimers.keys()])];
  }

  connectionCount(): number {
    return this.clients.size;
  }

  // ---- sending -------------------------------------------------------------

  private deliver(client: Client, payload: string): void {
    const ws = client.ws;
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED) return ws.terminate(); // a stalled client must not grow memory
    ws.send(payload);
  }

  broadcast(event: WsEvent, exceptUserId?: number): void {
    const payload = JSON.stringify(event);
    for (const client of this.clients) {
      if (client.user && client.user.id !== exceptUserId) this.deliver(client, payload);
    }
  }

  sendToUsers(userIds: Iterable<number>, event: WsEvent, exceptUserId?: number): void {
    const payload = JSON.stringify(event);
    for (const id of new Set(userIds)) {
      if (id === exceptUserId) continue;
      const set = this.byUser.get(id);
      if (set) for (const client of set) this.deliver(client, payload);
    }
  }

  sendToUser(userId: number, event: WsEvent): void {
    this.sendToUsers([userId], event);
  }

  toAudience(audience: Audience, event: WsEvent, exceptUserId?: number): void {
    if (audience === 'all') this.broadcast(event, exceptUserId);
    else this.sendToUsers(audience, event, exceptUserId);
  }

  // ---- disconnecting -------------------------------------------------------

  /** Closes every connection of a user (deactivated, or all sessions revoked). */
  disconnectUser(userId: number, exceptSessionId?: string): void {
    const set = this.byUser.get(userId);
    if (!set) return;
    for (const client of [...set]) {
      if (client.user?.sessionId !== exceptSessionId) client.ws.close(CLOSE_UNAUTHORIZED, 'signed out');
    }
  }

  disconnectSession(sessionId: string): void {
    for (const client of this.clients) {
      if (client.user?.sessionId === sessionId) client.ws.close(CLOSE_UNAUTHORIZED, 'signed out');
    }
  }

  /** Sends one last event to everybody and closes every connection (used when the demo data is reset). */
  kickAll(event: WsEvent): void {
    const payload = JSON.stringify(event);
    for (const client of [...this.clients]) {
      if (client.user) this.deliver(client, payload);
      client.ws.close(CLOSE_UNAUTHORIZED, 'signed out');
    }
  }

  /** Updates the cached name or role on live connections after a profile or role change. */
  refreshUser(userId: number, patch: Partial<Pick<AuthUser, 'name' | 'role'>>): void {
    const set = this.byUser.get(userId);
    if (set) for (const client of set) if (client.user) Object.assign(client.user, patch);
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const timer of this.offlineTimers.values()) clearTimeout(timer);
    this.offlineTimers.clear();
    for (const client of this.clients) client.ws.close(1001, 'server shutting down');
    this.wss.close();
  }
}

function send(ws: WebSocket, event: WsEvent): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}
