import {
  FloorNavigation, isLayoutId,
  type Area, type BuildingJSON, type Floor, type TilePos,
} from "@pixeloffice/shared";
import { replaceFloor, withCollision } from "./document";
import { contains, intersects, itemKey, itemsFor, type Box, type Item } from "./items";
import { FloorAccess, PlacementGrid, type Placement, type PlacementEdit, type PlacementPreview } from "./placement";
import { checkDimensions, roomLayout, ROOMS, type RoomDetails, type RoomKind, type RoomOptions } from "./room-presets";

const tile = (p: TilePos) => ({ x: p.x, y: p.y, w: 1, h: 1 });
const key = (name: string) => name.normalize("NFKC").trim().toLowerCase();
function reserved(floor: Floor, except?: Area) {
  return new Set([
    ...floor.areas.filter(a => a !== except).map(a => a.name),
    ...Object.keys(floor.anchors).filter(name => name !== except?.name),
  ].map(key));
}
function checkName(floor: Floor, name: string, except?: Area) {
  if (!isLayoutId(name)) throw new Error("Enter a room name of up to 120 printable characters.");
  if (reserved(floor, except).has(key(name))) throw new Error("That name is already in use on this floor.");
}
export function suggestRoomName(floor: Floor, kind: RoomKind): string {
  const used = reserved(floor);
  const base = ROOMS[kind].label;
  if (!used.has(key(base))) return base;
  let i = 2;
  while (used.has(key(base + " " + i))) i++;
  return base + " " + i;
}

function boundaryProblem(floor: Floor, box: Box, except?: Area): string | null {
  const { x, y, w, h } = box;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x + w > floor.width || y + h > floor.height) {
    return "Keep the entire area on this floor.";
  }
  const other = floor.areas.find(a => a !== except && intersects(a, box));
  return other ? "Overlaps " + other.name + "." : null;
}

/** Prefer the center of an empty area, skipping existing fixtures, reserved
 * landings and isolated tiles. Never choose the opening itself. */
function findInterior(box: Box, nav: FloorNavigation, grid?: PlacementGrid): TilePos | undefined {
  let best: TilePos | undefined;
  let distance = Infinity;
  const cx = box.x + Math.floor(box.w / 2), cy = box.y + Math.floor(box.h / 2);
  for (let y = box.y; y < box.y + box.h; y++) {
    for (let x = box.x; x < box.x + box.w; x++) {
      const d = Math.abs(cx - x) + Math.abs(cy - y);
      if (d >= distance || !nav.canStand(x, y) || grid?.conflict({ x, y, w: 1, h: 1 })) continue;
      if (d === 0 || !grid) return { x, y };
      best = { x, y };
      distance = d;
    }
  }
  return best;
}

export class RoomPlacement implements Placement {
  readonly label: string;
  readonly start: TilePos;
  private readonly layout;
  private readonly access: FloorAccess;
  private readonly grid: PlacementGrid;
  private readonly options: RoomOptions;

  constructor(readonly plan: BuildingJSON, readonly floor: Floor, options: RoomOptions) {
    this.options = { ...options };
    this.layout = roomLayout(options);
    checkName(floor, options.name);
    this.label = options.name + " · " + options.w + " × " + options.h;
    this.start = { x: 0, y: 0 };
    this.grid = new PlacementGrid(plan, floor, itemsFor(floor));
    this.access = new FloorAccess(plan, floor);
  }

  private evaluate({ x, y }: TilePos, options = this.options, layout = this.layout): { preview: PlacementPreview; next?: Floor } {
    const { floor } = this;
    const { name, w, h, kind, department } = options;
    const shift = <T extends TilePos>(p: T): T => ({ ...p, x: x + p.x, y: y + p.y });
    const area: Area = { name, type: ROOMS[kind].type, x, y, w, h, ...(kind === "team" && { department }) };
    const walls = layout.walls.map(shift);
    const artwork = layout.artwork.map(shift);
    const spots = layout.spots.map(shift);
    const door = layout.passage && shift(layout.passage.door);
    const preview = { boxes: [{ x, y, w, h }], walls, artwork, spots, door, problem: null };
    const fail = (problem: string) => ({ preview: { ...preview, problem } });
    const problem = boundaryProblem(floor, area);
    if (problem) return fail(problem);
    const passage = layout.passage ? Object.values(layout.passage).map(shift) : [];
    for (const p of passage) {
      const issue = this.grid.conflict(tile(p));
      if (issue) return fail("The doorway needs a clear approach. " + issue);
    }
    for (const box of [...artwork, ...walls.map(tile), ...spots.map(tile)]) {
      const issue = this.grid.conflict(box);
      if (issue) return fail(issue);
    }

    const candidate = walls.length || artwork.length ? withCollision({
      ...floor, walls: floor.walls.concat(walls), furniture: floor.furniture.concat(artwork),
    }) : floor;
    const nav = candidate === floor ? this.access.before : new FloorNavigation(candidate);
    if (passage.some(p => !nav.canStand(p.x, p.y))) return fail("Choose a doorway reachable from the arrival point.");
    if (candidate !== floor) {
      const issue = this.access.conflict(nav, "This room");
      if (issue) return fail(issue);
    }
    if (!spots.length) {
      const spot = findInterior(shift(layout.interior), nav, kind === "team" ? undefined : this.grid);
      if (!spot) return fail("Leave an accessible tile inside this area.");
      if (kind !== "team") spots.push(spot);
    }
    if (spots.some(p => !nav.canStand(p.x, p.y))) return fail("All room spots must be reachable.");
    return { preview, next: {
      ...candidate, areas: floor.areas.concat(area),
      anchors: spots.length ? { ...floor.anchors, [name]: spots } : floor.anchors,
    } };
  }

  preview(point: TilePos) { return this.evaluate(point).preview; }

  resize(box: Box): PlacementPreview {
    const options = { ...this.options, w: box.w, h: box.h };
    try {
      return this.evaluate(box, options, roomLayout(options)).preview;
    } catch (error) {
      return { boxes: [box], artwork: [], problem: error instanceof Error ? error.message : "Check the room size." };
    }
  }

  place(point: TilePos): PlacementEdit {
    const { preview, next } = this.evaluate(point);
    if (!next) throw new Error(preview.problem!);
    const room = this.options.name;
    return {
      plan: replaceFloor(this.plan, this.floor, next),
      selection: itemKey({ layer: "area", index: this.floor.areas.length, room }),
      message: "Added " + room + ". Undo removes the entire setup.",
    };
  }
}

export function spotsFor(floor: Floor, name: string): TilePos[] {
  return Object.hasOwn(floor.anchors, name) ? floor.anchors[name] : [];
}

function sourceArea(plan: BuildingJSON, item: Item): Area {
  const area = item.floor.areas[item.index];
  if (!plan.floors.includes(item.floor) || item.layer !== "area" || !area || area.name !== item.room) {
    throw new Error("Select this area again.");
  }
  return area;
}

/** Edit a logical area without guessing which adjacent walls, desks or
 * furniture belong to it. Preserve custom point order and unrelated groups. */
export function editRoom(plan: BuildingJSON, item: Item, details: RoomDetails): PlacementEdit {
  const prior = sourceArea(plan, item);
  const { floor, index } = item;
  const { name, w, h } = details;
  if (prior.name === name && prior.w === w && prior.h === h) {
    return { plan, selection: itemKey(item), message: "Area unchanged." };
  }
  checkDimensions(details);
  checkName(floor, name, prior);
  const updated = { ...prior, name, w, h };
  const problem = boundaryProblem(floor, updated, prior);
  if (problem) throw new Error(problem);
  if (spotsFor(floor, prior.name).some(p => !contains(updated, p))) {
    throw new Error("Move the room spots inside the new boundary first.");
  }
  if (!findInterior(updated, new FloorNavigation(floor))) throw new Error("Keep a reachable tile inside the area.");
  const areas = floor.areas.slice();
  areas[index] = updated;
  const anchors = prior.name === name ? floor.anchors : Object.fromEntries(
    Object.entries(floor.anchors).map(([key, value]) => [key === prior.name ? name : key, value]),
  );
  return {
    plan: replaceFloor(plan, floor, { ...floor, areas, anchors }),
    selection: itemKey({ layer: "area", index, room: name }), message: "Updated " + name + ".",
  };
}

/** Capacity is the ordered spot list. Permit an unassigned chair or beanbag,
 * but do not double-book a desk seat, another spot or a floor link. */
export class RoomSpot implements Placement {
  readonly floor: Floor;
  readonly label: string;
  readonly start: TilePos;
  private readonly area: Area;
  private readonly grid: PlacementGrid;
  private readonly nav: FloorNavigation;

  constructor(readonly plan: BuildingJSON, item: Item) {
    const area = this.area = sourceArea(plan, item);
    const floor = this.floor = item.floor;
    this.label = "Add spot · " + area.name;
    this.start = { x: area.x + Math.floor(area.w / 2), y: area.y + Math.floor(area.h / 2) };
    this.nav = new FloorNavigation(floor);
    this.grid = new PlacementGrid(plan, floor, itemsFor(floor).filter(i => {
      if (i.layer !== "furniture") return true;
      const piece = floor.furniture[i.index];
      return piece.solid || !(piece.kind === "beanbag" || piece.kind === "chair" || piece.kind.startsWith("chair-"));
    }));
  }

  preview(point: TilePos): PlacementPreview {
    const problem = !contains(this.area, point) ? "Choose a spot inside " + this.area.name + "." :
      this.grid.conflict(tile(point)) ?? (this.nav.canStand(point.x, point.y) ? null : "Choose a reachable spot.");
    return { boxes: [tile(point)], artwork: [], spots: [point], problem };
  }

  place(point: TilePos): PlacementEdit {
    const { problem } = this.preview(point);
    if (problem) throw new Error(problem);
    const { floor, area: { name } } = this;
    const spots = [...spotsFor(floor, name), { x: point.x, y: point.y }];
    const anchors = { ...floor.anchors, [name]: spots };
    return {
      plan: replaceFloor(this.plan, floor, { ...floor, anchors }),
      selection: itemKey({ layer: "anchor", index: spots.length - 1, room: name }),
      message: "Added spot " + spots.length + " to " + name + ".",
    };
  }
}
