import type { Floor } from "./layout-model";
import { isWalkable, type TilePos } from "./map";

const STEPS = [[0, -1], [1, 0], [0, 1], [-1, 0]] as const;

/** Build once per immutable floor revision. Crossing a portal ends a walk,
 *  so a route that would need to walk through one cannot reach the far side. */
export class FloorNavigation {
  private readonly portals: Set<number>;
  private readonly reachable: Uint8Array;

  constructor(private readonly floor: Floor) {
    this.portals = new Set(floor.portals.map(({ x, y }) => this.key(x, y)));
    this.reachable = new Uint8Array(floor.width * floor.height);
    this.search(floor.spawn, this.reachable);
  }

  private key(x: number, y: number): number {
    return y * this.floor.width + x;
  }

  canStand(x: number, y: number): boolean {
    return isWalkable(this.floor, x, y) && this.reachable[this.key(x, y)] === 1;
  }

  canApproach(x: number, y: number): boolean {
    return STEPS.some(([dx, dy]) => this.canStand(x + dx, y + dy));
  }

  /** Find the nearest eligible arrival by actual path length. Occupants can
   *  rule out a destination without permanently cutting off a corridor. */
  nearest(origin: TilePos, eligible: (x: number, y: number) => boolean): TilePos | null {
    if (!this.canStand(origin.x, origin.y)) return null;
    if (eligible(origin.x, origin.y)) return { x: origin.x, y: origin.y };
    return this.search(origin, new Uint8Array(this.reachable.length), eligible);
  }

  private search(
    start: TilePos, seen: Uint8Array, accept?: (x: number, y: number) => boolean,
  ): TilePos | null {
    const { width } = this.floor;
    const queue: number[] = [];
    const visit = (x: number, y: number) => {
      if (!isWalkable(this.floor, x, y)) return;
      const key = this.key(x, y);
      if (seen[key] || this.portals.has(key)) return;
      seen[key] = 1;
      queue.push(key);
    };
    visit(start.x, start.y);
    for (let i = 0; i < queue.length; i++) {
      const x = queue[i] % width;
      const y = Math.floor(queue[i] / width);
      if (i > 0 && accept?.(x, y)) return { x, y };
      for (const [dx, dy] of STEPS) visit(x + dx, y + dy);
    }
    return null;
  }
}
