import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, deriveCollision, validateLayout, type BuildingJSON, type Floor } from "@pixeloffice/shared";
import { readPlanFile, replaceFloor, StudioDocument, withCollision } from "./document";
import { blockedBy, editItem, hits, itemsFor, shifted } from "./items";

function custom(): BuildingJSON {
  const floor: Floor = {
    id: "one/A", name: "Upstairs", index: 9, width: 12, height: 10,
    spawn: { x: 1, y: 1 }, portals: [],
    areas: [{ name: "__proto__", type: "MEETING_ROOM", x: 1, y: 2, w: 8, h: 6 }],
    anchors: { ["__proto__"]: [{ x: 5, y: 7 }, { x: 4, y: 6 }] },
    collisionOnly: [{ x: 9, y: 9 }],
    walls: [{ x: 0, y: 3 }, { x: 0, y: 2 }, { x: 1, y: 3 }],
    desks: [{ x: 3, y: 4, seatX: 5, seatY: 4, department: "Engineering" }],
    furniture: [
      { kind: "chair-engineering", solid: false, x: 5, y: 4, w: 1, h: 1 },
      { kind: "rug", solid: false, x: 2, y: 3, w: 5, h: 3 },
      { kind: "desk", solid: true, x: 3, y: 4, w: 2, h: 1 },
      { kind: "counter", solid: true, x: 9, y: 2, w: 3, h: 1 },
      { kind: "coffee-machine", solid: true, x: 10, y: 2, w: 1, h: 1 },
      { kind: "whiteboard", solid: true, x: 0, y: 3, w: 2, h: 1 },
    ], solid: [],
  };
  floor.solid = deriveCollision(floor);
  return { id: "one/A", name: "Our plan", schemaVersion: 1, entryFloorId: floor.id,
    arrivalPolicy: "reception-first", floors: [floor] };
}

describe("Map Studio document", () => {
  it.each([buildDefaultBuilding(), custom()])("opens and exports every layer, order and field in $name", source => {
    const active = new StudioDocument(source);
    expect(JSON.parse(active.export())).toStrictEqual(source);
    const editor = new StudioDocument(readPlanFile(JSON.stringify(source)));
    expect(editor.plan).toStrictEqual(source);
    expect(editor.plan.floors[0]).not.toBe(source.floors[0]);
    expect(editor.validate()).toEqual([]);
    for (const floor of editor.plan.floors) itemsFor(floor);
    expect(JSON.parse(editor.export())).toStrictEqual(source);
    expect(() => { editor.plan.floors[0].walls.pop(); }).toThrow();
    expect(editor.dirty).toBe(false);
  });

  it("rejects malformed, oversized, incompatible and duplicate room imports", () => {
    expect(() => readPlanFile("{")).toThrow(/valid JSON/);
    expect(() => readPlanFile(" ".repeat(4194305))).toThrow(/4 MiB/);
    const input = custom();
    expect(() => readPlanFile(JSON.stringify({ ...input, future: true }))).toThrow(/future/);
    const f = input.floors[0];
    f.areas.push({ ...f.areas[0], name: " __PROTO__ " });
    expect(() => readPlanFile(JSON.stringify(input))).toThrow(/unique/);
  });

  it("rejects nested fields it cannot round-trip in both an active response and a file", () => {
    const source = custom();
    Object.assign(source.floors[0].furniture[0], { facing: "east" });
    expect(() => new StudioDocument(source)).toThrow(/Unsupported field.*furniture.*facing/);
    expect(() => readPlanFile(JSON.stringify(source))).toThrow(/Unsupported field.*furniture.*facing/);
  });

  it("repairs a broken lift and its solid artwork together, including undo and redo", () => {
    const source = custom();
    const floor = source.floors[0];
    floor.portals.push({ x: 2, y: 2, toFloorId: "missing", toX: 1, toY: 1, kind: "elevator" });
    floor.furniture.push({ x: 2, y: 2, kind: "elevator", w: 1, h: 1, solid: true });
    floor.solid = deriveCollision(floor);
    const doc = new StudioDocument(source);
    const before = doc.plan;
    const portal = itemsFor(before.floors[0]).find(i => i.layer === "portal")!;
    doc.apply(editItem(before, portal, null));
    expect(doc.plan.floors[0].solid[2][2]).toBe(false);
    expect(doc.plan.floors[0].solid[3]).toBe(before.floors[0].solid[3]);
    expect(doc.collision).toBeNull();
    expect(doc.validate()).toEqual([]);
    doc.undo();
    expect(doc.plan).toStrictEqual(source);
    expect(doc.plan.floors[0].solid[2][2]).toBe(true);
    doc.redo();
    expect(doc.validate()).toEqual([]);
    doc.apply(editItem(doc.plan, itemsFor(doc.plan.floors[0]).find(i => i.layer === "desk")!, null));
    expect(doc.canUndo).toBe(true);
  });

  it("moves the exact seat, chair and desk in one command across a rug", () => {
    const doc = new StudioDocument(custom());
    const floor = doc.plan.floors[0], before = doc.export();
    const seat = { x: 5, y: 4 };
    const layers = itemsFor(floor).filter(i => hits(i, seat));
    expect(layers.map(i => i.layer)).toEqual(["desk", "furniture", "area"]);
    const next = editItem(doc.plan, layers[0], { x: 6, y: 5 });
    expect(doc.export()).toBe(before);
    expect(doc.canUndo).toBe(false);
    doc.apply(next);
    const result = doc.plan.floors[0];
    expect(result.desks[0]).toMatchObject({ x: 6, y: 5, seatX: 8, seatY: 5 });
    expect(result.furniture[0]).toMatchObject({ x: 8, y: 5 });
    expect(result.furniture[2]).toMatchObject({ x: 6, y: 5 });
    expect(result.solid[4][4]).toBe(false);
    expect(result.solid[5][7]).toBe(true);
    expect(result.solid[5][8]).toBe(false);
    expect(result.solid[9][9]).toBe(true);
    expect(result.solid[1]).toBe(floor.solid[1]);
    expect(result.furniture[1]).toBe(floor.furniture[1]);
    expect(result.anchors).toBe(floor.anchors);
    expect(doc.validate()).toEqual([]);
    expect(() => editItem(doc.plan, layers[0], null)).toThrow(/again/);
    doc.undo();
    expect(doc.export()).toBe(before);
    expect(doc.dirty).toBe(false);
    doc.redo();
    expect(doc.plan).toBe(next);
    doc.apply(editItem(doc.plan, itemsFor(result)[0], null));
    expect(doc.plan.floors[0].furniture.map(f => f.kind)).toEqual(["rug", "counter", "coffee-machine", "whiteboard"]);
    expect(doc.plan.floors[0].desks).toEqual([]);
  });

  it.each([true, false])("selects the visible appliance above its counter, machine first %s", first => {
    const source = custom();
    const floor = source.floors[0];
    floor.desks = [];
    floor.anchors = {};
    floor.furniture = [
      { kind: "coffee-machine", x: 5, y: 2, w: 1, h: 1, solid: true },
      { kind: "counter", x: 3, y: 2, w: 7, h: 4, solid: true },
    ];
    if (!first) floor.furniture.reverse();
    floor.solid = deriveCollision(floor);
    const doc = new StudioDocument(source);
    const original = doc.export();
    const layers = itemsFor(doc.plan.floors[0]).filter(i => hits(i, { x: 5, y: 2 }));
    expect(layers.slice(0, 2).map(i => i.label)).toEqual(["Coffee machine", "Counter"]);
    const machine = layers[0];
    expect(machine.index).toBe(first ? 0 : 1);
    doc.apply(editItem(doc.plan, machine, null));
    expect(doc.plan.floors[0].furniture.map(f => f.kind)).toEqual(["counter"]);
    doc.undo();
    expect(doc.export()).toEqual(original);
    doc.apply(editItem(doc.plan, machine, { x: 7, y: 4 }));
    expect(doc.plan.floors[0].furniture[machine.index]).toMatchObject({ x: 7, y: 4 });
    doc.undo();
    expect(doc.export()).toEqual(original);
  });

  it("rejects blocked or off-floor placements before recording a gesture", () => {
    const doc = new StudioDocument(custom());
    const all = itemsFor(doc.plan.floors[0]);
    const desk = all[0];
    expect(blockedBy(shifted(desk, { x: 10, y: 4 }), all, desk)).toMatch(/seat/);
    expect(() => editItem(doc.plan, desk, { x: 9, y: 2 })).toThrow(/Blocked/);
    expect(() => editItem(doc.plan, desk, { x: 4, y: 6 })).toThrow(/clear/);
    expect(() => editItem(doc.plan, desk, { x: 9, y: 9 })).toThrow(/Blocked/);
    expect(() => editItem(doc.plan, desk, { x: 1.5, y: 6 })).toThrow(/floor/);
    expect(() => editItem(doc.plan, all.find(i => i.layer === "spawn")!, null)).toThrow(/arrival/);
    doc.apply(editItem(doc.plan, desk, desk));
    expect(doc.canUndo).toBe(false);
  });

  it.each([
    ["ground", 8, 12, "Lobby Lounge", 2],
    ["floor-2", 40, 17, "Lounge", 9],
  ] as const)("picks the rug above a standing spot on %s, while keeping both editable", (id, x, y, room, index) => {
    const doc = new StudioDocument(buildDefaultBuilding());
    const before = doc.export();
    const current = () => doc.plan.floors.find(f => f.id === id)!;
    const floor = current();
    const all = itemsFor(floor);
    for (const spot of all.filter(item => item.layer === "anchor")) {
      const layers = all.filter(item => hits(item, spot));
      const rug = layers.find(item => item.label === "Rug");
      if (rug) expect(layers.indexOf(rug)).toBeLessThan(layers.indexOf(spot));
    }
    const [rug, spot] = all.filter(item => hits(item, { x, y }));
    expect(rug.label).toBe("Rug");
    expect(spot).toMatchObject({ layer: "anchor", room, index });

    doc.apply(editItem(doc.plan, rug, null));
    expect(current().anchors).toEqual(floor.anchors);
    expect(current().furniture).toEqual(floor.furniture.filter((_, i) => i !== rug.index));
    doc.undo();
    expect(doc.export()).toBe(before);

    doc.apply(editItem(doc.plan, spot, null));
    expect(current().furniture).toEqual(floor.furniture);
    expect(current().anchors[room]).toEqual(floor.anchors[room].filter((_, i) => i !== index));
    doc.undo();
    expect(doc.export()).toBe(before);
  });

  it.each(["door-mat", "rug"] as const)("picks a wall over a %s and preserves its exposed half", kind => {
    const source = custom();
    const floor = source.floors[0];
    floor.furniture = [
      { kind: "chair", x: 1, y: 7, w: 1, h: 1, solid: false },
      { kind, x: 5, y: 2, w: 2, h: 1, solid: false },
    ];
    floor.desks = [];
    floor.areas = [];
    floor.anchors = {};
    floor.walls = [{ x: 2, y: 8 }, { x: 5, y: 2 }];
    floor.solid = deriveCollision(floor);
    const doc = new StudioDocument(source);
    expect(doc.validate()).toEqual([]);
    const before = doc.export();
    const all = itemsFor(doc.plan.floors[0]);
    const over = all.filter(i => hits(i, { x: 5, y: 2 }));
    const exposed = all.filter(i => hits(i, { x: 6, y: 2 }));
    expect(over.map(i => [i.layer, i.index])).toEqual([["wall", 1], ["furniture", 1]]);
    expect(exposed).toEqual([over[1]]);
    doc.apply(editItem(doc.plan, over[0], null));
    expect(doc.plan.floors[0].walls).toEqual([floor.walls[0]]);
    expect(doc.plan.floors[0].furniture).toEqual(floor.furniture);
    doc.undo();
    expect(doc.export()).toEqual(before);
    doc.apply(editItem(doc.plan, exposed[0], null));
    expect(doc.plan.floors[0].walls).toEqual(floor.walls);
    expect(doc.plan.floors[0].furniture).toEqual([floor.furniture[0]]);
    doc.undo();
    expect(doc.export()).toEqual(before);
  });

  it("keeps a counter or wall solid after removing its fixture", () => {
    const doc = new StudioDocument(custom());
    for (const [kind, x, y] of [["coffee-machine", 10, 2], ["whiteboard", 0, 3]] as const) {
      const original = doc.plan.floors[0];
      const fixture = itemsFor(original).find(i => i.layer === "furniture" && original.furniture[i.index].kind === kind)!;
      doc.apply(editItem(doc.plan, fixture, null));
      const f = doc.plan.floors[0];
      expect(f.solid[y][x]).toBe(true);
      expect(f.walls).toBe(original.walls);
      expect(f.furniture.some(i => i.kind === kind)).toBe(false);
      expect(doc.validate()).toEqual([]);
    }
  });

  it("preserves opaque IDs, moves named spots with boundaries and deletes only those spots", () => {
    const doc = new StudioDocument(custom());
    const room = () => itemsFor(doc.plan.floors[0]).find(i => i.layer === "area")!;
    doc.apply(editItem(doc.plan, room(), { x: 2, y: 3 }));
    expect(doc.plan.floors[0].anchors.__proto__).toEqual([{ x: 6, y: 8 }, { x: 5, y: 7 }]);
    doc.apply(editItem(doc.plan, room(), null));
    expect(Object.keys(doc.plan.floors[0].anchors)).toEqual([]);
    doc.undo();
    doc.undo();
    expect(doc.plan).toStrictEqual(custom());
  });

  it("moves the elevator and its artwork only on its own floor", () => {
    const doc = new StudioDocument(buildDefaultBuilding());
    const [floor, other] = doc.plan.floors;
    const lift = itemsFor(floor).find(i => i.layer === "portal")!;
    const target = { x: 23, y: 18 };
    doc.apply(editItem(doc.plan, lift, target));
    expect(doc.plan.floors[0].portals[0]).toEqual({ ...floor.portals[0], ...target });
    expect(doc.plan.floors[0].furniture[lift.artwork[0]]).toMatchObject(target);
    expect(doc.plan.floors[1]).toBe(other);
    doc.undo();
    expect(doc.plan.floors[0]).toBe(floor);
  });

  it("requires explicit legacy conversion and preserves the original export on undo", () => {
    const source = custom();
    delete source.schemaVersion;
    delete source.entryFloorId;
    delete source.floors[0].collisionOnly;
    source.floors[0].solid[3][0] = false;
    const doc = new StudioDocument(source);
    expect(doc.collision).toMatchObject({ block: 1, preserve: 1 });
    expect(() => doc.apply({ ...doc.plan, name: "Edit" })).toThrow(/Review/);
    doc.convertCollision();
    expect(doc.plan.floors[0].collisionOnly).toEqual([{ x: 9, y: 9 }]);
    expect(doc.validate()).toEqual([]);
    doc.undo();
    expect(JSON.parse(doc.export())).toEqual(source);
    const broken = new StudioDocument({ ...source, schemaVersion: 1 });
    expect(() => broken.convertCollision()).toThrow(/source file/);
    expect(broken.canUndo).toBe(false);
  });

  it("rechecks a link when only its destination changes and reports current paths after reorder", () => {
    const doc = new StudioDocument(buildDefaultBuilding());
    const [ground, first] = doc.plan.floors;
    expect(doc.validate()).toEqual([]);
    const { toX: x, toY: y } = ground.portals[0];
    const obstructed = withCollision({ ...first, walls: [...first.walls, { x, y }] });
    doc.apply(replaceFloor(doc.plan, first, obstructed));
    expect(doc.plan.floors[0]).toBe(ground);
    expect(doc.validate()).toEqual(validateLayout(doc.plan));
    expect(doc.validate()).toContainEqual(expect.objectContaining({
      code: "PORTAL_TARGET_BLOCKED", floorId: ground.id, path: "floors[0].portals[0]",
    }));
    doc.apply({ ...doc.plan, floors: [...doc.plan.floors].reverse() });
    expect(doc.validate()).toEqual(validateLayout(doc.plan));
    expect(doc.validate()).toContainEqual(expect.objectContaining({
      code: "PORTAL_TARGET_BLOCKED", floorId: ground.id, path: "floors[2].portals[0]",
    }));
    doc.undo();
    doc.undo();
    expect(doc.validate()).toEqual([]);
  });

  it("bounds history by count and cost, drops redo only after a successful change", () => {
    const doc = new StudioDocument(custom(), 2);
    for (const name of ["1", "2", "3"]) doc.apply({ ...doc.plan, name });
    doc.undo();
    doc.undo();
    expect(doc.plan.name).toBe("1");
    expect(doc.canUndo).toBe(false);
    expect(() => doc.apply({ ...doc.plan, floors: [] })).toThrow();
    expect(doc.canRedo).toBe(true);
    doc.apply({ ...doc.plan, name: "4" });
    expect(doc.canRedo).toBe(false);
    const tiny = new StudioDocument(custom(), 99, doc.historyCost + 100);
    for (const name of ["1", "2", "3"]) tiny.apply({ ...tiny.plan, name });
    expect(tiny.historyCost).toBeLessThanOrEqual(doc.historyCost + 100);
    tiny.undo();
    expect(tiny.canUndo).toBe(false);
    expect(tiny.plan.name).toBe("2");
  });
});
