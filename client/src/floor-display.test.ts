import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, PresenceState, type PlayerSnapshot, type WelcomePayload } from "@pixeloffice/shared";
import { areaNameFor, displayFloor, legacyMap, onFloor } from "./floor-display";

const building = buildDefaultBuilding();
const [, atrium, garden] = building.floors;
const visitor: PlayerSnapshot = {
  sessionId: "self", userId: "p", name: "Sage", avatarId: "amber", presence: PresenceState.AVAILABLE,
  department: "Design", source: "SYSTEM", dir: "left", x: 2, y: 4,
};
const p = { ...visitor, floorId: atrium.id };

describe("location on the displayed floor", () => {
  it("uses the actual floor, requires matching IDs and treats a missing floor as unknown", () => {
    expect(areaNameFor(atrium, p)).toBe("Cabin NW");
    expect(areaNameFor(garden, { ...p, floorId: garden.id })).toBe("Meeting Room A");
    expect(areaNameFor(garden, p)).toBeNull();
    expect(areaNameFor(atrium, visitor)).toBeNull();
    expect(areaNameFor(atrium)).toBeNull();
    expect(areaNameFor(null, p)).toBeNull();
    expect(areaNameFor({ ...atrium, areas: [] }, p)).toBe("Hallway");
  });

  it("uses the first overlapping area even for a blocked tile and reflects a rename", () => {
    const first = { ...atrium.areas[0], x: p.x, y: p.y, name: "Atlas & Co" };
    const floor = { ...atrium, areas: [first, ...atrium.areas], solid: atrium.solid.map(row => row.map(() => true)) };
    expect(areaNameFor(floor, p)).toBe(first.name);
    expect(areaNameFor({ ...floor, areas: [{ ...first, name: "Zephyr" }] }, p)).toBe("Zephyr");
    expect(areaNameFor({ ...garden, areas: [first] }, p)).toBeNull();
  });

  it.each([[-1, 4], [1, -1], [atrium.width, 0], [0, atrium.height], [1.25, 5], [NaN, 4], [4, Infinity]])(
    "omits invalid coordinates (%s, %s)", (x, y) => {
      expect(onFloor(atrium, { ...p, x, y })).toBe(false);
      expect(areaNameFor(atrium, { ...p, x, y })).toBeNull();
    },
  );

  it("allows the starter map only when the welcome has no floor or building metadata", () => {
    const legacy: WelcomePayload = { self: visitor, players: [], events: [], meeting: null };
    expect(areaNameFor(legacyMap(legacy), visitor)).toBe("Meeting Room A");
    expect(legacyMap({ ...legacy, self: p })).toBeNull();
    expect(legacyMap({ ...legacy, building })).toBeNull();
    expect(legacyMap({ ...legacy, players: [p] })).toBeNull();
    expect(areaNameFor(legacyMap(legacy), p)).toBeNull();
  });

  it("labels both kinds of route from the loaded destination, preserving authored labels and IDs", () => {
    const target = { ...garden, name: "Garden" };
    const link = { ...atrium.portals[0], label: undefined, toFloorId: target.id };
    const floor = { ...atrium, portals: [
      { ...link, kind: "elevator" as const }, { ...link, kind: "stairs" as const }, { ...link, label: "Rooftop" },
    ] };
    const named = displayFloor({ ...building, floors: [floor, target] }, floor);
    expect(named.portals.map(t => t.label)).toEqual(["Elevator ↑ Garden", "Stairs ↑ Garden", "Rooftop"]);
    expect(displayFloor(building, named)).toBe(named);
    expect(floor.portals[0].label).toBeUndefined();
  });

  it("uses linked IDs and floor numbers even with duplicate names, gaps and unordered drafts", () => {
    const [ground, first, top] = building.floors;
    const below = { ...ground, name: "Gallery", index: -4 };
    const above = { ...top, name: "Gallery", index: 7 };
    const named = displayFloor({ ...building, floors: [above, first, below] }, first);
    expect(named.portals.map(p => p.label)).toEqual(["Elevator ↓ -4 · Gallery", "Elevator ↑ 7 · Gallery"]);
  });

  it("never guesses a direction or leaks an ID for a tied or missing destination", () => {
    const [ground, first] = building.floors;
    const plan = { ...building, floors: [first, { ...ground, index: first.index }] };
    expect(displayFloor(plan, first).portals.map(p => p.label)).toEqual(["Elevator → Ground Floor", "Elevator"]);
    const saved = { ...first, portals: first.portals.map(p => ({ ...p, label: "Elevator ↓ Custom" })) };
    expect(displayFloor(plan, saved)).toBe(saved);
  });
});
