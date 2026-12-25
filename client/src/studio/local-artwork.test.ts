import { describe, expect, it, vi } from "vitest";
import { AVATAR_IDS, TILE, type FurnitureKind } from "@pixeloffice/shared";
import { FURNITURE_SPECS, paintFurniture } from "../game/furniture-art";
import { nativeFrame } from "../game/furniture-plan";
import { installMapMaterials, TEX } from "../game/textures";
import { LocalStudioArtwork } from "./local-artwork";

function canvas() {
  const operations: unknown[][] = [];
  const ctx = new Proxy({} as CanvasRenderingContext2D, {
    set(target, name, value) {
      operations.push([name, value]);
      return Reflect.set(target, name, value);
    },
    get(target, name) {
      return Reflect.has(target, name) ? Reflect.get(target, name) :
        (...args: unknown[]) => { operations.push([name, ...args]); };
    },
  });
  const image = Object.assign(new EventTarget(), {width: 0, height: 0, getContext: () => ctx, operations});
  return Object.assign(image as unknown as HTMLCanvasElement, {operations});
}

describe("standalone map artwork", () => {
  it("uses the live material painters, furniture dimensions and draw commands, without making a scene", () => {
    const control = new Map<string, ReturnType<typeof canvas>>();
    const refresh = vi.fn();
    installMapMaterials({textures: {
      exists: () => false,
      createCanvas(key: string, w: number, h: number) {
        const image = canvas();
        image.width = w; image.height = h;
        control.set(key, image);
        return { getContext: () => image.getContext("2d"), refresh };
      },
    }} as never);
    expect(refresh).toHaveBeenCalledTimes(control.size);
    const create = vi.fn(canvas);
    const source = new LocalStudioArtwork(create);
    expect(create).not.toHaveBeenCalled();
    for (const kind of Object.keys(FURNITURE_SPECS) as FurnitureKind[]) {
      const frame = nativeFrame(kind), image = canvas(), ctx = image.getContext("2d")!;
      image.width = frame.w * TILE; image.height = frame.h * TILE;
      ctx.imageSmoothingEnabled = false;
      paintFurniture(ctx, kind, frame.w, frame.h);
      control.set(frame.key, image);
    }
    for (const [key, expected] of control) {
      const actual = source.texture(key) as ReturnType<typeof canvas>;
      expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
      expect(actual.operations).toEqual(expected.operations);
      expect(source.texture(key)).toBe(actual);
    }
    expect(create).toHaveBeenCalledTimes(control.size);
    source.destroy();
    for (const { value } of create.mock.results) expect(value.width).toBe(0);
    expect(source.texture(TEX.wall)).toBeNull();
  });

  it("never allocates for unknown or draft-sized keys; retries after an allocation or drawing failure", () => {
    const noContext = Object.assign(new EventTarget(), { width: 0, height: 0, getContext: () => null });
    const create = vi.fn(canvas)
      .mockImplementationOnce(() => { throw new Error("allocation"); })
      .mockReturnValueOnce(noContext as unknown as ReturnType<typeof canvas>);
    const source = new LocalStudioArtwork(create);
    for (const key of ["furn:plant@123x456", "__proto__", TEX.avatarSheet(AVATAR_IDS[0])]) {
      expect(source.texture(key)).toBeNull();
    }
    expect(create).not.toHaveBeenCalled();
    expect(source.texture(TEX.wall)).toBeNull();
    expect(source.texture(TEX.wall)).toBeNull();
    expect(noContext.width).toBe(0);
    expect(source.texture(TEX.wall)).not.toBeNull();
    source.destroy();
  });

  it("invalidates only a lost frame and never wakes a disposed editor", () => {
    const onLoss = vi.fn(), source = new LocalStudioArtwork(canvas, onLoss);
    const old = source.texture(TEX.wall)!, other = source.texture(TEX.wallWindow)!;
    old.dispatchEvent(new Event("contextlost"));
    expect(old.width).toBe(0);
    expect(onLoss).toHaveBeenCalledOnce();
    const next = source.texture(TEX.wall)!;
    expect(next).not.toBe(old);
    expect(source.texture(TEX.wallWindow)).toBe(other);
    source.destroy();
    next.dispatchEvent(new Event("contextlost"));
    expect(onLoss).toHaveBeenCalledOnce();
  });
});
