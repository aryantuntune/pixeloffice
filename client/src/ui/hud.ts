// ---------------------------------------------------------------------------
// The DOM HUD overlay. Renders entirely from the Store (server-pushed facts):
// top bar (logo, current area, status pill + dropdown, Join Meeting button),
// roster grouped by presence, invitations, room actions and events. The chat
// input has its own lifetime across reconnects. The HUD displays pushed facts.
// User actions (set status, join or leave an event or meeting) are explicit
// and forwarded through callbacks (human-agency rule: no auto-actions).
// ---------------------------------------------------------------------------

import { fitCompactMenu } from "./compact-viewport";
import { createStationHint } from "./station-hint";
import type { StationAction } from "../interactions";
import type { TableChoices } from "../station-actions";
import { openTablePicker } from "./table-picker";
import { hudRows } from "./hud-rows";
import { createHudMenus, bindTeamPanel } from "./hud-controls";
import { createTeamFind } from "./team-find";
import { teamFocus } from "./team-focus";
import {
  type ActiveGame,
  type MeetingInfo,
  PRESENCE_META,
  PresenceState,
  type PlayerSnapshot,
  type SetStatusPayload,
  type RtcCallKind,
  type RoomCallS2C,
} from "@pixeloffice/shared";
import { roomAudience, type CallSnapshot } from "../rtc/call-session";
import { areaNameFor, loungeAt } from "../floor-display";
import { puzzleAction } from "./puzzle-action";
import { eventDisplay } from "./event-display";
import { officeIcon } from "./emote-icon";
import { deviceTimeLabels, isClockTime } from "./device-time";
import type { EventCard, Store, UiState } from "./state";
import { mountGameOverlay, type GameOverlayHandle } from "./games";

/** Roster grouping order requested by the contract. */
const GROUP_ORDER: PresenceState[] = [
  PresenceState.AVAILABLE,
  PresenceState.IN_MEETING,
  PresenceState.FOCUS,
  PresenceState.BREAK,
  PresenceState.AWAY,
  PresenceState.UNKNOWN,
  PresenceState.OFFLINE,
];

const GROUP_LABEL: Record<PresenceState, string> = {
  [PresenceState.AVAILABLE]: "Available",
  [PresenceState.IN_MEETING]: "In Meeting",
  [PresenceState.FOCUS]: "Focus",
  [PresenceState.BREAK]: "Break",
  [PresenceState.AWAY]: "Away",
  [PresenceState.UNKNOWN]: "Status unavailable",
  [PresenceState.OFFLINE]: "Offline",
};

/** Status options the user can pick (maps to C2S.SET_STATUS). */
const STATUS_OPTIONS: SetStatusPayload["state"][] = ["AVAILABLE", "FOCUS", "BREAK", "AWAY"];

/** Only the last confirmed network classification. The virtual floor can
 * change independently. An absent or unrecognized signal has no badge. */
function placePill(place: PlayerSnapshot["place"]): HTMLElement | null {
  if (place !== "OFFICE" && place !== "REMOTE") return null;
  const pill = document.createElement("span");
  pill.className = "place-pill";
  pill.dataset.place = place;
  pill.textContent = place === "OFFICE" ? "Office network" : "Remote";
  pill.title = place === "OFFICE" ? "Office network at last check" : "Remote at last network check";
  pill.setAttribute("role", "img");
  pill.setAttribute("aria-label", pill.title);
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

function durationLabel(startTime: number, endTime: number): string {
  if (!isClockTime(startTime) || !isClockTime(endTime)) return "Unavailable";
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
  /** The session's native game dialog already contains the live call controls. */
  gameForeground?: HTMLDialogElement;
  placedGames?: boolean;
  onGameOpenChange?(open: boolean): void;
  onPuzzleOpenChange?(open: boolean): void;
  onStationAction?(action: StationAction): void;
  onTablePickerOpenChange?(open: boolean): void;
  hasCallChoices?(): boolean;
  onMenuOpenChange?(open: boolean): void;
  onTeamFindFocus?(active: boolean): void;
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
  onEditSelfProfile?(opener: HTMLButtonElement): void;
  onOpenDesk?(opener: HTMLButtonElement, invitation: HTMLElement): void;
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
  setStationPaused(paused: boolean): void;
  setOfficeShortcuts(enabled: boolean): void;
  canActivateStation(action: StationAction): boolean;
  stationShortcut(offer: TableChoices): StationAction | undefined;
  openTablePicker(offer: TableChoices): void;
  /** Briefly flash a roster row (used by Locate so the user sees who they
   *  panned to). No-op if the row is not currently rendered. */
  flashRow(sessionId: string): void;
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
  logo.innerHTML = '<span class="po-mark" aria-hidden="true"></span><span class="hud-brand-name">Pixel Office</span>';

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

  const floorMenu = document.createElement("div");
  floorMenu.id = floorMenu.className = "hud-floor-menu";
  floorMenu.hidden = true;

  function fitFloorMenu() {
    if (floorMenu.hidden) return;
    if (fitCompactMenu(parent,floorWidget,floorMenu,304)) return;
    const anchor = floorWidget.getBoundingClientRect();
    const shift = Math.min(0, window.innerWidth - 12 - anchor.left - floorMenu.offsetWidth);
    floorMenu.style.left = Math.max(12 - anchor.left, shift) + "px";
    floorMenu.style.maxHeight = Math.min(420, Math.max(72, window.innerHeight - anchor.bottom - 20)) + "px";
  }
  const bindHudMenu = createHudMenus(parent, cb.onMenuOpenChange);
  const floorControl = bindHudMenu(floorWidget, floorButton, floorMenu, fitFloorMenu);
  floorWidget.append(floorButton, floorMenu);

  // --- Self location pill (OPT-IN floor sync) ------------------------------
  // Display-only beside status. The opt-in control lives in Settings.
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
  statusMenu.id = statusMenu.className = "hud-status-menu";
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
      statusControl.choose(item, () => cb.onSetStatus(s));
    });
    statusMenu.appendChild(item);
  }
  statusMenu.appendChild(statusNote);
  if (cb.onEditSelfProfile || cb.onOpenDesk) {
    const divider = document.createElement("div");
    divider.className = "hud-status-divider";
    statusMenu.appendChild(divider);
  }
  function selfAction(label: string, className: string, choose: () => void) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "hud-status-item " + className;
    item.textContent = label;
    item.addEventListener("click", () => statusControl.choose(item, choose));
    statusMenu.appendChild(item);
  }
  if (cb.onEditSelfProfile) selfAction("Edit profile", "hud-status-edit", () => cb.onEditSelfProfile?.(statusPill));
  if (cb.onOpenDesk) selfAction("My desk", "hud-status-desk", () => cb.onOpenDesk?.(statusPill, invitation));
  function fitStatusMenu() {
    if (statusMenu.hidden) return;
    if (!fitCompactMenu(parent,statusWrap,statusMenu,220)) {
      statusMenu.style.removeProperty("left");
      statusMenu.style.removeProperty("max-height");
    }
  }
  const statusControl = bindHudMenu(statusWrap, statusPill, statusMenu, fitStatusMenu);
  statusWrap.append(selfPlace, statusPill, statusMenu);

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
  let renderedDisplayId: string | undefined;
  let renderedSeatId: string | null = null;
  let meetingBtn = createMeetingButton();

  // "Open Meet" anchor — a DISTINCT, explicit affordance that opens the external
  // Google Meet call in a new tab. Shown only when the meeting payload carries a
  // meetLink. Separate from the room-join button: one seats your avatar, this one
  // opens the call. Both are explicit clicks (human-agency rule; never auto-open).
  function createMeetLink(className: string) {
    const link = document.createElement("a");
    link.className = className;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open Meet";
    return link;
  }
  let meetLinkAnchor = createMeetLink("hud-meet-link");
  function createDismissMeetingButton() {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "hud-meeting-dismiss-btn";
    button.title = "Dismiss meeting banner";
    button.setAttribute("aria-label", "Dismiss meeting banner");
    button.textContent = "✕";
    button.hidden = true;
    button.onclick = () => {
      const state = store.get();
      if (!button.isConnected || button !== dismissMeetingBtn || button.hidden || !state.myMeeting ||
          renderedMeeting !== state.myMeeting || renderedDisplayId !== state.meetingDisplayId) return;
      renderMeeting(state, "dismiss");
    };
    return button;
  }
  let dismissMeetingBtn = createDismissMeetingButton();

  const location = document.createElement("div");
  location.className = "hud-location";
  location.append(logo, floorWidget, areaName);
  const invitation = document.createElement("div");
  invitation.className = "hud-invitation";
  invitation.append(meetingBtn, meetLinkAnchor, dismissMeetingBtn);

  // --- Right sidebar -------------------------------------------------------
  const sidebar = document.createElement("div");
  sidebar.className = "hud-sidebar";

  const rosterPanel = document.createElement("div");
  rosterPanel.className = "hud-panel hud-roster";
  const rosterTitle = document.createElement("h2");
  rosterTitle.className = "hud-panel-title";
  rosterTitle.tabIndex = -1;
  const rosterToggle = document.createElement("button");
  rosterToggle.type = "button";
  rosterToggle.className = "hud-roster-toggle";
  rosterToggle.setAttribute("aria-expanded", "true");
  const count = document.createElement("span");
  rosterToggle.append("Team", count);
  const paused = document.createElement("span");
  paused.className = "hud-team-paused";
  paused.textContent = "Walking paused";
  const find = createTeamFind(parent, () => showMatches(), cb.onTeamFindFocus);
  rosterTitle.append(rosterToggle, find.toggle, paused);
  const rosterBody = document.createElement("div");
  rosterBody.className = "hud-panel-body";
  rosterBody.id = "team-people";
  rosterBody.append(find.search);
  rosterToggle.setAttribute("aria-controls", rosterBody.id);
  rosterToggle.addEventListener("click", () => {
    rosterBody.hidden = !rosterBody.hidden;
    find.toggle.hidden = rosterBody.hidden;
    if (rosterBody.hidden) find.close(rosterToggle);
    rosterToggle.setAttribute("aria-expanded", String(!rosterBody.hidden));
  });
  rosterPanel.append(rosterTitle, rosterBody);

  const roomCallPanel = document.createElement("div");
  roomCallPanel.className = "hud-panel hud-room-call";
  const roomCallTitle = document.createElement("h2");
  roomCallTitle.className = "hud-panel-title";
  roomCallTitle.textContent = "In this room";
  const roomCallBody = document.createElement("div");
  roomCallBody.className = "hud-panel-body";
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
  function createReopenMeeting(): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.hidden = true;
    button.className = "hud-meeting-reopen";
    button.textContent = "Show invitation";
    button.addEventListener("click", () => {
      const state = store.get();
      if (!button.isConnected || button !== reopenMeeting || button.hidden || !state.myMeeting ||
          state.myMeeting !== renderedMeeting || state.meetingDisplayId !== renderedDisplayId) return;
      renderMeeting(state, "restore");
      team.showDestination();
      const target = meetingBtn.hidden ? meetLinkAnchor : meetingBtn;
      if (!target.hidden) target.focus({ preventScroll: true });
    });
    return button;
  }
  let reopenMeeting = createReopenMeeting();
  meetingsPanel.append(meetingsTitle, meetingsBody, reopenMeeting);

  const eventsPanel = document.createElement("div");
  eventsPanel.className = "hud-panel hud-events";
  const eventsTitle = document.createElement("h2");
  eventsTitle.className = "hud-panel-title";
  eventsTitle.textContent = "Happening now";
  eventsTitle.tabIndex = -1;
  // Keep events discoverable below a long roster without a second scroll area.
  const jumpToEvents = document.createElement("button");
  jumpToEvents.type = "button";
  jumpToEvents.className = "hud-events-jump";
  jumpToEvents.hidden = true;
  jumpToEvents.addEventListener("click", () => {
    if (jumpToEvents.hidden || !store.get().events.size) return;
    eventsTitle.focus({ preventScroll: true });
    eventsTitle.scrollIntoView?.({ block: "start" });
  });
  rosterTitle.insertBefore(jumpToEvents, paused);
  const eventsBody = document.createElement("div");
  eventsBody.className = "hud-panel-body";
  eventsPanel.append(eventsTitle, eventsBody);

  sidebar.append(rosterPanel, roomCallPanel, meetingsPanel, eventsPanel);

  const sidebarToggle = document.createElement("button");
  sidebarToggle.type = "button";
  sidebarToggle.className = "hud-sidebar-toggle";
  sidebarToggle.textContent = "Team";
  const team = bindTeamPanel(parent, sidebarToggle, sidebar, () => find.close(sidebarToggle));
  const toolbar = document.createElement("div");
  toolbar.className = "hud-toolbar";
  // Keep both menus fixed even when Team needs the same scroller as
  // the actions below it. The DOM and keyboard order never change.
  const primary = document.createElement("div");
  primary.className = "hud-primary";
  primary.append(location, statusWrap);
  toolbar.append(primary, sidebarToggle);
  topBar.append(toolbar, invitation);

  // Showing an invitation or accepting an event can transfer focus to
  // Join, Leave or an external link before the user releases the key.
  for (const controls of [topBar, sidebar, promptEl]) {
    controls.addEventListener("keydown", event => {
      if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
    });
  }
  hudRows(parent).append(topBar);
  layer.append(sidebar);

  // --- Rendering helpers ---------------------------------------------------

  let displayedStatus: PresenceState | undefined;
  let displayedSource: PlayerSnapshot["source"] | undefined;
  function renderStatusPill(self: PlayerSnapshot | undefined): void {
    const state = self?.presence ?? PresenceState.AVAILABLE;
    if (state === displayedStatus && self?.source === displayedSource) return;
    displayedStatus = state;
    displayedSource = self?.source;
    const meta = PRESENCE_META[state];
    statusPill.style.setProperty("--pill-color", meta.color);
    statusPill.innerHTML = "";
    const dot = document.createElement("span");
    dot.className = "presence-dot";
    dot.style.background = meta.color;
    const label = document.createElement("span");
    label.textContent = meta.label;
    const caret = document.createElement("span");
    caret.className = "hud-caret";
    caret.textContent = "▾";
    statusPill.append(dot, label, caret);
    if (state === PresenceState.UNKNOWN) {
      statusNote.hidden = false;
      statusNote.textContent = "Calendar status is unavailable. No active meeting has been confirmed.";
    } else if (self?.source === "CALENDAR") {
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

  let detailsMeeting: MeetingInfo | null | undefined;
  let detailsBuilding: UiState["building"] | undefined;
  let detailsStart: string | undefined;
  function renderMeetingDetails(m: MeetingInfo | null): void {
    const building = store.get().building;
    // The device clock can change while the same invitation is mounted.
    const start = m ? deviceTimeLabels(m.startTime)[0] : undefined;
    if (detailsMeeting === m && detailsBuilding === building && detailsStart === start) return;
    detailsMeeting = m;
    detailsBuilding = building;
    detailsStart = start;
    meetingsBody.replaceChildren();
    if (!m) {
      const empty = document.createElement("div");
      empty.className = "hud-empty";
      empty.textContent = "No confirmed active meeting.";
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
      detailRow("Start", start ?? "Unavailable"),
      detailRow("Duration", durationLabel(m.startTime, m.endTime)),
      detailRow("Room", m.roomName || "Calendar only"),
      ...(m.roomFloorId ? [detailRow("Floor", floorNameFor(store.get(), m.roomFloorId))] : []),
    );
    const { audience } = m;
    if (audience?.kind === "personal-calendar") {
      details.append(detailRow("Source", "On your calendar"));
    } else if (audience?.kind === "office-everyone") {
      details.append(detailRow("Office audience", "Everyone"));
    } else if (audience?.kind === "office-selected" && Number.isSafeInteger(audience.count) && audience.count > 0) {
      details.append(detailRow("Office audience", audience.count + " selected"));
    }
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

  let renderedDismissal = false;
  let invitationBuilding: UiState["building"] | undefined;
  function renderMeeting(state: UiState, request?: "dismiss" | "restore"): void {
    const m = state.myMeeting;
    const seatId = state.joinedMeetingId;
    // A new room or floor is a new offer even on older servers without
    // display IDs. Title, time and video-link edits keep the same dismissal.
    const newOffer = m?.id !== renderedMeeting?.id || m?.roomName !== renderedMeeting?.roomName ||
      m?.roomFloorId !== renderedMeeting?.roomFloorId || state.meetingDisplayId !== renderedDisplayId;
    const dismissed = !!m && !newOffer && seatId === null &&
      (request === "dismiss" || (!request && renderedDismissal));
    if (!newOffer && m === renderedMeeting && seatId === renderedSeatId && dismissed === renderedDismissal &&
        state.building === invitationBuilding) return;
    renderedDismissal = dismissed;
    invitationBuilding = state.building;
    const focus = document.activeElement;
    const recoveryFocused = focus === reopenMeeting;
    if (newOffer && renderedMeeting) {
      // A release on an old Show invitation must not reveal a later offer.
      const next = createReopenMeeting();
      reopenMeeting.replaceWith(next);
      reopenMeeting = next;
    }
    reopenMeeting.hidden = !dismissed || (!m.roomName && !m.meetLink);
    const replaceAction = newOffer || (m !== renderedMeeting && !state.meetingDisplayId) || seatId !== renderedSeatId;
    const replaceLink = replaceAction || renderedMeeting?.meetLink !== m?.meetLink;
    const meetLink = !dismissed && m?.meetLink;
    const hideDismiss = seatId !== null || dismissed || (!m?.roomName && !meetLink);
    const dialogReturn = invitation.closest("dialog")?.querySelector<HTMLElement>("[autofocus]");
    if (dialogReturn && invitation.contains(focus) &&
        (replaceAction || (replaceLink && focus === meetLinkAnchor) || (focus === dismissMeetingBtn && hideDismiss))) {
      dialogReturn.focus({ preventScroll: true });
    } else if (focus === dismissMeetingBtn && request === "dismiss") {
      // Follow keyboard focus without opening Team or stealing another control's focus.
      (sidebar.hidden || reopenMeeting.hidden ? sidebarToggle : reopenMeeting).focus();
    } else if ((replaceAction && invitation.contains(focus)) || (replaceLink && focus === meetLinkAnchor) ||
        (recoveryFocused && reopenMeeting.hidden && request !== "restore") ||
        (focus === dismissMeetingBtn && hideDismiss)) {
      statusPill.focus({ preventScroll: true });
    }
    if (replaceAction) {
      // A press on an old invitation cannot finish as a click on a new
      // destination, or as Leave after the server seats us.
      meetingBtn.onclick = null;
      const next = createMeetingButton();
      meetingBtn.replaceWith(next);
      meetingBtn = next;
      // Dismiss belongs to the same invitation as Join. A held pointer or
      // Space must finish on the original button, even with identical text.
      dismissMeetingBtn.onclick = null;
      const dismiss = createDismissMeetingButton();
      dismissMeetingBtn.replaceWith(dismiss);
      dismissMeetingBtn = dismiss;
    }
    if (replaceLink) {
      const link = createMeetLink("hud-meet-link");
      meetLinkAnchor.removeAttribute("href");
      meetLinkAnchor.replaceWith(link);
      meetLinkAnchor = link;
    }
    renderedMeeting = m;
    renderedDisplayId = state.meetingDisplayId;
    renderedSeatId = seatId;
    if (meetLink) meetLinkAnchor.href = meetLink;
    else meetLinkAnchor.removeAttribute("href");
    meetLinkAnchor.hidden = !meetLink;
    dismissMeetingBtn.hidden = hideDismiss;

    if (seatId !== null) {
      meetingBtn.hidden = false;
      meetingBtn.title = "Leave this meeting";
      meetingBtn.classList.add("joined");
      meetingBtn.textContent = m ? `Leave room · ${m.title}` : "Leave meeting";
      meetingBtn.onclick = () => cb.onLeaveMeeting(seatId);
    } else if (m?.roomName && !dismissed) {
      const floor = m.roomFloorId ? " on " + floorNameFor(state, m.roomFloorId) : "";
      meetingBtn.hidden = false;
      meetingBtn.classList.add("pulse");
      meetingBtn.title = "Join in " + m.roomName + floor;
      meetingBtn.textContent = m.meetLink ? `Join room · ${m.title}` : `Join · ${m.title}`;
      meetingBtn.onclick = () => cb.onJoinMeeting(m);
    } else {
      meetingBtn.hidden = true;
      meetingBtn.onclick = null;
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

  // Replace only display rows when the building is refreshed. The focused
  // camera button survives harmless renames, never a different set of exits.
  const floorRows = document.createElement("div");
  floorMenu.appendChild(floorRows);
  let locateBtn: HTMLButtonElement | undefined;
  let renderedBuilding: UiState["building"] | undefined;
  let renderedFloor: UiState["floor"] | undefined;
  function renderFloorWidget(state: UiState): void {
    const { building, floor } = state;
    if (renderedBuilding === building && renderedFloor === floor) return;
    const previous = renderedFloor;
    renderedBuilding = building;
    renderedFloor = floor;
    const currentId = store.selfFloorId();
    const floors = building?.floors ? [...building.floors].sort((a, b) => a.index - b.index) : [];

    // Hide the whole widget on a single-floor / pre-multifloor server — there is
    // nothing meaningful to show or switch between.
    if (!floor || floors.length <= 1) {
      floorControl.retire(statusPill);
      floorRows.replaceChildren();
      locateBtn?.remove();
      locateBtn = undefined;
      floorButton.removeAttribute("title");
      floorButton.replaceChildren();
      floorButton.removeAttribute("aria-label");
      floorWidget.hidden = true;
      return;
    }
    floorWidget.hidden = false;

    const doors = floor.portals ?? [];
    const exits = previous?.portals ?? [];
    if (previous?.id !== floor.id || doors.length !== exits.length || doors.some((door, i) => {
      const old = exits[i];
      return old.x !== door.x || old.y !== door.y || old.kind !== door.kind ||
        old.toFloorId !== door.toFloorId || old.toX !== door.toX || old.toY !== door.toY;
    })) {
      floorControl.retire();
      locateBtn?.remove();
      locateBtn = undefined;
    }
    const stairs = doors.some(p => p.kind === "stairs");
    const elevator = doors.some(p => p.kind === "elevator");
    const travel = stairs ? (elevator ? "an elevator or stairs" : "stairs") : "an elevator";
    const instruction = doors.length ? "Walk into " + travel + " to change floors." : "No exits on this floor.";
    const current = floors.find((f) => f.id === currentId);
    const currentIndex = current?.index ?? 0;

    floorButton.innerHTML = "";
    const badge = document.createElement("span");
    badge.className = "hud-floor-badge";
    badge.textContent = floorBadgeText(currentIndex);
    const label = document.createElement("span");
    label.className = "hud-floor-label";
    label.textContent = floor.name ?? floorNameFor(state, currentId);
    const caret = document.createElement("span");
    caret.className = "hud-caret";
    caret.textContent = "▾";
    floorButton.append(badge, label, caret);
    floorButton.title = label.textContent;
    floorButton.setAttribute(
      "aria-label",
      `Current virtual floor ${badge.textContent}, ${label.textContent}. ${instruction}`,
    );

    // The menu lists every floor (top floor first so it reads like a lift panel),
    // marking the current one. Rows are DISPLAY ONLY — they never move the avatar.
    floorRows.replaceChildren();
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
      floorRows.appendChild(row);
    }

    const note = document.createElement("div");
    note.className = "hud-floor-note";
    note.textContent = instruction;
    floorRows.appendChild(note);

    // Optional camera-only "locate elevator" affordance (never moves the avatar).
    if (cb.onLocateElevator && doors.length && !locateBtn) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "hud-floor-locate";
      button.textContent = stairs ? (elevator ? "Find the nearest exit" : "Find the stairs") : "Find the elevator";
      button.addEventListener("click", () => {
        floorControl.choose(button, () => cb.onLocateElevator?.());
      });
      locateBtn = button;
      floorMenu.appendChild(button);
    }
    if (!floorMenu.hidden) fitFloorMenu();
  }

  let shownPlace: PlayerSnapshot["place"];
  function renderSelfPlace(place: PlayerSnapshot["place"]): void {
    if (place === shownPlace) return;
    shownPlace = place;
    const pill = placePill(place);
    selfPlace.replaceChildren(...(pill ? [pill] : []));
    selfPlace.hidden = !pill;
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
    profile.innerHTML = '<svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="9" cy="9" r="7"/><path d="M9 8v5M9 5v1.6"/></svg>';
    const current = () => rows.get(id)?.row === row && store.get().players.has(id) && row.isConnected &&
      !row.closest("[hidden], [inert], .hud-hidden");
    profile.onclick = () => { if (current()) cb.onOpenProfile?.(id); };
    locate.onclick = () => {
      if (locate.disabled || !current()) return;
      team.showDestination();
      cb.onLocate?.(id);
    };
    row.onclick = e => { if (e.target === row) locate.click(); };
    row.append(locate, profile);

    let prior: PlayerSnapshot | undefined;
    let x: number, y: number;
    let place: PlayerSnapshot["place"];
    let previousArea: string | null = null;
    let presence: PlayerSnapshot["presence"] | undefined;
    let previousMap: UiState["floor"] | undefined;
    let pill: HTMLElement | null = null;
    function update(state: UiState, p: PlayerSnapshot, beforeChange?: () => void) {
      const regroup = prior !== p || presence !== p.presence;
      const changed = prior !== p || previousMap !== state.floor;
      if (regroup) dot.style.background = PRESENCE_META[p.presence].color;
      if (changed) {
        if (pill && prior?.department !== p.department) beforeChange?.();
        if (p.isNpc) row.dataset.npc = "true";
        else delete row.dataset.npc;
        name.textContent = id === state.selfId ? p.name + " (you)" : p.name;
        name.title = name.textContent;
        chip.dataset.dept = p.department;
        chip.textContent = p.department;
        profile.title = "Open profile for " + name.textContent + ", " + p.department;
        profile.setAttribute("aria-label", profile.title);
        const other = state.floor && p.floorId && p.floorId !== state.floor.id
          ? state.building?.floors.find(f => f.id === p.floorId) : undefined;
        const badge = other ? "· " + floorBadgeText(other.index) : "";
        if (tag.hidden !== !other || tag.textContent !== badge) {
          // A wider floor number can wrap the row before the place pill updates.
          if (pill || p.place) beforeChange?.();
          tag.textContent = badge;
          tag.hidden = !other;
        }
        tag.title = other?.name ?? "";
      }
      if (place !== p.place) {
        const nextPill = placePill(p.place);
        if (prior && pill?.textContent !== nextPill?.textContent) beforeChange?.();
        pill?.remove();
        pill = nextPill;
        // The button's accessible name describes its virtual destination.
        // Expose the network label even when child content is flattened.
        if (pill) {
          sub.append(pill);
          locate.setAttribute("aria-description", pill.title);
        } else locate.removeAttribute("aria-description");
      }
      if (changed || x !== p.x || y !== p.y) {
        const location = areaNameFor(state.floor, p);
        if (changed || previousArea !== location) {
          previousArea = location;
          // A place badge puts the area on a separate line. Moving
          // between two visible names does not change the row height.
          const hidden = location === null || location === p.department;
          if (pill && area.hidden !== hidden) beforeChange?.();
          area.hidden = hidden;
          const prefix = p.department + " · ";
          area.textContent = location?.startsWith(prefix) ? location.slice(prefix.length) : location ?? "";
          area.title = location ?? "";
          locate.disabled = !cb.onLocate || location === null;
          const who = name.textContent + ", " + p.department;
          locate.title = locate.disabled ? "Locate unavailable for " + who :
            "Locate " + who + (hidden ? "" : " · " + area.textContent);
          locate.setAttribute("aria-label", locate.title);
        }
      }
      prior = p;
      ({ x, y, place, presence } = p);
      previousMap = state.floor;
      return regroup;
    }
    return { row, update };
  }

  function showMatches(beforeChange?: () => void) {
    const counts = new Map<PresenceState, number>();
    let shown = 0;
    const players = store.get().players;
    for (const [id, { row }] of rows) {
      const p = players.get(id);
      const match = !!p && find.matches(p.name, p.department);
      if (row.hidden === match) {
        beforeChange?.();
        row.hidden = !match;
      }
      if (match) {
        shown++;
        counts.set(p.presence, (counts.get(p.presence) ?? 0) + 1);
      }
    }
    for (const { status, section, label } of groups) {
      const size = counts.get(status) ?? 0;
      if (section.hidden !== !size) {
        beforeChange?.();
        section.hidden = !size;
      }
      const title = GROUP_LABEL[status] + " (" + size + ")";
      if (label.data !== title) label.data = title;
    }
    emptyRoster.hidden = shown !== 0;
    if (!shown) emptyRoster.textContent = rows.size ? "No matches." : "No one here yet.";
    find.report(shown, rows.size);
  }

  let roster: UiState["players"] | undefined;
  function renderRoster(state: UiState, beforeChange?: () => void): void {
    const hideNpcs = cb.isNpcHidden?.() ?? false;
    // WELCOME and floor replacement start a fresh view, even on the same floor.
    let regroup = state.players !== roster;
    if (regroup) {
      roster = state.players;
      find.retire(rosterTitle);
    }
    for (const [id, entry] of rows) {
      const p = state.players.get(id);
      if (!p || (hideNpcs && p.isNpc)) {
        beforeChange?.();
        entry.row.remove();
        rows.delete(id);
        regroup = true;
      }
    }
    for (const p of state.players.values()) {
      if (p.isNpc && hideNpcs) continue;
      let entry = rows.get(p.sessionId);
      if (!entry) {
        beforeChange?.();
        rows.set(p.sessionId, entry = rosterRow(p.sessionId));
      }
      if (entry.update(state, p, beforeChange)) regroup = true;
    }
    if (!regroup) return;
    showMatches(beforeChange);
    if (count.textContent !== String(rows.size)) count.textContent = String(rows.size);
    const players = [...state.players.values()].filter(p => rows.has(p.sessionId));
    for (const { status, section } of groups) {
      const bucket = players.filter(p => p.presence === status);
      if (!bucket.length) continue;
      bucket.sort((a, b) => Number(b.sessionId === state.selfId) - Number(a.sessionId === state.selfId)
        || a.name.localeCompare(b.name));
      bucket.forEach((p, index) => {
        const entry = rows.get(p.sessionId)!;
        const at = section.children.item(index + 1);
        if (at !== entry.row) {
          beforeChange?.();
          section.insertBefore(entry.row, at);
        }
      });
    }
  }

  // Preserve a decision across unrelated updates. A new audience count is
  // still the same Join, but joining must never focus the new Leave.
  const eventCards = new Map<string, ReturnType<typeof renderEventCard>>();
  const emptyEvents = document.createElement("div");
  emptyEvents.className = "hud-empty";
  emptyEvents.textContent = "No events right now.";
  eventsBody.append(emptyEvents);

  function renderEvents(state: UiState): void {
    const { events } = state;
    const floor = store.selfFloorId();
    let changed = false;
    const focused = document.activeElement;
    let replaceFocus: string | undefined;
    for (const [id, entry] of eventCards) {
      const next = events.get(id);
      if (next && entry.refresh(next, floor)) continue;
      entry.card.remove();
      eventCards.delete(id);
      if (focused === entry.btn) replaceFocus = id;
      changed = true;
    }
    if (!changed && eventCards.size === events.size) return;
    if (!events.size && focused === jumpToEvents) rosterTitle.focus();
    jumpToEvents.hidden = !events.size;
    jumpToEvents.textContent = events.size === 1 ? "1 event" : `${events.size} events`;
    const sorted = [...events.values()].sort((a, b) => {
      if ("leaveOnly" in a) return "leaveOnly" in b ? 0 : -1;
      return "leaveOnly" in b ? 1 : a.startTime - b.startTime;
    });
    if (sorted.length) emptyEvents.remove();
    else eventsBody.append(emptyEvents);
    sorted.forEach((event, index) => {
      let entry = eventCards.get(event.id);
      if (!entry) {
        entry = renderEventCard(event, state.selfId, floor);
        eventCards.set(event.id, entry);
      }
      const at = eventsBody.children.item(index);
      if (at !== entry.card) eventsBody.insertBefore(entry.card, at);
    });
    if (replaceFocus !== undefined) {
      if (parent.closest("[hidden], [inert], .hud-hidden") || document.activeElement !== document.body) return;
      if (!sidebar.hidden && eventCards.has(replaceFocus)) eventsTitle.focus();
      else sidebarToggle.focus({ preventScroll: true });
    } else if (focused instanceof HTMLElement && eventsBody.contains(focused) && document.activeElement !== focused) {
      focused.focus();
    }
  }

  function renderEventCard(ev: EventCard, selfId: string, floor: string) {
    const card = document.createElement("div");
    card.className = "event-card";
    if (!("leaveOnly" in ev)) card.dataset.type = ev.type;
    const head = document.createElement("div");
    head.className = "event-head";
    const mark = document.createElement("span");
    mark.className = "event-emoji";
    mark.setAttribute("aria-hidden", "true");
    const display = "leaveOnly" in ev ? undefined : eventDisplay(ev.type);
    if (display) mark.append(officeIcon(display.icon));
    else mark.textContent = "leaveOnly" in ev ? "✓" : "🎉";
    const titleEl = document.createElement("span");
    titleEl.className = "event-title";
    titleEl.textContent = ev.title;
    head.append(mark, titleEl);

    const meta = document.createElement("div");
    meta.className = "event-meta";
    const progress = document.createElement("div");
    progress.className = "event-progress";
    const fill = document.createElement("i");
    progress.appendChild(fill);
    function updateTime() {
      if ("leaveOnly" in ev) return;
      const total = ev.endTime - ev.startTime;
      const text = `${ev.areaName} · ${timeLeftLabel(ev.endTime)} · ${ev.participantIds.length} joined`;
      if (meta.textContent !== text) meta.textContent = text;
      const remaining = ev.endTime - Date.now();
      const frac = total > 0 ? Math.max(0, Math.min(1, remaining / total)) : 0;
      fill.style.setProperty("--progress", `${(frac * 100).toFixed(1)}%`);
    }
    updateTime();

    const joined = "leaveOnly" in ev || ev.participantIds.includes(selfId);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = joined ? "event-btn leave" : "event-btn join";
    btn.textContent = joined ? "Leave" : "Join";
    btn.setAttribute("aria-label", btn.textContent + " " + ev.title);
    btn.addEventListener("click", () => {
      if (eventCards.get(ev.id)?.btn !== btn || store.get().events.get(ev.id) !== ev ||
          store.selfFloorId() !== floor) return;
      if (joined) cb.onLeaveEvent(ev.id);
      else cb.onJoinEvent(ev.id);
    });

    card.append(head, meta);
    if ("leaveOnly" in ev) meta.textContent = "You’re still joined.";
    else card.append(progress);
    card.append(btn);
    function refresh(next: EventCard, currentFloor: string) {
      if (floor !== currentFloor) return false;
      if (ev === next) return true;
      if ("leaveOnly" in ev || "leaveOnly" in next) {
        if (!("leaveOnly" in ev && "leaveOnly" in next)) return false;
      } else if (ev.areaName !== next.areaName || ev.type !== next.type || ev.startTime !== next.startTime ||
                 joined !== next.participantIds.includes(selfId)) return false;
      if (ev.title !== next.title) {
        titleEl.textContent = next.title;
        btn.setAttribute("aria-label", btn.textContent + " " + next.title);
      }
      ev = next;
      updateTime();
      return true;
    }
    return { card, btn, refresh, updateTime };
  }

  type RoomChoice = {
    room: RoomCallS2C;
    call?: CallSnapshot;
    head: HTMLElement;
    people: HTMLElement;
    names?: HTMLElement;
  };
  let shownRoom: RoomChoice | undefined;

  // Start invites the occupants. Join admits the caller to the displayed audience,
  // even if the physical occupants have changed since the card took focus.
  function sameAudience(a: RoomCallS2C, b: RoomCallS2C): boolean {
    const before = a.callId ? roomAudience(a) : a.occupants;
    const next = b.callId ? roomAudience(b) : b.occupants;
    return before === next || (!!before && !!next && before.length === next.length &&
      before.every((p, i) => p.sessionId === next[i].sessionId));
  }

  function sameEligibility(a?: CallSnapshot, b?: CallSnapshot): boolean {
    return a === b || (a?.available === b?.available && a?.waiting === b?.waiting &&
      a?.current?.callId === b?.current?.callId && a?.current?.membership === b?.current?.membership &&
      a?.current?.kind === b?.current?.kind);
  }

  function renderRoomCall(state: UiState, beforeChange?: () => void): void {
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
    const participants = roomAudience(rc);
    const names = participants ? keep?.names ?? document.createElement("div") : undefined;
    // Keep distinct people with the same name visible. A person appearing
    // in both rows is still just one person.
    const owners = new Map<string, string>();
    const ambiguous = [...rc.occupants, ...(participants ?? [])].some(({ name, sessionId }) => {
      const other = owners.get(name);
      owners.set(name, sessionId);
      return other !== undefined && other !== sessionId;
    });
    const note = ambiguous ? " · Different people share a name." : "";
    const heading = `${rc.roomName} · ${rc.occupants.length} here`;
    const occupants = rc.occupants.map(o => o.name).join(", ") + (participants ? "" : note);
    const listeners = participants ? participants.map(p => p.name).join(", ") + note : undefined;
    // A room snapshot may arrive after the Team roster has already settled.
    // Measure before either row wraps, including when People is collapsed.
    if (keep && (head.textContent !== heading || people.textContent !== occupants || names?.textContent !== listeners)) {
      beforeChange?.();
    }
    if (head.textContent !== heading) head.textContent = heading;
    if (people.textContent !== occupants) people.textContent = occupants;
    if (names && listeners !== undefined && names.textContent !== listeners) names.textContent = listeners;
    if (keep) {
      // The same controls must send the latest authoritative packet and snapshot.
      keep.room = rc;
      keep.call = shown;
      return;
    }

    const focused = roomCallBody.contains(document.activeElement) || document.activeElement === roomClosed;
    const view = { room: rc, call: shown, head, people, names };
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
    people.id = "room-call-people";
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
    if (participants && names) {
      const audience = document.createElement("div");
      audience.className = "room-call-audience";
      audience.id = "room-call-audience";
      const title = document.createElement("strong");
      title.textContent = (rc.kind === "video" ? "Video" : "Voice") + " · " + participants.length + " in call";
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
      startAudioBtn.setAttribute("aria-describedby", "room-call-people");
      startAudioBtn.className = "event-btn room-call-btn";
      startAudioBtn.textContent = "🎤 Start room call";
      startAudioBtn.addEventListener("click", () => {
        if (startAudioBtn.isConnected) choose("audio");
      });

      const startVideoBtn = document.createElement("button");
      startVideoBtn.type = "button";
      startVideoBtn.setAttribute("aria-describedby", "room-call-people");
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
        renderInteractPrompt(store.get());
      }
      return;
    }

    if (!gameOverlay) {
      cb.onGameOpenChange?.(true);
      renderInteractPrompt(store.get(), true);
      gameOverlay = mountGameOverlay(gameOverlayContainer, store, cb);
    }
    gameOverlay.render(game);
  }

  function render(): void {
    const state = store.get();
    const self = store.self();
    if (areaName.hidden !== (state.selfArea === null) || areaName.textContent !== (state.selfArea ?? "")) {
      areaName.hidden = state.selfArea === null;
      areaName.textContent = state.selfArea ?? "";
      areaName.title = state.selfArea ?? "";
    }
    renderFloorWidget(state);
    renderSelfPlace(self?.place);
    renderStatusPill(self);
    renderMeeting(state);
    renderMeetingDetails(state.myMeeting);
    const focus = teamFocus(sidebar, rosterBody, rosterTitle, sidebarToggle, find.field);
    renderRoster(state, rosterBody.hidden ? undefined : focus?.beforeChange);
    renderRoomCall(state, focus?.beforeChange);
    renderEvents(state);

    renderInteractPrompt(state);
    focus?.finish();
  }

  // Preserve the local page and focused control through routine roster changes.
  let book: ReturnType<typeof puzzleAction> | undefined;
  function retirePuzzle() {
    book?.destroy();
    book = undefined;
  }

  let roomInvitation: MeetingInfo | null = null;
  let roomDisplayId: string | undefined;
  let displayedPrompt: string | null = null;
  let stationPaused = false;
  let officeShortcuts = true;
  let station: ReturnType<typeof createStationHint> | undefined;
  let stationId: string | null = null;
  let stationFloor: UiState["floor"] = null;
  let stationAction: StationAction | undefined;
  let retirePicker: (() => void) | undefined;

  function closePicker() {
    if (!retirePicker) return;
    const retire = retirePicker;
    retirePicker = undefined;
    retire();
    cb.onTablePickerOpenChange?.(false);
  }

  function canActivateStation(action: StationAction) {
    if (!station?.available || !stationAction || stationAction !== store.get().stationAction) return false;
    return action === stationAction || ("choices" in stationAction && stationAction.choices.some(c => c === action));
  }

  function restorePromptFocus() {
    if (!promptEl.contains(document.activeElement) || parent.closest("[hidden], [inert]") ||
        parent.querySelector("dialog[open]")) return;
    const hidden = parent.classList.contains("hud-hidden") ||
      statusPill.checkVisibility?.({ checkVisibilityCSS: true }) === false;
    const target = hidden ? parent.querySelector<HTMLButtonElement>(".hud-toggle-btn") : statusPill;
    target?.focus({ preventScroll: true });
  }

  function renderInteractPrompt(state: UiState, playing = !!gameOverlay): void {
    const prompt = state.floor ? state.interactPrompt : null;
    const action = prompt && cb.onStationAction ? state.stationAction : undefined;
    const m = state.myMeeting;
    const room = !prompt && state.floor && m?.roomName && m.meetLink && state.selfArea === m.roomName &&
      (m.roomFloorId === undefined || m.roomFloorId === store.selfFloorId()) ? m : null;
    const call = cb.callSnapshot?.();
    const lounge = cb.onPuzzleOpenChange && !playing && !prompt && !state.interactGameId &&
      !m && !state.joinedMeeting && !state.roomCall && !call?.current && !call?.waiting && !cb.hasCallChoices?.()
      ? loungeAt(state.floor, store.self()) : null;
    const sameLink = room && roomDisplayId && roomDisplayId === state.meetingDisplayId &&
      room.meetLink === roomInvitation?.meetLink;
    const sameRoom = room === roomInvitation && (!room || roomDisplayId === state.meetingDisplayId);
    if ((sameRoom || sameLink) && prompt === displayedPrompt && lounge === (book?.lounge ?? null) &&
        (!prompt || (stationId === state.interactGameId && stationFloor === state.floor && action === stationAction))) return;
    retirePuzzle();
    closePicker();
    restorePromptFocus();
    promptEl.querySelector("a")?.removeAttribute("href");
    roomInvitation = room;
    roomDisplayId = room ? state.meetingDisplayId : undefined;
    displayedPrompt = prompt;
    stationId = prompt ? state.interactGameId : null;
    stationFloor = prompt ? state.floor : null;
    stationAction = action;
    delete promptEl.dataset.stationReserve;
    station = prompt ? createStationHint(prompt, action && {
      label: action.label,
      choices: "choices" in action ? action.choices : undefined,
      retire: restorePromptFocus,
      activate(choice) {
        const current = store.get();
        if (current.floor === stationFloor && current.stationAction === action) cb.onStationAction?.(choice ?? action);
      },
    }, officeShortcuts) : undefined;
    if (station) {
      station.setPaused(stationPaused);
      promptEl.replaceChildren(station.label);
    } else promptEl.replaceChildren();
    if (room?.meetLink) {
      const anchor = createMeetLink("hud-room-meet-link");
      anchor.href = room.meetLink;
      promptEl.append(anchor);
    }
    if (lounge && cb.onPuzzleOpenChange) {
      book = puzzleAction(layer, lounge, cb.onPuzzleOpenChange);
      promptEl.append(book.button);
    }
    promptEl.style.display = room || prompt || book ? "block" : "none";
  }

  function fitMenus() { team.sync(); fitFloorMenu(); fitStatusMenu(); }
  const visual = window.visualViewport;
  window.addEventListener("resize",fitMenus);
  visual?.addEventListener("resize",fitMenus);
  visual?.addEventListener("scroll",fitMenus);
  const menuObserver = new ResizeObserver(fitMenus);
  menuObserver.observe(topBar);
  menuObserver.observe(parent);
  const timerId = window.setInterval(() => {
    for (const entry of eventCards.values()) entry.updateTime();
  }, 1000);
  const unsubscribeGame = store.subscribeGame(renderGameOverlay);

  render();
  return {
    render,
    setStationPaused(paused) {
      stationPaused = paused;
      station?.setPaused(paused);
    },
    setOfficeShortcuts(enabled) {
      officeShortcuts = enabled;
      station?.setOfficeShortcuts(enabled);
    },
    canActivateStation,
    stationShortcut(offer) {
      if (officeShortcuts && canActivateStation(offer)) return station?.preferredChoice ?? offer;
    },
    openTablePicker(offer) {
      if (retirePicker || stationAction !== offer || !canActivateStation(offer) || parent.querySelector("dialog[open]")) {
        return;
      }
      retirePicker = openTablePicker(parent, offer, choice => {
        if (!retirePicker) return;
        retirePicker = undefined;
        cb.onTablePickerOpenChange?.(false);
        if (stationAction !== offer || !canActivateStation(offer) || parent.querySelector("dialog[open]")) return;
        station?.focus();
        if (choice) cb.onStationAction?.(choice);
      });
      cb.onTablePickerOpenChange?.(true);
    },
    refreshRoomCall() {
      renderRoomCall(store.get());
      renderInteractPrompt(store.get());
    },
    flashRow(sessionId: string): void {
      const row = rosterBody.querySelector<HTMLElement>(
        `.roster-row[data-session="${CSS.escape(sessionId)}"]`,
      );
      if (!row || row.hidden) return;
      row.classList.remove("locate-flash");
      void row.offsetWidth; // restart the animation
      row.classList.add("locate-flash");
      window.setTimeout(() => row.classList.remove("locate-flash"), 1200);
    },
    fitMenus,
    destroy(): void {
      shownRoom = undefined;
      dismissMeetingBtn.onclick = null;
      closePicker();
      station = undefined;
      delete promptEl.dataset.stationReserve;
      promptEl.replaceChildren();
      window.clearInterval(timerId);
      eventCards.clear();
      unsubscribeGame();
      retirePuzzle();
      find.retire();
      team.destroy();
      statusControl.destroy();
      floorControl.destroy();
      window.removeEventListener("resize",fitMenus);
      visual?.removeEventListener("resize",fitMenus);
      visual?.removeEventListener("scroll",fitMenus);
      menuObserver.disconnect();
      if (gameOverlay) {
        gameOverlay.destroy();
        gameOverlay = null;
      }
      topBar.remove();
      layer.remove();
    },
  };
}
