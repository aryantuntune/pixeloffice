import { describe, expect, it } from "vitest";
import { LAYOUT_LIMITS, type TilePos } from "@pixeloffice/shared";
import { ArrangementPlacement, DECOR_ARRANGEMENTS, type Arrangement } from "./arrangements";
import { StudioDocument, withCollision } from "./document";
import { addFloor, blankOffice } from "./floor-edits";
import { editItem, itemsFor } from "./items";

const size = { name: "Library", width: 16, height: 10 };
const blank = () => blankOffice("office", "Office", size);
const [bookend, alcove] = DECOR_ARRANGEMENTS;
const at = { x: 2, y: 2 };

function place(doc: StudioDocument, arrangement: Arrangement = bookend) {
  const owner = doc.plan;
  return new ArrangementPlacement(owner, owner.floors[0], arrangement, next => {
    if (doc.plan !== owner) throw new Error("The plan changed.");
    doc.checkEdit(next);
  });
}

function blocked(doc: StudioDocument, point: TilePos, message: string, arrangement: Arrangement = bookend) {
  const tool = place(doc, arrangement);
  const before = doc.plan;
  expect(tool.preview(point).problem).toContain(message);
  expect(() => tool.place(point)).toThrow(message);
  expect(doc.plan).toBe(before);
  expect(doc.canUndo).toBe(false);
}

describe("Decor arrangements", () => {
  it("uses the native footprints, including the empty tiles between the pieces", () => {
    expect([bookend.w, bookend.h, alcove.w, alcove.h]).toEqual([4, 2, 5, 2]);
    const footprint = (a: Arrangement) => a.pieces.map(p => [p.kind, p.x, p.y, p.w, p.h, p.solid]);
    expect(footprint(bookend)).toEqual([
      ["plant", 0, 0, 1, 1, true], ["bookshelf", 1, 0, 1, 1, true],
      ["bookshelf", 2, 0, 1, 1, true], ["desk-lamp", 3, 1, 1, 1, true],
    ]);
    expect(footprint(alcove)).toEqual([
      ["sofa", 1, 0, 3, 1, true], ["desk-lamp", 0, 1, 1, 1, true], ["plant", 4, 1, 1, 1, true],
    ]);
  });

  it.each(DECOR_ARRANGEMENTS)("previews and places $name as one reversible edit of independent pieces", kit => {
    const input = addFloor(blank(), "upstairs", { ...size, name: "Upstairs" });
    input.floors[0].furniture.push({ kind: "rug", x: 2, y: 2, w: 2, h: 2, solid: false });
    const doc = new StudioDocument(input);
    const before = doc.plan, original = doc.export();
    const tool = place(doc, kit);
    const ghost = tool.preview(at);
    expect(ghost.problem).toBeNull();
    expect(ghost.boxes).toEqual(ghost.artwork);
    expect(doc.plan).toBe(before);
    expect(doc.historyCost).toBe(0);
    expect(doc.dirty).toBe(false);
    const edit = tool.place(at);
    expect(doc.plan).toBe(before);
    const floor = edit.plan.floors[0];
    expect(floor.furniture).toEqual([...before.floors[0].furniture, ...ghost.artwork]);
    expect(floor.furniture[0]).toBe(before.floors[0].furniture[0]);
    expect(edit.plan.floors[1]).toBe(before.floors[1]);
    expect(floor.desks).toEqual([]);
    expect(floor.anchors).toEqual({});
    for (const p of ghost.artwork) {
      expect(floor.solid[p.y].slice(p.x, p.x + p.w)).toEqual(Array(p.w).fill(true));
    }
    doc.apply(edit.plan);
    expect(doc.collision).toBeNull();
    expect(doc.dirty).toBe(true);
    doc.undo();
    expect(doc.plan).toBe(before);
    expect(doc.export()).toBe(original);
    expect(doc.canUndo).toBe(false);
    expect(doc.canRedo).toBe(true);
    doc.redo();
    expect(doc.plan).toBe(edit.plan);
    const last = itemsFor(floor).find(item => item.layer === "furniture" && item.index === kit.pieces.length)!;
    expect(last.artwork).toEqual([kit.pieces.length]);
    expect(last.label).toBe(kit === bookend ? "Desk lamp" : "Plant");
    doc.apply(editItem(doc.plan, last, { x: 3, y: 6 }));
    const moved = doc.plan.floors[0].furniture;
    expect(moved.at(-1)).toMatchObject({ x: 3, y: 6 });
    expect(moved.slice(0, -1)).toEqual(floor.furniture.slice(0, -1));
    doc.undo();
    expect(doc.plan).toBe(edit.plan);
  });

  it("tests the actual pieces, leaving the gaps usable, and rejects a blocked final piece", () => {
    const source = blank(), floor = source.floors[0];
    floor.walls = [{ x: 2, y: 3 }, { x: 7, y: 3 }];
    source.floors[0] = withCollision(floor);
    const doc = new StudioDocument(source);
    const tool = place(doc);
    expect(tool.preview(at).problem).toBeNull();
    expect(() => tool.place({ x: 4, y: 2 })).toThrow("Wall");
    expect(tool.preview({ x: 4, y: 2 }).problem).toContain("Wall");
    expect(tool.preview(at).problem).toBeNull();
    blocked(doc, { x: 4, y: 2 }, "Wall");
    blocked(doc, { x: 13, y: 2 }, "floor");
    blocked(doc, { x: 0, y: 9 }, "floor", alcove);
    blocked(doc, { x: 0.5, y: 1 }, "floor");
    blocked(doc, { x: 8, y: 5 }, "Arrival point");
    expect(tool.preview({ x: 12, y: 8 }).problem).toBeNull();
  });

  it("reserves a seat, a room spot, a hidden obstacle, a link and its inbound landing", () => {
    const plan = addFloor(blank(), "annex", { ...size, name: "Annex" });
    const [floor, annex] = plan.floors;
    floor.desks = [{ x: 1, y: 1, seatX: 1, seatY: 2, department: "Design" }];
    floor.areas = [{ name: "Review", type: "MEETING_ROOM", x: 9, y: 1, w: 5, h: 2 }];
    floor.anchors = { Review: [{ x: 10, y: 1 }] };
    floor.collisionOnly = [{ x: 5, y: 1 }];
    floor.portals = [{ kind: "stairs", x: 6, y: 7, toFloorId: annex.id, toX: 3, toY: 4 }];
    annex.portals = [{ kind: "stairs", x: 1, y: 1, toFloorId: floor.id, toX: 4, toY: 6 }];
    plan.floors[0] = withCollision(floor);
    const doc = new StudioDocument(plan);
    blocked(doc, { x: 1, y: 2 }, "seat");
    blocked(doc, { x: 7, y: 0 }, "Review");
    blocked(doc, { x: 5, y: 1 }, "Collision");
    blocked(doc, { x: 6, y: 7 }, "Stairs");
    blocked(doc, { x: 4, y: 6 }, "landing");
  });

  it("preserves reachable destinations while allowing an unrelated existing disconnection", () => {
    const plan = blank(), floor = plan.floors[0];
    floor.spawn = { x: 1, y: 5 };
    floor.areas.push({ x: 11, y: 2, w: 3, h: 3, name: "Art", type: "DEPARTMENT", department: "Design" });
    floor.walls = Array.from({ length: size.height }, (_, y) => ({ x: 5, y })).filter(p => p.y !== 4);
    plan.floors[0] = withCollision(floor);
    blocked(new StudioDocument(plan), { x: 3, y: 4 }, "cut off Art");
    floor.walls.push({ x: 5, y: 4 });
    plan.floors[0] = withCollision(floor);
    const doc = new StudioDocument(plan);
    const tool = place(doc);
    const clear = { x: 1, y: 2 };
    expect(tool.preview(clear).problem).toBeNull();
    doc.apply(tool.place(clear).plan);
    expect(doc.plan.floors[0].areas).toHaveLength(1);
    doc.undo();
    expect(doc.plan.floors[0].furniture).toHaveLength(0);
  });

  it("rejects incomplete collision imports and an edit larger than the undo budget before placement", () => {
    const plan = blank();
    plan.floors[0].solid[0][0] = true;
    blocked(new StudioDocument(plan), at, "Review the imported collision grid");
    blocked(new StudioDocument(blank(), 80, 1), at, "too large to undo");
  });

  it("checks the aggregate object limit on a maximum floor and preserves the exact original on undo", () => {
    const side = LAYOUT_LIMITS.side, total = LAYOUT_LIMITS.objectsPerFloor;
    const plan = blankOffice("office", "Office", { name: "Large", width: side, height: side });
    const f = plan.floors[0];
    f.furniture = Array.from({ length: total - 4 }, (_, i) => ({
      kind: "plant", x: i % side, y: Math.floor(i / side), w: 1, h: 1, solid: true,
    }));
    plan.floors[0] = withCollision(f);
    const doc = new StudioDocument(plan), original = doc.plan, here = { x: 1, y: 100 };
    const tool = place(doc);
    expect(tool.preview(here).problem).toBeNull();
    doc.apply(tool.place(here).plan);
    expect(doc.plan.floors[0].furniture).toHaveLength(total);
    const full = new StudioDocument(doc.plan);
    blocked(full, { x: 7, y: 100 }, "Too many objects");
    doc.undo();
    expect(doc.plan).toBe(original);
  });

  it("rechecks the owner after a valid ghost and leaves existing history alone", () => {
    const doc = new StudioDocument(blank());
    const tool = place(doc);
    expect(tool.preview(at).problem).toBeNull();
    doc.apply({ ...doc.plan, name: "Renamed" });
    const current = doc.plan;
    expect(() => tool.place(at)).toThrow("plan changed");
    expect(tool.preview(at).problem).toContain("plan changed");
    expect(() => tool.place(at)).toThrow("plan changed");
    expect(doc.plan).toBe(current);
    doc.undo();
    expect(doc.plan).toBe(tool.plan);
    expect(doc.canUndo).toBe(false);
    expect(doc.canRedo).toBe(true);
  });
});
