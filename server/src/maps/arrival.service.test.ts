import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, type Building, type Floor } from "@pixeloffice/shared";
import { ReachableArrivals, type Arrival, type Occupancy } from "./arrival.service";

const arrivals = new ReachableArrivals();

function office(id = "hub", rows = ["S.#D", "###.", "...."]): Floor {
  const floor: Floor = {
    id, index: 0, name: id, width: rows[0].length, height: rows.length,
    areas: [], desks: [], walls: [], furniture: [], spawn: { x: 0, y: 0 }, anchors: {}, portals: [],
    solid: rows.map(row => [...row].map(c => c === "#")),
  };
  rows.forEach((row, y) => [...row].forEach((c, x) => {
    if (c === "S") floor.spawn = { x, y };
    if (c === "D") floor.desks.push({ x, y: y + 1, seatX: x, seatY: y, department: "Design" });
    if (c === "P") floor.portals.push({ x, y, kind: "stairs", toFloorId: "away", toX: 0, toY: 0 });
  }));
  return floor;
}

const plan = (...floors: Floor[]): Building => ({ id: "test", name: "Test", floors });
const hub = (x: number, y = 0): Arrival => ({ floorId: "hub", x, y });
const room = (...occupied: Arrival[]): Occupancy => ({
  players: new Map(occupied.map((tile, i) => [String(i), tile])), groundFloorId: "hub",
});

describe("reachable arrivals", () => {
  it("keeps desk-first in an existing deployment and respects the new entrance and policy", () => {
    const seed = buildDefaultBuilding();
    const legacy = arrivals.enter(seed, "Design", room())!;
    const main = seed.floors.find(f => f.id === "floor-2")!;
    expect(legacy.floorId).toBe(main.id);
    expect(main.desks.some(d => d.department === "Design" &&
      d.seatX === legacy.x && d.seatY === legacy.y)).toBe(true);

    const hubFloor = office("hub", ["S..D", "...#"]);
    const custom = { ...plan(main, hubFloor), entryFloorId: "hub" };
    expect(arrivals.enter(custom, "Design", room())).toEqual(hub(3));
    expect(arrivals.enter(custom, "Product", room())).toEqual(hub(0));
    expect(arrivals.enter(custom, "Design", room(hub(3)))).toEqual(hub(0));
    const reception = { ...custom, arrivalPolicy: "reception-first" } as const;
    expect(arrivals.enter(reception, "Design", room())).toEqual(hub(0));
    expect(arrivals.enter(reception, "Design", room(hub(0)))).toEqual(hub(1));
    expect(arrivals.enter({ ...custom, entryFloorId: "gone" }, "Design", room())).toBeNull();
  });

  it("cannot select a reachable-looking tile through a wall or a lift", () => {
    const enclosed = office();
    expect(arrivals.enter(plan(enclosed), "Design", room(hub(0)))).toEqual(hub(1));
    expect(arrivals.enter(plan(enclosed), "Design", room(hub(0), hub(1)))).toBeNull();
    expect(arrivals.land(enclosed, hub(3), room())).toBeNull();

    const cut = office("hub", ["S.P.."]);
    expect(arrivals.land(cut, hub(0), room(hub(0), hub(1)))).toBeNull();
    expect(arrivals.land(cut, hub(2), room())).toBeNull();
    expect(arrivals.land(cut, hub(4), room())).toBeNull();
  });

  it("resolves overflow by path length and reads occupancy afresh for each request", () => {
    const floor = office("hub", ["S#.", ".#.", "..."]);
    const people = room(hub(0), hub(0, 1), hub(0, 2));
    expect(arrivals.land(floor, hub(0), people)).toEqual(hub(1, 2));
    expect(arrivals.land(floor, hub(0), { ...people, mover: "0" })).toEqual(hub(0));
    expect(arrivals.land(floor, hub(0), room({ ...hub(0), floorId: "other" }))).toEqual(hub(0));
    expect(arrivals.land(floor, hub(0), {
      players: new Map([["legacy", { x: 0, y: 0 }]]), groundFloorId: "hub",
    })).toEqual(hub(0, 1));
  });

  it("retains the original home floor across revisions and never forces a return", () => {
    const other = office("other");
    const building = { ...plan(other, office()), entryFloorId: "other" };
    expect(arrivals.returnHome(building, hub(1), room())).toEqual(hub(1));
    expect(arrivals.returnHome(building, hub(1), room(hub(1)))).toEqual(hub(0));
    expect(arrivals.returnHome(building, hub(1), room(hub(1), hub(0)))).toBeNull();
    expect(arrivals.returnHome(plan(other), hub(1), room())).toBeNull();
    for (const row of ["S#", "SP", "S"]) {
      const replacement = office("hub", [row]);
      expect(arrivals.returnHome(plan(replacement), hub(1), room())).toEqual(hub(0));
    }
  });

  it("keeps a meeting inside its named seats and rejects ambiguous remote rooms", () => {
    const floor = office("hub", ["S...P."]);
    floor.anchors.Studio = [hub(1), hub(2), hub(4), hub(5)];
    const duplicate = { ...floor, id: "other" };
    expect(arrivals.areaFloor(plan(floor), "Studio", "away")).toBe(floor);
    expect(arrivals.areaFloor(plan(floor, duplicate), "Studio", "other")).toBe(duplicate);
    expect(arrivals.areaFloor(plan(floor, duplicate), "Studio", "away")).toBeNull();
    for (const name of ["missing", "constructor", "toString"]) {
      expect(arrivals.areaFloor(plan(floor), name, "hub")).toBeNull();
      expect(arrivals.seat(floor, name, 0, room())).toBeNull();
    }
    expect(arrivals.seat(floor, "Studio", 0, room(hub(1)))).toEqual(hub(2));
    expect(arrivals.seat(floor, "Studio", 2, room(hub(2)))).toEqual(hub(1));
    expect(arrivals.seat(floor, "Studio", 0, room(hub(1), hub(2)))).toBeNull();
  });

  it("needs a reachable in-area anchor, not a portal, an isolated tile or an empty marker", () => {
    const floor = office("hub", ["S..#.", "..P#."]);
    const name = "Coffee Area";
    floor.areas.push({ name, type: "COFFEE", x: 2, y: 0, w: 3, h: 2 });
    const supported = () => arrivals.hasVenue(plan(floor), name, "COFFEE", "hub");
    expect(supported()).toBe(false);
    floor.anchors[name] = [hub(2, 1), hub(4), hub(3), hub(1)];
    expect(supported()).toBe(false);
    floor.anchors[name].push(hub(2));
    expect(supported()).toBe(true);
    expect(arrivals.seat(floor, name, 0, room(hub(1), hub(2)))).toBeNull();
    expect(supported()).toBe(true);
    floor.areas.push({ ...floor.areas[0] });
    expect(supported()).toBe(false);
  });
});
