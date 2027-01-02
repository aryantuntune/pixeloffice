// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, PresenceState, type MeetingInfo, type PlayerSnapshot, type SocialEvent } from "@pixeloffice/shared";
import { createHud } from "./hud";
import { officeIcon } from "./emote-icon";
import { mountOfficeChat } from "./office-chat";
import { OfficeInputLocks } from "../input-locks";
import { Store } from "./state";

const building = buildDefaultBuilding();
const office = building.floors.find(f => f.areas.some(a => a.name === "Engineering"))!;
const area = office.areas.find(a => a.name === "Engineering")!;
const self: PlayerSnapshot = {
  sessionId: "self", userId: "guest", name: "Riley", avatarId: "ruby", department: "Engineering",
  dir: "down", x: area.x + 1, y: area.y + 1, floorId: office.id,
  presence: PresenceState.AVAILABLE, source: "SYSTEM",
};

const parent = document.createElement("div");
const btn = (name: string) => parent.querySelector<HTMLButtonElement>("." + name)!;
const callbacks = {
  onMenuOpenChange: vi.fn(),
  onSetStatus: vi.fn(), onJoinMeeting: vi.fn(), onLeaveMeeting: vi.fn(), onLocate: vi.fn(), onOpenProfile: vi.fn(),
  onJoinEvent: vi.fn(), onLeaveEvent: vi.fn(),
  onGameInput: vi.fn(), onLeaveGame: vi.fn(), onLocateElevator: vi.fn(),
  onStationAction: vi.fn(),
  onTablePickerOpenChange: vi.fn(),
};
function escape(el: HTMLElement) {
  el.focus();
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
}
let store: Store, hud: ReturnType<typeof createHud>;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  parent.id = "hud-root";
  document.body.appendChild(parent);
  store = new Store(self.sessionId);
  store.welcome({ self, building, meeting: null, players: [], events: [] });
  store.acceptFloor(office);
  hud = createHud(parent, store, callbacks);
});
afterEach(() => {
  hud.destroy();
  parent.remove();
  parent.className = "";
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("Team focus across roster changes", () => {
  const peer = { ...self, name: "Morgan", userId: "peer", sessionId: "peer" };
  const row = () => parent.querySelector<HTMLElement>('[data-session="peer"]')!;
  const heading = () => btn("hud-roster").querySelector("h2")!;

  beforeEach(() => {
    store.upsertPlayer(peer);
    hud.render();
  });

  it.each([".roster-locate", ".roster-info-btn"])("retires a hidden bot's %s without transferring its action", selector => {
    hud.destroy();
    let hidden = false;
    store.upsertPlayer({ ...peer, isNpc: true });
    hud = createHud(parent, store, { ...callbacks, isNpcHidden: () => hidden });
    const old = row().querySelector<HTMLButtonElement>(selector)!;
    old.focus();
    hidden = true;
    hud.render();
    expect(document.activeElement).toBe(heading());
    old.click();
    expect(callbacks.onLocate).not.toHaveBeenCalled();
    expect(callbacks.onOpenProfile).not.toHaveBeenCalled();
  });

  it("retires just Locate when a teammate moves off floor", () => {
    const locate = row().querySelector<HTMLButtonElement>(".roster-locate")!;
    const profile = row().querySelector<HTMLButtonElement>(".roster-info-btn")!;
    locate.focus();
    store.upsertPlayer({ ...peer, floorId: building.floors.find(f => f.id !== office.id)!.id });
    hud.render();
    expect(document.activeElement).toBe(heading());
    expect(locate.disabled).toBe(true);
    profile.focus();
    store.upsertPlayer(peer);
    hud.render();
    expect(document.activeElement).toBe(profile);
    expect(callbacks.onLocate).not.toHaveBeenCalled();
  });

  it("leaves a newer focus owner alone even if it takes over during removal", () => {
    const retiring = row(), remove = retiring.remove.bind(retiring);
    retiring.querySelector<HTMLButtonElement>(".roster-locate")!.focus();
    const status = btn("hud-status-pill");
    vi.spyOn(retiring, "remove").mockImplementation(() => { remove(); status.focus(); });
    store.removePlayer("peer");
    hud.render();
    expect(document.activeElement).toBe(status);
  });

  it("uses the current Team trigger when the neutral heading is unavailable", () => {
    row().querySelector<HTMLButtonElement>(".roster-info-btn")!.focus();
    heading().hidden = true;
    store.removePlayer("peer");
    hud.render();
    expect(document.activeElement).toBe(btn("hud-sidebar-toggle"));
    expect(btn("hud-sidebar").hidden).toBe(false);
  });

  it.each(["hidden", "inert", "hud-hidden"])("does not focus a neutral target under %s", kind => {
    row().querySelector<HTMLButtonElement>(".roster-locate")!.focus();
    if (kind === "hud-hidden") parent.classList.add(kind);
    else btn("hud-sidebar").setAttribute(kind, "");
    const attempted = vi.spyOn(heading(), "focus");
    store.removePlayer("peer");
    hud.render();
    expect(attempted).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(btn("hud-sidebar-toggle"));
  });

  function joining(top: number, growth = 34) {
    const event: SocialEvent = {
      id: "event", title: "Coffee", type: "COFFEE_BREAK", areaName: "Coffee Area",
      startTime: 1, endTime: 60_000, participantIds: [],
    };
    store.upsertEvent(event);
    hud.render();
    const join = btn("event-btn"), panel = btn("hud-sidebar");
    Object.defineProperties(panel, {
      clientTop: { value: 1 }, clientWidth: { value: 200 }, clientHeight: { value: 100 },
    });
    panel.getBoundingClientRect = () => new DOMRect(0, 19, 202, 102);
    panel.scrollTop = 80;
    join.style.outlineWidth = "2px";
    join.style.outlineOffset = "2px";
    const bounds = vi.fn(() => {
      const groups = parent.querySelectorAll(".roster-group:not([hidden])").length;
      return new DOMRect(8, top + (groups - 1) * growth + 80 - panel.scrollTop, 80, 20);
    });
    join.getBoundingClientRect = bounds;
    join.focus();
    const regroup = () => {
      store.setPresence("peer", PresenceState.FOCUS, "MANUAL");
      hud.render();
    };
    return { panel, join, bounds, regroup, event };
  }

  it.each([
    { top: 90, growth: 34, delta: 28 },
    { top: 92, growth: 64, delta: 60 },
    { top: 62, growth: 36, delta: 2 },
    { top: 40, growth: -34, delta: -18 },
  ])("reveals a previously visible Join and its ring by only $delta px", ({ top, growth, delta }) => {
    const { panel, join, bounds, regroup } = joining(top, growth);
    const focus = vi.spyOn(join, "focus");
    regroup();
    expect(bounds).toHaveBeenCalledTimes(2);
    expect(panel.scrollTop).toBe(80 + delta);
    expect(document.activeElement).toBe(join);
    expect(focus).not.toHaveBeenCalled();
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
  });

  it.each(["dialog", "aria-disabled", "inert"])("leaves %s ownership alone during a regroup", state => {
    const { panel, join, bounds, regroup } = joining(90);
    if (state === "dialog") btn("hud-events").setAttribute("role", state);
    else join.setAttribute(state, "true");
    regroup();
    expect(bounds).not.toHaveBeenCalled();
    expect(panel.scrollTop).toBe(80);
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
  });

  it("does not measure unchanged geometry, even on replacement snapshots or ordinary movement", () => {
    const { panel, bounds } = joining(90);
    store.upsertPlayer({ ...peer, avatarId: "sapphire" });
    hud.render();
    store.movePlayer("peer", peer.x + 1, peer.y, "right", true);
    hud.render();
    store.upsertPlayer({ ...peer, name: "Morgan Lee" });
    hud.render();
    expect(bounds).not.toHaveBeenCalled();
    expect(panel.scrollTop).toBe(80);
  });

  it.each([
    ["REMOTE", "REMOTE"],
    ["OFFICE", "OFFICE"],
    [undefined, "REMOTE"],
  ] as const)("measures before a floor badge can wrap from 9 to 10 (%s → %s)", (from, to) => {
    store.get().building = {
      ...building, floors: [...building.floors,
        { id: "nine", index: 9, name: "West" },
        { id: "ten", index: 10, name: "East" },
      ],
    };
    const original = { ...peer, floorId: "nine", place: from };
    store.upsertPlayer(original);
    const { panel, join, bounds } = joining(95);
    const badge = row().querySelector(".roster-floor")!;
    const measured: string[] = [];
    bounds.mockImplementation(() => {
      measured.push(badge.textContent!);
      const growth = badge.textContent === "· 10" ? 9 : 0;
      return new DOMRect(8, 95 + growth + 80 - panel.scrollTop, 80, 20);
    });
    store.upsertPlayer({ ...original });
    hud.render();
    expect(measured).toEqual([]);
    store.upsertPlayer({ ...original, floorId: "ten", place: to });
    hud.render();
    expect(measured).toEqual(["· 9", "· 10"]);
    expect(panel.scrollTop).toBe(88);
    expect(document.activeElement).toBe(join);
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
  });

  it("checks a wrapping place badge once and ignores equivalent player snapshots", () => {
    const { bounds } = joining(90);
    store.setPlace("peer", "OFFICE");
    hud.render();
    expect(bounds).toHaveBeenCalledTimes(2);
    store.upsertPlayer({ ...peer, place: "OFFICE" });
    hud.render();
    expect(bounds).toHaveBeenCalledTimes(2);
  });

  it.each([5, 98, 144])("does not chase a manually clipped action starting at %i", top => {
    const { panel, join, regroup } = joining(top);
    regroup();
    expect(document.activeElement).toBe(join);
    expect(panel.scrollTop).toBe(80);
  });

  it("cancels a reveal after an intervening scroll", () => {
    const { panel } = joining(90);
    const retiring = row(), remove = retiring.remove.bind(retiring);
    vi.spyOn(retiring, "remove").mockImplementation(() => { remove(); panel.scrollTop = 76; });
    store.removePlayer("peer");
    store.upsertPlayer({ ...peer, sessionId: "other", presence: PresenceState.FOCUS });
    hud.render();
    expect(panel.scrollTop).toBe(76);
  });

  it("does not scroll to a replacement decision", () => {
    const { panel, join, regroup, event } = joining(90);
    store.upsertEvent({ ...event, participantIds: [self.sessionId] });
    regroup();
    expect(join.isConnected).toBe(false);
    expect(document.activeElement).toBe(btn("hud-events").querySelector("h2"));
    expect(panel.scrollTop).toBe(80);
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
    expect(callbacks.onLeaveEvent).not.toHaveBeenCalled();
  });
});

describe("meeting card refresh", () => {
  const meeting = { id: "m", roomName: area.name, roomFloorId: office.id, title: "Weekly review",
    startTime: 0, endTime: 60_000, participantIds: ["guest"], meetLink: "https://meet.example.test/one" };
  const edit = { meetingId: meeting.id, meetingDisplayId: "display", revision: 1, title: "Retro",
    startTime: 60_000, endTime: 960_000 };
  const replacement = "https://meet.example.test/two";

  it.each([
    { change: "a new private display", first: "a", next: "b", fields: {} },
    { change: "a different meeting", first: "a", next: "b", fields: { id: "next" } },
    { change: "a different room", first: "a", next: "a", fields: { roomName: "Other room" } },
    { change: "a different floor", first: "a", next: "a", fields: { roomFloorId: "upstairs" } },
    { change: "a legacy snapshot", first: undefined, next: undefined, fields: { title: "Updated" } },
  ])("retires Dismiss with Join for $change", ({ first, next, fields }) => {
    store.setMeeting(meeting, first);
    hud.render();
    const dismiss = btn("hud-meeting-dismiss-btn");
    const join = btn("hud-meeting-btn");
    dismiss.focus();
    store.setMeeting({ ...meeting, ...fields }, next);
    hud.render();
    expect(dismiss.isConnected).toBe(false);
    expect(join.isConnected).toBe(false);
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    const current = btn("hud-meeting-dismiss-btn");
    expect(current).not.toBe(dismiss);
    dismiss.click();
    expect(current.hidden).toBe(false);
    expect(btn("hud-meeting-reopen").hidden).toBe(true);
    current.click();
    expect(btn("hud-meeting-reopen").hidden).toBe(false);
    btn("hud-meeting-reopen").click();
    expect(current.hidden).toBe(false);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
  });

  it("keeps the same Dismiss through a private display edit and a roster redraw", () => {
    store.setMeeting(meeting, "display");
    hud.render();
    const first = btn("hud-meeting-dismiss-btn");
    const link = btn("hud-meet-link");
    first.focus();
    store.refreshMeeting({ ...edit, meetLink: replacement });
    hud.render();
    store.upsertPlayer({ ...self, userId: "other", sessionId: "peer" });
    hud.render();
    expect(link.isConnected).toBe(false);
    expect(first).toBe(btn("hud-meeting-dismiss-btn"));
    expect(document.activeElement).toBe(first);
    first.click();
    expect(first.hidden).toBe(true);
    expect(btn("hud-meeting-reopen").hidden).toBe(false);
    expect(store.get().myMeeting?.title).toBe(edit.title);
  });

  it("retains no old Dismiss action across seating, clearing, or HUD teardown", () => {
    store.setMeeting(meeting, "display");
    hud.render();
    const first = btn("hud-meeting-dismiss-btn");
    store.setMeetingSeat(meeting.id, true);
    hud.render();
    const seated = btn("hud-meeting-dismiss-btn");
    expect(seated.hidden).toBe(true);
    store.setMeetingSeat(meeting.id, false);
    hud.render();
    const second = btn("hud-meeting-dismiss-btn");
    store.clearMeeting(meeting.id);
    hud.render();
    store.setMeeting(meeting, "display");
    hud.render();
    for (const old of [first, seated, second]) {
      expect(old.isConnected).toBe(false);
      old.click();
    }
    const current = btn("hud-meeting-dismiss-btn");
    expect(current.hidden).toBe(false);
    expect(btn("hud-meeting-reopen").hidden).toBe(true);
    hud.destroy();
    current.click();
    expect(current.isConnected).toBe(false);
    expect(current.hidden).toBe(false);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
  });

  it("restores focus to the dialog when its invitation is replaced", () => {
    store.setMeeting(meeting, "first");
    hud.render();
    const modal = document.createElement("dialog");
    parent.append(modal);
    const fallback = modal.appendChild(document.createElement("button"));
    fallback.autofocus = true;
    const group = btn("hud-invitation");
    modal.append(group);
    const dismiss = btn("hud-meeting-dismiss-btn");
    dismiss.focus();
    store.setMeeting(meeting, "second");
    hud.render();
    expect(document.activeElement).toBe(fallback);
    expect(dismiss.isConnected).toBe(false);
    expect(btn("hud-meeting-dismiss-btn").hidden).toBe(false);
  });

  it("keeps the current room action as the confirmed office audience changes or becomes unknown", () => {
    store.setMeeting({ ...meeting, audience: { kind: "office-selected", count: 2 } }, "display");
    hud.render();
    const action = btn("hud-meeting-btn");
    action.focus();
    expect(btn("meeting-card").textContent).toContain("2 selected");
    store.refreshMeeting({ ...edit, audience: { kind: "office-selected", count: 3 } });
    hud.render();
    expect(btn("meeting-card").textContent).toContain("3 selected");
    store.refreshMeeting({ ...edit, revision: 2 });
    hud.render();
    expect(btn("meeting-card").textContent).not.toMatch(/audience|selected|Invitees|Everyone/i);
    expect(store.get().myMeeting?.participantIds).toEqual(["guest"]);
    expect(document.activeElement).toBe(action);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps the focused room action on the exact offer (joined %s)", joined => {
    store.setMeeting(meeting, "display");
    if (joined) store.setMeetingSeat(meeting.id, true);
    hud.render();
    const action = btn("hud-meeting-btn");
    action.focus();
    store.refreshMeeting({ ...edit, meetLink: replacement });
    hud.render();
    expect(btn("meeting-title").textContent).toBe("Retro");
    expect(btn("meeting-details").textContent).toContain("15m");
    expect(action.textContent).toBe((joined ? "Leave" : "Join") + " room · Retro");
    expect(btn("hud-meeting-btn")).toBe(action);
    expect(document.activeElement).toBe(action);
    expect(btn("hud-room-meet-link").getAttribute("href")).toBe(replacement);
    expect(btn("hud-meet-link").getAttribute("href")).toBe(replacement);
    store.refreshMeeting({ ...edit, revision: 2 });
    hud.render();
    expect(document.activeElement).toBe(action);
    expect(btn("hud-room-meet-link")).toBeNull();
    expect(btn("hud-meet-link").hidden).toBe(true);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
    action.click();
    if (joined) expect(callbacks.onLeaveMeeting).toHaveBeenCalledWith(meeting.id);
    else expect(callbacks.onJoinMeeting).toHaveBeenCalledWith(store.get().myMeeting);
  });

  it.each(["hud-meet-link", "hud-room-meet-link"])("preserves %s for a title edit and retires a replaced URL", name => {
    store.setMeeting(meeting, "display");
    hud.render();
    const first = btn(name);
    first.focus();
    store.refreshMeeting({ ...edit, meetLink: meeting.meetLink });
    hud.render();
    expect(document.activeElement).toBe(first);
    expect(btn(name)).toBe(first);
    store.refreshMeeting({ ...edit, revision: 2, meetLink: replacement });
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    expect(first.isConnected).toBe(false);
    expect(first.hasAttribute("href")).toBe(false);
    const next = btn(name);
    expect(next.getAttribute("href")).toBe(replacement);
    next.focus();
    store.refreshMeeting({ ...edit, revision: 3 });
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    expect(next.isConnected).toBe(false);
    expect(next.hasAttribute("href")).toBe(false);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
  });

  it.each([
    { change: "new offer with the same values", before: "first", after: "second", edit: {} },
    { change: "changed room on a legacy server", before: undefined, after: undefined, edit: { roomName: "Other room" } },
    { change: "changed floor on a legacy server", before: undefined, after: undefined, edit: { roomFloorId: "another-floor" } },
  ])("does not transfer dismissal or a recovery press to a $change", ({ before, after, edit }) => {
    store.setMeeting(meeting, before);
    hud.render();
    btn("hud-meeting-dismiss-btn").click();
    const restore = btn("hud-meeting-reopen");
    restore.focus();

    store.setMeeting({ ...meeting, ...edit }, after);
    hud.render();
    expect(restore.isConnected).toBe(false);
    expect(btn("hud-meeting-btn").hidden).toBe(false);
    expect(btn("hud-meet-link").getAttribute("href")).toBe(meeting.meetLink);
    expect(document.activeElement).toBe(btn("hud-status-pill"));

    btn("hud-meeting-dismiss-btn").click();
    restore.click();
    expect(btn("hud-meeting-btn").hidden).toBe(true);
    expect(btn("hud-meeting-reopen").hidden).toBe(false);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
  });

  it("retires every old destination on a new private offer even with identical values", () => {
    store.setMeeting(meeting, "first");
    hud.render();
    const join = btn("hud-meeting-btn");
    const link = btn("hud-meet-link");
    const room = btn("hud-room-meet-link");
    room.focus();
    store.setMeeting(meeting, "second");
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    for (const old of [link, room]) {
      expect(old.isConnected).toBe(false);
      expect(old.hasAttribute("href")).toBe(false);
    }
    join.click();
    expect(join.isConnected).toBe(false);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();

    const other = btn("hud-floor-btn");
    other.focus();
    btn("hud-meeting-dismiss-btn").click();
    expect(document.activeElement).toBe(other);
    expect(btn("hud-meeting-reopen").hidden).toBe(false);
    expect(btn("hud-room-meet-link").getAttribute("href")).toBe(meeting.meetLink);
  });

  it("keeps a legacy title edit dismissed but shows a room added to a calendar-only invitation", () => {
    const calendar = { ...meeting, roomName: "", roomFloorId: undefined };
    store.setMeeting(calendar);
    hud.render();
    btn("hud-meeting-dismiss-btn").click();
    const restore = btn("hud-meeting-reopen");
    store.setMeeting({ ...calendar, title: "Revised", meetLink: replacement });
    hud.render();
    expect(btn("hud-meeting-reopen")).toBe(restore);
    expect(restore.hidden).toBe(false);
    expect(btn("hud-meet-link").hasAttribute("href")).toBe(false);
    store.setMeeting(meeting);
    hud.render();
    expect(btn("hud-meeting-btn").hidden).toBe(false);
    expect(btn("hud-meeting-reopen").hidden).toBe(true);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
  });

  it("hands focus to Team only when the dismissed button owned it, without opening the drawer", () => {
    parent.classList.add("compact-office");
    hud.fitMenus();
    store.setMeeting({ ...meeting, roomName: "" }, "display");
    hud.render();
    const team = btn("hud-sidebar-toggle");
    const dismiss = btn("hud-meeting-dismiss-btn");
    dismiss.focus();
    dismiss.click();
    expect(document.activeElement).toBe(team);
    expect(team.getAttribute("aria-expanded")).toBe("false");
    team.click();
    btn("hud-meeting-reopen").click();
    expect(document.activeElement).toBe(btn("hud-meet-link"));
    expect(team.getAttribute("aria-expanded")).toBe("false");
    team.focus();
    dismiss.click();
    expect(document.activeElement).toBe(team);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
  });

  it("retires recovery on seat confirmation and keeps only Leave during a withdrawal", () => {
    store.setMeeting(meeting, "display");
    hud.render();
    btn("hud-meeting-dismiss-btn").click();
    const restore = btn("hud-meeting-reopen");
    store.setMeetingSeat(meeting.id, true);
    hud.render();
    expect(btn("hud-meeting-reopen").hidden).toBe(true);
    store.clearMeeting(meeting.id, true);
    hud.render();
    restore.click();
    expect(btn("hud-meeting-btn").textContent).toBe("Leave meeting");
    expect(btn("hud-meet-link").hasAttribute("href")).toBe(false);
    expect(btn("hud-room-meet-link")).toBeNull();
    expect(btn("hud-meeting-reopen").hidden).toBe(true);
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
    btn("hud-meeting-btn").click();
    expect(callbacks.onLeaveMeeting).toHaveBeenCalledTimes(1);
    expect(callbacks.onLeaveMeeting).toHaveBeenCalledWith(meeting.id);
    store.setMeetingSeat(meeting.id, false);
    store.setMeeting(meeting, "recovered");
    hud.render();
    expect(btn("hud-meeting-btn").hidden).toBe(false);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
  });

  it.each([true, false])("keeps a dismissed offer dismissed with or without a room (%s)", room => {
    store.setMeeting({ ...meeting, roomName: room ? area.name : "" }, "display");
    hud.render();
    btn("hud-meeting-dismiss-btn").click();
    const reopen = btn("hud-meeting-reopen");
    reopen.focus();
    store.refreshMeeting(edit);
    hud.render();
    expect(btn("hud-meeting-btn").hidden).toBe(true);
    expect(btn("hud-meet-link").hidden).toBe(true);
    expect(btn("meeting-title").textContent).toBe("Retro");
    expect(reopen.hidden).toBe(!room);
    expect(document.activeElement).toBe(room ? reopen : btn("hud-status-pill"));
    store.refreshMeeting({ ...edit, revision: 2, meetLink: replacement });
    hud.render();
    expect(reopen.hidden).toBe(false);
    expect(btn("hud-meet-link").hasAttribute("href")).toBe(false);
    reopen.click();
    expect(document.activeElement).toBe(btn(room ? "hud-meeting-btn" : "hud-meet-link"));
    expect(btn("hud-meet-link").getAttribute("href")).toBe(replacement);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
  });
});

describe("office controls", () => {
  it.each([
    ["hud-status-pill", "hud-status-menu", "hud-status-item"],
    ["hud-floor-btn", "hud-floor-menu", "hud-floor-locate"],
  ])("reports and releases %s without an action on Escape", (triggerClass, menuClass, itemClass) => {
    const trigger = btn(triggerClass);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(btn(menuClass).hidden).toBe(false);
    escape(btn(itemClass));
    expect(btn(menuClass).hidden).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(callbacks.onSetStatus).not.toHaveBeenCalled();
    expect(callbacks.onLocateElevator).not.toHaveBeenCalled();
  });

  it("requires a fresh activation after Show invitation or an event changes the focused action", () => {
    store.setMeeting({
      id: "m", title: "Review", startTime: 1, endTime: 2, participantIds: [], roomName: "Review room",
      meetLink: "https://meet.example.test/held",
    });
    store.upsertEvent({
      id: "coffee", type: "COFFEE_BREAK", title: "Coffee", areaName: "Coffee Area",
      startTime: 1, endTime: 2, participantIds: [self.sessionId],
    });
    hud.render();
    btn("hud-meeting-dismiss-btn").click();
    btn("hud-meeting-reopen").click();
    expect(document.activeElement).toBe(btn("hud-meeting-btn"));
    for (const name of ["hud-meeting-btn", "hud-meet-link", "event-btn"]) {
      const el = btn(name);
      const press = (key: string, repeat: boolean) =>
        el.dispatchEvent(new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }));
      expect(press("Enter", true)).toBe(false);
      expect(press(" ", true)).toBe(false);
      expect(press("ArrowDown", true)).toBe(true);
      expect(press("Enter", false)).toBe(true);
    }
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    expect(callbacks.onLeaveEvent).not.toHaveBeenCalled();
  });

  it("owns one movement lock through a disclosure switch and profile handoff", () => {
    const locks = new OfficeInputLocks();
    const changes = vi.fn();
    locks.attach({ setInputLocked: changes });
    hud.destroy();
    const editProfile = vi.fn(() => locks.set("profile", true));
    hud = createHud(parent, store, {
      ...callbacks,
      onMenuOpenChange: open => locks.set("hudMenu", open),
      onEditSelfProfile: editProfile,
    });
    btn("hud-status-pill").click();
    expect(changes.mock.calls).toEqual([[false], [true]]);
    btn("hud-floor-btn").click();
    expect(changes.mock.calls).toEqual([[false], [true]]);
    expect(btn("hud-status-menu").hidden).toBe(true);
    expect(btn("hud-floor-menu").hidden).toBe(false);
    btn("hud-status-pill").click();
    const edit = btn("hud-status-edit");
    edit.focus();
    edit.click();
    expect(editProfile).toHaveBeenCalledWith(btn("hud-status-pill"));
    expect(btn("hud-status-menu").hidden).toBe(true);
    expect(changes.mock.calls).toEqual([[false], [true]]);
    locks.set("profile", false);
    expect(changes.mock.calls).toEqual([[false], [true], [false]]);
  });

  it("passes the actual invitation and self control to an explicit My desk action", () => {
    hud.destroy();
    const open = vi.fn();
    hud = createHud(parent, store, { ...callbacks, onOpenDesk: open, onEditSelfProfile: vi.fn() });
    const pill = btn("hud-status-pill");
    pill.click();
    const action = btn("hud-status-desk");
    expect(action.previousElementSibling).toBe(btn("hud-status-edit"));
    action.focus();
    action.click();
    expect(open).toHaveBeenCalledWith(pill, btn("hud-invitation"));
    expect(btn("hud-status-menu").hidden).toBe(true);
    expect(callbacks.onSetStatus).not.toHaveBeenCalled();
    action.click();
    expect(open).toHaveBeenCalledTimes(1);
    pill.click();
    hud.destroy();
    action.click();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("keeps scrolling native, lets focus leave and respects a hidden or retired HUD", async () => {
    const trigger = btn("hud-status-pill");
    trigger.click();
    const item = btn("hud-status-item");
    item.focus();
    const gameKey = vi.fn();
    window.addEventListener("keydown", gameKey);
    try {
      const arrow = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
      item.dispatchEvent(arrow);
      expect(arrow.defaultPrevented).toBe(false);
      expect(gameKey).not.toHaveBeenCalled();
    } finally { window.removeEventListener("keydown", gameKey); }
    const outside = btn("hud-sidebar-toggle");
    outside.focus();
    expect(document.activeElement).toBe(outside);
    expect(callbacks.onMenuOpenChange.mock.calls).toEqual([[true], [false]]);
    trigger.click();
    parent.classList.add("hud-hidden");
    await Promise.resolve();
    expect(btn("hud-status-menu").hidden).toBe(true);
    trigger.click();
    item.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    parent.classList.remove("hud-hidden");
    trigger.click();
    hud.destroy();
    item.click();
    trigger.click();
    expect(callbacks.onMenuOpenChange.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
    expect(callbacks.onSetStatus).not.toHaveBeenCalled();
  });

  it("keeps the focused Locate button for an equivalent floor and retires a replaced destination", () => {
    const trigger = btn("hud-floor-btn");
    trigger.click();
    const locate = btn("hud-floor-locate");
    locate.focus();
    const portals = office.portals.map(portal => ({ ...portal }));
    store.acceptFloor({ ...office, portals, name: "Renamed" });
    hud.render();
    expect(btn("hud-floor-locate")).toBe(locate);
    expect(document.activeElement).toBe(locate);
    expect(trigger.title).toBe("Renamed");
    expect(callbacks.onMenuOpenChange.mock.calls).toEqual([[true]]);
    store.acceptFloor({ ...office, portals: portals.map(p => ({ ...p, x: p.x + 1 })) });
    hud.render();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(callbacks.onMenuOpenChange.mock.calls).toEqual([[true], [false]]);
    trigger.click();
    locate.click();
    expect(callbacks.onLocateElevator).not.toHaveBeenCalled();
    const fresh = btn("hud-floor-locate");
    fresh.focus();
    fresh.click();
    expect(callbacks.onLocateElevator).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
  });

  it("moves focus off a retired floor trigger even when its disclosure is closed", () => {
    btn("hud-floor-btn").focus();
    store.invalidateFloor();
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    expect(callbacks.onMenuOpenChange).not.toHaveBeenCalled();
  });

  it("releases a lost floor and returns only its own focus to the surviving status control", () => {
    btn("hud-floor-btn").click();
    const stale = btn("hud-floor-locate");
    stale.focus();
    store.invalidateFloor();
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    expect(callbacks.onMenuOpenChange.mock.calls).toEqual([[true], [false]]);
    stale.click();
    expect(callbacks.onLocateElevator).not.toHaveBeenCalled();
    store.acceptFloor(office);
    hud.render();
    btn("hud-floor-btn").click();
    const outside = btn("hud-sidebar-toggle");
    outside.focus();
    store.invalidateFloor();
    hud.render();
    expect(document.activeElement).toBe(outside);
  });

  it("keeps one menu open, including when the outside control stops bubbling", () => {
    const status = btn("hud-status-pill"), floor = btn("hud-floor-btn");
    status.click();
    floor.click();
    expect(status.getAttribute("aria-expanded")).toBe("false");
    expect(btn("hud-status-menu").hidden).toBe(true);
    const other = document.createElement("button");
    other.onclick = ev => ev.stopPropagation();
    parent.append(other);
    other.click();
    expect(floor.getAttribute("aria-expanded")).toBe("false");
    other.remove();
  });

  it("returns focus to the trigger after a choice and sends the chosen status once", () => {
    const trigger = btn("hud-status-pill");
    trigger.click();
    const item = btn("hud-status-item");
    item.focus();
    item.click();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(callbacks.onSetStatus).toHaveBeenCalledTimes(1);
  });

  it("folds the desktop list independently and keeps the compact drawer accessible", () => {
    const toggle = btn("hud-sidebar-toggle"), panel = btn("hud-sidebar");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(panel.hidden).toBe(true);
    parent.classList.add("compact-office");
    hud.fitMenus();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    expect(panel.hidden).toBe(false);
    escape(btn("roster-info-btn"));
    expect(document.activeElement).toBe(toggle);
    expect(panel.hidden).toBe(true);
    toggle.click();
    btn("roster-locate").click();
    expect(callbacks.onLocate).toHaveBeenCalledWith(self.sessionId);
    expect(panel.hidden).toBe(true);
    parent.classList.remove("compact-office");
    hud.fitMenus();
    expect(panel.hidden).toBe(true);
  });

  it("lets Tab leave compact Team without focusing a covered control or stealing focus back", () => {
    const toggle = btn("hud-sidebar-toggle"), panel = btn("hud-sidebar");
    const composer = mountOfficeChat(parent, vi.fn());
    const send = vi.fn(() => true);
    composer.welcome({}, self.userId);
    composer.ready(send);
    const chat = btn("hud-chat-input");
    parent.classList.add("compact-office");
    hud.fitMenus();
    toggle.focus();
    toggle.click();
    // A neutral region keeps Tab in Team even when an invitation follows
    // the toolbar button. A held Enter cannot activate a person's row.
    expect(document.activeElement).toBe(panel);
    expect(panel.getAttribute("role")).toBe("region");
    btn("roster-locate").focus();
    expect(panel.hidden).toBe(false);
    chat.focus();
    expect(panel.hidden).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(chat);
    expect(send).not.toHaveBeenCalled();
    expect(callbacks.onLocate).not.toHaveBeenCalled();

    toggle.click();
    btn("roster-info-btn").focus();
    toggle.focus();
    expect(panel.hidden).toBe(false);
    btn("hud-status-pill").focus();
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(btn("hud-status-pill"));

    parent.classList.remove("compact-office");
    hud.fitMenus();
    expect(panel.hidden).toBe(false);
    btn("roster-info-btn").focus();
    chat.focus();
    expect(panel.hidden).toBe(false);
    composer.clear();
    composer.bar.remove();
  });

  it("keeps focus with the same coworker through regrouping and retires controls on departure", () => {
    const peer = { ...self, name: "Morgan", userId: "peer", sessionId: "peer" };
    store.upsertPlayer(peer);
    hud.render();
    const row = parent.querySelector<HTMLElement>('[data-session="peer"]')!;
    const profile = row.querySelector<HTMLButtonElement>(".roster-info-btn")!;
    const locate = row.querySelector<HTMLButtonElement>(".roster-locate")!;
    profile.focus();
    store.setPresence("peer", PresenceState.FOCUS, "MANUAL");
    hud.render();
    expect(document.activeElement).toBe(profile);
    expect(profile.closest(".roster-group")?.textContent).toContain("Focus");
    store.removePlayer("peer");
    hud.render();
    expect(document.activeElement).toBe(btn("hud-roster").querySelector("h2"));
    profile.click();
    locate.click();
    expect(callbacks.onOpenProfile).not.toHaveBeenCalled();
    expect(callbacks.onLocate).not.toHaveBeenCalled();

    store.upsertPlayer(peer);
    hud.render();
    btn("hud-status-pill").focus();
    store.removePlayer("peer");
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
  });

  it("lets people skip the roster to reach calls and events without a nested scroll area", () => {
    const toggle = btn("hud-roster-toggle");
    const list = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.focus();
    toggle.click();
    expect(list.hidden).toBe(true);
    store.upsertPlayer({ ...self, userId: "peer", sessionId: "peer" });
    hud.render();
    expect(toggle.textContent).toContain("2");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(list.hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);
    expect(list.contains(btn("hud-events"))).toBe(false);
    toggle.click();
    expect(list.hidden).toBe(false);
    expect(list.querySelectorAll(".roster-row")).toHaveLength(2);
  });

  it("offers an event shortcut above a long team without joining or retaining a stale action", () => {
    const jump = btn("hud-events-jump");
    expect(jump.hidden).toBe(true);
    const coffee = {
      id: "coffee", type: "COFFEE_BREAK" as const, title: "Coffee", areaName: "Coffee Area",
      startTime: 10, endTime: 300, participantIds: [],
    };
    store.upsertEvent(coffee);
    hud.render();
    expect(jump.hidden).toBe(false);
    expect(jump.textContent).toBe("1 event");
    jump.click();
    expect(document.activeElement).toBe(btn("hud-events").querySelector("h2"));
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
    store.upsertEvent({ ...coffee, id: "another" });
    hud.render();
    expect(jump.textContent).toBe("2 events");
    jump.focus();
    store.removeEvent("coffee");
    store.removeEvent("another");
    hud.render();
    expect(jump.hidden).toBe(true);
    expect(document.activeElement).toBe(btn("hud-roster").querySelector("h2"));
    jump.click();
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: "personal-calendar" }, ["guest"], "Source", "On your calendar"],
    [{ kind: "personal-calendar" }, [], "Source", "On your calendar"],
    [{ kind: "office-selected", count: 3 }, ["guest"], "Office audience", "3 selected"],
    [{ kind: "office-selected", count: 1 }, ["guest"], "Office audience", "1 selected"],
    [{ kind: "office-everyone" }, [], "Office audience", "Everyone"],
  ] as const)("renders the server summary %j independently of delivery scope", (audience, ids, label, value) => {
    const meeting: MeetingInfo = {
      id: "same", title: "Review", roomName: area.name, startTime: 1, endTime: 2,
      participantIds: [...ids], audience,
    };
    store.setMeeting(meeting);
    hud.render();
    const card = btn("meeting-card");
    expect(card.textContent).not.toMatch(/Invitees|guest|attending|delivered/i);
    const row = card.querySelector(".meeting-detail:last-child")!;
    expect(row.querySelector("span")?.textContent).toBe(label);
    expect(row.querySelector("strong")?.textContent).toBe(value);
    const join = btn("hud-meeting-btn");
    join.focus();
    store.movePlayer(self.sessionId, self.x + 1, self.y, "right", true);
    hud.render();
    expect(document.activeElement).toBe(join);
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    join.click();
    expect(callbacks.onJoinMeeting).toHaveBeenCalledWith(meeting);
    store.setMeetingSeat(meeting.id, true);
    hud.render();
    expect(btn("hud-meeting-btn").textContent).toContain("Leave");
    expect(card.contains(row)).toBe(true);
  });

  it("omits an unknown, legacy or invalid summary without guessing from the ID or recipient list", () => {
    const meeting = { title: "Review", roomName: "", startTime: 1, endTime: 2 };
    for (const [id, participantIds] of [["google:entry", ["private"]], ["meeting_123", []]] as const) {
      for (const audience of [undefined, { kind: "unknown" },
        ...[0, -1, Number.NaN, 1.5, "3"].map(count => ({ kind: "office-selected", count }))]) {
        store.setMeeting({ ...meeting, id, participantIds: [...participantIds], audience } as MeetingInfo);
        hud.render();
        const card = btn("meeting-card");
        expect(card.querySelectorAll(".meeting-detail")).toHaveLength(3);
        expect(card.textContent).toContain("Calendar only");
        expect(card.textContent).not.toMatch(/private|Invitees|audience|Everyone|your calendar|selected/i);
        expect(btn("hud-meeting-btn").hidden).toBe(true);
      }
    }
  });

  it("avoids a repeated department while retaining the full accessible location", () => {
    expect(btn("roster-area").hidden).toBe(true);
    expect(btn("roster-locate").getAttribute("aria-label")).toContain("Engineering");
    store.teleportPlayer(self.sessionId, 0, 0);
    hud.render();
    expect(btn("roster-area").hidden).toBe(false);
  });

  it("leaves unchanged toolbar, Team and invitation elements alone during a step in the same area", () => {
    store.setMeeting({
      id: "one", title: "Review", roomName: "Meeting Room A", startTime: 1, endTime: 2,
      participantIds: ["guest"], meetLink: "https://meet.example.test/local",
    });
    store.setPlace(self.sessionId, "OFFICE");
    store.upsertPlayer({ ...self, sessionId: "peer", name: "Kai" });
    hud.render();
    const updates = new MutationObserver(() => {});
    updates.observe(parent, { subtree: true, childList: true, attributes: true, characterData: true });
    try {
      for (let i = 0; i < 12; i++) {
        store.movePlayer("peer", area.x + 2 + i % 2, self.y, "right", true);
        hud.render();
      }
      expect(updates.takeRecords().length).toBe(0);
      store.setPlace(self.sessionId, "REMOTE");
      hud.render();
      expect(btn("hud-self-place").textContent).toContain("Remote");
      expect(btn("hud-status").contains(btn("hud-self-place"))).toBe(true);
      store.setPlace(self.sessionId, undefined);
      hud.render();
      expect(btn("hud-self-place").hidden).toBe(true);
    } finally {
      updates.disconnect();
    }
  });

  it.each([
    ["COFFEE_BREAK", "COFFEE"],
    ["TEA_BREAK", "TEAPOT"],
    ["TEAM_GATHERING", "GATHERING"],
    ["TOWN_HALL", "ANNOUNCEMENT"],
  ] as const)("renders one decorative office mark for %s and keeps the authored title literal", (type, symbol) => {
    const event = {
      id: "event", type, title: "☕ Café & شاي · 🎉 <Design>", areaName: "Lounge",
      startTime: 100, endTime: 10_000, participantIds: [],
    };
    store.upsertEvent(event);
    hud.render();
    const mark = btn("event-emoji");
    const icon = mark.querySelector("svg");
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    expect(mark.childNodes).toHaveLength(1);
    expect(icon?.isEqualNode(officeIcon(symbol))).toBe(true);
    expect(icon?.getAttribute("focusable")).toBe("false");
    expect(btn("event-title").textContent).toBe(event.title);
    expect(btn("event-title").childElementCount).toBe(0);
    const join = btn("event-btn");
    expect(join.getAttribute("aria-label")).toBe("Join " + event.title);
    join.focus();
    store.upsertEvent({ ...event, title: "Tea 🫖 · Team" });
    hud.render();
    expect(document.activeElement).toBe(join);
    expect(mark.firstChild).toBe(icon);
    expect(join.getAttribute("aria-label")).toBe("Join Tea 🫖 · Team");
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
    expect(callbacks.onLeaveEvent).not.toHaveBeenCalled();
  });

  it("retains the unknown event fallback, including when a known type is replaced", () => {
    const event: SocialEvent = {
      id: "event", type: "COFFEE_BREAK", title: "Open studio", areaName: "Lounge",
      startTime: 100, endTime: 10_000, participantIds: [],
    };
    store.upsertEvent(event);
    hud.render();
    store.upsertEvent({ ...event, type: "unknown" as SocialEvent["type"] });
    hud.render();
    expect(btn("event-emoji").textContent).toBe("🎉");
    expect(btn("event-emoji").querySelector("svg")).toBeNull();
    expect(btn("event-btn").getAttribute("aria-label")).toBe("Join Open studio");
  });

  it("keeps focus and event cards through countdown ticks and ordinary office traffic", () => {
    hud.destroy();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const startTime = Date.now();
      const event = {
        id: "coffee", type: "COFFEE_BREAK" as const, title: "Coffee", areaName: "Coffee Area",
        startTime, endTime: startTime + 60_000, participantIds: [],
      };
      store.upsertEvent(event);
      hud = createHud(parent, store, callbacks);
      const join = btn("event-btn");
      expect(join.getAttribute("aria-label")).toBe("Join Coffee");
      const pillText = btn("hud-status-pill").firstChild;
      const initial = btn("event-meta").textContent;
      join.focus();
      vi.advanceTimersByTime(2_000);
      expect(btn("event-meta").textContent).not.toBe(initial);
      expect(document.activeElement).toBe(join);
      store.upsertPlayer({ ...self, sessionId: "peer", name: "Rae" });
      store.movePlayer("peer", 1, 2, "right", true);
      hud.render();
      expect(document.activeElement).toBe(join);
      expect(btn("hud-status-pill").firstChild).toBe(pillText);
      join.click();
      expect(callbacks.onJoinEvent).toHaveBeenCalledWith("coffee");
      store.upsertEvent({ ...event, participantIds: [self.sessionId] });
      hud.render();
      expect(btn("event-btn").textContent).toBe("Leave");
      expect(document.activeElement).toBe(btn("hud-events").querySelector("h2"));
      join.click();
      expect(callbacks.onJoinEvent).toHaveBeenCalledTimes(1);
      const leave = btn("event-btn");
      expect(leave.getAttribute("aria-label")).toBe("Leave Coffee");
      leave.focus();
      leave.click();
      expect(callbacks.onLeaveEvent).toHaveBeenCalledWith("coffee");
      store.removeEvent("coffee");
      hud.render();
      leave.click();
      expect(callbacks.onLeaveEvent).toHaveBeenCalledTimes(1);
      expect(btn("hud-events").textContent).toContain("No events");
      expect(btn("hud-sidebar-toggle")).toBe(document.activeElement);
      hud.destroy();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])("retains only the same event decision (initial membership %s)", joined => {
    const event = {
      id: "coffee", type: "COFFEE_BREAK" as const, title: "Coffee", areaName: "Coffee Area",
      startTime: 100, endTime: 10000, participantIds: joined ? [self.sessionId] : [],
    };
    store.upsertEvent(event);
    hud.render();
    const original = btn("event-btn");
    original.focus();
    store.upsertEvent({ ...event, participantIds: [...event.participantIds, "peer"], endTime: 20000 });
    hud.render();
    expect(btn("event-btn")).toBe(original);
    expect(document.activeElement).toBe(original);
    expect(btn("event-meta").textContent).toContain(joined ? "2 joined" : "1 joined");
    store.upsertEvent({ ...event, participantIds: joined ? [] : [self.sessionId] });
    hud.render();
    const heading = btn("hud-events").querySelector("h2")!;
    expect(document.activeElement).toBe(heading);
    expect(btn("event-btn").textContent).toBe(joined ? "Join" : "Leave");
    for (const key of ["Enter", " "]) {
      const repeat = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
      heading.dispatchEvent(repeat);
      expect(repeat.defaultPrevented).toBe(true);
      heading.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
    }
    original.click();
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
    expect(callbacks.onLeaveEvent).not.toHaveBeenCalled();
    btn("event-btn").click();
    expect(joined ? callbacks.onJoinEvent : callbacks.onLeaveEvent).toHaveBeenCalledWith("coffee");
  });

  it("retires a changed destination and respects focus that left Team", () => {
    const event = {
      id: "gather", type: "TEAM_GATHERING" as const, title: "Meet", areaName: "Lounge",
      startTime: 100, endTime: 200, participantIds: [],
    };
    store.upsertEvent(event);
    hud.render();
    const old = btn("event-btn");
    old.focus();
    store.upsertEvent({ ...event, areaName: "Library" });
    hud.render();
    expect(document.activeElement).toBe(btn("hud-events").querySelector("h2"));
    old.click();
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
    btn("hud-status-pill").focus();
    store.upsertEvent({ ...event, participantIds: [self.sessionId] });
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    store.removeEvent("gather");
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
  });

  it("renders a private Leave without stale offer details, duplicates or a reusable old control", () => {
    const joined = { id: "break", title: "Coffee <team>" };
    const offer = { ...joined, type: "COFFEE_BREAK" as const, participantIds: ["self", "peer"],
      areaName: "Coffee Area", startTime: 1, endTime: 100_000 };
    store.upsertEvent(offer);
    hud.render();
    const old = btn("event-btn");
    old.focus();
    const away = { selfFloorId: "away", dir: self.dir, x: 3, y: 4, players: [], events: [], joinedEvents: [joined] };
    store.changeFloor(away);
    hud.render();
    old.click();
    expect(document.activeElement).toBe(btn("hud-events").querySelector("h2"));
    expect(btn("event-btn").getAttribute("aria-label")).toBe("Leave Coffee <team>");
    expect(btn("event-emoji").textContent).toBe("✓");
    expect(btn("event-emoji").querySelector("svg")).toBeNull();
    expect(btn("event-title").textContent).toBe(joined.title);
    expect(btn("event-meta").textContent).toBe("You’re still joined.");
    expect(parent.querySelector(".event-progress, .event-btn.join, .event-title team")).toBeNull();
    expect(btn("hud-events-jump").textContent).toBe("1 event");
    const leave = btn("event-btn");
    leave.focus();
    store.setJoinedEvents({ sessionId: "self", joinedEvents: [joined, { id: "later", title: "Tea" }] });
    hud.render();
    expect(document.activeElement).toBe(leave);
    expect(btn("hud-events-jump").textContent).toBe("2 events");
    expect(callbacks.onLeaveEvent).not.toHaveBeenCalled();
    leave.click();
    expect(callbacks.onLeaveEvent).toHaveBeenCalledWith(joined.id);
    store.setJoinedEvents({ sessionId: "self", joinedEvents: [] });
    hud.render();
    leave.click();
    expect(callbacks.onLeaveEvent).toHaveBeenCalledOnce();
    expect(callbacks.onJoinEvent).not.toHaveBeenCalled();
    expect(btn("hud-sidebar-toggle")).toBe(document.activeElement);
    store.changeFloor(away);
    hud.render();
    const privateLeave = btn("event-btn");
    store.changeFloor({ ...away, selfFloorId: office.id, events: [offer] });
    hud.render();
    expect(parent.querySelectorAll(".event-card")).toHaveLength(1);
    expect(btn("event-meta").textContent).toContain("2 joined");
    privateLeave.click();
    expect(callbacks.onLeaveEvent).toHaveBeenCalledOnce();
  });

  it("keeps the active event reachable when another starts earlier or expires", () => {
    const event = {
      id: "tea", type: "TEA_BREAK" as const, title: "Tea", areaName: "Coffee Area",
      startTime: 200, endTime: 500, participantIds: [],
    };
    store.upsertEvent(event);
    hud.render();
    const original = btn("event-btn");
    original.focus();
    store.upsertEvent({ ...event, id: "first", startTime: 100, title: "First" });
    hud.render();
    expect(btn("event-title").textContent).toBe("First");
    expect(document.activeElement).toBe(original);
    store.removeEvent("first");
    hud.render();
    expect(document.activeElement).toBe(original);
    original.click();
    expect(callbacks.onJoinEvent).toHaveBeenCalledWith("tea");
  });

  it("keeps one passive station label per owner and retires its adjusted presentation", () => {
    const prompt = btn("hud-interact-prompt");
    const instruction = "Press E to play";
    store.setInteractPrompt(instruction, "first");
    hud.render();
    const label = prompt.querySelector(".station-hint");
    expect(label?.textContent).toBe(instruction);
    expect(prompt.textContent).toBe(instruction);
    expect(prompt.querySelector("button,a,[tabindex]")).toBeNull();
    prompt.dataset.stationReserve = instruction;
    store.upsertPlayer({ ...self, sessionId: "peer", userId: "peer" });
    hud.render();
    expect(prompt.firstElementChild).toBe(label);
    expect(prompt.dataset.stationReserve).toBe(instruction);
    hud.setOfficeShortcuts(false);
    expect(prompt.textContent).toBe("play");
    expect(prompt.dataset.stationReserve).toBe("play");
    hud.setOfficeShortcuts(true);
    expect(prompt.textContent).toBe(instruction);
    store.setInteractPrompt(instruction, "second");
    hud.render();
    expect(prompt.firstElementChild).not.toBe(label);
    expect(prompt.dataset.stationReserve).toBeUndefined();
    prompt.dataset.stationReserve = instruction;
    store.setInteractPrompt(null);
    hud.render();
    expect(prompt.dataset.stationReserve).toBeUndefined();
    expect(prompt.childNodes).toHaveLength(0);
  });

  it("retains only the current table choices through keyboard selection, cancellation and floor replacement", () => {
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
      close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
    });
    const offer = {
      label: "Choose a table (3)",
      choices: [
        { gameId: "left", label: "Play Pool · left" },
        { gameId: "right", label: "Play Pool · right" },
        { gameId: "above", label: "Play Table Tennis" },
      ],
    };
    callbacks.onTablePickerOpenChange.mockImplementation(open => hud.setStationPaused(open));
    store.setInteractPrompt(offer.label, undefined, offer);
    hud.render();
    expect(hud.stationShortcut(offer)).toBe(offer);
    hud.setOfficeShortcuts(false);
    expect(hud.stationShortcut(offer)).toBeUndefined();
    expect(btn("station-action").querySelector("kbd")).toBeNull();
    hud.openTablePicker(offer);
    expect(hud.canActivateStation(offer)).toBe(false);
    btn("table-picker").dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(document.activeElement).toBe(btn("station-action"));
    expect(btn("station-action").hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(callbacks.onStationAction).not.toHaveBeenCalled();
    hud.openTablePicker(offer);
    btn("table-picker-list").querySelectorAll("button")[1].click();
    expect(callbacks.onStationAction.mock.calls[0][0]).toBe(offer.choices[1]);
    hud.openTablePicker(offer);
    const old = btn("table-picker-list").querySelector("button")!;
    store.setInteractPrompt(offer.label, undefined, { ...offer, choices: offer.choices.map(c => ({ ...c })) });
    hud.render();
    expect(parent.querySelector("dialog.table-picker")).toBeNull();
    old.click();
    hud.openTablePicker(offer);
    expect(parent.querySelector("dialog.table-picker")).toBeNull();
    expect(callbacks.onStationAction).toHaveBeenCalledOnce();
    expect(callbacks.onTablePickerOpenChange.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
    callbacks.onTablePickerOpenChange.mockReset();
  });

  it("keeps a focused station action through unrelated renders and retires a same-label arrival", () => {
    const action = { label: "Play Table Tennis", gameId: "lounge:ping-pong" };
    const text = "Press [E] to play Table Tennis";
    store.setInteractPrompt(text, action.gameId, action);
    hud.render();
    const first = btn("station-action");
    expect(first.type).toBe("button");
    expect(hud.canActivateStation(action)).toBe(true);
    expect(hud.canActivateStation({ ...action })).toBe(false);
    expect(first.getAttribute("aria-keyshortcuts")).toBe("E");
    expect(first.querySelector("kbd")?.getAttribute("aria-hidden")).toBe("true");
    first.focus();
    hud.setOfficeShortcuts(false);
    expect(document.activeElement).toBe(first);
    expect(first.textContent).toBe(action.label);
    expect(first.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(hud.canActivateStation(action)).toBe(true);
    hud.setOfficeShortcuts(true);
    expect(first.getAttribute("aria-keyshortcuts")).toBe("E");
    expect(first.querySelectorAll("kbd")).toHaveLength(1);
    store.upsertPlayer({ ...self, sessionId: "peer", userId: "peer" });
    hud.render();
    expect(document.activeElement).toBe(first);
    expect(callbacks.onStationAction).not.toHaveBeenCalled();
    first.click();
    expect(callbacks.onStationAction.mock.calls[0][0]).toBe(action);
    const next = { ...action };
    store.setInteractPrompt(text, next.gameId, next);
    first.click(); // Even before the next render the old owner has expired.
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    expect(btn("station-action")).not.toBe(first);
    first.click();
    expect(callbacks.onStationAction).toHaveBeenCalledOnce();
    btn("station-action").click();
    expect(callbacks.onStationAction.mock.calls[1][0]).toBe(next);
  });

  it("retires the hidden HUD's focused board button on pause, floor loss and teardown", () => {
    const eye = parent.appendChild(document.createElement("button"));
    eye.className = "hud-toggle-btn";
    parent.classList.add("hud-hidden");
    const board = { label: "Open Engineering Whiteboard", department: "Engineering" } as const;
    store.setInteractPrompt("Press [E] to open the Engineering Whiteboard", undefined, board);
    hud.render();
    const first = btn("station-action");
    first.focus();
    hud.setStationPaused(true);
    expect(document.activeElement).toBe(eye);
    expect(hud.canActivateStation(board)).toBe(false);
    expect(parent.querySelector("button.station-action")).toBeNull();
    expect(btn("station-paused").textContent).toBe("Interaction paused");
    hud.setOfficeShortcuts(false);
    expect(parent.querySelector(".station-instruction kbd")).toBeNull();
    hud.setStationPaused(false);
    const next = btn("station-action");
    expect(next.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(hud.canActivateStation(board)).toBe(true);
    expect(next).not.toBe(first);
    first.click();
    parent.setAttribute("inert", "");
    next.click();
    parent.removeAttribute("inert");
    next.focus();
    store.invalidateFloor();
    hud.render();
    expect(document.activeElement).toBe(eye);
    expect(store.get().stationAction).toBeUndefined();
    next.click();
    store.acceptFloor(office);
    store.setInteractPrompt("Board", undefined, board);
    hud.render();
    const last = btn("station-action");
    hud.destroy();
    last.click();
    expect(callbacks.onStationAction).not.toHaveBeenCalled();
  });

  it("pauses only the visible instruction, retaining the exact current measurement and placement", () => {
    const prompt = btn("hud-interact-prompt");
    const first = "Press [E] to play Table Tennis";
    store.setInteractPrompt(first, "table");
    hud.render();
    const label = prompt.firstElementChild!;
    const text = label.firstChild!;
    prompt.dataset.stationReserve = first;
    hud.setStationPaused(true);
    const message = prompt.querySelector(".station-paused");
    expect(message?.textContent).toBe("Interaction paused");
    expect(label.firstChild).toBe(text);
    expect(label.querySelector('[aria-hidden="true"]')?.textContent).toBe(first);
    expect(prompt.dataset.stationReserve).toBe(first);
    hud.setStationPaused(true);
    hud.render();
    expect(prompt.querySelector(".station-paused")).toBe(message);
    expect(prompt.querySelector("button, a, [tabindex]")).toBeNull();

    const board = "Press [E] to open the Design Whiteboard";
    store.setInteractPrompt(board);
    hud.render();
    expect(prompt.dataset.stationReserve).toBeUndefined();
    expect(prompt.querySelector('[aria-hidden="true"]')?.textContent).toBe(board);
    expect(prompt.querySelectorAll(".station-paused")).toHaveLength(1);
    expect(prompt.textContent).not.toContain(first);
    hud.setStationPaused(false);
    expect(prompt.querySelector('[aria-hidden="true"], .station-paused')).toBeNull();
    expect(prompt.textContent).toBe(board);
    hud.setStationPaused(true);
    store.setInteractPrompt(null);
    hud.render();
    expect(prompt.childNodes).toHaveLength(0);
    hud.setStationPaused(false);
    expect(prompt.childNodes).toHaveLength(0);
  });

  it("keeps the focused room link through office traffic and retires a replaced destination", () => {
    const m = {
      id: "room", title: "Review", roomName: area.name, roomFloorId: office.id, startTime: 1, endTime: 2,
      participantIds: ["guest"], meetLink: "https://meet.example.test/one",
    };
    store.setMeeting(m);
    hud.render();
    const inRoom = btn("hud-room-meet-link");
    inRoom.focus();
    hud.setStationPaused(true);
    expect(btn("hud-interact-prompt").querySelector(".station-paused")).toBeNull();
    hud.setStationPaused(false);
    store.upsertPlayer({ ...self, sessionId: "peer", userId: "peer" });
    hud.render();
    expect(document.activeElement).toBe(inRoom);
    expect(btn("hud-room-meet-link")).toBe(inRoom);
    expect(inRoom.getAttribute("href")).toBe(m.meetLink);
    const banner = btn("hud-meet-link");
    store.setMeeting({ ...m, meetLink: "https://meet.example.test/two" });
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    expect(inRoom.hasAttribute("href")).toBe(false);
    expect(banner.hasAttribute("href")).toBe(false);
    expect(btn("hud-room-meet-link").getAttribute("href")).toBe("https://meet.example.test/two");
    const current = btn("hud-room-meet-link");
    current.focus();
    store.setInteractPrompt("Press E to play");
    hud.render();
    expect(current.hasAttribute("href")).toBe(false);
    expect(btn("hud-interact-prompt").textContent).toBe("Press E to play");
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
  });

  it("retires stale invitation actions when a seat or meeting changes", () => {
    const m = {
      id: "room", title: "Review", roomName: area.name, startTime: 1, endTime: 2,
      participantIds: ["guest"], meetLink: "https://meet.example.test/one",
    };
    store.setMeeting(m);
    hud.render();
    const join = btn("hud-meeting-btn");
    join.focus();
    store.setMeetingSeat(m.id, true);
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    expect(btn("hud-meeting-btn")).not.toBe(join);
    join.click();
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    const leave = btn("hud-meeting-btn");
    const link = btn("hud-meet-link");
    link.focus();
    store.clearMeeting(m.id);
    hud.render();
    expect(document.activeElement).toBe(btn("hud-status-pill"));
    expect(link.hasAttribute("href")).toBe(false);
    leave.click();
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
  });

  it("can reveal a dismissed invitation from Meetings without joining or visiting the external provider", () => {
    const invitation = {
      id: "one", title: "Review", roomName: "Meeting Room A", startTime: 1, endTime: 2,
      participantIds: ["guest"], meetLink: "https://meet.example.test/local",
    };
    store.setMeeting(invitation);
    hud.render();
    btn("hud-meeting-dismiss-btn").click();
    const reopen = btn("hud-meeting-reopen");
    expect(reopen.hidden).toBe(false);
    reopen.focus();
    hud.render();
    expect(document.activeElement).toBe(reopen);
    reopen.click();
    expect(btn("hud-meeting-btn").hidden).toBe(false);
    expect(btn("hud-meet-link").hidden).toBe(false);
    expect(document.activeElement).toBe(btn("hud-meeting-btn"));
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
    store.clearMeeting("one");
    hud.render();
    reopen.click();
    expect(btn("hud-meeting-btn").hidden).toBe(true);
    expect(btn("hud-meet-link").hidden).toBe(true);
  });

  it("dismisses only the meeting banner, keeping details without accepting an invitation", () => {
    expect(btn("hud-meeting-dismiss-btn").hidden).toBe(true);
    const invitation = {
      id: "one", title: "Review", roomName: "Meeting Room A", startTime: 1, endTime: 2,
      participantIds: ["guest"], meetLink: "https://meet.example.test/local",
    };
    store.setMeeting(invitation);
    hud.render();
    const dismiss = btn("hud-meeting-dismiss-btn");
    expect(dismiss.hidden).toBe(false);
    dismiss.focus();
    dismiss.click();
    hud.render();
    expect(dismiss.hidden).toBe(true);
    expect(btn("hud-meet-link").hidden).toBe(true);
    expect(btn("hud-meetings").textContent).toContain("Review");
    expect(document.activeElement).toBe(btn("hud-meeting-reopen"));
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    store.setMeeting({ ...invitation, id: "two" });
    hud.render();
    expect(dismiss.isConnected).toBe(false);
    expect(btn("hud-meeting-dismiss-btn").hidden).toBe(false);
  });
});
