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
