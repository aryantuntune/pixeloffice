import {
  BuildingParseError, FloorNavigation, type BuildingJSON, type Floor, type Furniture, type TilePos,
} from "@pixeloffice/shared";
import { replaceFloor } from "./document";
import { entryFor } from "./furniture-catalog";
import { FurnitureFit } from "./furniture-fit";
import { furnitureItem, itemKey, itemsFor, type Item } from "./items";
import { FloorAccess, type Placement, type PlacementEdit, type PlacementPreview } from "./placement";

export interface Arrangement {
  name: string;
  contents: string;
  w: number;
  h: number;
  pieces: readonly Furniture[];
}

function piece(kind: "plant" | "bookshelf" | "desk-lamp" | "sofa", x: number, y: number): Furniture {
  const { w, h, solid } = entryFor(kind);
  return { kind, x, y, w, h, solid };
}

function arrangement(name: string, contents: string, pieces: Furniture[]): Arrangement {
  return {
    name, contents, pieces,
    w: Math.max(...pieces.map(p => p.x + p.w)),
    h: Math.max(...pieces.map(p => p.y + p.h)),
  };
}

export const DECOR_ARRANGEMENTS = [
  arrangement("Bookend display", "Plant, two bookshelves and a desk lamp", [
    piece("plant", 0, 0), piece("bookshelf", 1, 0), piece("bookshelf", 2, 0), piece("desk-lamp", 3, 1),
  ]),
  arrangement("Soft-lit alcove", "Sofa, desk lamp and plant", [
    piece("sofa", 1, 0), piece("desk-lamp", 0, 1), piece("plant", 4, 1),
  ]),
];

/** Each native solid must fit the floor left by the preceding piece. Only
 * the finished proposal reaches the document, so one undo restores the room. */
export class ArrangementPlacement implements Placement {
  readonly label: string;
  readonly start: TilePos;
  private readonly access: FloorAccess;
  private readonly items: Item[];
  private readonly first: FurnitureFit;
  private previewed?: { x: number; y: number; plan: BuildingJSON };

  constructor(
    readonly plan: BuildingJSON, readonly floor: Floor, private readonly arrangement: Arrangement,
    private readonly checkEdit: (next: BuildingJSON) => void,
  ) {
    const { name, w, h, pieces } = arrangement;
    this.label = name + " · " + w + " × " + h;
    this.start = { x: Math.floor((floor.width - w) / 2), y: Math.max(0, floor.spawn.y - h) };
    this.access = new FloorAccess(plan, floor);
    this.items = itemsFor(floor);
    this.first = new FurnitureFit(plan, floor, this.items, pieces[0]);
  }

  private artwork(point: TilePos): Furniture[] {
    return this.arrangement.pieces.map(p => ({ ...p, x: point.x + p.x, y: point.y + p.y }));
  }

  private propose(pieces: Furniture[]): BuildingJSON {
    let plan = this.plan, floor = this.floor;
    // Appending loose solids leaves all previous item indices and associations
    // intact. Only the new pieces need indexing as the staged floor grows.
    const items = this.items.slice();
    for (const piece of pieces) {
      const fit = floor === this.floor ? this.first : new FurnitureFit(plan, floor, items, piece);
      const { next, problem } = fit.propose([piece]);
      if (!next) throw new Error(problem!);
      items.push(furnitureItem(next, floor.furniture.length));
      plan = replaceFloor(plan, floor, next);
      floor = next;
    }
    const problem = this.access.conflict(new FloorNavigation(floor), "This arrangement");
    if (problem) throw new Error(problem);
    this.checkEdit(plan);
    return plan;
  }

  preview(point: TilePos): PlacementPreview {
    const artwork = this.artwork(point);
    let problem: string | null = null;
    this.previewed = undefined;
    try {
      const plan = this.propose(artwork);
      this.previewed = { x: point.x, y: point.y, plan };
    } catch (error) {
      problem = error instanceof BuildingParseError ? error.errors[0].message :
        error instanceof Error ? error.message : "Check the arrangement.";
    }
    return { artwork, boxes: artwork, problem };
  }

  place(point: TilePos): PlacementEdit {
    // A pointer release usually follows the same ghost. Reuse only its
    // immutable geometry. The current owner, floor and budget still have
    // to pass the placement check before the ordinary document applies it.
    const prior = this.previewed;
    const same = prior && prior.x === point.x && prior.y === point.y;
    const plan = same ? prior.plan : this.propose(this.artwork(point));
    if (same) this.checkEdit(plan);
    return {
      plan,
      selection: itemKey({ layer: "furniture", index: this.floor.furniture.length }),
      message: "Placed " + this.arrangement.name + ". Undo removes the whole arrangement.",
    };
  }
}
