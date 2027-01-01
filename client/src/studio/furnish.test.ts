import { describe, expect, it } from "vitest";
import {
  FURNITURE_KINDS, isDeskBody, parseBuilding, type BuildingJSON, type Floor, type FurnitureKind,
} from "@pixeloffice/shared";
import { furniturePlan } from "../game/furniture-plan";
import { StudioDocument, withCollision } from "./document";
import { addFloor, blankOffice } from "./floor-edits";
import {
  CATALOG_ITEMS, furnitureDefaults, furnitureSize, MAX_SIZE, searchFurniture, turnFurniture,
  type FurnitureOptions,
} from "./furniture-catalog";
import { adjustFurniture, FurnitureRow } from "./furnish";
import { editItem, hits, itemKey, itemsFor, moveCheck, shifted } from "./items";

const details = { name: "Library", width: 26, height: 14 };
const blank = () => blankOffice("shared", "Office", details);
const origin = { x: 1, y: 1 };
function tool(plan: BuildingJSON, kind: FurnitureKind, overrides: Partial<FurnitureOptions> = {}) {
  return new FurnitureRow(plan, plan.floors[0], { ...furnitureDefaults(kind), ...overrides });
}
const piece = (f: Floor, index = 0) => itemsFor(f).find(i => i.layer === "furniture" && i.index === index)!;

describe("Studio furniture library", () => {
  it("covers every independent kind once without manufacturing orphaned desks or elevators", () => {
    const expected = FURNITURE_KINDS.filter(kind => !isDeskBody(kind) && kind !== "elevator");
    expect(CATALOG_ITEMS.map(i => i.kind).sort()).toEqual([...expected].sort());
    expect(() => furnitureDefaults("desk-hr")).toThrow("desk");
    expect(() => furnitureDefaults("elevator")).toThrow("link");
    expect(searchFurniture("social", "cafe").length).toBe(4);
    expect(searchFurniture("", " TENNIS table ").map(item => item.kind)).toEqual(["ping-pong-table"]);
    expect(searchFurniture("", "espresso").map(item => item.kind)).toEqual(["coffee-machine"]);
    expect(searchFurniture("decor", "table")).toEqual([]);
    expect(searchFurniture("work", "lamp")).toHaveLength(1);
  });

  it("lists the authored cooperative table under Games with its fixed footprint", () => {
    const [entry] = searchFurniture("games", "stained glass");
    expect(entry).toMatchObject({
      kind: "window-weave-table", name: "Window Weave", w: 2, h: 1, solid: true, resizable: false,
    });
    const edit = tool(blank(), entry.kind).place(origin);
    expect(piece(edit.plan.floors[0]).label).toBe("Window Weave");
    expect(() => tool(blank(), entry.kind, { w: 1 })).toThrow("fixed");
  });

  it("finds one neutral board-game table under its public and legacy names", () => {
    for (const alias of ["Board-game table", " CHESS_table ", "Tic-Tac-Toe", "noughts AND crosses"]) {
      for (const group of ["", "games"]) {
        const results = searchFurniture(group, alias);
        expect(results.map(item => item.kind)).toEqual(["chess-table"]);
        expect(results[0].name).toBe("Board-game table");
        expect(results[0].hint).toContain("Tic-Tac-Toe uses 1 × 1 tiles.");
        expect(results[0].hint).toContain("Other sizes are decorative.");
      }
      expect(searchFurniture("work", alias)).toEqual([]);
    }
  });

  it("labels a stored board-game table consistently in Studio without changing its kind or bounds", () => {
    const floor = blank().floors[0];
    const stored = Object.freeze({ x: 6, y: 3, w: 2, h: 2, solid: true, kind: "chess-table" as const });
    floor.furniture.push(stored);
    expect(piece(floor)).toMatchObject({ layer: "furniture", index: 0, label: "Board-game table",
      x: 6, y: 3, w: 2, h: 2, obstacle: "chess-table", artwork: [0] });
    expect(floor.furniture).toEqual([stored]);
  });

  it.each(CATALOG_ITEMS)("places $kind at exactly its displayed size and collision", entry => {
    const doc = new StudioDocument(blank());
    const before = doc.export();
    const placement = tool(doc.plan, entry.kind);
    const preview = placement.preview(origin);
    expect(preview.problem).toBeNull();
    const edit = placement.place(origin);
    expect(doc.export()).toBe(before);
    doc.apply(edit.plan);
    const floor = doc.plan.floors[0];
    expect(edit.selection).toBe(itemKey(piece(floor)));
    expect(floor.furniture).toEqual(preview.artwork);
    expect(floor.furniture).toEqual([{
      ...origin, kind: entry.kind, w: entry.w, h: entry.h, solid: entry.solid,
    }]);
    expect(floor.solid.flat().filter(Boolean)).toHaveLength(entry.solid ? entry.w * entry.h : 0);
    expect(doc.validate()).toEqual([]);
    expect(parseBuilding(JSON.parse(doc.export()))).toEqual(doc.plan);
    doc.undo();
    expect(doc.export()).toBe(before);
    doc.redo();
    expect(doc.plan).toBe(edit.plan);
  });

  it.each(CATALOG_ITEMS.filter(item => item.turns))("turns $kind with a real frame and matching bounds", entry => {
    const options = furnitureDefaults(entry.kind);
    const rotated = turnFurniture(options);
    expect(rotated).toMatchObject({ w: entry.h, h: entry.w });
    expect(turnFurniture(rotated)).toEqual(options);
    const plan = blank();
    const placement = tool(plan, entry.kind, rotated);
    const edge = { x: details.width - rotated.w, y: details.height - rotated.h };
    expect(placement.preview({ ...edge, x: edge.x + 1 }).problem).toContain("floor");
    const floor = parseBuilding(placement.place(edge).plan).floors[0];
    const { frame, footprint, image } = furniturePlan(floor.furniture).pieces[0];
    expect(frame).toMatchObject({ w: rotated.w, h: rotated.h });
    expect(image).toEqual(footprint);
    expect(floor.solid[edge.y][edge.x]).toBe(entry.solid);
    expect(floor.solid.at(-1)?.at(-1)).toBe(entry.solid);
  });

  it("checks quantities, size and supported orientations before constructing copies", () => {
    const plan = blank();
    expect(() => turnFurniture(furnitureDefaults("pool-table"))).toThrow("turned");
    expect(() => tool(plan, "ping-pong-table", { w: 2, h: 3 })).toThrow("fixed");
    expect(() => tool(plan, "chair", { solid: true })).toThrow("movement");
    for (const w of [0, -1, 1.5, Infinity, NaN, MAX_SIZE + 1]) {
      expect(() => tool(plan, "rug", { w })).toThrow("dimensions");
    }
    for (const count of [0, 1.1, NaN, 129]) expect(() => tool(plan, "sofa", { count })).toThrow("quantity");
    expect(() => tool(plan, "plant", { gap: -1 })).toThrow("spacing");
    expect(() => tool(plan, "plant", { count: 8, gap: 4 })).toThrow("fit");
    expect(furnitureSize({ ...furnitureDefaults("table"), count: 3, gap: 1, axis: "down" })).toMatchObject({
      width: 3, height: 8,
    });
  });
});

describe("placing and editing furniture", () => {
  it("adds a whole row in one edit, leaving gaps and metadata alone", () => {
    const doc = new StudioDocument(blank());
    const original = doc.plan;
    const options = { ...turnFurniture(furnitureDefaults("sofa")), count: 3, gap: 2 };
    const placement = new FurnitureRow(doc.plan, doc.plan.floors[0], options);
    options.gap = 0;
    const preview = placement.preview({ x: 10, y: 7 });
    expect(preview.problem).toContain("Arrival point");
    expect(() => placement.place({ x: 10, y: 7 })).toThrow("Arrival");
    expect(doc.canUndo).toBe(false);
    doc.apply(placement.place(origin).plan);
    const f = doc.plan.floors[0];
    expect(f.furniture.map(p => [p.x, p.y, p.w, p.h])).toEqual([[1, 1, 1, 3], [4, 1, 1, 3], [7, 1, 1, 3]]);
    expect(f.solid[2].slice(1, 8)).toEqual([true, false, false, true, false, false, true]);
    expect(f.anchors).toBe(original.floors[0].anchors);
    expect(f.solid[0]).toBe(original.floors[0].solid[0]);
    doc.undo();
    expect(doc.plan).toBe(original);
    expect(doc.canUndo).toBe(false);
  });

  it("places floor coverings beneath furniture and keeps the two mounted pairs distinct", () => {
    const input = blank();
    input.floors[0] = withCollision({ ...input.floors[0], walls: [origin, { x: 2, y: 1 }] });
    const board = tool(input, "whiteboard");
    expect(board.preview(origin).hint).toContain("decorative");
    let plan = board.place(origin).plan;
    const at = { x: 2, y: 6 };
    plan = tool(plan, "coffee-machine").place(at).plan;
    plan = tool(plan, "counter", { w: 4 }).place(at).plan;
    expect(() => tool(plan, "coffee-machine").place(at)).toThrow("Coffee");
    expect(() => tool(plan, "plant").place(origin)).toThrow("clear");
    plan = tool(plan, "rug").place(at).plan;
    const f = parseBuilding(plan).floors[0];
    expect(itemsFor(f).filter(i => hits(i, at)).map(i => i.label)).toEqual(["Coffee machine", "Counter", "Rug"]);
    expect(() => tool(plan, "door-mat").place(at)).toThrow("Rug");
    const cleared = editItem(plan, piece(plan.floors[0], 1), null).floors[0];
    expect(cleared.solid[at.y][at.x]).toBe(true);
    expect(cleared.furniture.map(p => p.kind)).toEqual(["whiteboard", "counter", "rug"]);
  });

  it("allows a loose seat at a standing spot without changing capacity or losing a desk seat", () => {
    const plan = blank();
    const f = plan.floors[0];
    f.areas.push({ ...origin, name: "Iris", type: "MEETING_ROOM", w: 4, h: 4 });
    f.anchors.Iris = [origin];
    f.desks.push({ x: 6, y: 2, seatX: 7, seatY: 3, department: "HR" });
    f.furniture.push({ kind: "desk-hr", x: 6, y: 2, w: 2, h: 1, solid: true });
    plan.floors[0] = withCollision(f);
    const edited = tool(plan, "beanbag").place(origin).plan;
    expect(edited.floors[0].anchors).toBe(f.anchors);
    expect(parseBuilding(edited).floors[0].anchors.Iris).toHaveLength(1);
    expect(() => tool(edited, "chair").place(origin)).toThrow("Beanbag");
    expect(() => tool(edited, "chair").place({ x: 7, y: 3 })).toThrow("seat");
    const chair = piece(edited.floors[0], 1);
    expect(() => adjustFurniture(edited, chair, { ...furnitureDefaults("beanbag"), solid: true })).toThrow("spot");
    expect(() => editItem(edited, chair, { x: 7, y: 3 })).toThrow("seat");
    const moved = editItem(edited, chair, { x: 3, y: 4 });
    const next = adjustFurniture(moved, piece(moved.floors[0], 1), { ...furnitureDefaults("beanbag"), solid: true });
    expect(parseBuilding(next.plan).floors[0].solid[4][3]).toBe(true);
    expect(next.plan.floors[0].desks).toBe(f.desks);
    expect(() => adjustFurniture(next.plan, chair, furnitureDefaults("beanbag"))).toThrow("again");
  });

  it("protects a landing, collision-only tile, portal and the final path to a team", () => {
    const plan = addFloor(blank(), "studio", details);
    const f = plan.floors[0];
    f.spawn = { x: 1, y: 6 };
    f.areas.push({ x: 20, y: 1, w: 5, h: 9, name: "Art", type: "DEPARTMENT", department: "Design" });
    plan.floors[1].portals.push({ kind: "stairs", ...origin, toFloorId: f.id, toX: 3, toY: 3 });
    f.portals.push({ kind: "stairs", x: 4, y: 5, toFloorId: "studio", toX: 0, toY: 1 });
    f.collisionOnly = [{ x: 3, y: 4 }];
    plan.floors[0] = withCollision(f);
    const plant = tool(plan, "plant");
    expect(plant.preview({ x: 3, y: 3 }).problem).toContain("landing");
    expect(plant.preview({ x: 3, y: 4 }).problem).toContain("Collision");
    expect(plant.preview({ x: 4, y: 5 }).problem).toContain("Stairs");
    const stop = { x: 10, y: 0 };
    const row = tool(plan, "plant", { count: f.height, axis: "down" });
    expect(row.preview(stop).problem).toContain("cut off Art");
    expect(() => row.place(stop)).toThrow("Art");
    expect(tool(plan, "whiteboard").preview({ x: 22, y: 1 }).hint).toContain("Design");
    const end = tool(plan, "bookshelf", { h: f.height - 1 }).place(stop).plan;
    const pieceAt = piece(end.floors[0]);
    const extend = { ...furnitureDefaults("bookshelf"), h: f.height };
    expect(() => adjustFurniture(end, pieceAt, extend)).toThrow("Art");
    const withPlant = tool(end, "plant").place(origin).plan;
    const all = itemsFor(withPlant.floors[0]);
    const moving = all.find(i => i.layer === "furniture" && i.index === 1)!;
    const check = moveCheck(withPlant, moving, all);
    const lastTile = { x: stop.x, y: f.height - 1 };
    expect(check(shifted(moving, lastTile))).toContain("Art");
    expect(check(shifted(moving, { x: 3, y: 3 }))).toContain("landing");
    expect(check(shifted(moving, { x: 5, y: 8 }))).toBeNull();
    expect(() => editItem(withPlant, moving, lastTile)).toThrow("Art");
  });

  it("supports an exact no-op, independent copy and resize without reordering imported artwork", () => {
    const input = blank();
    const f = input.floors[0];
    f.furniture.push({ ...origin, kind: "sofa", w: 1, h: 4, solid: true },
      { kind: "plant", w: 2, h: 2, solid: true, x: 8, y: 2 });
    input.floors[0] = withCollision(f);
    const doc = new StudioDocument(input);
    const saved = doc.export();
    const floor = doc.plan.floors[0];
    const original = piece(floor);
    const options = furnitureDefaults("sofa", floor.furniture[0]);
    expect(adjustFurniture(doc.plan, original, options).plan).toBe(doc.plan);
    expect(() => adjustFurniture(doc.plan, original, { ...options, count: 2 })).toThrow("one piece");
    expect(() => tool(doc.plan, "plant", { w: 2, h: 2 })).toThrow("fixed");
    doc.apply(adjustFurniture(doc.plan, original, turnFurniture(options)).plan);
    const copied = new FurnitureRow(doc.plan, doc.plan.floors[0], options).place({ x: 15, y: 1 });
    doc.apply(copied.plan);
    expect(doc.plan.floors[0].furniture[1]).toBe(floor.furniture[1]);
    expect(doc.plan.floors[0].furniture.map(p => [p.w, p.h])).toEqual([[4, 1], [2, 2], [1, 4]]);
    expect(doc.validate()).toEqual([]);
    doc.undo();
    doc.undo();
    expect(doc.export()).toBe(saved);
  });
});
