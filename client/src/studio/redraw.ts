import { TILE, type Floor } from "@pixeloffice/shared";
import type { FurniturePiece } from "../game/furniture-plan";
import { plannedBoardTables } from "../game/board-tables";

// Clipping is for local edits. Large changes take the normal full paint path.
const MAX_PATCH_TILES = 256;

/** The base bitmap contains floor materials, walls and furniture. All other
 * metadata (including seats and collision) is rendered in the live overlay.
 * Undefined requests a full draw. An empty set preserves the entire base. */
export function changedTiles(before: Floor, after: Floor): ReadonlySet<number> | undefined {
  if (before.id !== after.id || before.width !== after.width || before.height !== after.height ||
      before.areas !== after.areas || before.furniture.length !== after.furniture.length ||
      before.walls.length !== after.walls.length) return;

  const tiles = new Set<number>();
  const add = (x: number, y: number, w = 1, h = 1) => {
    for (let row = y; row < y + h; row++) {
      for (let col = x; col < x + w; col++) {
        tiles.add(row * after.width + col);
        if (tiles.size > MAX_PATCH_TILES) return false;
      }
    }
    return true;
  };

  if (before.furniture !== after.furniture) {
    for (let i = 0; i < after.furniture.length; i++) {
      const a = before.furniture[i], b = after.furniture[i];
      if (a === b) continue;
      // Changing the mix of sizes can change which art variants fit the
      // shared budget, even for distant objects. Counters can change the
      // draw order of a coffee machine extending outside their footprint.
      if (a.kind !== b.kind || a.w !== b.w || a.h !== b.h) return;
      if (a.x === b.x && a.y === b.y) continue;
      if (a.kind === "counter" || !add(a.x, a.y, a.w, a.h) || !add(b.x, b.y, b.w, b.h)) return;
    }
  }
  if (before.walls !== after.walls) {
    for (let i = 0; i < after.walls.length; i++) {
      const a = before.walls[i], b = after.walls[i];
      if (a.x === b.x && a.y === b.y) continue;
      if (!add(a.x, a.y) || !add(b.x, b.y)) return;
    }
  }
  // A change in navigation can switch the artwork of a stationary table,
  // including when the changed wall or portal is far from the table itself.
  const previous = plannedBoardTables(before), next = plannedBoardTables(after);
  if (previous.size || next.size) {
    for (const [i, item] of after.furniture.entries()) {
      if (previous.has(before.furniture[i]) !== next.has(item) && !add(item.x, item.y)) return;
    }
  }
  return tiles;
}

/** Include stationary objects above or below a changed tile. Artwork and
 * fallback backing are both contained by the world-pixel footprint. */
export function touchesTiles({ footprint }: FurniturePiece, tiles: ReadonlySet<number>, width: number) {
  const { x, y, w, h } = footprint;
  for (let row = y / TILE; row < (y + h) / TILE; row++) {
    for (let col = x / TILE; col < (x + w) / TILE; col++) {
      if (tiles.has(row * width + col)) return true;
    }
  }
  return false;
}
