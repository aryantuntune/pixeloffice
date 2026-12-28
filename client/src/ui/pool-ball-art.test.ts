import { describe, expect, it } from "vitest";
import { paintPoolBallNumber } from "./pool-ball-art";

/** Records actual painting instructions, including the state used at fillText. */
function paint(id: number, seededFont: string, x = 34.25, y = 26.5, r = 7.8) {
  const circles: number[][] = [];
  const fills: string[] = [];
  const glyphs: { text: string; x: number; y: number; font: string; color: string; align: string; baseline: string }[] = [];
  const canvas = {
    fillStyle: "", font: seededFont, textAlign: "left", textBaseline: "alphabetic",
    beginPath() {},
    arc(...args: number[]) { circles.push(args); },
    fill() { fills.push(this.fillStyle); },
    fillText(text: string, x: number, y: number) {
      glyphs.push({ text, x, y, font: this.font, color: this.fillStyle, align: this.textAlign, baseline: this.textBaseline });
    },
  };
  paintPoolBallNumber(canvas as unknown as CanvasRenderingContext2D, x, y, r, id);
  return { circles, fills, glyphs };
}

describe("Pool numeral badge art", () => {
  it.each(Array.from({ length: 15 }, (_, i) => i + 1))("paints the complete readable number %s independently of prior font/alignment", id => {
    const result = paint(id, "17px serif");
    expect(result).toEqual(paint(id, "10px monospace"));
    expect(result.circles).toEqual([[34.25, 26.5, 7.8 * 0.63, 0, 2 * Math.PI]]);
    expect(result.fills).toEqual(["#f4f1e8"]);
    expect(result.glyphs).toEqual([{
      text: String(id), x: 34.25, y: 27,
      font: "bold 7px sans-serif", color: "#15181d", align: "center", baseline: "middle",
    }]);
  });

  it("keeps the circle centered and proportional inside the existing ball radius", () => {
    const { circles, glyphs } = paint(15, "24px serif", 90.75, 41.25, 15.6);
    expect(circles[0].slice(0, 2)).toEqual([90.75, 41.25]);
    expect(circles[0][2]).toBeLessThan(15.6);
    expect(circles[0][2]).toBeCloseTo(15.6 * 0.63);
    expect(glyphs[0]).toMatchObject({ font: "bold 14px sans-serif", x: 90.75, y: 41.75 });
  });
});
