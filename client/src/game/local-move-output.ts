import type { Direction } from "@pixeloffice/shared";

/**
 * Bounded transient output state for one local avatar. Only the held
 * direction, one blocked turn, and whether the last intended wire output was
 * walking survive a frame. It never queues input, steps, retries or timers.
 *
 * Observe actual key changes even between render frames; two keys for one
 * direction still count as one continuous hold. The scene owns collision
 * checks, tween completion and authoritative floor/correction boundaries.
 */
export class LocalMoveOutput {
  private held: Direction | null = null;
  private blocked?: { x: number; y: number; dir: Direction; cue: boolean };
  private wireMoving = false;

  constructor(private readonly onPathOccupied?: (active: boolean) => void) {}

  /** Retire the hint without rearming the stopped packet for this hold. */
  clearCue(): void {
    if (!this.blocked?.cue) return;
    this.blocked.cue = false;
    this.onPathOccupied?.(false);
  }

  observe(dir: Direction | null): void {
    if (dir === this.held) return;
    this.clearCue();
    this.held = dir;
    this.blocked = undefined;
  }

  /** Every committed tile step is emitted once, even in the same direction. */
  commitStep(dir: Direction): void {
    this.observe(dir);
    this.clearCue();
    this.blocked = undefined;
    this.wireMoving = true;
  }

  /** A new blocked turn or walking -> idle transition is meaningful. Recheck
   * collision every frame, but don't repeat that same stopped output. */
  turnBlocked(x: number, y: number, dir: Direction, cue = false): boolean {
    this.observe(dir);
    // A visible occupant may have replaced the hidden one between frames.
    if (!cue) this.clearCue();
    if (!this.wireMoving && this.blocked?.x === x &&
        this.blocked.y === y && this.blocked.dir === dir) return false;
    this.blocked = { x, y, dir, cue };
    this.wireMoving = false;
    if (cue) this.onPathOccupied?.(true);
    return true;
  }

  /** A completed tween may still own the walking wire pose. Emit one stop
   * when the direction is lost, interaction/lock begins, or input releases
   * exactly between tween completion and the next render. */
  settle(): boolean {
    if (!this.wireMoving) return false;
    this.wireMoving = false;
    return true;
  }

  /** A replacement floor/session/correction has its own authoritative pose.
   * Do not send an old-frame stop or remember old held input across it. */
  reset(): void {
    this.clearCue();
    this.held = null;
    this.blocked = undefined;
    this.wireMoving = false;
  }
}
