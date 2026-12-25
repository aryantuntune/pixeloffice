import {
  floorById, isWalkable, portalAt, type BuildingJSON, type Floor, type Portal, type TilePos,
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

  private landing(link: Portal): Floor | null {
    const target = floorById(this.plan, link.toFloorId);
    return target && isWalkable(target, link.toX, link.toY) && !portalAt(target, link.toX, link.toY)
      ? target : null;
  }

  /** Only cardinal neighbours are actionable. Labels may have been authored
   * before a rename, so always get the destination from the actual link. */
  guidance(event: "start" | "step" | "arrival" | "blocked"): string {
    const { x, y } = this.location;
    const exits: string[] = [];
    for (const link of this.current.portals) {
      const dx = link.x - x, dy = link.y - y;
      if (Math.abs(dx) + Math.abs(dy) !== 1 || !isWalkable(this.current, link.x, link.y)) continue;
      const target = this.landing(link);
      if (!target) continue;
      const direction = dy ? (dy < 0 ? "Up" : "Down") : (dx < 0 ? "Left" : "Right");
      const kind = link.kind === "stairs" ? "stairs" : "elevator";
      const label = link.label?.trim();
      const automatic = link.kind === "elevator" && label && /^Elevator [↑↓] /.test(label);
      const named = label && !automatic ? " (“" + label + "”)" : "";
      exits.push(direction + " · " + kind + " to " + target.name + named);
    }
    const status = event === "blocked" ? "Choose a clear neighboring tile." :
      event === "arrival" ? "Arrived on " + this.current.name + "." : "";
    if (status || exits.length) return [status, ...exits].filter(Boolean).join("\n");
    return event === "start" ? "Walk with arrows or tap a neighboring tile." : "Local preview · " + this.current.name;
  }

  step(dx: number, dy: number): boolean {
    const x = this.location.x + dx, y = this.location.y + dy;
    if (!Number.isInteger(dx) || !Number.isInteger(dy) || Math.abs(dx) + Math.abs(dy) !== 1 ||
        !isWalkable(this.current, x, y)) return false;
    const link = portalAt(this.current, x, y);
    if (link) {
      const target = this.landing(link);
      if (!target) return false;
      this.current = target;
      this.location = { x: link.toX, y: link.toY };
    } else {
      this.location = { x, y };
    }
    return true;
  }
}
