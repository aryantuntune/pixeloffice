import { FloorNavigation } from "./floor-navigation";
import {
  entryFloor, LAYOUT_LIMITS, type Building, type BuildingValidationError, type Floor,
} from "./layout-model";
import { isWalkable, type Furniture, type FurnitureKind, type TilePos } from "./map";

type Rect = TilePos & { w: number; h: number };
function tiles(rect: Rect, visit: (x: number, y: number) => void): void {
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x; x < rect.x + rect.w; x++) visit(x, y);
  }
}

/** Derive using all layers. Deleting a mounted object cannot open its base. */
export function deriveCollision(floor: Floor): boolean[][] {
  const grid = Array.from({ length: floor.height }, () => Array<boolean>(floor.width).fill(false));
  const block = (x: number, y: number) => { grid[y][x] = true; };
  for (const p of floor.walls) block(p.x, p.y);
  for (const p of floor.collisionOnly ?? []) block(p.x, p.y);
  for (const item of floor.furniture) if (item.solid) tiles(item, block);
  for (const desk of floor.desks) {
    block(desk.x, desk.y);
    block(desk.x + 1, desk.y);
  }
  return grid;
}

/** Suggest, never silently adopt, the legacy grid's invisible obstacles.
 *  Missing collision under visible objects is a separate repair decision. */
export function legacyObstacles(building: Building): Map<string, TilePos[]> {
  const additions = new Map<string, TilePos[]>();
  if (building.schemaVersion !== undefined) return additions;
  for (const floor of building.floors) {
    const expected = deriveCollision(floor);
    const cells: TilePos[] = [];
    floor.solid.forEach((row, y) => row.forEach((blocked, x) => {
      if (blocked && !expected[y][x]) cells.push({ x, y });
    }));
    if (cells.length) additions.set(floor.id, cells);
  }
  return additions;
}

type Report = (path: string, code: string, message: string, tile?: TilePos) => void;

export function isDeskBody(kind: FurnitureKind): boolean {
  return kind === "desk" || (kind.startsWith("desk-") && kind !== "desk-lamp");
}

export function canLayerObstacles(a: string, b: string): boolean {
  return (a === "wall" && b === "whiteboard") || (a === "whiteboard" && b === "wall")
    || (a === "counter" && b === "coffee-machine") || (a === "coffee-machine" && b === "counter");
}

function checkLayers(floor: Floor, nav: FloorNavigation, report: Report): void {
  const key = (x: number, y: number) => y * floor.width + x;
  const occupied = new Map<number, string>();
  const bodies = new Map<number, Furniture>();
  function occupy(x: number, y: number, kind: string, path: string) {
    const cell = key(x, y);
    const prior = occupied.get(cell);
    if (prior && !canLayerObstacles(prior, kind)) {
      report(path, "OBSTACLE_OVERLAP", "These solid objects cannot share a tile", { x, y });
    }
    // A mounted pair already occupies both layers. A third object always conflicts.
    occupied.set(cell, prior ? "occupied" : kind);
  }
  floor.walls.forEach(({ x, y }, i) => occupy(x, y, "wall", "walls[" + i + "]"));
  floor.collisionOnly?.forEach(({ x, y }, i) => occupy(x, y, "legacy", "collisionOnly[" + i + "]"));
  floor.furniture.forEach((item, i) => {
    const path = "furniture[" + i + "]";
    const { x, y, kind } = item;
    if (isDeskBody(kind)) bodies.set(key(x, y), item);
    const walkable = kind === "rug" || kind === "door-mat" || kind === "elevator"
      || kind === "chair" || kind.startsWith("chair-");
    // Older beanbags can either be seats or obstacles.
    if (kind !== "beanbag" && item.solid === walkable) {
      report(path, "FURNITURE_SOLID", "Collision does not match the furniture type", { x, y });
    }
    if (item.solid) tiles(item, (tx, ty) => occupy(tx, ty, kind, path));
  });

  const seats = new Set<number>();
  floor.desks.forEach((desk, i) => {
    const path = "desks[" + i + "]";
    const { x, y, seatX, seatY } = desk;
    const body = bodies.get(key(x, y));
    if (!body || body.w !== 2 || body.h !== 1 ||
        (body.kind !== "desk" && body.kind !== "desk-" + desk.department.toLowerCase())) {
      report(path, "BAD_DESK_BODY", "A desk needs a matching 2 by 1 body", { x, y });
    }
    bodies.delete(key(x, y));
    const distance = Math.abs(seatY - y) + Math.min(Math.abs(seatX - x), Math.abs(seatX - x - 1));
    const seat = key(seatX, seatY);
    if (distance !== 1 || !nav.canStand(seatX, seatY) || seats.has(seat)) {
      report(path, "BAD_SEAT", "A desk needs its own adjacent, reachable seat", { x: seatX, y: seatY });
    }
    seats.add(seat);
  });
  for (const { x, y } of bodies.values()) {
    report("furniture", "DESK_WITHOUT_SEAT", "Desk furniture needs an assigned seat", { x, y });
  }

  const expected = deriveCollision(floor);
  expected.forEach((row, y) => row.forEach((blocked, x) => {
    if (floor.solid[y][x] !== blocked) {
      report("solid[" + y + "][" + x + "]", "COLLISION_MISMATCH",
        blocked ? "The grid opens a solid object" : "Unexplained obstacle. Review legacy collision tiles", { x, y });
    }
  }));
}

function checkAreas(floor: Floor, nav: FloorNavigation, report: Report): void {
  const key = (x: number, y: number) => y * floor.width + x;
  const owners = new Map<number, string>();
  const names = new Set(floor.areas.map((a) => a.name));
  floor.areas.forEach((area, i) => {
    const path = "areas[" + i + "]";
    let accessible = false;
    tiles(area, (x, y) => {
      if (owners.has(key(x, y))) report(path, "AREA_OVERLAP", "Area boundaries overlap", { x, y });
      owners.set(key(x, y), area.name);
      if (nav.canStand(x, y)) accessible = true;
    });
    if (!accessible) {
      report(path, "AREA_UNREACHABLE", "No accessible tile in this area", { x: area.x, y: area.y });
    }
    if (area.type !== "DEPARTMENT" &&
        (!Object.hasOwn(floor.anchors, area.name) || !floor.anchors[area.name].length)) {
      report(path, "MISSING_ANCHORS", "Provide an arrival point for this area", { x: area.x, y: area.y });
    }
  });

  const used = new Set<number>();
  for (const [name, points] of Object.entries(floor.anchors)) {
    const path = "anchors[" + JSON.stringify(name) + "]";
    if (!names.has(name)) report(path, "UNKNOWN_AREA", "Anchor group has no matching area");
    points.forEach(({ x, y }, i) => {
      const cell = key(x, y);
      if (owners.get(cell) !== name || !nav.canStand(x, y) || used.has(cell)) {
        report(path + "[" + i + "]", "BAD_ANCHOR", "Choose a unique, reachable tile inside the area", { x, y });
      }
      used.add(cell);
    });
  }
}

type Graph = Map<string, Set<string>>;
function connected(graph: Graph, start: string): Set<string> {
  const seen = new Set([start]);
  for (const id of seen) {
    for (const next of graph.get(id) ?? []) seen.add(next);
  }
  return seen;
}

interface FloorChecks {
  nav: FloorNavigation;
  issues: Parameters<Report>[];
}

function inspectFloor(floor: Floor): FloorChecks {
  const nav = new FloorNavigation(floor);
  const issues: Parameters<Report>[] = [];
  const capture: Report = (...args) => {
    if (issues.length < LAYOUT_LIMITS.errors) issues.push(args);
  };
  checkLayers(floor, nav, capture);
  checkAreas(floor, nav, capture);
  return { nav, issues };
}

/** Studio structurally shares deep-frozen floor snapshots. Keep their local
 * results per document while rechecking links, order and routes every time.
 * Ordinary mutable maps and server-side parsing always get fresh results. */
export function immutableLayoutValidator() {
  const cache = new WeakMap<Floor, FloorChecks>();
  return (building: Building) => validateFloors(building, floor => {
    if (!Object.isFrozen(floor)) return inspectFloor(floor);
    const known = cache.get(floor);
    if (known) return known;
    const result = inspectFloor(floor);
    cache.set(floor, result);
    return result;
  });
}

/** Run after structural decoding. Paths refer to the submitted array order,
 *  even when the eventual runtime order differs. */
export function validateLayout(building: Building): BuildingValidationError[] {
  return validateFloors(building, inspectFloor);
}

function validateFloors(building: Building, check: (floor: Floor) => FloorChecks): BuildingValidationError[] {
  const errors: BuildingValidationError[] = [];
  const entry = entryFloor(building);
  if (!entry) {
    errors.push({ path: "entryFloorId", code: "BAD_ENTRY", message: "Choose an existing entrance floor", severity: "error" });
  }
  const navigation = new Map(building.floors.map((f) => [f.id, check(f)]));
  const outward: Graph = new Map(building.floors.map((f) => [f.id, new Set()]));
  const inward: Graph = new Map(building.floors.map((f) => [f.id, new Set()]));
  const indices = new Set<number>();
  function reporter(floor: Floor, index: number): Report {
    return (field, code, message, tile) => {
      if (errors.length >= LAYOUT_LIMITS.errors) return;
      const path = "floors[" + index + "]." + field;
      errors.push({ path, floorId: floor.id, code, message, severity: "error", ...(tile && { tile }) });
    };
  }

  building.floors.forEach((floor, index) => {
    const report = reporter(floor, index);
    const { nav, issues } = navigation.get(floor.id)!;
    if (indices.has(floor.index)) report("index", "DUP_INDEX", "Two floors have the same order");
    indices.add(floor.index);
    if (!nav.canStand(floor.spawn.x, floor.spawn.y)) {
      report("spawn", "BAD_SPAWN", "The spawn must be walkable and clear of portals", floor.spawn);
    }
    const origins = new Set<number>();
    floor.portals.forEach(({ x, y, toFloorId, toX, toY }, i) => {
      const path = "portals[" + i + "]";
      const cell = y * floor.width + x;
      if (origins.has(cell) || !isWalkable(floor, x, y) || !nav.canApproach(x, y)) {
        report(path, "BAD_PORTAL_TILE", "Each portal needs a unique, walkable entrance with a clear approach", { x, y });
      }
      origins.add(cell);
      const target = navigation.get(toFloorId)?.nav;
      if (!target) {
        report(path, "PORTAL_TARGET_MISSING", "Portal targets an unknown floor", { x, y });
      } else if (!target.canStand(toX, toY)) {
        report(path, "PORTAL_TARGET_BLOCKED", "Portal lands on a non-walkable tile, a portal or an isolated area", { x, y });
      } else if (toFloorId === floor.id) {
        report(path, "SAME_FLOOR_PORTAL", "Choose a different destination floor", { x, y });
      } else {
        outward.get(floor.id)!.add(toFloorId);
        inward.get(toFloorId)!.add(floor.id);
      }
    });
    for (const issue of issues) report(...issue);
  });

  if (entry) {
    const reachable = connected(outward, entry.id);
    const returnable = connected(inward, entry.id);
    building.floors.forEach((floor, index) => {
      const report = reporter(floor, index);
      if (!reachable.has(floor.id)) report("portals", "NO_ROUTE", "No route from the entrance floor");
      if (!returnable.has(floor.id)) report("portals", "NO_RETURN", "No route back to the entrance floor");
    });
  }
  return errors;
}
