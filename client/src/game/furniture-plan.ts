import { TILE, LAYOUT_LIMITS, type Furniture, type FurnitureKind } from "@pixeloffice/shared";
import { canPaintVariant, FURNITURE_SPECS } from "./furniture-art";

/** Budget for extra canvases per floor including alternate frames. Native
 * textures are shared across all floors. The byte budget is raw RGBA, before
 * browser bookkeeping or copies held by the graphics driver. */
export const VARIANT_LIMITS = { frames: 96, pixels: 1024 * 1024 } as const;

export interface FurnitureFrame {
  kind: FurnitureKind;
  w: number;
  h: number;
  key: string;
  alt?: string;
  ticTacToe?: true;
}

const tableFrame: FurnitureFrame = {
  kind: "chess-table", w: 1, h: 1, key: "furn:chess-table:tic-tac-toe", ticTacToe: true,
};

interface Rect { x: number; y: number; w: number; h: number }
export interface FurniturePiece {
  frame: FurnitureFrame;
  /** Only a native walkable chair can carry the forward rest pose. */
  chair?: true;
  /** The footprint and rendered image are in world pixels. */
  footprint: Rect;
  image: Rect;
  backing?: number;
  ground: boolean;
  foot: number;
  /** Keep walkable seats behind the avatar standing on them. */
  drawAt: number;
  steam?: { x: number; y: number };
}

export function nativeFrame(kind: FurnitureKind): FurnitureFrame {
  const { w, h, flicker } = FURNITURE_SPECS[kind];
  const key = "furn:" + kind;
  return { kind, w, h, key, alt: flicker ? key + "#alt" : undefined };
}

function variantKey(kind: FurnitureKind, w: number, h: number) {
  return "furn:" + kind + "@" + w + "x" + h;
}

/** Fit frequently reused art first, then cheaper frames. Break ties by key
 * so changing file order does not change which pieces fit the budget. */
function chooseVariants(items: readonly Furniture[], wantsTable: boolean) {
  const candidates = new Map<string, { frame: FurnitureFrame; uses: number; pixels: number; frames: number }>();
  for (const { kind, w, h } of items) {
    const spec = FURNITURE_SPECS[kind];
    if ((spec.w === w && spec.h === h) || !canPaintVariant(kind, w, h)) continue;
    const key = variantKey(kind, w, h);
    const prior = candidates.get(key);
    if (prior) { prior.uses++; continue; }
    const frames = spec.flicker ? 2 : 1;
    const frame = { kind, w, h, key, alt: spec.flicker ? key + "#alt" : undefined };
    candidates.set(key, { frame, uses: 1, pixels: w * h * TILE * TILE * frames, frames });
  }
  const sorted = [...candidates.values()].sort((a, b) =>
    b.uses - a.uses || a.pixels - b.pixels || (a.frame.key < b.frame.key ? -1 : a.frame.key > b.frame.key ? 1 : 0));
  const variants = new Map<string, FurnitureFrame>();
  let pixels = 0, frames = 0;
  for (const candidate of sorted) {
    if (pixels + candidate.pixels > VARIANT_LIMITS.pixels || frames + candidate.frames > VARIANT_LIMITS.frames) continue;
    pixels += candidate.pixels;
    frames += candidate.frames;
    variants.set(candidate.frame.key, candidate.frame);
  }
  // The optional inset must fit without evicting existing furniture art.
  if (wantsTable && frames < VARIANT_LIMITS.frames && pixels + TILE * TILE <= VARIANT_LIMITS.pixels) {
    variants.set(tableFrame.key, tableFrame);
  }
  return variants;
}

function cells(f: Furniture, visit: (index: number) => void) {
  for (let y = f.y; y < f.y + f.h; y++) {
    for (let x = f.x; x < f.x + f.w; x++) visit(y * LAYOUT_LIMITS.side + x);
  }
}

function supportEdges(items: readonly Furniture[]) {
  const edges = new Map<number, number>();
  for (const item of items) {
    if (item.kind !== "counter") continue;
    const edge = (item.y + item.h) * TILE;
    cells(item, cell => edges.set(cell, Math.max(edge, edges.get(cell) ?? 0)));
  }
  return edges;
}

function material(kind: FurnitureKind) {
  switch (kind) {
    case "rug": return 0x7c917b;
    case "door-mat": return 0x43594e;
    case "sofa": return 0x405c4f;
    case "whiteboard": return 0xd1dce0;
    case "coffee-machine": case "vending-machine": case "water-cooler": return 0x48525e;
    default: return 0x74553c;
  }
}

function place(frame: FurnitureFrame, footprint: Rect, foot: number, ground: boolean, drawAt: number): FurniturePiece {
  const { x, y, w, h } = footprint;
  const piece: FurniturePiece = { frame, footprint, image: footprint, foot, ground, drawAt };
  if (frame.w * TILE !== w || frame.h * TILE !== h) {
    // Never allocate a floor-sized texture. Use a precise base and center
    // the original pixel art at native size or fit it proportionally inside.
    const scale = Math.min(1, w / (TILE * frame.w), h / (TILE * frame.h));
    const width = Math.floor(frame.w * TILE * scale), height = Math.floor(frame.h * TILE * scale);
    piece.backing = material(frame.kind);
    piece.image = {
      x: x + Math.floor((w - width) / 2), y: y + Math.floor((h - height) / 2), w: width, h: height,
    };
  }
  if (frame.kind === "coffee-machine") {
    const art = piece.image;
    piece.steam = { x: art.x + art.w / 2, y: art.y - 2 };
  }
  return piece;
}

/** A failed optional texture uses the same backing, scaling and steam
 * position as a variant which exceeded the budget. */
export function availablePiece(piece: FurniturePiece, unavailable: ReadonlySet<string>): FurniturePiece {
  return unavailable.has(piece.frame.key)
    ? place(nativeFrame(piece.frame.kind), piece.footprint, piece.foot, piece.ground, piece.drawAt)
    : piece;
}

/** Back to front for Phaser and Studio. Picking walks these indices in reverse.
 * Ground art shares a layer. Equal depths retain footprint then source order. */
export function furnitureOrder(items: readonly Furniture[]) {
  const supports = supportEdges(items);
  return items.map((item, index) => {
    const ground = item.kind === "rug" || item.kind === "door-mat";
    let foot = (item.y + item.h) * TILE;
    if (item.kind === "coffee-machine") {
      // The machine sits ON the counter even if its own edge is farther back.
      cells(item, cell => { foot = Math.max(foot, supports.get(cell) ?? 0); });
      foot += 0.25;
    }
    return { index, ground, foot, drawAt: item.solid ? foot : item.y * TILE };
  }).sort((a, b) => Number(b.ground) - Number(a.ground) ||
    (a.ground ? 0 : a.drawAt - b.drawAt) || a.foot - b.foot || a.index - b.index);
}

export function furniturePlan(items: readonly Furniture[], boardTables?: ReadonlySet<Furniture>) {
  const variants = chooseVariants(items, !!boardTables?.size);
  const board = variants.get(tableFrame.key);
  const pieces = furnitureOrder(items).map(({ index, ground, foot, drawAt }) => {
    const item = items[index];
    const { kind, x, y, w, h, solid } = item;
    const frame = board && boardTables?.has(item) ? board : variants.get(variantKey(kind, w, h)) ?? nativeFrame(kind);
    const piece = place(frame, { x: x * TILE, y: y * TILE, w: w * TILE, h: h * TILE }, foot, ground, drawAt);
    if (!solid && w === 1 && h === 1 && !piece.backing &&
        (kind === "chair" || kind === "chair-engineering" || kind === "chair-product" ||
         kind === "chair-design" || kind === "chair-hr")) piece.chair = true;
    return piece;
  });
  return { pieces, variants: Array.from(variants.values()) };
}
