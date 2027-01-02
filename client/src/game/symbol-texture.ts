import type Phaser from "phaser";
import { OFFICE_SYMBOLS, paintSymbol, SYMBOL_SHEET, SYMBOL_SIZE } from "./office-symbols";
import { makeCanvas } from "./textures";

/** Shared by all avatars and reaction bubbles for the life of this game. */
export function installOfficeSymbols(scene: Phaser.Scene): void {
  if (scene.textures.exists(SYMBOL_SHEET)) return;
  const { tex, ctx } = makeCanvas(scene, SYMBOL_SHEET, OFFICE_SYMBOLS.length * SYMBOL_SIZE, SYMBOL_SIZE);
  OFFICE_SYMBOLS.forEach((symbol, i) => {
    const left = i * SYMBOL_SIZE;
    paintSymbol(symbol, (x, y, width, { color }) => {
      ctx.fillStyle = color;
      ctx.fillRect(left + x, y, width, 1);
    });
    tex.add(symbol, 0, left, 0, SYMBOL_SIZE, SYMBOL_SIZE);
  });
  tex.refresh();
}
