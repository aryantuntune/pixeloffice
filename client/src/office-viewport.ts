export interface PlayRect { left: number; top: number; right: number; bottom: number }
export const rectWidth = (r: PlayRect) => r.right - r.left;
export const rectHeight = (r: PlayRect) => r.bottom - r.top;

export function compactOffice(width: number, height: number): boolean {
  return width <= 820 || height <= 500;
}

export function intersectRect(a: PlayRect, b: PlayRect): PlayRect | null {
  const result = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
  return Object.values(result).every(Number.isFinite) && rectWidth(result) > 0 && rectHeight(result) > 0
    ? result : null;
}

/** Visit each clear band between padded HUD edges in viewport coordinates.
 * The camera and passive station label can choose different bands without
 * ever using one another's fitted position as an input. */
export function forEachOpenBand(
  view: PlayRect, occupied: readonly PlayRect[], gap: number,
  consider: (left: number, right: number, top: number, bottom: number) => void,
) {
  if (!intersectRect(view, view)) return;
  const controls = occupied.flatMap(r => {
    if (!intersectRect(r, r)) return [];
    const padded = intersectRect(view, {
      left: Math.floor(r.left - gap), top: Math.floor(r.top - gap),
      right: Math.ceil(r.right + gap), bottom: Math.ceil(r.bottom + gap),
    });
    return padded ? [padded] : [];
  });
  const edges = [...new Set([view.left, view.right, ...controls.flatMap(c => [c.left, c.right])])].sort((a,b) => a-b);
  for (let i=0; i<edges.length-1; i++) for (let j=i+1; j<edges.length; j++) {
    const left = edges[i], right = edges[j];
    const intervals = controls.filter(c => c.left < right && c.right > left).sort((a,b) => a.top-b.top);
    let y = view.top;
    for (const c of intervals) {
      if (c.top > y) consider(left,right,y,c.top);
      y = Math.max(y,c.bottom);
    }
    if (y < view.bottom) consider(left,right,y,view.bottom);
  }
}

/** Work in CSS pixels. Search horizontal intervals bounded by the viewport or
 * the padded control edges, and the vertical gaps in each interval. A single
 * empty rectangle keeps both the camera and its pointer mapping conventional.
 * The number of controls is small; no world tiles or animation frames enter
 * this computation. Prefer a region large enough for two tiles at maximum zoom,
 * then largest area. If none fits, provide a non-negative best effort. */
export function safePlayRect(
  view: PlayRect, occupied: readonly PlayRect[],
  minimum: number | { width: number; height: number } = 128, gap = 6,
): PlayRect | null {
  const minWidth = typeof minimum === "number" ? minimum : minimum.width;
  const minHeight = typeof minimum === "number" ? minimum : minimum.height;
  let best: PlayRect | null = null, bestFit = false, bestArea = -1, bestDistance = Infinity;
  const cx = (view.left + view.right) / 2, cy = (view.top + view.bottom) / 2;
  function consider(left: number, right: number, top: number, bottom: number) {
    const width = right-left, height = bottom-top;
    if (width <= 0 || height <= 0) return;
    const fit = width >= minWidth && height >= minHeight;
    const area = width*height;
    const distance = ((left+right)/2-cx)**2 + ((top+bottom)/2-cy)**2;
    if ((fit && !bestFit) || (fit === bestFit && (area > bestArea || (area === bestArea && distance < bestDistance)))) {
      best = { left, right, top, bottom }; bestFit = fit; bestArea = area; bestDistance = distance;
    }
  }
  forEachOpenBand(view, occupied, gap, consider);
  return best;
}

/** Keep a compact floor/status menu inside the safe visual viewport and
 * give it a scrollable height, choosing the roomier side when below is tight. */
export function compactMenu(view: PlayRect, anchor: PlayRect, preferredWidth: number, margin = 8, gap = 6) {
  if (!intersectRect(view,view) || !intersectRect(anchor,anchor)) return null;
  const horizontal = Math.min(margin,Math.max(0,(rectWidth(view)-1)/2));
  const vertical = Math.min(margin,Math.max(0,(rectHeight(view)-1)/2));
  const width = Math.max(1,Math.min(preferredWidth,rectWidth(view)-2*horizontal));
  const left = Math.max(view.left + horizontal,Math.min(anchor.left,view.right - horizontal - width));
  const below = Math.max(0,view.bottom - vertical - anchor.bottom - gap);
  const above = Math.max(0,anchor.top - gap - view.top - vertical);
  const opensAbove = below < 72 && above > below;
  return { left: left-anchor.left, width, above: opensAbove,
    maxHeight: Math.max(1,Math.min(420,opensAbove ? above : below)), gap };
}
