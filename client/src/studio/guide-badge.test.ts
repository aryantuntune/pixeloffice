// @vitest-environment jsdom
import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";
import { describe, expect, it } from "vitest";
import { shell } from "./chrome";
import { paintGuideBadge, type GuideBadgeShape } from "./guide-badge";

function draw(t: number, shape: GuideBadgeShape, scale: number, pigment: string) {
  const rects: { x: number; y: number; w: number; h: number; color: string }[] = [];
  const vertices: [number, number][] = [];
  let c = { fillStyle: "", fillCount: 0, closed: false, paths: 0,
    fillRect(x: number, y: number, w: number, h: number) { rects.push({ x, y, w, h, color: this.fillStyle }); },
    beginPath() { this.paths++; },
    moveTo(x: number, y: number) { vertices.push([x, y]); },
    lineTo(x: number, y: number) { vertices.push([x, y]); },
    closePath() { this.closed = true; },
    fill() { this.fillCount++; },
  };
  paintGuideBadge(c as unknown as CanvasRenderingContext2D, t, { x: 2, y: 3 }, pigment, scale, shape);
  return { rects, vertices, c };
}

describe("passive guide badges", () => {
  it.each([4, 6, 8, 9, 10, 12, 16, 24, 32, 64])("retains the square footprint and backing at tile size %s", t => {
    for (const [scale, pigment] of [[.32, "#ffe77d"], [.23, "#fceeff"], [.52, "#45ffb3"]] as const) {
      const s = Math.max(3, Math.min(t * scale, 14));
      const x = (2 + .5) * t - s / 2, y = (3 + .5) * t - s / 2;
      const d = draw(t, "square", scale, pigment);
      expect(d.rects).toEqual([
        { x: x - 1, y: y - 1, w: s + 2, h: s + 2, color: "#15202a" },
        { x, y, w: s, h: s, color: pigment },
      ]);
      expect(d.vertices).toEqual([]);
      expect(d.c.fillCount).toBe(0);
    }
  });

  it.each([4, 8, 10, 13.2, 24, 32, 64])("paints the plus in its existing standing-spot bounds at tile size %s", t => {
    const square = draw(t, "square", .23, "#fceeff");
    const plus = draw(t, "plus", .23, "#fceeff");
    expect(plus.rects).toEqual([square.rects[0]]);
    const { x, y, w: s } = square.rects[1];
    expect(plus.vertices).toHaveLength(12);
    expect(Math.min(...plus.vertices.map(p => p[0]))).toBeCloseTo(x);
    expect(Math.max(...plus.vertices.map(p => p[0]))).toBeCloseTo(x + s);
    expect(Math.min(...plus.vertices.map(p => p[1]))).toBeCloseTo(y);
    expect(Math.max(...plus.vertices.map(p => p[1]))).toBeCloseTo(y + s);
    expect(plus.vertices.some(([vx, vy]) => (vx === x || vx === x + s) && (vy === y || vy === y + s))).toBe(false);
    expect(plus.c.paths).toBe(1);
    expect(plus.c.closed).toBe(true);
    expect(plus.c.fillCount).toBe(1);
    expect(plus.c.fillStyle).toBe("#fceeff");
  });

  it.each([1, 4, 5, 6, 8, 16, 32, 37, 64, 112])("keeps the link diamond inside the original badge at tile size %s", t => {
    const square = draw(t, "square", .38, "#7edbff");
    const link = draw(t, "diamond", .38, "#7edbff");
    expect(link.rects).toEqual([square.rects[0]]);
    const { x, y, w: s } = square.rects[1];
    expect(link.vertices).toEqual([
      [x + s / 2, y], [x + s, y + s / 2], [x + s / 2, y + s], [x, y + s / 2],
    ]);
    expect(link.c.paths).toBe(1);
    expect(link.c.closed).toBe(true);
    expect(link.c.fillCount).toBe(1);
    expect(link.c.fillStyle).toBe("#7edbff");
  });

  it("describes both symbols using text alongside the original View checkbox", () => {
    const panel = document.createElement("div");
    document.body.append(panel);
    panel.innerHTML = shell;
    const menu = panel.querySelector<HTMLDetailsElement>('[data-id="guides"]')!;
    menu.open = true;
    const box = menu.querySelector<HTMLInputElement>('input[value="seats"]')!;
    expect(computeAccessibleName(box)).toBe("Seats and spots");
    expect(computeAccessibleDescription(box)).toBe("Square: desk seat Plus: standing spot");
    expect(menu.querySelectorAll('input[type="checkbox"]')).toHaveLength(6);
    expect(panel.querySelectorAll("#ms-seats-legend")).toHaveLength(1);
    panel.remove();
  });
});
