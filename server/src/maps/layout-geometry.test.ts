import { describe, expect, it } from "vitest";
import {
  FloorNavigation, LAYOUT_LIMITS, anchorFor, buildDefaultBuilding, deriveCollision,
  isWalkable, legacyObstacles, parseBuilding, parseBuildingDraft, serializeBuilding, validateLayout,
  type Building, type Floor, type Portal, type TilePos,
} from "@pixeloffice/shared";

function blank(id = "lobby", index = 0): Floor {
  return {
    id, name: id, index, width: 7, height: 5,
    solid: Array.from({ length: 5 }, () => Array<boolean>(7).fill(false)),
    spawn: { x: 0, y: 2 }, furniture: [], walls: [], areas: [], desks: [], anchors: {}, portals: [],
  };
}

function office(...floors: Floor[]): Building {
  return { id: "hq", name: "Headquarters", floors };
}

function portal(toFloorId: string, x = 3, y = 2): Portal {
  return { x, y, kind: "elevator", toFloorId, toX: 1, toY: 2 };
}

function partition(f: Floor) {
  for (let y = 0; y < f.height; y++) f.walls.push({ x: 3, y });
  f.solid = deriveCollision(f);
}

function codes(...floors: Floor[]) {
  return validateLayout(parseBuildingDraft(office(...floors))).map((e) => e.code);
}

describe("physical layout", () => {
  it("keeps all seed layers, seats, anchors and lift routes usable", () => {
    const b = parseBuilding(serializeBuilding(buildDefaultBuilding()));
    expect(b.floors.flatMap((f) => f.desks)).toHaveLength(36);
    expect(b.floors.flatMap((f) => f.portals)).toHaveLength(4);
    expect(b.floors.flatMap((f) => f.furniture)).toHaveLength(185);
    expect(b.floors.flatMap((f) => Object.values(f.anchors).flat())).toHaveLength(118);
    expect(b.floors[2].anchors.Lounge[10]).toEqual({ x: 39, y: 20 });
    expect(b.floors[2].anchors.Reception[6]).toEqual({ x: 34, y: 30 });
    for (const floor of b.floors) {
      expect(deriveCollision(floor)).toEqual(floor.solid);
      const nav = new FloorNavigation(floor);
      for (const p of Object.values(floor.anchors).flat()) expect(nav.canStand(p.x, p.y)).toBe(true);
      for (const d of floor.desks) expect(nav.canStand(d.seatX, d.seatY)).toBe(true);
    }
  });

  it("preserves mounted fixtures and floor coverings in either order and keeps the support solid after removal", () => {
    const b = serializeBuilding(buildDefaultBuilding());
    const f = b.floors[2];
    f.furniture.reverse();
    expect(validateLayout(b)).toEqual([]);
    f.furniture = f.furniture.filter(({ kind }) => kind !== "coffee-machine" && kind !== "whiteboard");
    expect(deriveCollision(f)[2][36]).toBe(true);
    f.solid = deriveCollision(f);
    expect(validateLayout(b)).toEqual([]);
    f.furniture.push({ kind: "plant", x: 36, y: 2, w: 1, h: 1, solid: true });
    expect(validateLayout(b)).toContainEqual(expect.objectContaining({
      code: "OBSTACLE_OVERLAP", floorId: f.id, tile: { x: 36, y: 2 },
    }));
  });

  it("reports grid-only obstacles separately from falsely open walls and requires an explicit import choice", () => {
    const f = blank();
    f.solid[1][2] = true;
    f.walls.push({ x: 5, y: 1 });
    const b = office(f);
    const suggestions = legacyObstacles(b);
    expect(suggestions.get(f.id)).toEqual([{ x: 2, y: 1 }]);
    expect(f.collisionOnly).toBeUndefined();
    expect(codes(f)).toEqual(["COLLISION_MISMATCH", "COLLISION_MISMATCH"]);
    b.schemaVersion = 1;
    b.entryFloorId = f.id;
    expect(legacyObstacles(b).size).toBe(0);
    f.collisionOnly = suggestions.get(f.id);
    f.solid = deriveCollision(f);
    expect(parseBuilding(b)).toEqual(b);
    expect(isWalkable(f, 2, 1)).toBe(false);
  });

  it("requires a real desk body with a reachable, unique seat while preserving adjacent offsets", () => {
    const f = blank();
    f.desks.push({ x: 1, y: 1, seatX: 2, seatY: 2, department: "Design" });
    f.solid = deriveCollision(f);
    expect(codes(f)).toContain("BAD_DESK_BODY");
    f.furniture.push({ x: 1, y: 1, w: 2, h: 1, kind: "desk-design", solid: true });
    expect(codes(f)).toEqual([]);
    f.desks.push({ x: 2, y: 3, seatX: 2, seatY: 2, department: "HR" });
    f.furniture.push({ x: 2, y: 3, w: 2, h: 1, kind: "desk-hr", solid: true });
    f.solid = deriveCollision(f);
    expect(codes(f)).toEqual(["BAD_SEAT"]);
    f.desks[1].seatX = 3;
    expect(codes(f)).toEqual([]);
    f.desks[0].seatY = 4;
    expect(codes(f)).toContain("BAD_SEAT");
    f.desks.pop();
    expect(codes(f)).toContain("DESK_WITHOUT_SEAT");
  });

  it("consumes each desk body once even when two seat records specify different free tiles", () => {
    const f = blank();
    const desk = { x: 1, y: 1, seatX: 1, seatY: 2, department: "Product" } as const;
    f.desks = [desk, { ...desk, seatX: 2 }];
    f.furniture = [{ x: 1, y: 1, w: 2, h: 1, kind: "desk-product", solid: true }];
    f.solid = deriveCollision(f);
    expect(codes(f)).toEqual(["BAD_DESK_BODY"]);
    expect(() => parseBuilding(office(f))).toThrow(/matching/);
  });

  it("excludes inherited keys and malformed coordinates from movement and area lookup", () => {
    const f = blank();
    expect(anchorFor(f, "constructor", 0)).toEqual(f.spawn);
    for (const n of [Infinity, NaN, -1, 0.1, 8]) {
      expect(isWalkable(f, n, 1)).toBe(false);
      expect(isWalkable(f, 1, n)).toBe(false);
    }
  });

  it("verifies anchor ownership, uniqueness and access without requiring decorative voids to be reachable", () => {
    const f = blank();
    partition(f);
    expect(codes(f)).toEqual([]);
    f.areas.push({ name: "Studio", type: "MEETING_ROOM", x: 0, y: 1, w: 2, h: 3 });
    expect(codes(f)).toContain("MISSING_ANCHORS");
    f.anchors.Studio = [{ x: 2, y: 1 }];
    expect(codes(f)).toContain("BAD_ANCHOR");
    f.anchors.Studio = [{ x: 1, y: 1 }, { x: 1, y: 1 }];
    expect(codes(f)).toContain("BAD_ANCHOR");
    f.anchors.Studio.pop();
    expect(codes(f)).toEqual([]);
    f.areas.push({ ...f.areas[0], name: "Other" });
    expect(codes(f)).toContain("AREA_OVERLAP");
    f.areas[1].x = 4;
    f.anchors.Other = [{ x: 4, y: 2 }];
    expect(codes(f)).toEqual(expect.arrayContaining(["AREA_UNREACHABLE", "BAD_ANCHOR"]));
    f.areas.pop();
    expect(codes(f)).toContain("UNKNOWN_AREA");
  });

  it("caps error output and pinpoints problematic tiles", () => {
    const b = serializeBuilding(buildDefaultBuilding());
    const f = b.floors[0];
    for (const row of f.solid) row.fill(true);
    const issues = validateLayout(b);
    expect(issues).toHaveLength(LAYOUT_LIMITS.errors);
    expect(issues[0]).toMatchObject({
      path: "floors[0].spawn", code: "BAD_SPAWN", tile: f.spawn, severity: "error", floorId: f.id,
    });
  });
});

describe("walking and floor transitions", () => {
  it("allows a multi-hop cycle but rejects missing outbound or return routes from a custom entrance", () => {
    const a = blank(), b = blank("middle", 1), c = blank("upper", 2);
    a.portals.push(portal(b.id));
    b.portals.push(portal(c.id));
    const plan = { ...office(a, b, c), entryFloorId: c.id };
    expect(validateLayout(plan).map((e) => e.code)).toEqual(["NO_ROUTE", "NO_ROUTE"]);
    expect(codes(a, b, c)).toEqual(["NO_RETURN", "NO_RETURN"]);
    c.portals.push(portal(a.id));
    expect(validateLayout(plan)).toEqual([]);
  });

  it("does not walk through a portal to access another lift, a seat or a landing", () => {
    const a = blank(), b = blank("upper", 1);
    partition(a);
    a.walls = a.walls.filter((p) => p.y !== 2);
    a.solid = deriveCollision(a);
    a.portals = [portal(b.id)];
    b.portals = [portal(a.id)];
    expect(codes(a, b)).toEqual([]);
    a.portals.push(portal(b.id, 5, 2));
    b.portals[0].toX = 4;
    expect(codes(a, b)).toEqual(expect.arrayContaining(["BAD_PORTAL_TILE", "PORTAL_TARGET_BLOCKED"]));
    a.furniture.push({ kind: "desk", x: 5, y: 0, w: 2, h: 1, solid: true });
    a.desks.push({ x: 5, y: 0, seatX: 5, seatY: 1, department: "Design" });
    a.solid = deriveCollision(a);
    expect(codes(a, b)).toContain("BAD_SEAT");
  });

  it("rejects a duplicate origin, solid or portal landing, portal spawn and off-grid landing", () => {
    const a = blank(), b = blank("other", 1);
    a.portals.push(portal(b.id), portal(b.id));
    b.portals.push(portal(a.id));
    expect(codes(a, b)).toContain("BAD_PORTAL_TILE");
    a.portals.pop();
    a.portals[0].toX = 3;
    expect(codes(a, b)).toContain("PORTAL_TARGET_BLOCKED");
    a.portals[0].toX = 8;
    expect(codes(a, b)).toContain("PORTAL_TARGET_BLOCKED");
    a.portals[0].toX = 2;
    b.walls.push({ x: 2, y: 2 });
    b.solid = deriveCollision(b);
    expect(codes(a, b)).toContain("PORTAL_TARGET_BLOCKED");
    a.spawn.x = 3;
    expect(codes(a, b)).toContain("BAD_SPAWN");
  });

  it("finds only reachable overflow by path length, returning null when the usable side is full", () => {
    const f = blank();
    partition(f);
    f.portals.push(portal("elsewhere", 2, 1));
    const nav = new FloorNavigation(f);
    const origin: TilePos = { x: 2, y: 2 };
    expect(nav.nearest(origin, () => true)).toEqual(origin);
    expect(nav.nearest(origin, (x, y) => x === 2 && y !== 2)).toEqual({ x: 2, y: 3 });
    expect(nav.nearest(origin, (x, y) => x > 3 || (x === 2 && y === 1))).toBeNull();
    expect(nav.nearest({ x: 3, y: 2 }, () => true)).toBeNull();
    expect(nav.nearest(origin, () => false)).toBeNull();
  });
});
