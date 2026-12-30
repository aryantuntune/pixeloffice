import { describe, expect, it } from "vitest";
import { parseBuilding, type Floor, type PortalKind } from "@pixeloffice/shared";
import { displayFloor } from "../floor-display";
import { StudioDocument, withCollision } from "./document";
import { addFloor, blankOffice, linksTo, removeFloor, updateFloor } from "./floor-edits";
import { LinkPlacement, useDestinationName } from "./floor-link";
import { editItem, itemsFor } from "./items";
import { PreviewWalk } from "./preview";

const size = { width: 9, height: 7, name: "Lobby" };
const start = { x: 5, y: 3 };
const exit = { x: 2, y: 2 };
const back = { x: 2, y: 3 };
const home = { x: 3, y: 3 };
const pair = () => addFloor(blankOffice("test", "Office", size), "garden", { ...size, name: "Garden" });

function placement(doc: StudioDocument, kind: PortalKind = "elevator", paired = true) {
  const [from, to] = doc.plan.floors;
  return new LinkPlacement(doc.plan, { from, to, kind, paired });
}

describe("floor connections", () => {
  it.each(["Elevator ↑ Garden", " Atrium & Caffè ", ""])("keeps an imported caption %j until explicit reset", label => {
    const raw = pair();
    raw.floors[0].portals.push({ ...start, kind: "elevator", toFloorId: "garden", toX: exit.x, toY: exit.y, label });
    const doc = new StudioDocument(raw);
    const target = doc.plan.floors[1];
    doc.apply(updateFloor(doc.plan, target, { ...target, name: "Nursery" }, 0));
    const source = doc.plan.floors[1];
    const shown = displayFloor(doc.plan, source);
    expect(shown.portals[0].label).toBe(label || "Elevator ↓ Nursery");
    expect(JSON.parse(doc.export()).floors[1].portals[0]).toEqual(raw.floors[0].portals[0]);
    const item = itemsFor(source, doc.plan).find(i => i.layer === "portal")!;
    doc.apply(useDestinationName(doc.plan, item));
    expect(doc.plan.floors[1].portals[0]).not.toHaveProperty("label");
    expect(displayFloor(doc.plan, doc.plan.floors[1]).portals[0].label).toBe("Elevator ↓ Nursery");
    expect(() => useDestinationName(doc.plan, item)).toThrow("Select the floor link again");
  });

  it.each(["stairs", "elevator"] as const)("commits a %s round trip in one undoable edit", kind => {
    const doc = new StudioDocument(pair());
    const original = doc.export();
    const link = placement(doc, kind);
    expect(link.step.floor.name).toBe("Lobby");
    expect(link.place(start)).toBeNull();
    expect(link.step.floor.name).toBe("Garden");
    expect(link.place(exit)).toBeNull();
    expect(link.points).toEqual([exit]);
    expect(() => link.place(exit)).toThrow("separate tiles");
    expect(link.place(back)).toBeNull();
    expect(link.points).toEqual([start]);
    expect(link.step.floor.name).toBe("Lobby");
    expect(() => link.place(start)).toThrow("separate tiles");
    expect(doc.export()).toBe(original);
    expect(doc.canUndo).toBe(false);
    doc.apply(link.place(home)!);
    expect(doc.validate()).toEqual([]);
    const [a, b] = doc.plan.floors;
    expect(a.portals).toEqual([{ ...start, kind, toFloorId: "garden", toX: exit.x, toY: exit.y }]);
    expect(b.portals).toEqual([{ ...back, kind, toFloorId: "ground", toX: home.x, toY: home.y }]);
    for (const floor of [a, b]) {
      expect(floor.furniture).toHaveLength(kind === "elevator" ? 1 : 0);
      expect(itemsFor(floor).filter(i => i.layer === "portal")).toHaveLength(1);
    }
    const preview = new PreviewWalk(doc.plan, a);
    expect(preview.step(1, 0)).toBe(true);
    expect(preview.floor).toBe(b);
    expect(preview.point).toEqual(exit);
    expect(preview.step(0, 1)).toBe(true);
    expect(preview.floor).toBe(a);
    expect(preview.point).toEqual(home);
    const linked = doc.export();
    doc.undo();
    expect(doc.export()).toBe(original);
    expect(doc.canUndo).toBe(false);
    doc.redo();
    expect(doc.export()).toBe(linked);

    const item = itemsFor(b).find(i => i.layer === "portal")!;
    doc.apply(editItem(doc.plan, item, null));
    expect(doc.plan.floors[1].furniture).toEqual([]);
    expect(doc.plan.floors[0]).toBe(a);
    expect(doc.validate().map(e => e.code)).toEqual(["NO_RETURN"]);
    expect(() => removeFloor(doc.plan, doc.plan.floors[1])).toThrow("incoming");
  });

  it("can back up and cancel, or deliberately leave a one-way draft with an explicit warning", () => {
    const doc = new StudioDocument(pair());
    const link = placement(doc, "stairs", false);
    const [a, b] = doc.plan.floors;
    expect(() => new LinkPlacement(doc.plan, { from: a, to: a, kind: "stairs", paired: false })).toThrow();
    expect(() => link.place(a.spawn)).toThrow("Arrival");
    expect(link.index).toBe(0);
    expect(link.place(start)).toBeNull();
    expect(() => link.place({ x: -1, y: 0 })).toThrow("reachable");
    expect(link.back()).toEqual(start);
    expect(link.back()).toBeUndefined();
    expect(doc.dirty).toBe(false);
    link.place(home);
    doc.apply(link.place(exit)!);
    expect(doc.validate().map(e => e.code)).toEqual(["NO_RETURN"]);
    expect(linksTo(doc.plan, b)[0].portal).toMatchObject(home);
    const reverse = new LinkPlacement(doc.plan, { from: b, to: doc.plan.floors[0], kind: "stairs", paired: false });
    expect(() => reverse.place(exit)).toThrow("landing");
    expect(reverse.place(back)).toBeNull();
    expect(() => reverse.place(home)).toThrow("reachable");
    doc.apply(reverse.place(start)!);
    expect(parseBuilding(doc.plan).floors).toHaveLength(2);
  });

  it("guards access when a walkable corridor becomes an entrance", () => {
    const plan = pair();
    const [a, b] = plan.floors;
    const hallway = (f: Floor): Floor => ({ ...f, height: 1, spawn: { x: 0, y: 0 }, solid: [f.solid[0]] });
    plan.floors = [hallway(a), hallway(b)];
    const corridor = new StudioDocument(plan);
    const link = placement(corridor);
    link.place({ x: 2, y: 0 });
    link.place({ x: 6, y: 0 });
    expect(() => link.place({ x: 1, y: 0 })).toThrow("chosen landing");
    link.place({ x: 7, y: 0 });
    expect(() => link.place({ x: 6, y: 0 })).toThrow("reachable");
    corridor.apply(link.place({ x: 1, y: 0 })!);
    expect(corridor.validate()).toEqual([]);
    plan.floors[0].areas.push({ name: "Nook", type: "MEETING_ROOM", x: 6, y: 0, w: 1, h: 1 });
    plan.floors[0].anchors.Nook = [{ x: 6, y: 0 }];
    expect(() => placement(new StudioDocument(plan)).place({ x: 3, y: 0 })).toThrow("cut off");
  });

  it.each(["stairs", "elevator"] as const)("stops %s from isolating a department with no anchor on either leg", kind => {
    const small = { name: "Annex", width: 3, height: 1 };
    const plan = addFloor(blankOffice("test", "Office", small), "garden", small);
    for (const f of plan.floors) {
      f.spawn = { x: 0, y: 0 };
      f.areas.push({ name: "Design", type: "DEPARTMENT", department: "Design", x: 2, y: 0, w: 1, h: 1 });
    }
    const doc = new StudioDocument(plan);
    const link = placement(doc, kind);
    expect(() => link.place({ x: 1, y: 0 })).toThrow("Design");
    expect(link.index).toBe(0);
    expect(() => link.place({ x: 2, y: 0 })).toThrow("Design");
    expect(doc.canUndo).toBe(false);
    // A larger area can afford to lose one accessible tile.
    plan.floors[0].areas[0].x = 1;
    plan.floors[0].areas[0].w = 2;
    const next = new StudioDocument(plan);
    const retry = placement(next, kind);
    retry.place({ x: 2, y: 0 });
    retry.place({ x: 0, y: 0 });
    expect(() => retry.place({ x: 1, y: 0 })).toThrow("Design");
    expect(retry.index).toBe(2);
    expect(next.canUndo).toBe(false);
  });

  it("allows a detour and leaves unrelated existing draft warnings to full validation", () => {
    const plan = pair();
    const a = plan.floors[0];
    a.areas.push(
      { name: "Design", type: "DEPARTMENT", x: 6, y: 3, w: 1, h: 1 },
      { name: "Unfinished", type: "DEPARTMENT", x: 7, y: 4, w: 1, h: 1 },
    );
    a.walls.push({ x: 7, y: 4 });
    plan.floors[0] = withCollision(a);
    const doc = new StudioDocument(plan);
    const trip = placement(doc);
    for (const p of [start, exit, back]) trip.place(p);
    doc.apply(trip.place(home)!);
    expect(doc.validate().map(e => [e.code, e.tile])).toEqual([["AREA_UNREACHABLE", { x: 7, y: 4 }]]);
  });

  it("rechecks a lost detour even when a resize clips no objects", () => {
    const plan = pair();
    const [a, b] = plan.floors;
    a.spawn = { x: 1, y: 1 };
    a.walls = Array.from({ length: 6 }, (_, y) => ({ x: 4, y }));
    b.portals.push({ ...back, kind: "stairs", toFloorId: a.id, toX: 7, toY: 1 });
    a.portals.push({ ...exit, kind: "stairs", toFloorId: b.id, toX: 5, toY: 1 });
    plan.floors[0] = withCollision(a);
    const doc = new StudioDocument(plan);
    expect(doc.validate()).toEqual([]);
    const original = doc.plan, floor = original.floors[0];
    expect(() => doc.apply(updateFloor(original, floor, { ...size, height: 6 }, 0))).toThrow(/cut off/);
    expect(doc.plan).toBe(original);
    expect(doc.dirty || doc.canUndo).toBe(false);
    expect(doc.validate()).toEqual([]);
    // An unsafe file can still be imported as an incomplete draft, but the
    // local resize guard must not create it. Keep the independent validator.
    const unsafe = { ...original, floors: [withCollision({ ...floor, height: 6 }), original.floors[1]] };
    const imported = new StudioDocument(unsafe);
    expect(imported.validate().map(e => e.code)).toContain("PORTAL_TARGET_BLOCKED");
    expect(() => parseBuilding(unsafe)).toThrow();
  });
});
