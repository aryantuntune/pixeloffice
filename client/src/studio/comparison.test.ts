import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, type BuildingJSON, type Floor } from "@pixeloffice/shared";
import { compareLayouts, ComparisonRequest, type FloorChange } from "./comparison";
import { changedTiles } from "./comparison-picture";
import { StudioDocument } from "./document";

function floor(id: string, index: number): Floor {
  return {
    id, name: "Studio", index, width: 7, height: 5, spawn: { x: 0, y: 0 },
    solid: Array.from({ length: 5 }, () => Array(7).fill(false)),
    anchors: {}, areas: [], portals: [], furniture: [], desks: [], walls: [],
  };
}

function office(): BuildingJSON {
  const first = floor("first", 1);
  first.portals.push({ kind: "stairs", x: 6, y: 4, toFloorId: "second", toX: 5, toY: 3 });
  return { id: "hq", name: "Tower", entryFloorId: first.id, schemaVersion: 1,
    floors: [first, floor("second", 2)] };
}

const layer = (change: FloorChange, name: string) => change.layers.find(l => l.label === name)!;

describe("read-only office comparison", () => {
  it("compares the seed by value and recognizes its effective defaults", () => {
    const live = new StudioDocument(buildDefaultBuilding());
    const plan = structuredClone(live.plan);
    plan.arrivalPolicy = "desk-first";
    plan.entryFloorId = "floor-2";
    plan.floors.reverse();
    expect(compareLayouts(live.plan, plan)).toEqual({ fields: [], floors: [] });
  });

  it("tracks stable floor IDs across a replacement even with identical names and indices", () => {
    const live = office(), next = office();
    next.id = "campus";
    next.name = "Annex";
    next.floors[1].id = "annex";
    next.arrivalPolicy = "reception-first";
    next.entryFloorId = "annex";
    next.floors[0].portals[0].toFloorId = "annex";
    const { fields, floors } = compareLayouts(live, next);
    expect(fields.map(c => c.label)).toEqual(["Office", "Plan ID", "Entrance", "New arrivals"]);
    expect(fields[2].draft).toContain("annex");
    expect(floors.map(c => [c.id, c.state])).toEqual([
      ["first", "Changed"], ["second", "Removed"], ["annex", "Added"],
    ]);
    const links = layer(floors[0], "Floor links");
    expect(links.removed[0].text).toContain("[second]");
    expect(links.added[0].text).toContain("[annex]");
  });

  it("separates renaming and resizing from changing the actual entrance", () => {
    const live = office(), next = office();
    const f = next.floors[0];
    f.index = 4;
    f.name = "Reception";
    f.width++;
    f.solid.forEach(row => row.push(false));
    const diff = compareLayouts(live, next);
    expect(diff.fields).toEqual([]);
    expect(diff.floors[0].fields.map(c => c.label)).toEqual(["Floor", "Size"]);
    f.spawn.x++;
    const changed = compareLayouts(live, next);
    expect(changed.fields[0]).toMatchObject({ label: "Entrance", draft: "Reception · first (1, 0)" });
    expect(changed.floors[0].fields[2].label).toBe("Arrival");
    expect(changedTiles(changed.floors[0], "draft").mask[1]).toBe(1);
    expect(changedTiles(changed.floors[0], "live").mask[0]).toBe(1);
    next.entryFloorId = "absent";
    expect(compareLayouts(live, next).fields[0].draft).toContain("Missing floor · absent");
  });

  it("reports a changed landing, a broken destination and a newly blocked return route", () => {
    const live = office(), next = office();
    const portal = next.floors[0].portals[0];
    const after = () => layer(compareLayouts(live, next).floors[0], "Floor links").added[0].text;
    portal.toX++;
    expect(after()).toContain("(6, 3)");
    portal.toX--;
    portal.label = "South";
    expect(after()).toContain("South");
    delete portal.label;
    next.floors[1].solid[3][5] = true;
    expect(after()).toContain("Unusable landing");
    next.floors.pop();
    expect(after()).toContain("Missing floor");
  });

  it("counts duplicates separately and detects draw order among retained items", () => {
    const live = office();
    const f = live.floors[0];
    const rug = { kind: "rug" as const, w: 2, h: 2, x: 0, y: 1, solid: false };
    const chair = { kind: "chair-engineering" as const, w: 1, h: 1, x: 0, y: 1, solid: false };
    f.furniture.push(rug, rug, chair);
    const next = structuredClone(live);
    next.floors[0].furniture = [chair, rug];
    const diff = layer(compareLayouts(live, next).floors[0], "Furnishings");
    expect(diff.reordered).toBe(true);
    expect(diff.removed).toHaveLength(1);
    expect(diff.added).toHaveLength(0);
    next.floors[0].furniture = [chair, rug, rug];
    expect(layer(compareLayouts(live, next).floors[0], "Furnishings")).toMatchObject({
      reordered: true, removed: [], added: [],
    });
  });

  it("includes desk bodies and seats, counting overlapping marks once on each side", () => {
    const live = office();
    live.floors[0].desks.push({ x: 1, y: 1, seatX: 1, seatY: 2, department: "Design" });
    const next = structuredClone(live);
    next.floors[0].desks[0].seatX = 2;
    next.floors[0].walls.push({ x: 1, y: 1 });
    next.floors[0].solid[1][1] = true;
    const [change] = compareLayouts(live, next).floors;
    expect(layer(change, "Desks").added[0].text).toContain("seat (2, 2)");
    const before = changedTiles(change, "live");
    const after = changedTiles(change, "draft");
    expect([before.count, after.count]).toEqual([3, 3]);
    expect([before.mask[15], after.mask[15], after.mask[16]]).toEqual([1, 0, 1]);
    expect(after.mask.slice(7, 14)).toEqual(Uint8Array.of(0, 1, 1, 0, 0, 0, 0));
  });

  it("groups adjacent changes in the raw grid without crossing rows or directions", () => {
    const live = office(), next = office();
    live.floors[0].solid[0][0] = true;
    next.floors[0].solid[0].fill(true, 1);
    next.floors[0].solid[1][0] = true;
    next.floors[0].collisionOnly = [{ x: 1, y: 0 }];
    const [change] = compareLayouts(live, next).floors;
    const grid = layer(change, "Collision");
    expect(grid.removed.map(c => c.text)).toEqual(["(0, 0)"]);
    expect(grid.added.map(c => c.text)).toEqual(["(1, 0) to (6, 0) · 6 tiles", "(0, 1)"]);
    expect(layer(change, "Extra blocked tiles").added).toHaveLength(1);
    expect(changedTiles(change, "draft").count).toBe(7);
  });

  it("identifies room names, bounds, named spots and spot priorities with unchanged totals", () => {
    const live = office(), next = office();
    live.floors[0].areas.push({ x: 2, y: 1, w: 3, h: 3, name: "Oak", type: "MEETING_ROOM" });
    next.floors[0].areas.push({ x: 2, y: 1, w: 4, h: 3, name: "Iris", type: "MEETING_ROOM" });
    const spots = [{ x: 2, y: 2 }, { x: 3, y: 2 }];
    live.floors[0].anchors = { Oak: spots, ["__proto__"]: spots };
    next.floors[0].anchors = { Iris: spots, ["__proto__"]: [...spots].reverse() };
    const [change] = compareLayouts(live, next).floors;
    expect(layer(change, "Rooms").added[0].text).toContain("Iris");
    expect(layer(change, "Spots").added).toHaveLength(4);
    expect(changedTiles(change, "live").count).toBe(9);
    expect(changedTiles(change, "draft").count).toBe(12);
  });
});

describe("comparison snapshot lifetime", () => {
  it("leaves the document and undo state intact even for an unfinished draft", async () => {
    const editor = new StudioDocument(office());
    editor.apply({ ...editor.plan, entryFloorId: "missing" });
    const state = editor.export();
    const request = new ComparisonRequest(async () => ({ building: buildDefaultBuilding(), revision: 41 }));
    const result = await request.run(editor.plan);
    expect(result?.revision).toBe(41);
    expect(editor.export()).toBe(state);
    expect(editor.dirty && editor.canUndo).toBe(true);
    editor.undo();
    expect(editor.plan).toEqual(office());
  });

  it("cancels stale refreshes and drops both late success and failure after dismissal", async () => {
    const jobs: { signal: AbortSignal; done: () => void; fail: () => void }[] = [];
    const plan = buildDefaultBuilding();
    const request = new ComparisonRequest(signal => new Promise((resolve, reject) => {
      jobs.push({ signal, done: () => resolve({ building: plan, revision: 1 }), fail: () => reject(new Error()) });
    }));
    const a = request.run(plan), b = request.run(plan);
    expect(jobs[0].signal.aborted).toBe(true);
    jobs[0].done();
    expect(await a).toBeNull();
    request.cancel();
    expect(jobs[1].signal.aborted).toBe(true);
    jobs[1].fail();
    expect(await b).toBeNull();
    const c = request.run(plan);
    request.cancel();
    jobs[2].done();
    expect(await c).toBeNull();
  });

  it("fails closed on unknown fields, an unusable live office or an unversioned response and can retry", async () => {
    const plan = buildDefaultBuilding();
    const bad = structuredClone(plan);
    bad.floors[0].portals[0].toFloorId = "absent";
    const queue: { building: unknown; revision?: number }[] = [undefined, 0, 1.1, Number.MAX_SAFE_INTEGER + 1]
      .map(revision => ({ building: plan, revision }));
    queue.push({ building: { ...plan, future: {} }, revision: 2 }, { building: bad, revision: 3 });
    const request = new ComparisonRequest(async () => queue.shift() ?? { building: plan, revision: 4 });
    while (queue.length) await expect(request.run(plan)).rejects.toThrow();
    expect(await request.run(plan)).toEqual({ revision: 4, changes: { fields: [], floors: [] } });
  });
});
