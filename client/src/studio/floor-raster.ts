import { TILE, type Floor } from "@pixeloffice/shared";
import { plannedBoardTables } from "../game/board-tables";
import { floorKeys, floorTiles } from "../game/floor-tiles";
import { wallFinish } from "../game/wall-faces";
import { paintFurnitureFrame } from "../game/furniture-art";
import { availablePiece, furniturePlan, type FurnitureFrame, type FurniturePiece } from "../game/furniture-plan";
import { touchesTiles } from "./redraw";

export type Sprite = (key: string) => HTMLCanvasElement | null;

export function makeArtwork(frame: Pick<FurnitureFrame, "kind" | "w" | "h" | "ticTacToe">) {
  const art = document.createElement("canvas");
  art.width = frame.w * TILE;
  art.height = frame.h * TILE;
  const context = art.getContext("2d");
  if (!context) throw new Error("No variant drawing context");
  paintFurnitureFrame(context, frame);
  return art;
}

/** One static bitmap, refreshed only for changed floor geometry. Cap at
 * 2048 per side so opening a large floor does not allocate a 4k canvas. */
export function renderFloor(canvas: HTMLCanvasElement, floor: Floor, sprite: Sprite, maxSide = 2048) {
  return raster(canvas, floor, sprite, maxSide);
}

export function raster(
  canvas: HTMLCanvasElement, floor: Floor, sprite: Sprite, maxSide: number, tiles?: ReadonlySet<number>,
): boolean {
  if (tiles?.size === 0) return true;
  const { width, height } = floor;
  const t = Math.min(TILE, Math.floor(maxSide / Math.max(width, height)));
  if (!tiles) {
    canvas.width = width * t;
    canvas.height = height * t;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.imageSmoothingEnabled = false;
  if (!tiles) return paintBase(ctx, floor, sprite, t);

  // Redraw the composite once within the union of old and new tile bounds.
  // Clipping avoids blending a translucent neighbor twice outside the patch.
  ctx.save();
  try {
    ctx.beginPath();
    for (const cell of tiles) ctx.rect(cell % width * t, Math.floor(cell / width) * t, t, t);
    ctx.clip();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return paintBase(ctx, floor, sprite, t, tiles);
  } finally {
    ctx.restore();
  }
}

function paintBase(
  ctx: CanvasRenderingContext2D, floor: Floor, sprite: Sprite, t: number, tiles?: ReadonlySet<number>,
): boolean {
  const { width } = floor;
  let complete = true;
  const images = new Map<string, HTMLCanvasElement>();
  function draw(key: string, x: number, y: number, w = 1, h = 1) {
    const image = images.get(key) ?? sprite(key);
    if (!image || image.width === 0 || image.height === 0) { complete = false; return; }
    images.set(key, image);
    ctx.drawImage(image, x * t, y * t, w * t, h * t);
  }
  const ground = floorTiles(floor);
  if (tiles) {
    for (const cell of tiles) {
      const x = cell % width, y = Math.floor(cell / width);
      draw(floorKeys[ground[y][x]], x, y);
    }
  } else {
    ground.forEach((row, y) => row.forEach((id, x) => draw(floorKeys[id], x, y)));
  }
  if (!images.size) return false;
  const plan = furniturePlan(floor.furniture, plannedBoardTables(floor));
  const pieces = tiles ? plan.pieces.filter(piece => touchesTiles(piece, tiles, width)) : plan.pieces;
  const needed = tiles && new Set(pieces.map(piece => piece.frame.key));
  const temporary: HTMLCanvasElement[] = [];
  const unavailable = new Set<string>();
  function place(piece: FurniturePiece) {
    const { frame, footprint, image, backing } = availablePiece(piece, unavailable);
    if (backing !== undefined) {
      const { x, y, w, h } = footprint;
      const k = t / TILE;
      ctx.fillStyle = "#232632";
      ctx.fillRect(x * k, y * k, w * k, h * k);
      ctx.fillStyle = "#" + backing.toString(16).padStart(6, "0");
      ctx.fillRect((x + 2) * k, (y + 2) * k, (w - 4) * k, (h - 4) * k);
    }
    draw(frame.key, image.x / TILE, image.y / TILE, image.w / TILE, image.h / TILE);
  }
  try {
    // The active game already owns some of these. Produce missing draft-only
    // sizes locally, with no GPU upload and no changes to the live scene.
    for (const frame of plan.variants) {
      if (needed && !needed.has(frame.key)) continue;
      let art = sprite(frame.key);
      if (!art) {
        try {
          art = makeArtwork(frame);
          temporary.push(art);
        } catch {
          complete = false;
          unavailable.add(frame.key);
          continue;
        }
      }
      images.set(frame.key, art);
    }
    for (const piece of pieces) if (piece.ground) place(piece);
    const finish = wallFinish(floor);
    for (const { x, y } of floor.walls) {
      if (tiles && !tiles.has(y * width + x)) continue;
      draw(finish(x, y), x, y);
    }
    for (const piece of pieces) if (!piece.ground) place(piece);
    return complete;
  } finally {
    for (const art of temporary) art.width = 0;
  }
}
