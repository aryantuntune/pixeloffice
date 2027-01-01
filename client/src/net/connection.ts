// ---------------------------------------------------------------------------
// Thin colyseus.js wrapper. Knows nothing about presence/meeting rules — it is
// pure transport. All message names flow through the C2S / S2C constants from
// the shared protocol so we never drift from the server's wire contract.
//
// Resilience (plan.md Reliability: recover from service restarts): when the
// connection drops unexpectedly, Connection auto-reconnects with exponential
// backoff + jitter, re-joining the same room with the SAME JoinOptions (and an
// auth token if one was supplied). Registered message handlers are re-attached
// to the fresh room automatically, so callers do not re-register. After a
// successful re-join the server sends a fresh WELCOME — main.ts must handle that
// idempotently (see notes/NOTES-infra.md).
//
// Backward compatible: the original class/methods (connect, sessionId, on,
// send, onLeave, onError) keep their signatures; everything below is additive.
// ---------------------------------------------------------------------------

import { Client, ErrorCode, Room } from "colyseus.js";
import {
  ROOM_NAME, OFFICE_SESSION_EXPIRED_CLOSE_CODE, OFFICE_UPDATE_REQUIRED_JOIN_CODE,
  type JoinOptions,
} from "@pixeloffice/shared";

import { serverAuthority } from "./http-base";
export { serverHttpBase } from "./http-base";

function serverWsEndpoint(): string {
  // Colyseus 0.15 expects the ws(s) endpoint of the server.
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${serverAuthority()}`;
}

type MessageHandler<T> = (payload: T) => void;

/** High-level connection lifecycle states surfaced to the UI (e.g. a banner). */
export type ConnectionState =
  | "connecting" // initial join in flight
  | "online" // joined and healthy
  | "reconnecting" // dropped unexpectedly; backoff retry loop running
  | "stalled" // one slow join still owns the transport, with explicit recovery
  | "offline"; // gave up / closed cleanly (no auto-reconnect)

export type ConnectionStateHandler = (state: ConnectionState) => void;

export interface ConnectionReconnectOptions {
  /** Start auto-reconnect after an unexpected drop. Default: true. */
  autoReconnect?: boolean;
  /** First backoff delay in ms. Default 1000. */
  baseDelayMs?: number;
  /** Max backoff delay in ms (cap). Default 15000. */
  maxDelayMs?: number;
  /** Max attempts before giving up (offline). Default Infinity. */
  maxAttempts?: number;
}

const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 15_000;
const JOIN_NOTICE_MS = 20_000;

interface PendingJoin {
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
}

// A consented leave can fail synchronously or reject after the room has
// already gone away. Never let cleanup reach the next login's error handler.
function leaveRoom(room: Room): void {
  try { void Promise.resolve(room.leave(true)).catch(() => {}); } catch { /* already gone */ }
}

// Colyseus 0.15 leave codes. A *consented* close (the user left, or the server
// gracefully disconnected the room) must NOT trigger auto-reconnect:
//   - 4000 = CloseCode.CONSENTED (room.leave(true) AND server room.disconnect();
//            graceful shutdown sends this — reconnecting would storm a server
//            that just told everyone it is going away).
//   - 1000 = a plain WS normal close.
// 4010 = DEVMODE_RESTART is intentionally NOT consented: the dev server is
// coming back, so we SHOULD reconnect. (colyseus.js does not re-export these
// constants from its entrypoint, so we mirror them locally.)
const NORMAL_CLOSE_CODE = 1000;
const CONSENTED_CLOSE_CODE = 4000;

/** Extract a (code, message) from a rejected joinOrCreate. colyseus.js rejects
 *  with a ServerError ({ code, message }) for matchmake/auth rejections and a
 *  plain Error for transport failures; normalise both for the error handler. */
function describeJoinError(err: unknown): { code: number; message: string } {
  if (err && typeof err === "object" && "code" in err) {
    const e = err as { code?: unknown; message?: unknown };
    return {
      code: typeof e.code === "number" ? e.code : 0,
      message: typeof e.message === "string" ? e.message : String(err),
    };
  }
  return { code: 0, message: err instanceof Error ? err.message : String(err) };
}

export function isRejectedJoin(error: unknown): boolean {
  return describeJoinError(error).code === ErrorCode.AUTH_FAILED;
}

export class Connection {
  private client: Client;
  private room: Room | null = null;

  // Re-join material captured on the first successful connect().
  private joinOptions: JoinOptions | null = null;
  private authToken: string | undefined;

  // Registered S2C handlers, retained so we can re-attach after a re-join.
  private readonly handlers = new Map<string, MessageHandler<unknown>>();
  private readonly boundHandlers = new WeakMap<Room, Set<string>>();

  // External lifecycle callbacks (set once; survive reconnects).
  private leaveHandler: ((code: number) => void) | null = null;
  private errorHandler: ((code: number, message?: string) => void) | null = null;
  private stateHandler: ConnectionStateHandler | null = null;

  private readonly reconnectOpts: Required<ConnectionReconnectOptions>;
  private state: ConnectionState = "connecting";
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = false;
  private pending?: PendingJoin;
  private rejected = false;
  private expired = false;
  private incompatible = false;

  private readonly visible = () => {
    if (document.visibilityState !== "visible") return;
    if (this.pending) {
      // A background tab may have throttled the notice timer.
      if (Date.now() >= this.pending.deadline) this.showDelay(this.pending);
      return;
    }
    if (this.state !== "reconnecting") return;
    this.clearReconnectTimer();
    void this.tryReconnect();
  };

  get updateRequired(): boolean { return this.incompatible; }
  get authRejected(): boolean { return this.rejected; }
  get sessionExpired(): boolean { return this.expired; }

  constructor(reconnect: ConnectionReconnectOptions = {}) {
    this.client = new Client(serverWsEndpoint());
    this.reconnectOpts = {
      autoReconnect: reconnect.autoReconnect ?? true,
      baseDelayMs: reconnect.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
      maxDelayMs: reconnect.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
      maxAttempts: reconnect.maxAttempts ?? Number.POSITIVE_INFINITY,
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.visible);
  }

  /** Join the office room with the dev auth profile. Resolves once joined.
   *  An optional auth token is preserved and re-sent on every reconnect. */
  async connect(opts: JoinOptions, authToken?: string): Promise<void> {
    // A Connection belongs to one login. It cannot be repurposed by a
    // second submit, including while an earlier room is still being created.
    if (this.closedByUser || this.joinOptions) throw new Error("Connection already used");
    this.joinOptions = opts;
    this.authToken = authToken;
    await this.join();
  }

  /** This client's Colyseus session id (assigned after connect). Note: this
   *  changes after a reconnect (the server issues a fresh session). */
  get sessionId(): string {
    if (!this.room) throw new Error("Connection.sessionId read before connect()");
    return this.room.sessionId;
  }

  /** Current high-level connection state. */
  get connectionState(): ConnectionState {
    return this.state;
  }

  /** Register a typed handler for a server -> client message (S2C constant).
   *  Handlers are retained and re-attached automatically after a reconnect, so
   *  callers register once. Re-registering the same type replaces the handler. */
  on<T>(type: string, handler: MessageHandler<T>): void {
    this.handlers.set(type, handler as MessageHandler<unknown>);
    if (this.room) this.bindHandler(this.room, type, handler as MessageHandler<unknown>);
  }

  /** Send a typed client -> server message (C2S constant). Silently drops while
   *  disconnected (e.g. mid-reconnect) so callers never throw on a transient gap. */
  send<T>(type: string, payload: T): void {
    if (!this.room) return;
    this.room.send(type, payload);
  }

  /** Synchronous handoff only. The transport cannot confirm delivery. Never
   * queue a message for a replacement room or send across session boundaries. */
  trySend<T>(sessionId: string, type: string, payload: T): boolean {
    const room = this.room;
    if (!room || this.state !== "online" || room.sessionId !== sessionId || !room.connection.isOpen) return false;
    try {
      room.send(type, payload);
      return true;
    } catch {
      return false;
    }
  }

  /** Merge profile fields into the retained join options so a reconnect
   *  re-sends the edited values. No-op if not yet connected. */
  updateJoinProfile(partial: Partial<JoinOptions>): void {
    if (!this.joinOptions) return;
    this.joinOptions = { ...this.joinOptions, ...partial };
  }

  /** Called whenever the room is left. Fires for every drop (including those
   *  that trigger an auto-reconnect) — use onState for UI banners instead if you
   *  only care about the user-visible state. */
  onLeave(handler: (code: number) => void): void {
    this.leaveHandler = handler;
  }

  onError(handler: (code: number, message?: string) => void): void {
    this.errorHandler = handler;
  }

  /** Subscribe to high-level connection-state transitions (UI banner driver). */
  onState(handler: ConnectionStateHandler): void {
    this.stateHandler = handler;
    // Emit current state immediately so the UI can render without waiting.
    handler(this.state);
  }

  /** Permanently close the connection and stop any reconnect attempts. */
  close(): void {
    if (this.closedByUser) return;
    this.closedByUser = true;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.visible);
    this.clearReconnectTimer();
    this.clearPending();
    const room = this.room;
    this.room = null;
    this.joinOptions = null;
    this.authToken = undefined;
    if (room) leaveRoom(room);
    this.setState("offline");
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private joinPayload(): JoinOptions & { token?: string } {
    // Only a fully compatible build may declare a layout version. Profile
    // edits and retained sign-in options must never supply that declaration.
    const { name, department, avatarId } = this.joinOptions!;
    const options: JoinOptions & { token?: string } = {
      name, department, avatarId, windowWeave: true, placedGames: true,
    };
    if (this.authToken) options.token = this.authToken;
    return options;
  }

  // colyseus.js 0.15.28 joinOrCreate exposes neither a cancellation signal
  // for matchmaking nor a Room until admission. The deadline ends a silent
  // wait, not the physical join. Keep its ownership until settlement/close.
  private async join(): Promise<void> {
    const pending: PendingJoin = {
      deadline: Date.now() + JOIN_NOTICE_MS,
      timer: setTimeout(() => this.showDelay(pending), JOIN_NOTICE_MS),
    };
    this.pending = pending;
    let room: Room;
    try {
      room = await this.client.joinOrCreate(ROOM_NAME, this.joinPayload());
    } catch (error) {
      if (this.pending !== pending) return;
      // Only the current attempt can require an update, even if the delay
      // notice is already visible. Set the reason before close notifies the UI.
      if (describeJoinError(error).code === OFFICE_UPDATE_REQUIRED_JOIN_CODE) {
        this.incompatible = true;
        this.close();
      } else {
        this.clearPending();
      }
      throw error;
    }
    if (this.pending !== pending) {
      leaveRoom(room);
      return;
    }
    this.clearPending();
    this.room = room;
    this.attempt = 0;
    this.attachRoomLifecycle(room);
    this.setState("online");
  }

  private showDelay(pending: PendingJoin): void {
    if (this.pending !== pending) return;
    clearTimeout(pending.timer);
    this.setState("stalled");
  }

  private clearPending(): void {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = undefined;
  }

  private attachRoomLifecycle(room: Room): void {
    // Re-attach all retained message handlers to the new room.
    for (const [type, handler] of this.handlers) {
      this.bindHandler(room, type, handler);
    }

    room.onError((code: number, message?: string) => {
      if (room === this.room && !this.closedByUser) this.errorHandler?.(code, message);
    });

    room.onLeave((code: number) => {
      if (this.room !== room) return;
      if (code === OFFICE_SESSION_EXPIRED_CLOSE_CODE) {
        this.expired = true;
        this.rejected = true;
      }
      this.leaveHandler?.(code);
      this.room = null;
      if (this.expired) {
        this.close();
        return;
      }
      const consented = code === CONSENTED_CLOSE_CODE || code === NORMAL_CLOSE_CODE;
      if (this.closedByUser || consented || !this.reconnectOpts.autoReconnect) {
        this.setState("offline");
        return;
      }
      this.scheduleReconnect();
    });
  }

  private bindHandler(room: Room, type: string, _handler: MessageHandler<unknown>): void {
    let bound = this.boundHandlers.get(room);
    if (!bound) {
      bound = new Set();
      this.boundHandlers.set(room, bound);
    }
    if (bound.has(type)) return;
    bound.add(type);
    room.onMessage(type, (payload: unknown) => {
      if (room === this.room && !this.closedByUser) this.handlers.get(type)?.(payload);
    });
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.reconnectTimer) return;
    if (this.attempt >= this.reconnectOpts.maxAttempts) {
      this.setState("offline");
      return;
    }
    const delay = this.backoffDelay(this.attempt);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.tryReconnect();
    }, delay);
    this.setState("reconnecting");
  }

  private async tryReconnect(): Promise<void> {
    if (this.closedByUser || this.pending || this.room || !this.joinOptions) return;
    try {
      await this.join();
    } catch (err) {
      if (this.closedByUser) return;
      const { code, message } = describeJoinError(err);
      if (code === ErrorCode.AUTH_FAILED) {
        this.rejected = true;
        this.close();
        return;
      }
      this.errorHandler?.(code, message);
      this.scheduleReconnect();
    }
  }

  /** Exponential backoff with full jitter: base*2^n capped at max, +/- jitter. */
  private backoffDelay(attempt: number): number {
    const exp = Math.min(
      this.reconnectOpts.maxDelayMs,
      this.reconnectOpts.baseDelayMs * 2 ** attempt,
    );
    // Full jitter in [exp/2, exp] keeps a floor while spreading reconnects.
    const jittered = exp / 2 + Math.random() * (exp / 2);
    return Math.round(jittered);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.stateHandler?.(state);
  }
}
