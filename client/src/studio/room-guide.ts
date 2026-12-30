import type { Area } from "@pixeloffice/shared";
import { fitSign } from "../game/room-signs";

export const roomNameStroke = 4;
const inset = roomNameStroke / 2 + 1;
// The round stroke can reach a row above the reported ascent at low zoom.
const topInset = inset + 1;

type Ink = Pick<TextMetrics, "width" | "actualBoundingBoxLeft" | "actualBoundingBoxRight" |
  "actualBoundingBoxAscent" | "actualBoundingBoxDescent">;

/** Measure each shaped candidate at the guide's centered, alphabetic baseline.
 * The returned point is relative to the room's top left, in CSS pixels. */
export function roomGuide(
  area: Pick<Area, "name" | "w" | "h">, tile: number, measure: (text: string) => Ink,
) {
  const w = area.w * tile, h = area.h * tile;
  const limit = w - 2 * inset;
  if (tile < 8 || limit < 35) return;
  let text = area.name;
  let ink = measure(text);
  // Reuse the sign fitter's whole graphemes and conservative fallback.
  // Reject a candidate on either axis, including a short run with tall marks.
  const fits = fitSign({
    get text() { return text; },
    get width() {
      const height = ink.actualBoundingBoxAscent + ink.actualBoundingBoxDescent;
      return height <= h - topInset - inset
        ? Math.max(ink.width, ink.actualBoundingBoxLeft + ink.actualBoundingBoxRight)
        : Infinity;
    },
    setText(value) { text = value; ink = measure(text); },
  }, limit);
  if (!fits || (text !== area.name && !/[^\s…\p{Cf}\p{M}]/u.test(text))) return;
  // Keep the original first-row position whenever the ink and stroke fit.
  return {
    text,
    x: Math.max(inset + ink.actualBoundingBoxLeft, Math.min(w / 2, w - inset - ink.actualBoundingBoxRight)),
    y: Math.max(topInset + ink.actualBoundingBoxAscent,
      Math.min(tile / 2 + 3, h - inset - ink.actualBoundingBoxDescent)),
  };
}
