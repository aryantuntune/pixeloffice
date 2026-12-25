import {
  canLayerObstacles, FloorNavigation, type BuildingJSON, type Floor, type Furniture, type FurnitureKind,
} from "@pixeloffice/shared";
import { withCollision } from "./document";
import type { Item } from "./items";
import { FloorAccess, PlacementGrid } from "./placement";
import { isCoveringKind, isWalkableCovering } from "./floor-covering";

/** The only deliberate layers are floor coverings, seats on existing room
 * spots, and the mounted pairs recognized by the shared collision rules. */
function reserve(piece: Pick<Furniture, "kind" | "solid">, item: Item) {
  const existing = item.layer === "furniture" ? item.floor.furniture[item.index] : undefined;
  // Kind and collision are deliberately separate: a malformed solid covering
  // cannot stack over another covering or use walkable underlay privileges.
  if (isCoveringKind(piece.kind) && isCoveringKind(existing?.kind)) return true;
  if (isWalkableCovering(piece)) return item.layer === "portal" || item.layer === "collision";
  if (piece.solid === false && item.layer === "anchor") return false;
  return !item.obstacle || !canLayerObstacles(piece.kind, item.obstacle);
}

interface Proposal { next?: Floor; problem: string | null }

/** Use the same rules for a new row, a resize and an existing item's move.
 * The immutable source stays in place until every copy and path checks out. */
export class FurnitureFit {
  private readonly grid: PlacementGrid;
  private readonly access: FloorAccess;
  private readonly kind: FurnitureKind;
  private readonly solid: boolean;

  constructor(
    plan: BuildingJSON, private readonly floor: Floor, items: Item[],
    piece: Pick<Furniture, "kind" | "solid">, private readonly replacing?: Item,
  ) {
    if (replacing && (replacing.floor !== floor || replacing.layer !== "furniture" ||
        floor.furniture[replacing.index]?.kind !== piece.kind || !items.includes(replacing))) {
      throw new Error("Select this item again.");
    }
    this.kind = piece.kind;
    this.solid = piece.solid;
    this.grid = new PlacementGrid(plan, floor, items.filter(i => i !== replacing && reserve(piece, i)),
      undefined, isCoveringKind(piece.kind));
    this.access = new FloorAccess(plan, floor);
  }

  propose(artwork: Furniture[]): Proposal {
    const { floor, replacing } = this;
    if (!artwork.length || (replacing && artwork.length !== 1)) return { problem: "Choose a single item to edit." };
    for (const part of artwork) {
      // The shape is mutable during preview, but changing the collision
      // classification requires rebuilding the corresponding occupancy grid.
      if (part.kind !== this.kind || part.solid !== this.solid)
        return { problem: "Check the furniture type and collision behavior." };
      const problem = this.grid.conflict(part);
      if (problem) return { problem };
    }
    const furniture = floor.furniture.slice();
    if (replacing) furniture[replacing.index] = artwork[0];
    else furniture.push(...artwork);
    const rebuild = artwork[0].solid !== false || replacing?.obstacle;
    const next = rebuild ? withCollision({ ...floor, furniture }) : { ...floor, furniture };
    const nav = rebuild ? new FloorNavigation(next) : this.access.before;
    if (artwork[0].solid === false && !isWalkableCovering(artwork[0]) && artwork.some(p => !nav.canStand(p.x, p.y))) {
      return { problem: "Leave a clear path to every seat." };
    }
    const problem = rebuild ? this.access.conflict(nav, "This furniture") : null;
    return problem ? { problem } : { next, problem: null };
  }
}
