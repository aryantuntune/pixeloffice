import { TILE, type Floor } from "@pixeloffice/shared";
import type { FloorChange } from "./comparison";
import type { Box } from "./items";
import { renderFloor, type Sprite } from "./surface";

type Side = "live" | "draft";

/** Paint each changed cell once even where several layers overlap. A row
 * of interval endpoints bounds work on unfinished drafts with large rooms. */
export function changedTiles(change: FloorChange, side: Side) {
  const floor = change[side]!;
  const width = floor.width;
  const marks = new Int32Array((width + 1) * floor.height);
  function mark(box: Box) {
    for (let y = box.y; y < box.y + box.h; y++) {
      const start = y * (width + 1) + box.x;
      marks[start]++;
      marks[start + box.w]--;
    }
  }
  for (const layer of change.layers) {
    for (const placement of side === "live" ? layer.removed : layer.added) {
      for (const box of placement.boxes) mark(box);
    }
    // Retained objects may change drawing or lookup priority with no change
    // to their geometry. Mark their union on both pictures.
    for (const order of layer.orderChanges ?? []) {
      for (const box of order[side].boxes) mark(box);
    }
  }
  if (change.live && change.draft && (change.live.spawn.x !== change.draft.spawn.x ||
      change.live.spawn.y !== change.draft.spawn.y)) mark({ ...floor.spawn, w: 1, h: 1 });
  const result = new Uint8Array(width * floor.height);
  let count = 0;
  for (let y = 0; y < floor.height; y++) {
    let depth = 0;
    for (let x = 0; x < width; x++) {
      depth += marks[y * (width + 1) + x];
      if (depth) { result[y * width + x] = 1; count++; }
    }
  }
  return { mask: result, count };
}

function paintOutline(ctx: CanvasRenderingContext2D, floor: Floor, t: number, side: Side, mask: Uint8Array) {
  const edge = Math.max(1, Math.floor(t / 10));
  const colour = side === "live" ? "#ff7751" : "#23e0af";
  const has = (x: number, y: number) => x >= 0 && x < floor.width && !!mask[y * floor.width + x];
  for (let y = 0; y < floor.height; y++) for (let x = 0; x < floor.width; x++) {
    if (!has(x, y)) continue;
    const left = x * t, top = y * t;
    ctx.fillStyle = colour + "66";
    ctx.fillRect(left, top, t, t);
    ctx.fillStyle = colour;
    if (!has(x - 1, y)) ctx.fillRect(left, top, edge, t);
    if (!has(x + 1, y)) ctx.fillRect(left + t - edge, top, edge, t);
    if (!has(x, y - 1)) ctx.fillRect(left, top, t, edge);
    if (!has(x, y + 1)) ctx.fillRect(left, top + t - edge, t, edge);
  }
}

/** Both images use the same origin and tile size, even after a resize. */
export function drawComparison(canvas: HTMLCanvasElement, change: FloorChange, side: Side, sprite: Sprite) {
  const floor = change[side]!;
  const width = Math.max(change.live?.width ?? 0, change.draft?.width ?? 0);
  const height = Math.max(change.live?.height ?? 0, change.draft?.height ?? 0);
  const t = Math.min(TILE, Math.floor(768 / Math.max(width, height)));
  canvas.width = width * t;
  canvas.height = height * t;
  const base = document.createElement("canvas");
  try {
    // Rasterize directly at the shared tile size instead of scaling down a
    // differently sized source bitmap when only one floor has grown.
    if (!renderFloor(base, floor, sprite, t * Math.max(floor.width, floor.height))) return false;
    const ctx = canvas.getContext("2d");
    if (!ctx || ctx.isContextLost?.()) return false;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(base, 0, 0, floor.width * t, floor.height * t);
    if (change.live && change.draft) {
      const { mask } = changedTiles(change, side);
      paintOutline(ctx, floor, t, side, mask);
    }
    return !ctx.isContextLost?.();
  } catch {
    // A local drawing failure must not hide the other floor or the text diff.
    return false;
  } finally {
    base.width = 0;
  }
}
