import { FloorNavigation, LAYOUT_LIMITS, type BuildingJSON, type Floor, type TilePos } from "@pixeloffice/shared";
import { replaceFloor, withCollision } from "./document";
import { itemsFor } from "./items";
import { FloorAccess, PlacementGrid } from "./placement";

export type WallMode = "build" | "erase" | "door";
export type Bend = "across" | "down";

export interface WallStroke {
  mode: WallMode;
  bend: Bend;
  start: TilePos;
  end: TilePos;
}

export interface WallPreview extends WallStroke {
  added: TilePos[];
  removed: TilePos[];
  blocked?: TilePos;
  problem: string | null;
  trapped: TilePos[];
  newlyTrapped: number;
  next?: Floor;
  navigation?: FloorNavigation;
}

const inside = (floor: Floor, { x, y }: TilePos) =>
  Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < floor.width && y < floor.height;
const equal = (a: TilePos, b: TilePos) => a.x === b.x && a.y === b.y;

/** Only walkable, non-portal cells can be stranded. An elevator is traversable
 * by taking a trip, but is deliberately not a standing point. */
export function trappedTiles(floor: Floor, navigation = new FloorNavigation(floor)): TilePos[] {
  const tiles: TilePos[] = [];
  const portals = new Set(floor.portals.map(p => p.y * floor.width + p.x));
  for (let y = 0; y < floor.height; y++) {
    for (let x = 0; x < floor.width; x++) {
      if (!floor.solid[y][x] && !navigation.canStand(x, y) && !portals.has(y * floor.width + x)) tiles.push({ x, y });
    }
  }
  return tiles;
}

// Interpolate between tiles, independent of how many pointer events arrived.
function trace({ start, end, bend }: WallStroke): TilePos[] {
  let { x, y } = start;
  const path = [{ x, y }];
  const across = () => {
    while (x !== end.x) {
      x += Math.sign(end.x - x);
      path.push({ x, y });
    }
  };
  const down = () => {
    while (y !== end.y) {
      y += Math.sign(end.y - y);
      path.push({ x, y });
    }
  };
  if (bend === "across") { across(); down(); }
  else { down(); across(); }
  return path;
}

function opensPassage(nav: FloorNavigation, { x, y }: TilePos) {
  return nav.canStand(x, y) && (
    (nav.canStand(x - 1, y) && nav.canStand(x + 1, y)) ||
    (nav.canStand(x, y - 1) && nav.canStand(x, y + 1))
  );
}

export class WallPlanner {
  private readonly grid: PlacementGrid;
  private readonly access: FloorAccess;
  private readonly existing: Set<number>;
  private readonly remaining: number;

  constructor(readonly plan: BuildingJSON, readonly floor: Floor) {
    this.grid = new PlacementGrid(plan, floor, itemsFor(floor), undefined, true);
    this.access = new FloorAccess(plan, floor);
    this.existing = new Set(floor.walls.map(p => this.key(p)));
    this.remaining = LAYOUT_LIMITS.objectsPerFloor - floor.walls.length - floor.desks.length -
      floor.furniture.length - floor.portals.length - floor.areas.length - (floor.collisionOnly?.length ?? 0) -
      Object.values(floor.anchors).reduce((sum, points) => sum + 1 + points.length, 0);
  }

  private key(p: TilePos) { return p.y * this.floor.width + p.x; }

  preview(stroke: WallStroke): WallPreview {
    const { floor } = this;
    const { start, end, mode } = stroke;
    const view: WallPreview = { ...stroke, added: [], removed: [], problem: null, trapped: [], newlyTrapped: 0 };
    if (!inside(floor, start) || !inside(floor, end)) {
      return { ...view, problem: "Keep both ends on the floor." };
    }
    if (mode === "door" && !equal(start, end)) return { ...view, problem: "Choose one wall tile for the door." };

    const path = trace(stroke);
    let walls: TilePos[];
    if (mode === "build") {
      view.added = path.filter(p => !this.existing.has(this.key(p)));
      if (!view.added.length) return { ...view, problem: "A wall already covers this path." };
      if (view.added.length > this.remaining) {
        return { ...view, problem: "This floor has room for " + this.remaining + " more wall tiles." };
      }
      for (const p of view.added) {
        const problem = this.grid.conflict({ ...p, w: 1, h: 1 });
        if (problem) return { ...view, problem, blocked: p };
      }
      walls = [...floor.walls, ...view.added];
    } else {
      const selected = new Set(path.map(p => this.key(p)));
      view.removed = floor.walls.filter(p => selected.has(this.key(p)));
      if (!view.removed.length) {
        return { ...view, problem: mode === "door" ? "Choose an existing wall tile." : "No walls along this path." };
      }
      walls = floor.walls.filter(p => !selected.has(this.key(p)));
    }

    const next = withCollision({ ...floor, walls });
    const nav = new FloorNavigation(next);
    view.navigation = nav;
    view.trapped = trappedTiles(next, nav);
    for (const p of view.trapped) if (this.access.before.canStand(p.x, p.y)) view.newlyTrapped++;
    if (mode === "door" && !opensPassage(nav, start)) {
      return { ...view, problem: "A doorway needs a clear passage through both sides.", blocked: start };
    }
    const problem = this.access.conflict(nav, "This wall");
    return problem ? { ...view, problem } : { ...view, next };
  }
}

/** A fixed pair is independent of pointer hover so reaching for Apply cannot
 * change the edit. Capture loss restores the last confirmed selection. */
export class WallSketch {
  private start?: TilePos;
  private end?: TilePos;
  private dragging = false;
  private rest?: TilePos;
  private readonly planner: WallPlanner;
  mode: WallMode = "build";
  bend: Bend = "across";
  cursor: TilePos;
  view?: WallPreview;

  constructor(readonly plan: BuildingJSON, readonly floor: Floor, origin: TilePos) {
    this.planner = new WallPlanner(plan, floor);
    this.cursor = { x: origin.x, y: origin.y };
  }

  get ready() { return !!this.end && !this.dragging && !!this.view?.next; }
  get fixed() { return !!this.end && !this.dragging; }
  get from() { return this.start ?? this.cursor; }
  get to() { return this.end ?? this.cursor; }

  setTool(mode: WallMode, bend: Bend) {
    if (mode !== this.mode) this.reset();
    this.mode = mode;
    this.bend = bend;
    this.refresh();
  }

  reset() {
    this.start = this.end = this.view = this.rest = undefined;
    this.dragging = false;
  }

  private refresh() {
    this.view = this.start && this.planner.preview({
      mode: this.mode, bend: this.bend, start: this.start, end: this.to,
    });
  }

  hover(point: TilePos, keyboard = false) {
    if (this.dragging || (this.end && !keyboard) || equal(point, this.cursor)) return false;
    if (!this.start && !inside(this.floor, point)) return false;
    this.cursor = point;
    if (keyboard && this.end) {
      this.end = undefined;
      if (this.mode === "door") this.start = undefined;
    }
    this.refresh();
    return true;
  }

  choose(point: TilePos) {
    if (this.mode === "door" || this.start) this.setEnds(this.start ?? point, point);
    else if (inside(this.floor, point)) {
      this.cursor = this.start = point;
      this.refresh();
    }
  }

  setEnds(start: TilePos, end: TilePos) {
    this.reset();
    this.cursor = this.end = end;
    this.start = this.mode === "door" ? end : start;
    this.refresh();
  }

  draw(start: TilePos, end: TilePos, done: boolean) {
    // A second tap can drift enough for the browser to report a drag.
    // Preserve the first end until both ends have been picked.
    if (this.start && !this.end) start = this.start;
    if (done) return this.setEnds(start, end);
    if (this.dragging && equal(this.cursor, end)) return;
    this.rest ??= this.cursor;
    this.dragging = true;
    this.cursor = end;
    this.view = this.planner.preview({ mode: this.mode, bend: this.bend, start: this.mode === "door" ? end : start, end });
  }

  cancelDrag() {
    if (!this.dragging) return;
    this.dragging = false;
    this.cursor = this.rest!;
    this.rest = undefined;
    this.refresh();
  }

  commit(plan: BuildingJSON) {
    if (plan !== this.plan) throw new Error("The plan changed. Choose the wall again.");
    if (!this.ready || !this.view?.next) throw new Error(this.view?.problem ?? "Finish selecting the wall first.");
    return replaceFloor(plan, this.floor, this.view.next);
  }
}
