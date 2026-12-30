// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";
import { buildDefaultBuilding, PresenceState, type Floor, type PlayerSnapshot } from "@pixeloffice/shared";
import { createHud } from "./hud";
import { Store } from "./state";

const building = buildDefaultBuilding();
const ground = building.floors.find(f => f.index === 0)!;
const lounge = { ...building.floors.find(f => f.index === 1)!, name: "Moon Lounge" };
const self: PlayerSnapshot = {
  sessionId: "self", userId: "me", name: "Riley", department: "Engineering", avatarId: "ruby",
  presence: PresenceState.AVAILABLE, source: "SYSTEM", dir: "down", floorId: ground.id, ...ground.spawn,
};
const peer = { ...self, name: "Sam", sessionId: "peer", userId: "other" };
const callbacks = {
  onSetStatus: vi.fn(), onJoinMeeting: vi.fn(), onLeaveMeeting: vi.fn(), onLocate: vi.fn(),
  onJoinEvent: vi.fn(), onLeaveEvent: vi.fn(), onGameInput: vi.fn(), onLeaveGame: vi.fn(),
};
const root = document.createElement("div");
const top = () => root.querySelector<HTMLElement>(".hud-self-place")!;
const button = () => root.querySelector<HTMLButtonElement>(".hud-floor-btn")!;
const locate = (id: string) => root.querySelector<HTMLButtonElement>(`[data-session="${id}"] .roster-locate`)!;
const badge = (parent: HTMLElement) => parent.querySelector<HTMLElement>(".place-pill");
let store: Store, hud: ReturnType<typeof createHud>;

function arrive(floor: Floor, destinationPeer: PlayerSnapshot) {
  store.changeFloor({
    selfFloorId: floor.id, ...floor.spawn, dir: "down", events: [],
    players: [{ ...destinationPeer, ...floor.spawn, floorId: floor.id }],
  }, { ...building, floors: [ground, floor.id === ground.id ? lounge : floor] });
  hud.render();
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  root.id = "hud-root";
  document.body.append(root);
  store = new Store(self.sessionId);
  store.welcome({ self, players: [peer], events: [], building, meeting: null });
  store.acceptFloor(ground);
  hud = createHud(root, store, callbacks);
});

afterEach(() => {
  hud.destroy();
  root.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("network classification and virtual floor", () => {
  it.each(["OFFICE", "REMOTE"] as const)("keeps one %s signal through both directions and pending geometry", place => {
    store.setPlace("self", place);
    store.setPlace("peer", place);
    hud.render();
    const expected = place === "OFFICE" ? "Office network" : "Remote";
    const initial = badge(top())!;
    const check = () => {
      expect(badge(top())).toBe(initial);
      for (const parent of [top(), locate("self"), locate("peer")]) {
        const current = badge(parent)!;
        expect(current.textContent).toBe(expected);
        expect(computeAccessibleName(current)).toBe(current.title);
        expect(current.title).toMatch(/network.*check/i);
        expect(current.title).not.toMatch(/ground|lounge|working|your/i);
        if (parent !== top()) expect(computeAccessibleDescription(parent)).toBe(current.title);
      }
    };
    check();
    for (const floor of [lounge, ground]) {
      arrive(floor, { ...peer, place });
      expect(button().closest<HTMLElement>(".hud-floor")!.hidden).toBe(true);
      expect(button().hasAttribute("aria-label")).toBe(false);
      check();
      store.acceptFloor(floor);
      hud.render();
      check();
      expect(button().title).toBe(floor.name);
      expect(computeAccessibleName(button())).toContain(`virtual floor ${floor.index || "G"}, ${floor.name}`);
    }
    for (const action of Object.values(callbacks)) expect(action).not.toHaveBeenCalled();
  });

  it("keeps the virtual index distinct for duplicate names and refreshes only the virtual label on rename", () => {
    store.setPlace("self", "OFFICE");
    const duplicate = { ...lounge, name: ground.name };
    arrive(duplicate, { ...peer, place: "REMOTE" });
    const previous = badge(locate("peer"));
    store.acceptFloor(duplicate);
    hud.render();
    expect(computeAccessibleName(button())).toContain(`virtual floor 1, ${ground.name}`);
    const action = locate("peer");
    action.focus();
    store.acceptFloor({ ...duplicate, name: "West wing" });
    store.setPresence("self", PresenceState.AWAY, "MANUAL");
    hud.render();
    expect(computeAccessibleName(button())).toContain("virtual floor 1, West wing");
    expect(badge(locate("peer"))).toBe(previous);
    expect(document.activeElement).toBe(action);
    expect(computeAccessibleDescription(action)).toBe("Remote at last network check");
    expect(badge(top())?.textContent).toBe("Office network");
    expect(store.self()).toMatchObject({ presence: PresenceState.AWAY, source: "MANUAL" });
  });

  it("changes and clears only the reported classification, without a Remote fallback or stale description", () => {
    expect(root.querySelector(".place-pill")).toBeNull();
    store.setPlace("self", "REMOTE");
    store.setPlace("peer", "OFFICE");
    hud.render();
    const action = locate("peer");
    const target = computeAccessibleName(action);
    expect(computeAccessibleDescription(action)).toBe("Office network at last check");
    store.setPlace("peer", "REMOTE");
    store.setPlace("self", undefined);
    hud.render();
    expect(top().hidden).toBe(true);
    expect(badge(locate("self"))).toBeNull();
    expect(computeAccessibleDescription(action)).toBe("Remote at last network check");
    expect(computeAccessibleName(action)).toBe(target);
    for (const absent of [undefined, "UNKNOWN" as PlayerSnapshot["place"]]) {
      store.setPlace("peer", absent);
      hud.render();
      expect(root.querySelector(".place-pill")).toBeNull();
      expect(action.hasAttribute("aria-description")).toBe(false);
      expect(computeAccessibleName(action)).toBe(target);
    }
    expect(store.self()).toEqual(self);
  });

  it("drops an old roster signal on departure and starts a replacement office with only its own labels", () => {
    store.setPlace("self", "REMOTE");
    store.setPlace("peer", "OFFICE");
    hud.render();
    const retired = locate("peer");
    store.removePlayer("peer");
    store.setPlace("peer", "OFFICE");
    store.upsertPlayer({ ...peer, sessionId: "new" });
    hud.render();
    expect(retired.isConnected).toBe(false);
    expect(badge(locate("new"))).toBeNull();
    const oldStore = store;
    hud.destroy();
    store = new Store("fresh");
    store.welcome({ self: { ...self, sessionId: "fresh" }, players: [peer], events: [], building, meeting: null });
    hud = createHud(root, store, callbacks);
    oldStore.setPlace("self", "OFFICE");
    hud.render();
    expect(top().hidden).toBe(true);
    expect(root.querySelector(".place-pill")).toBeNull();
    expect(locate("peer").hasAttribute("aria-description")).toBe(false);
  });
});
