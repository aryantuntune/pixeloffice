import {
  DEPARTMENTS, EVENT_AREA, LAYOUT_LIMITS, type AreaType, type Department, type Furniture, type TilePos,
} from "@pixeloffice/shared";
import type { Box } from "./items";

interface Preset {
  label: string;
  type: AreaType;
  w: number;
  h: number;
  door: DoorSide;
}

export const DOORS = { bottom: "Bottom", top: "Top", left: "Left", right: "Right", open: "No walls" };
export type DoorSide = keyof typeof DOORS;
export const ROOMS = {
  meeting: { label: "Meeting room", type: "MEETING_ROOM", w: 9, h: 8, door: "bottom" },
  cabin: { label: "Cabin", type: "MEETING_ROOM", w: 6, h: 7, door: "bottom" },
  focus: { label: "Focus room", type: "MEETING_ROOM", w: 5, h: 6, door: "bottom" },
  team: { label: "Team area", type: "DEPARTMENT", w: 7, h: 6, door: "open" },
  reception: { label: EVENT_AREA.TOWN_HALL, type: "RECEPTION", w: 8, h: 5, door: "open" },
  coffee: { label: EVENT_AREA.COFFEE_BREAK, type: "COFFEE", w: 7, h: 5, door: "open" },
  canteen: { label: "Canteen", type: "COFFEE", w: 9, h: 7, door: "open" },
  lounge: { label: EVENT_AREA.TEAM_GATHERING, type: "LOUNGE", w: 7, h: 6, door: "open" },
} as const satisfies Record<string, Preset>;
export type RoomKind = keyof typeof ROOMS;

export interface RoomDetails {
  name: string;
  w: number;
  h: number;
}
export interface RoomOptions extends RoomDetails {
  kind: RoomKind;
  department: Department;
  furnished: boolean;
  door: DoorSide;
  offset?: number;
}
export interface RoomLayout {
  walls: TilePos[];
  artwork: Furniture[];
  spots: TilePos[];
  interior: Box;
  passage?: { door: TilePos; outside: TilePos; inside: TilePos };
}

export function checkDimensions({ w, h }: RoomDetails) {
  const { side } = LAYOUT_LIMITS;
  if ([w, h].some(n => !Number.isInteger(n) || n < 1 || n > side)) {
    throw new Error(`Choose a width and height from 1 to ${side} whole tiles.`);
  }
}

/** Author once in local tiles. The small sample, plan overlay and committed edit
 * use the same artwork, wall gap and ordered standing points. */
export function roomLayout(options: RoomOptions): RoomLayout {
  checkDimensions(options);
  const { kind, door, w, h, department } = options;
  if (!Object.hasOwn(ROOMS, kind) || !Object.hasOwn(DOORS, door) ||
      (kind === "team" && !DEPARTMENTS.includes(department))) throw new Error("Choose a room, team and doorway.");
  const margin = door === "open" ? 0 : 1;
  const interior = { x: margin, y: margin, w: w - 2 * margin, h: h - 2 * margin };
  const layout: RoomLayout = { interior, walls: [], artwork: [], spots: [] };
  if (door !== "open") {
    if (w < 3 || h < 3) throw new Error("Walls need at least 3 × 3 tiles. Choose No walls for a smaller area.");
    const horizontal = door === "top" || door === "bottom";
    const length = horizontal ? w : h;
    const offset = options.offset ?? Math.floor(length / 2);
    if (!Number.isInteger(offset) || offset < 1 || offset > length - 2) {
      throw new Error(`Choose a door position from 1 to ${length - 2}, or leave it blank to center it.`);
    }
    const x = horizontal ? offset : door === "left" ? 0 : w - 1;
    const y = horizontal ? (door === "top" ? 0 : h - 1) : offset;
    const dx = horizontal ? 0 : door === "left" ? -1 : 1;
    const dy = horizontal ? (door === "top" ? -1 : 1) : 0;
    layout.passage = { door: { x, y }, outside: { x: x + dx, y: y + dy }, inside: { x: x - dx, y: y - dy } };
    function wall(i: number, j: number) {
      if (x !== i || y !== j) layout.walls.push({ x: i, y: j });
    }
    for (let i = 0; i < w; i++) { wall(i, 0); wall(i, h - 1); }
    for (let j = 1; j < h - 1; j++) { wall(0, j); wall(w - 1, j); }
  }
  if (!options.furnished) return layout;

  // Leave a clear aisle on all four sides, including for off-center doors.
  function center(width: number, height: number) {
    const edge = 2 + 2 * margin;
    if (w < width + edge || h < height + edge) {
      throw new Error(`This setup needs ${width + edge} × ${height + edge} tiles. Enlarge it or start empty.`);
    }
    return { x: Math.floor((w - width) / 2), y: Math.floor((h - height) / 2) };
  }
  function add(kind: Furniture["kind"], x: number, y: number, w = 1, h = 1) {
    layout.artwork.push({ kind, x, y, w, h, solid: kind !== "chair" && kind !== "beanbag" });
  }
  function seat(x: number, y: number, style: "chair" | "beanbag" = "chair") {
    add(style, x, y);
    if (kind !== "team") layout.spots.push({ x, y });
  }
  if (kind === "meeting" || kind === "team") {
    const { x, y } = center(3, 4);
    add("table", x, y + 1, 3, 2);
    for (let i = 0; i < 3; i++) { seat(x + i, y); seat(x + i, y + 3); }
  } else if (kind === "cabin") {
    const { x, y } = center(2, 3);
    add("table", x, y + 1, 2);
    seat(x, y);
    seat(x + 1, y + 2);
  } else if (kind === "focus") {
    const { x, y } = center(1, 2);
    add("bookshelf", x, y);
    seat(x, y + 1);
  } else if (kind === "canteen") {
    const { x, y } = center(7, 5);
    add("counter", x + 2, y, 3);
    add("coffee-machine", x + 3, y);
    // Keep the serving side clear and accessible, like the Coffee Area.
    for (let i = 0; i < 3; i++) layout.spots.push({ x: x + 2 + i, y: y + 1 });
    for (const left of [x, x + 4]) {
      add("table", left, y + 3, 3);
      for (const end of [left, left + 2]) {
        seat(end, y + 2);
        seat(end, y + 4);
      }
    }
  } else if (kind === "lounge") {
    const { x, y } = center(3, 3);
    add("sofa", x, y, 3);
    seat(x, y + 2, "beanbag");
    seat(x + 2, y + 2, "beanbag");
  } else {
    const width = kind === "reception" ? 4 : 3;
    const { x, y } = center(width, 2);
    if (kind === "reception") add("reception-desk", x, y, width);
    else {
      add("counter", x, y, width);
      add("coffee-machine", x + 1, y);
    }
    for (let i = 0; i < width; i++) layout.spots.push({ x: x + i, y: y + 1 });
  }
  return layout;
}
