import { expect, it, vi } from "vitest";
import { isLayoutId } from "@pixeloffice/shared";
import { roomGuide } from "./room-guide";

const cabin = { name: "Ops", w: 6, h: 7 };
function ink(width: number, left = width / 2, right = width / 2, ascent = 7, descent = 2) {
  return {
    width, actualBoundingBoxLeft: left, actualBoundingBoxRight: right,
    actualBoundingBoxAscent: ascent, actualBoundingBoxDescent: descent,
  };
}

it("keeps readable short names at their existing position and preserves both omission guards", () => {
  const measure = vi.fn(() => ink(20));
  expect(roomGuide(cabin, 7, measure)).toBeUndefined();
  expect(roomGuide({ ...cabin, w: 5 }, 8, measure)).toBeUndefined();
  expect(measure).not.toHaveBeenCalled();
  for (const t of [16, 24, 32, 64, 112]) {
    expect(roomGuide(cabin, t, measure)).toEqual({ text: "Ops", x: 3 * t, y: t / 2 + 3 });
  }
});

it("moves only far enough to keep asymmetric ink, the 2px stroke radius and a pixel of padding inside", () => {
  expect(roomGuide(cabin, 8, () => ink(32, 24, 18, 9))).toEqual({ text: "Ops", x: 27, y: 13 });
  expect(roomGuide(cabin, 10, () => ink(40, 20, 30))).toEqual({ text: "Ops", x: 27, y: 11 });
  const shallow = { ...cabin, h: 1 };
  expect(roomGuide(shallow, 16, () => ink(15, 7, 8, 5, 4))).toEqual({ text: "Ops", x: 48, y: 9 });
  expect(roomGuide(shallow, 16, () => ink(15))).toEqual({ text: "Ops", x: 48, y: 11 });
  expect(roomGuide(shallow, 10, () => ink(15))).toBeUndefined();
});

it("measures whole shaped runs and rejects a prefix that fits by advance but spills ink", () => {
  const measure = vi.fn((text: string) => {
    if (text === "Op…") return ink(40, 22, 21);
    return ink(text === "O…" ? 29 : 48);
  });
  expect(roomGuide(cabin, 8, measure)?.text).toBe("O…");
  expect(measure).toHaveBeenCalledWith("Op…");
  expect(measure).toHaveBeenCalledWith("O…");
});

it("does not paint a lone ellipsis, an invisible prefix or an unmeasurable run", () => {
  expect(roomGuide(cabin, 8, s => ink(s === "…" ? 8 : 48))).toBeUndefined();
  for (const prefix of [" ", "…", "\u200e", "\ufe0f"]) {
    const area = { ...cabin, name: prefix + "Hall" };
    expect(roomGuide(area, 8, s => ink(s === prefix + "…" ? 8 : 48))).toBeUndefined();
  }
  expect(roomGuide(cabin, 8, () => ink(24, NaN))).toBeUndefined();
});

it.each(["e\u0301", "👩🏽‍💻", "🇮🇳", "🚀", "مَ"])("keeps %s intact in a 120 UTF-16 unit name", first => {
  const name = first.padEnd(120, "W");
  expect(isLayoutId(name)).toBe(true);
  expect(isLayoutId(name + "W")).toBe(false);
  const area = Object.freeze({ ...cabin, name });
  const measure = vi.fn((s: string) => ink(s === first + "…" ? 40 : 50));
  expect(roomGuide(area, 8, measure)?.text).toBe(first + "…");
  expect(measure.mock.calls.every(([s]) => s.startsWith(first))).toBe(true);
});

it("omits an overflowing joined sequence without Segmenter but still shows the full name if it fits", async () => {
  vi.resetModules();
  vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
  try {
    const { roomGuide: fallback } = await import("./room-guide");
    const area = { ...cabin, name: "👩🏽‍💻 Design" };
    const measure = (text: string) => ink(text === area.name ? 54 : 24);
    expect(fallback(area, 8, measure)).toBeUndefined();
    expect(fallback(area, 10, measure)?.text).toBe(area.name);
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
