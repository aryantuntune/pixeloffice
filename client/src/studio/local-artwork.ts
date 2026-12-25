import { TILE, type FurnitureKind } from "@pixeloffice/shared";
import { FURNITURE_SPECS, paintFurniture } from "../game/furniture-art";
import { nativeFrame } from "../game/furniture-plan";
import { mapMaterials } from "../game/textures";

const natives = new Map((Object.keys(FURNITURE_SPECS) as FurnitureKind[]).map(kind => {
  const frame = nativeFrame(kind);
  return [frame.key, frame] as const;
}));

/** A standalone editor has no Phaser scene or live textures. Lazily retain only
 * named floor/wall materials and the finite native furniture set. Draft-specific
 * variants stay under the editor's existing per-floor budget, not this cache. */
export class LocalStudioArtwork {
  private readonly cache = new Map<string, HTMLCanvasElement>();
  private disposed = false;

  constructor(
    private readonly create: () => HTMLCanvasElement = () => document.createElement("canvas"),
    private readonly invalidated: () => void = () => {},
  ) {}

  private readonly onLoss = (event: Event) => {
    for (const [key, canvas] of this.cache) {
      if (canvas !== event.currentTarget) continue;
      this.cache.delete(key);
      canvas.removeEventListener("contextlost", this.onLoss);
      canvas.width = 0;
      this.invalidated();
      return;
    }
  };

  readonly texture = (key: string): HTMLCanvasElement | null => {
    if (this.disposed) return null;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const material = mapMaterials.get(key), frame = natives.get(key);
    if (!material && !frame) return null;
    let canvas: HTMLCanvasElement | undefined;
    try {
      canvas = this.create();
      canvas.width = (frame?.w ?? 1) * TILE;
      canvas.height = (frame?.h ?? 1) * TILE;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.imageSmoothingEnabled = false;
      if (material) material(ctx);
      else if (frame) paintFurniture(ctx, frame.kind, frame.w, frame.h);
      canvas.addEventListener("contextlost", this.onLoss);
      this.cache.set(key, canvas);
      return canvas;
    } catch {
      // Allocation/painting can fail under memory pressure. A later call can retry.
      return null;
    } finally {
      if (canvas && this.cache.get(key) !== canvas) canvas.width = 0;
    }
  };

  destroy() {
    this.disposed = true;
    for (const canvas of this.cache.values()) {
      canvas.removeEventListener("contextlost", this.onLoss);
      canvas.width = 0;
    }
    this.cache.clear();
  }
}
