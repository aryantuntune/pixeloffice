import { intersectRect, rectHeight, rectWidth, safePlayRect, type PlayRect } from "../office-viewport";

const shapes = [
  { name: "arrows", columns: 3, rows: 2, size: 50, gap: 6 },
  { name: "row", columns: 4, rows: 1, size: 44, gap: 4 },
] as const;

/** The lower left corner is anchored to the actual chat height and safe
 * insets. A short screen may have space for a single row. Never buy that
 * space by shrinking a button below 44px or covering another control. */
export function fitWalkPad(
  region: PlayRect, occupied: readonly PlayRect[], anchor: Pick<PlayRect, "left" | "bottom">,
) {
  // Prefer the arrow cluster with three full tiles across at maximum zoom.
  // In tighter gaps preserve as much walking room as possible.
  let fallback;
  for (const shape of shapes) {
    const { size, gap, columns, rows } = shape;
    const box = {
      left: anchor.left, bottom: anchor.bottom,
      right: anchor.left + size * columns + gap * (columns - 1),
      top: anchor.bottom - size * rows - gap * (rows - 1),
    };
    if (box.left < region.left || box.top < region.top || box.right > region.right || box.bottom > region.bottom ||
        occupied.some(r => intersectRect(r, box))) continue;
    const play = safePlayRect(region, [...occupied, box]);
    if (!play) continue;
    const span = Math.min(rectWidth(play), rectHeight(play));
    if (span < 128) continue;
    if (span >= 192) return { shape, box, play };
    if (!fallback || span > fallback.span) fallback = { shape, box, play, span };
  }
  return fallback ?? null;
}
