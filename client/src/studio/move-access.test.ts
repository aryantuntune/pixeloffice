import { expect, it } from "vitest";
import { type BuildingJSON, type Floor } from "@pixeloffice/shared";
import { blankOffice, addFloor } from "./floor-edits";
import { editItem, itemsFor, moveCheck, shifted, type Item } from "./items";
import { StudioDocument, withCollision } from "./document";
import { RoomSpot } from "./rooms";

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

function divided() {
  const plan = blankOffice("study", "Studio", { width: 5, height: 5, name: "Ground" });
  const floor = plan.floors[0];
  floor.spawn = { x: 0, y: 2 };
  floor.walls = Array.from({ length: 5 }, (_, y) => ({ x: 2, y }));
  floor.areas = [{ x: 0, y: 0, w: 5, h: 5, name: "Meeting", type: "MEETING_ROOM" }];
  floor.anchors = { Meeting: [{ x: 1, y: 2 }] };
  plan.floors[0] = withCollision(floor);
  return plan;
}

it("uses the single-spot placement rule at preview and drop, preserving other spots and free chairs", () => {
  const plan = divided(), floor = plan.floors[0];
  floor.anchors.Meeting.push({ x: 1, y: 3 });
  floor.furniture = [
    { kind: "chair", x: 1, y: 4, w: 1, h: 1, solid: false },
    { kind: "beanbag", x: 0, y: 4, w: 1, h: 1, solid: false },
  ];
  const { doc, item, preview, apply, reject } = moving(plan, "anchor");
  const before = doc.plan, area = itemsFor(item.floor).find(i => i.layer === "area")!;
  const add = new RoomSpot(before, area);
  expect(doc.validate()).toEqual([]);
  expect(preview(4, 2)).toBe(add.preview({ x: 4, y: 2 }).problem);
  reject(4, 2, /reachable/);
  reject(1, 3, /spot 2/);
  reject(0, 2, /arrival/i);
  reject(2, 3, /wall/i);
  expect(preview(1, 2)).toBeNull();
  expect(editItem(before, item, { x: 1, y: 2 })).toBe(before);
  for (const x of [0, 1]) {
    expect(preview(x, 4)).toBeNull();
    apply(x, 4);
    expect(doc.plan.floors[0].anchors.Meeting).toEqual([{ x, y: 4 }, { x: 1, y: 3 }]);
    expect(doc.validate()).toEqual([]);
    doc.undo();
    expect(doc.plan).toBe(before);
  }
});

it("rechecks the next arrival against reachable spots, named areas and seats", () => {
  const plan = divided();
  const { doc, reject, preview, apply } = moving(plan, "spawn");
  const before = doc.plan;
  expect(doc.validate()).toEqual([]);
  reject(4, 2, /cut off/);
  expect(preview(0, 4)).toBeNull();
  apply(0, 4);
  expect(doc.validate()).toEqual([]);
  expect(doc.plan.floors[0].spawn).toEqual({ x: 0, y: 4 });
  doc.undo();
  expect(doc.plan).toBe(before);

  const floor = plan.floors[0];
  floor.anchors = {};
  floor.areas = [{ name: "Design", type: "DEPARTMENT", department: "Design", x: 0, y: 0, w: 2, h: 2 }];
  moving(plan, "spawn").reject(4, 2, /cut off Design/);
  floor.areas = [];
  floor.desks = [{ x: 0, y: 3, seatX: 1, seatY: 2, department: "Design" }];
  plan.floors[0] = withCollision(floor);
  moving(plan, "spawn").reject(4, 2, /cut off/);
});

it("retires the old arrival only, even when another requirement shares its coordinates", () => {
  const plan = divided(), f = plan.floors[0];
  f.anchors.Meeting = [{ ...f.spawn }];
  moving(plan, "spawn").reject(4, 2, /cut off/);
  f.anchors = {};
  f.areas = [];
  const { doc, preview, apply } = moving(plan, "spawn");
  expect(preview(4, 2)).toBeNull();
  apply(4, 2);
  expect(doc.validate()).toEqual([]);
});

it("protects the only detour when moving an existing collision-only tile", () => {
  const plan = divided(), f = plan.floors[0];
  f.walls.pop();
  f.anchors.Meeting = [{ x: 4, y: 1 }];
  f.collisionOnly = [{ x: 4, y: 4 }];
  plan.floors[0] = withCollision(f);
  const { doc, reject, preview, apply } = moving(plan, "collision");
  const before = doc.plan;
  expect(doc.validate()).toEqual([]);
  reject(2, 4, /cut off/);
  expect(preview(3, 3)).toBeNull();
  apply(3, 3);
  expect(doc.validate()).toEqual([]);
  expect(doc.plan.floors[0].solid[4][4]).toBe(false);
  expect(doc.plan.floors[0].solid[3][3]).toBe(true);
  doc.undo();
  expect(doc.plan).toBe(before);
});

it("rechecks incoming landings on the current plan even when the local floor is shared", () => {
  const plan = links(), f = plan.floors[0];
  f.areas = [{ x: 0, y: 0, w: 7, h: 5, name: "Team", type: "MEETING_ROOM" }];
  f.anchors = { Team: [{ x: 1, y: 1 }] };
  f.collisionOnly = [{ x: 8, y: 1 }];
  plan.floors[0] = withCollision(f);
  const point = { x: 5, y: 1 };
  const [floor, annex] = plan.floors;
  const updated = { ...plan, floors: [floor, { ...annex, portals: [{ ...annex.portals[0], toX: 5, toY: 1 }] }] };
  for (const layer of ["anchor", "spawn", "collision"] as const) {
    const all = itemsFor(floor), item = all.find(i => i.layer === layer)!;
    expect(moveCheck(plan, item, all)(shifted(item, point))).toBeNull();
    expect(() => editItem(updated, item, point)).toThrow(/landing/i);
    expect(() => editItem(plan, { ...item, x: item.x + 1 }, point)).toThrow(/again/);
    expect(() => editItem({ ...plan, floors: [{ ...floor }, annex] }, item, point)).toThrow(/again/);
  }
});

it("allows a local repair when other floors are still unfinished", () => {
  const plan = addFloor(divided(), "unfinished", size);
  const f = plan.floors[0];
  f.anchors.Meeting = [{ x: 4, y: 2 }];
  const { doc, preview, apply } = moving(plan, "anchor");
  const before = doc.plan;
  expect(doc.validate().some(p => p.code === "BAD_ANCHOR")).toBe(true);
  expect(preview(1, 4)).toBeNull();
  apply(1, 4);
  expect(doc.validate().some(p => p.code === "BAD_ANCHOR")).toBe(false);
  expect(doc.validate().length).toBeGreaterThan(0);
  doc.undo();
  expect(doc.plan).toBe(before);
});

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
