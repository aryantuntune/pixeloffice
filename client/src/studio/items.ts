import {
  canLayerObstacles, FloorNavigation, isDeskBody, isWalkable, portalSignage,
  type Area, type BuildingJSON, type Floor, type FurnitureKind, type TilePos,
} from "@pixeloffice/shared";
import { FurnitureFit } from "./furniture-fit";
import { entryFor, isLooseKind } from "./furniture-catalog";
import { furnitureOrder } from "../game/furniture-plan";
import { replaceFloor, withCollision } from "./document";
import { FloorAccess, hasReachableTile, PlacementGrid, roomSpotGrid } from "./placement";

export type Layer = "desk" | "furniture" | "wall" | "collision" | "spawn" | "portal" | "area" | "anchor";
export interface Box extends TilePos { w: number; h: number }

export interface Item extends Box {
  floor: Floor;
  layer: Layer;
  index: number;
  label: string;
  artwork: number[];
  obstacle?: string;
  seat?: TilePos;
  room?: string;
}

const same = (a: TilePos, b: TilePos) => a.x === b.x && a.y === b.y;
const cellKey = (p: TilePos) => p.x + "," + p.y;
export const contains = (box: Box, p: TilePos) =>
  p.x >= box.x && p.y >= box.y && p.x < box.x + box.w && p.y < box.y + box.h;
export const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
export const hits = (item: Item, p: TilePos) => contains(item, p) || !!(item.seat && same(item.seat, p));
export const itemKey = (i: Pick<Item, "index" | "layer" | "room">) => JSON.stringify([i.layer, i.index, i.room]);

export function furnitureName(kind: FurnitureKind): string {
  if (kind === "chess-table" || kind === "window-weave-table") return entryFor(kind).name;
  const name = kind.replaceAll("-", " ");
  return name[0].toUpperCase() + name.slice(1);
}

/** A loose piece has no associated desk, landing or seat metadata. */
export function furnitureItem(floor: Floor, index: number): Item {
  const { kind, solid, x, y, w, h } = floor.furniture[index];
  return {
    floor, layer: "furniture", index, label: furnitureName(kind),
    x, y, w, h, obstacle: solid ? kind : undefined, artwork: [index],
  };
}

/** Front-to-back hit list. Association is by exact recorded coordinates,
 * never by a computed seat offset or a neighboring chair's color. */
export function itemsFor(floor: Floor, plan?: BuildingJSON): Item[] {
  const items: Item[] = [];
  function add(layer: Layer, index: number, label: string, p: TilePos & Partial<Box>, extra: Partial<Item> = {}) {
    items.push({
      floor, layer, index, label, x: p.x, y: p.y, w: p.w ?? 1, h: p.h ?? 1, artwork: [], ...extra,
    });
  }

  const pieces = new Map<string, number[]>();
  const taken = new Set<number>();
  floor.furniture.forEach((f, i) => {
    const key = cellKey(f);
    const list = pieces.get(key) ?? [];
    list.push(i);
    pieces.set(key, list);
  });
  // Ambiguous decorations remain selectable in their own right.
  function take(p: TilePos, match: (kind: FurnitureKind, w: number, h: number) => boolean): number[] {
    const list = pieces.get(cellKey(p))?.filter(i => {
      const f = floor.furniture[i];
      return !taken.has(i) && match(f.kind, f.w, f.h);
    });
    if (list?.length !== 1) return [];
    taken.add(list[0]);
    return list;
  }
  floor.desks.forEach((d, i) => {
    const seat = { x: d.seatX, y: d.seatY };
    const body = take(d, (kind, w, h) => isDeskBody(kind) && w === 2 && h === 1);
    const chair = take(seat, (kind, w, h) =>
      w === 1 && h === 1 && (kind === "chair" || kind === "chair-" + d.department.toLowerCase()));
    add("desk", i, d.department + " desk", d, { w: 2, seat, obstacle: "desk", artwork: [...body, ...chair] });
  });
  floor.portals.forEach((p, i) => {
    const artwork = take(p, (kind, w, h) => kind === "elevator" && w === 1 && h === 1);
    add("portal", i, portalSignage(plan, floor.id, p).label, p, { artwork });
  });
  add("spawn", 0, "Arrival point", floor.spawn);
  // Reverse the surface's ground -> walls -> fixtures paint passes while
  // preserving exact source indices and the explicit metadata controls.
  const frontToBack = furnitureOrder(floor.furniture).reverse();
  function addFurniture(ground: boolean) {
    for (const piece of frontToBack) {
      const i = piece.index;
      if (piece.ground !== ground || taken.has(i)) continue;
      items.push(furnitureItem(floor, i));
    }
  }
  addFurniture(false);
  floor.walls.forEach((p, i) => add("wall", i, "Wall", p, { obstacle: "wall" }));
  addFurniture(true);
  // A standing spot can be hidden under a rug. Keep it available in the
  // inspector without making an ordinary click delete invisible metadata.
  for (const [room, points] of Object.entries(floor.anchors)) {
    points.forEach((p, i) => add("anchor", i, room + " · spot " + (i + 1), p, { room }));
  }
  floor.collisionOnly?.forEach((p, i) => add("collision", i, "Collision only", p, { obstacle: "legacy" }));
  floor.areas.forEach((a, i) => add("area", i, a.name, a, { room: a.name }));
  return items;
}

function places(item: Item): TilePos[] {
  if (item.seat) return [item.seat];
  return item.layer === "portal" || item.layer === "anchor" || item.layer === "spawn" ? [item] : [];
}

function moved<T extends TilePos>(p: T, dx: number, dy: number): T {
  return { ...p, x: p.x + dx, y: p.y + dy };
}

export function shifted(item: Item, target: TilePos): Item {
  const dx = target.x - item.x, dy = target.y - item.y;
  return { ...moved(item, dx, dy), seat: item.seat && moved(item.seat, dx, dy) };
}

/** Cheap footprint checks before the layer-specific navigation checks. */
export function blockedBy(item: Item, items: Item[], original?: Item): string | null {
  const { x, y, w, h, floor, seat } = item;
  const bounds = { x: 0, y: 0, w: floor.width, h: floor.height };
  if (!Number.isInteger(x) || !Number.isInteger(y) || !contains(bounds, item) ||
      x + w > floor.width || y + h > floor.height) return "Keep the whole item on this floor.";
  if (seat && !contains(bounds, seat)) return "Keep the seat on this floor.";
  if (item.layer === "anchor") {
    const area = floor.areas.find(a => a.name === item.room);
    if (area && !contains(area, item)) return "Choose a spot inside " + area.name + ".";
  }
  const points = places(item);
  for (const other of items) {
    if (other === original) continue;
    if (item.layer === "area" && other.layer === "area" && intersects(item, other)) {
      return "Overlaps " + other.label + ".";
    }
    if (item.obstacle && other.obstacle && intersects(item, other) &&
        !canLayerObstacles(item.obstacle, other.obstacle)) return "Blocked by " + other.label + ".";
    if (other.obstacle && points.some(p => contains(other, p))) return "Choose a clear tile away from " + other.label + ".";
    if (!item.obstacle && !points.length) continue;
    for (const p of places(other)) {
      if (item.obstacle && contains(item, p)) return "Keep " + other.label + " clear.";
      // A seat, standing point and spawn may share a walkable tile.
      if (points.some(t => same(t, p)) &&
          (other.layer === item.layer || other.layer === "portal" || item.layer === "portal")) {
        return "Already used by " + other.label + ".";
      }
    }
  }
  return null;
}

// Dragging an individual wall out of the inspector must protect the same
// approach paths and invisible landings as a new segment.
function wallMove(plan: BuildingJSON, item: Item, items: Item[]) {
  const { floor, index } = item;
  const grid = new PlacementGrid(plan, floor, items, item, true);
  const access = new FloorAccess(plan, floor);
  return (p: TilePos) => {
    const problem = grid.conflict({ x: p.x, y: p.y, w: 1, h: 1 });
    if (problem) return { problem };
    const walls = floor.walls.slice();
    walls[index] = { x: p.x, y: p.y };
    const next = withCollision({ ...floor, walls });
    return { problem: access.conflict(new FloorNavigation(next), "This wall"), next };
  };
}

/** Moving an existing entrance changes traversal just like placing a new
 * one. Its old approach is deliberately retired; other approaches stay live. */
function portalMove(plan: BuildingJSON, item: Item, items: Item[]) {
  const { floor, index, artwork } = item;
  const grid = new PlacementGrid(plan, floor, items, item);
  const access = new FloorAccess(plan, floor);
  return (p: TilePos) => {
    const problem = grid.conflict({ x: p.x, y: p.y, w: 1, h: 1 });
    if (problem) return { problem };
    const portals = floor.portals.slice();
    portals[index] = { ...portals[index], x: p.x, y: p.y };
    let next = { ...floor, portals };
    if (artwork.length) {
      next.furniture = floor.furniture.slice();
      for (const i of artwork) next.furniture[i] = { ...next.furniture[i], x: p.x, y: p.y };
      // An unfinished import may have a solid elevator sprite.
      if (artwork.some(i => floor.furniture[i].solid)) next = withCollision(next);
    }
    const nav = new FloorNavigation(next);
    if (!isWalkable(next, p.x, p.y) || !nav.canApproach(p.x, p.y)) {
      return { problem: "Choose a walkable entrance with a clear approach." };
    }
    return { problem: access.conflict(nav, "Moving this entrance", index), next };
  };
}

/** A spot added to a room and one moved within it reserve the same tiles.
 * Only the moving spot may vacate its original position. */
export function roomSpotCheck(plan: BuildingJSON, floor: Floor, items: Item[], area: Area, original?: Item) {
  const nav = new FloorNavigation(floor);
  const grid = roomSpotGrid(plan, floor, original ? items.filter(item => item !== original) : items);
  return (point: TilePos) => {
    if (!contains(area, point)) return "Choose a spot inside " + area.name + ".";
    return grid.conflict({ ...point, w: 1, h: 1 }) ??
      (nav.canStand(point.x, point.y) ? null : "Choose a reachable spot.");
  };
}

function pointMove(plan: BuildingJSON, item: Item, items: Item[]) {
  const { floor, index } = item;
  const arrival = item.layer === "spawn";
  const grid = new PlacementGrid(plan, floor, items, item);
  const access = new FloorAccess(plan, floor, arrival ? "spawn" : undefined);
  return ({ x, y }: TilePos) => {
    const problem = grid.conflict({ x, y, w: 1, h: 1 });
    if (problem) return { problem };
    let next: Floor;
    if (arrival) {
      next = { ...floor, spawn: { x, y } };
    } else {
      const collisionOnly = floor.collisionOnly!.slice();
      collisionOnly[index] = { x, y };
      next = withCollision({ ...floor, collisionOnly });
    }
    const nav = new FloorNavigation(next);
    if (arrival && !nav.canStand(x, y)) return { problem: "Choose a walkable arrival point." };
    return { problem: access.conflict(nav, arrival ? "This arrival point" : "This obstacle"), next };
  };
}

function areaMove(plan: BuildingJSON, item: Item, items: Item[]) {
  const { floor, index } = item, area = floor.areas[index];
  const nav = new FloorNavigation(floor);
  const spots = Object.hasOwn(floor.anchors, area.name) ? floor.anchors[area.name] : [];
  const grid = spots.length ? roomSpotGrid(plan, floor, items, area.name) : undefined;
  return (ghost: Item) => {
    const problem = blockedBy(ghost, items, item);
    if (problem) return problem;
    // Moving a boundary does not move walls or furnishings. Check the
    // translated positions, not the currently valid old ones.
    for (const spot of spots) {
      const at = moved(spot, ghost.x - item.x, ghost.y - item.y);
      if (!contains(ghost, at) || !nav.canStand(at.x, at.y)) {
        return "Keep every named spot on a reachable tile inside " + area.name + ".";
      }
      const occupied = grid!.conflict({ ...at, w: 1, h: 1 });
      if (occupied) return occupied;
    }
    return !spots.length && !hasReachableTile(nav, ghost) ? "Keep a reachable tile in " + area.name + "." : null;
  };
}

function currentItem(items: Item[], item: Item) {
  const key = itemKey(item);
  return items.find(current => current.floor === item.floor && itemKey(current) === key && same(current, item));
}

function checkedMove(plan: BuildingJSON, item: Item, items: Item[]):
  ((target: TilePos) => { problem: string | null; next?: Floor }) | null {
  switch (item.layer) {
    case "wall": return wallMove(plan, item, items);
    case "portal": return portalMove(plan, item, items);
    case "spawn":
    case "collision": return pointMove(plan, item, items);
    case "anchor": {
      const { floor, room, index } = item;
      const area = floor.areas.find(a => a.name === room);
      if (!area) return () => ({ problem: "Select a spot in an existing area." });
      const check = roomSpotCheck(plan, floor, items, area, item);
      return ({ x, y }: TilePos) => {
        const problem = check({ x, y });
        if (problem) return { problem };
        const spots = floor.anchors[area.name].slice();
        spots[index] = { x, y };
        return { problem: null, next: { ...floor, anchors: { ...floor.anchors, [area.name]: spots } } };
      };
    }
    default: return null;
  }
}

/** Reuse occupancy while dragging. Rebuild the same checks at commit against
 * the current document, including any changed inbound links on other floors. */
export function moveCheck(plan: BuildingJSON, item: Item, items: Item[]) {
  const original = currentItem(items, item);
  if (!original || !plan.floors.includes(original.floor)) return () => "Select this item again.";
  item = original;
  if (item.layer === "area") {
    const check = areaMove(plan, item, items);
    return (ghost: Item) => same(item, ghost) ? null : check(ghost);
  }
  const check = checkedMove(plan, item, items);
  if (check) return (ghost: Item) => same(item, ghost) ? null : check(ghost).problem;
  const piece = item.layer === "furniture" ? item.floor.furniture[item.index] : undefined;
  if (!piece || !isLooseKind(piece.kind)) return (ghost: Item) => blockedBy(ghost, items, item);
  const fit = new FurnitureFit(plan, item.floor, items, piece, item);
  return (ghost: Item) => same(item, ghost) ? null :
    fit.propose([{ ...piece, x: ghost.x, y: ghost.y }]).problem;
}

/** A move changes only the selected records. Deleting a logical area also
 * removes its own named spots, leaving the physical furnishings in place. */
export function editItem(plan: BuildingJSON, item: Item, target: TilePos | null): BuildingJSON {
  const { floor } = item;
  if (!plan.floors.includes(floor)) throw new Error("Select this item again.");
  const all = itemsFor(floor, plan);
  const original = currentItem(all, item);
  if (!original) throw new Error("Select this item again.");
  item = original;
  const { index, layer, artwork } = item;
  if (target && same(item, target)) return plan;
  if (!target && layer === "spawn") throw new Error("Move the arrival point instead.");
  if (target) {
    const check = checkedMove(plan, item, all);
    if (check) {
      const result = check(target);
      if (result.problem || !result.next) throw new Error(result.problem ?? "Choose a clear tile.");
      return replaceFloor(plan, floor, result.next);
    }
    if (layer === "furniture" && isLooseKind(floor.furniture[index].kind)) {
      const part = { ...floor.furniture[index], x: target.x, y: target.y };
      const fit = new FurnitureFit(plan, floor, all, part, original).propose([part]);
      if (!fit.next) throw new Error(fit.problem!);
      return replaceFloor(plan, floor, fit.next);
    }
    const ghost = shifted(item, target);
    const problem = layer === "area" ? areaMove(plan, item, all)(ghost) : blockedBy(ghost, all, item);
    if (problem) throw new Error(problem);
    if (layer === "desk") {
      const grid = new PlacementGrid(plan, floor, all, item);
      const { seat, ...body } = shifted(item, target);
      const occupied = grid.conflict(body) || grid.conflict({ ...seat!, w: 1, h: 1 });
      if (occupied) throw new Error(occupied);
    }
  }
  const dx = target ? target.x - item.x : 0, dy = target ? target.y - item.y : 0;
  function edit<T extends TilePos>(list: T[], indices = [index]): T[] {
    if (!target) return list.filter((_, i) => !indices.includes(i));
    const result = list.slice();
    for (const i of indices) result[i] = moved(list[i], dx, dy);
    return result;
  }
  const next = { ...floor };
  if (artwork.length) next.furniture = edit(floor.furniture, artwork);
  switch (layer) {
    case "desk":
      next.desks = edit(floor.desks);
      if (target) {
        next.desks[index].seatX += dx;
        next.desks[index].seatY += dy;
      }
      break;
    case "wall": next.walls = edit(floor.walls); break;
    case "collision": next.collisionOnly = edit(floor.collisionOnly!); break;
    case "spawn": next.spawn = moved(floor.spawn, dx, dy); break;
    case "portal": next.portals = edit(floor.portals); break;
    case "anchor":
      next.anchors = { ...floor.anchors, [item.room!]: edit(floor.anchors[item.room!]) };
      break;
    case "area": {
      next.areas = edit(floor.areas);
      const name = floor.areas[index].name;
      if (Object.hasOwn(floor.anchors, name)) {
        next.anchors = { ...floor.anchors };
        if (target) next.anchors[name] = floor.anchors[name].map(p => moved(p, dx, dy));
        else delete next.anchors[name];
      }
      break;
    }
  }
  // A walkable logical item can own solid artwork in a repairable draft.
  // Rebuild from the remaining footprints and share every unchanged row.
  const result = withCollision(next);
  if (layer === "desk" && target) {
    const nav = new FloorNavigation(result);
    const desk = result.desks[index];
    if (!nav.canStand(desk.seatX, desk.seatY)) throw new Error("Leave a path to this seat.");
    const conflict = new FloorAccess(plan, floor, index).conflict(nav, "Moving the desk");
    if (conflict) throw new Error(conflict);
  }
  return replaceFloor(plan, floor, result);
}
