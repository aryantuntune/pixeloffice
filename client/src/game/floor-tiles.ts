import type Phaser from "phaser";
import { DEPARTMENTS, TILE, type OfficeMap } from "@pixeloffice/shared";
import { DEPTH_FLOOR, FLOOR_VARIANTS } from "./constants";
import { floorTextureForArea, TEX } from "./textures";

// One existing 32px texture per tile ID. The global texture manager owns
// the art. Each map only owns its tile records, tilesets and display layer.
const styles = [
  TEX.hallwayFloor, TEX.receptionFloor, TEX.meetingFloor, TEX.coffeeFloor, TEX.loungeFloor,
  ...DEPARTMENTS.map(TEX.departmentFloor),
];
export const floorKeys: readonly string[] = styles.flatMap(key =>
  Array.from({ length: FLOOR_VARIANTS }, (_, i) => TEX.floorVariant(key, i)),
);
const firstId = new Map(styles.map((key, i) => [key, i * FLOOR_VARIANTS]));

/** Shared by the live floor, Studio raster and fallback renderer. */
export function floorTiles({ width, height, areas }: Pick<OfficeMap, "width" | "height" | "areas">): number[][] {
  const rows = Array.from({ length: height }, () => Array<number>(width).fill(0));
  // areaAt uses the first matching rectangle. Paint in reverse, including
  // areas that deliberately select the hallway style (ID zero).
  for (let i = areas.length - 1; i >= 0; i--) {
    const area = areas[i];
    const id = firstId.get(floorTextureForArea(area.type, area.department)) ?? 0;
    const left = Math.max(area.x, 0), right = Math.min(area.x + area.w, width);
    if (left >= right) continue;
    const bottom = Math.min(area.y + area.h, height);
    for (let y = Math.max(area.y, 0); y < bottom; y++) rows[y].fill(id, left, right);
  }
  for (let y = 0; y < height; y++) {
    const row = rows[y];
    for (let x = 0; x < width; x++) row[x] += (7 * x + 13 * y) % FLOOR_VARIANTS;
  }
  return rows;
}

/** Phaser culls against the zoom-adjusted world view. The map owns its
 * layer even if createLayer fails after adding it to the display list. */
export function createFloorLayer(scene: Phaser.Scene, data: number[][]): Phaser.Tilemaps.Tilemap | undefined {
  let map: Phaser.Tilemaps.Tilemap | undefined;
  try {
    map = scene.make.tilemap({ data, tileWidth: TILE, tileHeight: TILE });
    const sets: Phaser.Tilemaps.Tileset[] = [];
    for (const [id, key] of floorKeys.entries()) {
      const set = map.addTilesetImage(key, key, TILE, TILE, 0, 0, id);
      if (!set) throw new Error("Missing floor tileset");
      sets.push(set);
    }
    const layer = map.createLayer(0, sets, 0, 0);
    if (!layer) throw new Error("Missing floor layer");
    layer.setDepth(DEPTH_FLOOR).setCullPadding(1, 1);
    return map;
  } catch {
    map?.destroy();
    return undefined;
  }
}
