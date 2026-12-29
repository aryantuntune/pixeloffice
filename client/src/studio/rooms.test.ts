import { describe, expect, it } from "vitest";
import { FloorNavigation, LAYOUT_LIMITS, parseBuilding, type BuildingJSON, type Floor } from "@pixeloffice/shared";
import { readPlanFile, StudioDocument, withCollision } from "./document";
import { forStorage } from "./drafts";
import { addFloor, blankOffice } from "./floor-edits";
import { editItem, itemKey, itemsFor } from "./items";
import { rectangle } from "./placement";
import { DOORS, ROOMS, roomLayout, type DoorSide, type RoomKind, type RoomOptions } from "./room-presets";
import { editRoom, RoomPlacement, RoomSpot, spotsFor, suggestRoomName } from "./rooms";

const lobby = { name: "Atrium", width: 28, height: 19 };
const start = { x: 2, y: 2 };
const blank = () => blankOffice("willow", "Willow", lobby);
const areaOf = (floor: Floor, index = 0) => itemsFor(floor).find(item => item.layer === "area" && item.index === index)!;
function preset(kind: RoomKind = "meeting", changes: Partial<RoomOptions> = {}): RoomOptions {
  const { label, w, h, door } = ROOMS[kind];
  return { kind, name: label, w, h, door, department: "Design", furnished: true, ...changes };
}
function place(plan: BuildingJSON, changes: Partial<RoomOptions> = {}, floor = plan.floors[0]) {
  return new RoomPlacement(plan, floor, preset("meeting", changes));
}

describe("Studio room presets", () => {
  it.each(Object.keys(ROOMS) as RoomKind[])("keeps preview, saved %s artwork and standing points aligned", kind => {
    const doc = new StudioDocument(blank());
    const original = doc.export();
    const options = preset(kind);
    const tool = new RoomPlacement(doc.plan, doc.plan.floors[0], options);
    const ghost = tool.preview(start);
    expect(ghost.problem).toBeNull();
    const change = tool.place(start);
    expect(doc.export()).toBe(original);
    doc.apply(change.plan);
    const floor = doc.plan.floors[0];
    expect(floor.areas[0]).toMatchObject({
      ...start, type: ROOMS[kind].type, name: options.name, w: options.w, h: options.h,
    });
    expect(change.selection).toBe(itemKey(areaOf(floor)));
    expect(floor.areas[0].department).toBe(kind === "team" ? "Design" : undefined);
    expect(floor.walls).toEqual(ghost.walls);
    expect(floor.furniture).toEqual(ghost.artwork);
    expect(spotsFor(floor, options.name)).toEqual(ghost.spots);
    expect(ghost.spots).toHaveLength({
      meeting: 6, cabin: 2, focus: 1, lounge: 2, reception: 4, coffee: 3, canteen: 11, team: 0,
    }[kind]);
    expect(doc.validate()).toEqual([]);
    expect(parseBuilding(JSON.parse(doc.export()))).toEqual(doc.plan);
    const after = doc.plan;
    doc.undo();
    expect(doc.export()).toBe(original);
    doc.redo();
    expect(doc.plan).toBe(after);
  });

  it.each(Object.keys(DOORS) as DoorSide[])("leaves a clear passage for %s at both ends", door => {
    const plan = blank();
    for (const offset of [1, door === "top" || door === "bottom" ? 7 : 6]) {
      const tool = place(plan, { door, offset });
      const { walls, door: opening } = tool.preview(start);
      const floor = parseBuilding(tool.place(start).plan).floors[0];
      expect(walls).toHaveLength(door === "open" ? 0 : 29);
      if (door === "open") expect(opening).toBeUndefined();
      else {
        const dx = door === "left" ? 0 : door === "right" ? 8 : offset;
        const dy = door === "top" ? 0 : door === "bottom" ? 7 : offset;
        expect(opening).toEqual({ x: start.x + dx, y: start.y + dy });
        expect(new FloorNavigation(floor).canStand(opening!.x, opening!.y)).toBe(true);
      }
    }
  });

  it("draws inclusive rectangles in any direction, retaining the form on invalid sizes", () => {
    const plan = blank(), tool = place(plan);
    const box = { ...start, w: 9, h: 8 };
    expect(rectangle(start, { x: 10, y: 9 })).toEqual(box);
    expect(rectangle({ x: 10, y: 2 }, { x: 2, y: 9 })).toEqual(box);
    expect(tool.resize(box)).toEqual(tool.preview(start));
    expect(tool.resize({ ...box, w: 6 }).problem).toContain("7 × 8");
    expect(tool.resize({ ...box, w: 12 }).boxes[0].w).toBe(12);
    expect(tool.place(start).plan.floors[0].areas[0].w).toBe(9);
    for (const w of [NaN, Infinity, 1.5, 0, LAYOUT_LIMITS.side + 1]) {
      expect(() => roomLayout(preset("coffee", { w }))).toThrow("whole tiles");
    }
    for (const offset of [0, 1.5, 8]) expect(() => place(plan, { offset })).toThrow("door position");
    expect(() => place(plan, { h: 2, furnished: false })).toThrow("3 × 3");
    expect(() => tool.place({ x: 20, y: 4 })).toThrow("entire area");
    expect(() => tool.place({ x: 1, y: 11 })).toThrow("approach");
    expect(() => place(plan, { name: " " })).toThrow("name");
    expect(() => place(plan, { name: "a".repeat(121) })).toThrow("name");
  });

  it("finds a reachable spot in an empty area around existing fixtures, including on a disconnected floor", () => {
    const plan = addFloor(blank(), "garden", lobby);
    const floor = plan.floors[1];
    floor.collisionOnly = [{ x: 4, y: 4 }];
    floor.furniture.push({ kind: "chair", x: 3, y: 4, w: 1, h: 1, solid: false });
    plan.floors[1] = withCollision(floor);
    const doc = new StudioDocument(plan);
    const local = doc.plan.floors[1];
    const tool = place(doc.plan, { door: "open", furnished: false, w: 5, h: 5 }, local);
    doc.apply(tool.place(start).plan);
    expect(doc.plan.floors[0]).toEqual(plan.floors[0]);
    expect(doc.plan.floors[1].solid).toBe(local.solid);
    expect(doc.plan.floors[1].furniture).toBe(local.furniture);
    expect(doc.plan.floors[1].anchors["Meeting room"]).toEqual([{ x: 4, y: 3 }]);
    expect(doc.validate().length).toBeGreaterThan(0);
    expect(() => place(doc.plan, { name: "New" }, local)).toThrow("again");
  });

  it("rejects a room beyond the file budget without recording a partial wall or an undo step", () => {
    const plan = blankOffice("big", "Willow", { name: "Large", width: 128, height: 128 });
    const floor = plan.floors[0];
    for (let i = 0; i < LAYOUT_LIMITS.objectsPerFloor - 1; i++) {
      floor.walls.push({ x: i % 128, y: Math.floor(i / 128) });
    }
    plan.floors[0] = withCollision(floor);
    const doc = new StudioDocument(plan);
    const initial = doc.plan;
    const edit = place(initial).place({ x: 4, y: 50 });
    expect(() => doc.apply(edit.plan)).toThrow();
    expect(doc.plan).toBe(initial);
    expect(doc.canUndo).toBe(false);
  });

  it("protects all three doorway cells, desk seats, floor link landings and hidden obstacles", () => {
    const options = { w: 5, h: 5, furnished: false };
    for (const y of [5, 6, 7]) {
      const plan = blank();
      const f = plan.floors[0];
      plan.floors[0] = withCollision({ ...f, collisionOnly: [{ x: 4, y }] });
      expect(place(plan, options).preview(start).problem).toContain("approach");
    }
    const plan = addFloor(blank(), "garden", lobby);
    plan.floors[1].portals.push({ kind: "stairs", x: 0, y: 0, toFloorId: "ground", toX: 2, toY: 4 });
    expect(place(plan, options).preview(start).problem).toContain("landing");
    const f = plan.floors[0];
    f.desks.push({ x: 5, y: 0, seatX: 5, seatY: 1, department: "HR" });
    f.furniture.push({ kind: "desk", w: 2, h: 1, solid: true, x: 5, y: 0 });
    plan.floors[0] = withCollision(f);
    expect(place(plan, options).preview({ x: 4, y: 1 }).problem).toContain("seat");
    expect(place(plan, options).preview(f.spawn).problem).toContain("Arrival");
  });

  it("rejects a room sealing the sole route to a team area without an anchor", () => {
    const plan = blankOffice("office", "Willow", { name: "A", width: 11, height: 5 });
    const f = plan.floors[0];
    f.spawn = { x: 0, y: 2 };
    f.areas.push({ name: "Art", type: "DEPARTMENT", department: "Design", x: 9, y: 1, w: 2, h: 2 });
    const tool = place(plan, { w: 5, h: 5, door: "left", furnished: false });
    expect(tool.preview({ x: 2, y: 0 }).problem).toContain("cut off Art");
    expect(() => tool.place({ x: 2, y: 0 })).toThrow("cut off Art");
    expect(() => place(plan, { w: 5, h: 5, door: "right", furnished: false }).place({ x: 2, y: 0 })).toThrow("reachable");
    f.anchors.Art = [{ x: 9, y: 1 }];
    expect(place(plan, { w: 5, h: 5, door: "left", furnished: false }).preview({ x: 2, y: 0 }).problem).toContain("spot");
  });
});

describe("Canteen preset", () => {
  it("pairs two tables with chairs and leaves a clear approach to the serving counter", () => {
    expect(ROOMS).toHaveProperty("canteen", { label: "Canteen", type: "COFFEE", w: 9, h: 7, door: "open" });
    const { artwork, spots } = roomLayout(preset("canteen"));
    const chairs = artwork.filter(p => p.kind === "chair");
    expect(chairs).toHaveLength(8);
    expect(chairs.every(p => !p.solid && p.w === 1 && p.h === 1)).toBe(true);
    expect(artwork.filter(p => p.kind !== "chair")).toEqual([
      { kind: "counter", x: 3, y: 1, w: 3, h: 1, solid: true },
      { kind: "coffee-machine", x: 4, y: 1, w: 1, h: 1, solid: true },
      { kind: "table", x: 1, y: 4, w: 3, h: 1, solid: true },
      { kind: "table", x: 5, y: 4, w: 3, h: 1, solid: true },
    ]);
    const seats = [1, 3, 5, 7].flatMap(x => [{ x, y: 3 }, { x, y: 5 }]);
    expect(chairs.map(({ x, y }) => ({ x, y }))).toEqual(expect.arrayContaining(seats));
    expect(spots).toHaveLength(11);
    expect(spots).toEqual(expect.arrayContaining([...seats, { x: 3, y: 2 }, { x: 4, y: 2 }, { x: 5, y: 2 }]));
  });

  it.each(Object.keys(DOORS) as DoorSide[])("keeps the aisles and every %s doorway accessible", door => {
    const plan = blank();
    const w = door === "open" ? 9 : 11, h = door === "open" ? 7 : 9;
    const options = preset("canteen", { door, w, h });
    const tool = new RoomPlacement(plan, plan.floors[0], options);
    for (const smaller of [{ w: w - 1, h }, { w, h: h - 1 }]) {
      expect(tool.resize({ ...start, ...smaller }).problem).toContain(w + " × " + h);
      expect(() => roomLayout({ ...options, ...smaller })).toThrow(w + " × " + h);
    }
    const length = door === "top" || door === "bottom" ? w : h;
    const offsets = door === "open" ? [] : Array.from({ length: length - 2 }, (_, i) => i + 1);
    for (const offset of [undefined, ...offsets]) {
      const setup = { ...options, offset };
      const placement = new RoomPlacement(plan, plan.floors[0], setup);
      const ghost = placement.preview(start);
      expect(ghost.problem).toBeNull();
      const floor = parseBuilding(placement.place(start).plan).floors[0];
      const nav = new FloorNavigation(floor);
      expect(floor.anchors.Canteen).toEqual(ghost.spots);
      expect(floor.anchors.Canteen.every(p => nav.canStand(p.x, p.y))).toBe(true);
      const { interior, passage } = roomLayout(setup);
      const clear = (x: number, y: number) => nav.canStand(start.x + x, start.y + y);
      if (passage) expect(Object.values(passage).every(p => clear(p.x, p.y))).toBe(true);
      for (let i = 0; i < interior.w; i++) {
        expect(clear(interior.x + i, interior.y)).toBe(true);
        expect(clear(interior.x + i, interior.y + interior.h - 1)).toBe(true);
      }
      for (let i = 0; i < interior.h; i++) {
        expect(clear(interior.x, interior.y + i)).toBe(true);
        expect(clear(interior.x + interior.w - 1, interior.y + i)).toBe(true);
        if (i > 1) expect(clear(Math.floor(w / 2), interior.y + i)).toBe(true);
      }
    }
  });

  it("refuses obstructions at the counter, serving lane, tables and chairs before committing", () => {
    for (const [dx, dy] of [[4, 1], [4, 2], [1, 4], [7, 5]]) {
      const plan = blank();
      const block = { x: start.x + dx, y: start.y + dy };
      plan.floors[0] = withCollision({ ...plan.floors[0], collisionOnly: [block] });
      const tool = new RoomPlacement(plan, plan.floors[0], preset("canteen"));
      expect(tool.preview(start).problem).toContain("clear");
      expect(() => tool.place(start)).toThrow("clear");
      expect(plan.floors[0].areas).toEqual([]);
    }
  });

  it("rejects a table that would close off the only route to one chair", () => {
    const plan = blank();
    // Three sides of the lower left chair already have obstacles. The table would block the fourth.
    const collisionOnly = [[0, 5], [2, 5], [1, 6]].map(([x, y]) => ({ x: start.x + x, y: start.y + y }));
    plan.floors[0] = withCollision({ ...plan.floors[0], collisionOnly });
    expect(new FloorNavigation(plan.floors[0]).canStand(start.x + 1, start.y + 5)).toBe(true);
    const tool = new RoomPlacement(plan, plan.floors[0], preset("canteen"));
    expect(tool.preview(start).problem).toContain("reachable");
    expect(() => tool.place(start)).toThrow("reachable");
  });

  it("keeps empty setups small and copies a renamed furnished room as ordinary COFFEE data", () => {
    const plan = blank();
    for (const [door, size] of [["open", 1], ["left", 3]] as const) {
      const options = preset("canteen", { furnished: false, door, w: size, h: size });
      const tool = new RoomPlacement(plan, plan.floors[0], options);
      const floor = parseBuilding(tool.place(start).plan).floors[0];
      expect(floor.furniture).toEqual([]);
      expect(floor.anchors.Canteen).toHaveLength(1);
    }
    const coffee = new RoomPlacement(plan, plan.floors[0], preset("coffee")).place({ x: 18, y: 2 }).plan;
    const doc = new StudioDocument(coffee);
    const options = preset("canteen", { name: "Lunch tables", w: 12, h: 10, door: "bottom" });
    const tool = new RoomPlacement(doc.plan, doc.plan.floors[0], options);
    doc.apply(tool.place(start).plan);
    const saved = forStorage(readPlanFile(doc.export()));
    expect(parseBuilding(saved)).toEqual(doc.plan);
    const floor = saved.floors[0];
    expect(floor.areas[1]).toEqual({ name: "Lunch tables", type: "COFFEE", ...start, w: 12, h: 10 });
    expect(floor.anchors["Lunch tables"]).toHaveLength(11);
    expect(floor.anchors["Coffee Area"]).toEqual(coffee.floors[0].anchors["Coffee Area"]);
    doc.undo();
    expect(doc.plan).toEqual(coffee);
  });
});

describe("editing existing rooms", () => {
  it("renames with ordered custom spots and preserves other metadata, even for object property names", () => {
    const original = blank();
    const plan = place(original, { name: "Iris" }).place(start).plan;
    const both = place(plan, { name: "Oak" }).place({ x: 16, y: 2 }).plan;
    const floor = both.floors[0];
    floor.anchors.Iris.reverse();
    const item = areaOf(floor);
    const details = { name: "Iris", w: item.w, h: item.h };
    expect(editRoom(both, item, details).plan).toBe(both);
    expect(() => editRoom(both, item, { ...details, name: " Ｏak " })).toThrow("already in use");
    expect(() => editRoom(both, item, { ...details, w: 16 })).toThrow("Overlaps Oak");
    expect(() => editRoom(both, item, { ...details, w: 3 })).toThrow("spots");
    expect(() => place(both, { name: "ie" }).place(start)).toThrow("Overlaps Iris");
    const edit = editRoom(both, item, { ...details, name: "__proto__", h: 9 });
    const changed = edit.plan.floors[0];
    expect(changed.anchors.Oak).toBe(floor.anchors.Oak);
    expect(changed.anchors.Iris).toBeUndefined();
    expect(changed.anchors["__proto__"]).toBe(floor.anchors.Iris);
    expect(changed.walls).toBe(floor.walls);
    expect(changed.furniture).toBe(floor.furniture);
    expect(changed.solid).toBe(floor.solid);
    expect(edit.selection).toBe(itemKey(areaOf(changed)));
    expect(parseBuilding(JSON.parse(JSON.stringify(edit.plan)))).toEqual(edit.plan);
    expect(() => editRoom(edit.plan, item, details)).toThrow("again");
    const deleted = editItem(edit.plan, areaOf(changed), null).floors[0];
    expect(Object.keys(deleted.anchors)).toEqual(["Oak"]);
    expect(deleted.walls).toBe(changed.walls);
  });

  it("reserves orphaned anchor names without silently merging or dropping them", () => {
    const plan = blank();
    const floor = plan.floors[0];
    floor.anchors["Meeting room"] = [{ x: 0, y: 0 }];
    floor.anchors["meeting room 2"] = [];
    expect(suggestRoomName(floor, "meeting")).toBe("Meeting room 3");
    expect(() => place(plan)).toThrow("already in use");
    const next = place(plan, { name: "constructor" }).place(start).plan;
    expect(() => editRoom(next, areaOf(next.floors[0]), { name: "Meeting room", w: 9, h: 8 })).toThrow("in use");
    expect(next.floors[0].anchors["Meeting room"]).toBe(floor.anchors["Meeting room"]);
  });

  it("adds a distinct point to a room, allowing a loose chair but refusing a desk seat", () => {
    const plan = blank();
    const floor = plan.floors[0];
    floor.areas.push({ ...start, w: 8, h: 8, name: "Cedar", type: "MEETING_ROOM" });
    floor.furniture.push({ ...start, kind: "chair", w: 1, h: 1, solid: false },
      { x: 3, y: 2, kind: "desk", w: 2, h: 1, solid: true });
    floor.desks.push({ x: 3, y: 2, seatX: 3, seatY: 3, department: "Design" });
    plan.floors[0] = withCollision(floor);
    const doc = new StudioDocument(plan);
    const tool = new RoomSpot(doc.plan, areaOf(doc.plan.floors[0]));
    expect(() => tool.place({ x: 1, y: 2 })).toThrow("inside");
    expect(() => tool.place({ x: 3, y: 2 })).toThrow("desk");
    expect(() => tool.place({ x: 3, y: 3 })).toThrow("seat");
    doc.apply(tool.place(start).plan);
    const second = new RoomSpot(doc.plan, areaOf(doc.plan.floors[0]));
    expect(() => second.place(start)).toThrow("spot");
    doc.apply(second.place({ x: 2, y: 3 }).plan);
    expect(doc.plan.floors[0].anchors.Cedar).toEqual([start, { x: 2, y: 3 }]);
    expect(doc.validate()).toEqual([]);
    doc.undo();
    expect(doc.plan.floors[0].anchors.Cedar).toEqual([start]);
  });
});
