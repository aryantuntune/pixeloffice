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
