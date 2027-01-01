import { FloorNavigation } from "./floor-navigation";
import { MAIN_OFFICE_FLOOR_ID, type Floor, type Portal } from "./layout-model";
import { STARTER_TABLES, WINDOW_WEAVE_TABLE, areaAt, type Furniture, type FurnitureKind, type TilePos } from "./map";
import type { Department, GameType } from "./types";

export type GameStation = Readonly<{
  id: string;
  type: GameType;
  floorId: string;
  kind: FurnitureKind;
  x: number;
  y: number;
  w: number;
  h: number;
  starter: boolean;
}>;

export type FloorInteraction =
  | { readonly kind: "portal"; readonly portal: Portal }
  | { readonly kind: "board"; readonly department: Department }
  | { readonly kind: "games"; readonly choices: readonly GameStation[] };

export function gameStation(floorId: string, item: Furniture): GameStation | undefined {
  const { kind, x, y, w, h } = item;
  if (!item.solid) return;
  const original = STARTER_TABLES.find(t => t.kind === kind);
  const weave = kind === WINDOW_WEAVE_TABLE.kind && w === WINDOW_WEAVE_TABLE.w && h === WINDOW_WEAVE_TABLE.h;
  if (!original && !weave) return;
  const type = original?.type ?? "window-weave";
  const starter = !!original && floorId === MAIN_OFFICE_FLOOR_ID && original.x === x && original.y === y
    && original.w === w && original.h === h;
  // JSON preserves opaque floor IDs (including separators and Unicode). No
  // parser or client-supplied coordinates are needed to authorize a request.
  const id = starter ? "lounge:" + type : "station:v1:" + JSON.stringify([floorId, kind, x, y]);
  return Object.freeze({ id, type, floorId, kind, x, y, w, h, starter });
}

/** A placed copy needs the original footprint and a room that supports
 * placed games. Resized and rotated furniture keeps its layout identity. */
export function playableStation(station: GameStation, placedGames = false): boolean {
  if (station.starter || station.type === "window-weave") return true;
  return placedGames && STARTER_TABLES.some(t => t.kind === station.kind && t.type === station.type &&
    t.w === station.w && t.h === station.h);
}

export function sameStation(a: GameStation, b: GameStation): boolean {
  return a.id === b.id && a.floorId === b.floorId && a.kind === b.kind && a.type === b.type &&
    a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

type Footprint = Readonly<TilePos & { w: number; h: number }>;

/** Visit just the outside edge, including all four corners. */
function border(item: Footprint, visit: (x: number, y: number) => void) {
  const right = item.x + item.w, bottom = item.y + item.h;
  for (let x = item.x - 1; x <= right; x++) {
    visit(x, item.y - 1);
    visit(x, bottom);
  }
  for (let y = item.y; y < bottom; y++) {
    visit(item.x - 1, y);
    visit(right, y);
  }
}

function order(a: TilePos, b: TilePos) { return a.y - b.y || a.x - b.x; }

/** Per-floor prompt lookup and effective approaches. The validated map's
 * non-overlapping solid footprints limit a cell to its eight neighbours.
 * Keep every choice. Edges precede corners, then use reading order. */
export class FloorInteractions {
  private readonly targets = new Map<number, FloorInteraction>();
  private readonly stations = new Map<string, GameStation>();
  private readonly usable = new Set<string>();
  private readonly width: number;
  private readonly height: number;

  constructor(floor: Floor) {
    this.width = floor.width;
    this.height = floor.height;
    const nav = new FloorNavigation(floor);
    const key = (x: number, y: number) => y * floor.width + x;

    // Give a portal on the current tile priority even over an adjacent one.
    const portals = [...floor.portals].sort(order);
    for (const portal of portals) this.targets.set(key(portal.x, portal.y), { kind: "portal", portal });
    for (const portal of portals) {
      const mark = (x: number, y: number) => {
        if (nav.canStand(x, y) && !this.targets.has(key(x, y))) this.targets.set(key(x, y), { kind: "portal", portal });
      };
      mark(portal.x - 1, portal.y);
      mark(portal.x + 1, portal.y);
      mark(portal.x, portal.y - 1);
      mark(portal.x, portal.y + 1);
    }

    const boards = floor.furniture.filter(item => item.kind === "whiteboard").sort(order);
    for (const board of boards) {
      const department = areaAt(floor, board.x, board.y)?.department;
      if (!department) continue;
      border(board, (x, y) => {
        if (nav.canStand(x, y) && !this.targets.has(key(x, y))) {
          this.targets.set(key(x, y), { kind: "board", department });
        }
      });
    }

    const byTile = new Map<number, GameStation[]>();
    for (const item of floor.furniture) {
      const station = gameStation(floor.id, item);
      if (!station) continue;
      if (this.stations.has(station.id)) throw new Error("Duplicate game station");
      this.stations.set(station.id, station);
      border(item, (x, y) => {
        const tile = key(x, y);
        if (!nav.canStand(x, y) || this.targets.has(tile)) return;
        const choices = byTile.get(tile) ?? [];
        choices.push(station);
        byTile.set(tile, choices);
        this.usable.add(station.id);
      });
    }
    for (const [tile, choices] of byTile) {
      const x = tile % this.width, y = Math.floor(tile / this.width);
      const corner = (s: GameStation) => Number((x < s.x || x >= s.x + s.w) && (y < s.y || y >= s.y + s.h));
      choices.sort((a, b) => corner(a) - corner(b) || order(a, b));
      this.targets.set(tile, { kind: "games", choices: Object.freeze(choices) });
    }
  }

  at(x: number, y: number): FloorInteraction | undefined {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    return this.targets.get(y * this.width + x);
  }

  gameAt(id: string, position: TilePos): GameStation | undefined {
    const target = this.at(position.x, position.y);
    return target?.kind === "games" ? target.choices.find(s => s.id === id) : undefined;
  }

  get(id: string) { return this.stations.get(id); }

  accessible(station: GameStation) {
    const current = this.get(station.id);
    return !!current && sameStation(station, current) && this.usable.has(station.id);
  }

  boardAccessible(item: Footprint, department: Department) {
    let found = false;
    border(item, (x, y) => {
      const target = this.at(x, y);
      if (target?.kind === "board" && target.department === department) found = true;
    });
    return found;
  }
}
