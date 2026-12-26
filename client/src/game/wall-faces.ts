import type { OfficeMap } from "@pixeloffice/shared";
import { TEX } from "./textures";

/** Presentation only. Apply to *existing* wall tiles, never paint over a door
 * or invent a passage. One perimeter index per floor paint, not per frame. */
export function wallFinish(map: Pick<OfficeMap, "width" | "height" | "areas">) {
  const partitions = new Set<number>();
  for (const area of map.areas) {
    if (area.type !== "MEETING_ROOM") continue;
    const right = area.x + area.w - 1, bottom = area.y + area.h - 1;
    for (let x = area.x + 1; x < right; x++) {
      partitions.add(area.y * map.width + x);
      partitions.add(bottom * map.width + x);
    }
    for (let y = area.y + 1; y < bottom; y++) {
      partitions.add(y * map.width + area.x);
      partitions.add(y * map.width + right);
    }
  }
  return (x: number, y: number): string => {
    if (y === 0 && x > 1 && x < map.width - 2 && x * 7 % 3 === 0) return TEX.wallWindow;
    if (x > 0 && x < map.width - 1 && y > 0 && y < map.height - 1 && partitions.has(y * map.width + x)) return TEX.partition;
    return TEX.wall;
  };
}
