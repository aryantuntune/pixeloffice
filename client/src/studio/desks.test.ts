import { describe, expect, it } from "vitest";
import {
  buildDefaultBuilding, FloorNavigation, deriveCollision, validateLayout, type Floor,
} from "@pixeloffice/shared";
import { StudioDocument, withCollision } from "./document";
import { blankOffice } from "./floor-edits";
import { adjustDesk, deskPlan, deskDefaults, deskFootprint, DeskRow, SEAT_POSITIONS, usableSeats, workstation } from "./desks";
import { editItem, itemKey, itemsFor } from "./items";

const blank = (width = 24, height = 20) => blankOffice("id", "Office", { name: "Hall", width, height });
const origin = { x: 3, y: 3 };
const options = { ...deskDefaults(), count: 3, gap: 2 };

function fixture(change: (floor: Floor) => void, plan = blank()) {
  change(plan.floors[0]);
  plan.floors[0] = withCollision(plan.floors[0]);
  return plan;
}

describe("desk rows", () => {
  for (const seat of Object.keys(SEAT_POSITIONS) as (keyof typeof SEAT_POSITIONS)[]) {
    it.each(["across", "down"] as const)("places " + seat + " seats %s with two full aisle tiles and one undo", axis => {
      const doc = new StudioDocument(blank());
      const prior = doc.plan;
      const row = new DeskRow(prior, prior.floors[0], { ...options, axis, seat });
      const preview = row.preview(origin);
      expect(preview.problem).toBeNull();
      expect(preview.artwork).toHaveLength(6);
      expect(doc.dirty).toBe(false);
      const edit = row.place(origin);
      doc.apply(edit.plan);
      const [floor] = doc.plan.floors;
      const items = itemsFor(floor).filter(it => it.layer === "desk");
      expect(items).toHaveLength(3);
      expect(itemKey(items[0])).toBe(edit.selection);
      expect(items.map(it => it.artwork.length)).toEqual([2, 2, 2]);
      expect(floor.furniture).toEqual(preview.artwork);
      expect(floor.solid.flat().filter(Boolean)).toHaveLength(6);
      expect(usableSeats(floor)).toBe(3);
      for (const [i, d] of floor.desks.entries()) {
        expect(d.seatX - d.x).toBe(SEAT_POSITIONS[seat].x);
        expect(d.seatY - d.y).toBe(SEAT_POSITIONS[seat].y);
        expect(floor.solid[d.seatY][d.seatX]).toBe(false);
        if (!i) continue;
        const prev = floor.desks[i - 1];
        expect(axis === "across" ? Math.min(d.x, d.seatX) - Math.max(prev.x + 1, prev.seatX) :
          Math.min(d.y, d.seatY) - Math.max(prev.y, prev.seatY)).toBe(3);
      }
      expect(doc.validate()).toEqual([]);
      expect(new StudioDocument(JSON.parse(doc.export())).plan).toEqual(doc.plan);
      doc.undo();
      expect(doc.plan).toBe(prior);
      expect(doc.canUndo).toBe(false);
      doc.redo();
      expect(doc.plan).toBe(edit.plan);
    });
  }

  it("shows the complete row on an empty floor before the first key press", () => {
    const plan = blank(12, 12);
    for (const seat of Object.keys(SEAT_POSITIONS) as (keyof typeof SEAT_POSITIONS)[]) {
      const row = new DeskRow(plan, plan.floors[0], { ...options, gap: 1, seat });
      expect(row.preview(row.start).problem).toBeNull();
    }
  });

  it("includes side chairs when measuring and rejects invalid count, gap, axis and coordinates", () => {
    expect(deskFootprint({ ...options, seat: "left" })).toMatchObject({ width: 13, height: 1, left: -1 });
    for (const settings of [{ count: NaN }, { count: 1.5 }, { count: 0 }, { count: 129 }, { gap: -1 },
      { gap: 2.8 }, { gap: Infinity }, { axis: "other" as const }, { seat: "constructor" as const }]) {
      expect(() => deskFootprint({ ...options, ...settings } as typeof options)).toThrow();
    }
    const plan = blank(5, 5);
    expect(() => new DeskRow(plan, plan.floors[0], options)).toThrow(/larger/);
    const row = new DeskRow(plan, plan.floors[0], { ...deskDefaults(), seat: "left" });
    for (const x of [-1, 0, 1.1, NaN, 4]) expect(() => row.place({ x, y: 0 })).toThrow(/floor/);
    expect(() => row.place({ x: 1, y: 0 })).not.toThrow();
  });

  it("leaves the plan and undo history intact on a conflict in the last seat or the aisle", () => {
    for (const x of [11, 6]) {
      const doc = new StudioDocument(fixture(f => f.walls.push({ x, y: 4 })));
      const prior = doc.export();
      const row = new DeskRow(doc.plan, doc.plan.floors[0], options);
      expect(row.preview(origin).problem).toContain(x === 11 ? "Desk 3" : "Aisle");
      expect(() => doc.apply(row.place(origin).plan)).toThrow("Wall");
      expect(doc.export()).toBe(prior);
      expect(doc.canUndo).toBe(false);
    }
  });

  it("protects the arrival, spots, legacy obstacles, unmapped seats, walkable artwork, links and landings", () => {
    for (const xy of [origin, { ...origin, y: 4 }]) {
      const changes: ((floor: Floor) => void)[] = [
        f => { f.spawn = xy; }, f => { f.anchors.room = [xy]; }, f => { f.collisionOnly = [xy]; },
        f => { f.desks = [{ x: 1, y: xy.y, seatX: xy.x, seatY: xy.y, department: "HR" }]; },
        f => { f.furniture = [{ kind: "chair", solid: false, w: 1, h: 1, ...xy }]; },
        f => { f.portals = [{ ...xy, toX: 1, toY: 1, kind: "stairs", toFloorId: "other" }]; },
      ];
      for (const change of changes) {
        const plan = fixture(change);
        expect(() => new DeskRow(plan, plan.floors[0], options).place(origin)).toThrow(/clear/);
      }
      const plan = blank();
      const other = { ...blank().floors[0], id: "other", index: 1 };
      other.portals.push({ x: 1, y: 1, toX: xy.x, toY: xy.y, kind: "stairs", toFloorId: "ground" });
      plan.floors.push(other);
      expect(() => new DeskRow(plan, plan.floors[0], options).place(origin)).toThrow(/landing/);
    }
  });

  it("checks the final shape for inaccessible new seats and inaccessible existing areas without anchors", () => {
    const plan = blank(6, 6);
    const row = new DeskRow(plan, plan.floors[0], { ...options, gap: 0 });
    const wall = { x: 0, y: 4 };
    expect(() => row.place(wall)).toThrow(/path/);
    const divided = fixture(f => f.areas.push({
      name: "A studio", type: "DEPARTMENT", x: 0, y: 0, w: 2, h: 1,
    }), blank(6, 6));
    const blocks = new DeskRow(divided, divided.floors[0], { ...options, gap: 0 });
    expect(() => blocks.place({ x: 0, y: 2 })).toThrow(/A studio/);
    expect(() => blocks.place({ x: 0, y: 1 })).toThrow(/A studio/);
    const ok = new DeskRow(divided, divided.floors[0], { ...options, gap: 0, count: 2 }).place({ x: 0, y: 1 });
    expect(ok.plan.floors[0].desks.length).toBe(2);
  });

  it("tests an existing portal approach, seat, room spot and inbound landing behind the last desk", () => {
    const changes: ((f: Floor) => void)[] = [
      f => f.portals.push({ x: 1, y: 0, toX: 0, toY: 0, toFloorId: "elsewhere", kind: "stairs" }),
      f => f.desks.push({ x: 0, y: 0, seatX: 2, seatY: 0, department: "HR" }),
      f => { f.anchors.room = [{ x: 0, y: 0 }]; },
      f => f.portals.push({ x: 2, y: 5, toX: 1, toY: 0, toFloorId: "ground", kind: "elevator" }),
    ];
    for (const change of changes) {
      const plan = fixture(change, blank(6, 6));
      const row = new DeskRow(plan, plan.floors[0], { ...options, gap: 0 });
      expect(() => row.place({ x: 0, y: 1 })).toThrow(/cut off/);
    }
  });

  it("preserves rugs, exact offsets, object order and unrelated floors on a team change and copy", () => {
    const prior = fixture(f => f.furniture.push({ ...origin, kind: "rug", w: 8, h: 4, solid: false }));
    prior.floors.push({ ...blank().floors[0], id: "upper", index: 1 });
    const plan = new DeskRow(prior, prior.floors[0], { ...deskDefaults(), seat: "right" }).place(origin).plan;
    const floor = plan.floors[0], desk = itemsFor(floor)[0];
    expect(deskDefaults(floor.desks[0]).seat).toBe("right");
    expect(adjustDesk(plan, desk, "Engineering", "right")).toBe(plan);
    const adjusted = adjustDesk(plan, desk, "HR", "aboveRight");
    const changed = adjusted.floors[0];
    expect(changed.furniture.map(f => f.kind)).toEqual(["rug", "desk-hr", "chair-hr"]);
    expect(changed.furniture[0]).toBe(prior.floors[0].furniture[0]);
    expect(changed.furniture[2]).toMatchObject({ x: 4, y: 2 });
    expect(changed.desks[0]).toMatchObject({ seatX: 4, seatY: 2, department: "HR" });
    expect(changed.solid[3]).toBe(floor.solid[3]);
    expect(adjusted.floors[1]).toBe(prior.floors[1]);
    expect(() => adjustDesk(adjusted, desk, "Design", "right")).toThrow(/again/);
    const copy = new DeskRow(adjusted, changed, { ...deskDefaults(changed.desks[0]), count: 2 }).place({ x: 2, y: 8 });
    expect(copy.plan.floors[0].desks[0]).toBe(changed.desks[0]);
    expect(copy.plan.floors[0].desks[2]).toMatchObject({ department: "HR", seatX: 6, seatY: 7 });
  });

  it("does not move an imported solid chair into the only path to a meeting room", () => {
    const doc = new StudioDocument(fixture(f => {
      f.spawn = { x: 0, y: 1 };
      const { desk, furniture } = workstation("Design", "belowLeft", 2, 2);
      f.desks = [desk];
      f.furniture = [furniture[0], { ...furniture[1], solid: true }];
      f.walls = [{ x: 2, y: 0 }, { x: 1, y: 3 }, { x: 3, y: 3 }, { x: 2, y: 4 }];
      f.areas.push({ name: "Meeting", type: "MEETING_ROOM", x: 5, y: 0, w: 2, h: 5 });
      f.anchors.Meeting = [{ x: 5, y: 1 }];
    }, blank(7, 5)));
    const before = doc.export();
    const floor = doc.plan.floors[0];
    const desk = itemsFor(floor).find(item => item.layer === "desk")!;
    expect(doc.collision).toBeNull();
    expect(new FloorNavigation(floor).canStand(5, 1)).toBe(true);
    expect(() => doc.apply(adjustDesk(doc.plan, desk, "Design", "aboveLeft"))).toThrow(/reachable seat/);
    expect(doc.export()).toEqual(before);
    expect(doc.canUndo).toBe(false);
    // A different team supplies standard artwork and a walkable chair.
    doc.apply(adjustDesk(doc.plan, desk, "HR", "aboveLeft"));
    expect(new FloorNavigation(doc.plan.floors[0]).canStand(5, 1)).toBe(true);
    doc.undo();
    expect(doc.export()).toEqual(before);
  });

  it("keeps the current chair when a seat adjustment or move fails", () => {
    const plan = fixture(f => f.walls.push({ x: 5, y: 3 }));
    const placed = new DeskRow(plan, plan.floors[0], deskDefaults()).place(origin).plan;
    const desk = itemsFor(placed.floors[0])[0];
    expect(() => adjustDesk(placed, desk, "HR", "right")).toThrow(/Wall/);
    expect(placed.floors[0].furniture[1].kind).toBe("chair-engineering");
    const isolated = fixture(f => { f.walls = Array.from({ length: f.width }, (_, x) => ({ x, y: 5 })); }, blank(10, 10));
    isolated.floors[0].spawn = { x: 2, y: 1 };
    const withDesk = new DeskRow(isolated, isolated.floors[0], deskDefaults()).place(origin).plan;
    const target = itemsFor(withDesk.floors[0])[0];
    expect(() => editItem(withDesk, target, { x: 3, y: 6 })).toThrow(/path/);
  });

  it("counts distinct reachable seats, preserves unrelated invalid drafts and works on the starter", () => {
    expect(buildDefaultBuilding().floors.map(usableSeats)).toEqual([0, 8, 28]);
    const plan = blank();
    const f = plan.floors[0];
    const first = workstation("Design", "right", 2, 1);
    f.furniture.push(...first.furniture);
    f.desks.push(first.desk, { ...first.desk }, { ...first.desk, seatX: 15 });
    f.solid = deriveCollision(f);
    expect(usableSeats(f)).toBe(1);
    expect(validateLayout(plan).length).toBeGreaterThan(0);
    const edit = new DeskRow(plan, f, options).place(origin);
    expect(usableSeats(edit.plan.floors[0])).toBe(4);
    expect(validateLayout(edit.plan).length).toBeGreaterThan(0);
  });
});

describe("planned desk seats by team", () => {
  const empty = { Engineering: 0, Product: 0, Design: 0, HR: 0 };
  function office() {
    const floor = blank(12, 9).floors[0];
    const desk = workstation("Product", "right", 2, 2).desk;
    const body = { kind: "desk", x: 2, y: 2, w: 2, h: 1, solid: true } as const;
    floor.desks.push(desk);
    floor.furniture.push(body);
    return { floor, desk, body };
  }

  it("matches the starter inspector and keeps floor coordinates independent", () => {
    const starter = buildDefaultBuilding();
    const before = JSON.stringify(starter);
    const summary = deskPlan(starter.floors);
    expect(summary.floors.map(f => f.total)).toEqual([0, 8, 28]);
    expect(summary.total).toBe(36);
    expect(summary.teams).toEqual({ Engineering: 10, Product: 10, Design: 10, HR: 6 });
    expect(summary.floors[0].teams).toEqual(empty);
    expect(JSON.stringify(starter)).toBe(before);
    const { floor } = office();
    const first = withCollision(floor);
    const second = { ...first, name: "Renamed", index: 3, id: "other" };
    const sameSpot = deskPlan([second, first]);
    expect(sameSpot.total).toBe(2);
    expect(sameSpot.teams).toEqual({ ...empty, Product: 2 });
    expect(sameSpot.floors.map(f => [f.index, f.name])).toEqual([[3, "Renamed"], [0, "Hall"]]);
  });

  it("uses authored departments and ignores unqualified bodies, wrong teams and unusable seats", () => {
    const { floor, desk, body } = office();
    floor.areas.push({ type: "DEPARTMENT", department: "HR", name: "HR", x: 0, y: 0, w: 6, h: 5 });
    floor.furniture.push({ ...body, solid: false }, { ...body, w: 1 }, { ...body, kind: "plant" });
    floor.desks.unshift({ ...desk, seatX: 9 });
    const count = () => deskPlan([withCollision(floor)]);
    expect(count().teams).toEqual({ ...empty, Product: 1 });
    floor.furniture = [{ ...body, kind: "desk-product" }];
    floor.desks.unshift({ ...desk, department: "HR" });
    expect(count().teams).toEqual({ ...empty, Product: 1 });
    floor.furniture = [{ ...body, kind: "desk-engineering" }];
    expect(count().teams).toEqual(empty);
    floor.furniture = [body];
    floor.walls = Array.from({ length: floor.height }, (_, y) => ({ x: 5, y }));
    expect(count().total).toBe(0);
    expect(count().teams).toEqual(empty);
  });

  it.each(["same team", "two teams", "one body", "one seat", "physical bodies"])(
    "keeps the unique total and withholds ambiguous attribution for %s", conflict => {
      const { floor, desk, body } = office();
      if (conflict === "same team") floor.desks.push({ ...desk });
      if (conflict === "two teams") floor.desks.push({ ...desk, department: "HR" });
      if (conflict === "one body") floor.desks.push({ ...desk, department: "HR", seatX: 2, seatY: 3 });
      if (conflict === "one seat") {
        floor.furniture.push({ ...body, x: 5 });
        floor.desks.push({ ...desk, department: "HR", x: 5 });
      }
      if (conflict === "physical bodies") floor.furniture.push({ ...body });
      const clean = withCollision(office().floor);
      for (const desks of [floor.desks, [...floor.desks].reverse()]) {
        const ambiguous = withCollision({ ...floor, id: "other", index: 1, desks });
        const result = deskPlan([clean, ambiguous]);
        expect(usableSeats(ambiguous)).toBe(1);
        expect(result.floors[1].total).toBe(1);
        expect(result.floors[1].teams).toBeNull();
        expect(result.floors[0].teams).toEqual({ ...empty, Product: 1 });
        expect(result.total).toBe(2);
        expect(result.teams).toBeNull();
      }
    },
  );

  it("uses the last qualifying body and consumes each body on its first eligible record", () => {
    const { floor, desk, body } = office();
    floor.furniture.push({ ...body, kind: "desk-hr" });
    expect(deskPlan([withCollision(floor)]).total).toBe(0);
    floor.furniture.reverse();
    expect(deskPlan([withCollision(floor)]).total).toBe(1);
    floor.furniture = [body, { ...body, x: 5 }];
    const otherBody = { ...desk, x: 5 };
    const otherSeat = { ...desk, x: 5, seatX: 5, seatY: 3 };
    // The shared seat consumes both bodies. The next claim cannot reuse the second.
    for (const [order, total] of [
      [[desk, otherBody, otherSeat], 1], [[desk, otherSeat, otherBody], 2],
    ] as const) {
      const row = withCollision({ ...floor, desks: [...order] });
      expect(usableSeats(row)).toBe(total);
      expect(deskPlan([row])).toMatchObject({ total, teams: null });
    }
  });
});
