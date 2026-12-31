import { isWalkable, TILE, type OfficeMap, type Portal } from "@pixeloffice/shared";
import type { FurniturePiece } from "./furniture-plan";

/** Build once from the installed floor. Ground art can sit under a chair.
 * A second object anywhere over its footprint makes that tile ambiguous. */
export function chairTiles(map: OfficeMap, portals: readonly Portal[], pieces: readonly FurniturePiece[]) {
  const chairs = new Set<number>();
  const covered = new Set<number>();
  for (const { footprint, ground, chair } of pieces) {
    if (ground) continue;
    const x = footprint.x / TILE, y = footprint.y / TILE;
    const right = x + footprint.w / TILE, bottom = y + footprint.h / TILE;
    for (let row = y; row < bottom; row++) {
      for (let col = x; col < right; col++) {
        const tile = row * map.width + col;
        if (covered.has(tile)) chairs.delete(tile);
        else if (chair && isWalkable(map, col, row)) chairs.add(tile);
        covered.add(tile);
      }
    }
  }
  for (const { x, y } of map.walls) chairs.delete(y * map.width + x);
  for (const { x, y } of portals) chairs.delete(y * map.width + x);
  return chairs;
}
