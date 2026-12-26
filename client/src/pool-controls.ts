import {
  POOL_TABLE_W, cuePlacementIssue, type CueCenter, type CuePlacementIssue, type PoolShotInput, type PoolState,
} from "@pixeloffice/shared";

/** Local intent for one turn. Coordinates are always in table units. The
 * authoritative resting rack never follows the pointer or the replay. */
export class PoolControls {
  private drag?: { id: number; start: CueCenter };
  private previousOrigin?: CueCenter;
  candidate?: { center: CueCenter; issue: CuePlacementIssue | null };
  origin?: CueCenter;
  preview?: PoolShotInput;

  constructor(private readonly state: PoolState) {
    const cue = state.balls.find(b => b.id === 0 && !b.pocketed);
    if (cue && (!state.ballInHand || !cuePlacementIssue(cue, state.balls))) {
      this.origin = { x: cue.x, y: cue.y };
    }
  }

  get pointerId() { return this.drag?.id; }
  get canKeepPosition() { return this.previousOrigin !== undefined; }

  reposition(): void {
    if (!this.state.ballInHand || this.drag || !this.origin) return;
    this.previousOrigin = this.origin;
    this.preview = undefined;
    this.origin = undefined;
  }

  keepPosition(): void {
    if (this.drag || !this.previousOrigin) return;
    this.origin = this.previousOrigin;
    this.previousOrigin = undefined;
    this.candidate = undefined;
  }

  begin(id: number, point: CueCenter): boolean {
    if (this.drag || (!this.origin && !this.state.ballInHand) || !validPoint(point)) return false;
    this.drag = { id, start: point };
    this.move(id, point);
    return true;
  }

  move(id: number, point: CueCenter): void {
    if ((this.drag && this.drag.id !== id) || !validPoint(point)) return;
    if (!this.origin) {
      if (this.drag) this.candidate = { center: point, issue: cuePlacementIssue(point, this.state.balls) };
      return;
    }
    const dx = this.origin.x - point.x, dy = this.origin.y - point.y;
    // Hover points at a target. A pull aims back through the cue center.
    this.preview = this.drag
      ? { angleRad: Math.atan2(dy, dx), power: Math.min(1, Math.hypot(dx, dy) / (POOL_TABLE_W / 2)) }
      : { angleRad: Math.atan2(point.y - this.origin.y, point.x - this.origin.x), power: 0 };
  }

  end(id: number, point: CueCenter): PoolShotInput | null {
    if (this.drag?.id !== id) return null;
    const { start } = this.drag;
    if (!validPoint(point) || Math.hypot(point.x - start.x, point.y - start.y) < 1) {
      this.cancel();
      return null;
    }
    this.move(id, point);
    this.drag = undefined;
    if (!this.origin) {
      if (this.candidate && !this.candidate.issue) {
        this.origin = this.candidate.center;
        this.previousOrigin = undefined;
        this.candidate = undefined;
      }
      return null;
    }

    const shot = this.preview;
    this.preview = undefined;
    if (!shot || shot.power <= 0.02) return null;
    return this.state.ballInHand ? { ...shot, cueX: this.origin.x, cueY: this.origin.y } : shot;
  }

  cancel(): void {
    if (this.drag) this.candidate = undefined;
    this.drag = undefined;
    this.preview = undefined;
  }
}

// The canvas can collapse between pointer capture and release on a resize.
function validPoint({ x, y }: CueCenter): boolean {
  return Number.isFinite(x) && Number.isFinite(y);
}
