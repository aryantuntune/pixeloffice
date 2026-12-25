import {
  FloorNavigation, MAIN_OFFICE_FLOOR_ID, areaAt, floorById, type Area, type Building, type Department,
  type Floor, type Furniture, type FurnitureKind, type GameType, type TilePos,
} from "@pixeloffice/shared";
import type { ArrivalService } from "./arrival.service";
import type { OccupiedPoint } from "./layout-repository";

/** Present dependencies only. No session IDs, names, call contents or history. */
export interface LiveDependencies {
  people: readonly { position: OccupiedPoint; home?: OccupiedPoint }[];
  meetings: readonly { floorId: string; areaName: string }[];
  games: readonly GameType[];
  boards: readonly Department[];
}

/** Safe to return to the editor. Never include an occupant or their coordinates. */
export class LiveLayoutConflict extends Error {
  constructor(
    readonly reason: "POSITION" | "HOME" | "ROOM" | "MEETING" | "EVENT" | "GAME" | "BOARD" | "CALL",
    readonly floorId: string,
    readonly areaName?: string,
  ) { super("Layout is in use"); }
}

export function officeFloorId(building: Building): string {
  return (floorById(building, MAIN_OFFICE_FLOOR_ID) ??
    building.floors.find(f => f.index === 0) ?? building.floors[0]).id;
}

function sameBounds(a: Area, b: Area): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.type === b.type;
}

function hasSameArea(before: Floor, after: Floor | null, name: string): boolean {
  const a = before.areas.find(area => area.name === name);
  const b = after?.areas.find(area => area.name === name);
  if (!a || !b || !after || !sameBounds(a, b)) return false;
  // Slot numbers index into the ordered anchors. Optional areas need not have any.
  const oldSeats = Object.hasOwn(before.anchors, name) ? before.anchors[name] : [];
  const newSeats = Object.hasOwn(after.anchors, name) ? after.anchors[name] : [];
  return oldSeats.length === newSeats.length &&
    oldSeats.every((p, i) => p.x === newSeats[i].x && p.y === newSeats[i].y);
}

function meetingRoom(floor: Floor, at: TilePos): string | undefined {
  const area = areaAt(floor, at.x, at.y);
  return area?.type === "MEETING_ROOM" ? area.name : undefined;
}

const stations: Record<GameType, FurnitureKind> = {
  "ping-pong": "ping-pong-table",
  pool: "pool-table",
  "connect-four": "arcade-cabinet",
  "tic-tac-toe": "chess-table",
};

/** The one-tile interaction border includes corners. Visit only the
 * perimeter, even for large authored items. */
function border(item: Furniture, visit: (x: number, y: number) => boolean): boolean {
  const right = item.x + item.w, bottom = item.y + item.h;
  for (let x = item.x - 1; x <= right; x++) {
    if (visit(x, item.y - 1) || visit(x, bottom)) return true;
  }
  for (let y = item.y; y < bottom; y++) {
    if (visit(item.x - 1, y) || visit(right, y)) return true;
  }
  return false;
}

/** Index competing prompts once per relevant floor. A walkable pocket behind
 * a wall, a portal hint, or a different board taking priority is not access. */
function approaches(floor: Floor) {
  const nav = new FloorNavigation(floor);
  const blocked = new Map<number, Department | "portal">();
  const key = (x: number, y: number) => y * floor.width + x;
  const mark = (x: number, y: number, prompt: Department | "portal") => {
    if (nav.canStand(x, y) && !blocked.has(key(x, y))) blocked.set(key(x, y), prompt);
  };
  for (const { x, y } of floor.portals) {
    mark(x - 1, y, "portal");
    mark(x + 1, y, "portal");
    mark(x, y - 1, "portal");
    mark(x, y + 1, "portal");
  }
  for (const item of floor.furniture) {
    if (item.kind !== "whiteboard") continue;
    const board = areaAt(floor, item.x, item.y)?.department;
    if (board) border(item, (x, y) => { mark(x, y, board); return false; });
  }
  return (item: Furniture, board: Department | undefined) => border(item,
    (x, y) => nav.canStand(x, y) && blocked.get(key(x, y)) === board);
}

/** Shared game IDs and department boards have no unique station ID yet. Keep
 * every existing station for an active key, independent of furniture order. */
function protectStations(before: Building, after: Building, games: Set<GameType>, boards: Set<Department>) {
  if (!games.size && !boards.size) return;
  const kinds = new Set(Array.from(games, game => stations[game]));
  for (const floor of before.floors) {
    const next = floorById(after, floor.id);
    let previous: ReturnType<typeof approaches> | undefined;
    let candidate: ReturnType<typeof approaches> | undefined;
    const remaining = new Set(next?.furniture.map(item => {
      const dept = item.kind === "whiteboard" ? areaAt(next, item.x, item.y)?.department : "";
      return [item.kind, item.x, item.y, item.w, item.h, dept].join("/");
    }));
    for (const item of floor.furniture) {
      const board = item.kind === "whiteboard" ? areaAt(floor, item.x, item.y)?.department : undefined;
      if (!(board && boards.has(board)) && !kinds.has(item.kind)) continue;
      const key = [item.kind, item.x, item.y, item.w, item.h, board || ""].join("/");
      if (!next || !remaining.has(key)) throw new LiveLayoutConflict(board ? "BOARD" : "GAME", floor.id);
      // Preserve access where it exists. A legacy decorative duplicate that
      // never had an approach must not veto unrelated office edits.
      candidate ??= approaches(next);
      if (!candidate(item, board)) {
        previous ??= approaches(floor);
        if (previous(item, board)) throw new LiveLayoutConflict(board ? "BOARD" : "GAME", floor.id);
      }
    }
  }
}

/** Validate dependencies against the same immutable candidate as the repository.
 * The returned points are checked for walkability, portal exclusion and access
 * to the spawn component in a single pass per occupied floor by the repository. */
export function liveDependencies(
  before: Building, after: Building, rooms: Iterable<LiveDependencies>,
  eventAreas: Iterable<string>, arrivals: ArrivalService,
  callAreas: Iterable<{ floorId: string; areaName: string }>,
): OccupiedPoint[] {
  const occupied: OccupiedPoint[] = [];
  const games = new Set<GameType>();
  const boards = new Set<Department>();
  for (const { floorId, areaName } of callAreas) {
    const old = floorById(before, floorId);
    if (!old || !hasSameArea(old, floorById(after, floorId), areaName)) {
      throw new LiveLayoutConflict("CALL", floorId, areaName);
    }
  }
  for (const name of new Set(eventAreas)) {
    const old = arrivals.areaFloor(before, name, officeFloorId(before));
    const next = arrivals.areaFloor(after, name, officeFloorId(after));
    if (!old) {
      if (next) throw new LiveLayoutConflict("EVENT", next.id, name);
      continue;
    }
    if (next?.id !== old.id || !hasSameArea(old, next, name)) {
      throw new LiveLayoutConflict("EVENT", old.id, name);
    }
  }
  for (const room of rooms) {
    for (const { position, home } of room.people) {
      const old = floorById(before, position.floorId);
      const next = floorById(after, position.floorId);
      if (!old || !next) throw new LiveLayoutConflict("POSITION", position.floorId);
      const previous = meetingRoom(old, position);
      const current = meetingRoom(next, position);
      // Avoid silently joining a room, leaving a live call or changing the
      // identities of the other people presented in the room call prompt.
      if (previous !== current || (previous && !hasSameArea(old, next, previous))) {
        throw new LiveLayoutConflict("ROOM", old.id, previous ?? current);
      }
      occupied.push({ ...position });
      if (home) {
        const from = floorById(before, home.floorId);
        const to = floorById(after, home.floorId);
        const desk = from?.desks.find(d => d.seatX === home.x && d.seatY === home.y);
        if (!from || !to || (desk && !to.desks.some(d =>
          d.seatX === home.x && d.seatY === home.y && d.x === desk.x && d.y === desk.y &&
          d.department === desk.department))) {
          throw new LiveLayoutConflict("HOME", home.floorId);
        }
        occupied.push({ ...home });
      }
    }
    // A person may have walked away from a meeting while retaining its slot.
    for (const { floorId, areaName } of room.meetings) {
      const old = floorById(before, floorId);
      if (!old || !hasSameArea(old, floorById(after, floorId), areaName)) {
        throw new LiveLayoutConflict("MEETING", floorId, areaName);
      }
    }
    for (const game of room.games) games.add(game);
    for (const board of room.boards) boards.add(board);
  }
  protectStations(before, after, games, boards);
  return occupied;
}
