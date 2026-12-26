import { expect, it } from "vitest";
import { prefersReducedMotion } from "./settings";
it("uses system reduced motion until the user explicitly chooses", () => {
  expect(prefersReducedMotion(null, true)).toBe(true);
  expect(prefersReducedMotion(null, false)).toBe(false);
  expect(prefersReducedMotion("0", true)).toBe(false);
  expect(prefersReducedMotion("1", false)).toBe(true);
});
