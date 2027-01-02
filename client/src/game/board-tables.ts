import {
  FloorInteractions, gameStation, playableStation, type Floor, type Furniture,
} from "@pixeloffice/shared";
import type { DisplayFloor } from "../floor-display";

type BoardFloor = DisplayFloor & Pick<Floor, "collisionOnly">;

/** Only a supported table with an effective approach can show the empty
 * grid. A solid overlap in a draft makes that placement ambiguous. */
export function boardTables(floor: BoardFloor, placedGames: boolean, index: FloorInteractions): ReadonlySet<Furniture> {
  const tables = new Set<Furniture>();
  if (!floor.id || !floor.portals || !floor.furniture.some(item => item.kind === "chess-table")) return tables;
  const { width, height } = floor;
  const occupied = new Uint16Array(width * height);
  for (const { x, y } of [...floor.walls, ...floor.portals, ...(floor.collisionOnly ?? [])]) {
    occupied[y * width + x]++;
  }
  // Desk records reserve two tiles even when a draft lacks the matching body.
  for (const { x, y } of floor.desks) {
    occupied[y * width + x]++;
    if (x + 1 < width) occupied[y * width + x + 1]++;
  }
  for (const item of floor.furniture) {
    if (!item.solid) continue;
    for (let row = item.y; row < item.y + item.h; row++) {
      for (let col = item.x; col < item.x + item.w; col++) occupied[row * width + col]++;
    }
  }
  for (const item of floor.furniture) {
    if (item.kind !== "chess-table" || item.w !== 1 || item.h !== 1 ||
        !floor.solid[item.y]?.[item.x] || occupied[item.y * width + item.x] !== 1) continue;
    const station = gameStation(floor.id, item);
    if (station && playableStation(station, placedGames) && index.accessible(station)) tables.add(item);
  }
  return tables;
}

// Studio uses immutable floor revisions. The patch calculation and the
// subsequent paint can share the decision without retaining old documents.
const planned = new WeakMap<Floor, ReadonlySet<Furniture>>();
export function plannedBoardTables(floor: Floor): ReadonlySet<Furniture> {
  const current = planned.get(floor);
  if (current) return current;
  let tables: ReadonlySet<Furniture> = new Set();
  if (floor.furniture.some(item => item.kind === "chess-table")) {
    // Drafts can contain duplicate station IDs while being repaired. The
    // interaction index requires unique IDs, so use generic art in that case.
    const ids = new Set<string>();
    for (const item of floor.furniture) {
      const station = gameStation(floor.id, item);
      if (!station) continue;
      if (ids.has(station.id)) return tables;
      ids.add(station.id);
    }
    tables = boardTables(floor, true, new FloorInteractions(floor));
  }
  planned.set(floor, tables);
  return tables;
}
