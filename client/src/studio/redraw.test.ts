import { afterEach, describe, expect, it, vi } from "vitest";
import { isWalkable, parseBuilding, validateLayout, type Floor, type Furniture } from "@pixeloffice/shared";
import { furniturePlan } from "../game/furniture-plan";
import { blankOffice } from "./floor-edits";
import { withCollision } from "./document";
import { plannedBoardTables } from "../game/board-tables";
import { hits, itemsFor } from "./items";
import { changedTiles, touchesTiles } from "./redraw";
import { PlanSurface, renderFloor } from "./surface";

const plant: Furniture = { kind: "plant", x: 1, y: 2, w: 1, h: 1, solid: true };
function floor(...furniture: Furniture[]): Floor {
  return { ...blankOffice("test", "Draft", { width: 40, height: 30, name: "First" }).floors[0], furniture };
}

describe("local Studio edits", () => {
  it("repaints a stationary table when a desk reservation changes without a furniture edit", () => {
    const table = { ...plant, x: 11, y: 6, kind: "chess-table" as const };
    const open = withCollision(floor(table));
    const desk = { x: 10, y: 6, seatX: 10, seatY: 7, department: "Design" as const };
    const blocked = withCollision({ ...open, desks: [desk] });
    const cell = new Set([6 * open.width + 11]);
    expect(changedTiles(open, blocked)).toEqual(cell);
    expect(changedTiles(blocked, open)).toEqual(cell);
  });

  it("repaints the stationary table when a wall, plant, portal or spawn changes its access", () => {
    const table = { ...plant, x: 11, y: 6, kind: "chess-table" as const };
    const draft = floor(table);
    draft.spawn = { x: 6, y: 6 };
    for (let y = 5; y <= 7; y++) for (let x = 10; x <= 12; x++) {
      if (x !== table.x || y !== table.y) draft.walls.push({ x, y });
    }
    const closed = withCollision(draft);
    const open = withCollision({ ...closed, walls: closed.walls.map(w => w.x === 10 && w.y === 6 ? { x: 3, y: 3 } : w) });
    expect(plannedBoardTables(closed).size).toBe(0);
    expect(plannedBoardTables(open).has(table)).toBe(true);
    const cells = new Set([6 * 40 + 10, 3 * 40 + 3, 6 * 40 + 11]);
    expect(changedTiles(closed, open)).toEqual(cells);
    expect(changedTiles(open, closed)).toEqual(cells);
    const block = { ...plant, x: 10, y: 6 };
    const blocked = withCollision({ ...open, furniture: [table, block] });
    const moved = withCollision({ ...blocked, furniture: [table, { ...block, x: 3, y: 3 }] });
    expect(changedTiles(blocked, moved)).toEqual(cells);
    const portal = { kind: "stairs" as const, x: 9, y: 6, toFloorId: "other", toX: 3, toY: 3 };
    const masked = { ...open, portals: [portal] };
    expect(changedTiles(open, masked)).toEqual(new Set([6 * 40 + 11]));
    expect(changedTiles(masked, open)).toEqual(new Set([6 * 40 + 11]));
    const isolated = withCollision({ ...open, walls: [...open.walls, ...Array.from({ length: 30 }, (_, y) => ({ x: 8, y }))] });
    const relocated = { ...isolated, spawn: { x: 9, y: 6 } };
    expect(changedTiles(isolated, relocated)).toEqual(new Set([6 * 40 + 11]));
    expect(changedTiles(open, { ...open, name: "New" })).toEqual(new Set());
  });

  it("paints and picks overlapping imported walkable seats in the game's depth order", () => {
    const source = blankOffice("test", "Seats", { width: 7, height: 5, name: "Main" });
    source.floors[0].furniture = [
      { kind: "beanbag", x: 2, y: 1, w: 1, h: 3, solid: false },
      { kind: "chair", x: 2, y: 2, w: 1, h: 1, solid: false },
    ];
    const imported = parseBuilding(JSON.parse(JSON.stringify(source)));
    expect(validateLayout(imported)).toEqual([]);
    const [main] = imported.floors;
    const runtime = furniturePlan(main.furniture).pieces.sort((a, b) => a.drawAt - b.drawAt);
    expect(runtime.map(p => p.frame.key)).toEqual(["furn:beanbag", "furn:chair"]);
    const ctx = { fillRect: vi.fn(), drawImage: vi.fn() };
    const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
    expect(renderFloor(canvas, main, id => ({ id, width: 32, height: 32 } as HTMLCanvasElement))).toBe(true);
    const painted = ctx.drawImage.mock.calls.filter(([art]) => art.id.startsWith("furn:"));
    expect(painted.map(([art, ...rect]) => [art.id, ...rect])).toEqual([
      ["furn:beanbag", 64, 64, 32, 32], ["furn:chair", 64, 64, 32, 32],
    ]);
    expect(itemsFor(main).find(item => hits(item, { x: 2, y: 2 }))?.label).toBe("Chair");
    expect(isWalkable(main, 2, 2)).toBe(true);
    expect(main.furniture).toEqual(source.floors[0].furniture);
  });

  it("keeps distant edits disjoint, including on undo and redo", () => {
    const before = floor(plant), after = { ...before, furniture: [{ ...plant, x: 39, y: 29 }] };
    const cells = new Set([81, 1199]);
    expect(changedTiles(before, after)).toEqual(cells);
    expect(changedTiles(after, before)).toEqual(cells);
    expect(changedTiles(before, after)).toEqual(cells);
  });

  it("clips overlapping moves and an offset desk seat by the artwork alone", () => {
    const desk = { ...plant, kind: "desk" as const, w: 2 };
    const before = floor(desk);
    before.desks = [{ x: 1, y: 2, seatX: 2, seatY: 3, department: "Design" }];
    const after = { ...before, furniture: [{ ...desk, x: 2 }], desks: [{ ...before.desks[0], x: 2, seatX: 3 }] };
    expect(changedTiles(before, after)).toEqual(new Set([81, 82, 83]));
    expect(changedTiles(after, { ...after, desks: [] })).toEqual(new Set());
    expect(changedTiles(after, { ...after, name: "New", spawn: { x: 34, y: 2 } })).toEqual(new Set());
  });

  it("includes both tiles of a relocated wall and stationary layers touching the patch", () => {
    const before = floor(plant, { ...plant, kind: "rug", solid: false, x: 2, w: 4, h: 3 });
    before.walls = [{ x: 3, y: 0 }];
    const after = { ...before, walls: [{ x: 4, y: 0 }], furniture: [{ ...plant, x: 3 }, before.furniture[1]] };
    const mask = changedTiles(before, after)!;
    expect(mask).toEqual(new Set([3, 4, 81, 83]));
    const { pieces } = furniturePlan(after.furniture);
    expect(pieces.map(p => touchesTiles(p, mask, 40))).toEqual([true, true]);
    expect(pieces.some(p => touchesTiles(p, new Set([86]), 40))).toBe(false);
  });

  it("includes backing beyond a centered fallback image", () => {
    const { pieces: [piece] } = furniturePlan([{ ...plant, kind: "sofa", w: 26, h: 13 }]);
    expect(piece.backing).toBeDefined();
    expect(piece.image.x).toBeGreaterThan(piece.footprint.x);
    expect(touchesTiles(piece, new Set([81]), 40)).toBe(true);
    expect(touchesTiles(piece, new Set([80]), 40)).toBe(false);
  });

  it("uses full painting for uncertain global ordering, new material references or large patches", () => {
    const before = floor(plant);
    for (const next of [
      { ...before, id: "other" }, { ...before, width: 41 }, { ...before, height: 41 },
      { ...before, areas: [] }, { ...before, walls: [{ x: 7, y: 0 }] }, { ...before, furniture: [] },
      { ...before, furniture: [{ ...plant, w: 3 }] }, structuredClone(before),
    ]) expect(changedTiles(before, next)).toBeUndefined();
    for (const item of [{ ...plant, kind: "counter" as const }, { ...plant, w: 24, h: 12 }]) {
      const original = floor(item);
      expect(changedTiles(original, { ...original, furniture: [{ ...item, x: 2 }] })).toBeUndefined();
    }
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

function setup() {
  const ctx = {
    drawImage: vi.fn(), clearRect: vi.fn(), save: vi.fn(), restore: vi.fn(),
    beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
  };
  const base = Object.assign(new EventTarget(), { width: 0, height: 0, getContext: () => ctx }) as unknown as HTMLCanvasElement;
  vi.stubGlobal("document", { createElement: () => base });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const canvas = {
    clientWidth: 640, clientHeight: 480, parentElement: { querySelectorAll: () => [] },
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  } as unknown as HTMLCanvasElement;
  let art: HTMLCanvasElement | null = { width: 32, height: 32 } as HTMLCanvasElement;
  const sprite = () => art;
  const view = new PlanSurface(canvas, sprite, () => {});
  const first = floor(plant), second = { ...first, furniture: [{ ...plant, x: 38, y: 28 }] };
  view.setFloor(first);
  expect(ctx.drawImage).toHaveBeenCalledTimes(1201);
  ctx.drawImage.mockClear();
  return { ctx, base, view, first, second, sprite, source: (value: HTMLCanvasElement | null) => { art = value; } };
}

describe("Studio bitmap lifetime", () => {
  it("clears a single union once and draws only two tiles plus the object", () => {
    const { ctx, view, second, first, base } = setup();
    for (const current of [second, first, second]) {
      vi.clearAllMocks();
      view.setFloor(current);
      expect(ctx.rect).toHaveBeenCalledTimes(2);
      expect(ctx.clip).toHaveBeenCalledOnce();
      expect(ctx.clearRect).toHaveBeenCalledOnce();
      expect(ctx.restore).toHaveBeenCalledOnce();
      expect(ctx.drawImage).toHaveBeenCalledTimes(3);
    }
    ctx.drawImage.mockClear();
    view.setFloor({ ...second, name: "Only metadata" });
    expect(ctx.drawImage).not.toHaveBeenCalled();
    view.destroy();
    expect(base.width).toBe(0);
  });

  it("rebuilds the latest floor in full after a backing loss, then resumes local edits", () => {
    const { base, ctx, first, second, view, sprite } = setup();
    view.zoom(true);
    view.pan(50, 20);
    const point = { clientX: 200, clientY: 160 } as MouseEvent;
    const viewport = view.tileAt(point);
    // The size and texture references survive a 2D context loss; its pixels do not.
    const loss = new Event("contextlost", { cancelable: true });
    expect(base.dispatchEvent(loss)).toBe(true); // Do not cancel browser restoration.
    view.setFloor(second);
    view.refreshArtwork();
    expect(ctx.drawImage).not.toHaveBeenCalled();

    base.dispatchEvent(new Event("contextrestored"));
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(ctx.drawImage).toHaveBeenCalledTimes(1201);
    // Distant unchanged ground and the *new* position, not the pre-loss floor.
    expect(ctx.drawImage).toHaveBeenCalledWith(sprite(), 10 * 32, 10 * 32, 32, 32);
    expect(ctx.drawImage).toHaveBeenLastCalledWith(sprite(), 38 * 32, 28 * 32, 32, 32);
    expect(view.tileAt(point)).toEqual(viewport);
    ctx.drawImage.mockClear();
    view.setFloor(first);
    expect(ctx.clip).toHaveBeenCalledOnce();
    expect(ctx.drawImage).toHaveBeenCalledTimes(3);
    view.destroy();
  });

  it("does not rebuild a disposed surface on delayed restoration", () => {
    const { base, ctx, view } = setup();
    base.dispatchEvent(new Event("contextlost"));
    view.destroy();
    base.dispatchEvent(new Event("contextrestored"));
    expect(base.width).toBe(0);
    expect(ctx.drawImage).not.toHaveBeenCalled();
  });

  it("detects unavailable and replaced game artwork even for the same floor reference", () => {
    const { view, first, ctx, source } = setup();
    source(null);
    view.setFloor(first);
    expect(ctx.drawImage).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      source({ width: 32, height: 32 } as HTMLCanvasElement);
      view.setFloor(first);
      expect(ctx.drawImage).toHaveBeenCalledTimes(1201);
      ctx.drawImage.mockClear();
    }
    view.setFloor(first, true);
    expect(ctx.drawImage).toHaveBeenCalledTimes(1201);
    view.destroy();
  });

  it("retries a failed patch in full, including on the same reference after failed recovery", () => {
    const { view, ctx, second } = setup();
    const fail = () => { throw new Error("lost canvas"); };
    ctx.drawImage.mockImplementationOnce(fail).mockImplementationOnce(fail);
    expect(() => view.setFloor(second)).toThrow("lost canvas");
    expect(ctx.restore).toHaveBeenCalledOnce();
    ctx.drawImage.mockClear();
    view.setFloor(second);
    expect(ctx.drawImage).toHaveBeenCalledTimes(1201);
    view.destroy();
  });

  it("retains the smaller comparison raster cap independently of Studio", () => {
    const { view, first, base, sprite } = setup();
    renderFloor(base, first, sprite, 768);
    expect([base.width, base.height]).toEqual([760, 570]);
    view.destroy();
  });
});
