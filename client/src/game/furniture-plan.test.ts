import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDefaultBuilding, deriveCollision, FURNITURE_KINDS, TILE, type Furniture, type FurnitureKind,
} from "@pixeloffice/shared";
import { InteractionPrompts } from "../interactions";
import { canPaintVariant, FURNITURE_SPECS, MAX_FRAME_SIDE, paintFurniture, paintFurnitureFrame } from "./furniture-art";
import { plannedBoardTables } from "./board-tables";
import { availablePiece, furniturePlan, nativeFrame, VARIANT_LIMITS } from "./furniture-plan";
import { installFurniture, installVariants } from "./textures";

const item = (kind: FurnitureKind, w: number, h: number, x = 0, y = 0): Furniture =>
  ({ kind, x, y, w, h, solid: !(kind === "rug" || kind === "door-mat") });

describe("the board-game table on an actual floor", () => {
  it("uses the same accepted station and capability as the prompt, but leaves generic art intact", () => {
    const [lobby, , main] = buildDefaultBuilding().floors;
    const starter = main.furniture.find(f => f.kind === "chess-table")!;
    const extra = item("chess-table", 1, 1, 38, 21);
    const large = item("chess-table", 2, 2, 43, 21);
    const custom = { ...main, furniture: main.furniture.map(f => f.kind === "ping-pong-table" ? extra :
      f.kind === "pool-table" ? large : f) };
    custom.solid = deriveCollision(custom);
    const before = structuredClone(custom);
    const live = new InteractionPrompts(custom, undefined, true);
    expect(live.boardArtwork(custom)).toEqual(new Set([starter, extra]));
    expect(new InteractionPrompts(custom).boardArtwork(custom)).toEqual(new Set([starter]));
    expect(new InteractionPrompts(lobby).boardArtwork(lobby).size).toBe(0);
    expect(new InteractionPrompts(lobby, undefined, true).boardArtwork(lobby)).toEqual(plannedBoardTables(lobby));
    const legacy = { ...custom, id: undefined };
    expect(new InteractionPrompts(legacy, undefined, true).boardArtwork(legacy).size).toBe(0);
    const plan = furniturePlan(custom.furniture, live.boardArtwork(custom));
    const tables = plan.pieces.filter(piece => piece.frame.kind === "chess-table");
    const board = tables.find(piece => piece.footprint.x === starter.x * TILE)!.frame;
    expect(board.key).not.toBe(nativeFrame("chess-table").key);
    expect(plan.variants.filter(frame => frame.key === board.key)).toEqual([board]);
    expect(tables.find(piece => piece.footprint.x === extra.x * TILE)?.frame).toBe(board);
    expect(tables.find(piece => piece.footprint.x === large.x * TILE)?.frame).toEqual(nativeFrame("chess-table"));
    expect(availablePiece(tables[0], new Set([board.key])).frame).toEqual(nativeFrame("chess-table"));
    expect(furniturePlan(custom.furniture).pieces.filter(p => p.frame.kind === "chess-table")
      .every(p => p.frame.key === "furn:chess-table")).toBe(true);
    expect(custom).toEqual(before);
  });

  it("preserves the silhouette and keeps all nine spaces empty with the marks outside the grid", () => {
    const floor = buildDefaultBuilding().floors[2];
    const frame = furniturePlan(floor.furniture, plannedBoardTables(floor)).pieces
      .find(p => p.frame.kind === "chess-table")!.frame;
    function pixels(f: typeof frame) {
      const ctx = smallCanvas();
      const colors = Array<string>(TILE * TILE).fill("");
      ctx.fillRect = (x, y, w, h) => {
        for (let row = y; row < y + h; row++) {
          for (let col = x; col < x + w; col++) colors[row * TILE + col] = String(ctx.fillStyle);
        }
      };
      paintFurnitureFrame(ctx, f);
      return colors;
    }
    const original = pixels(nativeFrame("chess-table")), current = pixels(frame);
    expect(current.map(Boolean)).toEqual(original.map(Boolean));
    expect(current.filter((color, i) => color !== original[i])).toHaveLength(217);
    const area = (x: number, y: number, width: number, height: number) =>
      Array.from({ length: height }, (_, row) => {
        const start = (y + row) * TILE + x;
        return current.slice(start, start + width);
      });
    const empty = "#e5d6b2", line = "#77583a";
    const spaces = [empty, empty, empty, line, empty, empty, empty, line, empty, empty, empty];
    const divider = Array<string>(11).fill(line);
    expect(area(10, 10, 11, 11)).toEqual([
      spaces, spaces, spaces, divider, spaces, spaces, spaces, divider, spaces, spaces, spaces,
    ]);
    const ink = "#4a2f1a", wood = "#9c6b3f";
    expect(area(6, 14, 3, 3)).toEqual([[ink, wood, ink], [wood, ink, wood], [ink, wood, ink]]);
    expect(area(23, 14, 3, 3)).toEqual([[ink, ink, ink], [ink, wood, ink], [ink, ink, ink]]);
  });

  it("retains the checkerboard when a planned table is overlapped or duplicated", () => {
    const main = buildDefaultBuilding().floors[2];
    const table = main.furniture.find(f => f.kind === "chess-table")!;
    for (const change of [
      { walls: [...main.walls, { x: table.x, y: table.y }] },
      { furniture: [...main.furniture, { ...table }] },
      { furniture: [...main.furniture, { ...table, kind: "plant" as const }] },
      { collisionOnly: [{ x: table.x, y: table.y }] },
    ]) expect(plannedBoardTables({ ...main, ...change }).size).toBe(0);
  });

  it.each([0, 1])("excludes a table on desk tile %i even when the draft is missing its desk art", offset => {
    const main = buildDefaultBuilding().floors[2];
    const table = main.furniture.find(f => f.kind === "chess-table")!;
    const x = table.x - offset;
    const desk = { x, y: table.y, seatX: x, seatY: table.y + 1, department: "Design" as const };
    const draft = { ...main, desks: [...main.desks, desk] };
    draft.solid = deriveCollision(draft);
    expect(plannedBoardTables(draft).has(table)).toBe(false);
    expect(new InteractionPrompts(draft, undefined, true).boardArtwork(draft).has(table)).toBe(false);
  });
});

describe("furniture projection", () => {
  it("keeps walkable chairs, beanbags and lift pads beneath the feet without moving solid surfaces", () => {
    const floors = buildDefaultBuilding().floors;
    const seen = new Set<string>();
    for (const floor of floors) {
      for (const f of floor.furniture) {
        const { pieces: [p] } = furniturePlan([f]);
        if (f.solid) {
          expect(p.drawAt).toBe(p.foot);
          continue;
        }
        if (!p.ground) {
          seen.add(f.kind);
          expect(p.drawAt).toBeLessThan(f.y * TILE + TILE / 2 - 1);
          expect(p.foot).toBe((f.y + f.h) * TILE);
        }
      }
    }
    for (const k of ["chair", "chair-engineering", "beanbag", "elevator"]) expect(seen.has(k)).toBe(true);
    const custom = { ...item("sofa", 2, 3, 11, 18), solid: false };
    const [seat] = furniturePlan([custom]).pieces;
    expect(availablePiece(seat, new Set([seat.frame.key])).drawAt).toBe(custom.y * TILE);
  });

  it("covers all native drawings including the original glow keys", () => {
    expect(Object.keys(FURNITURE_SPECS).sort()).toEqual([...FURNITURE_KINDS].sort());
    const inputs = FURNITURE_KINDS.map(kind => {
      const base = nativeFrame(kind);
      expect(base.key).toBe("furn:" + kind);
      if (base.alt) expect(base.alt).toBe("furn:" + kind + "#alt");
      function draw(glow: boolean) {
        const ctx = smallCanvas();
        const marks: string[] = [];
        ctx.fill = () => { marks.push(String(ctx.fillStyle)); };
        ctx.fillRect = (x, y, w, h) => {
          if (w > 0 && h > 0 && x < base.w * TILE && y < base.h * TILE && x + w > 0 && y + h > 0) {
            marks.push([ctx.fillStyle, x, y, w, h].join("/"));
          }
        };
        paintFurniture(ctx, kind, base.w, base.h, glow);
        expect(marks.length, kind).toBeGreaterThan(0);
        return marks;
      }
      const normal = draw(false);
      if (base.alt) expect(draw(true), kind).not.toEqual(normal);
      return item(kind, base.w, base.h);
    });
    const { variants, pieces } = furniturePlan(inputs);
    expect(variants).toEqual([]);
    expect(pieces.length).toBe(FURNITURE_KINDS.length);
    expect(pieces.filter(p => p.frame.alt)).toHaveLength(8);
  });

  it("corrects every default mismatch without changing the submitted floor or collision", () => {
    const building = buildDefaultBuilding();
    const initial = JSON.stringify(building);
    let count = 0;
    const delta = building.floors.map(floor => {
      let different = 0, solid = 0;
      const aisles = new Set<number>();
      count += floor.furniture.length;
      for (const f of floor.furniture) {
        const native = nativeFrame(f.kind);
        if (native.w === f.w && native.h === f.h) continue;
        different++;
        if (!f.solid) continue;
        solid++;
        for (let y = f.y; y < Math.min(floor.height, f.y + native.h); y++) {
          for (let x = f.x; x < Math.min(floor.width, f.x + native.w); x++) {
            if (!floor.solid[y][x]) aisles.add(y * floor.width + x);
          }
        }
      }
      const { pieces } = furniturePlan(floor.furniture);
      expect(pieces).toHaveLength(floor.furniture.length);
      for (const { frame, footprint, image, backing } of pieces) {
        expect(backing).toBeUndefined();
        expect(image).toEqual(footprint);
        expect(frame.w * TILE).toBe(footprint.w);
        expect(frame.h * TILE).toBe(footprint.h);
      }
      return [different, solid, aisles.size];
    });
    expect(count).toBe(275);
    expect(delta).toEqual([[22, 14, 23], [24, 18, 47], [19, 16, 35]]);
    expect(JSON.stringify(building)).toBe(initial);
  });

  it("lays machines above deep counters in either order and preserves both resolved glow frames", () => {
    const inputs = [
      item("coffee-machine", 3, 1, 5, 2), item("counter", 7, 4, 3, 2),
      item("door-mat", 3, 1, 7, 9), item("rug", 3, 4, 1, 5),
    ];
    for (const order of [inputs, [...inputs].reverse()]) {
      const { pieces } = furniturePlan(order);
      expect(pieces.map(p => p.ground)).toEqual([true, true, false, false]);
      const [, , support, machine] = pieces;
      expect(support.frame.kind).toBe("counter");
      expect(machine.foot).toBeGreaterThan(support.foot);
      expect(machine.frame.key).toBe("furn:coffee-machine@3x1");
      expect(machine.frame.alt).toBe(machine.frame.key + "#alt");
      expect(machine.steam).toEqual({ x: 208, y: 62 });
    }
  });

  it("shares variants and budgets both glow frames by pixels and count", () => {
    const repeated = Array.from({ length: 60 }, () => item("coffee-machine", 16, 16));
    const inputs = [...repeated, item("coffee-machine", 15, 16), item("coffee-machine", 2, 9)];
    const { pieces, variants } = furniturePlan(inputs);
    expect(variants).toHaveLength(2);
    expect(pieces.find(p => p.footprint.w === 15 * TILE)?.backing).toBeDefined();
    expect(variants.map(frame => frame.w)).toEqual([16, 2]);
    expect(furniturePlan([...inputs].reverse()).variants).toEqual(variants);
    const dense = FURNITURE_KINDS.flatMap(kind =>
      Array.from({ length: 25 }, (_, i) => item(kind, 1 + (i % 5), 1 + Math.floor(i / 5))));
    expect(furniturePlan([...dense].reverse()).variants).toEqual(furniturePlan(dense).variants);
    for (const plan of [variants, furniturePlan(dense).variants]) {
      let frames = 0, pixels = 0;
      for (const frame of plan) {
        const count = frame.alt ? 2 : 1;
        frames += count;
        pixels += frame.w * frame.h * TILE * TILE * count;
      }
      expect(frames).toBeLessThanOrEqual(VARIANT_LIMITS.frames);
      expect(pixels).toBeLessThanOrEqual(VARIANT_LIMITS.pixels);
    }
  });

  it("keeps fallback art centered and proportional inside a precise world footprint", () => {
    for (const kind of FURNITURE_KINDS) {
      for (const [w, h] of [[1, 1], [1, 128], [128, 1], [128, 128]]) {
        const { pieces: [p] } = furniturePlan([item(kind, w, h)]);
        expect(p.footprint).toEqual({ x: 0, y: 0, w: w * TILE, h: h * TILE });
        expect(Math.max(p.frame.w, p.frame.h) * TILE).toBeLessThanOrEqual(MAX_FRAME_SIDE);
        expect(p.image.x).toBeGreaterThanOrEqual(0);
        expect(p.image.y).toBeGreaterThanOrEqual(0);
        expect(Math.abs(2 * p.image.x + p.image.w - p.footprint.w)).toBeLessThanOrEqual(1);
        expect(Math.abs(2 * p.image.y + p.image.h - p.footprint.h)).toBeLessThanOrEqual(1);
        if (w === 128 || h === 128) {
          expect(p.backing).toBeDefined();
          expect(p.frame).toEqual(nativeFrame(kind));
        }
      }
    }
    const { pieces: [machine] } = furniturePlan([item("coffee-machine", 128, 128)]);
    expect(machine.steam).toEqual({ x: 2048, y: 2030 });
  });
});

function smallCanvas() {
  return {
    getImageData() {}, clearRect() {}, fillRect() {}, beginPath() {}, stroke() {}, fill() {}, save() {}, restore() {},
    arc() {}, moveTo() {}, lineTo() {}, closePath() {},
    rotate: vi.fn(), translate: vi.fn(),
    ellipse(_x: number, _y: number, a: number, b: number) {
      if (a < 0 || b < 0) throw new RangeError("Negative radius");
    },
  } as unknown as CanvasRenderingContext2D;
}

describe("woven rug artwork", () => {
  function draw(w: number, h: number) {
    const ctx = smallCanvas();
    const marks: [string, number, number, number, number][] = [];
    const clear = vi.spyOn(ctx, "clearRect");
    const save = vi.spyOn(ctx, "save"), restore = vi.spyOn(ctx, "restore");
    ctx.fillRect = (x, y, width, height) => { marks.push([String(ctx.fillStyle), x, y, width, height]); };
    paintFurniture(ctx, "rug", w, h);
    expect(clear).toHaveBeenCalledWith(0, 0, w * TILE, h * TILE);
    return { ctx, marks, save, restore };
  }

  it.each([[1, 2], [2, 3], [3, 5], [3, 6], [4, 6], [5, 8], [1, 16]])(
    "turns the entire %i × %i runner including both fringed ends", (w, h) => {
      const tall = draw(w, h), wide = draw(h, w);
      expect(tall.ctx.rotate).not.toHaveBeenCalled();
      expect(tall.marks).toContainEqual(["#ac7958", 5, 5, w * TILE - 10, h * TILE - 10]);
      for (const end of [1, h * TILE - 3]) {
        expect(tall.marks).toContainEqual(["#b9a88b", 6, end, 2, 2]);
      }
      expect(wide.save).toHaveBeenCalledOnce();
      expect(wide.ctx.translate).toHaveBeenCalledWith(h * TILE, 0);
      expect(wide.ctx.rotate).toHaveBeenCalledWith(Math.PI / 2);
      expect(wide.marks).toEqual(tall.marks);
      expect(wide.restore).toHaveBeenCalledOnce();
    },
  );

  it.each([[4, 3], [3, 4], [7, 5], [5, 7], [1, 1], [6, 6]])(
    "preserves the ordinary sage drawing at %i × %i", (w, h) => {
      const { ctx, marks } = draw(w, h);
      expect(ctx.rotate).not.toHaveBeenCalled();
      expect(marks).toContainEqual(["#7c917b", 5, 5, w * TILE - 10, h * TILE - 10]);
      expect(marks).toContainEqual(["#b9a88b", 6, h * TILE - 3, 2, 2]);
    },
  );
});

describe("fitted frame lifecycle", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("handles small and asymmetric variants and turns the sofa across its longer axis", () => {
    for (const kind of FURNITURE_KINDS) {
      for (const [w, h] of [[1, 1], [2, 1], [1, 3], [1, 16], [16, 1], [16, 16]]) {
        if (!canPaintVariant(kind, w, h)) continue;
        const c = smallCanvas();
        paintFurniture(c, kind, w, h);
        if (kind === "sofa" && w < h) {
          expect(c.translate).toHaveBeenCalledWith(w * TILE, 0);
          expect(c.rotate).toHaveBeenCalledWith(Math.PI / 2);
        }
        if (nativeFrame(kind).alt) paintFurniture(c, kind, w, h, true);
      }
    }
    expect(() => paintFurniture(smallCanvas(), "rug", 128, 128)).toThrow(RangeError);
    expect(() => paintFurniture(smallCanvas(), "counter", 1.5, 1)).toThrow(RangeError);
  });

  it.each(["allocation", "context", "smoothing", "readback", "upload", "registered"])(
    "rolls back a failed glow %s, draws the base and retries on the next floor",
    failure => {
      const { pieces, variants } = furniturePlan([item("coffee-machine", 3, 2), item("rug", 1, 1)]);
      const textures = new Map<string, object>();
      const machine = pieces.find(p => p.frame.kind === "coffee-machine")!;
      const rug = pieces.find(p => p.ground)!;
      let fault = true;
      const fail = (at: string) => fault && failure === at && textures.has(machine.frame.key);
      vi.stubGlobal("document", { createElement: () => ({
        getContext() {
          if (fail("context")) return null;
          const context = smallCanvas();
          if (fail("readback")) context.getImageData = () => { throw new Error("readback"); };
          return fail("smoothing") ? Object.freeze(context) : context;
        },
      }) });
      const unrelated = { pixels: {} };
      const renderer = {
        glTextureWrappers: [unrelated],
        deleteTexture(upload: typeof unrelated) {
          this.glTextureWrappers.splice(this.glTextureWrappers.indexOf(upload), 1);
        },
      };
      const manager = {
        exists: (key: string) => textures.has(key),
        get: (key: string) => textures.get(key),
        remove: (key: string) => textures.delete(key),
        addCanvas(key: string, canvas: HTMLCanvasElement) {
          if (fail("allocation")) return null;
          if (fail("upload")) {
            renderer.glTextureWrappers.unshift({ pixels: canvas });
            throw new Error("upload before registration");
          }
          const tex = { getSourceImage: () => canvas };
          textures.set(key, tex);
          if (fail("registered")) throw new Error("after registration");
          return tex;
        },
      };
      const scene = { textures: manager, game: { renderer } } as never;
      const first = installVariants(scene, variants);
      expect([...textures.keys()]).toEqual([rug.frame.key]);
      expect(renderer.glTextureWrappers).toEqual([unrelated]);
      expect(availablePiece(rug, first.unavailable)).toBe(rug);
      const fallback = availablePiece(machine, first.unavailable);
      expect(fallback.frame).toEqual(nativeFrame("coffee-machine"));
      expect(fallback.footprint).toEqual(machine.footprint);
      expect(fallback.backing).toBeDefined();
      expect(fallback.steam).toEqual({ x: 1.5 * TILE, y: fallback.image.y - 2 });
      first.release();
      expect(textures.size).toBe(0);
      fault = false;
      const second = installVariants(scene, variants);
      expect(second.unavailable.size).toBe(0);
      expect(textures.size).toBe(3);
      second.release();
      expect(textures.size).toBe(0);
    },
  );

  it("releases only still-owned variants and preserves preexisting or replaced textures", () => {
    const { variants } = furniturePlan([item("coffee-machine", 2, 1), item("rug", 1, 1)]);
    const machine = variants.find(v => v.kind === "coffee-machine")!;
    const rug = variants.find(v => v.kind === "rug")!;
    vi.stubGlobal("document", { createElement: () => ({ getContext: smallCanvas }) });
    const textures = new Map<string, object>([[rug.key, {}]]);
    const manager = {
      exists: (key: string) => textures.has(key),
      get: (key: string) => textures.get(key),
      remove: (key: string) => textures.delete(key),
      addCanvas(key: string, canvas: HTMLCanvasElement) {
        const tex = { getSourceImage: () => canvas };
        textures.set(key, tex);
        return tex;
      },
    };
    const release = installFurniture({ textures: manager } as never, variants);
    expect(textures.size).toBe(3);
    const replacement = {};
    textures.set(machine.key, replacement);
    release();
    release();
    expect(textures.size).toBe(2);
    expect(textures.get(machine.key)).toBe(replacement);
    expect(textures.has(rug.key)).toBe(true);
    expect(textures.has(machine.alt!)).toBe(false);
  });
});
