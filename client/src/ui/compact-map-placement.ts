import { rectHeight, type PlayRect } from "../office-viewport";

interface MapRows {
  region: PlayRect;
  panel: PlayRect;
  folded: boolean;
  toolbar: PlayRect[];
  launchers: PlayRect[];
  dock: PlayRect | null;
  minDockHeight: number;
}

// In tight mode the outermost two pixels are the focus backing.
// Keep two more for the edge of the viewport or a neighboring control.
const EDGE = 4;
const GAP = 6;

/** Use the unadjusted geometry from this layout pass. An expanded map
 * can take the invitation's place, but never the top recovery controls.
 * Keep the actual picture dimensions and the existing marker transform. */
export function compactMapPlacement({ region, panel, folded, toolbar, launchers, dock, minDockHeight }: MapRows) {
  const first = Math.min(...launchers.map(r => r.top));
  const last = Math.max(...launchers.map(r => r.bottom));
  if (folded) {
    const spare = Math.max(0, region.bottom - last - EDGE);
    const lower = Math.min(spare, Math.max(0, panel.bottom + EDGE - first));
    return { lower, left: 0, down: 0, dockHeight: null };
  }

  const top = Math.max(panel.top, ...toolbar.map(r => r.bottom + GAP));
  const bottom = top + rectHeight(panel);
  const right = Math.min(panel.right, ...launchers.filter(r => r.top < bottom + GAP).map(r => r.left - GAP));
  // On a physically smaller screen keep the collapse button in view.
  // The remaining space may be less than a picture plus one whole row.
  const space = Math.max(0, panel.left - region.left - EDGE);
  const left = Math.min(space, panel.right - right);
  const available = dock ? dock.bottom - bottom - GAP : 0;
  const dockHeight = dock && available < rectHeight(dock) ? Math.max(minDockHeight, available) : null;
  return { lower: 0, left, down: top - panel.top, dockHeight };
}
