import type { OfficeMap, TilePos } from "./map";

export type PortalKind = "elevator" | "stairs";

/**
 * A tile that links two floors. When a player STEPS onto (x,y) on the floor
 * that owns this portal (their own committed movement = agency preserved), the
 * server moves them to (toX,toY) on `toFloorId` and sends FLOOR_CHANGED.
 */
export interface Portal {
  x: number;
  y: number;
  kind: PortalKind;
  /** Destination floor id (must exist in the same Building). */
  toFloorId: string;
  /** Destination tile on the target floor (must be walkable). */
  toX: number;
  toY: number;
  /** Saved caption. Omit to follow the linked floor's current name and position. */
  label?: string;
}

/**
 * A single floor. Structurally a superset of OfficeMap so EVERY existing helper
 * that takes an OfficeMap (areaAt / isWalkable / anchorFor) works on a Floor
 * unchanged.
 */
export interface Floor extends OfficeMap {
  /** Stable floor id, e.g. "ground" | "floor-1" | "floor-2". */
  id: string;
  /** Human label, e.g. "Ground Floor". */
  name: string;
  /** Stacking order: 0 = ground, ascending upward. */
  index: number;
  /** Inter-floor links owned by THIS floor (the tiles a player steps on here). */
  portals: Portal[];
  /** Legacy invisible obstacles, made explicit only when an admin imports them. */
  collisionOnly?: TilePos[];
}

/** A building is an ordered stack of floors (sorted ascending by index). */
export interface Building {
  id: string;
  name: string;
  floors: Floor[];
  schemaVersion?: 1;
  entryFloorId?: string;
  /** Applies only to new arrivals. A missing policy preserves desk-first. */
  arrivalPolicy?: "desk-first" | "reception-first";
}

// ---------------------------------------------------------------------------
// Serialization format (what Map Studio saves/loads + /api/maps transports)
// ---------------------------------------------------------------------------

// All properties are JSON-safe. Keep both public names and one schema.
export interface FloorJSON extends Floor {}
export interface BuildingJSON extends Building {
  floors: FloorJSON[];
}

// ---------------------------------------------------------------------------
// Default building (3 floors)
// ---------------------------------------------------------------------------

export const GROUND_FLOOR_ID = "ground";
export const FLOOR_1_ID = "floor-1";
export const FLOOR_2_ID = "floor-2";
export const DEFAULT_BUILDING_ID = "default";

/**
 * The floor a NEW player spawns on by default. This is the RICH main office
 * (the full reception + departments + meeting rooms + coffee + lounge layout
 * derived verbatim from buildOfficeMap()), now the TOP floor (Floor 2). The
 * default experience still lands the user in the full office at a real desk.
 */
export const SPAWN_FLOOR_ID = FLOOR_2_ID;

/**
 * The floor whose geometry is exactly buildOfficeMap() (the rich main office).
 * Legacy/test callers that use buildOfficeMap() see this floor's layout; the
 * server reuses its shared NPC engine (built on buildOfficeMap) for this floor.
 */
export const MAIN_OFFICE_FLOOR_ID = FLOOR_2_ID;

/** Find a floor by id (or null). */
export function floorById(b: Building, id: string): Floor | null {
  return b.floors.find((f) => f.id === id) ?? null;
}

/** Resolve both ends within one revision. A saved caption has no provenance:
 * even an old starter-style arrow may have been written by the map author.
 * Geometry-only tools without a building can still identify the link kind. */
export function portalSignage(building: Building | undefined, fromId: string, portal: Portal) {
  const kind = portal.kind === "stairs" ? "Stairs" : "Elevator";
  const from = building && floorById(building, fromId);
  const to = building && floorById(building, portal.toFloorId);
  let destination: string | undefined;
  let generated = kind;
  if (to && building) {
    const duplicate = building.floors.some(f => f.id !== to.id && f.name === to.name);
    destination = duplicate ? to.index + " · " + to.name : to.name;
    const arrow = !from || from.index === to.index ? "→" : from.index < to.index ? "↑" : "↓";
    generated = kind + " " + arrow + " " + destination;
  }
  // An imported empty string has no visible text. Keep it in the file, but
  // give the sign and approach prompt the same readable fallback.
  return { destination, generated, label: portal.label || generated };
}

/** The portal whose tile is exactly (x,y) on this floor, or null. */
export function portalAt(floor: Floor, x: number, y: number): Portal | null {
  return floor.portals.find((p) => p.x === x && p.y === y) ?? null;
}

/** An explicit missing entrance is an error. Only legacy plans use the fallback. */
export function entryFloor(b: Building): Floor | null {
  if (b.entryFloorId !== undefined) return floorById(b, b.entryFloorId);
  if (b.schemaVersion !== undefined) return null;
  return floorById(b, SPAWN_FLOOR_ID) ?? b.floors.reduce<Floor | null>(
    (first, f) => !first || f.index < first.index ? f : first, null,
  );
}

/** The original paint grid cannot represent any of these fields. */
export function usesLayoutMetadata(b: Building): boolean {
  return b.schemaVersion !== undefined || b.entryFloorId !== undefined ||
    b.arrivalPolicy !== undefined || b.floors.some((f) => f.collisionOnly !== undefined);
}

export const LAYOUT_LIMITS = {
  floors: 24,
  side: 128,
  tiles: 150_000,
  objectsPerFloor: 4_000,
  footprintLayers: 8,
  errors: 64,
  bytes: 4 * 1024 * 1024,
} as const;

/** A typed validation error from parseBuilding. */
export interface BuildingValidationError {
  code: string;
  message: string;
  floorId?: string;
  path?: string;
  tile?: TilePos;
  severity?: "error" | "warning";
}

export class BuildingParseError extends Error {
  readonly errors: BuildingValidationError[];
  constructor(errors: BuildingValidationError[]) {
    super(`Invalid building: ${errors.map((e) => e.message).join("; ")}`);
    this.name = "BuildingParseError";
    this.errors = errors;
  }
}
