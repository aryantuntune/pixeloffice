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

import { ClientState, Clock, ErrorCode, Room, ServerError, type Client, type Presence } from "colyseus";
import type { Arrival, Occupancy } from "../maps/arrival.service";
import { acceptsLayoutClient } from "../maps/layout-protocol";
import { canCommitStep, matchesView, validStep } from "../maps/movement";
import {
  C2S, OFFICE_SESSION_EXPIRED_CLOSE_CODE, OFFICE_UPDATE_REQUIRED_JOIN_CODE,
  EMOTES,
  S2C,
  DEPARTMENTS,
  portalAt,
  PresenceState, changeForWire, playerForWire,
  type Department,
  type UpdateProfilePayload,
  type ProfileSaveResultPayload,
  type PlayerUpdatedPayload,
  type ChatBroadcastPayload,
  type ChatPayload,
  type Direction,
  type Emote,
  type EmoteBroadcastPayload,
  type EmotePayload,
  type JoinEventPayload,
  type JoinedEventsPayload,
  type JoinGamePayload,
  type GameInputPayload,
  type JoinMeetingPayload,
  type JoinOptions,
  type MeetingInfo,
  type MeetingEndedPayload,
  type MeetingSeatPayload,
  type MeetingUpdatedPayload,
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
  type CallCommand,
  type CallPage,
  type CallInviteC2S,
  type CallAnswerC2S,
  type CallJoinC2S,
  type CallStartRoomC2S,
  type CallLeaveC2S,
  type CallRingS2C,
  type CallOffersC2S,
  type CallOffersS2C,
  type CallStateS2C,
  type CallEndedS2C,
  type RoomCallS2C,
  type CallParticipantInfo,
  type RtcSignalC2S,
  type WhiteboardOpenC2S,
  type WhiteboardConfirmC2S,
  type WhiteboardCloseC2S,
  type WhiteboardUpdateC2S,
  type WhiteboardClearC2S,
  type WhiteboardRejectedS2C,
  BOARD_LIMITS, boardId,
  areaAt, playableStation,
  type SocialEvent,
  type ToastPayload,
  type WelcomePayload,
  POOL_AI_SESSION_ID,
  type GamePlayer,
} from "@pixeloffice/shared";
import type { TableChange } from "../games/paired-tables";
import type { CallEffect, CallSession } from "../calls/call.service";
import type { PoolUpdate } from "../games/pool/pool-matches";
import type { AuthenticatedUser } from "../auth/auth-provider";
import { profileChanges } from "../profiles/profile.service";
import type { DisplayProfile } from "../repositories/user.repository";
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
// Reconciliation is a bounded, read-only operation. Ordinary action bursts
// must not strand the next page on the old generation.
const CALL_OFFER_READ_RATE = 3;
const CONTROL_RATE = 48; // paddle and board input, independent of Leave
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
const WB_DEPARTMENTS: ReadonlySet<string> = new Set(DEPARTMENTS);
function knownBoard(board: string): board is Department { return WB_DEPARTMENTS.has(board); }

function indexPublication({ building, revision }: PublishedLayout) {
  return { ...indexFloors(building), revision };
}

/** Colyseus advances its delayed queue once per frame. In Node the default
 * clock takes signed wall-time deltas, even for a zero-delay welcome. */
class OfficeClock extends Clock {
  constructor(original: Clock, elapsedNow: () => number) {
    super();
    this.now = elapsedNow;
    this.start(); // Rebase the initial sample before scheduling anything.

    // Room installs per-instance error wrappers when onUncaughtException
    // exists. They schedule through room.clock, including after replacement.
    if (Object.hasOwn(original, "setTimeout")) this.setTimeout = original.setTimeout;
    if (Object.hasOwn(original, "setInterval")) this.setInterval = original.setInterval;
    original.clear();
    original.stop();
  }
}

export class OfficeRoom extends Room {
  maxClients = 120;

  constructor(presence?: Presence, private readonly elapsedNow = () => performance.now()) {
    super(presence);
    this.clock = new OfficeClock(this.clock, elapsedNow);
  }

  private layout = indexPublication(container.layouts.active);
  private get building() { return this.layout.building; }
  private get floors() { return this.layout.floors; }
  private get groundFloorId() { return this.layout.groundFloorId; }
  private get mainOfficeFloorId() { return this.layout.mainOfficeFloorId; }
  /** Per-floor ambient NPC engines (each seeded from that floor's geometry). */
  private npcByFloor = new Map<string, NpcService>();
  private detachLayout?: () => void;
  private detachLiveRoom?: () => void;
  /** Only notify sockets that already received a baseline roster. */
  private readonly welcomed = new Set<string>();
  private readonly deferredWelcomes = new Set<Client>();
  /** Event IDs resolve to one floor for the lifetime of this layout. */
  private readonly eventFloor = new Map<string, string>();
  /** Live snapshots keyed by sessionId. The room is the source of truth. */
  private readonly players = new Map<string, PlayerSnapshot>();
  /** Current advertised human walking animation, not an activity record. */
  private readonly walking = new Set<string>();
  /** Server-only owner and authentication mode for each live socket. */
  private readonly sessionUser = new Map<string, {
    userId: string;
    anonymousDev: boolean;
    canManageOffice?: boolean;
    accountIdEligible?: boolean;
    expiresAt?: number;
    meetingUpdates?: boolean;
    windowWeave?: boolean;
    placedGames?: boolean;
  }>();
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private sweepingExpiry = false;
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
  private readonly controlBuckets = new Map<string, TokenBucket>();
  private readonly actionBuckets = new Map<string, TokenBucket>();
  /** Per-session WebRTC signaling bucket (bursty ICE; created on join). */
  private readonly rtcBuckets = new Map<string, TokenBucket>();
  private readonly callSequence = new WeakMap<Client, number>();
  private readonly offerReadBuckets = new Map<string, TokenBucket>();
  /** Per-session whiteboard-stroke bucket (created on join). */
  private readonly wbBuckets = new Map<string, TokenBucket>();
  private readonly wbOpens = new Map<string, TokenBucket>();
  private readonly wbNotices = new Map<string, TokenBucket>();
  /** sessionId -> `${floorId}\0${areaName}` of the MEETING_ROOM they stand in, or null. */
  private readonly playerRoom = new Map<string, string | null>();
  private readonly calls = container.calls.createRoom(id =>
    this.welcomed.has(id) && !!this.clientFor(id) && !this.players.get(id)?.isNpc);
  private detachCalls?: () => void;

  private readonly tables = container.tableGames.create();
  private pongInterval?: { clear(): void };
  private readonly pools = container.poolGames.create(
    run => this.clock.setTimeout(run, 1400), update => this.applyPoolUpdate(update),
  );

  // Bound service-listener handlers, retained so onDispose can remove EXACTLY
  // the listeners this instance added to the shared singleton emitters (a 2nd
  // room must not leave stale closures behind that cross-broadcast).
  private onPresenceChange?: (c: { sessionId: string; state: PresenceState; source: PresenceSource }) => void;
  private onMeetingStarted?: (e: { sessionId: string; meeting: MeetingInfo }) => void;
  private onMeetingUpdated?: (e: { sessionId: string; display: Readonly<MeetingUpdatedPayload> }) => void;
  private onMeetingEnded?: (e: MeetingEndedPayload & { sessionId: string }) => void;
  private onEventCreated?: (event: SocialEvent) => void;
  private onEventUpdated?: (event: SocialEvent, changedSessionId: string) => void;
  private onEventEnded?: (eventId: string, formerMembers: readonly string[]) => void;

  onCreate(): void {
    if (!container.layouts.admitting || !container.admissionAllowed()) throw this.unavailableJoin();
    this.autoDispose = false;

    try {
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

      this.wireServiceListeners();
      this.registerMessageHandlers();

      // The room is the ONLY clock reader. Services get `now` from here.
      this.clock.setInterval(() => {
        const now = Date.now();
        this.expireSessions(now);
        this.applyCallEffect(this.calls.expire(now));
        container.mockCalendar.expire(now);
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
      // Keep call destinations separate from the administrative directory.
      // Register the initialized room last so either failure unwinds both.
      this.detachCalls = container.calls.register(this.calls);
      this.detachLiveRoom = container.registry.register(this);
    } catch (error) {
      // No partially initialized room can contribute to the directory.
      try { this.onDispose(); }
      catch { diagnostic("realtime.unavailable"); }
      this.clock.clear();
      throw error;
    }
  }

  /** Read every dependency at the last synchronous preflight, after any
   * pending storage locks. Layout coordination remains independent. */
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
      games: [...this.pools.occupied(), ...this.tables.occupied()]
        .map(g => this.layout.findStation(g.id) ?? g.type),
      boards: container.boards.dependencies(this),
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
        // The new baseline recreates everyone at the confirmed tile, idle.
        this.walking.clear();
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
        this.floorConsents.get(id)?.abandonLanding();
        const payload: BuildingUpdatedPayload = {
          activeBuildingId: building.id, building, floor: this.floorSnapshot(self, now),
        };
        if (!this.deliver(client, S2C.BUILDING_UPDATED, payload)) {
          // Expiry during the (potentially large) floor snapshot is normal
          // departure, not a failed layout publication.
          if (this.expired(id)) this.retireExpired(client);
          else if (this.clientFor(id) === client) failed = true;
        }
      } catch {
        // A real still-current failure is reported; an expired/departed
        // recipient cannot invalidate the newly published layout.
        if (this.expired(id)) this.retireExpired(client);
        else if (this.clientFor(id) === client) failed = true;
      }
    }
    // A room boundary can move even when every occupied tile stays valid.
    for (const id of this.welcomed) this.refreshRoom(id);
    if (failed) throw new Error("Layout delivery incomplete");
  }

  private floorSnapshot(self: PlayerSnapshot, now: number): FloorChangedPayload {
    const selfFloorId = self.floorId ?? this.groundFloorId;
    return {
      selfFloorId, x: self.x, y: self.y, dir: self.dir,
      players: this.othersOnFloor(self.sessionId, selfFloorId),
      ...this.eventSnapshot(self.sessionId, selfFloorId, now),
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
          this.broadcastToFloor(floorId, S2C.PRESENCE, changeForWire(payload));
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
      this.broadcastToFloor(snap.floorId ?? this.groundFloorId, S2C.PRESENCE, changeForWire(payload));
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
      this.deliver(client, S2C.MEETING_STARTED, { meeting, ...this.meetingDisplayKey(sessionId) });
    };
    presence.on("meeting-started", this.onMeetingStarted);

    this.onMeetingUpdated = ({ sessionId, display }) => {
      if (!this.sessionUser.get(sessionId)?.meetingUpdates ||
          presence.currentMeetingDisplay(sessionId) !== display) return;
      this.deliver(this.welcomedHuman(sessionId), S2C.MEETING_UPDATED, display);
    };
    presence.on("meeting-updated", this.onMeetingUpdated);

    this.onMeetingEnded = ({ sessionId, meetingId, unconfirmed }) => {
      const client = this.clientFor(sessionId);
      if (!client) return; // not our session
      // Losing a calendar snapshot revokes the offer, not an accepted seat.
      // Explicit Leave still needs that seat to return its owner home.
      if (!unconfirmed) this.meetingSlots.release(meetingId, sessionId);
      const ended: MeetingEndedPayload = { meetingId, ...(unconfirmed && { unconfirmed }) };
      this.deliver(client, S2C.MEETING_ENDED, ended);
    };
    presence.on("meeting-ended", this.onMeetingEnded);

    this.onEventCreated = (event: SocialEvent) => {
      const floorId = this.floorForEvent(event);
      if (!floorId) return;

      this.broadcastToFloor(floorId, S2C.EVENT_CREATED, { event });
      const toast: ToastPayload = {
        message: `${event.title} started — join in the ${event.areaName}!`,
        kind: "event",
        eventType: event.type,
      };
      this.broadcastToFloor(floorId, S2C.TOAST, toast);
    };
    events.on("created", this.onEventCreated);

    this.onEventUpdated = (event, changedSessionId) => {
      const floorId = this.floorForEvent(event);
      if (floorId) this.broadcastToFloor(floorId, S2C.EVENT_UPDATED, { event });
      this.refreshJoinedEvents(changedSessionId, Date.now(), floorId);
    };
    events.on("updated", this.onEventUpdated);

    this.onEventEnded = (eventId, formerMembers) => {
      const floorId = this.eventFloor.get(eventId);
      this.eventFloor.delete(eventId);
      if (floorId) this.broadcastToFloor(floorId, S2C.EVENT_ENDED, { eventId });
      const now = Date.now();
      for (const id of formerMembers) this.refreshJoinedEvents(id, now, floorId);
      // Presence recomputes on the next tick once participants are gone; force
      // an immediate resolve so leaving an event reflects instantly.
      container.presence.tick(now);
    };
    events.on("ended", this.onEventEnded);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  private expired(sessionId: string, now = Date.now()): boolean {
    const expiry = this.sessionUser.get(sessionId)?.expiresAt;
    return expiry !== undefined && expiry <= now;
  }

  private owns(client: Client): boolean {
    return !this.disposed && client.state !== ClientState.LEAVING &&
      this.sessionClients.get(client.sessionId) === client && !this.expired(client.sessionId);
  }

  private expiryError(): ServerError {
    return new ServerError(ErrorCode.AUTH_FAILED, "Your office session expired. Please sign in again.");
  }

  private checkDeadline(identity: AuthenticatedUser): void {
    const expires = identity.sessionExpiresAt;
    if (expires !== undefined && (!Number.isSafeInteger(expires) || expires <= Date.now())) throw this.expiryError();
  }

  /** One deadline timer per room. The periodic tick is a wall-clock backup,
   * including after system clock jumps or a paused layout publication. */
  private scheduleExpiry(): void {
    if (this.sweepingExpiry) return;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    if (this.disposed) return;
    let earliest = Infinity;
    for (const user of this.sessionUser.values()) {
      if (user.expiresAt !== undefined) earliest = Math.min(earliest, user.expiresAt);
    }
    if (!Number.isFinite(earliest)) return;
    // Node timers cannot represent a delay beyond the signed 32-bit range.
    this.expiryTimer = setTimeout(() => this.expireSessions(Date.now()),
      Math.min(2_147_483_647, Math.max(0, earliest - Date.now()))).unref();
  }

  private retireExpired(client: Client, now = Date.now()): void {
    // A delayed old message must never close a replacement socket.
    if (this.sessionClients.get(client.sessionId) !== client || !this.expired(client.sessionId, now)) return;
    // Retire local membership before transport callback or any peer notification.
    try { this.onLeave(client); }
    catch { diagnostic("realtime.unavailable"); }
    finally {
      try { client.leave(OFFICE_SESSION_EXPIRED_CLOSE_CODE); } catch { /* already disconnected */ }
    }
  }

  private expireSessions(now: number): void {
    if (this.disposed) return;
    this.sweepingExpiry = true;
    try {
      for (const client of this.sessionClients.values()) this.retireExpired(client, now);
    } finally {
      this.sweepingExpiry = false;
      this.scheduleExpiry();
    }
  }

  async onJoin(client: Client, options: unknown): Promise<void> {
    const id = client.sessionId;
    const cancelled = () => new ServerError(ErrorCode.MATCHMAKE_EXPIRED, "Session closed. Please reconnect.");
    if (this.disposed || this.sessionClients.has(id) || client.state === ClientState.LEAVING) {
      throw cancelled();
    }
    this.checkAdmission(options);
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
      this.checkDeadline(identity);
      this.checkAdmission(options);
      try {
        identity = await container.profiles.enter(identity);
      } catch {
        throw this.unavailableJoin();
      }
      if (!this.owns(client)) throw cancelled();
      this.checkDeadline(identity);
      // Recheck after the last await. A crossing or arrival must not enter
      // the gap between the occupancy read and durable installation.
      this.checkAdmission(options);
      try {
        if (this.registerPlayer(client, identity, options as Partial<JoinOptions> | null)) return;
      } catch (error) {
        if (error instanceof ServerError && error.code === ErrorCode.AUTH_FAILED) throw error;
        throw this.unavailableJoin();
      }
      throw new ServerError(ErrorCode.APPLICATION_ERROR, "The entrance floor is full or unavailable. Please try again.");
    } catch (error) {
      this.onLeave(client);
      throw error;
    }
  }

  private checkAdmission(options: unknown): void {
    const { layouts } = container;
    if (!layouts.admitting || !container.admissionAllowed()) throw this.unavailableJoin();
    if (!acceptsLayoutClient(layouts.publicationStoreId, options)) {
      throw new ServerError(OFFICE_UPDATE_REQUIRED_JOIN_CODE, "Please refresh the office to continue.");
    }
    if (layouts.paused) throw this.updatingOffice();
  }

  private updatingOffice(): ServerError {
    return new ServerError(ErrorCode.APPLICATION_ERROR, "The office layout is updating. Please try again.");
  }

  private unavailableJoin(): ServerError {
    diagnostic("realtime.unavailable");
    return new ServerError(ErrorCode.APPLICATION_ERROR, "Unable to join the office. Please try again.");
  }

  private registerPlayer(client: Client, identity: AuthenticatedUser, capabilities: Partial<JoinOptions> | null): boolean {
    // Resolve after the awaited adapters, against the currently active plan.
    const seat = container.arrivals.enter(this.building, identity.department, this.occupancy());
    if (!seat) return false;
    this.checkDeadline(identity);
    this.homeSeat.set(client.sessionId, seat);
    this.sessionUser.set(client.sessionId, {
      userId: identity.userId, anonymousDev: identity.anonymousDev === true,
      canManageOffice: identity.canManageOffice === true,
      accountIdEligible: identity.accountIdEligible,
      expiresAt: identity.sessionExpiresAt,
      meetingUpdates: capabilities?.meetingUpdates === true,
      windowWeave: capabilities?.windowWeave === true,
      placedGames: capabilities?.placedGames === true,
    });
    this.scheduleExpiry();

    // Per-session rate-limit buckets (drop floods rather than fan them out).
    const now = Date.now();
    this.moveBuckets.set(client.sessionId, new TokenBucket(MOVE_RATE, MOVE_WINDOW_MS, now));
    this.chatBuckets.set(client.sessionId, new TokenBucket(CHAT_RATE, CHAT_WINDOW_MS, now));
    this.controlBuckets.set(client.sessionId, new TokenBucket(CONTROL_RATE, 1000, now));
    this.actionBuckets.set(client.sessionId, new TokenBucket(ACTION_RATE, ACTION_WINDOW_MS, now));
    this.offerReadBuckets.set(client.sessionId, new TokenBucket(CALL_OFFER_READ_RATE, 1000, now));
    this.rtcBuckets.set(client.sessionId, new TokenBucket(RTC_SIGNAL_RATE, RTC_SIGNAL_WINDOW_MS, now));
    this.wbBuckets.set(client.sessionId, new TokenBucket(WB_RATE, WB_WINDOW_MS, now));
    this.wbOpens.set(client.sessionId, new TokenBucket(3, 5_000, now));
    this.wbNotices.set(client.sessionId, new TokenBucket(6, 1_000, now));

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

    // Do not announce an expired member or a new arrival if an operator
    // closed admission while registration was in progress.
    this.checkDeadline(identity);
    if (!container.admissionAllowed()) throw this.unavailableJoin();
    // Colyseus completes the matchmake/join response before the client wrapper
    // has a concrete Room instance to bind retained onMessage handlers to. Send
    // the first room messages on the next tick so the browser cannot miss the
    // bootstrap packet and get stuck after a successful websocket join.
    this.clock.setTimeout(() => this.sendWelcome(client), 0);

    // Tell everyone ELSE ON THIS FLOOR the player joined (carries presence).
    const joined: PlayerJoinedPayload = { player: playerForWire(snapshot) };
    this.broadcastToFloorExcept(client, seat.floorId, S2C.PLAYER_JOINED, joined);

    // Join complete: subsequent presence changes for this session broadcast.
    this.joining.delete(client.sessionId);

    return true;
  }

  private meetingDisplayKey(sessionId: string) {
    if (!this.sessionUser.get(sessionId)?.meetingUpdates) return {};
    const display = container.presence.currentMeetingDisplay(sessionId);
    return display ? { meetingDisplayId: display.meetingDisplayId } : {};
  }

  private sendWelcome(client: Client): void {
    const id = client.sessionId;
    if (this.clientFor(id) !== client || this.welcomed.has(id)) {
      this.retireExpired(client);
      return;
    }
    const { active, paused, admitting } = container.layouts;
    if (!admitting || !container.admissionAllowed()) {
      this.onLeave(client);
      try { client.leave(4011); } catch { /* Already detached. */ }
      return;
    }
    if (paused || active.revision !== this.layout.revision || active.building !== this.building) {
      this.deferredWelcomes.add(client);
      return;
    }
    // Read roster, coordinates, meeting and events at delivery, never preflight.
    const self = this.players.get(id)!;
    const at = Date.now();
    const floorId = self.floorId ?? this.groundFloorId;
    const canManageOffice = this.sessionUser.get(id)?.canManageOffice === true;
    const { draftStoreId, publicationStoreId } = container.layouts;
    const welcome: WelcomePayload = {
      self: playerForWire(self),
      confirmsMeetingSeats: true,
      explicitCalls: true,
      ...(this.sessionUser.get(id)?.placedGames && { placedGames: true }),
      integrations: container.integrationCapabilities,
      canManageOffice,
      ...(canManageOffice && !publicationStoreId && draftStoreId && { draftStoreId }),
      accountIdEligible: this.sessionUser.get(id)?.accountIdEligible,
      players: this.othersOnFloor(id, floorId),
      ...this.eventSnapshot(id, floorId, at),
      meeting: container.presence.welcomeMeeting(id, at),
      ...this.meetingDisplayKey(id),
      building: this.buildingSummary(),
    };
    if (!this.deliver(client, S2C.WELCOME, welcome)) {
      if (this.expired(id)) {
        this.retireExpired(client);
        return;
      }
      if (this.clientFor(id) !== client) return;
      this.onLeave(client);
      try { client.leave(4011); } catch { /* already disconnected */ }
      return;
    }
    if (!this.owns(client)) return;
    this.welcomed.add(id);
    this.refreshRoom(id);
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
    this.walking.delete(sessionId);
    this.sessionUser.delete(sessionId);
    this.scheduleExpiry();
    this.homeSeat.delete(sessionId);
    this.meetingSlots.releaseEverywhere(sessionId);
    this.moveBuckets.delete(sessionId);
    this.chatBuckets.delete(sessionId);
    this.controlBuckets.delete(sessionId);
    this.actionBuckets.delete(sessionId);
    this.offerReadBuckets.delete(sessionId);
    this.rtcBuckets.delete(sessionId);
    this.wbBuckets.delete(sessionId);
    this.wbOpens.delete(sessionId);
    this.wbNotices.delete(sessionId);
    container.boards.close(client);
    this.joining.delete(sessionId);

    container.presence.untrack(sessionId);
    const calls = this.calls.disconnect(sessionId);
    container.events.removeParticipant(sessionId);
    if (this.disposed) return;
    const seat = this.tables.seat(sessionId);
    if (seat) this.leaveTable(sessionId, seat);
    const pool = this.pools.seat(sessionId);
    if (pool !== undefined) this.pools.leave(sessionId, pool);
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
    this.detachLiveRoom?.();
    this.detachLiveRoom = undefined;
    this.detachCalls?.();
    this.detachCalls = undefined;
    this.calls.clear();
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    this.syncCourtClock();
    this.tables.clear();
    container.boards.disposeRoom(this);
    this.detachLayout?.();
    this.detachLayout = undefined;
    this.pools.dispose();
    // Remove EXACTLY the listeners this instance added to the shared singleton
    // emitters. Without this a disposed/overflow room's closures stay attached,
    // cross-broadcast to the wrong room, pin this.players, and accumulate past
    // Node's MaxListeners warning.
    const { presence, events } = container;
    if (this.onPresenceChange) presence.off("change", this.onPresenceChange);
    if (this.onMeetingStarted) presence.off("meeting-started", this.onMeetingStarted);
    if (this.onMeetingUpdated) presence.off("meeting-updated", this.onMeetingUpdated);
    if (this.onMeetingEnded) presence.off("meeting-ended", this.onMeetingEnded);
    if (this.onEventCreated) events.off("created", this.onEventCreated);
    if (this.onEventUpdated) events.off("updated", this.onEventUpdated);
    if (this.onEventEnded) events.off("ended", this.onEventEnded);

    // No shared service may retain our humans if the transport skipped leave.
    // Do not walk the global presence records or disconnect another room's tabs.
    for (const client of this.sessionClients.values()) this.onLeave(client);
  }

  // -------------------------------------------------------------------------
  // Message handlers (protocol)
  // -------------------------------------------------------------------------

  private authorizedMessage<T>(type: string, handler: (client: Client, payload: T) => void): void {
    this.onMessage(type, (client, payload: T) => {
      if (!this.owns(client)) {
        this.retireExpired(client);
        return;
      }
      handler(client, payload);
    });
  }

  private registerMessageHandlers(): void {
    this.authorizedMessage(C2S.MOVE, (client, payload: MovePayload) => this.handleMove(client, payload));
    this.authorizedMessage(C2S.SET_STATUS, (client, payload: SetStatusPayload) =>
      this.handleSetStatus(client, payload),
    );
    this.authorizedMessage(C2S.CHAT, (client, payload: ChatPayload) => this.handleChat(client, payload));
    this.authorizedMessage(C2S.EMOTE, (client, payload: EmotePayload) => this.handleEmote(client, payload));
    this.authorizedMessage(C2S.JOIN_EVENT, (client, payload: JoinEventPayload) =>
      this.handleJoinEvent(client, payload),
    );
    this.authorizedMessage(C2S.LEAVE_EVENT, (client, payload: JoinEventPayload) =>
      this.handleLeaveEvent(client, payload),
    );
    this.authorizedMessage(C2S.JOIN_MEETING, (client, payload: JoinMeetingPayload) =>
      this.handleJoinMeeting(client, payload),
    );
    this.authorizedMessage(C2S.LEAVE_MEETING, (client, payload?: Partial<JoinMeetingPayload>) =>
      this.handleLeaveMeeting(client, payload?.meetingId),
    );
    this.authorizedMessage(C2S.UPDATE_PROFILE, (client, payload: UpdateProfilePayload) =>
      void this.handleUpdateProfile(client, payload),
    );
    this.authorizedMessage(C2S.SET_LOCATION_SYNC, (client, payload: SetLocationSyncPayload) =>
      this.handleSetLocationSync(client, payload),
    );
    this.authorizedMessage(C2S.CALL_OFFERS, (client, payload: CallOffersC2S) =>
      this.handleCallOffers(client, payload));

    this.authorizedMessage(C2S.CALL_INVITE, (client, payload: CallInviteC2S) =>
      this.handleCallInvite(client, payload),
    );
    this.authorizedMessage(C2S.CALL_ANSWER, (client, payload: CallAnswerC2S) =>
      this.handleCallAnswer(client, payload),
    );
    this.authorizedMessage(C2S.CALL_JOIN, (client, payload: CallJoinC2S) =>
      this.handleCallJoin(client, payload),
    );
    this.authorizedMessage(C2S.CALL_START_ROOM, (client, payload: CallStartRoomC2S) =>
      this.handleCallStartRoom(client, payload),
    );
    this.authorizedMessage(C2S.CALL_LEAVE, (client, payload: CallLeaveC2S) =>
      this.handleCallLeave(client, payload),
    );
    this.authorizedMessage(C2S.RTC_SIGNAL, (client, payload: RtcSignalC2S) =>
      this.handleRtcSignal(client, payload),
    );
    this.authorizedMessage(C2S.WHITEBOARD_OPEN, (client, payload: WhiteboardOpenC2S) =>
      this.handleWhiteboardOpen(client, payload),
    );
    this.authorizedMessage(C2S.WHITEBOARD_CONFIRM, (client, payload: WhiteboardConfirmC2S) =>
      this.handleWhiteboardConfirm(client, payload),
    );
    this.authorizedMessage(C2S.WHITEBOARD_CLOSE, (client, payload: WhiteboardCloseC2S) =>
      this.handleWhiteboardClose(client, payload),
    );
    this.authorizedMessage(C2S.WHITEBOARD_UPDATE, (client, payload: WhiteboardUpdateC2S) =>
      this.handleWhiteboardUpdate(client, payload),
    );
    this.authorizedMessage(C2S.WHITEBOARD_CLEAR, (client, payload: WhiteboardClearC2S) =>
      this.handleWhiteboardClear(client, payload),
    );
    this.authorizedMessage(C2S.JOIN_GAME, (client, payload: any) => this.handleJoinGame(client, payload));
    this.authorizedMessage(C2S.LEAVE_GAME, (client, payload: any) => this.handleLeaveGame(client, payload));
    this.authorizedMessage(C2S.GAME_INPUT, (client, payload: any) => this.handleGameInput(client, payload));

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

    if (container.layouts.paused || !validStep(map, this.layout.revision, snap, payload)) {
      // Reject: snap the offending client back to our authoritative position.
      const tp: PlayerTeleportedPayload = { sessionId: client.sessionId, x: snap.x, y: snap.y };
      if (payload && !matchesView(floorId, this.layout.revision, payload)) {
        tp.supersededBy = { revision: this.layout.revision, floorId };
      }
      this.deliver(client, S2C.PLAYER_TELEPORTED, tp);
      return;
    }

    if (!canCommitStep(floorId, snap, payload, this.occupancy(client.sessionId))) {
      // A concurrent walk or stale stop cannot claim someone else's tile.
      // Reconciliation cancels the local tween, which may otherwise suppress
      // the terminal stop observers need after a previously accepted step.
      const tp: PlayerTeleportedPayload = { sessionId: client.sessionId, x: snap.x, y: snap.y };
      this.deliver(client, S2C.PLAYER_TELEPORTED, tp);
      if (this.walking.delete(client.sessionId)) {
        const stopped: PlayerMovedPayload = { ...tp, dir: snap.dir, moving: false };
        this.broadcastToFloorExcept(client, floorId, S2C.PLAYER_MOVED, stopped);
      }
      return;
    }

    const { x, y, dir } = payload;
    const moving = !!payload.moving;
    const displaced = snap.x !== x || snap.y !== y;
    container.presence.activity(client.sessionId, Date.now());

    // The browser predicts a step. Keep the last confirmed tile until there
    // is somewhere safe to land, including when the destination disappeared.
    const portal = displaced ? portalAt(map, x, y) : undefined;
    if (portal) {
      const dest = this.floors.get(portal.toFloorId);
      const land = dest && container.arrivals.land(
        dest, { x: portal.toX, y: portal.toY }, this.occupancy(client.sessionId),
      );
      if (!land) {
        const correction: PlayerTeleportedPayload = { sessionId: client.sessionId, x: snap.x, y: snap.y };
        this.deliver(client, S2C.PLAYER_TELEPORTED, correction);
        this.unavailable(client, "That landing is full or unavailable. Please try again.", "action-result");
        return;
      }
      const moved: PlayerMovedPayload = { sessionId: client.sessionId, x, y, dir, moving: false };
      this.broadcastToFloorExcept(client, floorId, S2C.PLAYER_MOVED, moved);
      this.changeFloor(client, snap, floorId, land.floorId, land.x, land.y, dir);
      return;
    }

    if (displaced && moving) this.walking.add(client.sessionId);
    else if (!moving) this.walking.delete(client.sessionId);
    snap.x = x;
    snap.y = y;
    snap.dir = dir;
    if (displaced) this.floorConsents.get(client.sessionId)?.abandonLanding();
    const moved: PlayerMovedPayload = { sessionId: client.sessionId, x, y, dir, moving };
    this.broadcastToFloorExcept(client, floorId, S2C.PLAYER_MOVED, moved);
    this.refreshRoom(client.sessionId);
  }

  /**
   * Commit a validated crossing for a portal, explicit seating or opted-in
   * floor sync. Any earlier pending landing is obsolete after the crossing.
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
    this.walking.delete(client.sessionId);

    // Tell the OLD floor this avatar left it.
    const left: PlayerLeftPayload = { sessionId: client.sessionId };
    this.broadcastToFloorExcept(client, fromFloorId, S2C.PLAYER_LEFT, left);

    // Apply the crossing to the authoritative snapshot.
    snap.floorId = toFloorId;
    snap.x = toX;
    snap.y = toY;
    snap.dir = dir;
    this.floorConsents.get(client.sessionId)?.abandonLanding();

    // Tell the NEW floor this avatar arrived.
    const joined: PlayerJoinedPayload = { player: playerForWire(snap) };
    this.broadcastToFloorExcept(client, toFloorId, S2C.PLAYER_JOINED, joined);

    this.refreshRoom(client.sessionId);
    // Tell the mover about their new surroundings (full re-sync of the floor).
    this.deliver(client, S2C.FLOOR_CHANGED, this.floorSnapshot(snap, now));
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

  private async handleUpdateProfile(client: Client, payload: UpdateProfilePayload): Promise<void> {
    if (!this.allow(this.actionBuckets, client)) return;
    const id = client.sessionId;
    const snap = this.players.get(id);
    const owner = this.sessionUser.get(id);
    if (!snap || snap.isNpc || !owner || owner.userId !== snap.userId) return;

    const requestId = payload?.requestId;
    const reply = (status: ProfileSaveResultPayload["status"]) => {
      if (requestId !== undefined && Number.isSafeInteger(requestId) && requestId > 0) {
        if (this.welcomedHuman(id) === client && this.players.get(id) === snap) {
          this.deliver(client, S2C.PROFILE_SAVE_RESULT, { requestId, status });
        }
      }
    };
    const changes = profileChanges(payload);
    if (!Object.keys(changes).length) return reply("failed");
    const current = { id: owner.userId, name: snap.name, department: snap.department, avatarId: snap.avatarId };
    const saving = container.profiles.edit(current, changes);

    // Dev identities are per connection. Their local preference stays usable
    // even if the optional repository is unavailable.
    if (owner.anonymousDev) {
      this.applyProfile(snap, { ...current, ...changes });
      reply("guest");
      void saving.catch(() => diagnostic("profile.write_failed"));
      return;
    }

    try {
      const display = await saving;
      if (this.welcomedHuman(id) !== client || this.players.get(id) !== snap) return;
      this.applyProfile(snap, display);
      reply(container.database ? "saved" : "memory");
    } catch {
      diagnostic("profile.write_failed");
      reply("failed");
    }
  }

  private applyProfile(snap: PlayerSnapshot, display: DisplayProfile): void {
    const { sessionId, floorId } = snap;
    const { name, department, avatarId } = display;
    if (snap.name === name && snap.department === department && snap.avatarId === avatarId) return;
    const renamed = snap.name !== name;
    Object.assign(snap, { name, department, avatarId });
    const updated: PlayerUpdatedPayload = { sessionId, name, department, avatarId };
    this.broadcastToFloor(floorId ?? this.groundFloorId, S2C.PLAYER_UPDATED, updated);
    if (renamed && this.welcomedHuman(sessionId)) this.refreshRoomNames(sessionId);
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

    const { request, consentId, retryLanding } = payload;
    if (consentId !== undefined && (!Number.isSafeInteger(consentId) || consentId < 1)) return;
    if (request !== undefined && request !== "network" && request !== "pair") return;
    if (retryLanding !== undefined && (request !== undefined || consentId === undefined ||
        !Number.isSafeInteger(retryLanding) || retryLanding < 1)) return;
    const reject = (status: "denied" | "busy") => {
      const notice: FloorSyncCodePayload = { code: "", status, consentId };
      if (status === "busy" && current?.pendingLanding !== undefined) notice.retryLanding = current.pendingLanding;
      this.deliver(client, S2C.FLOOR_SYNC_CODE, notice);
    };
    // A queued retry or refresh can never enable sync after withdrawal.
    if (((request || retryLanding) && !current) || (current && current.id !== consentId)) return reject("denied");
    if (retryLanding !== undefined && current?.pendingLanding !== retryLanding) return;
    if (!this.allow(this.actionBuckets, client)) return reject(current ? "busy" : "denied");
    if (retryLanding !== undefined) return current?.retryLanding(retryLanding);
    container.presence.activity(id, Date.now());
    if (current) return current.request(request ?? "network");

    const consent = container.floorSync.open({
      userId: owner.userId, anonymousDev: owner.anonymousDev,
      live: () => this.floorConsents.get(id) === consent && this.players.get(id) === snap &&
        this.sessionUser.get(id) === owner && this.clientFor(id) === client,
      hasFloor: floor => this.floors.has(floor),
      apply: (reading, retry) => {
        let blocked = false;
        if (!retry) snap.place = reading.place;
        if (reading.place === "OFFICE" && reading.floorId &&
            reading.floorId !== (snap.floorId ?? this.groundFloorId)) {
          const floor = this.floors.get(reading.floorId);
          if (floor) blocked = !this.landOnDetectedFloor(client, snap, floor);
        }
        if (!retry) {
          const location: LocationPayload = { sessionId: id, place: reading.place };
          this.broadcastToFloor(snap.floorId ?? this.groundFloorId, S2C.LOCATION, location);
        }
        if (blocked) return "blocked";
      },
      notify: payload => { this.deliver(client, S2C.FLOOR_SYNC_CODE, payload); },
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
    if (this.layoutBusy(client, "action-result")) return;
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
      this.unavailable(client, "This event has no free seats. Please try again.", "action-result", plan.event.id);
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

    if (!container.events.leave(eventId, client.sessionId)) return;
    const now = Date.now();
    container.presence.activity(client.sessionId, now);
    // Recompute presence now that the player has left the event.
    container.presence.tick(now);
  }

  private handleJoinMeeting(client: Client, payload: JoinMeetingPayload): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client, "action-result")) return;
    const meetingId = payload?.meetingId;
    if (typeof meetingId !== "string") return;

    const now = Date.now();
    container.presence.activity(client.sessionId, now);

    const snap = this.players.get(client.sessionId);
    if (!snap || this.joining.has(client.sessionId) || this.meetingSlots.spaceFor(client.sessionId) === meetingId) return;
    const meeting = container.presence.meetingForJoin(client.sessionId, payload, now);
    if (!meeting) {
      this.unavailable(client, "This invitation changed or ended. Check the meeting details before joining.", "action-result");
      return;
    }
    const floor = container.arrivals.meetingFloor(this.building, meeting, snap.floorId ?? this.groundFloorId);
    const index = this.meetingSlots.preview(meeting.id, client.sessionId);
    const seat = floor && container.arrivals.seat(
      floor, meeting.roomName, index, this.occupancy(client.sessionId),
    );
    if (!seat) {
      this.unavailable(client, floor ? "This meeting room is full. Please try again."
        : "The meeting room is unavailable. Ask the organizer to check the room.", "action-result");
      return;
    }

    this.meetingSlots.assign(meeting.id, client.sessionId, seat.floorId, meeting.roomName);
    container.presence.markMeetingJoined(client.sessionId, meeting.id);
    this.moveTo(client, snap, seat);
    // The next calendar read can already withdraw this invitation. Confirm
    // the accepted seat first so the client can keep Leave in that case.
    const confirmed: MeetingSeatPayload = { meetingId, joined: true };
    this.deliver(client, S2C.MEETING_SEAT, confirmed);
    container.presence.tick(now);
  }

  private handleLeaveMeeting(client: Client, requestedId?: string): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client, "action-result")) return;
    const snap = this.players.get(client.sessionId);
    const meetingId = this.meetingSlots.spaceFor(client.sessionId);
    if (!snap || !meetingId) return;
    if (requestedId === undefined
      ? !container.presence.canLeaveWithoutId(client.sessionId, meetingId)
      : requestedId !== meetingId) return;

    // Leaving always releases the seat. Calendar presence is independent.
    container.presence.activity(client.sessionId, Date.now());
    this.meetingSlots.release(meetingId, client.sessionId);
    const confirmed: MeetingSeatPayload = { meetingId, joined: false };
    this.deliver(client, S2C.MEETING_SEAT, confirmed);
    const home = this.homeSeat.get(client.sessionId);
    const seat = home && container.arrivals.returnHome(this.building, home, this.occupancy(client.sessionId));
    if (!seat) {
      this.unavailable(client, "Your home floor is full or unavailable. You stayed where you were.", "action-result");
      return;
    }
    this.moveTo(client, snap, seat);
  }

  private occupancy(mover?: string): Occupancy {
    return { players: this.players, groundFloorId: this.groundFloorId, mover };
  }

  /** Removing a dependency is safe during the commit. Acquiring a new one
   * or returning to a seat needs a fresh, explicit action after it ends. */
  private layoutBusy(client: Client, purpose?: "action-result"): boolean {
    if (!container.layouts.paused) return false;
    this.unavailable(client, "The office layout is updating. Please try again.", purpose);
    return true;
  }

  // Only explicitly marked feedback goes to the office status region.
  // Passive floor detection, calls and boards have separate ownership.
  private unavailable(client: Client, message: string, purpose?: "action-result", eventId?: string): void {
    const notice: ToastPayload = { kind: "info", message };
    if (purpose) notice.purpose = purpose;
    if (eventId) notice.eventId = eventId;
    this.deliver(client, S2C.TOAST, notice);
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
    this.walking.delete(client.sessionId);
    snap.x = seat.x;
    snap.y = seat.y;
    this.floorConsents.get(client.sessionId)?.abandonLanding();
    this.refreshRoom(client.sessionId);
    const tp: PlayerTeleportedPayload = { sessionId: client.sessionId, x: seat.x, y: seat.y };
    this.broadcastToFloor(current, S2C.PLAYER_TELEPORTED, tp);
  }

  /** Snapshot copy including pending players, for room-local diagnostics. */
  listPlayers(): PlayerSnapshot[] {
    return Array.from(this.players.values()).filter(p => !this.expired(p.sessionId)).map((p) => ({ ...p }));
  }

  /** Other players (excluding `sessionId`) currently on `floorId`. */
  private othersOnFloor(sessionId: string, floorId: string): PlayerSnapshot[] {
    const out: PlayerSnapshot[] = [];
    for (const [id, p] of this.players) {
      if (id === sessionId || this.expired(id)) continue;
      if ((p.floorId ?? this.groundFloorId) !== floorId) continue;
      out.push(playerForWire(p));
    }
    return out;
  }

  private eventSnapshot(sessionId: string, floorId: string, now: number) {
    return container.events.snapshotFor(sessionId, now, event => this.floorForEvent(event) === floorId);
  }

  /** A local update already carries the new membership. Only the affected
   * member away from the offer needs a separate, private replacement. */
  private refreshJoinedEvents(sessionId: string, now: number, offerFloor?: string): void {
    const client = this.welcomedHuman(sessionId);
    const floor = client && this.floorIdOfClient(client);
    if (!floor || floor === offerFloor) return;
    const { joinedEvents = [] } = this.eventSnapshot(sessionId, floor, now);
    const payload: JoinedEventsPayload = { sessionId, joinedEvents };
    this.deliver(client, S2C.JOINED_EVENTS, payload);
  }

  /** Reconcile the invitations visible to connected clients as well as the
   * routing used by future joins. This never moves a player or adds a member. */
  private refreshEventFloors(now: number): void {
    const previous = new Map(this.eventFloor);
    const affected = new Set<string>();
    this.eventFloor.clear();
    for (const event of container.events.activeEvents(now)) {
      const floorId = this.floorForEvent(event);
      const old = previous.get(event.id);
      if (old === floorId) {
        previous.delete(event.id);
      } else {
        for (const id of event.participantIds) affected.add(id);
        if (floorId) this.broadcastToFloor(floorId, S2C.EVENT_CREATED, { event });
      }
    }
    // Also retire invitations that expired before the normal sweep.
    for (const [eventId, old] of previous) {
      this.broadcastToFloor(old, S2C.EVENT_ENDED, { eventId });
    }
    // Withdrawing a floor offer does not end a participant's membership.
    for (const id of affected) this.refreshJoinedEvents(id, now);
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
    const storeId = container.layouts.publicationStoreId;
    return {
      ...(storeId && { storeId }),
      revision: this.layout.revision,
      id: this.building.id,
      name: this.building.name,
      floors: this.building.floors.map((f) => ({ id: f.id, name: f.name, index: f.index })),
    };
  }

  /** Only announced humans with the exact live client/identity are eligible
   * for administrative snapshots and announcements. No pending/expired joins. */
  private welcomedHuman(sessionId: string): Client | undefined {
    const player = this.players.get(sessionId);
    return player && !player.isNpc && this.welcomed.has(sessionId) &&
      this.sessionUser.get(sessionId)?.userId === player.userId
      ? this.clientFor(sessionId) : undefined;
  }

  officeSnapshot() {
    const players: PlayerSnapshot[] = [];
    if (!this.disposed) {
      for (const [id, player] of this.players) {
        if (player.isNpc || this.welcomedHuman(id)) players.push({ ...player });
      }
    }
    return { revision: this.layout.revision, players };
  }

  /** This reports local socket enqueue acceptance, not delivery. The final
   * send gate rechecks ownership and expiry, and isolates per-peer failures. */
  enqueueOfficeToast(toast: ToastPayload) {
    let attempted = 0, accepted = 0;
    for (const id of [...this.welcomed]) {
      const client = this.welcomedHuman(id);
      if (!client) continue;
      attempted++;
      // Colyseus can still own a closing socket. Its transport silently drops
      // sends unless the underlying WebSocket is OPEN (1).
      try {
        if (client.readyState === 1 && this.deliver(client, S2C.TOAST, toast)) accepted++;
      } catch {
        // A failed transport state read must not skip the next recipient.
      }
    }
    return { attempted, accepted };
  }

  // A transport failure is local to its recipient. Never log payloads or
  // socket details and never allow a broken peer to interrupt room cleanup.
  private deliver(client: Client | undefined, type: string, message: unknown): boolean {
    if (!client || !this.owns(client)) return false;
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

  /** Check the live position as well as the membership index. During layout
   * replacement a stale index must never disclose or admit to an old room. */
  private currentRoom(sessionId: string): string | null {
    const key = this.playerRoom.get(sessionId);
    const player = this.players.get(sessionId);
    return key && player && !player.isNpc && this.welcomed.has(sessionId) &&
      this.clientFor(sessionId) && this.roomKeyOf(player) === key ? key : null;
  }

  private roomOccupants(key: string): PlayerSnapshot[] {
    const result: PlayerSnapshot[] = [];
    for (const [sessionId, roomKey] of this.playerRoom.entries()) {
      if (roomKey === key && this.currentRoom(sessionId) === key) result.push(this.players.get(sessionId)!);
    }
    return result;
  }

  /** A participant can walk away while remaining in the call. Refresh both
   * authorized room cards once each without replaying any call effects. */
  private refreshRoomNames(sessionId: string): void {
    const rooms = new Set([this.currentRoom(sessionId), this.calls.callOf(sessionId)?.roomKey]);
    for (const key of rooms) {
      if (!key) continue;
      for (const occupant of this.roomOccupants(key)) this.sendRoomCall(occupant.sessionId);
    }
  }

  private sendRoomCall(sessionId: string): void {
    const client = this.clientFor(sessionId);
    if (!client || !this.welcomed.has(sessionId)) return;
    const key = this.currentRoom(sessionId);
    const sequence = this.nextCallSequence(client);
    if (!key) {
      const payload: RoomCallS2C = {
        sequence,
        roomName: null,
        floorId: null,
        occupants: [],
        callId: null,
        joined: false,
      };
      this.deliver(client, S2C.ROOM_CALL, payload);
      return;
    }

    const [floorId, roomName] = key.split("\u0000");
    const occupants = this.roomOccupants(key);
    const call = this.calls.roomCall(key);
    const joined = call?.participants.has(sessionId) ?? false;

    const payload: RoomCallS2C = {
      sequence,
      ...(call && { participants: this.infos(call.participants.keys()) }),
      roomName: roomName ?? null,
      floorId: floorId ?? null,
      occupants: this.infos(occupants.map((o) => o.sessionId)),
      callId: call?.id ?? null,
      kind: call?.kind,
      rosterRevision: call?.revision,
      joined,
    };
    this.deliver(client, S2C.ROOM_CALL, payload);
  }

  private refreshRoom(sessionId: string): void {
    const snap = this.players.get(sessionId);
    if (!snap || snap.isNpc || !this.welcomed.has(sessionId)) return;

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

  /** Order roster and departure messages only within the receiving socket. */
  private nextCallSequence(client: Client): number {
    const value = (this.callSequence.get(client) ?? 0) + 1;
    this.callSequence.set(client, value);
    return value;
  }

  private performCall(client: Client, payload: CallCommand, action: (now: number) => CallEffect): void {
    const now = Date.now();
    this.applyCallEffect(this.calls.expire(now));
    const { effect, admission, decision } = this.calls.perform(client.sessionId, payload, () => action(now));
    this.applyCallEffect(effect, client, admission);
    if (decision) this.deliver(client, S2C.CALL_DECISION, decision);
  }

  private callRing(call: CallSession, to: string, now: number): CallRingS2C {
    const offer = call.invites.get(to)!;
    return {
      callId: call.id, kind: call.kind, from: offer.from, fromName: this.name(offer.from),
      participants: this.infos(call.participants.keys()),
      offerId: offer.id, rosterRevision: call.revision,
      pageGeneration: this.calls.recipientPage(to),
      remainingMs: Math.max(0, offer.expiresAt - now),
    };
  }

  private handleCallOffers(client: Client, payload: CallOffersC2S): void {
    const id = client.sessionId;
    if (!this.allow(this.offerReadBuckets, client) || !this.calls.restore(id, payload?.pageGeneration)) return;
    const now = Date.now();
    this.applyCallEffect(this.calls.expire(now));
    const call = this.calls.callOf(id);
    const response: CallOffersS2C = {
      pageGeneration: payload.pageGeneration,
      sequence: this.nextCallSequence(client),
      offers: this.calls.offers(id, now).map(c => this.callRing(c, id, now)),
      ...(call && { current: { callId: call.id, membership: call.participants.get(id)! } }),
    };
    this.deliver(client, S2C.CALL_OFFERS, response);
  }

  private applyCallEffect(e: CallEffect, sender?: Client, admission?: CallPage): void {
    // Each recipient gets only their own offer and the current audience.
    for (const r of e.ring) {
      const call = this.calls.get(r.callId);
      const client = this.clientFor(r.to);
      if (!call?.invites.has(r.to) || !client) continue;
      this.deliver(client, S2C.CALL_RING, {
        ...this.callRing(call, r.to, Date.now()), sequence: this.nextCallSequence(client),
      });
    }

    // 2. Updated call rosters
    for (const callId of e.updated) {
      const call = this.calls.get(callId);
      if (!call) continue;
      const roomName = call.roomKey ? call.roomKey.split("\u0000")[1] : undefined;
      const payload: CallStateS2C = {
        callId,
        kind: call.kind,
        participants: Array.from(call.participants, ([sessionId, membership]) => ({
          sessionId, name: this.name(sessionId), membership,
        })),
        pending: this.infos(call.invites.keys()),
        roomName,
      };
      for (const sessionId of call.participants.keys()) {
        const client = this.clientFor(sessionId);
        if (!client) continue;
        const echo = client === sender ? admission : undefined;
        this.deliver(client, S2C.CALL_STATE, {
          ...payload, sequence: this.nextCallSequence(client), ...echo,
        });
      }
    }

    // 3. Ended calls
    for (const end of e.ended) {
      const client = this.clientFor(end.to);
      if (!client) continue;
      const payload: CallEndedS2C = {
        sequence: this.nextCallSequence(client),
        membership: end.membership,
        offerId: end.offerId,
        expired: end.expired,
        callId: end.callId,
        reason: end.reason,
      };
      this.deliver(client, S2C.CALL_ENDED, payload);
    }

    // 4. Notices / Toasts
    for (const n of e.notice) {
      let message = "That call is not available.";
      if (n.kind === "declined") {
        message = `${this.name(n.about ?? "")} declined.`;
      } else if (n.kind === "full") {
        message = "That call is full.";
      } else if (n.kind === "merge") {
        message = "Calls cannot be merged. Stay or switch, or invite people individually. Reload for the latest controls.";
      } else if (n.kind === "reload") {
        message = "Call controls have changed. Reload PixelOffice before choosing a call.";
      } else if (n.kind === "busy") {
        message = "Leave your current call before joining or starting a room call.";
      } else if (n.kind === "stale") {
        message = "The call changed. Check the current participants and choose again.";
      } else if (n.kind === "limit") {
        message = "Some people already have too many invitations. Try again later.";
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
    if (!me || me.isNpc) return;

    this.performCall(client, payload, now => this.calls.invite(client.sessionId, payload, now));
  }

  private handleCallAnswer(client: Client, payload: CallAnswerC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const callId = payload?.callId;
    const answer = payload?.answer;
    if (typeof callId !== "string" || !answer) return;
    if (answer !== "accept" && answer !== "reject" && answer !== "switch" && answer !== "merge") return;

    const me = this.players.get(client.sessionId);
    if (!me || me.isNpc) return;

    this.performCall(client, payload, now => this.calls.answer(client.sessionId, payload, now));
  }

  private handleCallJoin(client: Client, payload: CallJoinC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client)) return;
    const callId = payload?.callId;
    if (typeof callId !== "string") return;

    const me = this.players.get(client.sessionId);
    if (!me || me.isNpc) return;

    this.performCall(client, payload, () => this.calls.join(client.sessionId, callId, {
      key: this.currentRoom(client.sessionId), target: payload,
    }));
  }

  private handleCallStartRoom(client: Client, payload: CallStartRoomC2S): void {
    if (!this.allow(this.actionBuckets, client)) return;
    if (this.layoutBusy(client)) return;
    const roomName = payload?.roomName;
    const kind = payload?.kind;
    if (typeof roomName !== "string" || (kind !== "audio" && kind !== "video")) return;

    const me = this.players.get(client.sessionId);
    if (!me || me.isNpc) return;

    const key = this.currentRoom(client.sessionId);
    const [floor, room] = key?.split("\u0000") ?? [];
    const matched = key && payload.floorId === floor && roomName === room ? key : null;
    const occupants = matched ? this.roomOccupants(matched).map(o => o.sessionId) : [];
    this.performCall(client, payload, now => this.calls.startRoomCall(client.sessionId, matched, kind, occupants, now));
  }

  private handleCallLeave(client: Client, payload: CallLeaveC2S): void {
    const callId = payload?.callId;
    if (typeof callId !== "string" || this.clientFor(client.sessionId) !== client) return;
    if (typeof payload.membership !== "string" || !payload.membership) {
      if (this.allow(this.actionBuckets, client)) this.unavailable(client, "Call controls have changed. Reload PixelOffice to leave.");
      return;
    }
    // An exhausted action budget must not trap someone in a call. Only an
    // existing seat with the exact stamp can be released once in this path.
    if (!this.allow(this.actionBuckets, client) &&
        this.calls.get(callId)?.participants.get(client.sessionId) !== payload.membership) return;

    const me = this.players.get(client.sessionId);
    if (!me || me.isNpc) return;

    this.applyCallEffect(this.calls.leave(client.sessionId, callId, payload.membership));
  }

  private handleRtcSignal(client: Client, payload: RtcSignalC2S): void {
    if (!this.allow(this.rtcBuckets, client)) return;
    if (payload?.data === undefined || typeof payload?.to !== "string") return;
    const out = this.calls.relay(client.sessionId, payload);
    if (out) this.deliver(this.clientFor(payload.to), S2C.RTC_SIGNAL, out);
  }
  // -------------------------------------------------------------------------
  // Per-department collaborative whiteboards.
  //
  // `board` is a Department name. Boards are DEPARTMENT-scoped (a team spans
  // floors), not floor-scoped: strokes go to everyone currently VIEWING that
  // board. The server stores strokes (WhiteboardService) so a late opener gets
  // the full board. PRIVACY: only the drawing is kept — never who drew what.
  // -------------------------------------------------------------------------

  private rejectBoard(client: Client, board: Department, action: WhiteboardRejectedS2C["action"],
    reason: WhiteboardRejectedS2C["reason"], attemptId?: number): void {
    if (!this.allow(this.wbNotices, client)) return;
    const out: WhiteboardRejectedS2C = { board, action, reason };
    if (boardId(attemptId)) out.attemptId = attemptId;
    this.deliver(client, S2C.WHITEBOARD_REJECTED, out);
  }

  private handleWhiteboardOpen(client: Client, payload: WhiteboardOpenC2S): void {
    const board = payload?.board;
    if (!knownBoard(board) || this.clientFor(client.sessionId) !== client) return;

    // A snapshot must not queue behind another large drawing. ws.send
    // silently skips closed transports, so check readiness before each chunk.
    const socket = client.ref as { readyState?: number; bufferedAmount?: number } | undefined;
    const refused = !this.allow(this.actionBuckets, client) || !this.allow(this.wbOpens, client) ? "rate"
      : this.layoutBusy(client) ? "busy"
      : (socket?.bufferedAmount ?? 0) > BOARD_LIMITS.frameBytes ? "delivery" : undefined;
    const failure = container.boards.open({
      room: this, key: client,
      deliver: (type, message) => {
        if (this.clientFor(client.sessionId) !== client) return false;
        if (socket?.readyState !== undefined && socket.readyState !== 1) return false;
        const limit = type === S2C.WHITEBOARD_REJECTED ? BOARD_LIMITS.boardBytes + BOARD_LIMITS.frameBytes
          : BOARD_LIMITS.boardBytes;
        return (socket?.bufferedAmount ?? 0) <= limit && this.deliver(client, type, message);
      },
    }, board, payload.attemptId, this.layout.revision, refused);
    if (failure) this.rejectBoard(client, board, "open", failure, payload.attemptId);
  }

  private handleWhiteboardConfirm(client: Client, payload: WhiteboardConfirmC2S): void {
    const board = payload?.board;
    if (!knownBoard(board) || this.clientFor(client.sessionId) !== client) return;
    // Renewing the drawing subscription is transport upkeep, never user activity.
    const failure = this.allow(this.wbBuckets, client)
      ? container.boards.confirm(client, payload, this.layout.revision, container.layouts.paused) : "rate";
    if (failure) this.rejectBoard(client, board, "open", failure, payload.attemptId);
  }

  private handleWhiteboardClose(client: Client, payload: WhiteboardCloseC2S): void {
    if (this.clientFor(client.sessionId) !== client || !knownBoard(payload?.board)) return;
    container.boards.close(client, payload.board, payload.attemptId);
  }

  private handleWhiteboardUpdate(client: Client, payload: WhiteboardUpdateC2S): void {
    const board = payload?.board;
    if (!knownBoard(board)) return;
    const failure = this.allow(this.wbBuckets, client)
      ? container.boards.update(client, board, payload.elements, payload) : "rate";
    if (failure) this.rejectBoard(client, board, "update", failure, payload.attemptId);
  }

  private handleWhiteboardClear(client: Client, payload: WhiteboardClearC2S): void {
    const board = payload?.board;
    if (!knownBoard(board)) return;
    const failure = this.allow(this.actionBuckets, client)
      ? container.boards.clear(client, board, payload) : "rate";
    if (failure) this.rejectBoard(client, board, "clear", failure, payload.attemptId);
  }

  // -------------------------------------------------------------------------
  // Lounge Games logic
  // -------------------------------------------------------------------------

  // Delivery can synchronously retire a socket. Never credit its replacement,
  // a passive seat or a scheduled game update. The normal tick resolves Away.
  private gameActivity(client: Client): void {
    if (this.clientFor(client.sessionId) === client) container.presence.activity(client.sessionId, Date.now());
  }

  private handleJoinGame(client: Client, payload: JoinGamePayload): void {
    if (!this.allow(this.actionBuckets, client) || this.layoutBusy(client, "action-result")) return;
    const gameId = payload?.gameId;
    const snap = this.players.get(client.sessionId);
    if (typeof gameId !== "string" || !snap || !this.welcomed.has(client.sessionId) || this.tables.seat(client.sessionId)) return;
    const index = this.layout.interactions.get(snap.floorId ?? this.groundFloorId);
    const station = index?.gameAt(gameId, snap);
    const session = this.sessionUser.get(client.sessionId);
    if (station?.type === "window-weave" && !session?.windowWeave) {
      return this.unavailable(client, "Refresh the office to play Window Weave.", "action-result");
    }
    if (!station || !playableStation(station, session?.placedGames)) {
      return this.unavailable(client, "Walk up to an available game table and try again.", "action-result");
    }
    // Only the current approach supplies a placed ID. Preserve the existing
    // directory check for public starter aliases.
    const table = station.starter
      ? container.poolGames.starter(gameId) ?? container.tableGames.starter(gameId)
      : station;
    if (table?.type !== station.type) {
      return this.unavailable(client, "Walk up to an available game table and try again.", "action-result");
    }
    const player: GamePlayer = { sessionId: client.sessionId, name: snap.name, avatarId: snap.avatarId };
    const { id, type } = table;
    if (type === "pool") {
      const result = this.pools.join({ id, type }, player, payload, Date.now());
      if (result === "joined") this.gameActivity(client);
      if (result === "full") this.unavailable(client, "Both seats at this pool table are taken.", "action-result");
      return;
    }
    if (this.pools.seat(client.sessionId) !== undefined || payload.turnId !== undefined ||
        (payload.mode !== undefined && payload.mode !== "group")) return;
    const change = this.tables.join({ id, type }, player, { wallMs: Date.now(), elapsedMs: this.elapsedNow() });
    if (!change) return this.unavailable(client, "This table already has two players.", "action-result");
    this.gameActivity(client);
    this.applyTableChange(change);
    this.syncCourtClock();
  }

  private applyTableChange({ game, left }: TableChange) {
    // A leaving client also needs a final snapshot to dismiss its dialog.
    for (const id of [game.player1?.sessionId, game.player2?.sessionId, left]) {
      if (id && this.welcomed.has(id)) this.deliver(this.clientFor(id), S2C.GAME_UPDATE, { game });
    }
  }

  private syncCourtClock() {
    if (this.disposed || !this.tables.playingPong()) {
      const timer = this.pongInterval;
      this.pongInterval = undefined;
      timer?.clear();
    } else if (!this.pongInterval) {
      const timer = this.clock.setInterval(() => {
        if (this.disposed || timer !== this.pongInterval) return;
        for (const change of this.tables.tick(this.elapsedNow())) this.applyTableChange(change);
        this.syncCourtClock();
      }, 16);
      this.pongInterval = timer;
    }
  }

  private leaveTable(sessionId: string, id: string): boolean {
    const change = this.tables.leave(sessionId, id);
    if (change) this.applyTableChange(change);
    this.syncCourtClock();
    return change !== null;
  }

  private applyPoolUpdate({ game, unlock }: PoolUpdate): void {
    // Include the leaver once to dismiss their view. A full table is never an
    // implicit subscription, and a broken socket cannot block the other seat.
    for (const id of [game.player1?.sessionId, game.player2?.sessionId, ...unlock]) {
      if (id && id !== POOL_AI_SESSION_ID && this.welcomed.has(id)) {
        this.deliver(this.clientFor(id), S2C.GAME_UPDATE, { game });
      }
    }
  }

  private handleLeaveGame(client: Client, payload: { gameId: string }): void {
    if (!this.allow(this.actionBuckets, client)) return;
    const gameId = payload?.gameId;
    if (typeof gameId !== "string") return;
    const left = this.pools.seat(client.sessionId) === gameId
      ? this.pools.leave(client.sessionId, gameId) === "accepted"
      : this.leaveTable(client.sessionId, gameId);
    if (left) this.gameActivity(client);
  }

  private handleGameInput(client: Client, payload: GameInputPayload): void {
    const gameId = payload?.gameId;
    if (typeof gameId !== "string") return;
    if (this.pools.seat(client.sessionId) !== gameId) {
      if (this.clientFor(client.sessionId) !== client) return;
      const controls = this.controlBuckets.get(client.sessionId);
      if (!controls) return;
      const budget = controls.tryRemove(Date.now()) ? "control" : "release";
      const result = this.tables.input(client.sessionId, payload, budget);
      if (!result) return;
      this.gameActivity(client);
      if (result.update) this.applyTableChange(result.update);
      return;
    }
    if (!this.allow(this.actionBuckets, client)) return;
    const result = this.pools.input(client.sessionId, payload, Date.now());
    if (result === "accepted") this.gameActivity(client);
    else if (result === "invalid-placement") {
      this.unavailable(client, "Place the cue clear of the rails, pockets and other balls. Try your shot again.", "action-result");
    }
  }
}

const EMOTE_SET: ReadonlySet<string> = new Set(EMOTES);

/** True only for a known emote token. Pure helper (exported for tests). */
export function isValidEmote(emote: unknown): emote is Emote {
  return typeof emote === "string" && EMOTE_SET.has(emote);
}
