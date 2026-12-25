import { describe, expect, it } from "vitest";
import { LAYOUT_LIMITS, parseBuilding, type BuildingJSON, type Floor, type TilePos } from "@pixeloffice/shared";
import { readPlanFile, StudioDocument, withCollision } from "./document";
import { addFloor, blankOffice } from "./floor-edits";
import { editItem, itemsFor, moveCheck, shifted } from "./items";
import { trappedTiles, WallPlanner, WallSketch, type WallMode } from "./walls";

const point = (x: number, y: number) => ({ x, y });
const size = { width: 11, height: 8, name: "Workshop" };
const empty = () => blankOffice("willow", "Office", size);
const start = point(1, 2);
const end = point(4, 4);
function preview(plan: BuildingJSON, from: TilePos, to = from, mode: WallMode = "build") {
  return new WallPlanner(plan, plan.floors[0]).preview({ start: from, end: to, mode, bend: "across" });
}
function layout(setup: (floor: Floor) => void) {
  const plan = empty();
  setup(plan.floors[0]);
  plan.floors[0] = withCollision(plan.floors[0]);
  return plan;
}

describe("wall drawing and access", () => {
  it("fills fast forward and reverse strokes exactly once, including both ends", () => {
    const plan = empty();
    const sketch = new WallSketch(plan, plan.floors[0], start);
    sketch.draw(start, end, true);
    const tiles = [start, point(2, 2), point(3, 2), point(4, 2), point(4, 3), end];
    expect(sketch.view?.added).toEqual(tiles);
    sketch.draw(end, start, true);
    expect(sketch.view?.added).toEqual([end, point(3, 4), point(2, 4), point(1, 4), point(1, 3), start]);
    sketch.setTool("build", "down");
    expect(sketch.view?.added).toEqual(tiles.reverse());
    expect(plan).toEqual(empty());
  });

  it("checks both ends before tracing and strips pointer metadata", () => {
    const plan = empty();
    for (const p of [point(1, -1), point(11, 1), point(NaN, 1), point(2, Infinity), point(.7, 1)]) {
      expect(preview(plan, p, end).next).toBeUndefined();
      expect(preview(plan, start, p).next).toBeUndefined();
    }
    const hovered = { ...start, extra: 10 };
    expect(preview(plan, hovered).next?.walls).toEqual([start]);
  });

  it("retains existing wall order, skips intersections and round trips in one undo", () => {
    const plan = layout(f => { f.walls = [end, start]; });
    const doc = new StudioDocument(plan);
    const old = doc.export();
    const sketch = new WallSketch(doc.plan, doc.plan.floors[0], start);
    sketch.choose(start);
    sketch.hover(end);
    expect(sketch.ready).toBe(false);
    expect(() => sketch.commit(doc.plan)).toThrow("Finish");
    sketch.choose(end);
    const visible = sketch.view;
    sketch.hover(point(10, 1));
    expect(sketch.view).toBe(visible);
    doc.apply(sketch.commit(doc.plan));
    expect(doc.plan.floors[0].walls).toEqual([end, start, point(2, 2), point(3, 2), point(4, 2), point(4, 3)]);
    expect(readPlanFile(doc.export())).toEqual(doc.plan);
    expect(parseBuilding(doc.plan).floors[0].solid[3][4]).toBe(true);
    expect(preview(doc.plan, start, end).problem).toContain("already");
    expect(() => sketch.commit(doc.plan)).toThrow("changed");
    doc.undo();
    expect(doc.export()).toBe(old);
    expect(doc.canUndo).toBe(false);
    doc.redo();
    expect(doc.validate()).toEqual([]);
  });

  it("cancels an interrupted replacement and never commits an invalid or transient drag", () => {
    const plan = empty();
    const sketch = new WallSketch(plan, plan.floors[0], start);
    sketch.setEnds(start, start);
    sketch.draw(start, end, false);
    expect(sketch.ready).toBe(false);
    expect(() => sketch.commit(plan)).toThrow();
    sketch.cancelDrag();
    expect(sketch.commit(plan).floors[0].walls).toEqual([start]);
    sketch.setEnds(start, point(-1, 0));
    expect(() => sketch.commit(plan)).toThrow("floor");
    sketch.reset();
    expect(sketch.view).toBeUndefined();
    sketch.choose(start);
    sketch.hover(end, true);
    sketch.choose(sketch.cursor);
    expect(sketch.ready).toBe(true);
    sketch.setTool("door", "across");
    expect(sketch.view).toBeUndefined();
    sketch.choose(start);
    expect(sketch.view?.problem).toContain("existing");
    expect(sketch.ready).toBe(false);
  });

  it("keeps a first tap through a shaky second tap and asks to confirm keyboard corrections", () => {
    const plan = empty();
    const sketch = new WallSketch(plan, plan.floors[0], start);
    sketch.choose(start);
    sketch.draw(point(4, 3), end, false);
    expect(sketch.view?.start).toEqual(start);
    sketch.draw(point(4, 3), end, true);
    expect(sketch.ready).toBe(true);
    expect(sketch.view?.added).toHaveLength(6);
    sketch.hover(point(4, 5), true);
    expect(sketch.ready).toBe(false);
    expect(sketch.view?.added).toHaveLength(7);
    sketch.choose(sketch.cursor);
    expect(sketch.commit(plan).floors[0].walls).toHaveLength(7);
  });

  it("protects whole desk bodies, seats, connections, anchors, hidden obstacles and walkable artwork", () => {
    const plan = layout(f => {
      f.desks = [{ x: 2, y: 2, seatX: 2, seatY: 3, department: "Design" }];
      f.furniture = [{ kind: "rug", x: 5, y: 1, w: 2, h: 2, solid: false }];
      f.anchors = { Oak: [point(7, 1)] };
      f.portals = [{ x: 2, y: 5, kind: "stairs", toFloorId: f.id, toX: 8, toY: 5 }];
      f.collisionOnly = [point(8, 7)];
    });
    for (const p of [point(2, 2), point(3, 2), point(2, 3), point(6, 2), point(7, 1),
      point(2, 5), point(8, 5), point(8, 7), plan.floors[0].spawn]) {
      const attempt = preview(plan, point(p.x + 1, p.y), point(p.x - 1, p.y));
      expect(attempt.next).toBeUndefined();
      expect(attempt.blocked).toBeDefined();
      expect(attempt.problem).toContain("clear");
    }
    expect(plan.floors[0].walls).toEqual([]);
  });

  it.each(["seat", "spot", "landing", "elevator", "area"])("preserves the only route to a %s", dependency => {
    const plan = addFloor(empty(), "other", { ...size, name: "Elsewhere" });
    const [floor, other] = plan.floors;
    if (dependency === "seat") floor.desks.push({ x: 8, y: 3, seatX: 8, seatY: 4, department: "Design" });
    if (dependency === "spot") floor.anchors.Oak = [point(9, 4)];
    if (dependency === "area") floor.areas.push({ type: "DEPARTMENT", name: "Design", department: "Design", x: 8, y: 0, w: 3, h: 4 });
    if (dependency === "elevator") floor.portals.push({ x: 9, y: 2, kind: "elevator", toFloorId: other.id, toX: 3, toY: 2 });
    if (dependency === "landing") other.portals.push({ x: 3, y: 2, kind: "stairs", toFloorId: floor.id, toX: 9, toY: 2 });
    plan.floors[0] = withCollision(floor);
    const attempt = preview(plan, point(7, 7), point(7, 0));
    expect(attempt.next).toBeUndefined();
    expect(attempt.problem).toContain("cut off");
    expect(attempt.newlyTrapped).toBeGreaterThan(0);
    expect(preview(plan, point(7, 1), point(7, 7)).problem).toBeNull();
    if (dependency === "landing") expect(preview(plan, point(9, 2)).problem).toContain("landing");
  });

  it("highlights only inaccessible standing space and clears it when a door opens", () => {
    const plan = layout(f => {
      f.collisionOnly = [point(9, 7)];
      f.portals = [{ x: 3, y: 2, kind: "stairs", toFloorId: f.id, toX: 2, toY: 1 }];
    });
    const split = preview(plan, point(7, 0), point(7, 7));
    expect(split.newlyTrapped).toBe(23);
    expect(trappedTiles(split.next!)).toEqual(split.trapped);
    plan.floors[0] = split.next!;
    const extra = preview(plan, start);
    expect(extra.newlyTrapped).toBe(0);
    expect(extra.trapped).toHaveLength(23);
    const door = point(7, 4);
    const open = preview(plan, door, door, "door");
    expect(open.trapped).toEqual([]);
    expect(open.next?.solid[4][7]).toBe(false);
    expect(open.next?.walls).toHaveLength(7);
  });

  it("requires opposite, reachable approaches, including the floor edge", () => {
    const p = point(0, 3);
    const plan = layout(f => { f.walls = [point(0, 2), p, point(0, 4)]; });
    expect(preview(plan, p, p, "door").problem).toContain("passage");
    expect(preview(plan, p, start, "door").problem).toContain("one");
    expect(preview(plan, start, end, "erase").problem).toContain("No walls");
    const isolated = layout(f => {
      f.walls = Array.from({ length: f.height }, (_, y) => point(7, y)).concat(point(9, 4));
    });
    const inside = point(9, 4);
    expect(preview(isolated, inside, inside, "door").problem).toContain("passage");
  });

  it("keeps other layers intact even when a wall under a whiteboard is erased", () => {
    const plan = layout(f => {
      f.walls = [point(2, 2), start, point(3, 2), end];
      f.furniture = [{ ...start, kind: "whiteboard", solid: true, w: 2, h: 1 }];
    });
    expect(preview(plan, start, start, "door").problem).toContain("passage");
    const erased = preview(plan, point(0, 2), point(4, 2), "erase").next!;
    expect(erased.walls).toEqual([end]);
    expect(erased.furniture).toBe(plan.floors[0].furniture);
    expect(erased.solid[2].slice(1, 4)).toEqual([true, true, false]);
    expect(erased.solid[3]).toBe(plan.floors[0].solid[3]);
  });

  it("applies the same area and hidden landing checks to individual wall moves", () => {
    const plan = layout(f => {
      f.walls = Array.from({ length: 7 }, (_, y) => point(7, y)).concat(start);
      f.areas.push({ name: "Design", type: "DEPARTMENT", x: 8, y: 0, w: 1, h: 3, department: "Design" });
      f.portals.push({ x: 3, y: 3, kind: "stairs", toFloorId: f.id, toX: 1, toY: 1 });
    });
    const floor = plan.floors[0];
    const items = itemsFor(floor);
    const wall = items.find(i => i.layer === "wall" && i.index === 7)!;
    const check = moveCheck(plan, wall, items);
    for (const to of [point(7, 7), point(1, 1), point(7, 3)]) {
      expect(check(shifted(wall, to))).toBeTruthy();
      expect(() => editItem(plan, wall, to)).toThrow();
    }
    expect(check(shifted(wall, end))).toBeNull();
    expect(editItem(plan, wall, end).floors[0].walls[7]).toEqual(end);
  });

  it("counts anchor groups in the shared object limit before previewing additions", () => {
    const plan = layout(f => {
      f.anchors = { Oak: Array.from({ length: LAYOUT_LIMITS.objectsPerFloor - 2 }, () => end) };
    });
    expect(preview(plan, start).problem).toBeNull();
    expect(preview(plan, start, point(2, 2)).problem).toContain("room for 1");
  });
});
