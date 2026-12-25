import {
  floorById, isWalkable, portalAt, type BuildingJSON, type Floor, type TilePos,
} from "@pixeloffice/shared";

/** A local route probe on a validated immutable plan. No session, player or
 * transport. A move is accepted only for one cardinal tile at a time. */
export class PreviewWalk {
  private location: TilePos;
  private current: Floor;

  constructor(private readonly plan: BuildingJSON, floor: Floor) {
    this.current = floor;
    this.location = { ...floor.spawn };
  }

  get floor(): Floor { return this.current; }
  get point(): Readonly<TilePos> { return this.location; }

  step(dx: number, dy: number): boolean {
    const x = this.location.x + dx, y = this.location.y + dy;
    if (!Number.isInteger(dx) || !Number.isInteger(dy) || Math.abs(dx) + Math.abs(dy) !== 1 ||
        !isWalkable(this.current, x, y)) return false;
    const link = portalAt(this.current, x, y);
    if (link) {
      const target = floorById(this.plan, link.toFloorId);
      if (!target || !isWalkable(target, link.toX, link.toY) || portalAt(target, link.toX, link.toY)) return false;
      this.current = target;
      this.location = { x: link.toX, y: link.toY };
    } else {
      this.location = { x, y };
    }
    return true;
  }
}
