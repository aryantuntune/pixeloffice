import { TILE, type TilePos } from "@pixeloffice/shared";
import type { Box } from "./label-layout";

interface CameraView {
  readonly width: number;
  readonly height: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly panEffect: { readonly isRunning: boolean; reset(): void };
  centerOn(x: number, y: number): unknown;
  setBounds(x: number, y: number, width: number, height: number, center: boolean): unknown;
}

/** Phaser clamps the top-left of a world smaller than the view. Give each
 * short axis an equal gutter at both ends, leaving the other axis free to
 * follow a player or pan. All values here are world pixels, before rounding. */
export function floorCameraBounds(width: number, height: number, visibleWidth: number, visibleHeight: number) {
  if (![width, height, visibleWidth, visibleHeight].every(v => Number.isFinite(v) && v > 0)) return null;
  const w = Math.max(width, visibleWidth), h = Math.max(height, visibleHeight);
  return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h };
}

interface Target { x: number; y: number }
type Bounds = NonNullable<ReturnType<typeof floorCameraBounds>>;

/** At the edge of a floor the camera can clamp its subject behind a panel.
 * Add only the missing gutter and keep Phaser's normal follow and pan. */
function subjectBounds(base: Bounds, camera: CameraView, target: Target, panels: readonly Box[]): Bounds {
  const { width, height, displayWidth: w, displayHeight: h } = camera;
  const zx = width / w, zy = height / h;
  const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
  const x = (target.x - clamp(target.x - w / 2, base.x, base.x + base.width - w)) * zx;
  const y = (target.y - clamp(target.y - h / 2, base.y, base.y + base.height - h)) * zy;
  // The sprite is anchored 3/4 of the way down its 32px frame. Leave enough
  // room for both the silhouette and its label on one side of the subject.
  const half = Math.ceil(11 * zx) + 12;
  const above = Math.ceil(24 * zy) + 12, below = Math.ceil(8 * zy) + 12;
  const blocked = panels.map(p => ({
    left: p.x - half, right: p.x + p.w + half,
    top: p.y - below, bottom: p.y + p.h + above,
  }));
  const clear = (sx: number, sy: number) =>
    !blocked.some(r => sx > r.left && sx < r.right && sy > r.top && sy < r.bottom);
  if (clear(x, y)) return base;

  // Expanding a clamped edge can move the target only towards the centre.
  // The closest clear point lies on one of the padded panel edges.
  const between = (n: number, start: number, end: number) =>
    n >= Math.min(start, end) && n <= Math.max(start, end);
  const xs = [x, width / 2, ...blocked.flatMap(p => [p.left, p.right])].filter(n => between(n, x, width / 2));
  const ys = [y, height / 2, ...blocked.flatMap(p => [p.top, p.bottom])].filter(n => between(n, y, height / 2));
  let best = Infinity, dx = 0, dy = 0;
  for (const sx of xs) for (const sy of ys) {
    const distance = (sx - x) ** 2 + (sy - y) ** 2;
    if (distance >= best || !clear(sx, sy)) continue;
    best = distance;
    dx = (x - sx) / zx;
    dy = (y - sy) / zy;
  }
  return {
    x: base.x + Math.min(0, dx), y: base.y + Math.min(0, dy),
    width: base.width + Math.abs(dx), height: base.height + Math.abs(dy),
  };
}

/** update can run on PRE_RENDER even while a floor is pending or input is
 * locked. An idle frame allocates nothing and does not reset the camera. */
export class FloorFraming {
  private last?: {
    camera: CameraView;
    locate?: Target;
    x?: number;
    y?: number;
    bounds: Bounds;
    obstacles?: readonly Box[];
    width: number; height: number;
    viewportWidth: number; viewportHeight: number;
    visibleWidth: number; visibleHeight: number;
  };

  private pendingPan = false;

  reset() {
    this.last = undefined;
    this.pendingPan = false;
  }

  /** True only on an actual viewport resize, once the new bounds are in place. */
  update(
    camera: CameraView, width: number, height: number, locate?: Target, panels?: readonly Box[], follow?: TilePos,
  ): boolean {
    const { width: viewportWidth, height: viewportHeight, displayWidth: visibleWidth, displayHeight: visibleHeight } = camera;
    const last = this.last;
    const obstacles = panels?.length && (locate || follow) ? panels : undefined;
    // Compare the committed tile, not its interpolating sprite. A snapshot
    // is updated in place and an unchanged render must not recalculate bounds.
    const subject = obstacles ? locate ?? follow : undefined;
    const unchanged = last?.camera === camera && last.width === width && last.height === height &&
      last.locate === locate && last.x === subject?.x && last.y === subject?.y && last.obstacles === obstacles &&
      last.viewportWidth === viewportWidth && last.viewportHeight === viewportHeight &&
      last.visibleWidth === visibleWidth && last.visibleHeight === visibleHeight;
    const resized = last?.camera === camera &&
      (last.viewportWidth !== viewportWidth || last.viewportHeight !== viewportHeight);
    if (unchanged) {
      if (!this.pendingPan || camera.panEffect.isRunning) return false;
    } else {
      const base = floorCameraBounds(width, height, visibleWidth, visibleHeight);
      if (!base) return false;
      const point = locate ?? (subject && { x: (subject.x + 0.5) * TILE, y: (subject.y + 0.5) * TILE });
      const bounds = point && obstacles ? subjectBounds(base, camera, point, obstacles) : base;
      const previous = last?.bounds;
      if (resized || last?.camera !== camera || !previous || bounds.x !== previous.x || bounds.y !== previous.y ||
          bounds.width !== previous.width || bounds.height !== previous.height) {
        camera.setBounds(bounds.x, bounds.y, bounds.width, bounds.height, false);
      }
      this.last = { camera, width, height, viewportWidth, viewportHeight, visibleWidth, visibleHeight,
        locate, x: subject?.x, y: subject?.y, bounds, obstacles };
    }

    // Phaser pans before zooming. Let an active pan finish unless a resize
    // invalidates its origin, then clamp the requested point to the new view.
    // The old center can be far from that point on a previously short axis.
    if (resized && locate) camera.panEffect.reset();
    this.pendingPan = !!locate && camera.panEffect.isRunning;
    if (locate && !this.pendingPan) camera.centerOn(locate.x, locate.y);
    return resized;
  }
}
