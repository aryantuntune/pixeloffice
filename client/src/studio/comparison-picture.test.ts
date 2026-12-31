// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { compareLayouts } from "./comparison";
import { drawComparison } from "./comparison-picture";
import { blankOffice } from "./floor-edits";

const live = blankOffice("office", "Office", { name: "Ground", width: 20, height: 12 });
const draft = structuredClone(live);
draft.floors[0].name = "Reception";
const [change] = compareLayouts(live, draft).floors;
const canvas = () => document.createElement("canvas");

afterEach(() => vi.restoreAllMocks());

it.each(["material", "source", "destination", "lost", "draw"])("rejects a %s failure without publishing partial art", fault => {
  const target = canvas(), texture = canvas();
  const copy = vi.fn(), mask = vi.fn();
  const scratch: HTMLCanvasElement[] = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    if (this === target) {
      if (fault === "destination") return null;
      return { drawImage: copy, fillRect: mask, isContextLost: () => fault === "lost" } as unknown as CanvasRenderingContext2D;
    }
    scratch.push(this);
    if (fault === "source") return null;
    return {
      drawImage() { if (fault === "draw") throw new Error("Texture unavailable"); },
    } as unknown as CanvasRenderingContext2D;
  });
  let count = 0;
  const complete = drawComparison(target, change, "live", () => {
    if (fault === "material" && ++count === 1) return null;
    return texture;
  });
  expect(complete).toBe(false);
  expect(copy).not.toHaveBeenCalled();
  expect(mask).not.toHaveBeenCalled();
  expect(scratch).toHaveLength(1);
  expect(scratch[0].width).toBe(0);
  expect(texture.width).toBeGreaterThan(0);
});
