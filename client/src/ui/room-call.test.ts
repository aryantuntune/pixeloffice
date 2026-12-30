// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, PresenceState, type RoomCallS2C } from "@pixeloffice/shared";
import type { CallSnapshot } from "../rtc/call-session";
import { createHud, type HudCallbacks, type HudHandle } from "./hud";
import { Store } from "./state";

describe("room call consent", () => {
  const floor = buildDefaultBuilding().floors.find(f => f.anchors["Meeting Room A"])!;
  const me = { name: "Here", sessionId: "local" };
  const host = { name: "Host", sessionId: "host" };
  const peer = { name: "Participant", sessionId: "remote" };
  const room: RoomCallS2C = {
    floorId: floor.id, roomName: "Meeting Room A", occupants: [me], joined: false,
    callId: "live", kind: "audio", participants: [host], rosterRevision: 1,
  };
  let root: HTMLElement, store: Store, hud: HudHandle;
  let snapshot: CallSnapshot;
  const choose = vi.fn();
  const join = () => root.querySelector<HTMLButtonElement>(".room-call-btn-join");
  const show = (value: RoomCallS2C) => { store.setRoomCall(value); hud.render(); };

  beforeEach(() => {
    choose.mockClear();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    root = document.createElement("div");
    document.body.appendChild(root);
    store = new Store(me.sessionId);
    store.upsertPlayer({
      ...me, ...floor.anchors["Meeting Room A"][0], userId: "fixture", avatarId: "ruby", department: "Design",
      floorId: floor.id, dir: "up", presence: PresenceState.AVAILABLE, source: "SYSTEM",
    });
    store.acceptFloor(floor);
    snapshot = { current: null, waiting: false, available: true };
    hud = createHud(root, store, { onRoomCall: choose, callSnapshot: () => snapshot } as unknown as HudCallbacks);
  });

  afterEach(() => {
    hud.destroy();
    root.remove();
    vi.unstubAllGlobals();
  });

  const visitor = { name: "Visitor", sessionId: "other" };
  const empty = { ...room, callId: null, kind: undefined, rosterRevision: undefined, participants: undefined,
    occupants: [me, host] };
  const buttons = () => Array.from(root.querySelectorAll<HTMLButtonElement>(".room-call-btn"));
  function neutral() {
    const element = document.activeElement!;
    expect(element.tagName).not.toBe("BUTTON");
    expect(element.getAttribute("role")).toMatch(/heading|status/);
    expect(element.textContent).toBeTruthy();
    return element;
  }

  it("keeps Join focused through physical arrivals, departures and an equivalent call snapshot", () => {
    show({ ...room, sequence: 1 });
    const button = join()!;
    button.focus();
    show({ ...room, sequence: 2, participants: [{ ...host }], occupants: [me, visitor] });
    expect(root.querySelector(".room-call-people")?.textContent).toBe("Here, Visitor");
    expect(root.querySelector(".room-call-head")?.textContent).toContain("2 here");
    expect(join()).toBe(button);
    expect(document.activeElement).toBe(button);
    snapshot = { ...snapshot };
    hud.refreshRoomCall();
    const latest = { ...room, sequence: 3 };
    show(latest);
    expect(join()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(choose).not.toHaveBeenCalled();
    button.click();
    expect(choose).toHaveBeenCalledOnce();
    expect(choose.mock.calls[0][0]).toBe(latest);
    expect(choose.mock.calls[0][2]).toBe(snapshot);
  });

  it.each(["audio", "video"])("retains %s Start only for the same intended recipients", kind => {
    show(empty);
    const index = kind === "audio" ? 0 : 1;
    const start = buttons()[index];
    start.focus();
    show({ ...empty, sequence: 1, occupants: [{ ...me }, { ...host }] });
    expect(document.activeElement).toBe(start);
    expect(buttons()[index]).toBe(start);
    const changed = { ...empty, sequence: 2, occupants: [me, visitor] };
    show(changed);
    expect(buttons()[index]).not.toBe(start);
    neutral();
    start.click();
    expect(choose).not.toHaveBeenCalled();
    buttons()[index].click();
    expect(choose).toHaveBeenCalledWith(changed, kind, snapshot);
  });

  it.each(["audio", "video"])("keeps %s Start on the same people after a confirmed rename", kind => {
    show({ ...empty, sequence: 1 });
    const start = buttons()[kind === "audio" ? 0 : 1];
    start.focus();
    const occupant = root.querySelector(".room-call-people")!;
    // A local profile edit cannot infer who is in the authorized room card.
    store.updateProfile(me.sessionId, { name: "Optimistic", department: "Design", avatarId: "ruby" });
    hud.render();
    expect(occupant.textContent).toBe("Here, Host");
    const renamed = { ...empty, sequence: 2, occupants: [{ ...me, name: "Updated" }, { ...host, name: "Updated" }] };
    show(renamed);
    expect(occupant.textContent).toMatch(/Updated, Updated.*share a name/);
    expect(start.getAttribute("aria-describedby")).toBe(occupant.id);
    expect(document.activeElement).toBe(start);
    expect(choose).not.toHaveBeenCalled();
    show({ ...empty, sequence: 1 });
    expect(occupant.textContent).not.toContain("Host");
    start.click();
    expect(choose).toHaveBeenCalledOnce();
    expect(choose).toHaveBeenCalledWith(renamed, kind, snapshot);
  });

  it("updates both rows in place, including remote listeners, without renewing Join or leaking identities", () => {
    show({ ...room, sequence: 1, occupants: [me, host], participants: [host, peer] });
    const button = join()!;
    const people = root.querySelector(".room-call-people")!;
    const audience = root.querySelector(".room-call-audience")!;
    button.focus();
    const renamed = { ...host, name: "Renamed" };
    show({ ...room, sequence: 2, occupants: [me, renamed], participants: [renamed, peer] });
    expect(people.textContent).toBe("Here, Renamed");
    expect(audience.textContent).toContain("Renamed, Participant");
    expect(audience.textContent).not.toMatch(/share a name|Participants changed/);
    expect(document.activeElement).toBe(button);
    const current = { ...room, sequence: 3, occupants: [me, renamed], participants: [renamed, { ...peer, name: "Here" }] };
    show(current);
    expect(people.textContent).toBe("Here, Renamed");
    expect(audience.textContent).toMatch(/Renamed, Here.*share a name/);
    expect(root.querySelector(".hud-room-call")?.innerHTML).not.toContain("sessionId");
    expect(audience.textContent).not.toMatch(/remote|local|host/);
    expect(document.activeElement).toBe(button);
    expect(join()).toBe(button);
    expect(choose).not.toHaveBeenCalled();
    button.click();
    expect(choose).toHaveBeenCalledOnce();
    expect(choose).toHaveBeenCalledWith(current, room.kind, snapshot);
  });

  it.each([
    { collapsed: false, moved: false, top: 70, delta: 53 },
    { collapsed: true, moved: false, top: 70, delta: 53 },
    { collapsed: false, moved: true, top: 70, delta: 35 },
    { collapsed: false, moved: false, top: 79, delta: 0 }, // user already scrolled past the ring
  ])("preserves Join through reflow (collapsed $collapsed, moved $moved, top $top)", ({ collapsed, moved, top, delta }) => {
    show({ ...room, occupants: moved ? [me] : [me, host], participants: [host, peer] });
    const panel = root.querySelector<HTMLElement>(".hud-sidebar")!;
    root.querySelector<HTMLElement>("#team-people")!.hidden = collapsed;
    Object.defineProperties(panel, { clientWidth: { value: 220 }, clientHeight: { value: 120 } });
    panel.getBoundingClientRect = () => new DOMRect(0, 0, 220, 120);
    panel.scrollTop = 80;
    const button = join()!;
    button.style.outlineWidth = "2px";
    button.style.outlineOffset = "2px";
    button.focus();
    const people = root.querySelector(".room-call-people")!;
    const names = root.querySelector(".room-call-audience")!;
    const bounds = vi.fn(() => {
      const growth = (people.textContent!.includes("Participant") ? 18 : 0) +
        (names.textContent!.includes("share a name") ? 37 : 0);
      return new DOMRect(8, top + growth + 80 - panel.scrollTop, 120, 44);
    });
    button.getBoundingClientRect = bounds;
    const renamed = { ...host, name: peer.name };
    const update = { ...room, occupants: moved ? [me] : [me, renamed], participants: [renamed, peer] };
    show(update);
    expect(panel.scrollTop).toBe(80 + delta);
    expect(document.activeElement).toBe(button);
    expect(bounds).toHaveBeenCalledTimes(delta ? 2 : 1);

    const peopleText = people.firstChild, nameText = names.querySelector("div")!.firstChild;
    bounds.mockClear();
    show({ ...update, sequence: 7 });
    expect(bounds).not.toHaveBeenCalled();
    expect(people.firstChild).toBe(peopleText);
    expect(names.querySelector("div")!.firstChild).toBe(nameText);
    expect(join()).toBe(button);
    expect(choose).not.toHaveBeenCalled();
  });

  it("keeps a material audience change pending review through a name-only refresh", () => {
    show(room);
    const stale = join()!;
    stale.focus();
    const next = { ...room, participants: [host, peer], rosterRevision: 2 };
    show(next);
    const review = neutral();
    const current = join()!;
    show({ ...next, participants: [host, { ...peer, name: "New name" }] });
    expect(document.activeElement).toBe(review);
    expect(review.textContent).toContain("Review before joining");
    expect(root.querySelector(".room-call-audience")?.textContent).toContain("Host, New name");
    expect(join()).toBe(current);
    stale.click();
    expect(choose).not.toHaveBeenCalled();
  });

  it.each([
    ["revision", { ...room, rosterRevision: 2 }],
    ["same names, different listeners", { ...room, participants: [{ ...host, sessionId: "new" }] }],
    ["kind", { ...room, kind: "video" as const }],
    ["call", { ...room, callId: "other" }],
    ["room", { ...room, roomName: "Meeting Room B" }],
    ["admission", { ...room, joined: true }],
    ["missing audience", { ...room, participants: undefined }],
    ["call ended", empty],
  ] satisfies [string, RoomCallS2C][])("moves a focused choice to neutral context after %s", (_, next) => {
    show(room);
    const old = join()!;
    old.focus();
    show(next);
    const target = neutral();
    if (next.callId === room.callId && next.rosterRevision !== room.rosterRevision) {
      expect(target.textContent).toContain("Review before joining.");
    }
    expect(old.isConnected).toBe(false);
    old.click();
    root.appendChild(old);
    old.click();
    expect(choose).not.toHaveBeenCalled();
    show({ ...next, occupants: [...next.occupants] });
    expect(document.activeElement).toBe(target);
    expect(choose).not.toHaveBeenCalled();
  });

  it("does not move deliberate focus or remove a review notice on a subsequent physical update", () => {
    show(room);
    // The room panel must respect focus in a separately mounted input.
    const input = root.appendChild(document.createElement("input"));
    input.focus();
    expect(document.activeElement).toBe(input);
    const updated = { ...room, participants: [host, peer], rosterRevision: 2 };
    show(updated);
    show({ ...updated, occupants: [me, visitor] });
    expect(root.querySelector(".room-call-audience")?.textContent).toContain("Review before joining");
    expect(document.activeElement).toBe(input);
    store.setRoomCall(null);
    hud.refreshRoomCall();
    expect(document.activeElement).toBe(input);
    expect(choose).not.toHaveBeenCalled();
  });

  it.each(["waiting", "busy", "unavailable", "floor", "leave", "last occupant"])(
    "keeps focus neutral through %s and recovery, including held keys", reason => {
      show(reason === "last occupant" ? empty : room);
      const button = buttons()[0];
      button.focus();
      for (const key of ["Enter", " "]) {
        const held = new KeyboardEvent("keydown", { key, repeat: true, cancelable: true, bubbles: true });
        button.dispatchEvent(held);
        expect(held.defaultPrevented).toBe(true);
      }
      if (reason === "waiting") snapshot = { ...snapshot, waiting: true };
      if (reason === "busy") snapshot = { ...snapshot, current: {
        callId: "other", membership: "seat", kind: "video", participants: [], pending: [],
      } };
      if (reason === "unavailable") snapshot = { ...snapshot, available: false };
      if (reason === "floor") store.invalidateFloor();
      if (reason === "leave") store.setRoomCall(null);
      if (reason === "last occupant") store.setRoomCall({ ...empty, occupants: [me] });
      hud.refreshRoomCall();
      expect(buttons()).toHaveLength(0);
      const notice = neutral();
      if (["floor", "leave", "last occupant"].includes(reason)) {
        expect(notice.textContent).toBe("Room controls closed");
      }
      button.click();
      snapshot = { available: true, current: null, waiting: false };
      store.acceptFloor(floor);
      show(room);
      const target = neutral();
      expect(notice.isConnected).toBe(false);
      target.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
      button.click();
      expect(choose).not.toHaveBeenCalled();
      expect(join()).not.toBe(button);
    });

  it("discards stale callbacks on unrendered state changes and destruction", () => {
    show(room);
    const button = join()!;
    store.setRoomCall({ ...room, sequence: 2 });
    button.click();
    snapshot = { ...snapshot, waiting: true };
    button.click();
    expect(choose).not.toHaveBeenCalled();
    snapshot = { ...snapshot, waiting: false };
    hud.refreshRoomCall();
    const current = join()!;
    hud.destroy();
    root.appendChild(current);
    current.click();
    expect(choose).not.toHaveBeenCalled();
  });

  it("shows admitted listeners even to a lone occupant and requires a fresh choice on a new revision", () => {
    show(room);
    const original = join()!;
    expect(original?.textContent).toContain("Join voice");
    expect(root.querySelector(".room-call-people")?.textContent).toBe("Here");
    expect(root.querySelector(".room-call-audience")?.textContent).toContain("Host");
    const changed = { ...room, participants: [host, peer], rosterRevision: 2 };
    show(changed);
    original.click();
    expect(choose).not.toHaveBeenCalled();
    const audience = root.querySelector(".room-call-audience")!;
    expect(audience.textContent).toContain("Host, Participant");
    expect(audience.textContent).toContain("changed");
    expect(join()!.getAttribute("aria-describedby")).toBe(audience.id);
    join()!.click();
    expect(choose).toHaveBeenCalledWith(changed, "audio", snapshot);
    expect(choose).toHaveBeenCalledOnce();
  });

  it("keeps missing or stale audiences unavailable and clears earlier room choices across a floor crossing", () => {
    const both = [me, { sessionId: "visitor", name: "Visitor" }];
    show({ ...room, occupants: both, participants: undefined });
    expect(join()).toBeNull();
    expect(root.querySelector(".room-call-status")?.textContent).toContain("unavailable");
    show({ ...room, sequence: 4, rosterRevision: 2, participants: [host, peer] });
    const current = join()!;
    show({ ...room, sequence: 3 });
    expect(join()).toBe(current);
    show({ ...room, sequence: 5, floorId: "elsewhere" });
    current.click();
    expect(join()).toBeNull();
    expect(root.querySelector(".room-call-audience")).toBeNull();
    show({ ...room, sequence: 4 });
    expect(join()).toBeNull();
    expect(choose).not.toHaveBeenCalled();
  });

  it("retains the two-person start requirement, busy guard and explicit fresh action", () => {
    const idle = { ...room, callId: null, kind: undefined, rosterRevision: undefined, participants: undefined };
    show(idle);
    expect(root.querySelector(".room-call-btn")).toBeNull();
    show({ ...idle, occupants: [me, host] });
    expect(root.querySelectorAll(".room-call-btn")).toHaveLength(2);
    show(room);
    const previous = join()!;
    snapshot = { ...snapshot, current: { callId: "other", membership: "source", kind: "video", participants: [], pending: [] } };
    hud.refreshRoomCall();
    previous.click();
    expect(join()).toBeNull();
    expect(root.querySelector(".room-call-status")?.textContent).toContain("Leave your current call first");
    expect(choose).not.toHaveBeenCalled();
  });
});
