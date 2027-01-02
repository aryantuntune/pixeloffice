import type Phaser from "phaser";
import { expect, it, vi } from "vitest";
import { EMOTES } from "@pixeloffice/shared";
import { OFFICE_SYMBOLS, paintSymbol, SYMBOL_SHEET, SYMBOL_SIZE } from "./office-symbols";
import { installOfficeSymbols } from "./symbol-texture";

it("shares the cup and keeps every silhouette distinct at display size and in two tones", () => {
  expect(OFFICE_SYMBOLS).toEqual([...EMOTES, "CALENDAR", "HEADPHONES", "AWAY"]);
  const outlines = new Set<string>(), masks = new Set<string>();
  const symbols = [...OFFICE_SYMBOLS, "TEAPOT", "GATHERING", "ANNOUNCEMENT"] as const;
  for (const symbol of symbols) {
    const grid = new Array<string>(SYMBOL_SIZE ** 2).fill(".");
    paintSymbol(symbol, (x, y, width, { color, ink }) => {
      expect(color).toMatch(/^#[0-9a-f]{6}$/);
      expect([x, y, width].every(Number.isInteger)).toBe(true);
      expect(x >= 0 && width > 0 && x + width <= SYMBOL_SIZE && y >= 0 && y < SYMBOL_SIZE).toBe(true);
      for (let i = y * SYMBOL_SIZE + x; i < y * SYMBOL_SIZE + x + width; i++) {
        expect(grid[i]).toBe(".");
        grid[i] = ink ? "#" : "+";
      }
    });
    expect(grid).toEqual(expect.arrayContaining([".", "#", "+"]));
    outlines.add(grid.join("").replaceAll("+", "#"));
    masks.add(grid.join("").replaceAll("+", "."));
  }
  expect(outlines.size).toBe(symbols.length);
  expect(masks.size).toBe(symbols.length);
});

it("allocates one sheet with fixed, nonoverlapping named frames and reuses it on scene restart", () => {
  const ctx = { fillRect: vi.fn(), fillStyle: "", imageSmoothingEnabled: true };
  const tex = { getContext: () => ctx, refresh: vi.fn(), add: vi.fn() };
  const createCanvas = vi.fn(() => tex);
  const scene = { textures: {
    createCanvas,
    exists: (key: string) => key === SYMBOL_SHEET && createCanvas.mock.calls.length > 0,
  } } as unknown as Phaser.Scene;
  installOfficeSymbols(scene);
  const draws = ctx.fillRect.mock.calls.length;
  expect(draws).toBeGreaterThan(OFFICE_SYMBOLS.length);
  installOfficeSymbols(scene);
  expect(createCanvas.mock.calls).toEqual([[SYMBOL_SHEET, 112, 16]]);
  expect(ctx.imageSmoothingEnabled).toBe(false);
  expect(ctx.fillRect).toHaveBeenCalledTimes(draws);
  expect(tex.refresh).toHaveBeenCalledOnce();
  expect(tex.add.mock.calls).toEqual(OFFICE_SYMBOLS.map((symbol, i) => [symbol, 0, i * 16, 0, 16, 16]));
});
