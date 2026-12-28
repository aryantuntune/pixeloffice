import type { Floor } from "./layout-model";
import { isWalkable, type OfficeMap, type TilePos } from "./map";

const STEPS = [[0, -1], [1, 0], [0, 1], [-1, 0]] as const;

/**
 * Shortest cardinal path on one collision grid. Ambient walkers stay on the
 * same floor even on portal tiles. People use FloorNavigation below instead.
 * Return a stack (pop the next step), [] at a valid target, or null if cut off.
 * Each tile enters the queue once at most, regardless of the detour length.
 */
export function ambientRoute(map: OfficeMap, start: TilePos, target: TilePos): TilePos[] | null {
  if (!isWalkable(map, start.x, start.y) || !isWalkable(map, target.x, target.y)) return null;
  const { width, height } = map;
  const first = start.y * width + start.x;
  const last = target.y * width + target.x;
  if (first === last) return [];

  const parent = new Int32Array(width * height).fill(-1);
  parent[first] = first;
  const queue = [first];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    const x = current % width;
    const y = Math.floor(current / width);
    for (const [dx, dy] of STEPS) {
      const nx = x + dx, ny = y + dy;
      if (!isWalkable(map, nx, ny)) continue;
      const next = ny * width + nx;
      if (parent[next] !== -1) continue;
      parent[next] = current;
      if (next === last) {
        const steps: TilePos[] = [];
        for (let at = last; at !== first; at = parent[at]) {
          steps.push({ x: at % width, y: Math.floor(at / width) });
        }
        return steps;
      }
      queue.push(next);
    }
  }
  return null;
}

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
