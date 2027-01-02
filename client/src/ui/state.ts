// ---------------------------------------------------------------------------
// Tiny logic-free UI store. Holds the server-pushed snapshot the HUD renders
// from. It NEVER computes presence rules — it only mirrors what the server
// tells us (plan rule: presence is resolved server-side). Mutators apply the
// pushed facts and notify subscribers; HUD components re-render from the store.
// ---------------------------------------------------------------------------

import type {
  Direction,
  MeetingInfo,
  MeetingUpdatedPayload,
  PlayerSnapshot,
  PresenceSource,
  PresenceState,
  SocialEvent,
  JoinedEvent,
  JoinedEventsPayload,
  ActiveGame,
  BuildingSummary,
  RoomCallS2C,
  WelcomePayload,
  FloorChangedPayload,
  Floor,
} from "@pixeloffice/shared";
import { areaNameFor, legacyMap, type DisplayFloor } from "../floor-display";
import { GameSeatOrder } from "../game-seats";
import type { StationAction } from "../interactions";

export type EventCard = SocialEvent | (JoinedEvent & { leaveOnly: true });

export interface UiState {
  selfId: string;
  /** Every player including self, keyed by sessionId. */
  players: Map<string, PlayerSnapshot>;
  /** Floor offers and private Leave controls, one card per event. */
  events: Map<string, EventCard>;
  /** The meeting the local user has been invited to (button shown), or null. */
  myMeeting: MeetingInfo | null;
  /** Stable across display-only refreshes of the same invitation. */
  meetingDisplayId?: string;
  /** A confirmed seat can outlive the calendar's current invitation. */
  joinedMeetingId: string | null;
  readonly joinedMeeting: boolean;
  /** Only the map accepted by the current scene. Null during a handoff or outage. */
  floor: DisplayFloor | null;
  selfArea: string | null;
  interactPrompt: string | null;
  interactGameId: string | null;
  stationAction?: StationAction;
  /**
   * The active building summary (floor list) from the WELCOME payload, or null
   * when the server is pre-multifloor. Display-only — the floor indicator reads
   * it to render the building's floors. Optional/backward-compatible: if the
   * integrator never sets it, the floor indicator falls back to showing only the
   * self player's current floor.
   */
  building: BuildingSummary | null;
  /** The meeting room the local user is currently standing in, plus open call info. */
  roomCall: RoomCallS2C | null;
}

type Listener = (state: UiState) => void;
type GameListener = (game: ActiveGame | null) => void;

/** Both links in the HUD open an external video page. An unusable replacement
 * must also retire the old destination, including on older servers. */
function displayMeeting(meeting: MeetingInfo | null): MeetingInfo | null {
  if (!meeting || meeting.meetLink === undefined) return meeting;
  const { meetLink, ...withoutLink } = meeting;
  if (typeof meetLink !== "string") return withoutLink;
  try {
    const url = new URL(meetLink);
    if (url.protocol === "https:" || url.protocol === "http:") return meeting;
  } catch { /* Omit an invalid link. */ }
  return withoutLink;
}

function validDate(value: number): boolean {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime());
}

export class Store {
  private state: UiState;
  private requiredRevision?: number;

  get requiresBaseline(): boolean { return this.requiredRevision !== undefined; }

  /** HTTP cannot replace the room roster or decide who owns this floor. */
  requireBaseline(minimum: number): void {
    this.requiredRevision = Math.max(minimum, this.requiredRevision ?? 0);
    this.invalidateFloor();
  }

  canResumeAt(revision: number): boolean {
    return this.requiredRevision === undefined || revision >= this.requiredRevision;
  }
  private listeners = new Set<Listener>();
  private readonly gameListeners = new Set<GameListener>();
  private readonly gameOrder = new GameSeatOrder();
  private game: ActiveGame | null = null;
  private roomSequence = 0;
  private meetingRevision = 0;

  constructor(selfId: string) {
    this.state = {
      selfId,
      players: new Map(),
      events: new Map(),
      myMeeting: null,
      joinedMeetingId: null,
      get joinedMeeting() { return this.joinedMeetingId !== null; },
      floor: null,
      selfArea: null,
      interactPrompt: null,
      interactGameId: null,
      building: null,
      roomCall: null,
    };
  }

  get(): UiState {
    return this.state;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.state.selfArea = areaNameFor(this.state.floor, this.self());
    for (const fn of this.listeners) fn(this.state);
  }

  // --- mutators (pure data application, no presence/meeting logic) ---

  upsertPlayer(p: PlayerSnapshot): void {
    this.state.players.set(p.sessionId, { ...p });
    this.emit();
  }

  removePlayer(sessionId: string): void {
    this.state.players.delete(sessionId);
    this.emit();
  }

  movePlayer(sessionId: string, x: number, y: number, dir: Direction, moving: boolean): void {
    const p = this.state.players.get(sessionId);
    if (!p) return;
    // This store has no walking-pose field. A deliberate blocked press or
    // terminal idle can matter on the wire without changing any HUD data.
    void moving;
    if (p.x === x && p.y === y && p.dir === dir) return;
    p.x = x;
    p.y = y;
    p.dir = dir;
    this.emit();
  }

  teleportPlayer(sessionId: string, x: number, y: number): void {
    const p = this.state.players.get(sessionId);
    if (!p) return;
    p.x = x;
    p.y = y;
    this.emit();
  }

  setPresence(sessionId: string, presence: PresenceState, source: PresenceSource): void {
    const p = this.state.players.get(sessionId);
    if (!p) return;
    p.presence = presence;
    p.source = source;
    this.emit();
  }

  /**
   * Apply a player's OPT-IN physical-location tag (S2C.LOCATION / inline on a
   * snapshot). Pass `undefined` to clear it (sync turned off => no badge). This
   * is ORTHOGONAL to presence — it never touches `presence`/`source`. Pure data
   * application: privacy-wise the client mirrors only the transient Office/Remote
   * tag, never a location history (plan.md "presence, not surveillance").
   */
  setPlace(sessionId: string, place: "OFFICE" | "REMOTE" | undefined): void {
    const p = this.state.players.get(sessionId);
    if (!p) return;
    p.place = place;
    this.emit();
  }

  /** Patch only identity. A modal may outlive a move, a status change or an entire session. */
  updateProfile(sessionId: string, { name, department, avatarId }: Pick<PlayerSnapshot, "name" | "department" | "avatarId">): boolean {
    const current = this.state.players.get(sessionId);
    if (!current) return false;
    this.upsertPlayer({ ...current, name, department, avatarId });
    return true;
  }

  upsertEvent(event: SocialEvent): void {
    this.state.events.set(event.id, event);
    this.emit();
  }

  removeEvent(eventId: string): void {
    // EVENT_ENDED can also mean that this floor lost the offer. Only a
    // private replacement or a fresh baseline can retire a leave-only card.
    const card = this.state.events.get(eventId);
    if (!card || "leaveOnly" in card) return;
    this.state.events.delete(eventId);
    this.emit();
  }

  private applyJoinedEvents(joined: readonly JoinedEvent[]) {
    const { events } = this.state;
    for (const [id, event] of events) if ("leaveOnly" in event) events.delete(id);
    for (const { id, title } of joined) {
      if (!events.has(id)) events.set(id, { id, title, leaveOnly: true });
    }
  }

  setJoinedEvents({ sessionId, joinedEvents }: JoinedEventsPayload): void {
    if (this.state.selfId !== sessionId || !this.self()) return;
    this.applyJoinedEvents(joinedEvents);
    this.emit();
  }

  private replaceInvitation(meeting: MeetingInfo | null, meetingDisplayId?: string): void {
    this.state.myMeeting = displayMeeting(meeting);
    this.state.meetingDisplayId = meeting ? meetingDisplayId : undefined;
    this.meetingRevision = 0;
  }

  setMeeting(meeting: MeetingInfo | null, meetingDisplayId?: string): void {
    // Calendar edits for the same ID update the offer only. Leave still
    // refers to the seat the server previously confirmed.
    if (meeting?.id !== this.state.joinedMeetingId) this.state.joinedMeetingId = null;
    this.replaceInvitation(meeting, meetingDisplayId);
    this.emit();
  }

  /** Apply only the visible fields of an existing offer. A recovered meeting
   * with the same ID and room still has a different private display. */
  refreshMeeting(update: MeetingUpdatedPayload): void {
    const current = this.state.myMeeting;
    if (!current || !update || !this.state.meetingDisplayId ||
        current.id !== update.meetingId || this.state.meetingDisplayId !== update.meetingDisplayId ||
        !Number.isSafeInteger(update.revision) || update.revision <= this.meetingRevision ||
        typeof update.title !== "string" || !validDate(update.startTime) ||
        !validDate(update.endTime) || update.endTime <= update.startTime) return;
    this.meetingRevision = update.revision;
    const { title, startTime, endTime, meetLink, audience } = update;
    const { meetLink: oldLink, audience: oldAudience, ...meeting } = current;
    this.state.myMeeting = displayMeeting({
      ...meeting, title, startTime, endTime, ...(meetLink !== undefined && { meetLink }), ...(audience && { audience }),
    });
    this.emit();
  }

  setMeetingSeat(meetingId: string, joined: boolean): void {
    if (joined) {
      if (this.state.myMeeting?.id !== meetingId || this.state.joinedMeeting) return;
      this.state.joinedMeetingId = meetingId;
    } else {
      if (this.state.joinedMeetingId !== meetingId) return;
      this.state.joinedMeetingId = null;
    }
    this.emit();
  }

  /** Drop all stale invitation data. A temporary withdrawal still allows
   * Leave until the server confirms release, replacement or a real end. */
  clearMeeting(meetingId: string, unconfirmed = false): boolean {
    if (this.state.myMeeting?.id !== meetingId &&
        (unconfirmed || this.state.joinedMeetingId !== meetingId)) return false;
    this.replaceInvitation(null);
    if (!unconfirmed) this.state.joinedMeetingId = null;
    this.emit();
    return true;
  }

  setInteractPrompt(prompt: string | null, gameId?: string, action?: StationAction): void {
    if (!this.state.floor || (prompt === this.state.interactPrompt && (gameId ?? null) === this.state.interactGameId &&
        action === this.state.stationAction)) return;
    this.state.interactPrompt = prompt;
    this.state.interactGameId = gameId || null;
    this.state.stationAction = prompt ? action : undefined;
    this.emit();
  }

  /** Only the active player's overlay consumes these frames. The roster,
   * minimap and profile do not subscribe to the simulation clock. */
  subscribeGame(fn: GameListener): () => void {
    this.gameListeners.add(fn);
    fn(this.game);
    return () => this.gameListeners.delete(fn);
  }

  /** Return whether this frame confirms a local seat for the station prompt. */
  setGame(game: ActiveGame): boolean {
    const { selfId } = this.state;
    const seated = game.player1?.sessionId === selfId || game.player2?.sessionId === selfId;
    // Tolerate an older server sending unrelated tables at join or play.
    if (!seated && this.game?.id !== game.id) return false;
    if (!this.gameOrder.accept(game, selfId)) return false;
    this.game = seated ? game : null;
    for (const fn of this.gameListeners) fn(this.game);
    return seated;
  }

  private replaceFloor(
    self: PlayerSnapshot, { players, events, joinedEvents = [] }: Pick<FloorChangedPayload, "players" | "events" | "joinedEvents">,
  ): void {
    // Use fresh collections so readers cannot observe an old roster being emptied.
    const roster = new Map([[self.sessionId, { ...self }]]);
    for (const p of players) if (p.sessionId !== self.sessionId) roster.set(p.sessionId, { ...p });
    this.state.players = roster;
    this.state.events = new Map(events.map(e => [e.id, e]));
    this.applyJoinedEvents(joinedEvents);
    this.clearGeometry();
  }

  welcome(payload: WelcomePayload): void {
    this.requiredRevision = undefined;
    this.roomSequence = 0;
    this.state.roomCall = null;
    this.replaceFloor(payload.self, payload);
    this.replaceInvitation(payload.meeting, payload.meetingDisplayId);
    this.state.joinedMeetingId = null;
    this.state.building = payload.building ?? null;
    this.state.floor = legacyMap(payload);
    this.emit();
  }

  changeFloor(payload: FloorChangedPayload, building?: BuildingSummary): void {
    const self = this.self();
    if (!self) return;
    // Subscribers must not see a new summary with the preceding roster.
    if (building) {
      this.requiredRevision = undefined;
      this.state.building = building;
    }
    const { selfFloorId: floorId, x, y, dir } = payload;
    // The server may refresh the destination room before FLOOR_CHANGED.
    // Keep only that invitation. The HUD waits for accepted geometry to show it.
    if (this.state.roomCall?.floorId !== floorId) this.state.roomCall = null;
    this.replaceFloor({ ...self, floorId, x, y, dir }, payload);
    this.emit();
  }

  private clearGeometry(): void {
    this.state.floor = null;
    this.state.interactPrompt = null;
    this.state.interactGameId = null;
    this.state.stationAction = undefined;
  }

  invalidateFloor(building?: BuildingSummary): void {
    if (!this.state.floor && !building) return;
    this.clearGeometry();
    if (building) this.state.building = building;
    this.emit();
  }

  acceptFloor(floor: Floor): void {
    if (this.requiresBaseline || this.self()?.floorId !== floor.id) return;
    this.state.floor = floor;
    this.emit();
  }

  setRoomCall(p: RoomCallS2C | null): void {
    // A delayed card or clear cannot replace the room the user just entered.
    if (p?.sequence !== undefined) {
      if (!Number.isSafeInteger(p.sequence) || p.sequence <= this.roomSequence) return;
      this.roomSequence = p.sequence;
    } else if (p && this.roomSequence) return;
    this.state.roomCall = p?.roomName ? p : null;
    this.emit();
  }

  /** Roster for a fresh game scene, excluding the separately rendered self. */
  otherPlayers(): PlayerSnapshot[] {
    return [...this.state.players.values()].filter((p) => p.sessionId !== this.state.selfId);
  }

  self(): PlayerSnapshot | undefined {
    return this.state.players.get(this.state.selfId);
  }

  /** For display in the floor picker only. Never use this fallback to request geometry. */
  selfFloorId(): string {
    return this.self()?.floorId ?? "ground";
  }
}
