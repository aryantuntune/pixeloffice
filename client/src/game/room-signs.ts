import { TILE, type Area, type OfficeMap, type TilePos } from "@pixeloffice/shared";

const graphemes = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : undefined;

function characters(title: string): string[] {
  if (graphemes) return Array.from(graphemes.segment(title), part => part.segment);
  // Only split known standalone characters without Segmenter. Flags,
  // variation selectors, modifiers, combining marks and joiners stay intact.
  const simple = /^[ -~…\p{Unified_Ideograph}\p{Symbol}]*$/u.test(title) &&
    !/[\p{Regional_Indicator}\p{Emoji_Modifier}\p{Grapheme_Extend}]/u.test(title);
  return simple ? Array.from(title) : [title];
}

/** Keep each visible character intact, including emoji and combining marks. */
export function signText(title: string, limit: number): string {
  if (title.length <= limit) return title;
  const letters = characters(title);
  return letters.length > limit ? letters.slice(0, limit - 1).join("") + "…" : title;
}

/** Phaser 3 draws each UTF-16 code unit separately when letter spacing is
 * nonzero. Let the canvas shape Unicode names as a single run. */
export function roomSign(area: Pick<Area, "name" | "w">) {
  const limit = Math.max(2, Math.floor((area.w * TILE - 10) / 8.5));
  const text = signText(area.name.toUpperCase(), limit);
  return { text, letterSpacing: /^[ -~…]+$/.test(text) ? 0.8 : 0 };
}

interface MeasuredSign {
  readonly text: string;
  readonly width: number;
  setText(value: string): void;
}

/** The first estimate keeps starter lettering consistent. If a fallback
 * font is wider, use the actual rendered width including spacing, padding
 * and the ellipsis. Update only this one sign during floor construction. */
export function fitSign(label: MeasuredSign, available: number): boolean {
  if (label.width <= available) return true;
  const units = characters(label.text);
  let low = 1, high = units.length - 1, best = "";
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    label.setText(units.slice(0, count).join("") + "…");
    if (label.width <= available) {
      best = label.text;
      low = count + 1;
    } else high = count - 1;
  }
  if (best && label.text !== best) label.setText(best);
  return best !== "";
}

/** Prefer a destination just below the pad, away from the name and badge
 * at the default horizontal landing. The planner also checks custom arrivals.
 * At a bottom edge, try above that name row. Use the same reserved cells
 * as room signs, so furnishings and other destinations always keep priority. */
export function portalSign(
  place: ReturnType<typeof signPlanner>, map: Pick<OfficeMap, "width" | "height">,
  pad: TilePos, label: MeasuredSign | number,
) {
  const x = Math.max(0, pad.x - 3), w = Math.min(map.width, pad.x + 4) - x;
  // A destination can use at most seven tiles, fewer at a map edge.
  // Prefer either row at full width. If both are obstructed, skip down
  // to the next smaller span. Failed placement never reserves a cell.
  let cells = w;
  while (cells > 0) {
    if (typeof label !== "number" && !fitSign(label, cells * TILE)) break;
    const width = typeof label === "number" ? label : label.width;
    for (const y of [pad.y + 1, pad.y - 2]) {
      if (y < 0 || y >= map.height) continue;
      const point = place({ x, y, w, h: 1 }, width);
      if (point) return point;
    }
    if (typeof label === "number") break;
    cells = Math.ceil(width / TILE) - 1;
  }
  return null;
}

/** Lay out static signs once per floor, never in the render loop. A sign may
 * mount on a wall, but not under furniture, on an elevator, or on another sign.
 * Dynamic people and their labels remain above signage at every depth. */
export function signPlanner(map: OfficeMap, portals: readonly TilePos[] = [], arrivals: readonly TilePos[] = []) {
  const taken = Array.from({ length: map.height }, () => new Uint8Array(map.width));
  for (const p of portals) if (taken[p.y]) taken[p.y][p.x] = 1;
  for (const { x, y } of arrivals) {
    if (!taken[y]) continue;
    taken[y][x] = 1;
    // The rider occupies the landing. The row immediately above contains
    // the centered name, "(you)" and badge. Six tiles on either side
    // allow a 24-character full-width name at 11px plus suffix and icon.
    taken[y - 1]?.fill(1, Math.max(0, x - 6), x + 7);
  }
  for (const item of map.furniture) {
    if (item.kind === "rug" || item.kind === "door-mat") continue;
    for (let y = item.y; y < item.y + item.h; y++)
      taken[y]?.fill(1, item.x, item.x + item.w);
  }
  return (area: Pick<Area, "x" | "y" | "w" | "h">, widthPx: number): { x: number; y: number } | null => {
    const cells = Math.max(1, Math.ceil(widthPx / TILE));
    if (cells > area.w) return null;
    const center = area.x + (area.w - cells) / 2;
    for (let y = area.y; y < area.y + area.h; y++) {
      // Find the nearest fully free span on the highest suitable row.
      let start = -1, distance = Infinity, consecutive = 0;
      for (let x = area.x; x < area.x + area.w; x++) {
        consecutive = taken[y][x] ? 0 : consecutive + 1;
        if (consecutive < cells) continue;
        const left = x - cells + 1, delta = Math.abs(left - center);
        if (delta < distance) { start = left; distance = delta; }
      }
      if (start >= 0) {
        taken[y].fill(1, start, start + cells);
        return { x: (start + cells / 2) * TILE, y: (y + .5) * TILE };
      }
    }
    // Entirely furnished or too small? Its full name remains in the HUD.
    return null;
  };
}
