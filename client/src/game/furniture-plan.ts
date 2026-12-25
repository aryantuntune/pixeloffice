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
}

interface Rect { x: number; y: number; w: number; h: number }
export interface FurniturePiece {
  frame: FurnitureFrame;
  /** The footprint and rendered image are in world pixels. */
  footprint: Rect;
  image: Rect;
  backing?: number;
  ground: boolean;
  foot: number;
  steam?: { x: number; y: number };
}

export function nativeFrame(kind: FurnitureKind): FurnitureFrame {
  const { w, h, flicker } = FURNITURE_SPECS[kind];
  const key = "furn:" + kind;
  return { kind, w, h, key, alt: flicker ? key + "#alt" : undefined };
}

/** The base frame is always available. Budget exhaustion never changes
 * geometry and cannot leave a glow image without its companion. */
function frameCache() {
  const variants = new Map<string, FurnitureFrame>();
  let pixels = 0, frames = 0;
  function resolve({ kind, w, h }: Furniture): FurnitureFrame {
    const base = nativeFrame(kind);
    if ((base.w === w && base.h === h) || !canPaintVariant(kind, w, h)) return base;
    const key = base.key + "@" + w + "x" + h;
    const prior = variants.get(key);
    if (prior) return prior;
    const count = base.alt ? 2 : 1;
    const cost = w * h * TILE * TILE * count;
    if (pixels + cost > VARIANT_LIMITS.pixels || frames + count > VARIANT_LIMITS.frames) return base;
    const frame = { kind, w, h, key, alt: base.alt ? key + "#alt" : undefined };
    pixels += cost;
    frames += count;
    variants.set(key, frame);
    return frame;
  }
  return { variants, resolve };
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
    case "rug": return 0x71588c;
    case "door-mat": return 0x43594e;
    case "sofa": return 0x556887;
    case "whiteboard": return 0xd1dce0;
    case "coffee-machine": case "vending-machine": case "water-cooler": return 0x48525e;
    default: return 0x74553c;
  }
}

/** Shared placement and painter order for the game and editor. Neither the
 * submitted arrays nor their coordinate records are sorted in place. */
export function furniturePlan(items: readonly Furniture[]) {
  const cache = frameCache();
  const supports = supportEdges(items);
  const pieces = items.map((item): FurniturePiece => {
    const frame = cache.resolve(item);
    const x = item.x * TILE, y = item.y * TILE, w = item.w * TILE, h = item.h * TILE;
    const footprint = { x, y, w, h };
    const ground = item.kind === "rug" || item.kind === "door-mat";
    let foot = y + h;
    if (item.kind === "coffee-machine") {
      // The machine sits ON the counter even if its own edge is farther back.
      cells(item, cell => { foot = Math.max(foot, supports.get(cell) ?? 0); });
      foot += 0.25;
    }
    const piece: FurniturePiece = { frame, footprint, image: footprint, foot, ground };
    if (frame.w !== item.w || frame.h !== item.h) {
      // Never allocate a floor-sized texture. Use a precise base and center
      // the original pixel art at native size or fit it proportionally inside.
      const scale = Math.min(1, item.w / frame.w, item.h / frame.h);
      const width = Math.floor(frame.w * TILE * scale), height = Math.floor(frame.h * TILE * scale);
      piece.backing = material(item.kind);
      piece.image = {
        x: x + Math.floor((w - width) / 2), y: y + Math.floor((h - height) / 2), w: width, h: height,
      };
    }
    if (item.kind === "coffee-machine") {
      const art = piece.image;
      piece.steam = { x: art.x + art.w / 2, y: art.y - 2 };
    }
    return piece;
  });
  pieces.sort((a, b) => Number(b.ground) - Number(a.ground) || a.foot - b.foot);
  return { pieces, variants: Array.from(cache.variants.values()) };
}
