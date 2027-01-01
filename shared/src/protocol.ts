// ---------------------------------------------------------------------------
// Wire protocol between client and server (Colyseus message-based).
// This file is the single source of truth — both sides import from here.
// ---------------------------------------------------------------------------

import type {
  AvatarId,
  Department,
  Direction,
  Emote,
  MeetingInfo,
  PlayerSnapshot,
  PresenceSource,
  PresenceState,
  SocialEvent,
  SocialEventType,
  ActiveGame,
  WhiteboardElement,
} from "./types";

export const ROOM_NAME = "office";
export const DEFAULT_SERVER_PORT = 2567;
/** Realtime session reached its signed office deadline; reauthenticate, not reconnect. */
export const OFFICE_SESSION_EXPIRED_CLOSE_CODE = 4401;
/** A publishing office requires this exact protocol. This declaration is
 * compatibility metadata only. It grants no access or publishing rights. */
export const LIVE_LAYOUT_VERSION = 1;
/** Colyseus join rejection, distinct from auth failure and socket close codes. */
export const OFFICE_UPDATE_REQUIRED_JOIN_CODE = 4412;

// ---------------------------- client -> server ----------------------------

export const C2S = {
  MOVE: "move",
  SET_STATUS: "set-status",
  CHAT: "chat",
  EMOTE: "emote",
  JOIN_EVENT: "join-event",
  LEAVE_EVENT: "leave-event",
  JOIN_MEETING: "join-meeting",
  LEAVE_MEETING: "leave-meeting",
  JOIN_GAME: "join-game",
  LEAVE_GAME: "leave-game",
  GAME_INPUT: "game-input",
  /** Edit own profile (name / department / avatar) from the profile modal. */
  UPDATE_PROFILE: "update-profile",
  /**
   * OPT-IN physical-floor sync toggle. The user explicitly turns this ON in
   * Settings to let the server tag them OFFICE/REMOTE from their IP (and, when
   * OFFICE, move them to the detected floor). OFF by default. See
   * SetLocationSyncPayload + S2C.LOCATION + docs/SSID-FLOOR-SYNC.md.
   */
  SET_LOCATION_SYNC: "set-location-sync",
  /** Ring a player anywhere in the office (or pull them into the call you are in). */
  CALL_INVITE: "call-invite",
  /** Answer a ring: accept / reject / switch (drop current) / merge (one call). */
  CALL_ANSWER: "call-answer",
  /** Join an OPEN meeting-room call while standing in that room. */
  CALL_JOIN: "call-join",
  /** Start a meeting-room call and ring everyone else standing in that room. */
  CALL_START_ROOM: "call-start-room",
  /** Leave a call (or cancel a ring you started). */
  CALL_LEAVE: "call-leave",
  /** Reconcile this socket’s own outstanding invitations on page restoration. */
  CALL_OFFERS: "call-offers",
  /**
   * Opaque WebRTC SIGNALING (SDP offer/answer + ICE candidates) relayed to one
   * co-located peer. The `data` blob is opaque to the server — media never
   * touches it (P2P mesh). Relayed as S2C.RTC_SIGNAL. See RtcSignalC2S.
   */
  RTC_SIGNAL: "rtc-signal",
  /** Open a department whiteboard and request a full baseline. */
  WHITEBOARD_OPEN: "wb-open",
  /** Confirm a completed baseline or renew an established subscription. */
  WHITEBOARD_CONFIRM: "wb-confirm",
  /** Unsubscribe from a department whiteboard. */
  WHITEBOARD_CLOSE: "wb-close",
  /** Push changed Excalidraw elements to a department whiteboard (broadcast). */
  WHITEBOARD_UPDATE: "wb-update",
  /** Clear a department whiteboard (broadcast to viewers). */
  WHITEBOARD_CLEAR: "wb-clear",
} as const;

/** Options sent when joining the room (dev auth profile). */
export interface JoinOptions {
  /** Absent in clients without the complete live layout protocol. */
  liveLayoutVersion?: number;
  name: string;
  department: Department;
  avatarId: AvatarId;
  /** This client can apply private display updates without renewing an invitation. */
  meetingUpdates?: true;
  /** Only a client that can render the cooperative puzzle may take a seat. */
  windowWeave?: true;
  /** Can address placed copies of the original four games by station ID. */
  placedGames?: true;
}

/** Sent on every committed tile step (moving: true) and when the avatar
 * stops or faces a direction at its current tile (moving: false). */
export interface MovePayload {
  /** Where the client actually committed this step. Both absent on older clients. */
  layoutRevision?: number;
  floorId?: string;
  x: number; // tile coords
  y: number;
  dir: Direction;
  moving: boolean;
}

/** Manual status selection. AVAILABLE clears the manual override. */
export interface SetStatusPayload {
  state: "AVAILABLE" | "FOCUS" | "BREAK" | "AWAY";
}

export interface ChatPayload {
  text: string;
}

export interface EmotePayload {
  emote: Emote;
}

export interface JoinEventPayload {
  eventId: string;
}

export interface JoinMeetingPayload {
  meetingId: string;
  /** Echo the rendered destination. Legacy ID-only joins are limited to
   * a first uninterrupted, unchanged offer for the current session. */
  roomName?: string;
  roomFloorId?: string;
}

/** Edit the sender's own profile; each field optional, only valid ones apply. */
export interface UpdateProfilePayload {
  name?: string;
  department?: Department;
  avatarId?: AvatarId;
  /** Optional, local to the editing tab. Only that socket receives its result. */
  requestId?: number;
}

export interface ProfileSaveResultPayload {
  requestId: number;
  status: "saved" | "memory" | "guest" | "failed";
}

/** Explicit opt-in is scoped to one connection. A retry or pairing request
 *  refines an existing consent and must never enable an inactive session. */
export interface SetLocationSyncPayload {
  enabled: boolean;
  request?: "network" | "pair";
  /** Browser-local counter to ignore late replies after toggling. */
  consentId?: number;
  /** Echo the current private landing offer instead of requesting a new reading. */
  retryLanding?: number;
}

// ---------------------------- server -> client ----------------------------

export const S2C = {
  WELCOME: "welcome",
  PLAYER_JOINED: "player-joined",
  PLAYER_LEFT: "player-left",
  PLAYER_MOVED: "player-moved",
  PLAYER_TELEPORTED: "player-teleported",
  PRESENCE: "presence",
  CHAT: "chat",
  EMOTE: "emote",
  EVENT_CREATED: "event-created",
  EVENT_UPDATED: "event-updated",
  EVENT_ENDED: "event-ended",
  /** Private replacement of this session's off-floor leave controls. */
  JOINED_EVENTS: "joined-events",
  /**
   * Sent ONLY to a player after THEIR OWN avatar stepped onto a portal tile and
   * the server moved them to another floor (human agency: never automatic). It
   * carries the new floor id + the full set of players already on that floor so
   * the client can re-render the world. PLAYER_JOINED/LEFT inform the two
   * floors' other occupants of the crossing.
   */
  FLOOR_CHANGED: "floor-changed",
  MEETING_STARTED: "meeting-started",
  MEETING_UPDATED: "meeting-updated",
  MEETING_ENDED: "meeting-ended",
  MEETING_SEAT: "meeting-seat",
  TOAST: "toast",
  GAME_UPDATE: "game-update",
  /** A player changed their name / department / avatar (profile edit). */
  PLAYER_UPDATED: "player-updated",
  PROFILE_SAVE_RESULT: "profile-save-result",
  /**
   * A player's OPT-IN physical-location tag changed (they toggled floor sync).
   * Broadcast FLOOR-SCOPED like the other per-player updates. See LocationPayload
   * for how an OFF/"cleared" state is represented. Turning sync ON may be FOLLOWED
   * by a normal S2C.FLOOR_CHANGED if the detected floor differs (consented);
   * turning it OFF clears the tag and NEVER moves the avatar.
   */
  LOCATION: "location",
  /** Private reply to this connection only. Never put tickets or codes in logs or URLs. */
  FLOOR_SYNC_CODE: "floor-sync-code",
  /** Someone is calling you (see CallRingS2C). */
  CALL_RING: "call-ring",
  /** The roster of the call you are in changed (see CallStateS2C). */
  CALL_STATE: "call-state",
  CALL_DECISION: "call-decision",
  CALL_OFFERS: "call-offers",
  /** A call you were in / invited to is over for you (see CallEndedS2C). */
  CALL_ENDED: "call-ended",
  /** The meeting room you are standing in: who is here + any open room call. */
  ROOM_CALL: "room-call",
  /** Relayed WebRTC signaling from a co-located peer (see RtcSignalS2C). */
  RTC_SIGNAL: "rtc-signal",
  /** Full current state of a whiteboard, sent to a client when it opens one. */
  WHITEBOARD_STATE: "wb-state",
  /** Private refusal. No drawing data or identity is included. */
  WHITEBOARD_REJECTED: "wb-rejected",
  WHITEBOARD_READY: "wb-ready",
  WHITEBOARD_ACK: "wb-ack",
  /** A chunk of the full whiteboard state (for large boards). */
  WHITEBOARD_STATE_CHUNK: "wb-state-chunk",
  /** Changed elements another viewer made on a whiteboard. */
  WHITEBOARD_UPDATE: "wb-update",
  /** A whiteboard was cleared by a viewer. */
  WHITEBOARD_CLEAR: "wb-clear",
  /** Active building/map was updated live by Map Studio or admin. */
  BUILDING_UPDATED: "building-updated",
} as const;

export interface BuildingUpdatedPayload {
  activeBuildingId: string;
  building?: BuildingSummary;
  /** Reconcile the current tile, local roster (including NPCs) and events
   * together. Publication never moves a person to a different floor. */
  floor?: FloorChangedPayload;
}

/** The attempt belongs to one socket. Epoch and revision belong to the board.
 * Only older, unacknowledged clients omit this metadata. */
export interface WhiteboardCursor {
  attemptId: number;
  epoch: number;
  revision: number;
}

export interface WhiteboardConfirmC2S extends WhiteboardCursor {
  board: string;
  renew?: boolean;
}

export interface WhiteboardReadyS2C extends WhiteboardCursor {
  board: string;
}

export interface WhiteboardOperation extends WhiteboardCursor {
  operationId: number;
}

export type WhiteboardAckS2C = WhiteboardOperation & {
  board: string;
  action: "update" | "clear";
  duplicate?: boolean;
} & (
  | { result: "applied" | "noop"; elements: WhiteboardElement[] }
  | { result: "rejected"; reason: WhiteboardRejectedS2C["reason"] }
);

export interface WhiteboardRejectedS2C {
  board: string;
  attemptId?: number;
  action: "open" | "update" | "clear";
  reason: import("./whiteboard-wire").BoardDataIssue | "busy" | "rate" | "closed" | "delivery" | "cleared" | "resync";
}

export interface WhiteboardStateChunkS2C extends Partial<WhiteboardCursor> {
  board: string;
  chunkIndex: number;
  totalChunks: number;
  elements: WhiteboardElement[];
}

export type FloorSyncStatus =
  | "checking" | "code" | "paired" | "detected" | "unavailable" | "expired" | "busy" | "denied";

/** Existing clients understand code. New fields are optional on the wire.
 *  A code is issued only for an explicit pairing request, otherwise empty. */
export interface FloorSyncCodePayload {
  code: string;
  status?: FloorSyncStatus;
  consentId?: number;
  networkTicket?: string;
  expiresInMs?: number;
  paired?: boolean;
  canPair?: boolean;
  canCheck?: boolean;
  /** One attempt for this consent. The destination stays on the server. */
  retryLanding?: number;
}

/** A floor's identity as advertised to the client (no geometry — fetched via /api/maps). */
export interface FloorSummary {
  id: string;
  name: string;
  index: number;
}

/** The active building, summarized for the client (floor list, ordered by index). */
export interface BuildingSummary {
  /** Opaque binding for one live-publishing office boot. Never an access credential. */
  storeId?: string;
  /** Monotonic across publications, including switches to another plan. */
  revision?: number;
  id: string;
  name: string;
  floors: FloorSummary[];
}

/** Optional endpoint availability only, never individual provider connection,
 * permission, credential, tenant, employee or calendar details. Missing fields
 * support rolling deploys with older servers. */
export interface OfficeIntegrationCapabilities {
  hrSignIn?: boolean;
  attendance?: boolean;
  googleCalendar?: boolean;
}

export interface WelcomePayload {
  /** This room accepts placed game IDs for this session. */
  placedGames?: true;
  /** Server enforces explicit admission, including on the first page. */
  explicitCalls?: true;
  /** Sent only to this connection. Admin REST routes still authorize every request. */
  canManageOffice?: boolean;
  /** Manager-only draft routing on a non-publishing server. Never used for geometry. */
  draftStoreId?: string;
  /** Eligibility for copying one's own provider ID. Only in this user's welcome. */
  accountIdEligible?: boolean;
  /** This server confirms explicit meeting seats after checking availability. */
  confirmsMeetingSeats?: boolean;
  integrations?: OfficeIntegrationCapabilities;
  self: PlayerSnapshot;
  /**
   * All OTHER players currently ON THE SELF PLAYER'S FLOOR (self excluded).
   * Floor-scoped: the client only ever knows about co-located players. When a
   * player changes floors a FLOOR_CHANGED message replaces this set.
   */
  players: PlayerSnapshot[];
  /** Currently active social events (scoped to the self player's floor). */
  events: SocialEvent[];
  /** Only this session's memberships outside the visible offers. */
  joinedEvents?: JoinedEvent[];
  /** The local user's current meeting, if one is already in progress. */
  meeting: MeetingInfo | null;
  /** Identifies this session's current display only. Never sent with Join or Leave. */
  meetingDisplayId?: string;
  /**
   * The active building summary (floor list). OPTIONAL/backward-compatible: a
   * pre-multifloor client ignores it; a multifloor client renders the floor
   * picker from it. The current floor is `self.floorId`; full floor geometry is
   * fetched from `GET /api/maps/active`.
   */
  building?: BuildingSummary;
}

/**
 * Sent to a player after their OWN movement carried them through a portal. The
 * client tears down its current floor view and rebuilds from this payload. Other
 * players learn of the crossing via PLAYER_LEFT (old floor) + PLAYER_JOINED
 * (new floor). Human agency: only ever follows the player's own committed step.
 */
export interface FloorChangedPayload {
  /** The player's new floor id (matches self.floorId going forward). */
  selfFloorId: string;
  /** The player's new tile position on the destination floor. */
  x: number;
  y: number;
  dir: Direction;
  /** All OTHER players currently on the destination floor (self excluded). */
  players: PlayerSnapshot[];
  /** Active social events on the destination floor. */
  events: SocialEvent[];
  joinedEvents?: JoinedEvent[];
}

/** A private Leave action. No participants, seat, floor or invitation. */
export type JoinedEvent = Pick<SocialEvent, "id" | "title">;

export interface JoinedEventsPayload {
  sessionId: string;
  joinedEvents: JoinedEvent[];
}

export interface PlayerJoinedPayload {
  player: PlayerSnapshot;
}

export interface PlayerLeftPayload {
  sessionId: string;
}

/**
 * A player's OPT-IN physical-location tag changed (S2C.LOCATION). Broadcast
 * FLOOR-SCOPED (only co-located clients hear it), and also carried inline on
 * WELCOME/PLAYER_JOINED snapshots (PlayerSnapshot.place) so the badge shows
 * immediately on first paint.
 *
 * Representing OFF / "cleared":
 *   - `place: "OFFICE" | "REMOTE"` is sent while sync is ON.
 *   - When the user turns sync OFF the server sends `cleared: true` (and a
 *     best-effort `place: "REMOTE"` for older clients). On `cleared`, the client
 *     MUST treat the player's `place` as ABSENT (remove the badge) — do NOT show
 *     "Remote". The authoritative snapshot's `place` becomes undefined.
 */
export interface LocationPayload {
  sessionId: string;
  /** The current tag while sync is ON. On a cleared event this is the legacy hint only. */
  place: "OFFICE" | "REMOTE";
  /** True when sync was turned OFF: clear the badge (treat place as absent). */
  cleared?: boolean;
}

/** A player's display profile changed (name / department / avatar). */
export interface PlayerUpdatedPayload {
  sessionId: string;
  name: string;
  department: Department;
  avatarId: AvatarId;
}

export interface PlayerMovedPayload {
  sessionId: string;
  x: number;
  y: number;
  dir: Direction;
  moving: boolean;
}

/** Server moved a player instantly (e.g. user clicked Join on an event/meeting). */
export interface PlayerTeleportedPayload {
  /** A rejected step came from an obsolete view. When this baseline has
   * already arrived, it owns the correction and later user input wins. */
  supersededBy?: { revision: number; floorId: string };
  sessionId: string;
  x: number;
  y: number;
}

export interface PresencePayload {
  sessionId: string;
  state: PresenceState;
  source: PresenceSource;
  /** Same neutral, provider-independent marker as PlayerSnapshot. */
  presenceUnavailable?: true;
}

export interface ChatBroadcastPayload {
  sessionId: string;
  name: string;
  text: string;
}

export interface EmoteBroadcastPayload {
  sessionId: string;
  emote: Emote;
}

export interface EventCreatedPayload {
  event: SocialEvent;
}

export interface EventUpdatedPayload {
  event: SocialEvent;
}

export interface EventEndedPayload {
  eventId: string;
}

/** Sent only to participants. Client shows a "Join Meeting" button — NEVER auto-teleports. */
export interface MeetingStartedPayload {
  meeting: MeetingInfo;
  meetingDisplayId?: string;
}

/** Full display replacement for a current invitation. Omission retires the
 * previous link or audience label. Routing, recipients and seats never change. */
export interface MeetingUpdatedPayload extends Pick<MeetingInfo, "title" | "startTime" | "endTime" | "meetLink" | "audience"> {
  meetingId: string;
  meetingDisplayId: string;
  revision: number;
}

/** Private confirmation of an explicit seating action, independent of calendar presence. */
export interface MeetingSeatPayload {
  meetingId: string;
  joined: boolean;
}

export interface MeetingEndedPayload {
  meetingId: string;
  /** Private withdrawal: remove the old Join offer without claiming the
   * meeting ended when a complete calendar snapshot is unavailable. */
  unconfirmed?: true;
}

export interface ToastPayload {
  message: string;
  kind: "info" | "event" | "meeting" | "broadcast";
  /** Semantic source, independent of appearance. Older messages remain visual only. */
  purpose?: "announcement" | "action-result";
  /** A full event's already visible id, so joining it can retire its refusal. */
  eventId?: string;
  /** Presentation hint for social starts. Older servers send only the message and kind. */
  eventType?: SocialEventType;
}

export interface JoinGamePayload {
  gameId: string;
  /** Pool defaults to a group. The sole waiting player or forfeit winner
   * can also request "ai" in place without vacating their seat. */
  mode?: "ai" | "group";
  /** Echo the table shown for an in-place switch. Absent on initial join. */
  turnId?: number;
}

export interface LeaveGamePayload {
  gameId: string;
}

export interface GameInputPayload {
  gameId: string;
  /** Echo the displayed turn or match so delayed controls can be discarded. */
  turnId?: number;
  input: any;
}

export interface GameUpdatePayload {
  game: ActiveGame;
}

// ------------------------------- calls -------------------------------------
// Voice/video CALL SESSIONS. A session is a roster (participants + pending
// invites), owned by the server, reachable from anywhere in the office (no
// distance/floor gate). Media never touches the game server: it flows over
// LiveKit when configured, else a P2P mesh signalled through RTC_SIGNAL.
// PRIVACY (Constitution): the server never logs who called whom, for how long,
// or anything about call content.

/** What media a call carries. */
export type RtcCallKind = "audio" | "video";

/** A participant as the UI needs it (name resolved server-side). */
export interface CallParticipantInfo {
  sessionId: string;
  /** Ephemeral identifier for this admission, renewed even on same-call reentry. */
  membership?: string;
  name: string;
}

/** A local page lifecycle counter, echoed only to the requesting socket.
 * Helps restored tabs reject admissions initiated before pagehide. No authority. */
export interface CallPage {
  pageGeneration?: number;
  /** Unique within the initiating client session. Never shared with peers. */
  operationId?: number;
}

export interface CallCommand extends CallPage {
  /** Explicitly idle, or the exact active seat the requesting tab knows. */
  expected?: { callId: string; kind: RtcCallKind; membership: string } | null;
}

/** Private completion when no new admission was granted. A stale membership
 * is returned for exact retirement only. It never authorizes device access. */
export interface CallDecisionS2C {
  pageGeneration: number;
  operationId: number;
  outcome: "stale" | "unchanged" | "rejected";
  current?: { callId: string; membership: string };
  /** This same incoming offer is still pending after the rejected decision. */
  retry?: Pick<CallRingS2C, "callId" | "from" | "kind">;
}

export interface CallInviteC2S extends CallCommand {
  /** Start while idle or invite into the exact current admission. */
  intent?: "start" | "invite";
  /** Target player's sessionId (any floor, must be a human). */
  to: string;
  kind: RtcCallKind;
}

/**
 * accept — take the call (only valid when you are not already in one)
 * reject — decline
 * switch — leave your current call, then take this one
 * merge  — legacy value, always rejected without changing either call
 */
export type CallAnswer = "accept" | "reject" | "switch" | "merge";

export interface CallAnswerC2S extends CallCommand {
  callId: string;
  answer: CallAnswer;
  offerId?: string;
  rosterRevision?: number;
  kind?: RtcCallKind;
}

export interface CallJoinC2S extends CallCommand {
  callId: string;
  kind?: RtcCallKind;
  rosterRevision?: number;
}

export interface CallStartRoomC2S extends CallCommand {
  floorId?: string;
  /** Meeting-room area name the sender is standing in. */
  roomName: string;
  kind: RtcCallKind;
}

export interface CallLeaveC2S {
  callId: string;
  membership?: string;
}

export interface CallOffersC2S {
  pageGeneration: number;
}

export interface CallOffersS2C extends CallOffersC2S {
  sequence: number;
  offers: CallRingS2C[];
  /** A restored page must retire an unseen seat, never automatically use it. */
  current?: { callId: string; membership: string };
}

/** Shared upper bound on visible, actionable offers for one connection. */
export const MAX_CALL_OFFERS = 4;

export interface CallRingS2C {
  /** Suppress messages queued before the recipient's latest restoration. */
  pageGeneration?: number;
  /** Recipient-private. Audience changes invalidate the previous revision. */
  offerId?: string;
  rosterRevision?: number;
  /** Lifetime left on the server clock at delivery, also on restore. */
  remainingMs?: number;
  sequence?: number;
  callId: string;
  from: string;
  fromName: string;
  kind: RtcCallKind;
  /** Who is already in that call (so the card can read "Alice + 2 others"). */
  participants: CallParticipantInfo[];
}

export interface CallStateS2C extends CallPage {
  callId: string;
  /** Monotone within one receiving session, across calls and departures. */
  sequence?: number;
  kind: RtcCallKind;
  /** Everyone who has joined, including the recipient. */
  participants: CallParticipantInfo[];
  /** Invited, not yet answered (the caller's "Ringing…" line). */
  pending: CallParticipantInfo[];
  /** Set when this call is bound to a meeting room (open to that room's occupants). */
  roomName?: string;
}

export type CallEndReason = "left" | "rejected" | "cancelled" | "empty";

export interface CallEndedS2C {
  offerId?: string;
  expired?: boolean;
  callId: string;
  sequence?: number;
  membership?: string;
  reason: CallEndReason;
}

/**
 * The meeting room the RECIPIENT is standing in (per-recipient, not a broadcast).
 * `roomName: null` means "not in a meeting room" and clears the client's card.
 */
export interface RoomCallS2C {
  /** Ordered only within this receiving connection, including room clears. */
  sequence?: number;
  /** Actual admitted audience at rosterRevision. Never contains seat stamps or pending recipients. */
  participants?: Array<Pick<CallParticipantInfo, "name" | "sessionId">>;
  roomName: string | null;
  floorId: string | null;
  /** Humans currently standing in that room, including the recipient. */
  occupants: CallParticipantInfo[];
  /** The open call bound to this room, or null when nobody started one. */
  callId: string | null;
  kind?: RtcCallKind;
  rosterRevision?: number;
  /** True when the recipient is already a participant of `callId`. */
  joined: boolean;
}

/** Bind signaling to two specific admissions. Optional for older clients. */
export interface RtcMembership {
  callId?: string;
  fromMembership?: string;
  toMembership?: string;
}

/** C2S: opaque WebRTC signaling blob relayed to a peer in the SAME call. */
export interface RtcSignalC2S extends RtcMembership {
  to: string;
  /** Opaque to the server: `{ sdp }` or `{ candidate }`. */
  data: unknown;
}

/** S2C: relayed WebRTC signaling blob, with the originator identified. */
export interface RtcSignalS2C extends RtcMembership {
  from: string;
  data: unknown;
}

// ------------------------------- whiteboard --------------------------------
// Per-department collaborative whiteboards backed by Excalidraw. `board` is a
// Department name. The server stores the latest version of each element
// in-memory and relays changes to everyone currently viewing the same board
// (department-scoped, NOT floor-scoped — a team spans floors).

/** C2S: open (subscribe to) / close a department board. */
export interface WhiteboardOpenC2S {
  board: string;
  attemptId?: number;
}
export interface WhiteboardCloseC2S {
  board: string;
  attemptId?: number;
}

/** C2S: push the elements that changed locally (added/edited/deleted). */
export interface WhiteboardUpdateC2S extends Partial<WhiteboardOperation> {
  board: string;
  elements: WhiteboardElement[];
}

/** C2S: clear a board. */
export interface WhiteboardClearC2S extends Partial<WhiteboardOperation> {
  board: string;
}

/** S2C: the full current element set of a board (sent to the opener). */
export interface WhiteboardStateS2C extends Partial<WhiteboardCursor> {
  board: string;
  elements: WhiteboardElement[];
}

/** S2C: elements another viewer changed (added/edited/deleted). */
export interface WhiteboardUpdateS2C extends Partial<WhiteboardCursor> {
  board: string;
  elements: WhiteboardElement[];
}

/** S2C: a board was cleared. */
export interface WhiteboardClearS2C extends Partial<WhiteboardCursor> {
  board: string;
}
