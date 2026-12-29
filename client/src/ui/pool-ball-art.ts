/** Intrinsic Canvas2D art only. The enclosing ball painter owns its context
 * save/restore and the cue/stripe/solid/highlight drawing order. */
export function paintPoolBallNumber(
  ctx: CanvasRenderingContext2D, x: number, y: number, r: number, id: number,
): void {
  ctx.beginPath();
  ctx.fillStyle = "#f4f1e8";
  // Two digits need a little more backing at fractional canvas positions.
  ctx.arc(x, y, r * (id >= 10 ? 0.71 : 0.63), 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#15181d";
  // Canvas does not resolve CSS custom properties in font assignments.
  // Keep the concrete face and badge sized together, with room for two digits.
  ctx.font = `bold ${Math.round(r * 0.9)}px sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(id), x, y + 0.5);
}
