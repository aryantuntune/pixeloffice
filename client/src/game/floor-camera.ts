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

/** update can run on PRE_RENDER even while a floor is pending or input is
 * locked. An idle frame allocates nothing and does not reset the camera. */
export class FloorFraming {
  private last?: {
    camera: CameraView;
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
  update(camera: CameraView, width: number, height: number, locate?: { x: number; y: number }): boolean {
    const { width: viewportWidth, height: viewportHeight, displayWidth: visibleWidth, displayHeight: visibleHeight } = camera;
    const last = this.last;
    const unchanged = last?.camera === camera && last.width === width && last.height === height &&
      last.viewportWidth === viewportWidth && last.viewportHeight === viewportHeight &&
      last.visibleWidth === visibleWidth && last.visibleHeight === visibleHeight;
    const resized = last?.camera === camera &&
      (last.viewportWidth !== viewportWidth || last.viewportHeight !== viewportHeight);
    if (unchanged) {
      if (!this.pendingPan || camera.panEffect.isRunning) return false;
    } else {
      const bounds = floorCameraBounds(width, height, visibleWidth, visibleHeight);
      if (!bounds) return false;
      camera.setBounds(bounds.x, bounds.y, bounds.width, bounds.height, false);
      this.last = { camera, width, height, viewportWidth, viewportHeight, visibleWidth, visibleHeight };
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
