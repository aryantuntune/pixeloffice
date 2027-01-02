import { describe, expect, it } from "vitest";
import { FloorNavigation, LAYOUT_LIMITS, parseBuilding, type BuildingJSON, type Floor } from "@pixeloffice/shared";
import { readPlanFile, StudioDocument, withCollision } from "./document";
import { addFloor, blankOffice, clippedItems, proposeFloorSize, updateFloor } from "./floor-edits";

const size = { name: "Ground", width: 7, height: 5 };
const shrink = { ...size, height: 4 };

// The missing bottom row contains no records. It is nevertheless the sole
// route around the wall from the entrance to the right side of the floor.
function corridor() {
  const plan = blankOffice("hq", "HQ", size), f = plan.floors[0];
  f.spawn = { x: 1, y: 1 };
  f.walls = Array.from({ length: 4 }, (_, y) => ({ x: 3, y }));
  plan.floors[0] = withCollision(f);
  return plan;
}

type Dependency = "desk" | "spot" | "department" | "landing" | "approach";
function withDependency(type: Dependency): BuildingJSON {
  let plan = corridor();
  const f = plan.floors[0];
  if (type === "desk") {
    const desk = { x: 4, y: 1, seatX: 4, seatY: 2, department: "Design" as const };
    f.desks = [desk];
    f.furniture = [{ x: desk.x, y: desk.y, w: 2, h: 1, solid: true, kind: "desk" }];
  } else if (type === "spot") {
    f.areas = [{ name: "Review", type: "MEETING_ROOM", x: 5, y: 1, w: 1, h: 1 }];
    f.anchors = { Review: [{ x: 5, y: 1 }] };
  } else if (type === "department") {
    f.areas = [{ name: "Design", type: "DEPARTMENT", department: "Design", x: 5, y: 1, w: 1, h: 1 }];
  } else {
    plan = addFloor(plan, "annex", { ...size, name: "Annex" });
    const other = plan.floors[1];
    f.portals = [{ x: type === "approach" ? 6 : 0, y: 2, kind: "stairs", toFloorId: other.id, toX: 1, toY: 1 }];
    other.portals = [{ x: 2, y: 1, kind: "stairs", toFloorId: f.id, toX: type === "landing" ? 5 : 1, toY: 2 }];
  }
  plan.floors[0] = withCollision(f);
  return plan;
}

function importedLanding(x: number, y: number) {
  const plan = withDependency("landing");
  const portal = plan.floors[1].portals[0];
  portal.toX = x;
  portal.toY = y;
  return new StudioDocument(readPlanFile(JSON.stringify(plan)));
}

describe("incoming landings in unfinished drafts", () => {
  it.each([
    [8, 2, 7, 4], [2, 6, 6, 5], [8, 6, 6, 4],
  ])("allows an unrelated change with a landing at %i, %i to %i × %i", (x, y, width, height) => {
    const doc = importedLanding(x, y);
    const before = doc.plan, floor = before.floors[0];
    const original = doc.export(), problems = doc.validate();
    expect(problems.map(issue => issue.code)).toEqual(["PORTAL_TARGET_BLOCKED", "NO_RETURN"]);
    expect(clippedItems(before, floor, width, height)).toEqual([]);
    const preview = proposeFloorSize(before, floor, width, height);
    expect(doc.plan).toBe(before);
    doc.apply(updateFloor(before, floor, { ...size, width, height }, 0));
    const after = doc.plan;
    expect(after.floors[0]).toEqual(preview);
    expect(after.floors[1]).toBe(before.floors[1]);
    expect(doc.validate()).toEqual(problems);
    const exported = doc.export();
    expect(readPlanFile(exported)).toEqual(after);
    doc.undo();
    expect(doc.export()).toBe(original);
    expect(doc.dirty).toBe(false);
    doc.redo();
    expect(doc.export()).toBe(exported);
    expect(doc.validate()).toEqual(problems);
  });

  it.each([
    [8, 4, 7, 4, "row 4"], [6, 6, 6, 5, "column 6"],
    [2, 4, 7, 4, "row 4"], [6, 2, 6, 5, "column 6"], [6, 4, 6, 4, "column 6 and row 4"],
  ] as const)("blocks the newly lost coordinate at %i, %i on a %i × %i floor", (x, y, width, height, lost) => {
    const doc = importedLanding(x, y);
    const before = doc.plan, floor = before.floors[0];
    const message = `Landing from Annex at ${x}, ${y} (would lose ${lost})`;
    expect(clippedItems(before, floor, width, height)).toEqual([message]);
    expect(() => proposeFloorSize(before, floor, width, height)).toThrow(message);
    expect(() => updateFloor(before, floor, { ...size, width, height }, 0)).toThrow(message);
    expect(doc.plan).toBe(before);
    expect(doc.dirty || doc.canUndo || doc.canRedo).toBe(false);
    expect(doc.historyCost).toBe(0);
  });

  it("checks the final dimensions when expansion restores a column while the height shrinks", () => {
    const doc = importedLanding(7, 2);
    const before = doc.plan;
    doc.apply(updateFloor(before, before.floors[0], { ...shrink, width: 8 }, 0));
    expect(doc.plan.floors[0]).toMatchObject({ width: 8, height: 4 });
    expect(doc.validate().map(issue => issue.code)).toEqual(["PORTAL_TARGET_BLOCKED", "NO_RETURN"]);
    doc.undo();
    expect(doc.plan).toBe(before);
  });
});

describe("floor resize keeps existing paths", () => {
  it.each(["desk", "spot", "department", "landing", "approach"] as const)(
    "does not cut off a previously reachable %s when no object is clipped", type => {
      const doc = new StudioDocument(withDependency(type));
      const before = doc.plan, f = before.floors[0];
      expect(() => parseBuilding(before)).not.toThrow();
      expect(clippedItems(before, f, shrink.width, shrink.height)).toEqual([]);
      expect(() => doc.apply(updateFloor(before, f, shrink, 0))).toThrow(/cut off/);
      expect(doc.plan).toBe(before);
      expect(doc.dirty).toBe(false);
      expect(doc.canUndo || doc.canRedo).toBe(false);
      expect(doc.historyCost).toBe(0);
      expect(doc.validate()).toEqual([]);
    },
  );

  it("allows an empty enclosed section and a surviving detour with exact undo/redo", () => {
    const empty = new StudioDocument(corridor());
    empty.apply(updateFloor(empty.plan, empty.plan.floors[0], shrink, 0));
    expect(empty.validate()).toEqual([]); // No required point on the far side.

    const plan = withDependency("landing");
    plan.floors[0] = withCollision({ ...plan.floors[0], walls: plan.floors[0].walls.slice(0, 3) });
    const doc = new StudioDocument(plan), before = doc.plan;
    expect(doc.validate()).toEqual([]);
    doc.apply(updateFloor(before, before.floors[0], shrink, 0));
    const after = doc.plan;
    expect(after.floors[1]).toBe(before.floors[1]);
    expect(new FloorNavigation(after.floors[0]).canStand(5, 2)).toBe(true);
    expect(doc.validate()).toEqual([]);
    expect(doc.dirty).toBe(true);
    doc.undo();
    expect(doc.plan).toBe(before);
    expect(doc.dirty).toBe(false);
    doc.redo();
    expect(doc.plan).toBe(after);
    expect(doc.validate()).toEqual([]);
  });

  it("allows existing inaccessible areas and an unrelated unfinished floor", () => {
    const plan = addFloor(corridor(), "unfinished", size), f = plan.floors[0];
    f.walls.push({ x: 5, y: 1 });
    f.areas = [{ x: 5, y: 1, w: 1, h: 1, name: "Unfinished team", type: "DEPARTMENT" }];
    plan.floors[0] = withCollision(f);
    const doc = new StudioDocument(plan);
    const issues = doc.validate();
    expect(issues.map(e => e.code)).toEqual(["AREA_UNREACHABLE", "NO_ROUTE", "NO_RETURN"]);
    doc.apply(updateFloor(doc.plan, doc.plan.floors[0], shrink, 0));
    expect(doc.validate()).toEqual(issues);
    expect(doc.canUndo).toBe(true);
  });

  it("uses final mixed-axis dimensions rather than rejecting a surviving new detour", () => {
    const plan = blankOffice("hq", "HQ", size), f = plan.floors[0];
    f.spawn = { x: 1, y: 1 };
    // Shrinking height alone would isolate the bottom-right corner. Width
    // expansion in the same edit creates a route around the other wall end.
    f.walls = [...Array.from({ length: 4 }, (_, x) => ({ x: x + 3, y: 2 })), { x: 3, y: 3 }];
    f.areas = [{ x: 5, y: 3, w: 1, h: 1, name: "Design", type: "DEPARTMENT" }];
    plan.floors[0] = withCollision(f);
    const doc = new StudioDocument(plan), before = doc.plan;
    expect(doc.validate()).toEqual([]);
    expect(() => updateFloor(before, before.floors[0], shrink, 0)).toThrow(/Design/);
    const mixed = { ...shrink, width: 8 };
    doc.apply(updateFloor(before, before.floors[0], mixed, 0));
    expect(doc.plan.floors[0]).toMatchObject({ width: 8, height: 4 });
    expect(doc.validate()).toEqual([]);
    doc.undo();
    expect(doc.plan).toBe(before);
    doc.apply(updateFloor(before, before.floors[0], { ...size, width: 8, height: 6 }, 0));
    expect(doc.validate()).toEqual([]);
  });

  it("checks aggregate tile budget and clipping before accessing candidate collision geometry", () => {
    let plan = corridor();
    const max = { ...size, width: LAYOUT_LIMITS.side, height: LAYOUT_LIMITS.side };
    for (let i = 0; i < Math.floor(LAYOUT_LIMITS.tiles / (max.width * max.height)); i++) {
      plan = addFloor(plan, "large-" + i, max);
    }
    const original = plan.floors[0];
    const access = (): never => { throw new Error("candidate collision should not be accessed"); };
    // These sentinel getters only instrument guard ordering; no malformed
    // document is admitted to Studio and nothing is written to storage.
    const budgetFloor = { ...original, get furniture(): Floor["furniture"] { return access(); } };
    plan.floors[0] = budgetFloor;
    expect(() => updateFloor(plan, budgetFloor, max, 0)).toThrow(/tiles across all floors/);
    const clipped = { ...original, get solid(): Floor["solid"] { return access(); } };
    plan.floors[0] = clipped;
    expect(() => updateFloor(plan, clipped, { ...size, height: 3 }, 0)).toThrow(/Wall/);
  });
});
