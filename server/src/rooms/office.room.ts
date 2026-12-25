// ---------------------------------------------------------------------------
// The Colyseus office room — the ONLY Colyseus-aware module in the server.
//
// It is a thin protocol-handling shell: all business logic lives in the
// framework-free services (presence, events, calendar) injected via the
// container. The room:
//   - authenticates joins via the AuthProvider (no passwords, plan rule)
//   - applies the arrival service decision and holds the live PlayerSnapshot map
//   - validates movement (walkable + 1-tile steps; teleports excepted)
//   - drives the periodic presence/event ticks (the only place that reads the
//     system clock — services always receive `now` from here)
//   - translates service domain events into S2C wire messages
//
// Human agency: meetings/events NEVER auto-move an avatar. Only an explicit
// JOIN_EVENT / JOIN_MEETING message seats the sender at an anchor.
// ---------------------------------------------------------------------------

import { ClientState, ErrorCode, Room, ServerError, type Client } from "colyseus";
import type { Arrival, Occupancy } from "../maps/arrival.service";
import {
  C2S,
  EMOTES,
  S2C,
  AVATAR_IDS,
  DEPARTMENTS,
  isWalkable,
  portalAt,
  PresenceState,
  type AvatarId,
  type Department,
  type UpdateProfilePayload,
  type PlayerUpdatedPayload,
  type ChatBroadcastPayload,
  type ChatPayload,
  type Direction,
  type Emote,
  type EmoteBroadcastPayload,
  type EmotePayload,
  type JoinEventPayload,
  type JoinMeetingPayload,
  type MeetingInfo,
  type MeetingSeatPayload,
  type MovePayload,
  type Floor,
  type BuildingSummary,
  type BuildingUpdatedPayload,
  type PublishedLayout,
  type FloorChangedPayload,
  type PlayerJoinedPayload,
  type PlayerLeftPayload,
  type PlayerMovedPayload,
  type PlayerSnapshot,
  type PlayerTeleportedPayload,
  type PresencePayload,
  type PresenceSource,
  type SetStatusPayload,
  type SetLocationSyncPayload,
  type LocationPayload,
  type FloorSyncCodePayload,
  type CallInviteC2S,
  type CallAnswerC2S,
  type CallJoinC2S,
  type CallStartRoomC2S,
  type CallLeaveC2S,
  type CallRingS2C,
  type CallStateS2C,
  type CallEndedS2C,
  type RoomCallS2C,
  type CallParticipantInfo,
  type RtcSignalC2S,
  type RtcSignalS2C,
  type WhiteboardOpenC2S,
  type WhiteboardCloseC2S,
  type WhiteboardUpdateC2S,
  type WhiteboardClearC2S,
  type WhiteboardStateChunkS2C,
  type WhiteboardUpdateS2C,
  type WhiteboardClearS2C,
  type WhiteboardElement,
  areaAt,
  type SocialEvent,
  type ToastPayload,
  type WelcomePayload,
  POOL_AI_SESSION_ID,
  type ActiveGame,
  type GameType,
  type GamePlayer,
  type PongState,
  PONG_COURT_W,
  PONG_COURT_H,
  PONG_WIN_SCORE,
  type TicTacToeState,
  type ConnectFourState,
  type PoolState,
  type PoolShotInput,
} from "@pixeloffice/shared";
import { freshPongSim, stepPong, type PongSim } from "../games/pong/pong-engine";
import type { CallEffect } from "../calls/call.service";
import {
  freshPoolState,
  applyShot,
  resolveShot,
  pickShot,
  makePrng,
  joinPool,
  leavePool,
  rematchPool,
  type PoolDifficulty,
  type PoolLifecycleResult,
} from "../games/pool";
import type { AuthenticatedUser } from "../auth/auth-provider";
import { diagnostic } from "../logging/logger";
import { container } from "../container";
import { TokenBucket } from "../http/rate-limit";
import { MeetingSeats } from "./meeting-seats";
import type { LiveDependencies } from "../maps/live-dependencies";
import type { LayoutInstall } from "../maps/live-layout.service";
import { npcKey } from "../npcs/room-population";
import type { NpcService } from "../npcs/npc.service";
import { indexFloors } from "../maps/office-floors";
import type { NpcEffect } from "../npcs/npc.service";
import type { FloorConsent } from "../location/floor-sync.service";

const TICK_MS = 3000;
const MAX_CHAT = 140;
const MAX_NAME = 24;
const VALID_STATUSES = new Set(["AVAILABLE", "FOCUS", "BREAK", "AWAY"]);

// Per-session message rate limits (token buckets). The websocket message path
// has no equivalent to the REST limiter, so a single client could flood CHAT
// (fanned out to everyone) or MOVE. These caps drop over-limit messages rather
// than broadcasting them. They are generous relative to legitimate play: a
// continuously walking avatar commits ~7 steps/sec (STEP_MS=150 client-side).
const MOVE_RATE = 20; // steps/sec burst + steady budget
const MOVE_WINDOW_MS = 1000;
const CHAT_RATE = 5; // messages/sec
const CHAT_WINDOW_MS = 1000;
const ACTION_RATE = 10; // status/join/leave actions per window
const ACTION_WINDOW_MS = 1000;
// WebRTC signaling (SDP/ICE) is bursty during negotiation — ICE alone can emit
// dozens of candidates in under a second. A generous bucket keeps the relay
// flowing while still capping a flood. Call CONTROL reuses the action bucket.
const RTC_SIGNAL_RATE = 80;
const RTC_SIGNAL_WINDOW_MS = 1000;
// Whiteboard: throttled element-batch updates, plus open/close/clear. Updates
// are debounced client-side (~one batch per change burst), so a modest rate is
// plenty while still bounding abuse.
const WB_RATE = 30;
const WB_WINDOW_MS = 1000;
const WB_MAX_ELEMENTS_PER_MSG = 2000; // cap a single update batch
const WB_MAX_ELEMENT_BYTES = 131072; // 128KB — fits long freedraw strokes (points + pressures)
const WB_DEPARTMENTS = new Set<string>(DEPARTMENTS);

function indexPublication({ building, revision }: PublishedLayout) {
  return { ...indexFloors(building), revision };
}

export class OfficeRoom extends Room {
  maxClients = 120;

  private layout = indexPublication(container.layouts.active);
  private get building() { return this.layout.building; }
  private get floors() { return this.layout.floors; }
  private get groundFloorId() { return this.layout.groundFloorId; }
  private get mainOfficeFloorId() { return this.layout.mainOfficeFloorId; }
  /** Per-floor ambient NPC engines (each seeded from that floor's geometry). */
  private npcByFloor = new Map<string, NpcService>();
  private detachLayout?: () => void;
  /** Only notify sockets that already received a baseline roster. */
  private readonly welcomed = new Set<string>();
  private readonly deferredWelcomes = new Set<Client>();
  /** Event IDs resolve to one floor for the lifetime of this layout. */
  private readonly eventFloor = new Map<string, string>();
  /** Live snapshots keyed by sessionId. The room is the source of truth. */
  private readonly players = new Map<string, PlayerSnapshot>();
  /** Server-only owner and authentication mode for each live socket. */
  private readonly sessionUser = new Map<string, { userId: string; anonymousDev: boolean; canManageOffice?: boolean }>();
  // Covers pending joins too. A late completion for a previous socket with the
  // same session ID must never register, send to, or untrack its replacement.
  private readonly sessionClients = new Map<string, Client>();
  private disposed = false;
  /** Present only after explicit opt-in. Revoked on leave, disposal or opt-out. */
  private readonly floorConsents = new Map<string, FloorConsent>();
  /** Original arrival floor and tile, used only on an explicit meeting leave. */
  private readonly homeSeat = new Map<string, Arrival>();
  /** A stable preference. Actual occupancy is rechecked on every explicit join. */
  private readonly meetingSlots = new MeetingSeats();

  /**
   * Sessions still inside onJoin. While present, the presence "change" listener
   * updates the live snapshot but does NOT broadcast PRESENCE — the
   * joining session's resolved presence rides on WELCOME + PLAYER_JOINED, so an
   * early PRESENCE for a session others have not yet been told about (it would
   * arrive before PLAYER_JOINED) is suppressed to keep wire ordering correct.
   */
  private readonly joining = new Set<string>();

  /** Per-session message rate-limit buckets (created lazily on join). */
  private readonly moveBuckets = new Map<string, TokenBucket>();
  private readonly chatBuckets = new Map<string, TokenBucket>();
  private readonly actionBuckets = new Map<string, TokenBucket>();
  /** Per-session WebRTC signaling bucket (bursty ICE; created on join). */
  private readonly rtcBuckets = new Map<string, TokenBucket>();
  /** Per-session whiteboard-stroke bucket (created on join). */
  private readonly wbBuckets = new Map<string, TokenBucket>();
  /** board (department) -> sessionIds currently viewing it (broadcast targets). */
  private readonly wbSubs = new Map<string, Set<string>>();
  /** sessionId -> `${floorId}\0${areaName}` of the MEETING_ROOM they stand in, or null. */
  private readonly playerRoom = new Map<string, string | null>();

  /** Active multiplayer games in the lounge. */
  private readonly games = new Map<string, ActiveGame>();
  private pongInterval?: { clear: () => void };
  private pongSim: PongSim | null = null;
  private pongLastMs = 0;
  private pongSinceBroadcastMs = 0;
  private pongSeed = 0x2545f491;
  private paddle1Dir = 0;
  private paddle2Dir = 0;
  /** Per-pool-game AI turn timers (so a leave can cancel a pending AI shot). */
  private readonly poolAiTimers = new Map<string, any>();
  /** Monotonic seed source for deterministic-per-game AI PRNGs. */
  private poolSeedCounter = 0x9e3779b1;
  /** AI difficulty for solo pool (env-overridable; defaults to medium). */
  private readonly poolAiDifficulty: PoolDifficulty =
    (["easy", "medium", "hard"] as const).includes(
      (process.env.POOL_AI_DIFFICULTY ?? "").toLowerCase() as PoolDifficulty,
    )
      ? ((process.env.POOL_AI_DIFFICULTY as string).toLowerCase() as PoolDifficulty)
      : "medium";

  // Bound service-listener handlers, retained so onDispose can remove EXACTLY
  // the listeners this instance added to the shared singleton emitters (a 2nd
  // room must not leave stale closures behind that cross-broadcast).
  private onPresenceChange?: (c: { sessionId: string; state: PresenceState; source: PresenceSource }) => void;
  private onMeetingStarted?: (e: { sessionId: string; meeting: MeetingInfo }) => void;
  private onMeetingEnded?: (e: { sessionId: string; meetingId: string }) => void;
  private onEventCreated?: (event: SocialEvent) => void;
  private onEventUpdated?: (event: SocialEvent) => void;
  private onEventEnded?: (eventId: string) => void;

  onCreate(): void {
    this.autoDispose = false;

    // Construction and onCreate can straddle a publication. Admit nobody
    // until we have read the latest snapshot AND joined the handoff.
    this.stageLayout(container.layouts.active).apply();
    this.detachLayout = container.layouts.register({
      dependencies: () => this.layoutDependencies(),
      stage: next => this.stageLayout(next),
      resume: () => {
        const waiting = [...this.deferredWelcomes];
        this.deferredWelcomes.clear();
        for (const client of waiting) this.sendWelcome(client);
      },
    });
    container.registry.room = this;

    // Initialize active lounge games.
    this.games.set("lounge:ping-pong", {
      id: "lounge:ping-pong",
      type: "ping-pong",
      player1: null,
      player2: null,
      score1: 0,
      score2: 0,
      winnerSessionId: null,
      state: { ballX: PONG_COURT_W / 2, ballY: PONG_COURT_H / 2, paddle1Y: 160, paddle2Y: 160 },
      status: "idle",
    });

    this.games.set("lounge:tic-tac-toe", {
      id: "lounge:tic-tac-toe",
      type: "tic-tac-toe",
      player1: null,
      player2: null,
      score1: 0,
      score2: 0,
      winnerSessionId: null,
      state: { board: Array(9).fill(""), turn: "" },
      status: "idle",
    });

    this.games.set("lounge:connect-four", {
      id: "lounge:connect-four",
      type: "connect-four",
      player1: null,
      player2: null,
      score1: 0,
      score2: 0,
      winnerSessionId: null,
      state: { board: Array(6).fill(null).map(() => Array(7).fill("")), turn: "" },
      status: "idle",
    });

    this.games.set("lounge:pool", {
      id: "lounge:pool",
      type: "pool",
      player1: null,
      player2: null,
      score1: 0,
      score2: 0,
      winnerSessionId: null,
      state: null,
      status: "idle",
    });

    this.wireServiceListeners();
    this.registerMessageHandlers();

    // The room is the ONLY clock reader. Services get `now` from here.
    this.clock.setInterval(() => {
      const now = Date.now();
      container.presence.tick(now);
      container.events.tick(now);
      // Sweep expired pairing codes (privacy: nothing stale lingers in memory).
      container.floorSync.prune();
      if (container.layouts.paused) return;
      // Advance ambient NPCs PER FLOOR and translate their effects to wire
      // messages (floor-scoped). The NPC service is framework-free; the room is
      // the only Colyseus seam. Events are floor-scoped, so each floor's NPCs
      // only ever see events on their own floor.
      for (const [floorId, engine] of this.npcByFloor) {
        const floorEvents = this.activeEventsOnFloor(floorId, now);
        this.applyNpcEffects(engine.tick(now, floorEvents), floorId);
      }
    }, TICK_MS);
  }

  /** Read every dependency at the last synchronous preflight, after any
   * pending storage locks. The admin registry only points to one room. */
  private layoutDependencies(): LiveDependencies {
    const people: LiveDependencies["people"][number][] = [];
    for (const [id, p] of this.players) {
      if (p.isNpc) continue;
      people.push({
        position: { floorId: p.floorId ?? this.groundFloorId, x: p.x, y: p.y },
        home: this.homeSeat.get(id),
      });
    }
    return {
      people,
      meetings: this.meetingSlots.destinations(),
      games: Array.from(this.games.values()).filter(g => g.player1 || g.player2).map(g => g.type),
      boards: DEPARTMENTS.filter(board => this.wbSubs.get(board)?.size),
    };
  }

  private stageLayout(next: PublishedLayout): LayoutInstall {
    const layout = indexPublication(next);
    const population = container.population.stage(
      layout, this.layout, this.npcByFloor, this.players, this.homeSeat.values(), Date.now(),
    );
    return {
      apply: () => {
        this.layout = layout;
        this.npcByFloor = population.engines;
        for (const [id, p] of this.players) if (p.isNpc) this.players.delete(id);
        for (const [id, p] of population.npcs) this.players.set(id, p);
        // Preflight protects the destinations of all still-live events.
        // Rebuild the cache from current membership, never a staged copy.
        this.eventFloor.clear();
      },
      notify: () => this.notifyLayout(),
    };
  }

  private notifyLayout() {
    const building = this.buildingSummary();
    const now = Date.now();
    let failed = false;
    for (const id of this.welcomed) {
      const client = this.clientFor(id);
      const self = this.players.get(id);
      if (!client || !self) continue;
      try {
        const payload: BuildingUpdatedPayload = {
          activeBuildingId: building.id, building, floor: this.floorSnapshot(self, now),
        };
        client.send(S2C.BUILDING_UPDATED, payload);
      } catch {
        // One closed socket cannot suppress the rest of this room.
        failed = true;
      }
    }
    if (failed) throw new Error("Layout delivery incomplete");
  }

  private floorSnapshot(self: PlayerSnapshot, now: number): FloorChangedPayload {
    const selfFloorId = self.floorId ?? this.groundFloorId;
    return {
      selfFloorId, x: self.x, y: self.y, dir: self.dir,
      players: this.othersOnFloor(self.sessionId, selfFloorId),
      events: this.activeEventsOnFloor(selfFloorId, now),
    };
  }

  /**
   * Translate framework-free NPC effects into authoritative-snapshot updates +
   * wire broadcasts. NPCs are not real clients, so there is no `except` target —
   * every connected human should see them move/change presence/chat.
   */
  private applyNpcEffects(effects: NpcEffect[], floorId: string): void {
    for (const effect of effects) {
      const sessionId = npcKey(floorId, this.mainOfficeFloorId, effect.sessionId);
      const snap = this.players.get(sessionId);
      if (!snap || !snap.isNpc) continue; // only ever mutate NPC snapshots here
      switch (effect.kind) {
        case "move": {
          snap.x = effect.x;
          snap.y = effect.y;
          snap.dir = effect.dir;
          const moved: PlayerMovedPayload = {
            sessionId,
            x: effect.x,
            y: effect.y,
            dir: effect.dir,
            moving: effect.moving,
          };
          this.broadcastToFloor(floorId, S2C.PLAYER_MOVED, moved);
          break;
        }
        case "presence": {
          snap.presence = effect.state;
          snap.source = effect.source;
          const payload: PresencePayload = {
            sessionId,
            state: effect.state,
            source: effect.source,
          };
          this.broadcastToFloor(floorId, S2C.PRESENCE, payload);
          break;
        }
        case "chat": {
          const out: ChatBroadcastPayload = {
            sessionId,
            name: effect.name,
            text: effect.text,
          };
          this.broadcastToFloor(floorId, S2C.CHAT, out);
          break;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Service -> wire translation
  // -------------------------------------------------------------------------

  private wireServiceListeners(): void {
    const { presence, events } = container;

    // presence/events are SHARED singleton emitters. We store bound handlers so
    // onDispose can remove exactly these — otherwise a 2nd room instance (e.g.
    // a maxClients overflow or a reconnect storm during shutdown drain) would
    // leave stale closures that cross-broadcast to the wrong room's clients and
    // leak listeners past Node's 10-listener warning threshold.
    this.onPresenceChange = ({ sessionId, state, source }) => {
      const snap = this.players.get(sessionId);
      // Shared emitter. Only this room's humans have live presence records.
      if (!snap || snap.isNpc) return;
      snap.presence = state;
      snap.source = source;
      // Suppress the broadcast while the session is mid-join: WELCOME +
      // PLAYER_JOINED carry the resolved presence, and a PRESENCE that precedes
      // PLAYER_JOINED would reference a session others do not yet know.
      if (this.joining.has(sessionId)) return;
      const payload: PresencePayload = { sessionId, state, source };
      // Floor-scoped: only co-located players see this player's presence change.
      this.broadcastToFloor(snap.floorId ?? this.groundFloorId, S2C.PRESENCE, payload);
    };
    presence.on("change", this.onPresenceChange);

    this.onMeetingStarted = ({ sessionId, meeting }) => {
      const client = this.clientFor(sessionId);
      if (!client) return; // not our session
      // The calendar may move directly from A to B without emitting an end
      // event for A. Retire A without moving anyone. Explicit Join(B) may
      // already have allocated B before its first presence tick.
      this.meetingSlots.releaseEverywhere(sessionId, meeting.id);
      // A meeting already active at join time is delivered via WELCOME.meeting;
      // skip the redundant (and out-of-order) MEETING_STARTED before WELCOME.
      if (this.joining.has(sessionId)) return;
      this.deliver(client, S2C.MEETING_STARTED, { meeting });
    };
    presence.on("meeting-started", this.onMeetingStarted);

    this.onMeetingEnded = ({ sessionId, meetingId }) => {
      const client = this.clientFor(sessionId);
      if (!client) return; // not our session
      this.meetingSlots.release(meetingId, sessionId);
      this.deliver(client, S2C.MEETING_ENDED, { meetingId });
    };
    presence.on("meeting-ended", this.onMeetingEnded);

    this.onEventCreated = (event: SocialEvent) => {
      const floorId = this.floorForEvent(event);
      if (!floorId) return;

      this.broadcastToFloor(floorId, S2C.EVENT_CREATED, { event });
      const toast: ToastPayload = {
        message: `☕ ${event.title} started — join in the ${event.areaName}!`,
        kind: "event",
      };
      this.broadcastToFloor(floorId, S2C.TOAST, toast);
    };
    events.on("created", this.onEventCreated);

    this.onEventUpdated = (event: SocialEvent) => {
      const floorId = this.floorForEvent(event);
      if (!floorId) return;
      this.broadcastToFloor(floorId, S2C.EVENT_UPDATED, { event });
    };
    events.on("updated", this.onEventUpdated);

    this.onEventEnded = (eventId: string) => {
      const floorId = this.eventFloor.get(eventId);
      this.eventFloor.delete(eventId);
      if (floorId) this.broadcastToFloor(floorId, S2C.EVENT_ENDED, { eventId });
      // Presence recomputes on the next tick once participants are gone; force
      // an immediate resolve so leaving an event reflects instantly.
      container.presence.tick(Date.now());
    };
    events.on("ended", this.onEventEnded);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  private owns(client: Client): boolean {
    return !this.disposed && client.state !== ClientState.LEAVING &&
      this.sessionClients.get(client.sessionId) === client;
  }

  async onJoin(client: Client, options: unknown): Promise<void> {
    const id = client.sessionId;
    const cancelled = () => new ServerError(ErrorCode.MATCHMAKE_EXPIRED, "Session closed. Please reconnect.");
    if (this.disposed || this.sessionClients.has(id) || client.state === ClientState.LEAVING) {
      throw cancelled();
    }
    if (container.layouts.paused) throw this.updatingOffice();
    this.sessionClients.set(id, client);
    try {
      // A socket can close during either await before the transport calls
      // onLeave. Provider exceptions must never cross the wire.
      let identity: AuthenticatedUser;
      try {
        identity = await container.auth.authenticate(options);
      } catch {
        throw new ServerError(ErrorCode.AUTH_FAILED, "Unable to sign in. Check your profile and try again.");
      }
      if (!this.owns(client)) throw cancelled();
      try {
        await container.users.save({
          id: identity.userId,
          name: identity.name,
          department: identity.department,
          avatarId: identity.avatarId,
          ...(identity.email ? { email: identity.email } : {}),
        });
      } catch {
        throw this.unavailableJoin();
      }
      if (!this.owns(client)) throw cancelled();
      // Recheck after the last await. A crossing or arrival must not enter
      // the gap between the occupancy read and durable installation.
      if (container.layouts.paused) throw this.updatingOffice();
      try {
        if (this.registerPlayer(client, identity)) return;
      } catch {
        throw this.unavailableJoin();
      }
      throw new ServerError(ErrorCode.APPLICATION_ERROR, "The entrance floor is full or unavailable. Please try again.");
    } catch (error) {
      this.onLeave(client);
      throw error;
    }
  }

  private updatingOffice(): ServerError {
    return new ServerError(ErrorCode.APPLICATION_ERROR, "The office layout is updating. Please try again.");
  }

  private unavailableJoin(): ServerError {
    diagnostic("realtime.unavailable");
    return new ServerError(ErrorCode.APPLICATION_ERROR, "Unable to join the office. Please try again.");
  }

  private registerPlayer(client: Client, identity: AuthenticatedUser): boolean {
    // Resolve after the awaited adapters, against the currently active plan.
    const seat = container.arrivals.enter(this.building, identity.department, this.occupancy());
    if (!seat) return false;
    this.homeSeat.set(client.sessionId, seat);
    this.sessionUser.set(client.sessionId, {
      userId: identity.userId, anonymousDev: identity.anonymousDev === true,
      canManageOffice: identity.canManageOffice === true,
    });

    // Per-session rate-limit buckets (drop floods rather than fan them out).
    const now = Date.now();
    this.moveBuckets.set(client.sessionId, new TokenBucket(MOVE_RATE, MOVE_WINDOW_MS, now));
    this.chatBuckets.set(client.sessionId, new TokenBucket(CHAT_RATE, CHAT_WINDOW_MS, now));
    this.actionBuckets.set(client.sessionId, new TokenBucket(ACTION_RATE, ACTION_WINDOW_MS, now));
    this.rtcBuckets.set(client.sessionId, new TokenBucket(RTC_SIGNAL_RATE, RTC_SIGNAL_WINDOW_MS, now));
    this.wbBuckets.set(client.sessionId, new TokenBucket(WB_RATE, WB_WINDOW_MS, now));

    const snapshot: PlayerSnapshot = {
      sessionId: client.sessionId,
      userId: identity.userId,
      name: identity.name,
      department: identity.department,
      avatarId: identity.avatarId,
      x: seat.x,
      y: seat.y,
      dir: "down",
      presence: PresenceState.AVAILABLE, // resolved immediately below
      source: "SYSTEM",
      floorId: seat.floorId,
    };

    // Insert the snapshot BEFORE the immediate tick: the tick fires the shared
    // presence "change"/"meeting-started" listeners, which read this.players —
    // they must see a consistent map (correct snapshot mutation) and
    // any PRESENCE broadcast must follow WELCOME/PLAYER_JOINED, not precede it
    // (the `joining` guard suppresses the early broadcast).
    this.joining.add(client.sessionId);
    this.players.set(client.sessionId, snapshot);

    container.presence.track(client.sessionId, identity.userId, now);
    // Immediate resolve so the joining player has a real presence value.
    container.presence.tick(now);
    const resolved = container.presence.getPresence(client.sessionId);
    if (resolved) {
      snapshot.presence = resolved.state;
      snapshot.source = resolved.source;
    }

    // Colyseus completes the matchmake/join response before the client wrapper
    // has a concrete Room instance to bind retained onMessage handlers to. Send
    // the first room messages on the next tick so the browser cannot miss the
    // bootstrap packet and get stuck after a successful websocket join.
    this.clock.setTimeout(() => this.sendWelcome(client), 0);

    // Tell everyone ELSE ON THIS FLOOR the player joined (carries presence).
    const joined: PlayerJoinedPayload = { player: { ...snapshot } };
    this.broadcastToFloorExcept(client, seat.floorId, S2C.PLAYER_JOINED, joined);

    // Join complete: subsequent presence changes for this session broadcast.
    this.joining.delete(client.sessionId);

    this.refreshRoom(client.sessionId);
    return true;
  }

  private sendWelcome(client: Client): void {
    const id = client.sessionId;
    if (this.clientFor(id) !== client || this.welcomed.has(id)) return;
    const { active, paused } = container.layouts;
    if (paused || active.revision !== this.layout.revision || active.building !== this.building) {
      this.deferredWelcomes.add(client);
      return;
    }
    // Read roster, coordinates, meeting and events at delivery, never preflight.
    const self = this.players.get(id)!;
    const at = Date.now();
    const floorId = self.floorId ?? this.groundFloorId;
    const welcome: WelcomePayload = {
      self: { ...self },
      confirmsMeetingSeats: true,
      canManageOffice: this.sessionUser.get(id)?.canManageOffice === true,
      players: this.othersOnFloor(id, floorId),
      events: this.activeEventsOnFloor(floorId, at),
      meeting: container.presence.welcomeMeeting(id, at),
      building: this.buildingSummary(),
    };
    if (!this.deliver(client, S2C.WELCOME, welcome)) {
      this.onLeave(client);
      try { client.leave(4011); } catch { /* already disconnected */ }
      return;
    }
    if (!this.owns(client)) return;
    this.welcomed.add(id);
    for (const game of this.games.values()) {
      if (!this.owns(client)) return;
      this.deliver(client, S2C.GAME_UPDATE, { game });
    }
  }

  onLeave(client: Client): void {
    const sessionId = client.sessionId;
    if (this.sessionClients.get(sessionId) !== client) return;
    this.sessionClients.delete(sessionId);
    this.welcomed.delete(sessionId);
    this.deferredWelcomes.delete(client);
    this.revokeFloorSync(sessionId);
    const leaving = this.players.get(sessionId);
    if (!leaving || leaving.isNpc) return;
    const wasAnnounced = !this.joining.has(sessionId);
    const leavingFloorId = leaving.floorId ?? this.groundFloorId;
    const vacatedKey = this.playerRoom.get(sessionId);
    // First retire the local membership. Shared services emit synchronously
    // and a peer may already have a broken socket when a notification fires.
    this.playerRoom.delete(sessionId);
    this.players.delete(sessionId);
    this.sessionUser.delete(sessionId);
    this.homeSeat.delete(sessionId);
    this.meetingSlots.releaseEverywhere(sessionId);
    this.moveBuckets.delete(sessionId);
    this.chatBuckets.delete(sessionId);
    this.actionBuckets.delete(sessionId);
    this.rtcBuckets.delete(sessionId);
    this.wbBuckets.delete(sessionId);
    // Drop this session from every whiteboard it was viewing (no broadcast
    // needed — viewers are not shown a live presence list of the board).
    for (const subs of this.wbSubs.values()) subs.delete(sessionId);
    this.joining.delete(sessionId);

    container.presence.untrack(sessionId);
    const calls = container.calls.disconnect(sessionId);
    container.events.removeParticipant(sessionId);
    if (this.disposed) return;
    for (const game of this.games.values()) {
      if (game.player1?.sessionId === sessionId || game.player2?.sessionId === sessionId) {
        this.leaveGame(game, sessionId);
      }
    }
    this.applyCallEffect(calls);
    if (vacatedKey && !calls.rooms.includes(vacatedKey)) {
      for (const occupant of this.roomOccupants(vacatedKey)) this.sendRoomCall(occupant.sessionId);
    }

    if (!wasAnnounced) return;
    const left: PlayerLeftPayload = { sessionId };
    // Floor-scoped: only co-located players need to forget this avatar.
    this.broadcastToFloor(leavingFloorId, S2C.PLAYER_LEFT, left);
  }

  onDispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachLayout?.();
    this.detachLayout = undefined;
    // Remove EXACTLY the listeners this instance added to the shared singleton
    // emitters. Without this a disposed/overflow room's closures stay attached,
    // cross-broadcast to the wrong room, pin this.players, and accumulate past
    // Node's MaxListeners warning.
    const { presence, events } = container;
    if (this.onPresenceChange) presence.off("change", this.onPresenceChange);
    if (this.onMeetingStarted) presence.off("meeting-started", this.onMeetingStarted);
    if (this.onMeetingEnded) presence.off("meeting-ended", this.onMeetingEnded);
    if (this.onEventCreated) events.off("created", this.onEventCreated);
    if (this.onEventUpdated) events.off("updated", this.onEventUpdated);
    if (this.onEventEnded) events.off("ended", this.onEventEnded);

    // No shared service may retain our humans if the transport skipped leave.
    // Do not walk the global presence records or disconnect another room's tabs.
    for (const client of this.sessionClients.values()) this.onLeave(client);

    if (container.registry.room === this) {
      container.registry.room = null;
    }
  }

  // -------------------------------------------------------------------------
  // Message handlers (protocol)
  // -------------------------------------------------------------------------

  private registerMessageHandlers(): void {
    this.onMessage(C2S.MOVE, (client, payload: MovePayload) => this.handleMove(client, payload));
    this.onMessage(C2S.SET_STATUS, (client, payload: SetStatusPayload) =>
      this.handleSetStatus(client, payload),
    );
    this.onMessage(C2S.CHAT, (client, payload: ChatPayload) => this.handleChat(client, payload));
    this.onMessage(C2S.EMOTE, (client, payload: EmotePayload) => this.handleEmote(client, payload));
    this.onMessage(C2S.JOIN_EVENT, (client, payload: JoinEventPayload) =>
      this.handleJoinEvent(client, payload),
    );
    this.onMessage(C2S.LEAVE_EVENT, (client, payload: JoinEventPayload) =>
      this.handleLeaveEvent(client, payload),
    );
    this.onMessage(C2S.JOIN_MEETING, (client, payload: JoinMeetingPayload) =>
      this.handleJoinMeeting(client, payload),
    );
    this.onMessage(C2S.LEAVE_MEETING, (client, payload?: Partial<JoinMeetingPayload>) =>
      this.handleLeaveMeeting(client, payload?.meetingId),
    );
    this.onMessage(C2S.UPDATE_PROFILE, (client, payload: UpdateProfilePayload) =>
      this.handleUpdateProfile(client, payload),
    );
    this.onMessage(C2S.SET_LOCATION_SYNC, (client, payload: SetLocationSyncPayload) =>
      this.handleSetLocationSync(client, payload),
    );
    this.onMessage(C2S.CALL_INVITE, (client, payload: CallInviteC2S) =>
      this.handleCallInvite(client, payload),
    );
    this.onMessage(C2S.CALL_ANSWER, (client, payload: CallAnswerC2S) =>
      this.handleCallAnswer(client, payload),
    );
    this.onMessage(C2S.CALL_JOIN, (client, payload: CallJoinC2S) =>
      this.handleCallJoin(client, payload),
    );
    this.onMessage(C2S.CALL_START_ROOM, (client, payload: CallStartRoomC2S) =>
      this.handleCallStartRoom(client, payload),
    );
    this.onMessage(C2S.CALL_LEAVE, (client, payload: CallLeaveC2S) =>
      this.handleCallLeave(client, payload),
    );
    this.onMessage(C2S.RTC_SIGNAL, (client, payload: RtcSignalC2S) =>
      this.handleRtcSignal(client, payload),
    );
    this.onMessage(C2S.WHITEBOARD_OPEN, (client, payload: WhiteboardOpenC2S) =>
      this.handleWhiteboardOpen(client, payload),
    );
    this.onMessage(C2S.WHITEBOARD_CLOSE, (client, payload: WhiteboardCloseC2S) =>
      this.handleWhiteboardClose(client, payload),
    );
    this.onMessage(C2S.WHITEBOARD_UPDATE, (client, payload: WhiteboardUpdateC2S) =>
      this.handleWhiteboardUpdate(client, payload),
    );
    this.onMessage(C2S.WHITEBOARD_CLEAR, (client, payload: WhiteboardClearC2S) =>
      this.handleWhiteboardClear(client, payload),
    );
    this.onMessage(C2S.JOIN_GAME, (client, payload: any) => this.handleJoinGame(client, payload));
    this.onMessage(C2S.LEAVE_GAME, (client, payload: any) => this.handleLeaveGame(client, payload));
    this.onMessage(C2S.GAME_INPUT, (client, payload: any) => this.handleGameInput(client, payload));

    // Tolerate unknown / forward-compatible message types. Without a "*" handler
    // Colyseus disconnects the client (code 4002) on any unrecognised type, so a
    // newer client that adds an additive protocol message against a not-yet-
    // upgraded server would be hard-kicked. Drop it silently instead.
    this.onMessage("*", () => {});
  }

  /** Spend one token from a per-session bucket; true = allowed, false = drop. */
  private allow(buckets: Map<string, TokenBucket>, client: Client): boolean {
    // A queued packet from a departed socket cannot spend a replacement's
    // budget, mutate its state or receive a response intended for it.
    if (this.clientFor(client.sessionId) !== client) return false;
    const bucket = buckets.get(client.sessionId);
    if (!bucket) return false; // unknown/already-left session
    return bucket.tryRemove(Date.now());
  }

  private handleMove(client: Client, payload: MovePayload): void {
    if (!this.allow(this.moveBuckets, client)) return;
    const snap = this.players.get(client.sessionId);
    if (!snap) return;

    const floorId = snap.floorId ?? this.groundFloorId;
    const map = this.floors.get(floorId);
    if (!map) return;

    const x = payload?.x;
    const y = payload?.y;
    const dir = payload?.dir;
    const moving = !!payload?.moving;

    const valid =
      !container.layouts.paused &&
      Number.isInteger(x) &&
      Number.isInteger(y) &&
      isValidDir(dir) &&
      isWalkable(map, x, y) &&
      manhattan(snap.x, snap.y, x, y) <= 1;

    if (!valid) {
      // Reject: snap the offending client back to our authoritative position.
      const tp: PlayerTeleportedPayload = { sessionId: client.sessionId, x: snap.x, y: snap.y };
      client.send(S2C.PLAYER_TELEPORTED, tp);
      return;
    }

    container.presence.activity(client.sessionId, Date.now());

    // The browser predicts a step. Keep the last confirmed tile until there
    // is somewhere safe to land, including when the destination disappeared.
    const portal = portalAt(map, x, y);
    if (portal) {
      const dest = this.floors.get(portal.toFloorId);
      const land = dest && container.arrivals.land(
        dest, { x: portal.toX, y: portal.toY }, this.occupancy(client.sessionId),
      );
      if (!land) {
        const correction: PlayerTeleportedPayload = { sessionId: client.sessionId, x: snap.x, y: snap.y };
        client.send(S2C.PLAYER_TELEPORTED, correction);
        this.unavailable(client, "That landing is full or unavailable. Please try again.");
        return;
      }
      const moved: PlayerMovedPayload = { sessionId: client.sessionId, x, y, dir, moving: false };
      this.broadcastToFloorExcept(client, floorId, S2C.PLAYER_MOVED, moved);
      this.changeFloor(client, snap, floorId, land.floorId, land.x, land.y, dir);
      return;
    }

    snap.x = x;
    snap.y = y;
    snap.dir = dir;
    const moved: PlayerMovedPayload = { sessionId: client.sessionId, x, y, dir, moving };
    this.broadcastToFloorExcept(client, floorId, S2C.PLAYER_MOVED, moved);
    this.refreshRoom(client.sessionId);
  }

  /**
   * Move a player from one floor to another after they stepped onto a portal.
   * Human agency is preserved: this ONLY ever runs as the direct result of the
   * player's own committed MOVE onto a portal tile — never automatically.
   *
   * Sequencing:
   *   - PLAYER_LEFT to the OLD floor's other occupants (the avatar is gone).
   *   - mutate the snapshot's floor + position.
   *   - PLAYER_JOINED to the NEW floor's other occupants (the avatar arrives).
   *   - FLOOR_CHANGED to the mover with the new floor's full player + event set.
   */
  private changeFloor(
    client: Client,
    snap: PlayerSnapshot,
    fromFloorId: string,
    toFloorId: string,
    toX: number,
    toY: number,
    dir: Direction,
  ): void {
    const now = Date.now();

    // Tell the OLD floor this avatar left it.
    const left: PlayerLeftPayload = { sessionId: client.sessionId };
    this.broadcastToFloorExcept(client, fromFloorId, S2C.PLAYER_LEFT, left);

    // Apply the crossing to the authoritative snapshot.
    snap.floorId = toFloorId;
    snap.x = toX;
    snap.y = toY;
    snap.dir = dir;

    // Tell the NEW floor this avatar arrived.
    const joined: PlayerJoinedPayload = { player: { ...snap } };
    this.broadcastToFloorExcept(client, toFloorId, S2C.PLAYER_JOINED, joined);

    this.refreshRoom(client.sessionId);
    // Tell the mover about their new surroundings (full re-sync of the floor).
    client.send(S2C.FLOOR_CHANGED, this.floorSnapshot(snap, now));
  }

  private handleSetStatus(client: Client, payload: SetStatusPayload): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const state = payload?.state;
    if (typeof state !== "string" || !VALID_STATUSES.has(state)) return;

    container.presence.activity(client.sessionId, Date.now());
    container.presence.setManual(client.sessionId, state as SetStatusPayload["state"]);
    // Immediate tick so the manual change is reflected instantly.
    container.presence.tick(Date.now());
  }

  private async saveProfile(snap: PlayerSnapshot): Promise<void> {
    try {
      await container.users.save({
        id: snap.userId,
        name: snap.name,
        department: snap.department,
        avatarId: snap.avatarId,
      });
    } catch {
      diagnostic("profile.write_failed");
    }
  }

  /**
   * Apply a self-profile edit (name / department / avatar): update the snapshot,
   * persist it, and broadcast PLAYER_UPDATED. Never moves the avatar.
   */
  private handleUpdateProfile(client: Client, payload: UpdateProfilePayload): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const snap = this.players.get(client.sessionId);
    if (!snap || snap.isNpc) return; // NPCs never edit profiles

    let changed = false;
    if (typeof payload?.name === "string") {
      const name = payload.name.trim().slice(0, MAX_NAME);
      if (name.length > 0 && name !== snap.name) {
        snap.name = name;
        changed = true;
      }
    }
    if (
      typeof payload?.department === "string" &&
      (DEPARTMENTS as readonly string[]).includes(payload.department) &&
      payload.department !== snap.department
    ) {
      snap.department = payload.department as Department;
      changed = true;
    }
    if (
      typeof payload?.avatarId === "string" &&
      (AVATAR_IDS as readonly string[]).includes(payload.avatarId) &&
      payload.avatarId !== snap.avatarId
    ) {
      snap.avatarId = payload.avatarId as AvatarId;
      changed = true;
    }
    if (!changed) return;

    // Persist to the user record (best-effort) so the edit survives sessions.
    void this.saveProfile(snap);

    const updated: PlayerUpdatedPayload = {
      sessionId: client.sessionId,
      name: snap.name,
      department: snap.department,
      avatarId: snap.avatarId,
    };
    // Floor-scoped: only co-located players render this avatar.
    this.broadcastToFloor(snap.floorId ?? this.groundFloorId, S2C.PLAYER_UPDATED, updated);
  }

  // Only a live socket may grant or withdraw its own consent. The HTTP
  // exchange can reach this exact room through the capability it minted.
  private handleSetLocationSync(client: Client, payload: SetLocationSyncPayload): void {
    const id = client.sessionId;
    if (this.clientFor(id) !== client || typeof payload?.enabled !== "boolean") return;
    const snap = this.players.get(id);
    const owner = this.sessionUser.get(id);
    if (!snap || snap.isNpc || !owner) return;
    const current = this.floorConsents.get(id);

    // Opt-out always succeeds, even with a saturated action bucket.
    if (!payload.enabled) {
      if (!current) return;
      this.revokeFloorSync(id);
      container.presence.activity(id, Date.now());
      if (snap.place === undefined) return;
      delete snap.place;
      const cleared: LocationPayload = { sessionId: id, place: "REMOTE", cleared: true };
      this.broadcastToFloor(snap.floorId ?? this.groundFloorId, S2C.LOCATION, cleared);
      return;
    }

    const { request, consentId } = payload;
    if (consentId !== undefined && (!Number.isSafeInteger(consentId) || consentId < 1)) return;
    if (request !== undefined && request !== "network" && request !== "pair") return;
    const reject = (status: "denied" | "busy") => {
      const notice: FloorSyncCodePayload = { code: "", status, consentId };
      client.send(S2C.FLOOR_SYNC_CODE, notice);
    };
    // A queued retry or refresh can never enable sync after withdrawal.
    if ((request && !current) || (current && current.id !== consentId)) return reject("denied");
    if (!this.allow(this.actionBuckets, client)) return reject(current ? "busy" : "denied");
    container.presence.activity(id, Date.now());
    if (current) return current.request(request ?? "network");

    const consent = container.floorSync.open({
      userId: owner.userId, anonymousDev: owner.anonymousDev,
      live: () => this.floorConsents.get(id) === consent && this.players.get(id) === snap &&
        this.sessionUser.get(id) === owner && this.clientFor(id) === client,
      hasFloor: floor => this.floors.has(floor),
      apply: reading => {
        let blocked = false;
        snap.place = reading.place;
        if (reading.place === "OFFICE" && reading.floorId &&
            reading.floorId !== (snap.floorId ?? this.groundFloorId)) {
          const floor = this.floors.get(reading.floorId);
          if (floor) blocked = !this.landOnDetectedFloor(client, snap, floor);
        }
        const location: LocationPayload = { sessionId: id, place: reading.place };
        this.broadcastToFloor(snap.floorId ?? this.groundFloorId, S2C.LOCATION, location);
        if (blocked) return "blocked";
      },
      notify: payload => client.send(S2C.FLOOR_SYNC_CODE, payload),
    }, consentId);
    this.floorConsents.set(id, consent);
    consent.request("network");
  }

  private revokeFloorSync(id: string): void {
    this.floorConsents.get(id)?.revoke();
    this.floorConsents.delete(id);
  }

  private handleChat(client: Client, payload: ChatPayload): void {
    if (!this.allow(this.chatBuckets, client)) return;
    const snap = this.players.get(client.sessionId);
    if (!snap) return;
    const raw = typeof payload?.text === "string" ? payload.text.trim() : "";
    if (raw.length === 0) return;
    const text = raw.slice(0, MAX_CHAT);

    container.presence.activity(client.sessionId, Date.now());

    const out: ChatBroadcastPayload = { sessionId: client.sessionId, name: snap.name, text };
    // Floor-scoped: chat is local to the floor the speaker stands on.
    this.broadcastToFloor(snap.floorId ?? this.groundFloorId, S2C.CHAT, out);
  }

  private handleEmote(client: Client, payload: EmotePayload): void {
    // Emotes are an explicit social action — guard with the SAME per-session
    // action token-bucket as SET_STATUS / JOIN_* so a client cannot flood the
    // fan-out. Over-limit emotes are dropped, never broadcast.
    if (!this.allow(this.actionBuckets, client)) return;
    const snap = this.players.get(client.sessionId);
    if (!snap) return; // unknown/already-left session
    const emote = payload?.emote;
    if (!isValidEmote(emote)) return; // drop unknown/garbage emotes

    // Emoting counts as activity (clears auto-AWAY), like chat/status.
    container.presence.activity(client.sessionId, Date.now());

    // Broadcast to ALL ON THIS FLOOR including the sender (own bubble).
    const out: EmoteBroadcastPayload = { sessionId: client.sessionId, emote };
    this.broadcastToFloor(snap.floorId ?? this.groundFloorId, S2C.EMOTE, out);
  }

  private handleJoinEvent(client: Client, payload: JoinEventPayload): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client)) return;
    const eventId = payload?.eventId;
    if (typeof eventId !== "string") return;

    const now = Date.now();
    container.presence.activity(client.sessionId, now);

    const snap = this.players.get(client.sessionId);
    const plan = container.events.previewJoin(eventId, client.sessionId, now);
    if (!snap || !plan) return;
    const floorId = this.floorForEvent(plan.event);
    if (!floorId || floorId !== (snap.floorId ?? this.groundFloorId)) return;
    const floor = this.floors.get(floorId);
    const seat = floor && container.arrivals.seat(
      floor, plan.event.areaName, plan.anchorIndex, this.occupancy(client.sessionId),
    );
    if (!seat) {
      this.unavailable(client, "This event has no free seats. Please try again.");
      return;
    }
    if (!container.events.join(eventId, client.sessionId, now)) return;
    this.moveTo(client, snap, seat);
    container.presence.tick(now);
  }

  private handleLeaveEvent(client: Client, payload: JoinEventPayload): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const eventId = payload?.eventId;
    if (typeof eventId !== "string") return;

    container.presence.activity(client.sessionId, Date.now());
    container.events.leave(eventId, client.sessionId);
    // Recompute presence now that the player has left the event.
    container.presence.tick(Date.now());
  }

  private handleJoinMeeting(client: Client, payload: JoinMeetingPayload): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client)) return;
    const meetingId = payload?.meetingId;
    if (typeof meetingId !== "string") return;

    const now = Date.now();
    container.presence.activity(client.sessionId, now);

    const snap = this.players.get(client.sessionId);
    if (!snap || this.joining.has(client.sessionId) || this.meetingSlots.spaceFor(client.sessionId) === meetingId) return;
    const meeting = container.presence.meetingForJoin(client.sessionId, payload, now);
    if (!meeting) {
      this.unavailable(client, "This invitation changed or ended. Check the meeting details before joining.");
      return;
    }
    const floor = container.arrivals.meetingFloor(this.building, meeting, snap.floorId ?? this.groundFloorId);
    const index = this.meetingSlots.preview(meeting.id, client.sessionId);
    const seat = floor && container.arrivals.seat(
      floor, meeting.roomName, index, this.occupancy(client.sessionId),
    );
    if (!seat) {
      this.unavailable(client, floor ? "This meeting room is full. Please try again."
        : "The meeting room is unavailable. Ask the organizer to check the room.");
      return;
    }

    this.meetingSlots.assign(meeting.id, client.sessionId, seat.floorId, meeting.roomName);
    container.presence.markMeetingJoined(client.sessionId, meeting.id);
    this.moveTo(client, snap, seat);
    container.presence.tick(now);
    const confirmed: MeetingSeatPayload = { meetingId, joined: true };
    client.send(S2C.MEETING_SEAT, confirmed);
  }

  private handleLeaveMeeting(client: Client, requestedId?: string): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client)) return;
    const snap = this.players.get(client.sessionId);
    const meetingId = this.meetingSlots.spaceFor(client.sessionId);
    if (!snap || !meetingId || (requestedId !== undefined && requestedId !== meetingId)) return;

    // Leaving always releases the seat. Calendar presence is independent.
    container.presence.activity(client.sessionId, Date.now());
    this.meetingSlots.release(meetingId, client.sessionId);
    const confirmed: MeetingSeatPayload = { meetingId, joined: false };
    client.send(S2C.MEETING_SEAT, confirmed);
    const home = this.homeSeat.get(client.sessionId);
    const seat = home && container.arrivals.returnHome(this.building, home, this.occupancy(client.sessionId));
    if (!seat) {
      this.unavailable(client, "Your home floor is full or unavailable. You stayed where you were.");
      return;
    }
    this.moveTo(client, snap, seat);
  }

  private occupancy(mover?: string): Occupancy {
    return { players: this.players, groundFloorId: this.groundFloorId, mover };
  }

  /** Removing a dependency is safe during the commit. Acquiring a new one
   * or returning to a seat needs a fresh, explicit action after it ends. */
  private layoutBusy(client: Client): boolean {
    if (!container.layouts.paused) return false;
    this.unavailable(client, "The office layout is updating. Please try again.");
    return true;
  }

  private unavailable(client: Client, message: string): void {
    const notice: ToastPayload = { kind: "info", message };
    client.send(S2C.TOAST, notice);
  }

  private landOnDetectedFloor(client: Client, snap: PlayerSnapshot, floor: Floor): boolean {
    if (this.layoutBusy(client)) return false;
    const seat = container.arrivals.land(floor, floor.spawn, this.occupancy(client.sessionId));
    if (!seat) {
      this.unavailable(client, "The detected floor is full or unavailable. You stayed where you were.");
      return false;
    }
    this.moveTo(client, snap, seat);
    return true;
  }

  /** The destination has already passed the reachability and occupancy checks. */
  private moveTo(client: Client, snap: PlayerSnapshot, seat: Arrival): void {
    const current = snap.floorId ?? this.groundFloorId;
    if (current !== seat.floorId) {
      this.changeFloor(client, snap, current, seat.floorId, seat.x, seat.y, snap.dir);
      return;
    }
    snap.x = seat.x;
    snap.y = seat.y;
    this.refreshRoom(client.sessionId);
    const tp: PlayerTeleportedPayload = { sessionId: client.sessionId, x: seat.x, y: seat.y };
    this.broadcastToFloor(current, S2C.PLAYER_TELEPORTED, tp);
  }

  /** Snapshot copy of every connected player (admin REST read model). */
  listPlayers(): PlayerSnapshot[] {
    return Array.from(this.players.values()).map((p) => ({ ...p }));
  }

  /** Other players (excluding `sessionId`) currently on `floorId`. */
  private othersOnFloor(sessionId: string, floorId: string): PlayerSnapshot[] {
    const out: PlayerSnapshot[] = [];
    for (const [id, p] of this.players) {
      if (id === sessionId) continue;
      if ((p.floorId ?? this.groundFloorId) !== floorId) continue;
      out.push({ ...p });
    }
    return out;
  }

  /** Active social events scoped to a floor (admin events default to ground). */
  /** Reconcile the invitations visible to connected clients as well as the
   * routing used by future joins. This never moves a player or adds a member. */
  private refreshEventFloors(now: number): void {
    const previous = new Map(this.eventFloor);
    this.eventFloor.clear();
    for (const event of container.events.activeEvents(now)) {
      const floorId = this.floorForEvent(event);
      const old = previous.get(event.id);
      if (old === floorId) {
        previous.delete(event.id);
      } else if (floorId) {
        this.broadcastToFloor(floorId, S2C.EVENT_CREATED, { event });
      }
    }
    // Also retire invitations that expired before the normal sweep.
    for (const [eventId, old] of previous) {
      this.broadcastToFloor(old, S2C.EVENT_ENDED, { eventId });
    }
  }

  private floorForEvent(event: SocialEvent): string | undefined {
    const existing = this.eventFloor.get(event.id);
    if (existing) return existing;
    const floor = container.arrivals.areaFloor(this.building, event.areaName, this.mainOfficeFloorId);
    if (floor) this.eventFloor.set(event.id, floor.id);
    return floor?.id;
  }

  private activeEventsOnFloor(floorId: string, now: number): SocialEvent[] {
    return container.events.activeEvents(now).filter(e => this.floorForEvent(e) === floorId);
  }

  private buildingSummary(): BuildingSummary {
    return {
      revision: this.layout.revision,
      id: this.building.id,
      name: this.building.name,
      floors: this.building.floors.map((f) => ({ id: f.id, name: f.name, index: f.index })),
    };
  }

  // A transport failure is local to its recipient. Never log payloads or
  // socket details and never allow a broken peer to interrupt room cleanup.
  private deliver(client: Client | undefined, type: string, message: unknown): boolean {
    if (!client) return false;
    try {
      client.send(type, message);
      return true;
    } catch {
      return false;
    }
  }

  private clientFor(sessionId: string): Client | undefined {
    const client = this.sessionClients.get(sessionId);
    return client && this.owns(client) && this.players.has(sessionId) ? client : undefined;
  }

  /** A pending or stale socket has no floor, including the ground floor. */
  private floorIdOfClient(client: Client): string | undefined {
    const player = this.players.get(client.sessionId);
    if (!player || !this.owns(client)) return undefined;
    return player.floorId ?? this.groundFloorId;
  }

  /** Send a message only to HUMAN clients currently on `floorId`. */
  private broadcastToFloor(floorId: string, type: string, message: unknown): void {
    for (const c of this.clients) {
      if (this.floorIdOfClient(c) === floorId) this.deliver(c, type, message);
    }
  }

  /** Send to HUMAN clients on `floorId` except `except`. */
  private broadcastToFloorExcept(
    except: Client,
    floorId: string,
    type: string,
    message: unknown,
  ): void {
    for (const c of this.clients) {
      if (c === except) continue;
      if (this.floorIdOfClient(c) === floorId) this.deliver(c, type, message);
    }
  }

  // -------------------------------------------------------------------------
  // Voice/video call session routing (P2P WebRTC / LiveKit) & Room Calls.
  //
  // Media is peer-to-peer (or SFU-routed via LiveKit) and never touches the
  // server. PRIVACY (Constitution: presence, not surveillance) — we NEVER log
  // who called whom, call kind, duration, or any call content.
  // -------------------------------------------------------------------------

  private name(sessionId: string): string {
    return this.players.get(sessionId)?.name ?? "Someone";
  }

  private infos(sessionIds: Iterable<string>): CallParticipantInfo[] {
    const list: CallParticipantInfo[] = [];
    for (const id of sessionIds) {
      list.push({ sessionId: id, name: this.name(id) });
    }
    return list;
  }

  private roomKeyOf(snap: PlayerSnapshot): string | null {
    const floorId = snap.floorId ?? this.groundFloorId;
    const map = this.floors.get(floorId);
    const area = map && areaAt(map, snap.x, snap.y);
    return area?.type === "MEETING_ROOM" ? `${floorId}\u0000${area.name}` : null;
  }

  private roomOccupants(key: string): PlayerSnapshot[] {
    const result: PlayerSnapshot[] = [];
    for (const [sessionId, roomKey] of this.playerRoom.entries()) {
      if (roomKey === key) {
        const player = this.players.get(sessionId);
        if (player && !player.isNpc) {
          result.push(player);
        }
      }
    }
    return result;
  }

  private sendRoomCall(sessionId: string): void {
    const key = this.playerRoom.get(sessionId);
    if (!key) {
      const payload: RoomCallS2C = {
        roomName: null,
        floorId: null,
        occupants: [],
        callId: null,
        joined: false,
      };
      this.deliver(this.clientFor(sessionId), S2C.ROOM_CALL, payload);
      return;
    }

    const [floorId, roomName] = key.split("\u0000");
    const occupants = this.roomOccupants(key);
    const call = container.calls.roomCall(key);
    const joined = call?.participants.has(sessionId) ?? false;

    const payload: RoomCallS2C = {
      roomName: roomName ?? null,
      floorId: floorId ?? null,
      occupants: this.infos(occupants.map((o) => o.sessionId)),
      callId: call?.id ?? null,
      kind: call?.kind,
      joined,
    };
    this.deliver(this.clientFor(sessionId), S2C.ROOM_CALL, payload);
  }

  private refreshRoom(sessionId: string): void {
    const snap = this.players.get(sessionId);
    if (!snap || snap.isNpc) return;

    const newKey = this.roomKeyOf(snap);
    const oldKey = this.playerRoom.get(sessionId) ?? null;
    if (newKey === oldKey) return;

    this.playerRoom.set(sessionId, newKey);

    // Refresh room card for the mover
    this.sendRoomCall(sessionId);

    // Refresh for everyone in the old room
    if (oldKey) {
      for (const occupant of this.roomOccupants(oldKey)) {
        this.sendRoomCall(occupant.sessionId);
      }
    }
    // Refresh for everyone in the new room
    if (newKey) {
      for (const occupant of this.roomOccupants(newKey)) {
        if (occupant.sessionId !== sessionId) {
          this.sendRoomCall(occupant.sessionId);
        }
      }
    }
  }

  private applyCallEffect(e: CallEffect): void {
    // 1. Ring recipients
    for (const r of e.ring) {
      const call = container.calls.get(r.callId);
      if (!call) continue;
      const payload: CallRingS2C = {
        callId: r.callId,
        from: r.from,
        fromName: this.name(r.from),
        kind: call.kind,
        participants: this.infos(call.participants),
      };
      this.deliver(this.clientFor(r.to), S2C.CALL_RING, payload);
    }

    // 2. Updated call rosters
    for (const callId of e.updated) {
      const call = container.calls.get(callId);
      if (!call) continue;
      const roomName = call.roomKey ? call.roomKey.split("\u0000")[1] : undefined;
      const payload: CallStateS2C = {
        callId,
        kind: call.kind,
        participants: this.infos(call.participants),
        pending: this.infos(call.invites.keys()),
        roomName,
      };
      const recipients = new Set([...call.participants, ...call.invites.keys()]);
      for (const sessionId of recipients) {
        this.deliver(this.clientFor(sessionId), S2C.CALL_STATE, payload);
      }
    }

    // 3. Ended calls
    for (const end of e.ended) {
      const payload: CallEndedS2C = {
        callId: end.callId,
        reason: end.reason,
      };
      this.deliver(this.clientFor(end.to), S2C.CALL_ENDED, payload);
    }

    // 4. Notices / Toasts
    for (const n of e.notice) {
      let message = "That call is not available.";
      if (n.kind === "declined") {
        message = `${this.name(n.about ?? "")} declined.`;
      } else if (n.kind === "full") {
        message = "That call is full.";
      } else if (n.kind === "unavailable") {
        message = "That call is not available.";
      }
      const toast: ToastPayload = { message, kind: "info" };
      this.deliver(this.clientFor(n.to), S2C.TOAST, toast);
    }

    // 5. Room updates
    for (const roomKey of e.rooms) {
      for (const occupant of this.roomOccupants(roomKey)) {
        this.sendRoomCall(occupant.sessionId);
      }
    }
  }

  private handleCallInvite(client: Client, payload: CallInviteC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const to = payload?.to;
    const kind = payload?.kind;
    if (typeof to !== "string" || (kind !== "audio" && kind !== "video")) return;

    const me = this.players.get(client.sessionId);
    const them = this.players.get(to);
    if (!me || me.isNpc || !them || them.isNpc) return;

    this.applyCallEffect(container.calls.invite(client.sessionId, to, kind));
  }

  private handleCallAnswer(client: Client, payload: CallAnswerC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const callId = payload?.callId;
    const answer = payload?.answer;
    if (typeof callId !== "string" || !answer) return;
    if (answer !== "accept" && answer !== "reject" && answer !== "switch" && answer !== "merge") return;

    const me = this.players.get(client.sessionId);
    if (!me || me.isNpc) return;

    this.applyCallEffect(container.calls.answer(client.sessionId, callId, answer));
  }

  private handleCallJoin(client: Client, payload: CallJoinC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client)) return;
    const callId = payload?.callId;
    if (typeof callId !== "string") return;

    const me = this.players.get(client.sessionId);
    if (!me || me.isNpc) return;

    const call = container.calls.get(callId);
    if (!call || !call.roomKey) return;
    const myRoom = this.playerRoom.get(client.sessionId);
    if (myRoom !== call.roomKey) return;

    this.applyCallEffect(container.calls.join(client.sessionId, callId));
  }

  private handleCallStartRoom(client: Client, payload: CallStartRoomC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client)) return;
    const roomName = payload?.roomName;
    const kind = payload?.kind;
    if (typeof roomName !== "string" || (kind !== "audio" && kind !== "video")) return;

    const me = this.players.get(client.sessionId);
    if (!me || me.isNpc) return;

    const key = this.playerRoom.get(client.sessionId);
    if (!key) return;
    const [, keyRoom] = key.split("\u0000");
    if (keyRoom !== roomName) return;

    const occupants = this.roomOccupants(key).map((o) => o.sessionId);
    this.applyCallEffect(container.calls.startRoomCall(client.sessionId, key, kind, occupants));
  }

  private handleCallLeave(client: Client, payload: CallLeaveC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const callId = payload?.callId;
    if (typeof callId !== "string") return;

    const me = this.players.get(client.sessionId);
    if (!me || me.isNpc) return;

    this.applyCallEffect(container.calls.leave(client.sessionId, callId));
  }

  private handleRtcSignal(client: Client, payload: RtcSignalC2S): void {
    if (!this.allow(this.rtcBuckets, client)) return;
    if (payload?.data === undefined || typeof payload?.to !== "string") return;
    if (!container.calls.sharesCall(client.sessionId, payload.to)) return;

    const peer = this.clientFor(payload.to);
    if (!peer) return;
    const out: RtcSignalS2C = { from: client.sessionId, data: payload.data };
    peer.send(S2C.RTC_SIGNAL, out);
  }
  // -------------------------------------------------------------------------
  // Per-department collaborative whiteboards.
  //
  // `board` is a Department name. Boards are DEPARTMENT-scoped (a team spans
  // floors), not floor-scoped: strokes go to everyone currently VIEWING that
  // board. The server stores strokes (WhiteboardService) so a late opener gets
  // the full board. PRIVACY: only the drawing is kept — never who drew what.
  // -------------------------------------------------------------------------

  /** Subscriber set for a board (created on first open). */
  private wbSubscribers(board: string): Set<string> {
    let set = this.wbSubs.get(board);
    if (!set) {
      set = new Set();
      this.wbSubs.set(board, set);
    }
    return set;
  }

  /** Send to every HUMAN client currently viewing `board` except `exceptId`. */
  private broadcastToBoard(board: string, exceptId: string | null, type: string, message: unknown): void {
    const subs = this.wbSubs.get(board);
    if (!subs) return;
    for (const c of this.clients) {
      if (this.clientFor(c.sessionId) !== c) continue;
      if (c.sessionId === exceptId) continue;
      if (subs.has(c.sessionId)) c.send(type, message);
    }
  }

  private handleWhiteboardOpen(client: Client, payload: WhiteboardOpenC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client)) return;
    const board = payload?.board;
    if (!WB_DEPARTMENTS.has(board)) return;
    const snap = this.players.get(client.sessionId);
    if (!snap || snap.isNpc) return;
    this.wbSubscribers(board).add(client.sessionId);

    const elements = container.whiteboard.elements(board);
    const CHUNK_SIZE = 400; // Elements per chunk, safe for WebSocket limit
    const totalChunks = Math.ceil(elements.length / CHUNK_SIZE) || 1;

    for (let i = 0; i < totalChunks; i++) {
      const chunk: WhiteboardStateChunkS2C = {
        board,
        chunkIndex: i,
        totalChunks,
        elements: elements.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE),
      };
      client.send(S2C.WHITEBOARD_STATE_CHUNK, chunk);
    }
  }

  private handleWhiteboardClose(client: Client, payload: WhiteboardCloseC2S): void {
    if (this.clientFor(client.sessionId) !== client) return;
    const board = payload?.board;
    if (typeof board !== "string") return;
    this.wbSubs.get(board)?.delete(client.sessionId);
  }

  private handleWhiteboardUpdate(client: Client, payload: WhiteboardUpdateC2S): void {
    if (!this.allow(this.wbBuckets, client)) return;
    const board = payload?.board;
    if (!WB_DEPARTMENTS.has(board)) return;
    const snap = this.players.get(client.sessionId);
    if (!snap || snap.isNpc) return;
    // Must be a viewer of the board to edit it (open it first).
    if (!this.wbSubs.get(board)?.has(client.sessionId)) return;
    const elements = sanitizeElements(payload?.elements);
    if (elements.length === 0) return;
    // Merge by version; only rebroadcast what actually changed (drops echoes).
    const applied = container.whiteboard.applyElements(board, elements);
    if (applied.length === 0) return;
    const out: WhiteboardUpdateS2C = { board, elements: applied };
    this.broadcastToBoard(board, client.sessionId, S2C.WHITEBOARD_UPDATE, out);
  }

  private handleWhiteboardClear(client: Client, payload: WhiteboardClearC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const board = payload?.board;
    if (!WB_DEPARTMENTS.has(board)) return;
    const snap = this.players.get(client.sessionId);
    if (!snap || snap.isNpc) return;
    if (!this.wbSubs.get(board)?.has(client.sessionId)) return;
    container.whiteboard.clear(board);
    const out: WhiteboardClearS2C = { board };
    // Include the sender so every viewer (incl. the clearer's other tabs) resets.
    this.broadcastToBoard(board, null, S2C.WHITEBOARD_CLEAR, out);
  }

  // -------------------------------------------------------------------------
  // Lounge Games logic
  // -------------------------------------------------------------------------

  private handleJoinGame(client: Client, payload: { gameId: string; mode?: "ai" | "group" }): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client)) return;
    const gameId = payload?.gameId;
    if (typeof gameId !== "string") return;
    const game = this.games.get(gameId);
    if (!game) return;

    const snap = this.players.get(client.sessionId);
    if (!snap) return;

    // A player already at THIS pool table as a human seat that is already full +
    // playing => extra joiners become spectators (no seat). They simply receive
    // the broadcast GAME_UPDATE like everyone else; nothing to do here.
    // Check if player is already in this game or another game
    for (const g of this.games.values()) {
      if (g.player1?.sessionId === client.sessionId || g.player2?.sessionId === client.sessionId) {
        return; // already in a game
      }
    }

    const gamePlayer: GamePlayer = {
      sessionId: client.sessionId,
      name: snap.name,
      avatarId: snap.avatarId,
    };

    if (game.type === "pool") {
      this.handleJoinPool(client, game, gamePlayer, payload?.mode);
      return;
    }

    if (!game.player1) {
      game.player1 = gamePlayer;
      game.status = "waiting";
    } else if (!game.player2) {
      game.player2 = gamePlayer;
      game.status = "playing";
      this.resetGameState(game);
    } else {
      return; // game is full
    }

    // Lock player's walking: set presence to FOCUS
    container.presence.activity(client.sessionId, Date.now());
    container.presence.setManual(client.sessionId, "FOCUS");
    container.presence.tick(Date.now());

    this.broadcast(S2C.GAME_UPDATE, { game });
  }

  /**
   * Pool join. Supports SOLO vs AI ("ai") and GROUP (two humans, then spectators).
   *   - Seat 1 empty: take it. If mode is "ai", seat 2 becomes the server AI and
   *     play starts immediately; otherwise wait for a second human.
   *   - Seat 1 a human, seat 2 empty, NOT vs-AI: take seat 2, play starts.
   *   - Both seats taken (or vs-AI in progress): spectator — no seat.
   * The AI never occupies a real client, so only humans get FOCUS presence.
   */
  private handleJoinPool(
    client: Client,
    game: ActiveGame,
    gamePlayer: GamePlayer,
    mode: "ai" | "group" | undefined,
  ): void {
    const result = joinPool(game, gamePlayer, mode);
    this.applyPoolLifecycle(game, result);
    // player1 always breaks, so the AI never needs scheduling at join time.
  }

  /** Apply a framework-free pool lifecycle decision: presence locks + broadcast. */
  private applyPoolLifecycle(game: ActiveGame, result: PoolLifecycleResult): void {
    for (const sid of result.lock) this.lockForGame(sid);
    for (const sid of result.unlock) {
      container.presence.setManual(sid, "AVAILABLE");
      container.presence.tick(Date.now());
    }
    if (result.spectator) {
      const c = this.clientFor(result.spectator);
      if (c) c.send(S2C.GAME_UPDATE, { game });
    }
    if (result.unlock.length) this.notifyGameDeparture(game);
    else if (result.broadcast) this.broadcast(S2C.GAME_UPDATE, { game });
  }

  /** Set a human to FOCUS for the duration of a game (locks ambient walking UI). */
  private lockForGame(sessionId: string): void {
    container.presence.activity(sessionId, Date.now());
    container.presence.setManual(sessionId, "FOCUS");
    container.presence.tick(Date.now());
  }

  private resetGameState(game: ActiveGame): void {
    game.winnerSessionId = null;
    if (game.type === "ping-pong") {
      game.score1 = 0;
      game.score2 = 0;
      this.pongSim = freshPongSim(makePrng(this.pongSeed++), 1);
      game.state = this.projectPong(this.pongSim);
      this.pongLastMs = Date.now();
      this.pongSinceBroadcastMs = 0;
      if (!this.pongInterval) {
        this.pongInterval = this.clock.setInterval(() => this.tickPong(), 16);
      }
    } else if (game.type === "tic-tac-toe") {
      game.state = {
        board: Array(9).fill(""),
        turn: game.player1!.sessionId,
      } as TicTacToeState;
    } else if (game.type === "connect-four") {
      game.state = {
        board: Array(6).fill(null).map(() => Array(7).fill("")),
        turn: game.player1!.sessionId,
      } as ConnectFourState;
    } else if (game.type === "pool") {
      game.score1 = 0;
      game.score2 = 0;
      // Player 1 always breaks.
      game.state = freshPoolState(game.player1!.sessionId);
    }
  }

  private handleLeaveGame(client: Client, payload: { gameId: string }): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const gameId = payload?.gameId;
    if (typeof gameId !== "string") return;
    const game = this.games.get(gameId);
    if (!game) return;
    this.leaveGame(game, client.sessionId);
  }

  /** Only departures take the per-peer path. Keep high-rate ticks batched. */
  private notifyGameDeparture(game: ActiveGame): void {
    for (const client of this.sessionClients.values()) {
      if (this.welcomed.has(client.sessionId) && this.owns(client)) {
        this.deliver(client, S2C.GAME_UPDATE, { game });
      }
    }
  }

  private leaveGame(game: ActiveGame, sessionId: string): void {
    // Pool has its own lifecycle (AI seat + forfeit + AI timer cleanup).
    if (game.type === "pool") {
      this.leavePool(game, sessionId);
      return;
    }

    let removed = false;
    if (game.player1?.sessionId === sessionId) {
      game.player1 = null;
      removed = true;
    } else if (game.player2?.sessionId === sessionId) {
      game.player2 = null;
      removed = true;
    }

    if (removed) {
      container.presence.setManual(sessionId, "AVAILABLE");
      container.presence.tick(Date.now());

      if (game.status === "playing") {
        if (game.player1) {
          game.status = "waiting";
        } else if (game.player2) {
          game.status = "waiting";
        } else {
          game.status = "idle";
        }
      } else if (game.status === "waiting" || game.status === "gameover") {
        if (!game.player1 && !game.player2) {
          game.status = "idle";
        } else {
          game.status = "waiting";
        }
      }

      // If no active ping-pong game is running, stop interval
      let anyPongRunning = false;
      for (const g of this.games.values()) {
        if (g.type === "ping-pong" && g.status === "playing") {
          anyPongRunning = true;
        }
      }
      if (!anyPongRunning && this.pongInterval) {
        this.pongInterval.clear();
        this.pongInterval = undefined;
        this.pongSim = null;
      }

      this.notifyGameDeparture(game);
    }
  }

  private projectPong(sim: PongSim): PongState {
    return {
      ballX: Math.round(sim.ballX * 100) / 100,
      ballY: Math.round(sim.ballY * 100) / 100,
      paddle1Y: Math.round(sim.paddle1Y * 100) / 100,
      paddle2Y: Math.round(sim.paddle2Y * 100) / 100,
      ballVelX: Math.round(sim.velX * 100) / 100,
      ballVelY: Math.round(sim.velY * 100) / 100,
      serveIn: Math.round(sim.serveIn),
    };
  }

  private tickPong(): void {
    const game = this.games.get("lounge:ping-pong");
    if (!game || game.status !== "playing" || !this.pongSim) return;

    const now = Date.now();
    const dt = Math.min(now - this.pongLastMs, 100);
    this.pongLastMs = now;

    const { scored } = stepPong(
      this.pongSim,
      this.paddle1Dir as -1 | 0 | 1,
      this.paddle2Dir as -1 | 0 | 1,
      dt,
      makePrng(this.pongSeed++),
    );

    if (scored === 1) {
      game.score1++;
    } else if (scored === 2) {
      game.score2++;
    }

    if (game.score1 >= PONG_WIN_SCORE) {
      game.winnerSessionId = game.player1!.sessionId;
      game.status = "gameover";
      if (this.pongInterval) {
        this.pongInterval.clear();
        this.pongInterval = undefined;
      }
      game.state = this.projectPong(this.pongSim);
      this.pongSim = null;
      this.broadcast(S2C.GAME_UPDATE, { game });
      return;
    } else if (game.score2 >= PONG_WIN_SCORE) {
      game.winnerSessionId = game.player2!.sessionId;
      game.status = "gameover";
      if (this.pongInterval) {
        this.pongInterval.clear();
        this.pongInterval = undefined;
      }
      game.state = this.projectPong(this.pongSim);
      this.pongSim = null;
      this.broadcast(S2C.GAME_UPDATE, { game });
      return;
    }

    this.pongSinceBroadcastMs += dt;
    if (this.pongSinceBroadcastMs >= 32 || scored !== null) {
      this.pongSinceBroadcastMs = 0;
      game.state = this.projectPong(this.pongSim);
      this.broadcast(S2C.GAME_UPDATE, { game });
    }
  }

  private handleGameInput(client: Client, payload: { gameId: string, input: any }): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const gameId = payload?.gameId;
    if (typeof gameId !== "string") return;
    const game = this.games.get(gameId);
    if (!game) return;

    const input = payload?.input;
    if (!input) return;

    // Rematch / "Play again": valid AFTER a pool game is over. Handled before the
    // "must be playing" gate so a finished table is never left locked. A seated
    // player resets the rack with the SAME seats and re-breaks.
    if (game.type === "pool" && input.rematch === true) {
      this.handlePoolRematch(client.sessionId, game);
      return;
    }

    if (game.status !== "playing") return;

    if (game.type === "pool") {
      this.handlePoolShot(client.sessionId, game, input);
      return;
    }

    if (game.type === "ping-pong") {
      const isPlayer1 = game.player1?.sessionId === client.sessionId;
      const isPlayer2 = game.player2?.sessionId === client.sessionId;
      if (!isPlayer1 && !isPlayer2) return;

      const dir = input.dir; // "up" | "down" | "stop"
      const val = dir === "up" ? -1 : dir === "down" ? 1 : 0;
      if (isPlayer1) {
        this.paddle1Dir = val;
      } else {
        this.paddle2Dir = val;
      }
    } else if (game.type === "tic-tac-toe") {
      const state = game.state as TicTacToeState;
      if (state.turn !== client.sessionId) return;

      const cellIndex = input.cellIndex;
      if (typeof cellIndex !== "number" || cellIndex < 0 || cellIndex > 8) return;
      if (state.board[cellIndex] !== "") return;

      const symbol = client.sessionId === game.player1!.sessionId ? "X" : "O";
      state.board[cellIndex] = symbol;

      if (this.checkTicTacToeWin(state.board, symbol)) {
        game.winnerSessionId = client.sessionId;
        // Credit the winner so the scoreboard / "Final Score" reflect the round
        // (mirrors ping-pong, which already increments score1/score2).
        if (client.sessionId === game.player1!.sessionId) game.score1++;
        else game.score2++;
        game.status = "gameover";
      } else if (state.board.every((c) => c !== "")) {
        game.winnerSessionId = null; // draw
        game.status = "gameover";
      } else {
        state.turn = client.sessionId === game.player1!.sessionId ? game.player2!.sessionId : game.player1!.sessionId;
      }

      this.broadcast(S2C.GAME_UPDATE, { game });
    } else if (game.type === "connect-four") {
      const state = game.state as ConnectFourState;
      if (state.turn !== client.sessionId) return;

      const colIndex = input.colIndex;
      if (typeof colIndex !== "number" || colIndex < 0 || colIndex > 6) return;

      let droppedRow = -1;
      for (let r = 5; r >= 0; r--) {
        if (state.board[r][colIndex] === "") {
          droppedRow = r;
          break;
        }
      }
      if (droppedRow === -1) return;

      const token = client.sessionId === game.player1!.sessionId ? "R" : "Y";
      state.board[droppedRow][colIndex] = token;

      if (this.checkConnectFourWin(state.board, token)) {
        game.winnerSessionId = client.sessionId;
        // Credit the winner so the scoreboard / "Final Score" reflect the round
        // (mirrors ping-pong, which already increments score1/score2).
        if (client.sessionId === game.player1!.sessionId) game.score1++;
        else game.score2++;
        game.status = "gameover";
      } else if (state.board.every((row) => row.every((c) => c !== ""))) {
        game.winnerSessionId = null; // draw
        game.status = "gameover";
      } else {
        state.turn = client.sessionId === game.player1!.sessionId ? game.player2!.sessionId : game.player1!.sessionId;
      }

      this.broadcast(S2C.GAME_UPDATE, { game });
    }
  }

  // -------------------------------------------------------------------------
  // 8-Ball Pool (server-authoritative; framework-free engine in games/pool/**).
  // -------------------------------------------------------------------------

  /**
   * Validate a human shot, simulate it deterministically, apply 8-ball rules,
   * broadcast the resulting animation state, then advance the turn (and schedule
   * the AI's reply in solo mode). Spectators are simply ignored as shooters.
   */
  private handlePoolShot(sessionId: string, game: ActiveGame, input: unknown): void {
    const state = game.state as PoolState | null;
    if (!state || state.animating) return; // mid-shot: drop input

    // Only the player whose turn it is may shoot. The AI shoots via its timer.
    if (state.currentTurn !== sessionId) return;
    // The shooter must occupy a real seat (not a spectator).
    if (game.player1?.sessionId !== sessionId && game.player2?.sessionId !== sessionId) return;

    const shot = this.parsePoolShot(input);
    if (!shot) return;

    this.applyPoolShot(game, sessionId, shot);
  }

  private parsePoolShot(input: unknown): PoolShotInput | null {
    if (!input || typeof input !== "object") return null;
    const i = input as Record<string, unknown>;
    const angleRad = i.angleRad;
    const power = i.power;
    if (typeof angleRad !== "number" || !Number.isFinite(angleRad)) return null;
    if (typeof power !== "number" || !Number.isFinite(power)) return null;
    const shot: PoolShotInput = {
      angleRad,
      power: Math.max(0, Math.min(1, power)),
    };
    if (typeof i.cueX === "number" && Number.isFinite(i.cueX)) shot.cueX = i.cueX;
    if (typeof i.cueY === "number" && Number.isFinite(i.cueY)) shot.cueY = i.cueY;
    return shot;
  }

  /**
   * Core shot pipeline shared by humans + AI. Simulates to rest, applies rules,
   * sets winner/score, broadcasts the animation, and schedules the AI if it is
   * the AI's turn next.
   */
  private applyPoolShot(game: ActiveGame, shooter: string, shot: PoolShotInput): void {
    const state = game.state as PoolState;
    const p1 = game.player1!.sessionId;
    const p2 = game.player2!.sessionId;
    const opponent = shooter === p1 ? p2 : p1;

    // Honor ball-in-hand re-spot before the shot (clamped on the client; we trust
    // only finite numbers inside the playfield-ish range — physics clamps anyway).
    const balls = state.balls.map((b) => ({ ...b }));
    if (state.ballInHand && typeof shot.cueX === "number" && typeof shot.cueY === "number") {
      const cue = balls.find((b) => b.id === 0);
      if (cue) {
        cue.pocketed = false;
        cue.x = shot.cueX;
        cue.y = shot.cueY;
        cue.vx = 0;
        cue.vy = 0;
      }
    } else if (state.ballInHand) {
      // Ball-in-hand but no placement given: re-spot a pocketed cue to the head spot.
      const cue = balls.find((b) => b.id === 0);
      if (cue && cue.pocketed) {
        cue.pocketed = false;
        cue.x = 50; // POOL_TABLE_W * 0.25
        cue.y = 50; // POOL_TABLE_H / 2
        cue.vx = 0;
        cue.vy = 0;
      }
    }

    const sim = applyShot(balls, shot.angleRad, shot.power);
    const result = resolveShot({ ...state, balls }, shooter, opponent, sim);

    const next = result.state;
    next.trajectory = sim.trajectory;
    game.state = next;

    if (result.winnerSessionId !== undefined) {
      game.winnerSessionId = result.winnerSessionId; // may be "AI"
      game.status = "gameover";
      // Cancel any pending AI timer for this game.
      const t = this.poolAiTimers.get(game.id);
      if (t) {
        t.clear();
        this.poolAiTimers.delete(game.id);
      }
      this.broadcast(S2C.GAME_UPDATE, { game });
      return;
    }

    this.broadcast(S2C.GAME_UPDATE, { game });

    // Solo vs AI: if it is now the AI's turn, schedule the AI's reply after a
    // short delay so the client can animate the human's shot first.
    if (game.vsAi && next.currentTurn === POOL_AI_SESSION_ID && game.status === "playing") {
      this.scheduleAiPoolTurn(game);
    }
  }

  /**
   * A player leaves/forfeits a pool game. Frees their seat, releases FOCUS, and:
   *   - cancels any pending AI timer for this game,
   *   - if a game was in progress with two seats, the remaining HUMAN seat wins
   *     by forfeit (vs-AI leaves simply end the game, no winner),
   *   - resets the table to idle once empty so the station frees up.
   */
  private leavePool(game: ActiveGame, sessionId: string): void {
    // Cancel a pending AI shot for this table before mutating seats.
    const timer = this.poolAiTimers.get(game.id);
    if (timer) {
      timer.clear();
      this.poolAiTimers.delete(game.id);
    }

    const result = leavePool(game, sessionId);
    this.applyPoolLifecycle(game, result);
  }

  /**
   * Rematch / "Play again". Valid only when the pool game is OVER and the
   * requester occupies a real seat (spectators and the AI cannot trigger it). The
   * SAME seats are kept (human-vs-AI or the two humans), the rack is reset, player1
   * re-breaks, status returns to "playing", and a fresh GAME_UPDATE is broadcast.
   * The table is never left in a terminal/locked state.
   */
  private handlePoolRematch(sessionId: string, game: ActiveGame): void {
    if (game.type !== "pool") return;

    // Cancel any stale AI timer before (potentially) re-racking.
    const t = this.poolAiTimers.get(game.id);
    if (t) {
      t.clear();
      this.poolAiTimers.delete(game.id);
    }

    const result = rematchPool(game, sessionId);
    if (!result.broadcast) return; // not allowed (not over / not seated / no opponent)
    this.applyPoolLifecycle(game, result);

    // If (somehow) the AI is to break, schedule it. With player1 always breaking
    // and the AI in seat 2, this is a no-op in practice.
    const st = game.state as PoolState | null;
    if (game.vsAi && st && st.currentTurn === POOL_AI_SESSION_ID) {
      this.scheduleAiPoolTurn(game);
    }
  }

  /** Schedule the AI's pool shot after a brief, animation-friendly delay. */
  private scheduleAiPoolTurn(game: ActiveGame): void {
    const existing = this.poolAiTimers.get(game.id);
    if (existing) existing.clear();
    const timer = this.clock.setTimeout(() => {
      this.poolAiTimers.delete(game.id);
      const g = this.games.get(game.id);
      if (!g || g.type !== "pool" || g.status !== "playing") return;
      if (!g.vsAi) return;
      const st = g.state as PoolState | null;
      if (!st || st.currentTurn !== POOL_AI_SESSION_ID) return;

      // Deterministic per-shot PRNG seed (advances each AI shot).
      const seed = (this.poolSeedCounter = (this.poolSeedCounter + 0x9e3779b1) | 0);
      const shot = pickShot(st, POOL_AI_SESSION_ID, this.poolAiDifficulty, makePrng(seed));
      this.applyPoolShot(g, POOL_AI_SESSION_ID, shot);
    }, 1400);
    this.poolAiTimers.set(game.id, timer);
  }

  private checkTicTacToeWin(board: string[], symbol: string): boolean {
    const lines = [
      [0, 1, 2], [3, 4, 5], [6, 7, 8],
      [0, 3, 6], [1, 4, 7], [2, 5, 8],
      [0, 4, 8], [2, 4, 6]
    ];
    return lines.some((line) => line.every((idx) => board[idx] === symbol));
  }

  private checkConnectFourWin(board: string[][], token: string): boolean {
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 4; c++) {
        if (board[r][c] === token && board[r][c+1] === token && board[r][c+2] === token && board[r][c+3] === token) return true;
      }
    }
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 7; c++) {
        if (board[r][c] === token && board[r+1][c] === token && board[r+2][c] === token && board[r+3][c] === token) return true;
      }
    }
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 4; c++) {
        if (board[r][c] === token && board[r+1][c+1] === token && board[r+2][c+2] === token && board[r+3][c+3] === token) return true;
      }
    }
    for (let r = 3; r < 6; r++) {
      for (let c = 0; c < 4; c++) {
        if (board[r][c] === token && board[r-1][c+1] === token && board[r-2][c+2] === token && board[r-3][c+3] === token) return true;
      }
    }
    return false;
  }
}

function manhattan(ax: number, ay: number, bx: number, by: number): number {
  return Math.abs(ax - bx) + Math.abs(ay - by);
}

function isValidDir(dir: unknown): dir is Direction {
  return dir === "up" || dir === "down" || dir === "left" || dir === "right";
}

/**
 * Validate an inbound batch of Excalidraw elements before merging/broadcasting.
 * We treat each element as opaque JSON but REQUIRE the reconcile keys (string
 * id, finite numeric version) and bound the batch + per-element size so a
 * malicious client cannot inject huge payloads. Malformed elements are dropped
 * individually; the surviving ones are returned.
 */
function sanitizeElements(raw: unknown): WhiteboardElement[] {
  if (!Array.isArray(raw)) return [];
  const out: WhiteboardElement[] = [];
  for (const item of raw.slice(0, WB_MAX_ELEMENTS_PER_MSG)) {
    if (!item || typeof item !== "object") continue;
    const el = item as Partial<WhiteboardElement>;
    if (typeof el.id !== "string" || el.id.length === 0 || el.id.length > 64) continue;
    if (typeof el.version !== "number" || !Number.isFinite(el.version)) continue;
    let size = 0;
    try {
      size = JSON.stringify(item).length;
    } catch {
      continue; // not serializable (circular / BigInt) — reject
    }
    if (size > WB_MAX_ELEMENT_BYTES) continue;
    out.push(item as WhiteboardElement);
  }
  return out;
}

const EMOTE_SET: ReadonlySet<string> = new Set(EMOTES);

/** True only for a known emote token. Pure helper (exported for tests). */
export function isValidEmote(emote: unknown): emote is Emote {
  return typeof emote === "string" && EMOTE_SET.has(emote);
}
