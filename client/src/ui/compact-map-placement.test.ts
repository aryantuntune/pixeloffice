import { describe, expect, it } from "vitest";
import { compactMapPlacement } from "./compact-map-placement";

const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const start = {
  region: rect(0, 0, 320, 186), folded: false, panel: rect(134, 60, 312, 114),
  toolbar: [rect(4, 8, 211, 52), rect(218, 8, 312, 52)],
  launchers: [rect(228.765625, 98, 312, 136), rect(250, 140, 312, 178)],
  dock: rect(4, 110, 248, 182), minDockHeight: 48,
};

describe("placement of Map beside compact controls", () => {
  it("uses the actual launcher width and leaves a full Chat row below the picture", () => {
    expect(compactMapPlacement(start)).toEqual({ left: 89.234375, down: 0, lower: 0, dockHeight: 62 });
    const wide = [rect(206, 98, 312, 136)];
    expect(compactMapPlacement({ ...start, launchers: wide }).left).toBe(112);
    expect(compactMapPlacement({ ...start, launchers: [] }).left).toBe(0);
  });

  it("respects a wrapped status, safe-area offsets and fractional pixels", () => {
    const fit = compactMapPlacement({
      ...start, region: rect(8, 8, 288, 188), panel: rect(102, 68, 280, 122),
      toolbar: [rect(60, 16, 131, 67.28125)], launchers: [rect(196.765625, 100, 280, 138)],
      dock: rect(12, 125.28125, 216, 184),
    });
    expect(102 - fit.left).toBe(12.765625);
    expect(68 + fit.down).toBe(73.28125);
    expect(fit.dockHeight).toBe(50.71875);
  });

  it("uses only spare bottom inset when a folded button touches Studio", () => {
    const fit = compactMapPlacement({
      ...start, folded: true, region: rect(0, 0, 280, 180), panel: rect(182, 58, 272, 92),
      launchers: [rect(188.765625, 92, 272, 130), rect(210, 134, 272, 172)],
    });
    expect(fit).toEqual({ left: 0, down: 0, lower: 4, dockHeight: null });
    expect(compactMapPlacement({ ...start, folded: true, launchers: [] }).lower).toBe(0);
  });

  it("keeps the ordinary layout when clear and respects physical limits when it cannot fit", () => {
    const roomy = compactMapPlacement({
      ...start, region: rect(0, 0, 320, 216), dock: rect(8, 126, 204, 208),
      launchers: [rect(224, 128, 312, 166)],
    });
    expect(roomy).toEqual({ left: 0, down: 0, lower: 0, dockHeight: null });
    const small = compactMapPlacement({
      ...start, region: rect(0, 0, 280, 144), panel: rect(94, 60, 272, 114),
      launchers: [rect(166, 56, 272, 94)], dock: rect(4, 92, 208, 140),
    });
    expect(small.left).toBe(90);
    expect(small.dockHeight).toBe(48);
  });
});
