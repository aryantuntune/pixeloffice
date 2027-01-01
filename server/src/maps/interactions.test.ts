import { describe, expect, it } from "vitest";
import {
  FloorInteractions, STARTER_TABLES, WINDOW_WEAVE_TABLE, buildDefaultBuilding, deriveCollision, gameStation,
  playableStation, sameStation,
  type Floor, type Furniture,
} from "@pixeloffice/shared";
import { interactionsFor } from "./floor-interactions";

function floor(id = "lobby"): Floor {
  return {
    id, name: "Office", index: 0, width: 12, height: 10, spawn: { x: 1, y: 1 },
    walls: [], furniture: [], desks: [], anchors: {}, areas: [], portals: [],
    solid: Array.from({ length: 10 }, () => Array(12).fill(false)),
  };
}

function table(x: number, y: number, w = 1, h = 1): Furniture {
  return { kind: "pool-table", solid: true, x, y, w, h };
}

function lookup(f: Floor) {
  f.solid = deriveCollision(f);
  return new FloorInteractions(f);
}

describe("floor interactions", () => {
  it("reserves each alias for its exact original floor, kind, origin and size", () => {
    const b = structuredClone(buildDefaultBuilding());
    const main = b.floors[2];
    const index = new FloorInteractions(main);
    for (const original of STARTER_TABLES) {
      const item = main.furniture.find(f => f.kind === original.kind)!;
      const id = "lounge:" + original.type;
      const station = index.get(id)!;
      expect(station).toMatchObject({ ...original, id, starter: true, floorId: main.id });
      expect(index.accessible(station)).toBe(true);
      expect(playableStation(station)).toBe(true);
      for (const change of [{ w: item.w + 1 }, { x: item.x + 1 }, { y: item.y - 1 }, { h: item.h + 1 }]) {
        const copy = gameStation(main.id, { ...item, ...change })!;
        expect(copy.id).toMatch(/^station:v1:/);
        expect(playableStation(copy)).toBe(false);
        expect(playableStation(copy, true)).toBe(!("w" in change || "h" in change));
      }
      const other = gameStation("ground", item)!;
      expect(other.starter).toBe(false);
      expect(playableStation(other, true)).toBe(true);
      expect(gameStation("ground", { ...item, solid: false })).toBeUndefined();
    }
    const lobby = new FloorInteractions(b.floors[0]);
    const cue = lobby.at(38, 12);
    expect(cue).toMatchObject({ kind: "games", choices: [{ type: "tic-tac-toe", starter: false }] });
    expect(lobby.gameAt("lounge:tic-tac-toe", { x: 38, y: 12 })).toBeUndefined();
  });

  it("recognizes a solid authored Window Weave table without adding one to the starter office", () => {
    const f = floor("studio");
    const item = { ...WINDOW_WEAVE_TABLE, x: 4, y: 4 };
    expect(buildDefaultBuilding().floors.flatMap(floor => floor.furniture).some(i => i.kind === item.kind)).toBe(false);
    expect(gameStation(f.id, { ...item, solid: false })).toBeUndefined();
    expect(gameStation(f.id, { ...item, w: 1 })).toBeUndefined();
    expect(gameStation(f.id, { ...item, kind: "table" })).toBeUndefined();
    f.furniture.push(item);
    const index = lookup(f);
    const station = gameStation(f.id, item)!;
    expect(station).toMatchObject({ type: "window-weave", starter: false });
    expect(playableStation(station)).toBe(true);
    expect(index.gameAt(station.id, { x: 5, y: 5 })).toEqual(station);
    expect(index.gameAt(station.id, { x: 5, y: 4 })).toBeUndefined();
    expect(index.get("lounge:window-weave")).toBeUndefined();
    expect(gameStation("another", item)?.id).not.toBe(station.id);
    expect(gameStation(f.id, { ...item, y: 6 })?.id).not.toBe(station.id);
    expect(index.accessible(station)).toBe(true);
  });

  it("indexes all four edges and all four corners of an authored footprint and no farther", () => {
    const f = floor("f/1:🪴");
    const item = table(3, 3, 5, 2);
    f.furniture.push(item);
    const index = lookup(f), id = gameStation(f.id, item)!.id;
    for (let y = 0; y < f.height; y++) for (let x = 0; x < f.width; x++) {
      const perimeter = x >= 2 && x <= 8 && y >= 2 && y <= 5 && (x === 2 || x === 8 || y === 2 || y === 5);
      expect(!!index.gameAt(id, { x, y })).toBe(perimeter);
    }
    expect(index.at(-1, 4)).toBeUndefined();
    expect(index.at(12, 2)).toBeUndefined();
    expect(index.at(5.5, 3)).toBeUndefined();
    expect(lookup(floor()).at(3, 3)).toBeUndefined();
  });

  it("keeps opaque IDs separate and stable under reorder and renaming", () => {
    const f = floor('east:9/"A"');
    f.furniture.push(table(2, 2), table(4, 4));
    const station = gameStation(f.id, f.furniture[1])!;
    const changed = gameStation(f.id, table(4, 4, 2))!;
    expect(changed.id).toBe(station.id);
    expect(sameStation(changed, station)).toBe(false);
    expect(gameStation(f.id + " ", f.furniture[1])?.id).not.toBe(station.id);
    f.furniture.reverse();
    f.index = 8;
    f.name = "New";
    expect(lookup(f).get(station.id)).toEqual(station);
    f.furniture.push(table(4, 4, 2));
    expect(() => lookup(f)).toThrow(/Duplicate/);
  });

  it("keeps every reachable game in stable edge-before-corner order", () => {
    const f = floor();
    const positions = [[4, 3], [3, 4], [5, 4], [4, 5], [3, 3], [5, 3], [3, 5], [5, 5]];
    // A gap at the bottom lets someone actually walk up to the shared tile.
    for (const [x, y] of positions) if (x !== 4 || y !== 5) f.furniture.push(table(x, y));
    for (let n = 0; n < 2; n++) {
      f.furniture.reverse();
      const cue = lookup(f).at(4, 4);
      if (cue?.kind !== "games") throw Error("missing choices");
      expect(cue.choices.map(s => [s.x, s.y])).toEqual(positions.filter(([x, y]) => x !== 4 || y !== 5));
    }
  });

  it("prioritizes a nearby portal, then an actual department board, then the game", () => {
    const f = floor();
    f.furniture.push(table(5, 4), { ...table(4, 3), kind: "whiteboard" });
    expect(lookup(f).at(4, 4)?.kind).toBe("games");
    f.areas.push({ x: 3, y: 2, w: 2, h: 2, name: "Team", type: "DEPARTMENT", department: "Product" });
    expect(lookup(f).at(4, 4)).toEqual({ kind: "board", department: "Product" });
    f.portals.push({ x: 3, y: 4, kind: "stairs", toFloorId: "next", toX: 1, toY: 1 });
    const index = lookup(f);
    expect(index.at(4, 4)?.kind).toBe("portal");
    expect(index.at(3, 4)?.kind).toBe("portal");
    expect(index.gameAt(gameStation(f.id, f.furniture[0])!.id, { x: 4, y: 4 })).toBeUndefined();
  });

  it("ignores unreachable pockets and paths through a portal", () => {
    const f = floor();
    f.furniture.push(table(8, 4));
    for (let y = 0; y < f.height; y++) if (y !== 3) f.walls.push({ x: 4, y });
    const station = gameStation(f.id, f.furniture[0])!;
    expect(lookup(f).accessible(station)).toBe(true);
    f.portals.push({ x: 4, y: 3, kind: "elevator", toFloorId: "next", toX: 1, toY: 1 });
    const index = lookup(f);
    expect(index.at(7, 4)).toBeUndefined();
    expect(index.accessible(station)).toBe(false);
  });

  it("shares indexes only between immutable publications of the same floor", () => {
    const f = floor();
    expect(interactionsFor(f)).not.toBe(interactionsFor(f));
    const frozen = Object.freeze(f);
    expect(interactionsFor(frozen)).toBe(interactionsFor(frozen));
    expect(interactionsFor(Object.freeze(floor()))).not.toBe(interactionsFor(frozen));
  });
});
