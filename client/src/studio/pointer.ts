import type { TilePos } from "@pixeloffice/shared";
import type { Item } from "./items";
import type { PlanSurface } from "./surface";

interface Gesture {
  id: number;
  start: TilePos;
  last: TilePos;
  grab: TilePos;
  item?: Item;
  origin?: TilePos;
  pan: boolean;
  dragged: boolean;
}

interface Actions {
  mode(): "select" | "pan" | "place" | "preview" | "draw";
  draw(origin: TilePos, end: TilePos, done: boolean): void;
  hit(point: TilePos): Item | undefined;
  highlight(point?: TilePos): void;
  hover(point: TilePos, dragged?: Item): void;
  select(point: TilePos): void;
  drop(item: Item, point: TilePos): void;
  cancel(): void;
}

/** Capture one primary pointer through release. The gesture owns no document.
 * Hover renders a ghost. Only a release can send an edit to the controller. */
export function bindPointer(view: PlanSurface, action: Actions) {
  const canvas = view.canvas;
  let gesture: Gesture | undefined;
  const pos = (e: PointerEvent) => ({ x: e.clientX, y: e.clientY });
  const target = (point: TilePos, g: Gesture) => ({
    x: point.x - g.grab.x, y: point.y - g.grab.y,
  });

  function cancel() {
    if (!gesture) return false;
    const { id } = gesture;
    gesture = undefined;
    if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    action.cancel();
    return true;
  }
  canvas.onpointerdown = e => {
    if (!e.isPrimary || gesture || e.button > 1) return;
    action.highlight();
    canvas.focus({ preventScroll: true });
    const point = view.tileAt(e);
    const mode = action.mode();
    const pan = e.button === 1 || mode === "pan";
    const origin = !pan && mode === "draw" ? point : undefined;
    const item = pan || origin || mode === "preview" ? undefined : action.hit(point);
    const grab = item && mode !== "place" ? { x: point.x - item.x, y: point.y - item.y } : { x: 0, y: 0 };
    gesture = { id: e.pointerId, start: pos(e), last: pos(e), item, grab, pan, origin, dragged: false };
    canvas.setPointerCapture(e.pointerId);
  };
  canvas.onpointermove = e => {
    const g = gesture;
    const point = view.tileAt(e);
    if (!g) {
      if (e.isPrimary && action.mode() === "select") {
        if (e.pointerType !== "touch") action.highlight(point);
      } else if (e.isPrimary) action.hover(point, action.mode() === "place" ? action.hit(point) : undefined);
      return;
    }
    if (e.pointerId !== g.id) return;
    if (!g.dragged && Math.hypot(e.clientX - g.start.x, e.clientY - g.start.y) < 5) return;
    g.dragged = true;
    if (g.origin) action.draw(g.origin, point, false);
    else if (g.item) action.hover(target(point, g), g.item);
    else view.pan(e.clientX - g.last.x, e.clientY - g.last.y);
    g.last = pos(e);
  };
  canvas.onpointerup = e => {
    if (!gesture || gesture.id !== e.pointerId) return;
    const g = gesture;
    gesture = undefined;
    const point = view.tileAt(e);
    if (g.origin && g.dragged) action.draw(g.origin, point, true);
    else if (g.item && (g.dragged || action.mode() === "place")) action.drop(g.item, target(point, g));
    else if (!g.pan && !g.dragged) action.select(point);
  };
  canvas.onpointercancel = canvas.onlostpointercapture = e => {
    if (e.pointerId === gesture?.id) cancel();
  };
  canvas.onpointerleave = () => action.highlight();
  canvas.onwheel = e => {
    if (gesture || e.ctrlKey || e.metaKey || e.deltaY === 0) return;
    action.highlight();
    e.preventDefault();
    const b = canvas.getBoundingClientRect();
    view.zoom(e.deltaY < 0, e.clientX - b.left, e.clientY - b.top);
  };
  return cancel;
}
