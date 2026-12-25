// ---------------------------------------------------------------------------
// Multi-floor building model.
//
// A Building is an ordered stack of Floors. A Floor is exactly an OfficeMap
// (areas / desks / furniture / walls / collision / anchors / spawn) PLUS a
// floor identity (id / name / index) and a set of Portals (elevator / stairs)
// that link it to other floors.
//
// HUMAN AGENCY: a Portal NEVER auto-moves a player. It only takes effect when a
// player walks their OWN avatar onto the portal tile (server detects this on a
// committed MOVE) — nothing teleports anyone without their own action.
//
// Floor 2 is the rich office from buildOfficeMap(). The ground floor is the lobby.
// All coordinates are TILE coordinates. solid[y][x] indexing (same as OfficeMap).
// ---------------------------------------------------------------------------

import type { Department } from "./types";
import {
  MAP_W,
  MAP_H,
  buildOfficeMap,
  type Area,
  type Desk,
  type Furniture,
  type FurnitureKind,
  type OfficeMap,
  type TilePos,
} from "./map";

import {
  DEFAULT_BUILDING_ID, GROUND_FLOOR_ID, FLOOR_1_ID, FLOOR_2_ID,
  portalAt,
  type Building, type Floor, type Portal,
} from "./layout-model";

export * from "./layout-model";
export * from "./layout-codec";
export * from "./layout-geometry";
export * from "./floor-navigation";

/**
 * Elevator tile on the rich main office (Floor 2), going DOWN to Floor 1.
 *
 * Placed center-bottom in Reception, right beside the default spawn (31,31) —
 * mirroring every OTHER floor (Floor 1 at (23,27)/(25,27), Ground at (24,18)),
 * which put their elevator near the landing/spawn. The previous corner spot
 * (44,31), tucked against the right/bottom walls, was ~30+ tiles from spawn and
 * effectively undiscoverable for a brand-new user (the floor every user starts
 * on). (34,31) is a walkable Reception tile a few steps from spawn.
 */
const MAIN_OFFICE_ELEVATOR: TilePos = { x: 34, y: 31 };

let cachedBuilding: Building | null = null;

/**
 * Seed the default 3-floor building. The RICH main office is the TOP floor so
 * the default spawn (SPAWN_FLOOR_ID) lands a new player in the full office:
 *  - floors[0] "Ground Floor" (index 0): a LIGHT lobby/reception placeholder —
 *    a bordered hall with a reception nook + one elevator up to floor-1. (A
 *    placeholder the user redraws in Map Studio — see MULTIFLOOR-CONTRACT.md.)
 *  - floors[1] "Floor 1" (index 1): fresh 48x34 — four corner cabins, central
 *    desks, coffee nook, elevator down to ground + up to floor-2.
 *  - floors[2] "Floor 2" (index 2): the RICH main office (buildOfficeMap()
 *    layout, deep-cloned), plus one elevator near reception that goes DOWN to
 *    floor-1. Top floor — no upward portal.
 *
 * Elevators form a single lift lobby per crossing: every portal's (toX,toY)
 * lands on a walkable tile ADJACENT to the matching return portal on the
 * destination floor (never on the portal tile itself), so a rider arrives next
 * to the way back and never immediately re-triggers a portal.
 */
export function buildDefaultBuilding(): Building {
  if (cachedBuilding) return cachedBuilding;

  const ground = buildGroundFloor();
  const floor1 = buildUpperFloor({
    id: FLOOR_1_ID,
    name: "Floor 1",
    index: 1,
    downToFloorId: GROUND_FLOOR_ID,
    // Patched below to land beside the ground elevator (lift lobby).
    downToTile: null,
    upToFloorId: FLOOR_2_ID,
  });
  const floor2 = buildMainOfficeFloor();

  const floorsById = new Map<string, Floor>([
    [ground.id, ground],
    [floor1.id, floor1],
    [floor2.id, floor2],
  ]);

  // --- Wire every inter-floor portal into a shared lift lobby ---------------
  // For each portal, land the rider on a walkable tile ADJACENT to the matching
  // RETURN portal on the destination floor (the elevator the rider would take
  // back), never on the portal tile itself. Also give the portal a friendly
  // label using the destination floor's display name.
  for (const floor of [ground, floor1, floor2]) {
    for (const p of floor.portals) {
      const target = floorsById.get(p.toFloorId);
      if (!target) continue;
      // The return portal on the destination floor that comes back to `floor`.
      const back = target.portals.find((q) => q.toFloorId === floor.id);
      const anchor: TilePos = back
        ? landingBeside(target, back.x, back.y)
        : landingBeside(target, target.spawn.x, target.spawn.y);
      p.toX = anchor.x;
      p.toY = anchor.y;
      p.label = `Elevator ${p.label?.includes("↓") ? "↓" : "↑"} ${target.name}`;
    }
  }

  cachedBuilding = {
    id: DEFAULT_BUILDING_ID,
    name: "PixelOffice HQ",
    floors: [ground, floor1, floor2],
  };
  return cachedBuilding;
}

/** Bounded three-sided nests sit off a through-route. An open fourth side
 * lets an avatar walk in; decoration never creates a new interaction. */
function readingPocket(x: number, y: number, width: number, reverse = false): Furniture[] {
  const at = (kind: FurnitureKind, dx: number, dy: number, w = 1, h = 1, solid = true): Furniture =>
    ({ kind, x: x + (reverse ? width - dx - w : dx), y: y + dy, w, h, solid });
  return [
    at("rug", 0, 0, width, 5, false),
    at("sofa", 1, 0, 3), at("bookshelf", width - 2, 0, 2),
    at("table", 2, 2, 2), at("beanbag", 1, 4), at("chair", 4, 4, 1, 1, false),
    at("plant", 0, 0),
  ];
}

/**
 * Pick a walkable lift-lobby landing tile near (x,y) on `floor`.
 *
 * The rider arrives NEXT TO the return portal but must not be able to re-ride a
 * portal with a single casual step. The previous version landed the rider on the
 * tile directly below the return portal — but on floors where two elevators sit
 * one row apart (Floor 1: down @ (23,27), up @ (25,27)), that drop tile is one
 * step from BOTH elevators, so the first forward step yo-yos you back. We now:
 *   1. require the landing to be at Manhattan distance >= 2 from EVERY portal on
 *      the floor (no portal is one step away — a single step can never re-ride);
 *   2. prefer a SIDE offset (same row, not directly below/above the portal column)
 *      so "press forward after arriving" walks into the lobby, not the elevator;
 *   3. fall back to the old adjacent tiles, then a ring scan, if the floor is too
 *      cramped to honour the 2-tile clearance.
 * The result is always walkable and never a portal tile itself.
 */
function landingBeside(floor: Floor, x: number, y: number): TilePos {
  const walkableNonPortal = (cx: number, cy: number): boolean =>
    cx >= 0 &&
    cy >= 0 &&
    cx < floor.width &&
    cy < floor.height &&
    floor.solid[cy][cx] !== true &&
    portalAt(floor, cx, cy) === null;

  // Manhattan distance to the NEAREST portal on this floor (Infinity if none).
  const nearestPortalDist = (cx: number, cy: number): number => {
    let best = Infinity;
    for (const p of floor.portals) {
      const d = Math.abs(p.x - cx) + Math.abs(p.y - cy);
      if (d < best) best = d;
    }
    return best;
  };

  // Preferred clearance landings: a few tiles to the side first (so a forward
  // step heads into the lobby), then below/above — all required to sit >= 2
  // tiles from every portal so a single step can never re-trigger a crossing.
  const clearanceCandidates: TilePos[] = [
    { x: x - 2, y },
    { x: x + 2, y },
    { x, y: y + 2 },
    { x, y: y - 2 },
    { x: x - 2, y: y + 1 },
    { x: x + 2, y: y + 1 },
    { x: x - 2, y: y - 1 },
    { x: x + 2, y: y - 1 },
    { x: x - 1, y: y + 2 },
    { x: x + 1, y: y + 2 },
  ];
  for (const c of clearanceCandidates) {
    if (walkableNonPortal(c.x, c.y) && nearestPortalDist(c.x, c.y) >= 2) {
      return c;
    }
  }

  // Cramped-floor fallback: the original adjacent tiles (still never a portal).
  const adjacentCandidates: TilePos[] = [
    { x, y: y + 1 },
    { x, y: y - 1 },
    { x: x - 1, y },
    { x: x + 1, y },
    { x: x - 1, y: y + 1 },
    { x: x + 1, y: y + 1 },
    { x: x - 1, y: y - 1 },
    { x: x + 1, y: y - 1 },
  ];
  for (const c of adjacentCandidates) {
    if (walkableNonPortal(c.x, c.y)) return c;
  }

  // Last resort: a guaranteed-walkable non-portal tile anywhere on the floor.
  for (let sy = 1; sy < floor.height - 1; sy++) {
    for (let sx = 1; sx < floor.width - 1; sx++) {
      if (walkableNonPortal(sx, sy)) return { x: sx, y: sy };
    }
  }
  return { x: floor.spawn.x, y: floor.spawn.y };
}

/**
 * The RICH main office floor (Floor 2) = the current single OfficeMap,
 * deep-cloned (so callers can never mutate the buildOfficeMap() cache through
 * the building), plus floor identity and one elevator portal DOWN to floor-1.
 * This is the top floor and the default spawn floor.
 */
function buildMainOfficeFloor(): Floor {
  const base = cloneOfficeMap(buildOfficeMap());

  // The elevator tile must be walkable so the player can step onto it. It sits
  // in Reception (already an open, walkable area on the rich map).
  const ex = MAIN_OFFICE_ELEVATOR.x;
  const ey = MAIN_OFFICE_ELEVATOR.y;
  // Render an elevator marker. Keep it NON-solid (it is a walkable portal tile).
  base.furniture.push({ kind: "elevator", x: ex, y: ey, w: 1, h: 1, solid: false });

  const portals: Portal[] = [
    {
      x: ex,
      y: ey,
      kind: "elevator",
      toFloorId: FLOOR_1_ID,
      // toX/toY are patched in buildDefaultBuilding() into the floor-1 lift lobby.
      toX: ex,
      toY: ey,
      label: "Elevator ↓ Floor 1",
    },
  ];

  return {
    ...base,
    id: FLOOR_2_ID,
    name: "Floor 2",
    index: 2,
    portals,
  };
}

/**
 * The light Ground floor placeholder (index 0): a bordered 48x34 hall with a
 * reception nook and a single elevator up to floor-1. Deliberately sparse — the
 * user redraws this in Map Studio (see MULTIFLOOR-CONTRACT.md). The rich office
 * now lives on Floor 2 (the top floor / default spawn).
 */
function buildGroundFloor(): Floor {
  const width = MAP_W;
  const height = MAP_H;

  const areas: Area[] = [];
  const furniture: Furniture[] = [];
  const walls: TilePos[] = [];
  const anchors: Record<string, TilePos[]> = {};

  // Outer border (solid). Like the upper floors.
  for (let x = 0; x < width; x++) {
    walls.push({ x, y: 0 }, { x, y: height - 1 });
  }
  for (let y = 1; y < height - 1; y++) {
    walls.push({ x: 0, y }, { x: width - 1, y });
  }

  // A reception nook along the bottom-center so the lobby reads as an entrance.
  const reception: Area = { name: "Reception", type: "RECEPTION", x: 17, y: 28, w: 30, h: 5 };
  areas.push(reception);
  furniture.push({ kind: "reception-desk", x: 28, y: 29, w: 4, h: 1, solid: true });
  furniture.push({ kind: "plant", x: 18, y: 29, w: 1, h: 1, solid: true });
  furniture.push({ kind: "plant", x: 45, y: 29, w: 1, h: 1, solid: true });
  furniture.push({ kind: "door-mat", x: 23, y: 32, w: 2, h: 1, solid: false });
  furniture.push({ kind: "rug", x: 22, y: 30, w: 4, h: 2, solid: false });
  furniture.push({ kind: "sofa", x: 20, y: 29, w: 3, h: 1, solid: true });
  anchors["Reception"] = [
    { x: 22, y: 31 },
    { x: 24, y: 31 },
    { x: 26, y: 31 },
    { x: 28, y: 31 },
    { x: 30, y: 31 },
    { x: 32, y: 31 },
  ];

  // --- Lobby lounge (left side) -------------------------------------------
  // A welcoming waiting area so the Ground floor reads as a real lobby (not a
  // placeholder) — sofas + beanbags around a coffee table on a rug, framed by
  // plants. All standing/seating anchors are walkable (used only after an
  // explicit Join — human agency).
  const lounge: Area = { name: "Lobby Lounge", type: "COFFEE", x: 3, y: 7, w: 12, h: 9 };
  areas.push(lounge);
  furniture.push({ kind: "rug", x: 5, y: 9, w: 6, h: 5, solid: false });
  furniture.push({ kind: "sofa", x: 5, y: 9, w: 3, h: 1, solid: true });
  furniture.push({ kind: "sofa", x: 9, y: 9, w: 2, h: 1, solid: true });
  furniture.push({ kind: "table", x: 7, y: 11, w: 2, h: 1, solid: true });
  furniture.push({ kind: "beanbag", x: 5, y: 13, w: 1, h: 1, solid: true });
  furniture.push({ kind: "beanbag", x: 10, y: 13, w: 1, h: 1, solid: true });
  furniture.push({ kind: "plant", x: 3, y: 7, w: 1, h: 1, solid: true });
  furniture.push({ kind: "plant", x: 14, y: 7, w: 1, h: 1, solid: true });
  furniture.push({ kind: "bookshelf", x: 3, y: 15, w: 2, h: 1, solid: true });
  anchors["Lobby Lounge"] = [
    { x: 6, y: 12 },
    { x: 7, y: 12 },
    { x: 8, y: 12 },
    { x: 9, y: 12 },
    { x: 6, y: 10 },
    { x: 9, y: 10 },
  ];

  // --- Notice / refreshments wall (right side) ----------------------------
  // A notice board with a water cooler + vending machine so the lobby has
  // something to walk over to and read/use, balancing the lounge on the left.
  const notices: Area = { name: "Notice Board", type: "COFFEE", x: 33, y: 7, w: 12, h: 9 };
  areas.push(notices);
  furniture.push({ kind: "whiteboard", x: 37, y: 8, w: 4, h: 1, solid: true });
  furniture.push({ kind: "water-cooler", x: 34, y: 9, w: 1, h: 1, solid: true });
  furniture.push({ kind: "vending-machine", x: 43, y: 9, w: 1, h: 1, solid: true });
  furniture.push({ kind: "plant", x: 33, y: 15, w: 1, h: 1, solid: true });
  furniture.push({ kind: "plant", x: 44, y: 15, w: 1, h: 1, solid: true });
  furniture.push({ kind: "chess-table", x: 38, y: 13, w: 1, h: 1, solid: true });
  anchors["Notice Board"] = [
    { x: 37, y: 10 },
    { x: 38, y: 10 },
    { x: 39, y: 10 },
    { x: 40, y: 10 },
    { x: 37, y: 13 },
    { x: 39, y: 13 },
  ];

  // A single elevator near the center of the lobby, going UP to floor-1.
  const elevX = 24;
  const elevY = 18;
  furniture.push({ kind: "elevator", x: elevX, y: elevY, w: 1, h: 1, solid: false });
  // A rug under the elevator landing to mark the lift lobby.
  furniture.push({ kind: "plant", x: 22, y: 16, w: 1, h: 1, solid: true });
  furniture.push({ kind: "plant", x: 26, y: 16, w: 1, h: 1, solid: true });
  const portals: Portal[] = [
    {
      x: elevX,
      y: elevY,
      kind: "elevator",
      toFloorId: FLOOR_1_ID,
      // Patched in buildDefaultBuilding() into the floor-1 lift lobby.
      toX: elevX,
      toY: elevY + 1,
      label: "Elevator ↑ Floor 1",
    },
  ];

  // Timber reception lane through the lobby, with two furnished niches that
  // do not obstruct the elevator, reception desk or standing anchors.
  furniture.push(
    { kind: "rug", x: 23, y: 20, w: 3, h: 6, solid: false },
    { kind: "rug", x: 12, y: 20, w: 6, h: 4, solid: false },
    { kind: "sofa", x: 12, y: 20, w: 3, h: 1, solid: true },
    { kind: "table", x: 15, y: 22, w: 2, h: 1, solid: true },
    { kind: "bookshelf", x: 12, y: 24, w: 3, h: 1, solid: true },
    { kind: "plant", x: 17, y: 20, w: 1, h: 1, solid: true },
    { kind: "plant", x: 27, y: 20, w: 1, h: 1, solid: true },
    { kind: "sofa", x: 30, y: 21, w: 3, h: 1, solid: true },
    { kind: "table", x: 33, y: 23, w: 1, h: 1, solid: true },
    { kind: "plant", x: 35, y: 21, w: 1, h: 1, solid: true },
  );
  // The north wall is a waiting gallery with a clear central crossing, not
  // desks in a second work area. Refreshments to the right, reading to the left.
  furniture.push(...readingPocket(11, 2, 8), ...readingPocket(29, 2, 8, true));
  // Tables set back from the notice wall and a side reading ledge frame the
  // public landing without forcing guests through furniture to find the lift.
  furniture.push(
    { kind: "rug", x: 35, y: 19, w: 7, h: 5, solid: false },
    { kind: "bookshelf", x: 39, y: 19, w: 3, h: 1, solid: true },
    { kind: "sofa", x: 37, y: 20, w: 2, h: 1, solid: true },
    { kind: "chair", x: 38, y: 23, w: 1, h: 1, solid: false },
    { kind: "rug", x: 5, y: 22, w: 4, h: 5, solid: false },
    { kind: "bookshelf", x: 5, y: 22, w: 3, h: 1, solid: true },
    { kind: "beanbag", x: 6, y: 25, w: 1, h: 1, solid: true },
    { kind: "plant", x: 8, y: 24, w: 1, h: 1, solid: true },
  );
  // Collision grid.
  const solid: boolean[][] = Array.from({ length: height }, () => Array<boolean>(width).fill(false));
  for (const w of walls) solid[w.y][w.x] = true;
  for (const f of furniture) {
    if (!f.solid) continue;
    for (let dy = 0; dy < f.h; dy++) {
      for (let dx = 0; dx < f.w; dx++) {
        solid[f.y + dy][f.x + dx] = true;
      }
    }
  }

  // Spawn: an open lobby tile just below the elevator (walkable).
  const spawn = firstWalkable(solid, width, height, [
    { x: elevX, y: elevY + 1 },
    { x: elevX + 1, y: elevY + 1 },
    { x: 24, y: 24 },
  ]);

  return {
    width,
    height,
    areas,
    desks: [],
    furniture,
    walls,
    solid,
    anchors,
    spawn,
    id: GROUND_FLOOR_ID,
    name: "Ground Floor",
    index: 0,
    portals,
  };
}

interface UpperFloorSpec {
  id: string;
  name: string;
  index: number;
  downToFloorId: string;
  downToTile: TilePos | null;
  upToFloorId: string | null;
}

/**
 * Build a fresh upper floor: a 48x34 room bordered by walls, four corner cabins
 * (~7x6 with a door, a desk + chair), a central department desk cluster, a small
 * coffee nook, and an elevator near the center connecting to the floor below
 * (always) and the floor above (when upToFloorId is set).
 */
function buildUpperFloor(spec: UpperFloorSpec): Floor {
  const width = MAP_W;
  const height = MAP_H;

  const areas: Area[] = [];
  const desks: Desk[] = [];
  const furniture: Furniture[] = [];
  const walls: TilePos[] = [];
  const anchors: Record<string, TilePos[]> = {};

  // Outer border (solid).
  for (let x = 0; x < width; x++) {
    walls.push({ x, y: 0 }, { x, y: height - 1 });
  }
  for (let y = 1; y < height - 1; y++) {
    walls.push({ x: 0, y }, { x: width - 1, y });
  }

  // Departments cycle across cabins so meetings/desks have sensible owners.
  const DEPTS: Department[] = ["Engineering", "Product", "Design", "HR"];

  // --- Four corner cabins (7x6) -------------------------------------------
  const CW = 7;
  const CH = 6;
  const cabins: Array<{ name: string; x: number; y: number; door: TilePos; dept: Department }> = [
    {
      name: "Cabin NW",
      x: 1,
      y: 1,
      door: { x: 1 + Math.floor(CW / 2), y: 1 + CH - 1 }, // bottom wall door
      dept: DEPTS[0],
    },
    {
      name: "Cabin NE",
      x: width - 1 - CW,
      y: 1,
      door: { x: width - 1 - CW + Math.floor(CW / 2), y: 1 + CH - 1 },
      dept: DEPTS[1],
    },
    {
      name: "Cabin SW",
      x: 1,
      y: height - 1 - CH,
      door: { x: 1 + Math.floor(CW / 2), y: height - 1 - CH }, // top wall door
      dept: DEPTS[2],
    },
    {
      name: "Cabin SE",
      x: width - 1 - CW,
      y: height - 1 - CH,
      door: { x: width - 1 - CW + Math.floor(CW / 2), y: height - 1 - CH },
      dept: DEPTS[3],
    },
  ];

  for (const c of cabins) {
    areas.push({ name: c.name, type: "MEETING_ROOM", department: c.dept, x: c.x, y: c.y, w: CW, h: CH });
    // Cabin perimeter walls minus the door tile.
    for (const t of rectPerimeter(c.x, c.y, CW, CH)) {
      if (t.x === c.door.x && t.y === c.door.y) continue;
      walls.push(t);
    }
    // A table in the cabin centre (solid) + a chair anchor row.
    const tableX = c.x + 2;
    const tableY = c.y + 2;
    furniture.push({ kind: "table", x: tableX, y: tableY, w: 2, h: 1, solid: true });
    furniture.push({ kind: "whiteboard", x: c.x + 1, y: c.y + 1, w: 2, h: 1, solid: true });
    // Standing anchors: interior tiles around the table (all walkable, used only
    // after an explicit Join — human agency).
    anchors[c.name] = [
      { x: c.x + 1, y: c.y + 3 },
      { x: c.x + 2, y: c.y + 3 },
      { x: c.x + 3, y: c.y + 3 },
      { x: c.x + 4, y: c.y + 3 },
      { x: c.x + 1, y: c.y + 4 },
      { x: c.x + 5, y: c.y + 4 },
    ];
  }

  // --- Central open desk cluster (a few department desks) ------------------
  // Place a 2-row desk grid in the middle, each a 2x1 desk + walkable seat below.
  const deptArea: Area = {
    name: `${spec.name} Floor`,
    type: "DEPARTMENT",
    department: DEPTS[0],
    x: 16,
    y: 11,
    w: 16,
    h: 12,
  };
  areas.push(deptArea);
  const deskXs = [17, 19, 26, 28];
  const deskYs = [13, 18];
  for (let r = 0; r < deskYs.length; r++) {
    for (let ci = 0; ci < deskXs.length; ci++) {
      const dx = deskXs[ci];
      const dy = deskYs[r];
      const dept = DEPTS[ci % DEPTS.length];
      desks.push({ x: dx, y: dy, seatX: dx, seatY: dy + 1, department: dept });
      furniture.push({ kind: deptDeskKind(dept), x: dx, y: dy, w: 2, h: 1, solid: true });
      furniture.push({ kind: deptChairKind(dept), x: dx, y: dy + 1, w: 1, h: 1, solid: false });
    }
  }

  // --- Coffee nook (small) ------------------------------------------------
  // A compact coffee area along the top-center, between the two north cabins.
  const coffee: Area = { name: "Coffee Area", type: "COFFEE", x: 18, y: 1, w: 12, h: 4 };
  areas.push(coffee);
  furniture.push({ kind: "counter", x: 19, y: 2, w: 4, h: 1, solid: true });
  furniture.push({ kind: "coffee-machine", x: 19, y: 2, w: 1, h: 1, solid: true });
  furniture.push({ kind: "table", x: 25, y: 3, w: 1, h: 1, solid: true });
  furniture.push({ kind: "plant", x: 28, y: 2, w: 1, h: 1, solid: true });
  anchors["Coffee Area"] = [
    { x: 20, y: 3 },
    { x: 21, y: 3 },
    { x: 22, y: 3 },
    { x: 24, y: 3 },
    { x: 26, y: 3 },
    { x: 27, y: 3 },
  ];

  // --- Elevators (center-bottom open floor) -------------------------------
  // The DOWN and UP elevators are deliberately spaced FAR apart (6 tiles) on the
  // same open landing row so a player heading for one can never accidentally
  // step onto the other. Previously they sat 2 tiles apart (23,27)/(25,27) with
  // a single walkable tile between them — walking toward the far one routed
  // through/adjacent to the near one and silently rode it. With a wide gap and
  // open walkable tiles between, the two portals never share an approach path.
  const elevDownX = 21;
  const elevY = 27;
  furniture.push({ kind: "elevator", x: elevDownX, y: elevY, w: 1, h: 1, solid: false });

  const portals: Portal[] = [
    {
      x: elevDownX,
      y: elevY,
      kind: "elevator",
      toFloorId: spec.downToFloorId,
      toX: spec.downToTile?.x ?? elevDownX,
      toY: spec.downToTile?.y ?? elevY + 1,
      label: `Elevator ↓ ${spec.downToFloorId}`,
    },
  ];

  if (spec.upToFloorId) {
    const elevUpX = 27;
    furniture.push({ kind: "elevator", x: elevUpX, y: elevY, w: 1, h: 1, solid: false });
    portals.push({
      x: elevUpX,
      y: elevY,
      kind: "elevator",
      toFloorId: spec.upToFloorId,
      // Patched in buildDefaultBuilding(); default lands on itself's lobby.
      toX: elevUpX,
      toY: elevY + 1,
      label: `Elevator ↑ ${spec.upToFloorId}`,
    });
  }

  // Decorative plants in the open hall corners of the central area.
  furniture.push({ kind: "plant", x: 16, y: 24, w: 1, h: 1, solid: true });
  furniture.push({ kind: "plant", x: 31, y: 24, w: 1, h: 1, solid: true });

  // --- Collision grid ------------------------------------------------------
  // A quieter reading nook between the cabins, and an arrival bench set
  // back from the working lift pads. Existing department capacity is unchanged.
  furniture.push(
    { kind: "rug", x: 8, y: 13, w: 5, h: 5, solid: false },
    { kind: "sofa", x: 8, y: 13, w: 3, h: 1, solid: true },
    { kind: "table", x: 10, y: 15, w: 1, h: 1, solid: true },
    { kind: "bookshelf", x: 8, y: 17, w: 3, h: 1, solid: true },
    { kind: "plant", x: 12, y: 13, w: 1, h: 1, solid: true },
    { kind: "plant", x: 24, y: 13, w: 1, h: 1, solid: true },
    { kind: "rug", x: 18, y: 25, w: 3, h: 2, solid: false },
    { kind: "sofa", x: 17, y: 25, w: 2, h: 1, solid: true },
    { kind: "bookshelf", x: 33, y: 24, w: 2, h: 1, solid: true },
  );
  // Glass cabins share a quiet south waiting library; a pin-up stopping
  // point and an informal project table anchor the cross-axis to the coffee bar.
  furniture.push(...readingPocket(9, 26, 7), ...readingPocket(32, 26, 7, true));
  furniture.push(
    { kind: "rug", x: 10, y: 5, w: 6, h: 4, solid: false },
    { kind: "bookshelf", x: 10, y: 5, w: 3, h: 1, solid: true },
    { kind: "sofa", x: 13, y: 6, w: 2, h: 1, solid: true },
    { kind: "table", x: 11, y: 7, w: 1, h: 1, solid: true },
    { kind: "rug", x: 33, y: 12, w: 6, h: 6, solid: false },
    { kind: "table", x: 34, y: 14, w: 3, h: 2, solid: true },
    { kind: "chair", x: 34, y: 13, w: 1, h: 1, solid: false },
    { kind: "chair", x: 36, y: 13, w: 1, h: 1, solid: false },
    { kind: "chair", x: 34, y: 16, w: 1, h: 1, solid: false },
    { kind: "chair", x: 36, y: 16, w: 1, h: 1, solid: false },
    { kind: "plant", x: 38, y: 12, w: 1, h: 1, solid: true },
    { kind: "bookshelf", x: 34, y: 7, w: 3, h: 1, solid: true },
  );
  const solid: boolean[][] = Array.from({ length: height }, () => Array<boolean>(width).fill(false));
  for (const w of walls) solid[w.y][w.x] = true;
  for (const f of furniture) {
    if (!f.solid) continue;
    for (let dy = 0; dy < f.h; dy++) {
      for (let dx = 0; dx < f.w; dx++) {
        solid[f.y + dy][f.x + dx] = true;
      }
    }
  }

  // Spawn: a guaranteed-walkable open tile near the elevator lobby.
  const spawn = firstWalkable(solid, width, height, [
    { x: 24, y: 28 },
    { x: 23, y: 28 },
    { x: 22, y: 25 },
  ]);

  return {
    width,
    height,
    areas,
    desks,
    furniture,
    walls,
    solid,
    anchors,
    spawn,
    id: spec.id,
    name: spec.name,
    index: spec.index,
    portals,
  };
}

function deptDeskKind(dept: Department): FurnitureKind {
  switch (dept) {
    case "Engineering":
      return "desk-engineering";
    case "Product":
      return "desk-product";
    case "Design":
      return "desk-design";
    case "HR":
      return "desk-hr";
    default:
      return "desk";
  }
}

function deptChairKind(dept: Department): FurnitureKind {
  switch (dept) {
    case "Engineering":
      return "chair-engineering";
    case "Product":
      return "chair-product";
    case "Design":
      return "chair-design";
    case "HR":
      return "chair-hr";
    default:
      return "chair";
  }
}

/** Perimeter tiles of a rect (no door removal — caller filters the door). */
function rectPerimeter(x: number, y: number, w: number, h: number): TilePos[] {
  const tiles: TilePos[] = [];
  for (let cx = x; cx < x + w; cx++) {
    tiles.push({ x: cx, y }, { x: cx, y: y + h - 1 });
  }
  for (let cy = y + 1; cy < y + h - 1; cy++) {
    tiles.push({ x, y: cy }, { x: x + w - 1, y: cy });
  }
  return tiles;
}

/** Pick the first preferred tile that is walkable; else scan the grid. */
function firstWalkable(
  solid: boolean[][],
  width: number,
  height: number,
  preferred: TilePos[],
): TilePos {
  for (const p of preferred) {
    if (p.y >= 0 && p.y < height && p.x >= 0 && p.x < width && !solid[p.y][p.x]) return { ...p };
  }
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      if (!solid[y][x]) return { x, y };
    }
  }
  return { x: 1, y: 1 };
}

/** Deep clone an OfficeMap so the building never aliases the buildOfficeMap cache. */
function cloneOfficeMap(m: OfficeMap): OfficeMap {
  return {
    width: m.width,
    height: m.height,
    areas: m.areas.map((a) => ({ ...a })),
    desks: m.desks.map((d) => ({ ...d })),
    furniture: m.furniture.map((f) => ({ ...f })),
    walls: m.walls.map((w) => ({ ...w })),
    solid: m.solid.map((row) => row.slice()),
    anchors: Object.fromEntries(
      Object.entries(m.anchors).map(([k, v]) => [k, v.map((t) => ({ ...t }))]),
    ),
    spawn: { ...m.spawn },
  };
}
