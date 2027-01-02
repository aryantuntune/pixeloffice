import {
  entryFloor, FloorNavigation, LAYOUT_LIMITS, type BuildingJSON, type Floor, type TilePos,
} from "@pixeloffice/shared";
import { replaceFloor, withCollision } from "./document";
import { itemsFor } from "./items";
import { FloorAccess, linksTo } from "./placement";
export { linksTo, type FloorLink } from "./placement";

export interface FloorDetails {
  name: string;
  width: number;
  height: number;
}

export function orderedFloors(plan: BuildingJSON): Floor[] {
  return [...plan.floors].sort((a, b) => a.index - b.index);
}

function checkBudget(plan: BuildingJSON, width: number, height: number, replacing?: Floor): void {
  checkSize(width, height);
  const used = plan.floors.reduce((n, f) => f === replacing ? n : n + f.width * f.height, 0);
  if (used + width * height > LAYOUT_LIMITS.tiles) {
    throw new Error(`The office can contain up to ${LAYOUT_LIMITS.tiles} tiles across all floors.`);
  }
}

function checkSize(width: number, height: number): void {
  const { side } = LAYOUT_LIMITS;
  if ([width, height].some(n => !Number.isInteger(n) || n < 1 || n > side)) {
    throw new Error(`Choose whole dimensions between 1 and ${side} tiles.`);
  }
}

function emptyFloor(id: string, index: number, { name, width, height }: FloorDetails): Floor {
  checkSize(width, height);
  return {
    id, name, index, width, height,
    solid: Array.from({ length: height }, () => Array<boolean>(width).fill(false)),
    spawn: { x: Math.floor(width / 2), y: Math.floor(height / 2) },
    desks: [], areas: [], walls: [], portals: [], furniture: [], anchors: {},
  };
}

export function blankOffice(id: string, name: string, floor: FloorDetails): BuildingJSON {
  const first = emptyFloor("ground", 0, floor);
  return { id, name, schemaVersion: 1, entryFloorId: first.id, arrivalPolicy: "desk-first", floors: [first] };
}

export function officeSettings(
  plan: BuildingJSON, name: string, entrance: string, policy: NonNullable<BuildingJSON["arrivalPolicy"]>,
): BuildingJSON {
  if (!plan.floors.some(f => f.id === entrance)) throw new Error("Choose an existing entrance floor.");
  if (name === plan.name && entrance === entryFloor(plan)?.id && policy === (plan.arrivalPolicy ?? "desk-first")) {
    return plan;
  }
  return { ...plan, name, entryFloorId: entrance, arrivalPolicy: policy };
}

/** A structural edit must not change implicit arrival on an older plan. */
function restack(plan: BuildingJSON, floors: Floor[]): BuildingJSON {
  const next = { ...plan, floors };
  const entrance = entryFloor(plan);
  if (entrance && entryFloor(next)?.id !== entrance.id) next.entryFloorId = entrance.id;
  return next;
}

export function addFloor(plan: BuildingJSON, id: string, details: FloorDetails, copy?: Floor): BuildingJSON {
  if (plan.floors.length >= LAYOUT_LIMITS.floors) throw new Error("This office has reached its floor limit.");
  if (plan.floors.some(f => f.id === id)) throw new Error("This floor ID is already in use.");
  checkBudget(plan, details.width, details.height);
  const index = Math.max(...plan.floors.map(f => f.index)) + 1;
  if (!Number.isSafeInteger(index)) throw new Error("The top floor has the largest supported floor number.");
  if (copy && (!plan.floors.includes(copy) || copy.width !== details.width || copy.height !== details.height)) {
    throw new Error("Choose the floor to copy again.");
  }
  // Immutable object records can be shared. Connections still point at the
  // original destinations. No other floor gains an implicit return link.
  const floor = copy ? { ...copy, id, index, name: details.name } : emptyFloor(id, index, details);
  return restack(plan, [...plan.floors, floor]);
}

export function clippedItems(plan: BuildingJSON, floor: Floor, width: number, height: number): string[] {
  if (width >= floor.width && height >= floor.height) return [];
  const clipped: string[] = [];
  const outside = (p: TilePos) => p.x >= width || p.y >= height;
  const record = (name: string, p: TilePos) => clipped.push(`${name} at ${p.x}, ${p.y}`);
  for (const item of itemsFor(floor)) {
    if (item.x + item.w > width || item.y + item.h > height) record(item.label, item);
    else if (item.seat && outside(item.seat)) record(item.label + " seat", item.seat);
  }
  for (const { from, portal } of linksTo(plan, floor)) {
    // A draft may already have a missing destination. Only count the
    // columns and rows removed by this edit, independently on each axis.
    const { toX: x, toY: y } = portal;
    const lost: string[] = [];
    if (width <= x && x < floor.width) lost.push("column " + x);
    if (height <= y && y < floor.height) lost.push("row " + y);
    if (lost.length) clipped.push(`Landing from ${from.name} at ${x}, ${y} (would lose ${lost.join(" and ")})`);
  }
  return clipped;
}

/** The size preview and the actual edit use the same bounded proposal.
 * An empty strip may be the only path around a wall or portal. Preserve
 * previously reachable dependencies, not the validity of unrelated drafts. */
export function proposeFloorSize(plan: BuildingJSON, floor: Floor, width: number, height: number): Floor {
  if (!plan.floors.includes(floor)) throw new Error("Choose this floor again.");
  checkBudget(plan, width, height, floor);
  if (width === floor.width && height === floor.height) return floor;
  const clipped = clippedItems(plan, floor, width, height);
  if (clipped.length) {
    const extra = clipped.length > 3 ? " and " + (clipped.length - 3) + " more" : "";
    throw new Error("Move these before shrinking this floor. " + clipped.slice(0, 3).join(" · ") + extra + ".");
  }
  const next = withCollision({ ...floor, width, height });
  if (width < floor.width || height < floor.height) {
    const problem = new FloorAccess(plan, floor).conflict(new FloorNavigation(next), "Shrinking this floor");
    if (problem) throw new Error(problem);
  }
  return next;
}

export function updateFloor(
  plan: BuildingJSON, floor: Floor, { name, width, height }: FloorDetails, position: number,
): BuildingJSON {
  if (!Number.isInteger(position) || position < 0 || position >= plan.floors.length) {
    throw new Error("Choose an existing position in the stack.");
  }
  const order = orderedFloors(plan);
  const current = order.indexOf(floor);
  if (current < 0) throw new Error("Choose this floor again.");
  let updated = proposeFloorSize(plan, floor, width, height);
  if (name !== floor.name) updated = { ...updated, name };
  if (position === current) return replaceFloor(plan, floor, updated);
  const slots = order.map(f => f.index);
  const distinct = new Set(slots).size === slots.length;
  order.splice(current, 1);
  order.splice(position, 0, updated);
  // Preserve existing floor numbers (including basement levels and gaps).
  const numbered = order.map((f, i) => {
    const index = distinct ? slots[i] : i;
    return f.index === index ? f : { ...f, index };
  });
  return restack(plan, numbered);
}

export function removeFloor(plan: BuildingJSON, floor: Floor): BuildingJSON {
  if (!plan.floors.includes(floor)) throw new Error("Choose this floor again.");
  if (plan.floors.length === 1) throw new Error("Keep at least one floor.");
  if (entryFloor(plan) === floor) throw new Error("Choose a different entrance in Office settings first.");
  const incoming = linksTo(plan, floor).filter(link => link.from !== floor);
  if (incoming.length) throw new Error("Remove incoming links first, including the one from " + incoming[0].from.name + ".");
  return restack(plan, plan.floors.filter(f => f !== floor));
}
