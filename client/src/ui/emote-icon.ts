import type { Emote } from "@pixeloffice/shared";
import { paintSymbol, SYMBOL_SIZE } from "../game/office-symbols";

const SVG = "http://www.w3.org/2000/svg";

/** The native button owns the accessible name, focus and clicks. */
export function emoteIcon(emote: Emote): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", `0 0 ${SYMBOL_SIZE} ${SYMBOL_SIZE}`);
  svg.setAttribute("width", String(SYMBOL_SIZE));
  svg.setAttribute("height", String(SYMBOL_SIZE));
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("emote-icon");

  // One path per color, independent of how many pixels share it.
  const paths = new Map<string, { ink?: boolean; d: string }>();
  paintSymbol(emote, (x, y, width, { color, ink }) => {
    const path = paths.get(color) ?? { ink, d: "" };
    path.d += `M${x} ${y}h${width}v1h-${width}z`;
    paths.set(color, path);
  });
  for (const [color, { ink, d }] of paths) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("fill", color);
    path.setAttribute("d", d);
    if (ink) path.classList.add("ink");
    svg.append(path);
  }
  return svg;
}
