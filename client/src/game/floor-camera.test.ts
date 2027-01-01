import { describe, expect, it, vi } from "vitest";
import { floorCameraBounds, FloorFraming } from "./floor-camera";

describe("floor framing in world pixels", () => {
  it.each([
    [32, 32, 1440, 900, -704, -434, 1440, 900],
    [448, 320, 1152, 720, -352, -200, 1152, 720],
    [448, 320, 448, 320, 0, 0, 448, 320],
    [448, 320, 390, 844, 0, -262, 448, 844],
    [448, 320, 844, 300, -198, 0, 844, 320],
    [4096, 4096, 390, 844, 0, 0, 4096, 4096],
  ])("fits a %i by %i floor into a %i by %i view", (w, h, vw, vh, x, y, width, height) => {
    expect(floorCameraBounds(w, h, vw, vh)).toEqual({ x, y, width, height });
  });

  it("keeps subpixel padding through odd viewports and unequal axis zoom", () => {
    const result = floorCameraBounds(448, 320, 1441 / 1.55, 901 / 1.73)!;
    expect(-result.x * 1.55).toBeCloseTo((1441 - 448 * 1.55) / 2, 7);
    expect(-result.y * 1.73).toBeCloseTo((901 - 320 * 1.73) / 2, 7);
  });

  it("defers unusable sizes and avoids repeated bounds changes while stationary", () => {
    const view = {
      width: 390, height: 844, displayWidth: 390, displayHeight: 844, setBounds: vi.fn(),
      centerOn: vi.fn(), panEffect: { isRunning: false, reset: vi.fn() },
    };
    const framing = new FloorFraming();
    for (const height of [0, -1, NaN, Infinity]) {
      framing.update({ ...view, displayHeight: height }, 448, 320);
    }
    expect(view.setBounds).not.toHaveBeenCalled();
    for (let i = 0; i < 100; i++) framing.update(view, 448, 320);
    expect(view.setBounds).toHaveBeenCalledOnce();
    expect(view.setBounds).toHaveBeenCalledWith(0, -262, 448, 844, false);
    view.displayHeight /= 2;
    framing.update(view, 448, 320);
    expect(view.setBounds).toHaveBeenLastCalledWith(0, -51, 448, 422, false);
    framing.update(view, 40, 320);
    expect(view.setBounds).toHaveBeenLastCalledWith(-175, -51, 390, 422, false);
    view.width = 780;
    expect(framing.update(view, 40, 320)).toBe(true);
    expect(framing.update(view, 40, 320)).toBe(false);
    framing.reset();
    framing.update(view, 40, 320);
    framing.update({ ...view }, 40, 320);
    expect(view.setBounds).toHaveBeenCalledTimes(6);
  });
});

describe("temporary framing while locating someone", () => {
  const desktop = [
    { x: 1004, y: 64, w: 264, h: 351 }, // Team
    { x: 1178, y: 12, w: 90, h: 42 }, // Settings
    { x: 12, y: 390, w: 264, h: 224 }, // Attendance
    { x: 12, y: 622, w: 340, h: 86 }, // Chat
    { x: 1090, y: 435, w: 178, h: 181 }, // Map
    { x: 1178, y: 670, w: 90, h: 38 }, // Meetings
    { x: 12, y: 12, w: 548, h: 42 }, // Location
  ];
  const camera = (zoom: number) => ({
    width: 1280, height: 720, displayWidth: 1280 / zoom, displayHeight: 720 / zoom,
    centerOn: vi.fn(), setBounds: vi.fn(), panEffect: { isRunning: false, reset: vi.fn() },
  });

  it.each([1, 1.5, 2])("keeps all four edge destinations outside the panels at %sx", zoom => {
    const view = camera(zoom);
    const framing = new FloorFraming();
    const world = { w: 2048, h: 1536 };
    for (const x of [48, world.w - 48]) for (const y of [48, world.h - 48]) {
      const target = { x, y };
      framing.update(view, world.w, world.h, target, desktop);
      const [left, top, width, height] = view.setBounds.mock.calls.at(-1)!;
      const sx = (x - Math.min(left + width - view.displayWidth, Math.max(left, x - view.displayWidth / 2))) * zoom;
      const sy = (y - Math.min(top + height - view.displayHeight, Math.max(top, y - view.displayHeight / 2))) * zoom;
      for (const r of desktop) {
        expect(sx + 11 * zoom <= r.x || sx - 11 * zoom >= r.x + r.w ||
          sy + 8 * zoom <= r.y || sy - 24 * zoom >= r.y + r.h).toBe(true);
      }
      expect(view.centerOn).toHaveBeenLastCalledWith(x, y);
    }
  });

  it.each([1, 1.5, 2])("keeps a walk beside pool clear of Team at %sx without recentering every frame", zoom => {
    const view = camera(zoom);
    const framing = new FloorFraming();
    const tile = { x: 46, y: 22 };
    const panels = [{ x: 1004, y: 64, w: 264, h: 380 }, { x: 1090, y: 454, w: 178, h: 162 }];
    const follow = () => framing.update(view, 48 * 32, 34 * 32, undefined, panels, tile);
    for (let i = 0; i < 100; i++) follow();
    const [left, top, width, height] = view.setBounds.mock.calls.at(-1)!;
    const x = ((tile.x + 0.5) * 32 - Math.min(left + width - view.displayWidth,
      Math.max(left, (tile.x + 0.5) * 32 - view.displayWidth / 2))) * zoom;
    const y = ((tile.y + 0.5) * 32 - Math.min(top + height - view.displayHeight,
      Math.max(top, (tile.y + 0.5) * 32 - view.displayHeight / 2))) * zoom;
    expect(x + 11 * zoom < 1004 || y - 24 * zoom > 444 && y + 8 * zoom < 454).toBe(true);
    expect(view.setBounds).toHaveBeenCalledOnce();
    expect(view.centerOn).not.toHaveBeenCalled();
    tile.x = 22;
    follow();
    expect(view.setBounds).toHaveBeenLastCalledWith(0, 0, 1536, 1088, false);
    tile.x = 46;
    follow();
    framing.update(view, 1536, 1088, undefined, [], tile);
    expect(view.setBounds).toHaveBeenLastCalledWith(0, 0, 1536, 1088, false);
  });

  it("reacts to a drawer mid-pan, then restores normal follow and compact framing", () => {
    const view = camera(1.5);
    const framing = new FloorFraming(), target = { x: 2000, y: 48 };
    framing.update(view, 2048, 1536);
    view.panEffect.isRunning = true;
    for (let i = 0; i < 100; i++) framing.update(view, 2048, 1536, target, desktop);
    expect(view.setBounds).toHaveBeenCalledTimes(2);
    expect(view.centerOn).not.toHaveBeenCalled();
    expect(view.panEffect.reset).not.toHaveBeenCalled();
    view.panEffect.isRunning = false;
    framing.update(view, 2048, 1536, target, desktop);
    expect(view.centerOn).toHaveBeenCalledWith(2000, 48);
    framing.update(view, 2048, 1536, target, []);
    expect(view.setBounds).toHaveBeenLastCalledWith(0, 0, 2048, 1536, false);
    framing.update(view, 2048, 1536, target, desktop);
    expect(view.setBounds.mock.calls.at(-1)![2]).toBeGreaterThan(2048);
    framing.update(view, 2048, 1536);
    expect(view.setBounds).toHaveBeenLastCalledWith(0, 0, 2048, 1536, false);
  });
});
