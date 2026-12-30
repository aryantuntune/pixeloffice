import { FloorNavigation, type BuildingJSON, type Floor, type Furniture, type Portal, type TilePos } from "@pixeloffice/shared";
import type { Box, Item } from "./items";
import { isWalkableCovering } from "./floor-covering";

export interface FloorLink {
  from: Floor;
  portal: Portal;
}

export function linksTo(plan: BuildingJSON, floor: Floor): FloorLink[] {
  return plan.floors.flatMap(from => from.portals
    .filter(portal => portal.toFloorId === floor.id)
    .map(portal => ({ from, portal })));
}

export function hasReachableTile(nav: FloorNavigation, area: Box): boolean {
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      if (nav.canStand(x, y)) return true;
    }
  }
  return false;
}

/** Compare standing points, not validation error counts. A draft can already
 * have unrelated errors, and the shared error report is intentionally capped. */
export class FloorAccess {
  readonly before: FloorNavigation;
  private readonly required: TilePos[];

  constructor(plan: BuildingJSON, private readonly floor: Floor, moving?: number | "spawn") {
    this.before = new FloorNavigation(floor);
    this.required = [
      ...floor.desks.flatMap((d, index) => index === moving ? [] : [{ x: d.seatX, y: d.seatY }]),
      ...Object.values(floor.anchors).flat(),
      ...linksTo(plan, floor).map(({ portal: p }) => ({ x: p.toX, y: p.toY })),
      // Only the old arrival is retired. A seat, spot or landing at the same
      // coordinate was added independently and must still be reachable.
      ...(moving === "spawn" ? [] : [floor.spawn]),
    ].filter(p => this.before.canStand(p.x, p.y));
  }

  conflict(after: FloorNavigation, subject: string, replacedPortal?: number): string | null {
    if (this.required.some(p => !after.canStand(p.x, p.y)) || this.floor.portals.some((p, index) =>
      index !== replacedPortal && this.before.canApproach(p.x, p.y) && !after.canApproach(p.x, p.y))) {
      return subject + " would cut off an existing seat, spot or link.";
    }
    const cutOff = this.floor.areas.find(area => !hasReachableTile(after, area) && hasReachableTile(this.before, area));
    return cutOff ? subject + " would cut off " + cutOff.name + "." : null;
  }
}

/** Build a tile index once for a placement gesture. An inbound landing has
 * no artwork, but is just as important as a visible entrance. */
export class PlacementGrid {
  private readonly cells: (string | undefined)[];

  constructor(plan: BuildingJSON, private readonly floor: Floor, items: Item[], ignore?: Item, reserveGround = false) {
    if (!plan.floors.includes(floor)) throw new Error("Select this floor again.");
    this.cells = Array(floor.width * floor.height);
    const reserve = (x: number, y: number, name: string) => { this.cells[y * floor.width + x] ??= name; };
    for (const item of items) {
      if (item === ignore || item.layer === "area") continue;
      if (!reserveGround && item.layer === "furniture" && isWalkableCovering(floor.furniture[item.index])) continue;
      for (let y = item.y; y < item.y + item.h; y++) {
        for (let x = item.x; x < item.x + item.w; x++) reserve(x, y, item.label);
      }
      if (item.seat) reserve(item.seat.x, item.seat.y, item.label + " seat");
    }
    for (const { portal: p } of linksTo(plan, floor)) {
      if (p.toX < floor.width && p.toY < floor.height) reserve(p.toX, p.toY, "the floor link landing");
    }
  }

  conflict({ x, y, w, h }: Box): string | null {
    const { width, height } = this.floor;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x + w > width || y + h > height) {
      return "Keep the whole item on this floor.";
    }
    for (let j = y; j < y + h; j++) {
      for (let i = x; i < x + w; i++) {
        const name = this.cells[j * width + i];
        if (name) return "Keep " + name + " clear at " + i + ", " + j + ".";
      }
    }
    return null;
  }
}

/** Match named-spot placement rules. During a boundary move the original spots
 * travel together, so they must not reserve one another's previous tiles. */
export function roomSpotGrid(plan: BuildingJSON, floor: Floor, items: Item[], movingRoom?: string) {
  return new PlacementGrid(plan, floor, items.filter(item => {
    if (item.layer === "anchor" && item.room === movingRoom) return false;
    if (item.layer !== "furniture") return true;
    const piece = floor.furniture[item.index];
    return piece.solid || !(piece.kind === "beanbag" || piece.kind === "chair" || piece.kind.startsWith("chair-"));
  }));
}

/** A drag includes both end tiles, in either direction. */
export function rectangle(a: TilePos, b: TilePos): Box {
  return {
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    w: Math.abs(b.x - a.x) + 1, h: Math.abs(b.y - a.y) + 1,
  };
}

export interface PlacementPreview {
  boxes: Box[];
  artwork: Furniture[];
  walls?: TilePos[];
  spots?: TilePos[];
  door?: TilePos;
  hint?: string;
  problem: string | null;
}

export interface PlacementEdit {
  plan: BuildingJSON;
  selection: string;
  message: string;
}

/** Pointing never changes the document. Only a confirmed edit can be applied. */
export interface Placement {
  readonly plan: BuildingJSON;
  readonly floor: Floor;
  readonly label: string;
  readonly start: TilePos;
  preview(point: TilePos): PlacementPreview;
  resize?(box: Box): PlacementPreview;
  place(point: TilePos): PlacementEdit;
}
