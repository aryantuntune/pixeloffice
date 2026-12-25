import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, type Building } from "@pixeloffice/shared";
import { ReachableArrivals } from "./arrival.service";
import { LiveLayoutConflict, liveDependencies, type LiveDependencies } from "./live-dependencies";

const before = buildDefaultBuilding();
const main = before.floors[2];
const position = { floorId: main.id, ...main.spawn };
const home = { floorId: main.id, x: main.desks[0].seatX, y: main.desks[0].seatY };
const meeting = { floorId: main.id, areaName: "Meeting Room A" };
const inRoom = { floorId: main.id, ...main.anchors[meeting.areaName][0] };
const empty: LiveDependencies = { people: [], meetings: [], games: [], boards: [] };

function check(changes: (b: Building) => void, live: Partial<LiveDependencies>, events: string[] = []) {
  const after = structuredClone(before);
  changes(after);
  return liveDependencies(before, after, [empty, { ...empty, ...live }], events, new ReachableArrivals(), []);
}

function blocked(run: () => unknown, reason: string, areaName?: string) {
  let failure: unknown;
  try { run(); } catch (e) { failure = e; }
  expect(failure).toBeInstanceOf(LiveLayoutConflict);
  expect(failure).toEqual(expect.objectContaining({ reason, floorId: main.id, areaName }));
  expect(Object.keys(failure as object).sort()).toEqual(["areaName", "floorId", "reason"]);
}

describe("live geometry dependencies", () => {
  it("does not confuse a new entry floor with the return seat of a person on another floor", () => {
    const visitor = { ...before.floors[0].spawn, floorId: before.floors[0].id };
    expect(check(b => {
      b.entryFloorId = "ground";
      b.arrivalPolicy = "reception-first";
      b.floors.reverse();
    }, { people: [{ position: visitor, home }] })).toEqual([visitor, home]);
  });

  it("protects an occupied floor even if another floor reuses its coordinates", () => {
    blocked(() => check(b => b.floors.pop(), { people: [{ position }] }), "POSITION");
  });

  it("protects the home desk even if the seat itself would still be walkable", () => {
    blocked(() => check(b => b.floors[2].desks.shift(), { people: [{ position, home }] }), "HOME");
    blocked(() => check(b => { b.floors[2].desks[0].department = "HR"; },
      { people: [{ position, home }] }), "HOME");
  });

  it("detects both a lost room and a new call prompt created around a person", () => {
    blocked(() => check(b => b.floors[2].areas.shift(), { people: [{ position: inRoom }] }),
      "ROOM", meeting.areaName);
    blocked(() => check(b => {
      b.floors[2].areas.unshift({ ...main.areas[0], name: "Quiet", ...main.spawn, w: 1, h: 1 });
    }, { people: [{ position }] }), "ROOM", "Quiet");
  });

  it("protects meeting slots even if every participant has walked away", () => {
    blocked(() => check(b => b.floors[2].anchors[meeting.areaName].reverse(),
      { people: [{ position }], meetings: [meeting] }), "MEETING", meeting.areaName);
  });

  it("requires active event destinations to stay on the same floor with the same bounds and anchors", () => {
    const coffee = ["Coffee Area"];
    blocked(() => check(b => { b.floors[2].id = "other"; }, {}, coffee), "EVENT", coffee[0]);
    blocked(() => check(b => { b.floors[2].areas.find(a => a.name === coffee[0])!.x++; }, {}, coffee),
      "EVENT", coffee[0]);
    blocked(() => check(b => { b.floors[2].anchors[coffee[0]].pop(); }, {}, coffee), "EVENT", coffee[0]);
    expect(check(() => {}, {}, ["Coffee Area", "No current destination"])).toEqual([]);
  });

  it("rejects newly resolving destinations while an event is already active", () => {
    blocked(() => check(building => {
      const next = building.floors[2];
      next.areas.find(a => a.name === "Lounge")!.name = "Garden";
      next.anchors.Garden = next.anchors.Lounge;
      delete next.anchors.Lounge;
    }, {}, ["Garden"]), "EVENT", "Garden");
  });

  it.each([
    ["pool", "pool-table"], ["connect-four", "arcade-cabinet"],
    ["ping-pong", "ping-pong-table"], ["tic-tac-toe", "chess-table"],
  ] as const)("preserves stations for %s even if other floors have an identical kind", (game, kind) => {
    const move = (b: Building) => { b.floors[2].furniture.find(f => f.kind === kind)!.x++; };
    blocked(() => check(move, { games: [game] }), "GAME");
    expect(check(move, {})).toEqual([]);
    expect(check(b => b.floors[2].furniture.reverse(), { games: [game] })).toEqual([]);
  });

  it("matches department boards by area as well as footprint", () => {
    const reassign = (b: Building) => {
      b.floors[2].areas.find(a => a.department === "Engineering")!.department = "HR";
    };
    blocked(() => check(reassign, { boards: ["Engineering"] }), "BOARD");
    expect(check(reassign, { boards: ["Design"] })).toEqual([]);
    expect(check(b => b.floors[2].furniture.reverse(), { boards: ["Engineering"] })).toEqual([]);
  });

  it("does not block an unrelated edit during a meeting, event and game", () => {
    expect(check(b => { b.name = "North"; b.floors[0].name = "Garden"; }, {
      people: [{ position: inRoom, home }], meetings: [meeting], games: ["pool"], boards: ["Engineering"],
    }, ["Coffee Area"])).toEqual([inRoom, home]);
  });
});
