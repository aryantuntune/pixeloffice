import { AREA_TYPES, FURNITURE_KINDS, type Area, type Desk, type Furniture, type TilePos } from "./map";
import { DEPARTMENTS } from "./types";
import {
  BuildingParseError, LAYOUT_LIMITS,
  type Building, type BuildingJSON, type Floor, type Portal,
} from "./layout-model";
import { validateLayout } from "./layout-geometry";

/** Stable IDs are opaque across the file format, routes and storage. */
export function isLayoutId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 120 &&
    !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
}

/** Read just the declared fields, allocating fresh records throughout. No
 *  methods, objects from the caller or unchecked array members reach the map. */
class Reader {
  constructor(readonly floorId?: string) {}

  fail(path: string, code: string, message: string): never {
    throw new BuildingParseError([{ path, code, message, ...(this.floorId && { floorId: this.floorId }), severity: "error" }]);
  }

  object(value: unknown, path: string): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      this.fail(path, "NOT_OBJECT", path + " must be an object");
    }
    return value as Record<string, unknown>;
  }

  text(value: unknown, path: string): string {
    if (typeof value !== "string" || !value.trim() || value.length > 120 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)) {
      this.fail(path, "BAD_TEXT", path + " must contain 1 to 120 printable characters");
    }
    return value;
  }

  id(value: unknown, path: string): string {
    // Opaque identity across versions. Never trim, normalize or regenerate
    // legacy IDs here. All links must still refer to the exact same strings.
    if (!isLayoutId(value)) {
      this.fail(path, "BAD_ID", path + " must be a non-empty ID of up to 120 printable characters");
    }
    return value;
  }

  int(value: unknown, path: string, min: number, max: number): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      this.fail(path, "OUT_OF_BOUNDS", path + " must be an integer from " + min + " to " + max);
    }
    return value;
  }

  oneOf<T extends string>(value: unknown, path: string, options: readonly T[]): T {
    const match = options.find((item) => item === value);
    if (match === undefined) this.fail(path, "BAD_KIND", path + " has an unsupported value");
    return match;
  }
}

function readFloor(raw: unknown, index: number, remainingTiles: number): Floor {
  const path = "floors[" + index + "]";
  const base = new Reader();
  const f = base.object(raw, path);
  const id = base.id(f.id, path + ".id");
  const read = new Reader(id);
  const width = read.int(f.width, path + ".width", 1, LAYOUT_LIMITS.side);
  const height = read.int(f.height, path + ".height", 1, LAYOUT_LIMITS.side);
  if (width * height > remainingTiles) {
    read.fail(path, "TILE_LIMIT", "Building exceeds the total tile budget");
  }

  const point = (item: Record<string, unknown>, at: string): TilePos => ({
    x: read.int(item.x, at + ".x", 0, width - 1),
    y: read.int(item.y, at + ".y", 0, height - 1),
  });
  let footprintBudget = LAYOUT_LIMITS.footprintLayers * width * height;
  function rect(item: Record<string, unknown>, at: string) {
    const { x, y } = point(item, at);
    const w = read.int(item.w, at + ".w", 1, width - x);
    const h = read.int(item.h, at + ".h", 1, height - y);
    footprintBudget -= w * h;
    if (footprintBudget < 0) read.fail(at, "FOOTPRINT_LIMIT", "Too many overlapping footprints");
    return { x, y, w, h };
  }

  let objectBudget: number = LAYOUT_LIMITS.objectsPerFloor;
  function list<T>(
    value: unknown, at: string, decode: (item: Record<string, unknown>, pos: string) => T,
  ): T[] {
    if (value === undefined) return []; // Older maps can omit empty layers.
    if (!Array.isArray(value)) return read.fail(at, "BAD_LIST", at + " must be an array");
    objectBudget -= value.length;
    if (objectBudget < 0) read.fail(at, "OBJECT_LIMIT", "Too many objects on this floor");
    return Array.from(value, (entry, i) => {
      const pos = at + "[" + i + "]";
      return decode(read.object(entry, pos), pos);
    });
  }

  const grid = f.solid;
  if (!Array.isArray(grid) || grid.length !== height) {
    return read.fail(path + ".solid", "BAD_GRID", "Collision grid height must match the floor");
  }
  const solid = Array.from(grid, (row, y): boolean[] => {
    const at = path + ".solid[" + y + "]";
    if (!Array.isArray(row) || row.length !== width) {
      return read.fail(at, "BAD_GRID", "Collision grid width must match the floor");
    }
    return Array.from(row, (cell, x) => {
      if (typeof cell !== "boolean") return read.fail(at + "[" + x + "]", "BAD_GRID", "Expected a boolean");
      return cell;
    });
  });

  const names = new Set<string>();
  const areas = list<Area>(f.areas, path + ".areas", (a, pos) => {
    const name = read.text(a.name, pos + ".name");
    const key = name.normalize("NFKC").trim().toLowerCase();
    if (names.has(key)) read.fail(pos + ".name", "DUP_AREA_NAME", "Area names must be unique on this floor");
    names.add(key);
    return {
      name, type: read.oneOf(a.type, pos + ".type", AREA_TYPES), ...rect(a, pos),
      ...(a.department !== undefined && { department: read.oneOf(a.department, pos + ".department", DEPARTMENTS) }),
    };
  });
  const desks = list<Desk>(f.desks, path + ".desks", (d, pos) => {
    const origin = point(d, pos);
    if (origin.x + 1 >= width) read.fail(pos, "BAD_DESK", "Desk body extends off the floor");
    return {
      ...origin,
      seatX: read.int(d.seatX, pos + ".seatX", 0, width - 1),
      seatY: read.int(d.seatY, pos + ".seatY", 0, height - 1),
      department: read.oneOf(d.department, pos + ".department", DEPARTMENTS),
    };
  });
  const furniture = list<Furniture>(f.furniture, path + ".furniture", (item, pos) => {
    if (typeof item.solid !== "boolean") return read.fail(pos + ".solid", "BAD_SOLID", "Expected a boolean");
    return {
      kind: read.oneOf(item.kind, pos + ".kind", FURNITURE_KINDS),
      ...rect(item, pos), solid: item.solid,
    };
  });
  const portals = list<Portal>(f.portals, path + ".portals", (p, pos) => ({
    ...point(p, pos), kind: read.oneOf(p.kind, pos + ".kind", ["elevator", "stairs"]),
    toFloorId: read.id(p.toFloorId, pos + ".toFloorId"),
    // A target can still be under construction. Its actual dimensions are checked at publication.
    toX: read.int(p.toX, pos + ".toX", 0, LAYOUT_LIMITS.side - 1),
    toY: read.int(p.toY, pos + ".toY", 0, LAYOUT_LIMITS.side - 1),
    ...(p.label !== undefined && { label: p.label === "" ? "" : read.text(p.label, pos + ".label") }),
  }));
  const source = f.anchors === undefined ? {} : read.object(f.anchors, path + ".anchors");
  const keys = Object.keys(source);
  objectBudget -= keys.length;
  if (objectBudget < 0) {
    read.fail(path + ".anchors", "OBJECT_LIMIT", "Too many anchor groups");
  }
  const anchors = Object.fromEntries(keys.map((key) => {
    read.text(key, path + ".anchors");
    return [key, list(source[key], path + ".anchors[" + JSON.stringify(key) + "]", point)];
  }));
  return {
    id, name: f.name === undefined ? id : read.text(f.name, path + ".name"),
    index: f.index === undefined ? index : read.int(f.index, path + ".index", Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    width, height, solid, areas, desks, furniture, anchors, portals,
    walls: list(f.walls, path + ".walls", point),
    spawn: point(read.object(f.spawn, path + ".spawn"), path + ".spawn"),
    ...(f.collisionOnly !== undefined && { collisionOnly: list(f.collisionOnly, path + ".collisionOnly", point) }),
  };
}

interface LayoutDecodeOptions {
  readonly rejectUnknownFields?: boolean;
}

/** Compare the original own keys to the decoded structure, not a second
 * allowlist. The known structure is already bounded. Stop at the first
 * omitted field, without reading or walking its unknown value. */
function rejectUnknown(source: unknown, decoded: unknown, path = "building"): void {
  if (!source || typeof source !== "object") return;
  const at = (key: string) => {
    const label = key.slice(0, 120).replace(/[\u0000-\u001f\u007f\ud800-\udfff]/gu, "?");
    return Array.isArray(source) ? path + "[" + label + "]" : path + "." + label;
  };
  for (const key of Object.keys(source)) {
    if (!decoded || typeof decoded !== "object" || !Object.hasOwn(decoded, key)) {
      throw new BuildingParseError([{
        path: at(key), code: "UNSUPPORTED_FIELD", message: "Unsupported layout field. Use a compatible editor.",
        severity: "error",
      }]);
    }
    const value = (source as Record<string, unknown>)[key];
    if (value && typeof value === "object") rejectUnknown(value, (decoded as Record<string, unknown>)[key], at(key));
  }
}

/** Bounded, shape-safe copy for editing. Retains ordering and unresolved
 *  connections. Does not fill holes, move occupants or rewrite old anchors.
 * Persistence may explicitly reject fields a decoder cannot round-trip. */
export function parseBuildingDraft(json: unknown, options: LayoutDecodeOptions = {}): Building {
  const read = new Reader();
  const root = read.object(json, "building");
  if (root.schemaVersion !== undefined && root.schemaVersion !== 1) {
    read.fail("schemaVersion", "BAD_VERSION", "Unsupported layout schema version");
  }
  const id = read.id(root.id, "id");
  const data = root.floors;
  if (!Array.isArray(data) || data.length === 0) {
    return read.fail("floors", "NO_FLOORS", "A building needs at least one floor");
  }
  if (data.length > LAYOUT_LIMITS.floors) read.fail("floors", "FLOOR_LIMIT", "Too many floors");
  const ids = new Set<string>();
  let remainingTiles: number = LAYOUT_LIMITS.tiles;
  // Bound the canonical UTF-8 document too. Defaults can make it larger than
  // the original input. Count one floor at a time to bound temporary memory.
  const bytes = new TextEncoder();
  let size = data.length - 1; // commas between floors
  function include(value: unknown) {
    size += bytes.encode(JSON.stringify(value)).byteLength;
    if (size > LAYOUT_LIMITS.bytes) read.fail("building", "BYTE_LIMIT", "Layout exceeds 4 MiB");
  }
  const floors = Array.from(data, (raw, index) => {
    const floor = readFloor(raw, index, remainingTiles);
    if (ids.has(floor.id)) {
      new Reader(floor.id).fail("floors[" + index + "].id", "DUP_FLOOR_ID", "Duplicate floor ID");
    }
    include(floor);
    ids.add(floor.id);
    remainingTiles -= floor.width * floor.height;
    return floor;
  });
  const building: Building = {
    id, name: root.name === undefined ? id : read.text(root.name, "name"), floors,
    ...(root.schemaVersion === 1 && { schemaVersion: 1 }),
    ...(root.entryFloorId !== undefined && { entryFloorId: read.id(root.entryFloorId, "entryFloorId") }),
    ...(root.arrivalPolicy !== undefined && {
      arrivalPolicy: read.oneOf(root.arrivalPolicy, "arrivalPolicy", ["desk-first", "reception-first"] as const),
    }),
  };
  include({ ...building, floors: [] });
  if (options.rejectUnknownFields) rejectUnknown(json, building);
  return building;
}

/** Runtime maps must also be playable. Keep the legacy floor ordering contract. */
export function parseBuilding(json: unknown, options: LayoutDecodeOptions = {}): Building {
  const building = parseBuildingDraft(json, options);
  const errors = validateLayout(building);
  if (errors.length) throw new BuildingParseError(errors);
  building.floors.sort((a, b) => a.index - b.index);
  return building;
}

export function serializeBuilding(b: Building): BuildingJSON {
  return structuredClone(b);
}
