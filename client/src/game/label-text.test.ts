import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const measure = (text: string) => Array.from(text).length * 8;

describe("speech on browsers without Intl.Segmenter", () => {
  let api: typeof import("./label-text");
  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
    api = await import("./label-text");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("preserves an English sentence when the last word is an emoji", () => {
    const text = "Team please meet in Reception at 11";
    for (const end of ["", " 👍"]) {
      expect(api.speechLines(text + end, measure)).toEqual(["Team please meet in", "Reception at 11" + end]);
    }
  });

  it("wraps Hindi at word boundaries and normalizes whitespace", () => {
    const text = "कृपया  स्वागत कक्ष में\nग्यारह बजे मिलें";
    const lines = api.speechLines(text, measure);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join(" ")).toBe(text.replace(/\s+/g, " "));
    expect(lines.every(line => measure(line) <= 196)).toBe(true);
  });

  it("fits simple CJK, ASCII and standalone emoji in one unspaced run", () => {
    const token = "研A👍";
    expect(api.speechLines(token.repeat(5), measure, 48)).toEqual([token.repeat(2), token.repeat(2), token]);
    const lines = api.speechLines("席".repeat(140), measure, 104);
    expect(lines).toHaveLength(4);
    expect(lines.every(line => measure(line) <= 104)).toBe(true);
    expect(lines.join("")).toBe("席".repeat(51) + "…");
  });

  it("keeps complex clusters intact and retains the conservative name fallback", () => {
    for (const cluster of ["e\u0301", "👩🏽‍💻", "🏳️‍🌈", "🇮🇳", "👍🏽", "⚙️", "क्ष"]) {
      const text = "Hello " + cluster + " now";
      const lines = api.speechLines(text, measure, 48);
      expect(lines.join(" ")).toBe(text);
      expect(lines.every(line => measure(line) <= 48)).toBe(true);
      expect(api.shortenName(cluster + "Alex", " (you)", measure, 80)).toBe("You");
    }
  });

  it("can still read the words after one overwide unsplittable token", () => {
    const lines = api.speechLines("Hi 👨‍👩‍👧‍👧 next", measure, 32);
    expect(lines.join(" ")).toBe("Hi … next");
    expect(lines.every(line => measure(line) <= 32)).toBe(true);
    expect(api.speechLines("👨‍👩‍👧‍👧", measure, 6)).toEqual([]);
    const wide = (text: string) => measure(text) + (text.includes("🎨") ? 56 : 0);
    expect(api.speechLines("🎨 next", wide, 32)).toEqual(["…", "next"]);
  });

  it("respects the bubble limit without splitting a complex token at the cut", () => {
    expect(api.speechLines("A".repeat(58) + " 👩🏽‍💻", measure, 600)).toEqual(["A".repeat(58) + "…"]);
    expect(api.speechLines("👩🏽‍💻".repeat(50), measure, 2000)).toEqual(["…"]);
    expect(api.speechLines("  ", measure)).toEqual([]);
  });
});
