import { areaAt, type BuildingJSON, type Floor, type Furniture, type TilePos } from "@pixeloffice/shared";
import { replaceFloor } from "./document";
import { entryFor, furnitureSize, type FurnitureOptions } from "./furniture-catalog";
import { FurnitureFit } from "./furniture-fit";
import { isCoveringKind } from "./floor-covering";
import { itemKey, itemsFor, type Item } from "./items";
import type { Placement, PlacementEdit, PlacementPreview } from "./placement";

function artwork(options: FurnitureOptions, { x, y }: TilePos, preserveImportedSolid = false): Furniture[] {
  const { kind, w, h, solid, count } = options;
  const { dx, dy } = furnitureSize(options, preserveImportedSolid);
  return Array.from({ length: count }, (_, i) => ({ kind, w, h, solid, x: x + i * dx, y: y + i * dy }));
}

export class FurnitureRow implements Placement {
  readonly start: TilePos;
  readonly label: string;
  private readonly fit: FurnitureFit;

  constructor(readonly plan: BuildingJSON, readonly floor: Floor, private readonly options: FurnitureOptions) {
    this.options = { ...options };
    const { width, height } = furnitureSize(options);
    if (width > floor.width || height > floor.height) throw new Error("Reduce the size, quantity or gap to fit this floor.");
    this.fit = new FurnitureFit(plan, floor, itemsFor(floor), options);
    this.label = entryFor(options.kind).name + " · " + width + " × " + height;
    this.start = { x: Math.floor((floor.width - width) / 2), y: Math.max(0, floor.spawn.y - height) };
  }

  preview(point: TilePos): PlacementPreview {
    const pieces = artwork(this.options, point);
    const { problem } = this.fit.propose(pieces);
    let hint: string | undefined;
    if (!problem && this.options.kind === "whiteboard") {
      const teams = pieces.map(p => areaAt(this.floor, p.x, p.y)?.department);
      if (teams.some(team => !team)) hint = "Outside a team area, a board is decorative only.";
      else if (teams.length === 1) hint = teams[0] + " whiteboard. Tap or press Enter to place.";
    }
    return { boxes: pieces, artwork: pieces, problem, hint };
  }

  place(point: TilePos): PlacementEdit {
    const pieces = artwork(this.options, point);
    const { next, problem } = this.fit.propose(pieces);
    if (!next) throw new Error(problem!);
    return {
      plan: replaceFloor(this.plan, this.floor, next),
      selection: itemKey({ layer: "furniture", index: this.floor.furniture.length }),
      message: pieces.length === 1 ? "Placed " + entryFor(this.options.kind).name + "." :
        "Placed " + pieces.length + " items. Undo removes the whole row.",
    };
  }
}

export function adjustFurniture(plan: BuildingJSON, item: Item, options: FurnitureOptions): PlacementEdit {
  const { floor, index } = item;
  const prior = floor.furniture[index];
  if (!plan.floors.includes(floor)) throw new Error("The floor changed. Select this item again.");
  if (item.layer !== "furniture" || prior?.kind !== options.kind || options.count !== 1) {
    throw new Error("Select one piece of furniture to edit.");
  }
  const selection = itemKey(item);
  const items = itemsFor(floor);
  const source = items.find(i => itemKey(i) === selection);
  if (!source) throw new Error("Select this item again.");
  if (prior.w === options.w && prior.h === options.h && prior.solid === options.solid) {
    return { plan, selection, message: "Item unchanged." };
  }
  const preserveImportedSolid = isCoveringKind(prior.kind) && prior.solid === true;
  const pieces = artwork(options, prior, preserveImportedSolid);
  const { problem, next } = new FurnitureFit(plan, floor, items, options, source).propose(pieces);
  if (!next) throw new Error(problem!);
  return { plan: replaceFloor(plan, floor, next), selection, message: "Furniture updated." };
}
