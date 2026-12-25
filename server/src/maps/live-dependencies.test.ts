import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, gameStation, type Building } from "@pixeloffice/shared";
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

  it.each([
    ["pool-table", { games: ["pool"] }, "GAME"],
    ["whiteboard", { boards: ["Engineering"] }, "BOARD"],
  ] as const)("protects the last approach to an unchanged %s", (kind, live, reason) => {
    const close = (b: Building, keepCorner = false) => {
      const floor = b.floors[2];
      const item = floor.furniture.find(f => f.kind === kind && (kind !== "whiteboard" || f.x === 13))!;
      for (let x = item.x - 1; x <= item.x + item.w; x++) {
        for (let y = item.y - 1; y <= item.y + item.h; y++) {
          if (!keepCorner || x !== item.x - 1 || y !== item.y - 1) floor.solid[y][x] = true;
        }
      }
    };
    blocked(() => check(close, live), reason);
    expect(check(b => close(b, true), live)).toEqual([]);
    expect(check(close, {})).toEqual([]);
    blocked(() => check(b => {
      close(b, true);
      const f = b.floors[2];
      const t = f.furniture.find(v => v.kind === kind && (kind !== "whiteboard" || v.x === 13))!;
      f.portals.push({ ...f.portals[0], x: t.x - 2, y: t.y - 1 });
    }, live), reason);
  });

  it("protects the last effective approach for an exact game reference after both new portal and board hints", () => {
    const station = gameStation(main.id, main.furniture.find(f => f.kind === "pool-table")!)!;
    for (const change of ["portal", "board", "none"]) {
      const edit = (b: Building) => {
        const f = b.floors[2];
        const { x, y, w, h } = station;
        for (let i = x - 1; i <= x + w; i++) {
          for (let j = y - 1; j <= y + h; j++) f.solid[j][i] = i !== x - 1 || j !== y - 1;
        }
        const at = { x: x - 2, y: y - 1 };
        if (change === "portal") f.portals.push({ ...f.portals[0], ...at });
        if (change === "board") {
          f.furniture.push({ ...at, w: 1, h: 1, kind: "whiteboard", solid: true });
          f.solid[at.y][at.x] = true;
          f.areas.unshift({ ...at, w: 1, h: 1, name: "Design", type: "DEPARTMENT", department: "Design" });
        }
      };
      if (change === "none") expect(check(edit, { games: [station] })).toEqual([]);
      else blocked(() => check(edit, { games: [station] }), "GAME");
    }
  });

  it("does not call the last approach usable when a board takes over its prompt", () => {
    blocked(() => check(b => {
      const f = b.floors[2];
      const item = f.furniture.find(v => v.kind === "pool-table")!;
      const x = item.x - 1, y = item.y - 1;
      for (let i = x; i <= item.x + item.w; i++) {
        for (let j = y; j <= item.y + item.h; j++) f.solid[j][i] = i !== x || j !== y;
      }
      f.furniture.push({ x: x - 1, y, w: 1, h: 1, kind: "whiteboard", solid: true });
      f.solid[y][x - 1] = true;
      f.areas.unshift({ name: "Team", type: "DEPARTMENT", department: "HR", x: x - 1, y, w: 1, h: 2 });
    }, { games: ["pool"] }), "GAME");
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
