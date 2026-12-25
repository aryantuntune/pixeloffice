import {
  canLayerObstacles, FloorNavigation, type BuildingJSON, type Floor, type Furniture, type FurnitureKind,
} from "@pixeloffice/shared";
import { withCollision } from "./document";
import type { Item } from "./items";
import { FloorAccess, PlacementGrid } from "./placement";

const ground = (kind: FurnitureKind) => kind === "rug" || kind === "door-mat";

/** The only deliberate layers are floor coverings, seats on existing room
 * spots, and the mounted pairs recognized by the shared collision rules. */
function reserve(piece: Pick<Furniture, "kind" | "solid">, item: Item) {
  if (ground(piece.kind)) {
    return item.layer === "portal" || item.layer === "collision" ||
      (item.layer === "furniture" && ground(item.floor.furniture[item.index].kind));
  }
  if (!piece.solid && item.layer === "anchor") return false;
  return !item.obstacle || !canLayerObstacles(piece.kind, item.obstacle);
}

interface Proposal { next?: Floor; problem: string | null }

/** Use the same rules for a new row, a resize and an existing item's move.
 * The immutable source stays in place until every copy and path checks out. */
export class FurnitureFit {
  private readonly grid: PlacementGrid;
  private readonly access: FloorAccess;

  constructor(
    plan: BuildingJSON, private readonly floor: Floor, items: Item[],
    piece: Pick<Furniture, "kind" | "solid">, private readonly replacing?: Item,
  ) {
    if (replacing && (replacing.floor !== floor || replacing.layer !== "furniture" ||
        floor.furniture[replacing.index]?.kind !== piece.kind || !items.includes(replacing))) {
      throw new Error("Select this item again.");
    }
    this.grid = new PlacementGrid(plan, floor, items.filter(i => i !== replacing && reserve(piece, i)),
      undefined, ground(piece.kind));
    this.access = new FloorAccess(plan, floor);
  }

  propose(artwork: Furniture[]): Proposal {
    const { floor, replacing } = this;
    if (!artwork.length || (replacing && artwork.length !== 1)) return { problem: "Choose a single item to edit." };
    for (const part of artwork) {
      const problem = this.grid.conflict(part);
      if (problem) return { problem };
    }
    const furniture = floor.furniture.slice();
    if (replacing) furniture[replacing.index] = artwork[0];
    else furniture.push(...artwork);
    const rebuild = artwork[0].solid || replacing?.obstacle;
    const next = rebuild ? withCollision({ ...floor, furniture }) : { ...floor, furniture };
    const nav = rebuild ? new FloorNavigation(next) : this.access.before;
    if (!artwork[0].solid && !ground(artwork[0].kind) && artwork.some(p => !nav.canStand(p.x, p.y))) {
      return { problem: "Leave a clear path to every seat." };
    }
    const problem = rebuild ? this.access.conflict(nav, "This furniture") : null;
    return problem ? { problem } : { next, problem: null };
  }
}
