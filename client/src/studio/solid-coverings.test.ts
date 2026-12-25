import { describe, expect, it } from "vitest";
import { parseBuilding, type BuildingJSON, type Floor, type Furniture, type FurnitureKind } from "@pixeloffice/shared";
import { StudioDocument, readPlanFile, withCollision } from "./document";
import { addFloor, blankOffice } from "./floor-edits";
import { editItem, itemsFor, moveCheck, shifted } from "./items";
import { furnitureDefaults } from "./furniture-catalog";
import { FurnitureRow, adjustFurniture } from "./furnish";
import { DeskRow, deskDefaults, workstation } from "./desks";
import { RoomPlacement } from "./rooms";
import { LinkPlacement } from "./floor-link";
import { FurnitureFit } from "./furniture-fit";

const dimensions = { name: "Ground", width: 18, height: 14 };
const kinds = ["rug", "door-mat"] as const;
type Kind = typeof kinds[number];
const at = { x: 2, y: 2 }, far = { x: 3, y: 3 };
const blank = () => blankOffice("cover-repair", "Office", dimensions);
const covering = (kind: Kind, solid: boolean): Furniture => ({ kind, solid, ...at, w: 2, h: 2 });
const plant = { kind: "plant", solid: true, x: 11, y: 2, w: 1, h: 1 } as const;
const floorOf = (doc: StudioDocument) => doc.plan.floors[0];
const pick = (floor: Floor, index = 0) => itemsFor(floor).find(item => item.layer === "furniture" && item.index === index)!;
const codes = (doc: StudioDocument) => doc.validate().map(error => error.code);
function row(plan: BuildingJSON, kind: FurnitureKind, options = furnitureDefaults(kind)) {
  return new FurnitureRow(plan, plan.floors[0], options);
}
function docWith(kind: Kind, solid: boolean, extras: Partial<Floor> = {}) {
  const plan = blank();
  const f = plan.floors[0];
  plan.floors[0] = withCollision({ ...f, spawn: { x: 14, y: 10 }, furniture: [covering(kind, solid)], ...extras });
  return new StudioDocument(plan);
}
function untouched(doc: StudioDocument, before: string) {
  expect(doc.export()).toBe(before);
  expect(doc.canUndo).toBe(false);
  expect(doc.dirty).toBe(false);
}

describe.each(kinds)("imported %s collision repair", kind => {
  const display = kind === "rug" ? "Rug" : "Door mat";

  it("rejects moving the actual malformed covering onto a wall at a non-origin tile before preview or history commit", () => {
    const doc = docWith(kind, true, { walls: [{ x: 6, y: 3 }], furniture: [plant, covering(kind, true)] });
    const before = doc.export();
    expect(codes(doc)).toEqual(["FURNITURE_SOLID"]);
    const floor = floorOf(doc), all = itemsFor(floor), item = all.find(i => i.layer === "furniture" && i.index === 1)!;
    const target = { x: 5, y: 2 };
    expect(moveCheck(doc.plan, item, all)(shifted(item, target))).toContain("Wall");
    expect(() => doc.apply(editItem(doc.plan, item, target))).toThrow("Wall");
    untouched(doc, before);
    expect(codes(doc)).toEqual(["FURNITURE_SOLID"]);
  });

  it("rejects creating or moving an ordinary obstacle onto the stationary malformed cover's non-origin cell", () => {
    const doc = docWith(kind, true, { furniture: [covering(kind, true), plant] });
    const before = doc.export();
    const proposed = row(doc.plan, "plant");
    expect(proposed.preview(far).problem).toContain(display);
    expect(() => doc.apply(proposed.place(far).plan)).toThrow(display);
    const floor = floorOf(doc), all = itemsFor(floor), item = all.find(i => i.layer === "furniture" && i.index === 1)!;
    expect(moveCheck(doc.plan, item, all)(shifted(item, far))).toContain(display);
    expect(() => doc.apply(editItem(doc.plan, item, far))).toThrow(display);
    untouched(doc, before);
  });

  it("protects desk body and seat and a new room perimeter against the imported cover", () => {
    const doc = docWith(kind, true);
    const before = doc.export();
    const f = floorOf(doc);
    const desk = new DeskRow(doc.plan, f, deskDefaults());
    for (const target of [far, { x: far.x, y: 1 }]) {
      expect(desk.preview(target).problem).toContain(display);
      expect(() => doc.apply(desk.place(target).plan)).toThrow(display);
    }
    const room = new RoomPlacement(doc.plan, f, {
      kind: "meeting", name: "Meeting", department: "Design", door: "bottom", w: 7, h: 6, furnished: false,
    });
    expect(room.preview(far).problem).toContain(display);
    expect(() => doc.apply(room.place(far).plan)).toThrow(display);
    untouched(doc, before);
  });

  it("retains covering-to-covering stacking checks in both directions", () => {
    const other = kind === "rug" ? "door-mat" : "rug";
    const solid = docWith(kind, true), walkable = docWith(kind, false);
    expect(row(solid.plan, other, { ...furnitureDefaults(other), w: 2, h: 2 }).preview(far).problem).toContain(display);
    const f = floorOf(walkable);
    const fit = new FurnitureFit(walkable.plan, f, itemsFor(f), { kind: other, solid: true });
    expect(fit.propose([{ kind: other, solid: true, ...far, w: 1, h: 1 }]).problem).toContain(display);
    expect(() => row(walkable.plan, kind, { ...furnitureDefaults(kind), solid: true })).toThrow("movement");
  });

  it("does not let preview reuse a walkable occupancy index for a solid or different-kind proposal", () => {
    const doc = docWith(kind, true, { walls: [{ x: 6, y: 3 }] });
    const f = floorOf(doc);
    const fit = new FurnitureFit(doc.plan, f, itemsFor(f), { kind, solid: false });
    const shape = { ...covering(kind, false), x: 5, y: 2 };
    expect(fit.propose([shape]).problem).toBeNull();
    for (const part of [{ ...shape, solid: true }, { ...shape, kind: "plant" as const }]) {
      expect(fit.propose([part])).toEqual({ problem: "Check the furniture type and collision behavior." });
    }
  });

  it("allows lossless safe moves/resizes, rejects a blocked expansion and permits only explicit correction", () => {
    const doc = docWith(kind, true, { walls: [{ x: 4, y: 3 }], collisionOnly: [{ x: 0, y: 12 }] });
    const before = doc.export();
    const source = pick(floorOf(doc));
    const expand = { ...furnitureDefaults(kind, floorOf(doc).furniture[0]), w: 3, h: 2 };
    expect(() => doc.apply(adjustFurniture(doc.plan, source, expand).plan)).toThrow("Wall");
    untouched(doc, before);
    const target = { x: 8, y: 2 };
    const moved = editItem(doc.plan, source, target);
    doc.apply(moved);
    expect(floorOf(doc).furniture[0]).toEqual({ ...covering(kind, true), ...target });
    expect(floorOf(doc).solid[3][3]).toBe(false);
    expect(floorOf(doc).solid[3][9]).toBe(true);
    const resized = adjustFurniture(doc.plan, pick(floorOf(doc)), expand);
    doc.apply(resized.plan);
    expect(floorOf(doc).furniture[0]).toMatchObject({ ...target, w: 3, h: 2, solid: true });
    expect(floorOf(doc).solid[3][10]).toBe(true);
    expect(codes(doc)).toEqual(["FURNITURE_SOLID"]);
    expect(floorOf(doc).collisionOnly).toEqual([{ x: 0, y: 12 }]);
    expect(floorOf(doc).solid[12][0]).toBe(true);
    expect(readPlanFile(doc.export())).toEqual(doc.plan);
    expect(() => parseBuilding(JSON.parse(doc.export()))).toThrow();
    const repaired = adjustFurniture(doc.plan, pick(floorOf(doc)), { ...expand, solid: false });
    doc.apply(repaired.plan);
    expect(codes(doc)).toEqual([]);
    expect(parseBuilding(JSON.parse(doc.export()))).toEqual(doc.plan);
    doc.undo();
    expect(floorOf(doc).furniture[0].solid).toBe(true);
    expect(codes(doc)).toEqual(["FURNITURE_SOLID"]);
    doc.undo();
    doc.undo();
    expect(doc.export()).toBe(before);
    expect(doc.canUndo).toBe(false);
    doc.apply(editItem(doc.plan, pick(floorOf(doc)), null));
    expect(codes(doc)).toEqual([]);
    expect(floorOf(doc).solid[12][0]).toBe(true);
    doc.undo();
    expect(doc.export()).toBe(before);
  });

  it("preserves valid walkable underlays below fixtures, desk body and seat in either ordering", () => {
    const doc = docWith(kind, false);
    const ordinary = row(doc.plan, "plant").place(far).plan;
    expect(parseBuilding(ordinary).floors[0].furniture).toHaveLength(2);
    const desk = new DeskRow(doc.plan, floorOf(doc), deskDefaults()).place(at).plan;
    expect(parseBuilding(desk).floors[0].desks).toHaveLength(1);
    let plan = blank();
    const fixture = workstation("Design", "belowLeft", at.x, at.y);
    plan.floors[0] = withCollision({ ...plan.floors[0], desks: [fixture.desk], furniture: fixture.furniture });
    const underlay = row(plan, kind, { ...furnitureDefaults(kind), w: 2, h: 2 }).place(at).plan;
    expect(parseBuilding(underlay).floors[0].furniture).toHaveLength(3);
    expect(underlay.floors[0].solid[at.y][at.x]).toBe(true);
    expect(underlay.floors[0].solid[far.y][at.x]).toBe(false);
  });

  it("protects an existing portal, incoming landing and authored collision-only tile without modifying another floor", () => {
    const p = addFloor(blank(), "upper", { ...dimensions, name: "Upper" });
    const [f, upper] = p.floors;
    f.portals.push({ kind: "stairs", x: 6, y: 3, toFloorId: upper.id, toX: 3, toY: 3 });
    upper.portals.push({ kind: "stairs", x: 6, y: 3, toFloorId: f.id, toX: 9, toY: 3 });
    f.furniture.push(covering(kind, true));
    f.collisionOnly = [{ x: 1, y: 12 }];
    p.floors[0] = withCollision(f);
    const doc = new StudioDocument(p), floor = floorOf(doc);
    const all = itemsFor(floor), item = all.find(i => i.layer === "furniture" && i.index === 0)!, before = doc.export(), other = doc.plan.floors[1];
    const check = moveCheck(doc.plan, item, all);
    for (const [target, expected] of [
      [{ x: 5, y: 2 }, "Stairs"], [{ x: 8, y: 2 }, "landing"], [{ x: 0, y: 11 }, "Collision only"],
    ] as const) {
      expect(check(shifted(item, target))).toContain(expected);
      expect(() => doc.apply(editItem(doc.plan, item, target))).toThrow(expected);
    }
    untouched(doc, before);
    doc.apply(editItem(doc.plan, item, { x: 11, y: 3 }));
    expect(doc.plan.floors[1]).toBe(other);
    expect(floorOf(doc).furniture[0].solid).toBe(true);
  });

  it("does not bypass authored solid covering occupancy when a repairable grid falsely opens it", () => {
    const plan = addFloor(blank(), "upper", { ...dimensions, name: "Upper" });
    const [f] = plan.floors;
    // Deliberately inconsistent source: the review gate still blocks commits,
    // but the geometry tool itself must not infer the mat is walkable.
    f.furniture.push(covering(kind, true));
    const doc = new StudioDocument(plan);
    expect(doc.collision).not.toBeNull();
    const entrance = new LinkPlacement(doc.plan, { from: doc.plan.floors[0], to: doc.plan.floors[1],
      kind: "stairs", paired: false });
    expect(() => entrance.place(far)).toThrow(display);
    const reverse = new LinkPlacement(doc.plan, { from: doc.plan.floors[1], to: doc.plan.floors[0],
      kind: "stairs", paired: false });
    expect(reverse.place({ x: 1, y: 1 })).toBeNull();
    expect(() => reverse.place(far)).toThrow(display);
    expect(doc.canUndo).toBe(false);
  });
});

it("never converts legacy grid-only cells or a malformed covering as a side effect of an edit", () => {
  const versioned = blank();
  const { schemaVersion: _version, ...legacy } = versioned;
  legacy.floors[0].furniture.push(covering("rug", true));
  legacy.floors[0] = withCollision(legacy.floors[0]);
  legacy.floors[0].solid[12][0] = true;
  const doc = new StudioDocument(legacy), before = doc.export();
  expect(doc.collision?.preserve).toBe(1);
  const moved = editItem(doc.plan, pick(floorOf(doc)), { x: 8, y: 2 });
  expect(() => doc.apply(moved)).toThrow("Review the imported collision grid");
  untouched(doc, before);
  doc.convertCollision();
  expect(floorOf(doc).collisionOnly).toEqual([{ x: 0, y: 12 }]);
  expect(floorOf(doc).furniture[0].solid).toBe(true);
  const explicit = doc.export();
  doc.apply(editItem(doc.plan, pick(floorOf(doc)), { x: 8, y: 2 }));
  expect(floorOf(doc).solid[12][0]).toBe(true);
  expect(floorOf(doc).furniture[0].solid).toBe(true);
  doc.undo();
  expect(doc.export()).toBe(explicit);
  doc.undo();
  expect(doc.export()).toBe(before);
});
