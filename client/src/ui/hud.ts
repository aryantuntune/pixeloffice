// ---------------------------------------------------------------------------
// The DOM HUD overlay. Renders entirely from the Store (server-pushed facts):
// top bar (logo, current area, status pill + dropdown, Join Meeting button),
// right roster grouped by presence, "Happening now" events panel, and the
// bottom-left chat input. It NEVER computes presence — it displays pushed state.
// User actions (set status, join/leave event, join meeting, chat) are explicit
// and forwarded through callbacks (human-agency rule: no auto-actions).
// ---------------------------------------------------------------------------

import { fitCompactMenu } from "./compact-viewport";
import {
  type ActiveGame,
  type MeetingInfo,
  PRESENCE_META,
  PresenceState,
  type PlayerSnapshot,
  type SetStatusPayload,
  type SocialEvent,
  type SocialEventType,
  type RtcCallKind,
  type RoomCallS2C,
} from "@pixeloffice/shared";
import { roomAudience, type CallSnapshot } from "../rtc/call-session";
import { areaNameFor } from "../floor-display";
import type { Store, UiState } from "./state";
import { mountGameOverlay, type GameOverlayHandle } from "./games";

const CHAT_MAX = 140;

/** Roster grouping order requested by the contract. */
const GROUP_ORDER: PresenceState[] = [
  PresenceState.AVAILABLE,
  PresenceState.IN_MEETING,
  PresenceState.FOCUS,
  PresenceState.BREAK,
  PresenceState.AWAY,
  PresenceState.OFFLINE,
];

const GROUP_LABEL: Record<PresenceState, string> = {
  [PresenceState.AVAILABLE]: "Available",
  [PresenceState.IN_MEETING]: "In Meeting",
  [PresenceState.FOCUS]: "Focus",
  [PresenceState.BREAK]: "Break",
  [PresenceState.AWAY]: "Away",
  [PresenceState.OFFLINE]: "Offline",
};

/** Status options the user can pick (maps to C2S.SET_STATUS). */
const STATUS_OPTIONS: SetStatusPayload["state"][] = ["AVAILABLE", "FOCUS", "BREAK", "AWAY"];

const EVENT_EMOJI: Record<SocialEventType, string> = {
  COFFEE_BREAK: "☕",
  TEA_BREAK: "🫖",
  TEAM_GATHERING: "🎉",
  TOWN_HALL: "📣",
};

/**
 * Build the OPT-IN physical-location pill for a player, or `null` when the player
 * has not enabled floor sync (absent `place` => render nothing — never a "Remote"
 * default; that would be surveillance-by-omission). `floorLabel` is appended for
 * an OFFICE tag when known (e.g. "📍 Office · Floor 2"). Display-only: it mirrors
 * the server-pushed tag and never derives presence from it (orthogonal).
 */
function placePill(place: PlayerSnapshot["place"], floorLabel?: string): HTMLElement | null {
  if (place !== "OFFICE" && place !== "REMOTE") return null;
  const pill = document.createElement("span");
  pill.className = "place-pill";
  pill.dataset.place = place;
  if (place === "OFFICE") {
    pill.textContent = floorLabel ? `📍 Office · ${floorLabel}` : "📍 Office";
    pill.title = "Synced to your office network (you can turn this off in Settings)";
  } else {
    pill.textContent = "🏠 Remote";
    pill.title = "Working remotely";
  }
  return pill;
}

function timeLeftLabel(endTime: number): string {
  const ms = endTime - Date.now();
  if (ms <= 0) return "ending…";
  const mins = Math.floor(ms / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  if (mins > 0) return `${mins}m ${secs}s left`;
  return `${secs}s left`;
}

const TIME_FMT = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

function timeLabel(epochMs: number): string {
  return TIME_FMT.format(new Date(epochMs));
}

function durationLabel(startTime: number, endTime: number): string {
  const mins = Math.max(1, Math.round((endTime - startTime) / 60000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export interface HudCallbacks {
  onSetStatus(state: SetStatusPayload["state"]): void;
  onJoinEvent(eventId: string): void;
  onLeaveEvent(eventId: string): void;
  onJoinMeeting(meeting: MeetingInfo): void;
  onLeaveMeeting(meetingId: string): void;
  onSendChat(text: string): void;
  /** Notify wiring that the chat input focus changed (to gate game input). */
  onChatFocus?(focused: boolean): void;
  onGameOpenChange?(open: boolean): void;
  onLeaveGame(gameId: string): void;
  onGameInput(gameId: string, input: any, turnId?: number): void;
  /** Request a pool mode change without giving up the current seat. */
  onJoinGame?(gameId: string, mode: "ai" | "group", turnId?: number): void;
  onLocate?(sessionId: string): void;
  onOpenProfile?(sessionId: string): void;
  /**
   * Open the editor for the LOCAL user's own profile (name / department /
   * avatar). Surfaced as an explicit, discoverable affordance in the status
   * menu so editing your identity does not depend on the (easy-to-miss)
   * double-click-your-own-avatar gesture. Same handler the scene's double-click
   * calls. No-op / item hidden if the integrator does not wire it.
   */
  onEditSelfProfile?(): void;
  isNpcHidden?(): boolean;
  /**
   * Optional: pan the CAMERA toward the nearest elevator/portal on the current
   * floor (a hint affordance, NOT a teleport — human-agency rule: it must never
   * move the player's avatar). The floor indicator's "locate elevator" button
   * calls this. No-op / button hidden if the integrator does not wire it.
   */
  onLocateElevator?(): void;
  callSnapshot?(): CallSnapshot;
  onRoomCall?(room: RoomCallS2C, kind: RtcCallKind, shown: CallSnapshot): void;
}

export interface HudHandle {
  /** Render once from the current store snapshot (called on every change). */
  render(): void;
  refreshRoomCall(): void;
  /** Briefly flash a roster row (used by Locate so the user sees who they
   *  panned to). No-op if the row is not currently rendered. */
  flashRow(sessionId: string): void;
  /** The DOM node hosting the chat input — emote buttons dock beside it. */
  chatBar(): HTMLElement;
  /** Refit any visible navigation menu after the HUD settles. */
  fitMenus(): void;
  /** Tear down: remove the HUD DOM + its timer/global listeners. MUST be called
   *  on reconnect/teardown or the 1s interval and document listener leak. */
  destroy(): void;
}

export function createHud(parent: HTMLElement, store: Store, cb: HudCallbacks): HudHandle {
  // Build into our OWN layer (created + owned here), never clearing the shared
  // overlay root — toasts, the connection banner, the admin console and the
  // attendance widget are siblings under the same root and must survive a HUD
  // rebuild on reconnect.
  const layer = document.createElement("div");
  layer.className = "hud-layer";
  parent.appendChild(layer);

  // --- Game Prompt ---------------------------------------------------------
  const promptEl = document.createElement("div");
  promptEl.className = "hud-interact-prompt";
  promptEl.style.display = "none";
  layer.appendChild(promptEl);

  // --- Game Overlay Container ----------------------------------------------
  const gameOverlayContainer = document.createElement("div");
  gameOverlayContainer.className = "hud-game-overlay-container";
  layer.appendChild(gameOverlayContainer);

  // --- Top bar -------------------------------------------------------------
  const topBar = document.createElement("div");
  topBar.className = "hud-topbar";

  const logo = document.createElement("div");
  logo.className = "hud-logo";
  logo.textContent = "PixelOffice";

  const areaName = document.createElement("div");
  areaName.className = "hud-area";

  // --- Floor indicator / switcher ------------------------------------------
  // Display-only: shows the building's floors (from welcome.building) with the
  // current floor highlighted (self.floorId). It is NOT a teleport — the user
  // changes floors by walking their avatar into an elevator (human-agency rule).
  // The optional "locate elevator" button only nudges the CAMERA. The whole
  // widget self-hides when the server is pre-multifloor (no building / one floor).
  const floorWidget = document.createElement("div");
  floorWidget.className = "hud-floor";
  floorWidget.hidden = true;

  const floorButton = document.createElement("button");
  floorButton.type = "button";
  floorButton.className = "hud-floor-btn";
  floorButton.setAttribute("aria-haspopup", "true");
  floorButton.setAttribute("aria-expanded", "false");

  const floorMenu = document.createElement("div");
  floorMenu.className = "hud-floor-menu";
  floorMenu.hidden = true;

  function fitFloorMenu() {
    if (floorMenu.hidden) return;
    if (fitCompactMenu(parent,floorWidget,floorMenu,304)) return;
    const anchor = floorWidget.getBoundingClientRect();
    const shift = Math.min(0, window.innerWidth - 12 - anchor.left - floorMenu.offsetWidth);
    floorMenu.style.left = Math.max(12 - anchor.left, shift) + "px";
    floorMenu.style.maxHeight = Math.min(420, Math.max(72, window.innerHeight - anchor.bottom - 20)) + "px";
  }
  floorButton.addEventListener("click", () => {
    const open = floorMenu.hidden;
    floorMenu.hidden = !open;
    if (open) {
      fitFloorMenu();
      floorMenu.scrollTop = 0;
    }
    floorButton.setAttribute("aria-expanded", open ? "true" : "false");
  });
  const onFloorDocClick = (e: MouseEvent): void => {
    if (!floorWidget.contains(e.target as Node)) {
      floorMenu.hidden = true;
      floorButton.setAttribute("aria-expanded", "false");
    }
  };
  document.addEventListener("click", onFloorDocClick);
  floorWidget.append(floorButton, floorMenu);

  // --- Self location pill (OPT-IN floor sync) ------------------------------
  // A compact, dismissible Office/Remote indicator for SELF, docked beside the
  // floor indicator. Hidden when the user has not enabled floor sync (absent
  // place). Display-only; the toggle lives in Settings (honest + revocable).
  const selfPlace = document.createElement("div");
  selfPlace.className = "hud-self-place";
  selfPlace.hidden = true;

  // Status pill + dropdown
  const statusWrap = document.createElement("div");
  statusWrap.className = "hud-status";
  const statusPill = document.createElement("button");
  statusPill.type = "button";
  statusPill.className = "hud-status-pill";
  const statusMenu = document.createElement("div");
  statusMenu.className = "hud-status-menu";
  statusMenu.hidden = true;
  const statusNote = document.createElement("div");
  statusNote.className = "hud-status-note";
  for (const s of STATUS_OPTIONS) {
    const meta = PRESENCE_META[PresenceState[s as keyof typeof PresenceState]];
    const item = document.createElement("button");
    item.type = "button";
    item.className = "hud-status-item";
    const dot = document.createElement("span");
    dot.className = "presence-dot";
    dot.style.background = meta.color;
    item.append(dot, document.createTextNode(`${meta.label}`));
    item.addEventListener("click", () => {
      statusMenu.hidden = true;
      cb.onSetStatus(s);
    });
    statusMenu.appendChild(item);
  }
  statusMenu.appendChild(statusNote);
  // "Edit profile" entry — a discoverable path to the profile editor (the
  // double-click-your-own-avatar gesture is easy to miss). Only added when the
  // integrator wires the handler. Visually separated from the status options.
  if (cb.onEditSelfProfile) {
    const divider = document.createElement("div");
    divider.className = "hud-status-divider";
    statusMenu.appendChild(divider);
    const editItem = document.createElement("button");
    editItem.type = "button";
    editItem.className = "hud-status-item hud-status-edit";
    editItem.append(document.createTextNode("✎ Edit profile"));
    editItem.addEventListener("click", () => {
      statusMenu.hidden = true;
      cb.onEditSelfProfile?.();
    });
    statusMenu.appendChild(editItem);
  }
  function fitStatusMenu() {
    if (statusMenu.hidden) return;
    if (!fitCompactMenu(parent,statusWrap,statusMenu,220)) {
      statusMenu.style.removeProperty("left");
      statusMenu.style.removeProperty("max-height");
    }
  }
  statusPill.addEventListener("click", () => {
    statusMenu.hidden = !statusMenu.hidden;
    if (!statusMenu.hidden) fitStatusMenu();
  });
  const onDocClick = (e: MouseEvent): void => {
    if (!statusWrap.contains(e.target as Node)) statusMenu.hidden = true;
  };
  document.addEventListener("click", onDocClick);
  statusWrap.append(statusPill, statusMenu);

  // Join Meeting button (only visible when invited; agency rule). Clicking it
  // seats the avatar in the in-office meeting room (existing behavior).
  function createMeetingButton(): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "hud-meeting-btn";
    button.hidden = true;
    return button;
  }
  let renderedMeeting: MeetingInfo | null = null;
  let meetingBtn = createMeetingButton();

  // "Open Meet" anchor — a DISTINCT, explicit affordance that opens the external
  // Google Meet call in a new tab. Shown only when the meeting payload carries a
  // meetLink. Separate from the room-join button: one seats your avatar, this one
  // opens the call. Both are explicit clicks (human-agency rule; never auto-open).
  const meetLinkAnchor = document.createElement("a");
  meetLinkAnchor.className = "hud-meet-link";
  meetLinkAnchor.target = "_blank";
  meetLinkAnchor.rel = "noopener noreferrer";
  meetLinkAnchor.textContent = "🎥 Open Meet";
  const dismissMeetingBtn = document.createElement("button");
  dismissMeetingBtn.type = "button";
  dismissMeetingBtn.className = "hud-meeting-dismiss-btn";
  dismissMeetingBtn.title = "Dismiss meeting banner";
  dismissMeetingBtn.setAttribute("aria-label", "Dismiss meeting banner");
  dismissMeetingBtn.textContent = "✕";
  dismissMeetingBtn.hidden = true;

  let dismissedMeetingId: string | null = null;
  dismissMeetingBtn.addEventListener("click", () => {
    const m = store.get().myMeeting;
    if (m) dismissedMeetingId = m.id;
    meetingBtn.hidden = true;
    meetLinkAnchor.hidden = true;
    dismissMeetingBtn.hidden = true;
  });

  topBar.append(logo, areaName, floorWidget, selfPlace, statusWrap, meetingBtn, meetLinkAnchor, dismissMeetingBtn);

  // --- Right sidebar -------------------------------------------------------
  const sidebar = document.createElement("div");
  sidebar.className = "hud-sidebar";

  const rosterPanel = document.createElement("div");
  rosterPanel.className = "hud-panel hud-roster";
  const rosterTitle = document.createElement("h2");
  rosterTitle.className = "hud-panel-title";
  rosterTitle.textContent = "Team";
  const rosterBody = document.createElement("div");
  rosterBody.className = "hud-panel-body";
  rosterPanel.append(rosterTitle, rosterBody);

  const roomCallPanel = document.createElement("div");
  roomCallPanel.className = "hud-panel hud-room-call";
  const roomCallTitle = document.createElement("h2");
  roomCallTitle.className = "hud-panel-title";
  roomCallTitle.textContent = "In this room";
  const roomCallBody = document.createElement("div");
  roomCallBody.className = "hud-panel-body";
  roomCallBody.addEventListener("keydown", event => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  });
  // When the panel disappears, keep keyboard context in the persistent Team heading.
  const roomClosed = document.createElement("span");
  roomClosed.className = "room-call-closed";
  roomClosed.setAttribute("role", "status");
  roomClosed.tabIndex = -1;
  roomClosed.textContent = "Room controls closed";
  roomClosed.addEventListener("blur", () => roomClosed.remove());
  roomCallPanel.append(roomCallTitle, roomCallBody);
  roomCallPanel.hidden = true;

  const meetingsPanel = document.createElement("div");
  meetingsPanel.className = "hud-panel hud-meetings";
  const meetingsTitle = document.createElement("h2");
  meetingsTitle.className = "hud-panel-title";
  meetingsTitle.textContent = "Meetings";
  const meetingsBody = document.createElement("div");
  meetingsBody.className = "hud-panel-body";
  meetingsPanel.append(meetingsTitle, meetingsBody);

  const eventsPanel = document.createElement("div");
  eventsPanel.className = "hud-panel hud-events";
  const eventsTitle = document.createElement("h2");
  eventsTitle.className = "hud-panel-title";
  eventsTitle.textContent = "Happening now";
  const eventsBody = document.createElement("div");
  eventsBody.className = "hud-panel-body";
  eventsPanel.append(eventsTitle, eventsBody);

  sidebar.append(rosterPanel, roomCallPanel, meetingsPanel, eventsPanel);

  // --- Narrow-viewport sidebar drawer toggle -------------------------------
  // On phone/narrow widths the fixed 264px sidebar would cover the canvas, the
  // top-left controls and the chat bar. There, CSS turns the sidebar into an
  // off-canvas drawer that defaults to collapsed; this FAB (shown only at narrow
  // widths via CSS) slides it in/out so the play area + chat stay usable. The
  // button is harmless/hidden on desktop. No business logic — pure UI affordance.
  const sidebarToggle = document.createElement("button");
  sidebarToggle.type = "button";
  sidebarToggle.className = "hud-sidebar-toggle";
  sidebarToggle.setAttribute("aria-controls", "hud-sidebar");
  sidebarToggle.setAttribute("aria-expanded", "false");
  sidebarToggle.setAttribute("aria-label", "Open team & events panel");
  sidebarToggle.title = "Open Team";
  sidebarToggle.textContent = "👥";
  sidebar.id = "hud-sidebar";
  sidebar.classList.add("collapsed");
  sidebarToggle.addEventListener("click", () => {
    const open = sidebar.classList.toggle("collapsed") === false;
    sidebarToggle.setAttribute("aria-expanded", open ? "true" : "false");
    sidebarToggle.setAttribute("aria-label", open ? "Close team & events panel" : "Open team & events panel");
    sidebarToggle.title = open ? "Close Team (walking paused on compact screens)" : "Open Team";
  });

  // --- Bottom-left chat ----------------------------------------------------
  const chatBar = document.createElement("div");
  chatBar.className = "hud-chat";
  const chatInput = document.createElement("input");
  chatInput.className = "hud-chat-input";
  chatInput.type = "text";
  chatInput.maxLength = CHAT_MAX;
  chatInput.placeholder = "Say something… (Enter to send)";
  // While the chat input is focused the game must not receive keystrokes.
  chatInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      const text = chatInput.value.trim();
      if (text) cb.onSendChat(text.slice(0, CHAT_MAX));
      chatInput.value = "";
      // Hand control straight back to the game — keeping focus here left the
      // movement lock on, so the avatar appeared frozen after every message.
      chatInput.blur();
    } else if (e.key === "Escape") {
      chatInput.blur();
    }
  });
  chatInput.addEventListener("focus", () => cb.onChatFocus?.(true));
  chatInput.addEventListener("blur", () => cb.onChatFocus?.(false));
  chatBar.appendChild(chatInput);

  layer.append(topBar, sidebar, sidebarToggle, chatBar);

  // --- Rendering helpers ---------------------------------------------------

  function renderStatusPill(self: PlayerSnapshot | undefined): void {
    const state = self?.presence ?? PresenceState.AVAILABLE;
    const meta = PRESENCE_META[state];
    statusPill.style.setProperty("--pill-color", meta.color);
    statusPill.innerHTML = "";
    const dot = document.createElement("span");
    dot.className = "presence-dot";
    dot.style.background = meta.color;
    const label = document.createElement("span");
    label.textContent = `${meta.emoji ? meta.emoji + " " : ""}${meta.label}`;
    const caret = document.createElement("span");
    caret.className = "hud-caret";
    caret.textContent = "▾";
    statusPill.append(dot, label, caret);
    if (self?.source === "CALENDAR") {
      statusNote.hidden = false;
      statusNote.textContent = "Calendar meeting is controlling your status. Manual choices apply after it ends.";
    } else if (self?.source === "EVENT") {
      statusNote.hidden = false;
      statusNote.textContent = "This status comes from an event you joined.";
    } else {
      statusNote.hidden = true;
      statusNote.textContent = "";
    }
  }

  function renderMeetingDetails(m: MeetingInfo | null): void {
    meetingsBody.innerHTML = "";
    if (!m) {
      const empty = document.createElement("div");
      empty.className = "hud-empty";
      empty.textContent = "No active meeting.";
      meetingsBody.appendChild(empty);
      return;
    }

    const card = document.createElement("div");
    card.className = "meeting-card";
    const title = document.createElement("div");
    title.className = "meeting-title";
    title.textContent = m.title;
    const details = document.createElement("div");
    details.className = "meeting-details";
    details.append(
      detailRow("Start", timeLabel(m.startTime)),
      detailRow("Duration", durationLabel(m.startTime, m.endTime)),
      detailRow("Room", m.roomName || "Calendar only"),
      ...(m.roomFloorId ? [detailRow("Floor", floorNameFor(store.get(), m.roomFloorId))] : []),
      detailRow("Invitees", m.participantIds.length === 0 ? "Everyone" : `${m.participantIds.length}`),
    );
    card.append(title, details);
    meetingsBody.appendChild(card);
  }

  function detailRow(label: string, value: string): HTMLElement {
    const row = document.createElement("div");
    row.className = "meeting-detail";
    const k = document.createElement("span");
    k.textContent = label;
    const v = document.createElement("strong");
    v.textContent = value;
    row.append(k, v);
    return row;
  }

  function renderMeeting(state: UiState): void {
    const m = state.myMeeting;
    if (m !== renderedMeeting) {
      // A pointer press or held Space key on the previous invitation must
      // not finish as a click on a different destination.
      const next = createMeetingButton();
      meetingBtn.replaceWith(next);
      meetingBtn = next;
      renderedMeeting = m;
    }
    if (!m) {
      dismissedMeetingId = null;
      meetingBtn.hidden = true;
      meetingBtn.onclick = null;
      meetLinkAnchor.hidden = true;
      meetLinkAnchor.removeAttribute("href");
      dismissMeetingBtn.hidden = true;
      return;
    }

    if (dismissedMeetingId === m.id && !state.joinedMeeting) {
      meetingBtn.hidden = true;
      meetLinkAnchor.hidden = true;
      dismissMeetingBtn.hidden = true;
      return;
    }

    // Optional Meet link (server populates MeetingInfo.meetLink from the calendar
    // event's hangoutLink). Coded optimistically with optional access so this
    // compiles before the shared `meetLink?: string` field lands. Render the
    // external-call anchor only when a usable link is present.
    const meetLink = (m as { meetLink?: string }).meetLink;
    if (meetLink) {
      meetLinkAnchor.href = meetLink;
      meetLinkAnchor.hidden = false;
    } else {
      meetLinkAnchor.removeAttribute("href");
      meetLinkAnchor.hidden = true;
    }
    meetingBtn.hidden = !state.joinedMeeting && !m.roomName;
    dismissMeetingBtn.hidden = state.joinedMeeting || (!m.roomName && !meetLink);
    if (meetingBtn.hidden) {
      meetingBtn.onclick = null;
      return;
    }
    if (state.joinedMeeting) {
      meetingBtn.classList.remove("pulse");
      meetingBtn.classList.add("joined");
      meetingBtn.title = "Leave this meeting";
      meetingBtn.textContent = `📅 Leave ${m.title}`;
      meetingBtn.disabled = false;
      meetingBtn.onclick = () => cb.onLeaveMeeting(m.id);
    } else {
      meetingBtn.classList.add("pulse");
      meetingBtn.classList.remove("joined");
      meetingBtn.disabled = false;
      const floor = m.roomFloorId ? " on " + floorNameFor(state, m.roomFloorId) : "";
      meetingBtn.title = "Join in " + m.roomName + floor;
      meetingBtn.textContent = `📅 Join ${m.title}`;
      meetingBtn.onclick = () => cb.onJoinMeeting(m);
    }
  }

  /** Short floor badge ("G" for ground, else the index) for compact labels. */
  function floorBadgeText(index: number): string {
    return index === 0 ? "G" : String(index);
  }

  /** Resolve a floor's display name from the building summary (or a fallback). */
  function floorNameFor(state: UiState, floorId: string): string {
    if (state.floor?.id === floorId && state.floor.name) return state.floor.name;
    const f = state.building?.floors.find((fl) => fl.id === floorId);
    if (f) return f.name;
    if (floorId === "ground") return "Ground Floor";
    return floorId;
  }

  let renderedBuilding: UiState["building"] | undefined;
  let renderedFloor: UiState["floor"] | undefined;
  function renderFloorWidget(state: UiState): void {
    const { building, floor } = state;
    if (renderedBuilding === building && renderedFloor === floor) return;
    renderedBuilding = building;
    renderedFloor = floor;
    const currentId = store.selfFloorId();
    const floors = building?.floors ? [...building.floors].sort((a, b) => a.index - b.index) : [];

    // Hide the whole widget on a single-floor / pre-multifloor server — there is
    // nothing meaningful to show or switch between.
    if (!floor || floors.length <= 1) {
      floorMenu.replaceChildren();
      floorButton.removeAttribute("title");
      floorButton.replaceChildren();
      floorButton.setAttribute("aria-expanded", "false");
      floorButton.removeAttribute("aria-label");
      floorWidget.hidden = true;
      floorMenu.hidden = true;
      return;
    }
    floorWidget.hidden = false;

    const doors = floor.portals ?? [];
    const stairs = doors.some(p => p.kind === "stairs");
    const elevator = doors.some(p => p.kind === "elevator");
    const travel = stairs ? (elevator ? "an elevator or stairs" : "stairs") : "an elevator";
    const instruction = doors.length ? "Walk into " + travel + " to change floors." : "No exits on this floor.";
    const current = floors.find((f) => f.id === currentId);
    const currentIndex = current?.index ?? 0;

    floorButton.innerHTML = "";
    const icon = document.createElement("span");
    icon.className = "hud-floor-icon";
    icon.textContent = "🏢";
    const badge = document.createElement("span");
    badge.className = "hud-floor-badge";
    badge.textContent = floorBadgeText(currentIndex);
    const label = document.createElement("span");
    label.className = "hud-floor-label";
    label.textContent = floor.name ?? floorNameFor(state, currentId);
    const caret = document.createElement("span");
    caret.className = "hud-caret";
    caret.textContent = "▾";
    floorButton.append(icon, badge, label, caret);
    floorButton.title = label.textContent;
    floorButton.setAttribute(
      "aria-label",
      `Current floor: ${label.textContent}. ${instruction}`,
    );

    // The menu lists every floor (top floor first so it reads like a lift panel),
    // marking the current one. Rows are DISPLAY ONLY — they never move the avatar.
    floorMenu.innerHTML = "";
    for (const f of [...floors].reverse()) {
      const row = document.createElement("div");
      row.className = "hud-floor-item";
      if (f.id === currentId) row.classList.add("current");
      const fb = document.createElement("span");
      fb.className = "hud-floor-badge";
      fb.textContent = floorBadgeText(f.index);
      const fn = document.createElement("span");
      fn.className = "hud-floor-item-name";
      fn.textContent = f.name;
      row.append(fb, fn);
      if (f.id === currentId) {
        const here = document.createElement("span");
        here.className = "hud-floor-here";
        here.textContent = "You are here";
        row.appendChild(here);
      }
      floorMenu.appendChild(row);
    }

    const note = document.createElement("div");
    note.className = "hud-floor-note";
    note.textContent = instruction;
    floorMenu.appendChild(note);

    // Optional camera-only "locate elevator" affordance (never moves the avatar).
    if (cb.onLocateElevator && doors.length) {
      const locateBtn = document.createElement("button");
      locateBtn.type = "button";
      locateBtn.className = "hud-floor-locate";
      locateBtn.textContent = stairs ? (elevator ? "🧭 Find the nearest exit" : "🧭 Find the stairs") : "🧭 Find the elevator";
      locateBtn.addEventListener("click", () => {
        floorMenu.hidden = true;
        floorButton.setAttribute("aria-expanded", "false");
        cb.onLocateElevator?.();
      });
      floorMenu.appendChild(locateBtn);
    }
  }

  /** Render the SELF Office/Remote indicator in the top bar (hidden if absent). */
  function renderSelfPlace(state: UiState): void {
    const self = store.self();
    const place = self?.place;
    if (place !== "OFFICE" && place !== "REMOTE") {
      selfPlace.hidden = true;
      selfPlace.innerHTML = "";
      return;
    }
    // Resolve "Floor N" from self's floor for an OFFICE tag.
    const floorLabel =
      place === "OFFICE" ? state.floor?.name : undefined;
    const pill = placePill(place, floorLabel);
    selfPlace.innerHTML = "";
    if (pill) {
      selfPlace.appendChild(pill);
      selfPlace.hidden = false;
    } else {
      selfPlace.hidden = true;
    }
  }

  // Keep row controls mounted during movement and timer updates. Locate remains
  // available to keyboard users even when the minimap dots are close together.
  const rows = new Map<string, ReturnType<typeof rosterRow>>();
  const groups = GROUP_ORDER.map(status => {
    const section = document.createElement("div");
    section.className = "roster-group";
    section.hidden = true;
    const head = document.createElement("div");
    head.className = "roster-group-head";
    const dot = document.createElement("span");
    dot.className = "presence-dot";
    dot.style.background = PRESENCE_META[status].color;
    const label = document.createTextNode("");
    head.append(dot, label);
    section.append(head);
    rosterBody.append(section);
    return { status, section, label };
  });
  const emptyRoster = document.createElement("div");
  emptyRoster.className = "hud-empty";
  emptyRoster.textContent = "No one here yet.";
  rosterBody.append(emptyRoster);

  function rosterRow(id: string) {
    const row = document.createElement("div");
    row.className = "roster-row";
    row.dataset.session = id;
    const locate = document.createElement("button");
    locate.type = "button";
    locate.className = "roster-locate";
    const dot = document.createElement("span");
    dot.className = "presence-dot";
    const info = document.createElement("span");
    info.className = "roster-info";
    const name = document.createElement("span");
    name.className = "roster-name";
    const sub = document.createElement("span");
    sub.className = "roster-sub";
    const chip = document.createElement("span");
    chip.className = "dept-chip";
    const area = document.createElement("span");
    area.className = "roster-area";
    const tag = document.createElement("span");
    tag.className = "roster-floor";
    sub.append(chip, area, tag);
    info.append(name, sub);
    locate.append(dot, info);
    const profile = document.createElement("button");
    profile.type = "button";
    profile.className = "roster-info-btn";
    profile.textContent = "ⓘ";
    profile.onclick = () => cb.onOpenProfile?.(id);
    locate.onclick = () => { if (!locate.disabled) cb.onLocate?.(id); };
    row.onclick = e => { if (e.target === row) locate.click(); };
    row.append(locate, profile);

    let prior: PlayerSnapshot | undefined;
    let x: number, y: number;
    let place: PlayerSnapshot["place"];
    let presence: PlayerSnapshot["presence"] | undefined;
    let previousMap: UiState["floor"] | undefined;
    let pill: HTMLElement | null = null;
    function update(state: UiState, p: PlayerSnapshot) {
      const regroup = prior !== p || presence !== p.presence;
      const changed = prior !== p || previousMap !== state.floor;
      if (regroup) dot.style.background = PRESENCE_META[p.presence].color;
      if (changed) {
        if (p.isNpc) row.dataset.npc = "true";
        else delete row.dataset.npc;
        name.textContent = id === state.selfId ? p.name + " (you)" : p.name;
        chip.dataset.dept = p.department;
        chip.textContent = p.department;
        profile.setAttribute("aria-label", "Open " + p.name + "'s profile");
        const other = state.floor && p.floorId && p.floorId !== state.floor.id
          ? state.building?.floors.find(f => f.id === p.floorId) : undefined;
        tag.textContent = other ? "· " + floorBadgeText(other.index) : "";
        tag.title = other?.name ?? "";
        tag.hidden = !other;
      }
      if (changed || place !== p.place) {
        pill?.remove();
        const label = state.floor && p.floorId && (state.building?.floors.length ?? 0) > 1
          ? floorNameFor(state, p.floorId) : undefined;
        pill = placePill(p.place, label);
        if (pill) sub.append(pill);
      }
      if (changed || x !== p.x || y !== p.y) {
        const location = areaNameFor(state.floor, p);
        area.hidden = location === null;
        if (area.textContent !== (location ?? "")) area.textContent = location ?? "";
        locate.disabled = !cb.onLocate || location === null;
        locate.setAttribute("aria-label", location === null ? p.name : "Locate " + p.name + " in " + location);
      }
      prior = p;
      ({ x, y, place, presence } = p);
      previousMap = state.floor;
      return regroup;
    }
    return { row, update };
  }

  function renderRoster(state: UiState): void {
    const hideNpcs = cb.isNpcHidden?.() ?? false;
    let regroup = false;
    for (const [id, entry] of rows) {
      const p = state.players.get(id);
      if (!p || (hideNpcs && p.isNpc)) {
        entry.row.remove();
        rows.delete(id);
        regroup = true;
      }
    }
    for (const p of state.players.values()) {
      if (p.isNpc && hideNpcs) continue;
      let entry = rows.get(p.sessionId);
      if (!entry) rows.set(p.sessionId, entry = rosterRow(p.sessionId));
      if (entry.update(state, p)) regroup = true;
    }
    emptyRoster.hidden = !!rows.size;
    if (!regroup) return;
    const players = [...state.players.values()].filter(p => rows.has(p.sessionId));
    const focused = document.activeElement;
    for (const { status, section, label } of groups) {
      const bucket = players.filter(p => p.presence === status);
      section.hidden = !bucket.length;
      if (!bucket.length) continue;
      const title = GROUP_LABEL[status] + " (" + bucket.length + ")";
      if (label.data !== title) label.data = title;
      bucket.sort((a, b) => Number(b.sessionId === state.selfId) - Number(a.sessionId === state.selfId)
        || a.name.localeCompare(b.name));
      bucket.forEach((p, index) => {
        const entry = rows.get(p.sessionId)!;
        const at = section.children.item(index + 1);
        if (at !== entry.row) section.insertBefore(entry.row, at);
      });
    }
    if (focused instanceof HTMLElement && rosterBody.contains(focused) && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }

  function renderEvents(state: UiState): void {
    eventsBody.innerHTML = "";
    const events = [...state.events.values()].sort((a, b) => a.startTime - b.startTime);
    if (events.length === 0) {
      const empty = document.createElement("div");
      empty.className = "hud-empty";
      empty.textContent = "No events right now.";
      eventsBody.appendChild(empty);
      return;
    }
    for (const ev of events) {
      eventsBody.appendChild(renderEventCard(ev, state.selfId));
    }
  }

  function renderEventCard(ev: SocialEvent, selfId: string): HTMLElement {
    const card = document.createElement("div");
    card.className = "event-card";
    card.dataset.type = ev.type;
    const head = document.createElement("div");
    head.className = "event-head";
    const emoji = document.createElement("span");
    emoji.className = "event-emoji";
    emoji.textContent = EVENT_EMOJI[ev.type] ?? "🎉";
    const titleEl = document.createElement("span");
    titleEl.className = "event-title";
    titleEl.textContent = ev.title;
    head.append(emoji, titleEl);

    const meta = document.createElement("div");
    meta.className = "event-meta";
    meta.textContent = `${ev.areaName} · ${timeLeftLabel(ev.endTime)} · ${ev.participantIds.length} joined`;

    // Thin time-remaining progress bar (display only; clamped to 0..1).
    const total = ev.endTime - ev.startTime;
    const remaining = ev.endTime - Date.now();
    const frac = total > 0 ? Math.max(0, Math.min(1, remaining / total)) : 0;
    const progress = document.createElement("div");
    progress.className = "event-progress";
    const fill = document.createElement("i");
    fill.style.setProperty("--progress", `${(frac * 100).toFixed(1)}%`);
    progress.appendChild(fill);

    const joined = ev.participantIds.includes(selfId);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = joined ? "event-btn leave" : "event-btn join";
    btn.textContent = joined ? "Leave" : "Join";
    btn.addEventListener("click", () => {
      if (joined) cb.onLeaveEvent(ev.id);
      else cb.onJoinEvent(ev.id);
    });

    card.append(head, meta, progress, btn);
    return card;
  }

  type RoomChoice = {
    room: RoomCallS2C;
    call?: CallSnapshot;
    head: HTMLElement;
    people: HTMLElement;
  };
  let shownRoom: RoomChoice | undefined;

  // Start invites the occupants. Join admits the caller to the displayed audience,
  // even if the physical occupants have changed since the card took focus.
  function sameAudience(a: RoomCallS2C, b: RoomCallS2C): boolean {
    const before = a.callId ? roomAudience(a) : a.occupants;
    const next = b.callId ? roomAudience(b) : b.occupants;
    return before === next || (!!before && !!next && before.length === next.length &&
      before.every((p, i) => p.sessionId === next[i].sessionId && p.name === next[i].name));
  }

  function sameEligibility(a?: CallSnapshot, b?: CallSnapshot): boolean {
    return a === b || (a?.available === b?.available && a?.waiting === b?.waiting &&
      a?.current?.callId === b?.current?.callId && a?.current?.membership === b?.current?.membership &&
      a?.current?.kind === b?.current?.kind);
  }

  function renderRoomCall(state: UiState): void {
    const rc = state.roomCall;
    if (!state.floor || !rc || !rc.roomName || rc.occupants.length < (rc.callId ? 1 : 2) ||
        (rc.floorId !== null && rc.floorId !== state.floor.id)) {
      if (!shownRoom) return;
      const focused = roomCallBody.contains(document.activeElement);
      shownRoom = undefined;
      roomCallBody.replaceChildren();
      roomCallPanel.hidden = true;
      if (focused && document.activeElement === document.body) {
        rosterTitle.appendChild(roomClosed);
        roomClosed.focus({ preventScroll: true });
        rosterTitle.scrollIntoView?.({ block: "nearest" });
      }
      return;
    }

    const shown = cb.callSnapshot?.();
    const previous = shownRoom?.room;
    if (previous === rc && shownRoom?.call === shown) return;
    const sameRoom = !!previous && previous.floorId === rc.floorId && previous.roomName === rc.roomName &&
      previous.callId === rc.callId;
    const changed = sameRoom && (previous.rosterRevision !== rc.rosterRevision || !sameAudience(previous, rc));
    const keep = shownRoom && sameRoom && !changed && previous.kind === rc.kind && previous.joined === rc.joined &&
      sameEligibility(shownRoom.call, shown) ? shownRoom : undefined;
    const head = keep?.head ?? document.createElement("div");
    const people = keep?.people ?? document.createElement("div");
    head.textContent = `${rc.roomName} · ${rc.occupants.length} here`;
    people.textContent = rc.occupants.map((o) => o.name).join(", ");
    if (keep) {
      // The same controls must send the latest authoritative packet and snapshot.
      keep.room = rc;
      keep.call = shown;
      return;
    }

    const focused = roomCallBody.contains(document.activeElement) || document.activeElement === roomClosed;
    const view = { room: rc, call: shown, head, people };
    shownRoom = view;
    const choose = (kind: RtcCallKind) => {
      const { room, call } = view;
      if (call && shownRoom === view && store.get().roomCall === room && cb.callSnapshot?.() === call) {
        cb.onRoomCall?.(room, kind, call);
      }
    };
    roomCallPanel.hidden = false;
    head.className = "room-call-head";
    head.setAttribute("role", "heading");
    head.setAttribute("aria-level", "3");
    people.className = "room-call-people";
    roomCallBody.replaceChildren(head, people);
    let neutral = head;
    function status(text: string) {
      const message = document.createElement("div");
      message.className = "room-call-status";
      message.setAttribute("role", "status");
      message.textContent = text;
      roomCallBody.appendChild(message);
      neutral = message;
    }
    const participants = roomAudience(rc);
    if (participants) {
      const audience = document.createElement("div");
      audience.className = "room-call-audience";
      audience.id = "room-call-audience";
      const title = document.createElement("strong");
      title.textContent = (rc.kind === "video" ? "Video" : "Voice") + " · " + participants.length + " in call";
      const names = document.createElement("div");
      names.textContent = participants.map(p => p.name).join(", ");
      audience.append(title, names);
      if (changed && !rc.joined) {
        const note = document.createElement("div");
        note.setAttribute("role", "status");
        note.textContent = "Participants changed. Review before joining.";
        audience.appendChild(note);
        neutral = note;
      }
      roomCallBody.appendChild(audience);
    }

    if (!rc.joined && rc.callId && !participants) {
      status("Call participants unavailable. Reload to check before joining.");
    } else if (!rc.joined && (!shown?.available || shown.current || shown.waiting)) {
      status(!shown?.available ? "Call controls unavailable." :
        shown.current ? "Leave your current call first." : "Waiting for your call…");
    } else if (rc.callId === null) {
      const btns = document.createElement("div");
      btns.className = "room-call-btns";

      const startAudioBtn = document.createElement("button");
      startAudioBtn.type = "button";
      startAudioBtn.className = "event-btn room-call-btn";
      startAudioBtn.textContent = "🎤 Start room call";
      startAudioBtn.addEventListener("click", () => {
        if (startAudioBtn.isConnected) choose("audio");
      });

      const startVideoBtn = document.createElement("button");
      startVideoBtn.type = "button";
      startVideoBtn.className = "event-btn room-call-btn";
      startVideoBtn.textContent = "📹 Start video call";
      startVideoBtn.addEventListener("click", () => {
        if (startVideoBtn.isConnected) choose("video");
      });

      btns.append(startAudioBtn, startVideoBtn);
      roomCallBody.appendChild(btns);
    } else if (!rc.joined) {
      const btns = document.createElement("div");
      btns.className = "room-call-btns";

      const joinBtn = document.createElement("button");
      joinBtn.type = "button";
      joinBtn.setAttribute("aria-describedby", "room-call-audience");
      joinBtn.className = "event-btn room-call-btn room-call-btn-join";
      joinBtn.textContent = rc.kind === "video" ? "📹 Join video call" : "📞 Join voice call";
      joinBtn.addEventListener("click", () => {
        if (joinBtn.isConnected && rc.kind) choose(rc.kind);
      });

      btns.appendChild(joinBtn);
      roomCallBody.appendChild(btns);
    } else {
      status("You're in the room call");
    }
    if (focused && (document.activeElement === document.body || document.activeElement === roomClosed)) {
      neutral.tabIndex = -1;
      neutral.focus();
    }
  }

  let gameOverlay: GameOverlayHandle | null = null;

  function renderGameOverlay(game: ActiveGame | null): void {
    if (!game) {
      if (gameOverlay) {
        gameOverlay.destroy();
        gameOverlay = null;
        cb.onGameOpenChange?.(false);
      }
      return;
    }

    if (!gameOverlay) {
      cb.onGameOpenChange?.(true);
      gameOverlay = mountGameOverlay(gameOverlayContainer, store, cb);
    }
    gameOverlay.render(game);
  }

  function render(): void {
    const state = store.get();
    const self = store.self();
    areaName.hidden = state.selfArea === null;
    areaName.textContent = state.selfArea ?? "";
    areaName.title = state.selfArea ?? "";
    renderFloorWidget(state);
    renderSelfPlace(state);
    renderStatusPill(self);
    renderMeeting(state);
    renderMeetingDetails(state.myMeeting);
    renderRoster(state);
    renderRoomCall(state);
    renderEvents(state);

    renderInteractPrompt(state);
  }

  function renderInteractPrompt(state: UiState): void {
    promptEl.innerHTML = "";
    if (state.floor && state.interactPrompt) {
      promptEl.textContent = state.interactPrompt;
      promptEl.style.display = "block";
      return;
    }
    const meeting = state.myMeeting;
    const meetLink = (meeting as { meetLink?: string } | null)?.meetLink;
    if (state.floor && meeting?.roomName && meetLink && state.selfArea === meeting.roomName &&
        (meeting.roomFloorId === undefined || meeting.roomFloorId === store.selfFloorId())) {
      const anchor = document.createElement("a");
      anchor.className = "hud-room-meet-link";
      anchor.href = meetLink;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = "Open Meet";
      promptEl.append(anchor);
      promptEl.style.display = "block";
      return;
    }
    promptEl.style.display = "none";
  }

  // Re-render once per second so event "time left" countdowns tick down.
  function fitMenus() { fitFloorMenu(); fitStatusMenu(); }
  const visual = window.visualViewport;
  window.addEventListener("resize",fitMenus);
  visual?.addEventListener("resize",fitMenus);
  visual?.addEventListener("scroll",fitMenus);
  const menuObserver = new ResizeObserver(fitMenus);
  menuObserver.observe(topBar);
  menuObserver.observe(parent);
  const timerId = window.setInterval(render, 1000);
  const unsubscribeGame = store.subscribeGame(renderGameOverlay);

  render();
  return {
    render,
    refreshRoomCall: () => renderRoomCall(store.get()),
    flashRow(sessionId: string): void {
      const row = rosterBody.querySelector<HTMLElement>(
        `.roster-row[data-session="${CSS.escape(sessionId)}"]`,
      );
      if (!row) return;
      row.classList.remove("locate-flash");
      void row.offsetWidth; // restart the animation
      row.classList.add("locate-flash");
      window.setTimeout(() => row.classList.remove("locate-flash"), 1200);
    },
    chatBar(): HTMLElement {
      return chatBar;
    },
    fitMenus,
    destroy(): void {
      shownRoom = undefined;
      window.clearInterval(timerId);
      unsubscribeGame();
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("click", onFloorDocClick);
      window.removeEventListener("resize",fitMenus);
      visual?.removeEventListener("resize",fitMenus);
      visual?.removeEventListener("scroll",fitMenus);
      menuObserver.disconnect();
      if (gameOverlay) {
        gameOverlay.destroy();
        gameOverlay = null;
      }
      layer.remove();
    },
  };
}
