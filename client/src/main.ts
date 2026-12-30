// ---------------------------------------------------------------------------
// Client composition root. Wires the layers together and contains NO business
// logic itself (presence/meeting rules live server-side; the game renders; the
// HUD displays; this file just bridges network <-> game/HUD).
//
// Flow: show login -> connect (dev profile or OAuth token) -> on WELCOME boot
// the Phaser game + HUD -> translate every S2C message into game-handle / store
// mutations, and forward explicit user actions as C2S messages. Human agency:
// nothing here auto-teleports — Join buttons send JOIN_* only on user click.
//
// Resilience (plan Reliability): the Connection auto-reconnects with backoff.
// After a successful re-join the server sends a FRESH WELCOME with a NEW
// sessionId; we re-bootstrap idempotently (tear down the old game + store, then
// rebuild from the authoritative welcome). A connection banner reflects the
// live state; the login screen only returns when we are truly offline.
// ---------------------------------------------------------------------------

import { forgetLegacyHrLogin } from "./hr/credentials";
import {
  C2S,
  S2C,
  floorFromWire, playerFromWire, presenceFromWire, welcomeFromWire,
  type ChatBroadcastPayload,
  type Emote,
  type EmoteBroadcastPayload,
  type EventCreatedPayload,
  type EventEndedPayload,
  type EventUpdatedPayload,
  type MeetingEndedPayload,
  type MeetingSeatPayload,
  type MeetingStartedPayload,
  type PlayerJoinedPayload,
  type PlayerLeftPayload,
  type PlayerMovedPayload,
  type PlayerUpdatedPayload,
  type PlayerTeleportedPayload,
  type PresencePayload,
  type SetStatusPayload,
  type ToastPayload,
  type WelcomePayload,
  type GameUpdatePayload,
  type FloorChangedPayload,
  type BuildingUpdatedPayload,
  type LocationPayload,
  type FloorSyncCodePayload,
  type CallRingS2C,
  type CallOffersS2C,
  type CallStateS2C,
  type CallDecisionS2C,
  type CallEndedS2C,
  type RoomCallS2C,
  type RtcSignalS2C,
  type WhiteboardStateChunkS2C,
  type WhiteboardUpdateS2C,
  type WhiteboardClearS2C,
  type WhiteboardRejectedS2C,
  type WhiteboardReadyS2C,
  type WhiteboardAckS2C,
  type Department,
} from "@pixeloffice/shared";
import { FloorSyncController, networkCheck } from "./floor-sync";
import type { ExitReason } from "./auth/sign-in";
import { Connection, isRejectedJoin, serverHttpBase } from "./net/connection";
import { createOfficeGame, type OfficeGameHandle } from "./game";
import { Store } from "./ui/state";
import { onFloor } from "./floor-display";
import { localStep, receivePublication, receiveTeleport } from "./live-floor";
import { FloorView, fetchBuilding } from "./floor-view";
import {
  createLogin,
  type JoinSubmission,
} from "./ui/login";
import { persistLoginProfile } from "./auth/guest-preferences";
import { ProfileEditor } from "./ui/profile";
import { createHud, type HudHandle } from "./ui/hud";
import { Toasts } from "./ui/toasts";
import { createAdmin } from "./ui/admin";
import { mountOfficeChat } from "./ui/office-chat";
import { mountAttendance } from "./ui/attendance";
import { mountCalendarConnect } from "./ui/calendar-connect";
import { integrationPolicy, linkedHrForOfficeLogout, OfficeIntegrationWidgets } from "./integrations/office-integrations";
import { mountEmoteBar, type EmoteBarHandle } from "./ui/emote-bar";
import { mountProfileCard, type ProfileCardHandle } from "./ui/profile-card";
import { mountMinimap, type MinimapHandle } from "./ui/minimap";
import { mountSettings, readHideNpcs, type SettingsHandle } from "./ui/settings";
import { mountOnboarding, type OnboardingHandle } from "./ui/onboarding";
import { OfficeInputLocks } from "./input-locks";
import { mountCompactViewport } from "./ui/compact-viewport";
import { createMapStudio } from "./ui/map-studio";
import { StudioSession } from "./studio/session";
import { exportFeedback } from "./studio/map-download";
import { mountCallPanel, type CallPanelHandle } from "./ui/call-panel";
import { mountWhiteboard, type WhiteboardHandle } from "./ui/whiteboard";

export function bootOffice(): void {
  if (typeof Notification !== "undefined" && Notification.permission === "default") {
    void Notification.requestPermission();
  }
  document.body.classList.remove("public-route");
  document.body.classList.add("office-route");

const gameRoot = document.getElementById("game-root")!;
const hudRoot = document.getElementById("hud-root")!;
const loginRoot = document.getElementById("login-root")!;
// Persistent settings and tour controls must not receive keyboard focus
// behind sign-in or the update screen. Only a fresh welcome releases them.
hudRoot.inert = true;

// Bottom-left widget stack. The calendar-connect + attendance cards are
// independently mounted (and self-hide when their integration is absent), but
// they share the bottom-left corner with the chat input. Anchoring them at fixed
// `bottom` offsets made them overlap each other when both were visible (their
// heights vary). Instead we mount both into ONE flex column anchored just above
// the chat region, so they stack cleanly regardless of height and never collide.
// Persists across reconnects (a HUD-root sibling, like toasts/banner).
const bottomLeftStack = document.createElement("div");
bottomLeftStack.id = "hud-bl-stack";
hudRoot.appendChild(bottomLeftStack);

const toasts = new Toasts(hudRoot);

// Strip Calendar consent separately from the sign-in return before mounting the card.
function consumeCalendarFragment(): boolean {
  const hash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
  if (!hash) return false;
  const params = new URLSearchParams(hash);
  if (params.get("calendar") !== "connected") return false;
  history.replaceState(null, "", location.pathname + location.search);
  return true;
}
const returnedFromCalendarConnect = consumeCalendarFragment();
// Guard so a reconnect re-boot does not re-toast the calendar-connected message.
let calendarToastShown = false;

const login = createLogin({
  parent: loginRoot,
  onSubmit: (opts) => void start(opts),
});

// Live UI handles for the current session. Recreated on each (re)boot so a
// reconnect (fresh sessionId) starts from the server's authoritative truth.
let game: OfficeGameHandle | null = null;
let hud: HudHandle | null = null;
const integrationWidgets = new OfficeIntegrationWidgets();
let compactViewport: ReturnType<typeof mountCompactViewport> | null = null;
let store: Store | null = null;
let storeUnsubscribe: (() => void) | null = null;
let admin: ReturnType<typeof createAdmin> | null = null;

function disposeAdmin() {
  admin?.destroy();
  admin = null;
}
let selfId = ""; // current sessionId; refreshed on every WELCOME
let activeConn: Connection | null = null; // current Connection; closed on relogin

// New social/navigation widgets. The emote bar + profile card are rebuilt per
// session (they bind to the live HUD/connection); the settings popover and
// onboarding tour mount ONCE and persist across reconnects, reading
// the live game handle lazily. The minimap is rebuilt per session (it binds to
// the current store) but its collapsed state persists in localStorage.
let emoteBar: EmoteBarHandle | null = null;
let profileCard: ProfileCardHandle | null = null;
let minimap: MinimapHandle | null = null;
let settings: SettingsHandle | null = null;
const floorSync = new FloorSyncController({
  send: payload => activeConn?.send(C2S.SET_LOCATION_SYNC, payload),
  render: view => settings?.renderFloorSync(view),
});
let onboarding: OnboardingHandle | null = null;
// Keep a local editing session across a reconnect. Logout discards it.
const studio = new StudioSession();
// Call sessions (voice/video conferences and 1:1 calls). Rebuilt per session
// (binds to the live connection). C2S goes over the live connection; the S2C
// relay messages are routed in here from the bridge below. Media flows over
// LiveKit when configured, else P2P mesh WebRTC.
let callPanel: CallPanelHandle | null = null;
// Per-department collaborative whiteboards. Rebuilt per session (binds to the
// live store + connection). Strokes sync through the server; never floor-scoped.
let whiteboard: WhiteboardHandle | null = null;

let floorView: FloorView | null = null;
const retryMap = document.createElement("button");
retryMap.type = "button";
retryMap.className = "map-retry";
retryMap.textContent = "Map unavailable. Retry loading";
retryMap.hidden = true;
retryMap.addEventListener("click", () => void floorView?.show("retry"));
const waitingMap = document.createElement("div");
waitingMap.className = "map-retry map-waiting";
waitingMap.setAttribute("role", "status");
waitingMap.hidden = true;
waitingMap.textContent = "Map paused. Waiting for an updated office map.";
hudRoot.append(retryMap, waitingMap);

const inputLocks = new OfficeInputLocks();
const chat = mountOfficeChat(hudRoot, focused => inputLocks.set("chat", focused));
const profileEditor = new ProfileEditor(
  open => inputLocks.set("profile", open),
  () => toasts.show("Your session ended. Unsaved profile edits were discarded."),
);

// A camera pan lasts until it times out, is cancelled or loses its target.
const followChip = document.createElement("div");
followChip.className = "follow-chip";
followChip.hidden = true;
hudRoot.appendChild(followChip);
let following: string | null = null;

function clearFollowChip(): void {
  if (!following) return;
  following = null;
  followChip.hidden = true;
  followChip.textContent = "";
}
function renderFollowChip(): void {
  if (!following || !store) return;
  const p = store.get().players.get(following);
  if (!p || !onFloor(store.get().floor, p) || (p.isNpc && readHideNpcs())) return clearFollowChip();
  const label = "Viewing → " + (p.sessionId === selfId ? "you" : p.name);
  if (followChip.textContent !== label) followChip.textContent = label;
  followChip.hidden = false;
}

/** True when a modal/popover/typed field would swallow a 1-4 keypress. */
function emoteKeysBlocked(): boolean {
  if (inputLocks.locked) return true;
  const ae = document.activeElement as HTMLElement | null;
  if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable)) {
    return true;
  }
  // Also check overlays that do not use input locks.
  return !!document.querySelector(
    ".settings-pop:not([hidden]), .profile-card:not([hidden]), .onboard-overlay:not([hidden])",
  );
}

// Global keys-1-4 → emote. Registered ONCE (module scope); defers to the live
// emoteBar handle and the focus/modal guard above so it never fires while typing.
let blockedEmoteRepeats = new Set<string>();
window.addEventListener("keydown", (e) => {
  if (e.key < "1" || e.key > "4") return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (!emoteBar || emoteKeysBlocked()) return;
  // A fresh digit must not re-enable a different one held across Find.
  if (e.repeat && blockedEmoteRepeats.has(e.key)) return;
  blockedEmoteRepeats.delete(e.key);
  emoteBar.triggerIndex(Number(e.key) - 1);
});

async function start(opts: JoinSubmission): Promise<void> {
  // Only finish() may return to sign-in. A duplicate submission cannot
  // replace a pending matchmaking request that has no cancellation handle.
  if (activeConn) return;
  floorSync.reset();
  toasts.clearOfficeUpdates();
  chat.clear();
  integrationWidgets.dispose();
  const conn = new Connection();
  const attendanceReview = { required: false };
  activeConn = conn;

  // Detach this owner before close() can synchronously notify listeners.
  function finish(reason: ExitReason, linkedHr = false) {
    if (activeConn !== conn) return;
    activeConn = null;
    conn.close();
    chat.clear();
    floorSync.reset(false);
    teardown();
    hudRoot.inert = true;
    login.recover(reason, opts.token, linkedHr);
  }

  conn.onState(state => {
    if (conn !== activeConn) return;
    if (state === "offline") {
      if (conn.updateRequired) return finish("incompatible");
      return finish(conn.sessionExpired ? "expired" : conn.authRejected ? "rejected" : "interrupted");
    }
    if (state === "stalled") {
      const current = () => activeConn === conn && conn.connectionState === "stalled";
      const reload = () => { if (current()) location.reload(); };
      const draft = studio.current;
      login.setJoinDelay(reload);
      chat.setJoinDelay(reload, draft?.dirty ? () => {
        if (!current() || draft !== studio.current) return "";
        const result = draft.exportCopy();
        return result === "preparation-failed" ? "Couldn’t prepare the map. Try again." : exportFeedback[result];
      } : undefined);
      return;
    }
    if (state !== "connecting") {
      login.setJoinDelay();
      chat.setJoinDelay();
    }
    if (state === "reconnecting") {
      // No previous presence, actions or game input while waiting for a fresh
      // office. Keep only the local draft and the suspended Studio workspace.
      teardownSession();
      chat.pause();
    }
  });

  // Register the WELCOME handler BEFORE connect so we never miss it. It is NOT
  // one-shot: the first welcome boots; every later (reconnect) welcome re-seeds.
  let bootAttempt = 0;
  conn.on<WelcomePayload>(S2C.WELCOME, (welcome) => {
    const attempt = ++bootAttempt;
    const logout = () => finish("logout", linkedHrForOfficeLogout(welcome.self.userId, integrationPolicy(welcome.integrations)));
    void boot(conn, welcome, attendanceReview, logout, opts.token).catch(() => {
      if (attempt !== bootAttempt || conn !== activeConn || conn.connectionState !== "online" ||
        conn.sessionId !== welcome.self.sessionId) return;
      finish("interrupted");
    });
  });

  conn.onError(() => {
    if (conn === activeConn && conn.connectionState === "online") toasts.show("Office connection interrupted.", "broadcast");
  });
  conn.onLeave(() => {
    if (conn !== activeConn) return;
    studio.suspend();
    floorSync.disconnected();
  });

  // Register the S2C bridge ONCE per Connection, here (not in boot). Connection
  // retains + re-attaches handlers across its OWN reconnects, and a full
  // offline->relogin builds a brand-new Connection that gets its own bridge.
  // Handlers read the live game/store/selfId module refs, so they target the
  // current session correctly after each WELCOME re-seed.
  registerBridge(conn);

  try {
    await conn.connect(opts, opts.token);
  } catch (err) {
    finish(isRejectedJoin(err) ? "rejected" : "interrupted");
  }
}

async function boot(
  conn: Connection, wire: WelcomePayload, attendanceReview: { required: boolean },
  logout: () => void, token?: string,
): Promise<void> {
  if (conn !== activeConn) return;
  const welcome = welcomeFromWire(wire);
  // On a reconnect welcome the sessionId changed: tear down the old game/HUD
  // and rebuild from the authoritative welcome (rare path — clarity over micro-
  // optimization). Idempotent: clears stale avatars + store before re-seeding.
  const account = token ? welcome.self.userId : null;
  chat.welcome(conn, account);
  const enableStudio = studio.welcome(conn, account, welcome.canManageOffice, welcome.building?.storeId, welcome.draftStoreId);
  teardownSession();

  selfId = welcome.self.sessionId;
  const localStore = new Store(selfId);
  store = localStore;

  localStore.welcome(welcome);
  const initial = localStore.get().floor;
  gameRoot.style.visibility = initial ? "" : "hidden";

  // Bind the inbox before Phaser boots so early private rings reach this session.
  // A delayed teardown must never send media or Leave on a replacement socket.
  const ownsCall = () => store === localStore && conn === activeConn &&
    conn.connectionState === "online" && conn.sessionId === selfId;
  let callChoices = false;
  const calls = callPanel = mountCallPanel(hudRoot, {
    onChoicesChange(visible) {
      if (!ownsCall() || callChoices === visible) return;
      callChoices = visible;
      hud?.refreshRoomCall();
    },
    getSelfId: () => selfId,
    explicitCalls: welcome.explicitCalls,
    requestOffers: p => { if (ownsCall()) conn.send(C2S.CALL_OFFERS, p); },
    sendJoin: p => { if (ownsCall()) conn.send(C2S.CALL_JOIN, p); },
    sendStart: p => { if (ownsCall()) conn.send(C2S.CALL_START_ROOM, p); },
    fetchBase: serverHttpBase(),
    sendInvite: (p) => { if (ownsCall()) conn.send(C2S.CALL_INVITE, p); },
    sendAnswer: (p) => { if (ownsCall()) conn.send(C2S.CALL_ANSWER, p); },
    sendLeave: (p) => { if (ownsCall()) conn.send(C2S.CALL_LEAVE, p); },
    sendSignal: (p) => { if (ownsCall()) conn.send(C2S.RTC_SIGNAL, p); },
    ringNotice: m => toasts.show(m, "info"),
    toast: (m) => toasts.show(m, "info"),
  });

  // Boot the Phaser game (it owns/controls the local avatar).
  const localGame: OfficeGameHandle = await createOfficeGame({
    parent: gameRoot,
    self: welcome.self,
    floor: initial ?? undefined,
    waitForFloor: !initial,
    onLocalMove: (x, y, dir, moving) => {
      if (store !== localStore || activeConn !== conn || conn.connectionState !== "online" ||
          conn.sessionId !== selfId) return;
      const step = localStep(localStore, { x, y, dir, moving });
      if (!step) return;
      conn.send(C2S.MOVE, step);
      // Mirror locally so the roster's "current area" tracks self movement.
      localStore.movePlayer(selfId, x, y, dir, moving);
      // Locate is camera-only: as soon as the user walks, stop "following" and
      // let onboarding step 1 auto-advance on the first real movement.
      if (moving) {
        clearFollowChip();
        onboarding?.notifyMoved();
      }
    },
    onInteractPrompt: (prompt, gameId) => localStore.setInteractPrompt(prompt, gameId),
    onGameInteract: (gameId) => {
      conn.send(C2S.JOIN_GAME, { gameId });
    },
    // Walking to a department's white table + [E] opens that team's Excalidraw
    // board. The board overlay is created lazily by the whiteboard controller.
    onWhiteboardInteract: (department) => {
      if (store === localStore && activeConn === conn) whiteboard?.open(department as Department);
    },
    // Double-clicking the local avatar opens the profile modal. The same editor
    // is reachable from the HUD status menu's "Edit profile" item (wired below)
    // so it is not solely behind the easy-to-miss double-click gesture.
    onProfileOpen: () => openSelfProfileEditor(),
    onLocateEnd: () => { if (store === localStore) clearFollowChip(); },
  });
  if (store !== localStore || activeConn !== conn || conn.connectionState !== "online" || conn.sessionId !== selfId) {
    localGame.destroy();
    return;
  }
  game = localGame;
  inputLocks.attach(localGame);

  // Open the LOCAL user's profile editor. Shared by the scene's double-click
  // gesture and the HUD status menu's "Edit profile" item so editing your
  // identity is discoverable, not solely behind the easy-to-miss double-click.
  function openSelfProfileEditor(): void {
    const self = localStore.self();
    if (!self || activeConn !== conn || store !== localStore ||
        conn.connectionState !== "online" || conn.sessionId !== self.sessionId) return;
    profileEditor.open({
      parent: hudRoot,
      account: token && typeof welcome.accountIdEligible === "boolean" ?
        { id: welcome.self.userId, eligible: welcome.accountIdEligible } : undefined,
      current: { name: self.name, department: self.department, avatarId: self.avatarId },
      onSave: (draft) => {
        if (activeConn !== conn || store !== localStore || game !== localGame ||
            conn.connectionState !== "online" || conn.sessionId !== self.sessionId) return;
        if (!localStore.updateProfile(self.sessionId, draft)) return;
        conn.send(C2S.UPDATE_PROFILE, draft);
        // Keep reconnects + the next session in sync with the edit.
        conn.updateJoinProfile(draft);
        persistLoginProfile(draft, !!token);
        // Optimistic local apply; the server also broadcasts PLAYER_UPDATED.
        if (localStore.get().floor) localGame.updatePlayer(self.sessionId, draft);
      },
      onLogout: () => {
        if (activeConn !== conn || store !== localStore) return;
        if (studio.current?.dirty && !confirm("Signing out discards your local map edits. Sign out anyway?")) return;
        disposeCallSurfaces();
        forgetLegacyHrLogin();
        studio.clear();
        floorSync.reset();
        logout();
      },
    });
  }

  // Messages can arrive while Phaser boots. Use the live roster.
  for (const p of localStore.otherPlayers()) {
    if (onFloor(localStore.get().floor, p)) localGame.addPlayer(p);
  }

  // Build the HUD now that we can wire its actions to the connection + game.
  hud = createHud(hudRoot, localStore, {
    onSetStatus: (state: SetStatusPayload["state"]) => conn.send(C2S.SET_STATUS, { state }),
    onJoinEvent: (eventId) => conn.send(C2S.JOIN_EVENT, { eventId }),
    onLeaveEvent: (eventId) => conn.send(C2S.LEAVE_EVENT, { eventId }),
    onJoinMeeting: ({ id: meetingId, roomName, roomFloorId }) => {
      conn.send(C2S.JOIN_MEETING, { meetingId, roomName, roomFloorId });
      if (!welcome.confirmsMeetingSeats) localStore.setMeetingSeat(meetingId, true);
    },
    onLeaveMeeting: (meetingId) => {
      conn.send(C2S.LEAVE_MEETING, { meetingId });
      if (!welcome.confirmsMeetingSeats) localStore.setMeetingSeat(meetingId, false);
    },
    onGameOpenChange: open => inputLocks.set("game", open),
    onPuzzleOpenChange: open => inputLocks.set("puzzle", open),
    hasCallChoices: () => callChoices,
    onMenuOpenChange: open => inputLocks.set("hudMenu", open),
    onTeamFindFocus: active => {
      if (active) blockedEmoteRepeats = new Set(["1", "2", "3", "4"]);
      inputLocks.set("teamFind", active);
    },
    onLeaveGame: (gameId) => conn.send(C2S.LEAVE_GAME, { gameId }),
    onGameInput: (gameId, input, turnId) => conn.send(C2S.GAME_INPUT, { gameId, input, turnId }),
    onJoinGame: (gameId, mode, turnId) => conn.send(C2S.JOIN_GAME, { gameId, mode, turnId }),
    onLocate: (sessionId) => locate(sessionId),
    onOpenProfile: (sessionId) => openProfile(sessionId),
    callSnapshot: calls.snapshot,
    onRoomCall: calls.room,
    onEditSelfProfile: () => openSelfProfileEditor(),
    isNpcHidden: () => readHideNpcs(),
    // Camera-only "Find the elevator": pan to the nearest portal on the current
    // floor. Never moves the avatar (human agency — the player walks in to ride).
    onLocateElevator: () => {
      if (localStore.get().floor?.portals?.length) localGame.panToNearestPortal();
    },
  });

  const localHud = hud;
  storeUnsubscribe = localStore.subscribe(state => {
    renderFollowChip();
    const visibility = state.floor ? "" : "hidden";
    if (gameRoot.style.visibility !== visibility) gameRoot.style.visibility = visibility;
    localHud.render();
    minimap?.render();
    profileCard?.render();
  });

  admin = createAdmin(hudRoot, {
    manage: welcome.canManageOffice === true,
    store: localStore,
    token: token ?? null,
    base: serverHttpBase(),
    isCurrent: () => activeConn === conn && store === localStore &&
      conn.connectionState === "online" && conn.sessionId === welcome.self.sessionId,
    onOpenChange: open => inputLocks.set("admin", open),
    onInterrupted: () => toasts.show("Submission unconfirmed. Check the office and your calendar before retrying."),
  });
  // Optional controls belong to this exact WELCOME, not a live lookup
  // of the next room's session. Missing flags retain legacy discovery; false
  // mounts no DOM, handlers, timer, or requests for that feature.
  const policy = integrationPolicy(welcome.integrations);
  const ownsIntegrations = () => activeConn === conn && store === localStore &&
    conn.connectionState === "online" && conn.sessionId === welcome.self.sessionId;
  integrationWidgets.replace(policy, {
    calendar: () => mountCalendarConnect(bottomLeftStack, {
      fetchBase: serverHttpBase(), sessionId: welcome.self.sessionId, token,
      offered: policy.googleCalendar, isCurrent: ownsIntegrations,
      onConnected: () => {
        if (returnedFromCalendarConnect && !calendarToastShown) {
          calendarToastShown = true;
          return toasts.showCalendarConnected();
        }
      },
    }),
    attendance: onOpenChange => mountAttendance(bottomLeftStack, {
      fetchBase: serverHttpBase(), userId: welcome.self.userId, sessionId: welcome.self.sessionId,
      token, review: attendanceReview, offered: policy.attendance, hrSignInOffered: policy.hrSignIn,
      isCurrent: ownsIntegrations, onOpenChange,
    }),
  }, open => inputLocks.set("attendance", open));

  // --- Round features: emote bar, profile card, minimap, settings, tour -----

  // Emote bar docks beside the chat input (inside the HUD's chat region). It is
  // rebuilt with the HUD each session. We never echo locally — the bubble shows
  // when S2C.EMOTE comes back from the server (handled in the bridge).
  // Joining a transport alone cannot enable chat. Wait until this exact
  // welcome owns the HUD, including when a previous boot finished late.
  chat.ready(text => activeConn === conn && store === localStore &&
    conn.trySend(welcome.self.sessionId, C2S.CHAT, { text }));
  emoteBar = mountEmoteBar(chat.bar, {
    onEmote: (emote: Emote) => conn.send(C2S.EMOTE, { emote }),
  });

  // Per-department Excalidraw whiteboard (per session). Opened by walking to a
  // department's white table and pressing [E]; locks avatar movement while open.
  const ownsBoard = () => store === localStore && conn === activeConn && conn.connectionState === "online"
    && conn.sessionId === welcome.self.sessionId;
  const sendBoard = (type: string, payload: unknown) => {
    if (!ownsBoard()) throw Error("Whiteboard disconnected");
    conn.send(type, payload);
  };
  const boardView = whiteboard = mountWhiteboard(hudRoot, {
    open: request => sendBoard(C2S.WHITEBOARD_OPEN, request),
    confirm: request => sendBoard(C2S.WHITEBOARD_CONFIRM, request),
    close: request => sendBoard(C2S.WHITEBOARD_CLOSE, request),
    update: request => sendBoard(C2S.WHITEBOARD_UPDATE, request),
    clear: request => sendBoard(C2S.WHITEBOARD_CLEAR, request),
    onOpenChange: open => inputLocks.set("whiteboard", open),
  });
  conn.on<WhiteboardReadyS2C>(S2C.WHITEBOARD_READY, p => { if (ownsBoard()) boardView.handleReady(p); });
  conn.on<WhiteboardAckS2C>(S2C.WHITEBOARD_ACK, p => { if (ownsBoard()) boardView.handleAck(p); });
  conn.on<WhiteboardStateChunkS2C>(S2C.WHITEBOARD_STATE_CHUNK, p => { if (ownsBoard()) boardView.handleStateChunk(p); });
  conn.on<WhiteboardUpdateS2C>(S2C.WHITEBOARD_UPDATE, p => { if (ownsBoard()) boardView.handleUpdate(p); });
  conn.on<WhiteboardClearS2C>(S2C.WHITEBOARD_CLEAR, p => { if (ownsBoard()) boardView.handleClear(p); });
  conn.on<WhiteboardRejectedS2C>(S2C.WHITEBOARD_REJECTED, p => { if (ownsBoard()) boardView.handleRejected(p); });

  // Profile card (per session — its Wave button emotes from the live connection).
  profileCard = mountProfileCard(calls.surface, localStore, {
    onOpenChange(open) {
      inputLocks.set("profileCard", open);
      calls.fit();
    },
    onWave: () => conn.send(C2S.EMOTE, { emote: "WAVE" }),
    onCall: calls.invite,
    callSnapshot: calls.snapshot,
    isNpcHidden: () => readHideNpcs(),
  });

  calls.subscribe(() => {
    if (!ownsCall()) return;
    profileCard?.render();
    hud?.refreshRoomCall();
  });

  // The per-session minimap batches visible store updates into one frame.
  // Clicking a painted dot pans the camera to that player.
  minimap = mountMinimap(hudRoot, localStore, {
    onLocate: (sessionId) => locate(sessionId),
    isNpcHidden: () => readHideNpcs(),
  });
  floorView = new FloorView({
    store: localStore,
    game: localGame,
    isActive: () => activeConn === conn && game === localGame && store === localStore,
    load: (signal) => fetchBuilding(serverHttpBase(), token ?? null, signal),
    onUnavailable: (failed) => {
      retryMap.hidden = !failed || localStore.requiresBaseline;
      waitingMap.hidden = !failed || !localStore.requiresBaseline;
    },
  });
  // A legacy single-floor server provides neither field nor a geometry route.
  if (!localStore.get().floor) void floorView.show("welcome");

  // Settings popover + onboarding tour mount ONCE and persist across reconnects
  // and read the LIVE game handle lazily through the `game` ref,
  // so a reconnect that rebuilds the game keeps them working.
  if (!settings) {
    settings = mountSettings(hudRoot, {
      onZoom: (zoom) => game?.setZoom(zoom),
      onReducedMotion: (on) => game?.setReducedMotion(on),
      onHideNpcs: (hidden) => {
        game?.setNpcVisibility(!hidden);
        // Roster + minimap read readHideNpcs() live; re-render to reflect it.
        hud?.render();
        minimap?.render();
        profileCard?.render();
      },
      onLocationSync: enabled => floorSync.enable(enabled),
      onLocationRequest: kind => floorSync.request(kind),
      onShowTour: () => onboarding?.start(),
    });
  }
  if (!onboarding) {
    onboarding = mountOnboarding(hudRoot);
  }
  enableStudio(room =>
    createMapStudio(hudRoot, {
      storage: { base: serverHttpBase(), token: token ?? null, room },
      texture: key => game?.texture(key) ?? null,
      onOpenChange: open => inputLocks.set("studio", open),
    }),
  );
  compactViewport = mountCompactViewport(hudRoot, gameRoot, {
    resizeGame: () => localGame.refreshViewport(),
    onInputLock: open => inputLocks.set("compactHud", open),
    onLabelObstacles: rects => localGame.setLabelObstacles(rects),
    onInvitationPriority: defer => minimap?.deferForInvitation(defer),
    onSettled: () => { localHud.fitMenus(); settings?.fitPopup(); onboarding?.fit(); calls.fit(); },
  });
  // Re-apply persisted settings to the freshly-built game handle every boot
  // (the game is recreated on each WELCOME, so zoom/motion/NPC must be re-pushed).
  settings.applyToGame();

  floorSync.connected(selfId, token ? welcome.self.userId : undefined, networkCheck(serverHttpBase(), token));

  login.hide();
  hudRoot.inert = false;

}

// ----------------------------------------------------------------------
// Locate + profile helpers (camera-only; never move an avatar — agency rule).
// ----------------------------------------------------------------------

/** Pan the CAMERA to a player, flash their roster row, and show the follow chip
 *  (which clears on the user's next local movement). Never moves any avatar. */
function locate(sessionId: string): void {
  if (!game || !store) return;
  const p = store.get().players.get(sessionId);
  if (!p || !onFloor(store.get().floor, p) || (p.isNpc && readHideNpcs())) return;
  game.panToPlayer(sessionId);
  hud?.flashRow(sessionId);
  following = sessionId;
  renderFollowChip();
}

/** Open the profile card for a player from the live store snapshot. */
function openProfile(sessionId: string): void {
  if (!store || !profileCard) return;
  profileCard.open(sessionId);
}

// ----------------------------------------------------------------------
// S2C message bridge. Registered once per Connection in start(). Handlers are
// retained by Connection and auto re-attached after its own reconnects; they
// read the live `game`/`store`/`selfId` module refs so a re-seed (each WELCOME)
// targets the current session correctly.
// ----------------------------------------------------------------------
function registerBridge(conn: Connection): void {
  const ownsUpdates = () => conn === activeConn && !!store &&
    conn.connectionState === "online" && conn.sessionId === store.get().selfId;

  conn.on<PlayerJoinedPayload>(S2C.PLAYER_JOINED, (payload) => {
    if (activeConn !== conn || !store) return;
    const player = playerFromWire(payload.player);
    store.upsertPlayer(player);
    if (onFloor(store.get().floor, player)) game?.addPlayer(player);
    if (ownsUpdates()) toasts.showArrival(player.name);
  });

  conn.on<PlayerLeftPayload>(S2C.PLAYER_LEFT, ({ sessionId }) => {
    if (activeConn !== conn || !store) return;
    store.removePlayer(sessionId);
    if (store.get().floor) game?.removePlayer(sessionId);
  });

  conn.on<PlayerUpdatedPayload>(S2C.PLAYER_UPDATED, ({ sessionId, name, department, avatarId }) => {
    if (activeConn !== conn || !store) return;
    const identity = { name, department, avatarId };
    if (store.updateProfile(sessionId, identity) && store.get().floor) game?.updatePlayer(sessionId, identity);
  });

  conn.on<PlayerMovedPayload>(S2C.PLAYER_MOVED, ({ sessionId, x, y, dir, moving }) => {
    if (activeConn !== conn || !store) return;
    if (sessionId === selfId) return; // local avatar is authoritative client-side
    store.movePlayer(sessionId, x, y, dir, moving);
    if (store.get().floor) game?.movePlayer(sessionId, x, y, dir, moving);
  });

  conn.on<PlayerTeleportedPayload>(S2C.PLAYER_TELEPORTED, (payload) => {
    if (activeConn !== conn || !store || !receiveTeleport(store, payload)) return;
    const { sessionId, x, y } = payload;
    if (store.get().floor) game?.teleportPlayer(sessionId, x, y); // may target self (after a Join click)
  });

  conn.on<PresencePayload>(S2C.PRESENCE, ({ sessionId, state: presence, source, presenceUnavailable }) => {
    if (activeConn !== conn || !store) return;
    const state = presenceFromWire({ presence, source, presenceUnavailable });
    store.setPresence(sessionId, state, source);
    if (store.get().floor) game?.setPresence(sessionId, state);
  });

  conn.on<ChatBroadcastPayload>(S2C.CHAT, ({ sessionId, name, text }) => {
    if (!game) return;
    game.showChatBubble(sessionId, text);
    if (sessionId !== selfId) toasts.show(`${name}: ${text}`, "info");
  });

  // Emote broadcast (includes the sender): the game pops a bubble over the
  // emoting player's avatar. No local echo needed — this single path covers
  // self + everyone (presence, not surveillance: ephemeral, nothing stored).
  conn.on<EmoteBroadcastPayload>(S2C.EMOTE, ({ sessionId, emote }) => {
    game?.showEmote(sessionId, emote);
    const player = store?.get().players.get(sessionId);
    if (player && sessionId !== selfId) {
      const typeKey = String(emote).toUpperCase();
      const action =
        typeKey === "WAVE" ? "waved 👋" :
        typeKey === "THUMB" ? "gave a thumbs up 👍" :
        typeKey === "COFFEE" ? "wants a coffee break ☕" :
        typeKey === "HEART" ? "sent a heart ❤️" : "sent an emote";
      
      const msg = `${player.name} ${action}`;
      toasts.show(msg, "info");
      
      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        new Notification("PixelOffice", { body: msg });
      }
    }
  });

  conn.on<EventCreatedPayload>(S2C.EVENT_CREATED, ({ event }) => {
    if (ownsUpdates()) store?.upsertEvent(event);
  });
  conn.on<EventUpdatedPayload>(S2C.EVENT_UPDATED, ({ event }) => {
    if (!ownsUpdates()) return;
    if (event.participantIds.includes(selfId)) toasts.clearActionResults(event.id);
    store?.upsertEvent(event);
  });
  conn.on<EventEndedPayload>(S2C.EVENT_ENDED, ({ eventId }) => {
    if (!ownsUpdates()) return;
    toasts.clearActionResults(eventId);
    store?.removeEvent(eventId);
  });

  conn.on<MeetingStartedPayload>(S2C.MEETING_STARTED, ({ meeting }) => {
    if (activeConn !== conn || !store) return;
    // Agency rule: show the Join button, NEVER auto-teleport.
    const { myMeeting, joinedMeetingId } = store.get();
    const revised = myMeeting?.id === meeting.id;
    const recoveredSeat = !myMeeting && joinedMeetingId === meeting.id;
    store.setMeeting(meeting);
    if (recoveredSeat) {
      toasts.clearInvitation();
      return;
    }
    const state = store.get();
    const floor = state.building?.floors.find(f => f.id === meeting.roomFloorId);
    const location = meeting.roomName ? `in ${meeting.roomName}${floor ? " on " + floor.name : ""}` : "calendar only";
    const action = meeting.roomName && !state.joinedMeeting ? " Click Join when ready." : "";
    toasts.showInvitation(`${meeting.title} is ${revised ? "now" : "starting"} ${location}.${action}`);
  });
  conn.on<MeetingSeatPayload>(S2C.MEETING_SEAT, ({ meetingId, joined }) => {
    if (activeConn !== conn || !store) return;
    store.setMeetingSeat(meetingId, joined);
    if (joined && store.get().joinedMeetingId === meetingId) toasts.clearInvitation();
  });
  conn.on<MeetingEndedPayload>(S2C.MEETING_ENDED, (ended) => {
    if (activeConn !== conn || !store) return;
    if (store.clearMeeting(ended.meetingId, ended.unconfirmed)) toasts.withdrawInvitation(ended);
  });

  conn.on<ToastPayload>(S2C.TOAST, payload => {
    if (ownsUpdates()) toasts.receive(payload);
  });

  conn.on<GameUpdatePayload>(S2C.GAME_UPDATE, ({ game }) => {
    if (!store) return;
    store.setGame(game);
  });

  // OPT-IN physical-location tag changed for a co-located player (floor-scoped).
  // Branch on `cleared` FIRST: a cleared event means sync was turned OFF — drop the
  // badge (set place to absent), NEVER show "Remote" (the place hint on a cleared
  // event is a legacy fallback only). Otherwise apply the Office/Remote tag. For
  // SELF this is the confirmation the toggle took effect; turning sync off makes the
  // badge disappear immediately (honest + revocable). A consented floor move (when
  // enabling resolves to a different OFFICE floor) arrives as a separate
  // S2C.FLOOR_CHANGED, handled identically to an elevator crossing above.
  conn.on<LocationPayload>(S2C.LOCATION, ({ sessionId, place, cleared }) => {
    if (!store) return;
    store.setPlace(sessionId, cleared ? undefined : place);
  });

  conn.on<FloorSyncCodePayload>(S2C.FLOOR_SYNC_CODE, payload => {
    if (conn === activeConn) floorSync.receive(payload);
  });

  // Call session & WebRTC signaling bridge
  conn.on<CallOffersS2C>(S2C.CALL_OFFERS, payload => {
    if (activeConn === conn) callPanel?.handleOffers(payload);
  });
  conn.on<CallRingS2C>(S2C.CALL_RING, (payload) => {
    if (activeConn === conn) callPanel?.handleRing(payload);
  });
  conn.on<CallDecisionS2C>(S2C.CALL_DECISION, payload => {
    if (activeConn === conn) callPanel?.handleDecision(payload);
  });
  conn.on<CallStateS2C>(S2C.CALL_STATE, (payload) => {
    if (activeConn === conn) callPanel?.handleState(payload);
  });
  conn.on<CallEndedS2C>(S2C.CALL_ENDED, (payload) => {
    if (activeConn === conn) callPanel?.handleEnded(payload);
  });
  conn.on<RtcSignalS2C>(S2C.RTC_SIGNAL, (payload) => {
    if (activeConn === conn) callPanel?.handleSignal(payload);
  });
  conn.on<RoomCallS2C>(S2C.ROOM_CALL, (payload) => {
    if (activeConn === conn) store?.setRoomCall(payload);
  });

  conn.on<FloorChangedPayload>(S2C.FLOOR_CHANGED, (payload) => {
    if (activeConn !== conn || !store) return;
    toasts.clearActionResults();
    profileCard?.close();
    store.changeFloor(floorFromWire(payload));
    void floorView?.show("floor");
  });

  conn.on<BuildingUpdatedPayload>(S2C.BUILDING_UPDATED, (payload) => {
    if (activeConn !== conn || !store) return;
    const update = payload.floor ? { ...payload, floor: floorFromWire(payload.floor) } : payload;
    if (receivePublication(store, update) || store.requiresBaseline) {
      toasts.clearActionResults();
      void floorView?.show("publication");
    }
  });
}

function disposeCallSurfaces(): void {
  profileCard?.destroy();
  profileCard = null;
  callPanel?.destroy();
  callPanel = null;
}

/** Tear down the per-session game/HUD/store (used on reconnect + on offline). */
function teardownSession(): void {
  toasts.clearOfficeUpdates();
  toasts.clearInvitation();
  compactViewport?.destroy();
  compactViewport = null;
  disposeAdmin();
  inputLocks.detach();
  profileEditor.endSession();
  floorView?.dispose();
  floorView = null;
  retryMap.hidden = waitingMap.hidden = true;
  storeUnsubscribe?.();
  storeUnsubscribe = null;
  integrationWidgets.dispose();
  // Remove this room’s emotes without discarding the draft.
  emoteBar?.destroy();
  emoteBar = null;
  disposeCallSurfaces();
  whiteboard?.destroy();
  whiteboard = null;
  minimap?.destroy();
  minimap = null;
  clearFollowChip();
  hud?.destroy();
  hud = null;
  if (game) {
    game.destroy();
    game = null;
  }
  store = null;
}

/** Full teardown before the selected recovery view. */
function teardown(): void {
  studio.disconnect(
    retry => confirm(retry
      ? "Couldn’t prepare your map. Choose OK to try once more or Cancel to discard your unsaved edits."
      : "The office disconnected. Your unsaved map will close. Choose OK to download a copy or Cancel to discard these edits."),
    problem => alert(problem === "preparation-failed"
      ? "Couldn’t prepare a copy. The map will close and your unsaved edits will be discarded."
      : "We couldn’t confirm the download. Check your downloads for office-layout.json. The unsaved map will close."),
  );
  teardownSession();
}
}
