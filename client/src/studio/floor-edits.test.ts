import { describe, expect, it } from "vitest";
import {
  buildDefaultBuilding, entryFloor, floorById, LAYOUT_LIMITS, parseBuilding, type BuildingJSON, type Floor,
} from "@pixeloffice/shared";
import { StudioDocument, withCollision } from "./document";
import {
  addFloor, blankOffice, clippedItems, linksTo, officeSettings, orderedFloors, removeFloor, updateFloor,
} from "./floor-edits";
import { editItem, itemsFor } from "./items";

const ground = { name: "Lobby", width: 11, height: 8 };
const office = () => blankOffice("atlas", "Atlas", ground);

describe("local offices and floor settings", () => {
  it("builds a playable office at custom dimensions with a stable, independent entrance", () => {
    const doc = StudioDocument.unsaved(office());
    expect(doc.dirty).toBe(true);
    expect(doc.validate()).toEqual([]);
    expect(entryFloor(doc.plan)).toMatchObject({ ...ground, spawn: { x: 5, y: 4 } });
    doc.apply(addFloor(doc.plan, "upstairs", { ...ground, width: 1, height: 1 }));
    expect(doc.plan.floors[1]).toMatchObject({ spawn: { x: 0, y: 0 }, solid: [[false]] });
    expect(doc.validate().map(e => e.code)).toEqual(["NO_ROUTE", "NO_RETURN"]);
    doc.apply(officeSettings(doc.plan, "New name", "upstairs", "reception-first"));
    const entrance = entryFloor(doc.plan)!;
    doc.apply(updateFloor(doc.plan, entrance, { ...ground, name: "Garden" }, 0));
    expect(doc.plan).toMatchObject({ id: "atlas", name: "New name", entryFloorId: "upstairs", arrivalPolicy: "reception-first" });
    expect(entryFloor(doc.plan)).toMatchObject({ id: "upstairs", name: "Garden", index: 0 });
    doc.undo();
    expect(entryFloor(doc.plan)).toBe(entrance);
    doc.undo();
    expect(entryFloor(doc.plan)?.id).toBe("ground");
    doc.undo();
    expect(doc.dirty).toBe(true);
    expect(parseBuilding(JSON.parse(doc.export()))).toEqual(office());
    doc.redo();
    doc.markSaved(doc.plan);
    expect(doc.dirty).toBe(false);
  });

  it("keeps legacy entrance semantics across stack edits, including sparse basement numbers", () => {
    const plan: BuildingJSON = {
      id: "legacy", name: "Legacy",
      floors: [{ ...office().floors[0], index: 7 }, { ...office().floors[0], id: "b", index: -2 }],
    };
    expect(entryFloor(plan)?.id).toBe("b");
    expect(officeSettings(plan, plan.name, "b", "desk-first")).toBe(plan);
    expect(updateFloor(plan, plan.floors[0], ground, 1)).toBe(plan);
    const next = updateFloor(plan, plan.floors[0], ground, 0);
    expect(orderedFloors(next).map(f => [f.id, f.index])).toEqual([["ground", -2], ["b", 7]]);
    expect(next.entryFloorId).toBe("b");
    expect(addFloor(plan, "floor-2", ground).entryFloorId).toBe("b");
    expect(plan.entryFloorId).toBeUndefined();
    expect(plan.floors[0].index).toBe(7);
  });

  it("duplicates all layers and outgoing links without pairing or mutating either original floor", () => {
    const doc = new StudioDocument(buildDefaultBuilding());
    const original = doc.export();
    const source = doc.plan.floors[1];
    const details = { ...source, name: "Satellite" };
    doc.apply(addFloor(doc.plan, "copy", details, source));
    const copy = floorById(doc.plan, "copy")!;
    expect(copy).toEqual({ ...source, id: "copy", name: "Satellite", index: 3 });
    expect(linksTo(doc.plan, copy)).toEqual([]);
    expect(doc.validate().map(e => e.code)).toEqual(["NO_ROUTE"]);
    const item = itemsFor(copy).find(i => i.layer === "desk")!;
    doc.apply(editItem(doc.plan, item, null));
    expect(floorById(doc.plan, "copy")!.desks.length).toBe(source.desks.length - 1);
    expect(doc.plan.floors[1]).toBe(source);
    doc.undo();
    doc.undo();
    expect(doc.export()).toBe(original);
  });

  it("retains undo for a reorder without charging every unchanged layer against history", () => {
    const doc = new StudioDocument(buildDefaultBuilding(), 80, 10_000);
    const previous = doc.plan;
    const last = previous.floors[2];
    doc.apply(updateFloor(previous, last, last, 0));
    expect(doc.plan.floors[0].desks).toBe(last.desks);
    expect(doc.historyCost).toBeLessThan(10_000);
    expect(doc.canUndo).toBe(true);
    doc.undo();
    expect(doc.plan).toBe(previous);
  });

  it("enforces the combined tile budget before expanding, adding or copying a floor", () => {
    const maximum = { ...ground, width: LAYOUT_LIMITS.side, height: LAYOUT_LIMITS.side };
    let plan = office();
    const count = Math.floor(LAYOUT_LIMITS.tiles / maximum.width / maximum.height);
    for (let i = 0; i < count; i++) plan = addFloor(plan, "large-" + i, maximum);
    expect(() => updateFloor(plan, plan.floors[0], maximum, 0)).toThrow("tiles across all floors");
    expect(() => addFloor(plan, "overflow", maximum)).toThrow("tiles across all floors");
    expect(() => addFloor(plan, "copy", maximum, plan.floors[1])).toThrow("tiles across all floors");
    expect(plan.floors[0]).toMatchObject(ground);
  });

  it("blocks removal of the entrance, the final floor and floors with incoming links", () => {
    const plan = buildDefaultBuilding();
    expect(() => removeFloor(plan, plan.floors[2])).toThrow("entrance");
    expect(() => removeFloor(plan, plan.floors[0])).toThrow("incoming links");
    const single = office();
    expect(() => removeFloor(single, single.floors[0])).toThrow("at least one");
    const pair = addFloor(single, "second", ground);
    expect(removeFloor(pair, pair.floors[1])).toEqual(single);
    expect(() => officeSettings(pair, "Office", "missing", "desk-first")).toThrow("entrance");
    expect(() => addFloor(pair, "second", ground)).toThrow("already in use");
    expect(() => updateFloor(pair, pair.floors[0], ground, 3)).toThrow("position");
  });

  it("rejects invalid sizes and stable-ID mistakes before allocation or history mutation", () => {
    const doc = new StudioDocument(office());
    for (const width of [0, -1, 1.5, NaN, Infinity, LAYOUT_LIMITS.side + 1]) {
      expect(() => addFloor(doc.plan, "b", { ...ground, width })).toThrow("dimensions");
    }
    expect(() => updateFloor(doc.plan, office().floors[0], ground, 0)).toThrow("again");
    expect(() => doc.apply(addFloor(doc.plan, "b", { ...ground, name: "   " }))).toThrow();
    expect(doc.dirty || doc.canUndo).toBe(false);
    for (let i = 1; i < LAYOUT_LIMITS.floors; i++) doc.apply(addFloor(doc.plan, String(i), ground));
    expect(() => addFloor(doc.plan, "extra", ground)).toThrow("floor limit");
  });
});

describe("non-destructive resizing", () => {
  it("previews crossed footprints, offset seats, arrival markers and other floors’ landings", () => {
    const plan = addFloor(office(), "annex", ground);
    const [start, annex] = plan.floors;
    start.portals.push({ x: 1, y: 1, kind: "elevator", toFloorId: "annex", toX: 10, toY: 7 });
    const body = { x: 7, y: 3 };
    const decorated: Floor = withCollision({
      ...annex,
      desks: [{ ...body, seatX: 9, seatY: 3, department: "Design" }],
      furniture: [
        { ...body, kind: "desk", w: 2, h: 1, solid: true },
        { x: 8, y: 5, kind: "rug", w: 2, h: 2, solid: false },
      ],
      walls: [{ x: 9, y: 1 }], collisionOnly: [{ x: 10, y: 2 }],
      portals: [{ x: 10, y: 5, kind: "stairs", toFloorId: start.id, toX: 5, toY: 4 }],
      areas: [{ name: "Nook", type: "MEETING_ROOM", x: 8, y: 0, w: 3, h: 1 }],
      anchors: { Nook: [{ x: 9, y: 0 }] },
    });
    plan.floors[1] = decorated;
    const doc = new StudioDocument(plan);
    expect(doc.validate()).toEqual([]);
    const floor = doc.plan.floors[1];
    const clipped = clippedItems(doc.plan, floor, 9, 8);
    for (const label of ["desk seat", "Rug", "Wall", "Collision only", "Stairs", "Nook at", "spot", "Landing from Lobby"]) {
      expect(clipped.some(s => s.includes(label))).toBe(true);
    }
    expect(clippedItems(doc.plan, floor, 11, 7)).toEqual(["Landing from Lobby at 10, 7 (would lose row 7)"]);
    expect(clippedItems(doc.plan, floor, 5, 4)).toContain("Arrival point at 5, 4");
    expect(() => updateFloor(doc.plan, floor, { ...ground, height: 7 }, 1)).toThrow("Landing");
    expect(doc.dirty).toBe(false);
    doc.apply(updateFloor(doc.plan, floor, { ...ground, width: 20 }, 1));
    const expanded = doc.plan.floors[1];
    expect(expanded.solid[1].length).toBe(20);
    expect(expanded.solid[1][9]).toBe(true);
    expect(expanded.solid[1][19]).toBe(false);
    expect(expanded.anchors).toBe(floor.anchors);
    expect(doc.validate()).toEqual([]);
    doc.apply(updateFloor(doc.plan, expanded, ground, 1));
    expect(doc.plan.floors[1]).toEqual(floor);
  });
});
