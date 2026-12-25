import { expect, it } from "vitest";
import { type BuildingJSON, type Floor } from "@pixeloffice/shared";
import { blankOffice, addFloor } from "./floor-edits";
import { editItem, itemsFor, moveCheck, shifted, type Item } from "./items";
import { StudioDocument, withCollision } from "./document";

const size = { width: 9, height: 7, name: "Office" };
const open = () => blankOffice("test", "Office", size);
function links() {
  const plan = addFloor(open(), "garden", { ...size, name: "Garden" });
  const [a, b] = plan.floors;
  a.portals = [{ x: 7, y: 5, kind: "elevator", toFloorId: b.id, toX: 2, toY: 2 }];
  a.furniture = [{ x: 7, y: 5, kind: "elevator", w: 1, h: 1, solid: false }];
  b.portals = [{ x: 2, y: 3, kind: "stairs", toFloorId: a.id, toX: 3, toY: 3 }];
  return plan;
}

function meeting() {
  const plan = open(), f = plan.floors[0];
  f.areas = [{ x: 1, y: 1, w: 2, h: 2, name: "__proto__", type: "MEETING_ROOM" }];
  f.anchors = { ["__proto__"]: [{ x: 1, y: 1 }, { x: 2, y: 2 }] };
  f.walls = [{ x: 6, y: 4 }];
  plan.floors[0] = withCollision(f);
  return plan;
}

function moving(plan: BuildingJSON, layer: Item["layer"]) {
  const doc = new StudioDocument(plan), f = doc.plan.floors[0];
  const all = itemsFor(f), item = all.find(i => i.layer === layer)!;
  const check = moveCheck(doc.plan, item, all);
  const preview = (x: number, y: number) => check(shifted(item, {x, y}));
  const apply = (x: number, y: number) => doc.apply(editItem(doc.plan, item, {x, y}));
  function reject(x: number, y: number, expected: RegExp) {
    const before = doc.plan, message = preview(x, y);
    expect(message).toMatch(expected);
    expect(() => apply(x, y)).toThrow(message!);
    expect(doc.plan).toBe(before);
    expect(doc.canUndo).toBe(false);
  }
  return { doc, item, preview, apply, reject };
}

it("protects an invisible inbound landing on both move paths and preserves the return trip on a valid move", () => {
  const { doc, preview, apply, reject } = moving(links(), "portal");
  expect(doc.validate()).toEqual([]);
  reject(3, 3, /landing/i);
  const before = doc.plan, other = before.floors[1];
  expect(preview(6, 4)).toBeNull();
  apply(6, 4);
  expect(doc.validate()).toEqual([]);
  expect(doc.plan.floors[1]).toBe(other);
  expect(doc.plan.floors[0].furniture[0]).toMatchObject({ x: 6, y: 4 });
  doc.undo();
  expect(doc.plan).toBe(before);
});

it("does not let an entrance cut off a reachable landing through a narrow passage", () => {
  const plan = links(), f = plan.floors[0];
  f.spawn = {x:1, y:3};
  for (let y = 0; y < f.height; y++) if (y !== 3) f.walls.push({x:4, y});
  plan.floors[1].portals[0].toX = 6;
  plan.floors[0] = withCollision(f);
  const { doc, reject } = moving(plan, "portal");
  expect(doc.validate()).toEqual([]);
  reject(4, 3, /cut off/i);
});

it("checks every translated meeting spot, including the second, before changing the boundary", () => {
  const { doc, preview, apply, reject } = moving(meeting(), "area");
  expect(doc.validate()).toEqual([]);
  reject(5, 3, /spot|wall/i); // second spot moves to (6, 4), on a wall
  const before = doc.plan;
  expect(preview(1, 1)).toBeNull();
  expect(preview(3, 0)).toBeNull();
  apply(3, 0);
  expect(doc.plan.floors[0].anchors["__proto__"]).toEqual([{ x: 3, y: 0 }, { x: 4, y: 1 }]);
  expect(doc.validate()).toEqual([]);
  doc.undo();
  expect(doc.plan).toBe(before);
});

it("requires moved standing spots to be reachable, not only visibly empty", () => {
  const plan = meeting(), f = plan.floors[0];
  f.walls = Array.from({ length: f.height }, (_, y) => ({x:5, y}));
  plan.floors[0] = withCollision(f);
  const { doc, reject } = moving(plan, "area");
  expect(doc.validate()).toEqual([]);
  reject(6, 1, /reachable|cut off/i);
});

it("protects an anchorless department's access without rejecting unrelated unfinished floors", () => {
  const plan = addFloor(open(), "unfinished", size), f: Floor = plan.floors[0];
  f.areas = [{x:1, y:1, w:2, h:2, type:"DEPARTMENT", department:"Design", name:"Design"}];
  f.walls = Array.from({ length: f.height }, (_, y) => ({x:5, y}));
  plan.floors[0] = withCollision(f);
  const { doc, preview, apply, reject } = moving(plan, "area");
  expect(doc.validate().length).toBeGreaterThan(0); // No link to the unrelated floor yet.
  reject(6, 1, /reachable|cut off/i);
  expect(preview(2, 3)).toBeNull();
  apply(2, 3);
  expect(doc.plan.floors[0].areas[0]).toMatchObject({x:2,y:3});
});
