// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BuildingJSON, type Floor } from "@pixeloffice/shared";
import { compareLayouts } from "./comparison";
import { renderComparison } from "./comparison-dialog";

// Geometry and highlighting are checked with the real changedTiles in
// comparison.test.ts. JSDOM exercises real DOM/text/pagination, not pixels.
vi.mock("./comparison-picture", () => ({ drawComparison: vi.fn() }));

function office(): BuildingJSON {
  const f: Floor = {
    id: "ground", name: "Ground", index: 0, width: 8, height: 8, spawn: { x: 7, y: 7 },
    solid: Array.from({ length: 8 }, () => Array(8).fill(false)), anchors: {}, areas: [],
    portals: [], desks: [], walls: [],
    furniture: Array.from({ length: 24 }, (_, i) => ({
      kind: "chair", x: i % 8, y: Math.floor(i / 8), w: 1, h: 1, solid: false,
    })),
  };
  return { id: "hq", name: "Office", schemaVersion: 1, entryFloorId: f.id, floors: [f] };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("retained item order comparison details", () => {
  it("paginates reordered identities and positions, not just a generic warning; closing releases rendered rows", async () => {
    const live = office(), next = office();
    next.floors[0].furniture.reverse();
    const parent = document.createElement("div");
    document.body.append(parent);
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      renderComparison(parent, compareLayouts(live, next), "ground", () => null, vi.fn());
      const detail = parent.querySelector("details")!;
      const summary = detail.querySelector("summary")!;
      const entries = () => Array.from(detail.querySelectorAll(".ms-review-item"));
      const buttons = () => Array.from(detail.querySelectorAll("button"));
      const range = () => detail.querySelector('[role="status"]')?.textContent;
      expect(summary.textContent).toContain("24 reordered");
      expect(entries()).toHaveLength(0);
      summary.click();
      await vi.waitFor(() => expect(entries()).toHaveLength(10));
      expect(range()).toBe("1–10 of 24");
      expect(entries()[0].textContent).toContain("chair · 1 × 1 at (7, 2)");
      expect(entries()[0].textContent).toContain("Live position 24 → Draft position 1");
      expect(buttons()[0].disabled).toBe(true);
      buttons()[1].click();
      expect(entries()).toHaveLength(10);
      expect(range()).toBe("11–20 of 24");
      buttons()[1].focus();
      buttons()[1].click();
      expect(entries()).toHaveLength(4);
      expect(range()).toBe("21–24 of 24");
      expect(entries()[3].textContent).toContain("Live position 1 → Draft position 24");
      expect(buttons()[1].disabled).toBe(true);
      expect(document.activeElement).toBe(buttons()[0]);
      summary.click();
      await vi.waitFor(() => expect(entries()).toHaveLength(0));
      summary.click();
      await vi.waitFor(() => expect(entries()).toHaveLength(4));
    } finally { HTMLElement.prototype.scrollIntoView = scrollIntoView; }
  });

  it("describes duplicate ambiguity without concrete reorder labels or positions", async () => {
    const live = office(), next = office();
    const a = live.floors[0].furniture[0], b = live.floors[0].furniture[1];
    live.floors[0].furniture = [a, a, b, a];
    next.floors[0].furniture = [b, a, b, a];
    const parent = document.createElement("div");
    document.body.append(parent);
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      renderComparison(parent, compareLayouts(live, next), "ground", () => null, vi.fn());
      const detail = parent.querySelector("details")!;
      const summary = detail.querySelector("summary")!;
      expect(summary.textContent).toContain("Order uncertain");
      expect(detail.textContent).toContain("exact positions cannot be inferred");
      summary.click();
      await vi.waitFor(() => expect(detail.querySelectorAll(".ms-review-item")).toHaveLength(2));
      expect(detail.textContent).not.toContain("Live position");
      expect(detail.textContent).not.toContain("Reordered");
      // One-sided surplus whose replacement order cannot match monotonically:
      // some relative order change is proven, but the exact duplicate isn't.
      live.floors[0].furniture = [a, a, b];
      next.floors[0].furniture = [b, a];
      renderComparison(parent, compareLayouts(live, next), "ground", () => null, vi.fn());
      expect(parent.querySelector("summary")?.textContent).toContain("Order changed (ambiguous)");
      expect(parent.textContent).toContain("exact positions ambiguous");
    } finally { HTMLElement.prototype.scrollIntoView = scrollIntoView; }
  });

  it("uses one page budget for removals, additions and order changes", async () => {
    const live = office(), next = office();
    next.floors[0].furniture.reverse();
    next.floors[0].furniture.shift();
    next.floors[0].furniture.push({ kind: "chair", x: 7, y: 6, w: 1, h: 1, solid: false });
    const parent = document.createElement("div");
    document.body.append(parent);
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      renderComparison(parent, compareLayouts(live, next), "ground", () => null, vi.fn());
      const detail = parent.querySelector("details")!;
      const summary = detail.querySelector("summary")!;
      const entries = () => Array.from(detail.querySelectorAll(".ms-review-item"));
      expect(summary.textContent).toContain("−1  +1  23 reordered");
      summary.click();
      await vi.waitFor(() => expect(entries()).toHaveLength(10));
      expect(entries().slice(0, 3).map(row => row.querySelector("strong")?.textContent)).toEqual(["Removed", "Added", "Reordered"]);
      expect(entries()[2].textContent).toContain("Live position 23 → Draft position 1");
      const nextButton = detail.querySelectorAll("button")[1];
      nextButton.click();
      expect(entries()).toHaveLength(10);
      nextButton.click();
      expect(entries()).toHaveLength(5);
      expect(detail.querySelector('[role="status"]')?.textContent).toBe("21–25 of 25");
      expect(nextButton.disabled).toBe(true);
    } finally { HTMLElement.prototype.scrollIntoView = scrollIntoView; }
  });
});
