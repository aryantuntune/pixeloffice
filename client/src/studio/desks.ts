import {
  DEPARTMENTS, FloorNavigation, isDeskBody, LAYOUT_LIMITS, type BuildingJSON, type Department, type Desk,
  type Floor, type Furniture, type FurnitureKind, type TilePos,
} from "@pixeloffice/shared";
import { replaceFloor, withCollision } from "./document";
import { itemKey, itemsFor, type Item } from "./items";
import { FloorAccess, PlacementGrid, type Placement, type PlacementEdit, type PlacementPreview } from "./placement";

export const SEAT_POSITIONS = {
  belowLeft: { x: 0, y: 1, label: "Below left" },
  belowRight: { x: 1, y: 1, label: "Below right" },
  right: { x: 2, y: 0, label: "Right end" },
  aboveRight: { x: 1, y: -1, label: "Above right" },
  aboveLeft: { x: 0, y: -1, label: "Above left" },
  left: { x: -1, y: 0, label: "Left end" },
} as const;
type Seat = keyof typeof SEAT_POSITIONS;

export interface DeskOptions {
  department: Department;
  seat: Seat;
  count: number;
  axis: "across" | "down";
  gap: number;
}

const colors: Record<Department, [FurnitureKind, FurnitureKind]> = {
  Engineering: ["desk-engineering", "chair-engineering"],
  Product: ["desk-product", "chair-product"],
  Design: ["desk-design", "chair-design"],
  HR: ["desk-hr", "chair-hr"],
};

function seatOf(desk: Desk) {
  return (Object.keys(SEAT_POSITIONS) as Seat[]).find(key => {
    const delta = SEAT_POSITIONS[key];
    return desk.x + delta.x === desk.seatX && desk.y + delta.y === desk.seatY;
  });
}

export function deskDefaults(desk?: Desk): DeskOptions {
  return {
    department: desk?.department ?? DEPARTMENTS[0],
    seat: (desk && seatOf(desk)) ?? "belowLeft",
    count: 1, axis: "across", gap: 1,
  };
}

type TeamCounts = Record<Department, number>;
export interface SeatSummary {
  total: number;
  teams: TeamCounts | null;
}

function emptyCounts(): TeamCounts {
  return { Engineering: 0, Product: 0, Design: 0, HR: 0 };
}

/** Preserve the Inspector's physical count even when multiple records
 * claim the same furniture or seat and attribution would depend on order. */
function floorSeats(floor: Floor): SeatSummary {
  const nav = new FloorNavigation(floor);
  const bodies = new Map<number, { kind: FurnitureKind; repeated: boolean; claimed: boolean }>();
  for (const f of floor.furniture) {
    if (!isDeskBody(f.kind) || f.w !== 2 || f.h !== 1 || !f.solid) continue;
    const key = f.y * floor.width + f.x;
    // The last qualifying body at a coordinate determines eligibility.
    bodies.set(key, { kind: f.kind, repeated: bodies.has(key), claimed: false });
  }

  const used = new Set<number>();
  const teams = emptyCounts();
  let ambiguous = false;
  for (const desk of floor.desks) {
    if (!seatOf(desk) || !nav.canStand(desk.seatX, desk.seatY)) continue;
    const body = bodies.get(desk.y * floor.width + desk.x);
    if (!body || (body.kind !== "desk" && body.kind !== colors[desk.department][0])) continue;
    const seat = desk.seatY * floor.width + desk.seatX;
    if (body.repeated || body.claimed || used.has(seat)) ambiguous = true;
    if (body.claimed) continue;
    // The first valid claim consumes the body even if that seat was counted.
    body.claimed = true;
    if (used.has(seat)) continue;
    used.add(seat);
    teams[desk.department]++;
  }
  return { total: used.size, teams: ambiguous ? null : teams };
}

export function usableSeats(floor: Floor) {
  return floorSeats(floor).total;
}

/** Count each level independently, in the same order as the floor picker. */
export function deskPlan(floors: readonly Floor[]) {
  let total = 0;
  let teams: TeamCounts | null = emptyCounts();
  const rows = [];
  for (const floor of floors) {
    const seats = floorSeats(floor);
    total += seats.total;
    if (!seats.teams) teams = null;
    else if (teams) for (const team of DEPARTMENTS) teams[team] += seats.teams[team];
    rows.push({ index: floor.index, name: floor.name, ...seats });
  }
  return { total, teams, floors: rows };
}

export function deskFootprint(options: DeskOptions) {
  const { department, count, gap, seat, axis } = options;
  if (!DEPARTMENTS.includes(department) || !Object.hasOwn(SEAT_POSITIONS, seat)) {
    throw new Error("Choose a team and an adjacent seat.");
  }
  if (!Number.isInteger(count) || count < 1 || count > LAYOUT_LIMITS.side ||
      !Number.isInteger(gap) || gap < 0 || gap > LAYOUT_LIMITS.side || !["across", "down"].includes(axis)) {
    throw new Error("Use whole numbers for the desk count and spacing.");
  }
  const offset = SEAT_POSITIONS[seat];
  const w = offset.y ? 2 : 3, h = offset.y ? 2 : 1;
  const dx = axis === "across" ? w + gap : 0, dy = axis === "down" ? h + gap : 0;
  return {
    dx, dy, w, h,
    left: Math.min(offset.x, 0), top: Math.min(offset.y, 0),
    width: w + (count - 1) * dx, height: h + (count - 1) * dy,
  };
}

export function workstation(department: Department, seat: Seat, x: number, y: number) {
  const [body, chair] = colors[department];
  const delta = SEAT_POSITIONS[seat];
  const desk: Desk = { department, x, y, seatX: x + delta.x, seatY: y + delta.y };
  const furniture: Furniture[] = [
    { kind: body, x, y, w: 2, h: 1, solid: true },
    { kind: chair, x: desk.seatX, y: desk.seatY, w: 1, h: 1, solid: false },
  ];
  return { desk, furniture };
}

/** The origin is the left tile of the FIRST desk body. Pitch includes the
 * chair, even for a chair beyond the left or right end of the desk. */
export class DeskRow implements Placement {
  private readonly grid: PlacementGrid;
  private readonly access: FloorAccess;
  private readonly geometry: ReturnType<typeof deskFootprint>;
  readonly label: string;
  readonly start: TilePos;

  constructor(readonly plan: BuildingJSON, readonly floor: Floor, readonly options: DeskOptions) {
    this.options = { ...options };
    this.geometry = deskFootprint(options);
    if (this.geometry.width > floor.width || this.geometry.height > floor.height) {
      throw new Error("This row is larger than the floor. Try fewer desks or a smaller gap.");
    }
    this.label = options.count === 1 ? options.department + " desk" : options.count + " " + options.department + " desks";
    this.grid = new PlacementGrid(plan, floor, itemsFor(floor));
    this.access = new FloorAccess(plan, floor);
    // Center the initial outline just above or below the arrival marker.
    // This is a visual suggestion only, never a search or an automatic edit.
    const { width, height, left, top } = this.geometry;
    const x = Math.floor((floor.width - width) / 2) - left;
    const y = floor.spawn.y >= height ? floor.spawn.y - height : Math.min(floor.spawn.y + 1, floor.height - height);
    this.start = { x, y: y - top };
  }

  preview(point: TilePos): PlacementPreview { return this.propose(point).preview; }

  place(point: TilePos): PlacementEdit {
    const { preview, next } = this.propose(point);
    if (!next) throw new Error(preview.problem!);
    return {
      plan: replaceFloor(this.plan, this.floor, next),
      selection: itemKey({ layer: "desk", index: this.floor.desks.length }),
      message: "Added " + this.label + ". Undo removes the whole edit.",
    };
  }

  private propose({ x, y }: TilePos) {
    const { floor, options: { department, seat, count, gap } } = this;
    const { dx, dy, left, top, w, h } = this.geometry;
    const desks: Desk[] = [], artwork: Furniture[] = [];
    let problem: string | null = null;
    for (let i = 0; i < count; i++) {
      const px = x + i * dx, py = y + i * dy;
      const { desk, furniture } = workstation(department, seat, px, py);
      desks.push(desk);
      artwork.push(...furniture);
      const collision = this.grid.conflict(furniture[0]) || this.grid.conflict(furniture[1]);
      if (collision && !problem) problem = (count > 1 ? "Desk " + (i + 1) + ". " : "") + collision;
      if (gap && i > 0 && !problem) {
        const aisle = dx ? { x: px + left - gap, y: py + top, w: gap, h } :
          { x: px + left, y: py + top - gap, w, h: gap };
        const obstacle = this.grid.conflict(aisle);
        if (obstacle) problem = "Aisle blocked. " + obstacle;
      }
    }
    const preview: PlacementPreview = { boxes: artwork, artwork, problem };
    if (problem) return { preview };
    const next = withCollision({
      ...floor, desks: floor.desks.concat(desks), furniture: floor.furniture.concat(artwork),
    });
    const nav = new FloorNavigation(next);
    const isolated = desks.findIndex(d => !nav.canStand(d.seatX, d.seatY));
    preview.problem = isolated !== -1 ? "Leave a path to the seat at desk " + (isolated + 1) + "." :
      this.access.conflict(nav, "This row");
    return { preview, next: preview.problem ? undefined : next };
  }
}

/** Keep the source order and identity of all unrelated records. Generic
 * artwork stays generic when only changing the seat offset. */
export function adjustDesk(plan: BuildingJSON, item: Item, department: Department, seat: Seat): BuildingJSON {
  const { floor, index } = item;
  if (item.layer !== "desk" || !plan.floors.includes(floor)) throw new Error("Select this desk again.");
  if (!DEPARTMENTS.includes(department) || !Object.hasOwn(SEAT_POSITIONS, seat)) throw new Error("Choose a team and seat.");
  const prior = floor.desks[index];
  if (prior.department === department && seatOf(prior) === seat) return plan;
  const all = itemsFor(floor);
  const original = all.find(i => i.layer === "desk" && i.index === index)!;
  const body = original.artwork.find(i => isDeskBody(floor.furniture[i].kind));
  if (body === undefined) throw new Error("Check the body of this desk before changing it.");
  const chair = original.artwork.find(i => i !== body);
  const { desk, furniture: [base, spot] } = workstation(department, seat, prior.x, prior.y);
  const conflict = new PlacementGrid(plan, floor, all, original).conflict(spot);
  if (conflict) throw new Error(conflict);
  const desks = floor.desks.slice(), furniture = floor.furniture.slice();
  desks[index] = desk;
  if (prior.department !== department) furniture[body] = base;
  if (chair !== undefined) {
    furniture[chair] = prior.department === department ? { ...furniture[chair], x: spot.x, y: spot.y } : spot;
  }
  // Imported artwork can still be solid while a draft is being repaired.
  // Validate the actual candidate, including the chair's new position.
  const next = withCollision({ ...floor, desks, furniture });
  const nav = new FloorNavigation(next);
  if (!nav.canStand(spot.x, spot.y)) throw new Error("Choose a reachable seat.");
  const blocked = new FloorAccess(plan, floor, index).conflict(nav, "This edit");
  if (blocked) throw new Error(blocked);
  return replaceFloor(plan, floor, next);
}
