import type { TilePos } from "@pixeloffice/shared";

export type GuideBadgeShape = "square" | "plus" | "diamond";

/** Passive map annotation only; preserve the existing tile-relative center and backing. */
export function paintGuideBadge(
  c: CanvasRenderingContext2D, t: number, { x, y }: TilePos, color: string,
  size: number, shape: GuideBadgeShape = "square",
): void {
  const s = Math.max(3, Math.min(t * size, 14));
  const left = (x + .5) * t - s/2;
  const top = (y + .5) * t - s/2;
  c.fillStyle = "#15202a";
  c.fillRect(left - 1, top - 1, s + 2, s + 2);
  c.fillStyle = color;
  if (shape === "square") {
    c.fillRect(left, top, s, s);
    return;
  }
  if (shape === "diamond") {
    c.beginPath();
    c.moveTo(left + s / 2, top);
    c.lineTo(left + s, top + s / 2);
    c.lineTo(left + s / 2, top + s);
    c.lineTo(left, top + s / 2);
    c.closePath();
    c.fill();
    return;
  }
  // Equal arms form a plus within the same silhouette extent at every scale.
  // Fill once to avoid accumulating antialiasing where the arms intersect.
  const arm = s / 3, inner = left + arm, outer = left + 2 * arm;
  const upper = top + arm, lower = top + 2 * arm;
  c.beginPath();
  c.moveTo(inner, top);
  c.lineTo(outer, top);
  c.lineTo(outer, upper);
  c.lineTo(left + s, upper);
  c.lineTo(left + s, lower);
  c.lineTo(outer, lower);
  c.lineTo(outer, top + s);
  c.lineTo(inner, top + s);
  c.lineTo(inner, lower);
  c.lineTo(left, lower);
  c.lineTo(left, upper);
  c.lineTo(inner, upper);
  c.closePath();
  c.fill();
}
