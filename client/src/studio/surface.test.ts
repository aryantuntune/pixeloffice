import { afterEach, expect, it, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { blankOffice } from "./floor-edits";
import { PlanSurface, type Guide } from "./surface";
import { itemsFor } from "./items";
import { bindPointer } from "./pointer";

afterEach(() => { vi.unstubAllGlobals(); });

it("rebuilds the selected floor when game artwork returns without resetting the viewport", () => {
  const drawImage = vi.fn();
  const base = Object.assign(new EventTarget(), { getContext: () => ({ drawImage }) });
  vi.stubGlobal("document", { createElement: () => base });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const canvas = {
    clientWidth: 800, clientHeight: 600,
    parentElement: { querySelectorAll: () => [] },
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  } as unknown as HTMLCanvasElement;
  const sprite = {} as HTMLCanvasElement;
  let available = true;
  const view = new PlanSurface(canvas, () => available ? sprite : null, () => {});
  const [ground, upper] = buildDefaultBuilding().floors;
  view.setFloor(upper);
  expect(drawImage).toHaveBeenCalled();
  drawImage.mockClear();
  available = false;
  view.setFloor(ground);
  view.zoom(true);
  view.pan(75, 60);
  expect(drawImage).not.toHaveBeenCalled();
  const point = { clientX: 312, clientY: 180 } as MouseEvent;
  const before = view.tileAt(point);
  available = true;
  view.refreshArtwork();
  expect(drawImage.mock.calls.length).toBe(ground.width * ground.height + ground.walls.length + ground.furniture.length);
  expect(view.tileAt(point)).toEqual(before);
  view.destroy();
});

function walkSurface(texture: () => HTMLCanvasElement | null = () => null) {
  let paint!: FrameRequestCallback;
  let resize!: () => void;
  const translate = vi.fn();
  const tile = vi.fn();
  const ctx = {
    setTransform: vi.fn(), clearRect: vi.fn(), translate, drawImage: vi.fn(),
    fillRect: vi.fn(), strokeRect: vi.fn(),
  };
  vi.stubGlobal("document", { createElement: () => Object.assign(new EventTarget(), { getContext: () => ctx }) });
  vi.stubGlobal("window", { devicePixelRatio: 2 });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { paint = run; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const controls = [
    { offsetLeft: 8, offsetTop: 350, offsetWidth: 116, offsetHeight: 42 },
    { offsetLeft: 180, offsetTop: 302, offsetWidth: 132, offsetHeight: 90 },
  ];
  const canvas = {
    clientWidth: 320, clientHeight: 400, getContext: () => ctx,
    parentElement: { querySelectorAll: () => controls },
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  };
  const view = new PlanSurface(canvas as unknown as HTMLCanvasElement, texture, tile);
  const floor = blankOffice("qa", "Office", { name: "Lobby", width: 35, height: 27 }).floors[0];
  view.setFloor(floor);
  function render(p: { x: number; y: number }) {
    view.refresh({ guides: new Set(), marker: p });
    paint(0);
    const [left, top] = translate.mock.calls.at(-1)!;
    const size = Math.round(parseFloat(tile.mock.calls.at(-1)![0]) * 32 / 100);
    return { x: left + size * (p.x + .5), y: top + size * (p.y + .5) };
  }
  return { view, canvas, controls, render, resize: () => resize(), paint: () => paint(0), ctx };
}

it("draws the optional room guide as one fitted run with no canvas width override", () => {
  const { view, canvas, controls, paint, ctx } = walkSurface();
  controls.length = 0;
  const floor = blankOffice("test", "Office", { name: "Lobby", width: 48, height: 34 }).floors[0];
  const name = "Product Engineering and Customer Success";
  floor.areas.push({ type: "MEETING_ROOM", name, x: 1, y: 2, w: 6, h: 7 });
  Object.assign(canvas, { clientWidth: 420, clientHeight: 303 }); // Fit is 8px per tile.
  const strokeText = vi.fn(), fillText = vi.fn();
  const measureText = vi.fn((s: string) => ({
    width: s.length * 7, actualBoundingBoxLeft: s.length * 3.5, actualBoundingBoxRight: s.length * 3.5,
    actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2,
  }));
  Object.assign(ctx, { strokeText, fillText, measureText });
  view.setFloor(floor);
  paint();
  expect(measureText).not.toHaveBeenCalled();
  view.refresh({ guides: new Set(["rooms"]) });
  paint();
  expect(strokeText.mock.calls).toEqual([["Produ…", 32, 28]]);
  expect(fillText.mock.calls).toEqual(strokeText.mock.calls);
  expect(floor.areas[0].name).toBe(name);
  view.destroy();
});

it("only consumes wheel events with vertical motion and zooms about the local pointer", () => {
  const { view } = walkSurface();
  const canvas = view.canvas;
  const bounds = vi.fn(() => ({ left: 14, top: 38 }));
  Object.assign(canvas, { getBoundingClientRect: bounds, focus: vi.fn(), setPointerCapture: vi.fn() });
  const zoom = vi.spyOn(view, "zoom");
  const highlight = vi.fn();
  bindPointer(view, {
    mode: () => "pan", highlight, draw: vi.fn(), hit: vi.fn(), hover: vi.fn(),
    select: vi.fn(), drop: vi.fn(), cancel: vi.fn(),
  });
  function wheel(deltaX: number, deltaY: number, modifiers: WheelEventInit = {}) {
    const preventDefault = vi.fn();
    canvas.onwheel!({ clientX: 117, clientY: 203, deltaX, deltaY, preventDefault, ...modifiers } as unknown as WheelEvent);
    return preventDefault;
  }

  for (const x of [120, -120, 0]) expect(wheel(x, 0)).not.toHaveBeenCalled();
  expect(wheel(0, 1, { ctrlKey: true })).not.toHaveBeenCalled();
  expect(wheel(0, -1, { metaKey: true })).not.toHaveBeenCalled();
  for (const effect of [highlight, zoom, bounds, canvas.focus]) expect(effect).not.toHaveBeenCalled();

  for (const [x, y] of [[0, -120], [0, 120], [24, -.25], [-24, .25]]) {
    expect(wheel(x, y)).toHaveBeenCalledOnce();
    expect(zoom).toHaveBeenLastCalledWith(y < 0, 103, 165);
  }
  expect(highlight).toHaveBeenCalledTimes(4);
  canvas.onpointerdown!({ clientX: 117, clientY: 203, button: 0, isPrimary: true, pointerId: 1 } as PointerEvent);
  highlight.mockClear();
  expect(wheel(0, 120)).not.toHaveBeenCalled();
  expect(highlight).not.toHaveBeenCalled();
  expect(zoom).toHaveBeenCalledTimes(4);
  view.destroy();
});

it("keeps the current edit visible on a manually zoomed plan only when a resize clips it", () => {
  const { view, canvas, controls, resize, paint, ctx } = walkSurface();
  controls.length = 0;
  const floor = blankOffice("test", "Office", { name: "Lobby", width: 48, height: 34 }).floors[0];
  const item = { ...itemsFor(floor).find(i => i.layer === "spawn")!, x: 21, y: 6 };
  Object.assign(canvas, { clientWidth: 840, clientHeight: 606 });
  view.setFloor(floor); // Fit is 16 px per tile.
  view.pan(-46, -31);
  Object.assign(canvas, { clientWidth: 430, clientHeight: 220 });
  const guides = new Set<Guide>();
  view.refresh({ selected: item, cursor: item, guides });
  function position(width: number) {
    canvas.clientWidth = width;
    resize();
    paint();
    return ctx.translate.mock.calls.at(-1);
  }
  const tile = (x: number, y: number) => view.tileAt({ clientX: x, clientY: y } as MouseEvent);
  expect(position(430)).toEqual([-10, 0]);
  expect(tile(334, 104)).toEqual({ x: 21, y: 6 });
  const expanded = position(214);
  expect(tile(107, 110)).toEqual({ x: 21, y: 6 });
  expect(tile(123, 110)).toEqual({ x: 22, y: 6 }); // Still at manual scale.
  expect(position(430)).toEqual(expanded);
  const desk = { ...item, x: 27, w: 2, seat: { x: 27, y: 7 } };
  view.refresh({ selected: desk, guides });
  position(214);
  // The anchor was inside, but the right half of the desk would be clipped.
  expect(tile(99, 102)).toEqual({ x: 27, y: 6 });
  expect(tile(115, 102)).toEqual({ x: 28, y: 6 });
  expect(tile(99, 118)).toEqual({ x: 27, y: 7 });
  position(430);
  const ghost = { ...item, x: 36 };
  view.refresh({ selected: item, ghost, cursor: item, guides });
  position(214);
  expect(tile(107, 110)).toEqual({ x: 36, y: 6 });
  view.refresh({ cursor: { x: 4, y: 12 }, guides });
  position(212);
  expect(tile(106, 110)).toEqual({ x: 4, y: 12 });
  view.destroy();
});

it("frames the active placement and its whole row on resize without changing the plan or scale", () => {
  const { view, canvas, controls, resize, paint, ctx } = walkSurface();
  controls.length = 0;
  const floor = blankOffice("test", "Office", { name: "Lobby", width: 48, height: 34 }).floors[0];
  const before = JSON.stringify(floor);
  Object.assign(canvas, { clientWidth: 840, clientHeight: 606 });
  view.setFloor(floor);
  view.pan(-46, -31); // 16 px per tile, manual origin at (-10, 0).
  const aim = { x: 21, y: 6 };
  const boxes = [
    { ...aim, w: 2, h: 1 }, { x: 21, y: 5, w: 1, h: 1 },
    { x: 25, y: 6, w: 2, h: 1 }, { x: 25, y: 5, w: 1, h: 1 },
  ];
  const placement = { boxes, artwork: [], problem: null };
  const guides = new Set<Guide>();
  view.refresh({ placement, cursor: aim, guides });
  function position(width: number, height: number) {
    Object.assign(canvas, { clientWidth: width, clientHeight: height });
    resize();
    paint();
    return ctx.translate.mock.calls.at(-1)!;
  }
  const tile = (x: number, y: number) => view.tileAt({ clientX: x, clientY: y } as MouseEvent);
  expect(position(430, 220)).toEqual([-10, 0]);
  // The anchor is visible here but the second desk would be cut off.
  const shifted = position(366, 220);
  expect(tile(143, 118)).toEqual(aim);
  expect(tile(223, 102)).toEqual({ x: 26, y: 5 });
  expect(position(430, 220)).toEqual(shifted);
  position(214, 120);
  expect(tile(67, 68)).toEqual(aim);
  expect(tile(147, 52)).toEqual({ x: 26, y: 5 });
  // A blocked room larger than the viewport still needs its current target.
  const room = { x: 8, y: 3, w: 28, h: 20 };
  view.refresh({ placement: { ...placement, boxes: [room], problem: "Blocked" }, cursor: room, guides });
  position(214, 220);
  expect(tile(107, 110)).toEqual({ x: 8, y: 3 });
  expect(tile(123, 110)).toEqual({ x: 9, y: 3 });
  // Moving by keyboard also reveals every box, even without a resize.
  view.refresh({ placement, cursor: aim, guides });
  view.reveal(aim);
  expect(tile(67, 118)).toEqual(aim);
  expect(tile(147, 102)).toEqual({ x: 26, y: 5 });
  // An unfinished pointer rectangle has no active keyboard target to follow.
  const current = position(214, 220);
  view.refresh({ placement: { ...placement, boxes: [room] }, guides });
  expect(position(210, 210)).toEqual(current);
  expect(JSON.stringify(floor)).toBe(before);
  view.destroy();
});

it.each(["zoom", "fit", "resize"])("discards the old pointer highlight after %s", transform => {
  const { view, canvas, resize, paint, ctx } = walkSurface();
  const floor = blankOffice("test", "Office", { name: "Lobby", width: 14, height: 8 }).floors[0];
  view.setFloor(floor);
  const hovered = { ...itemsFor(floor)[0], x: 3, y: 2 };
  view.refresh({ hovered, guides: new Set() });
  paint();
  expect(ctx.strokeRect).toHaveBeenCalled();
  ctx.strokeRect.mockClear();
  if (transform === "resize") { canvas.clientWidth = 222; resize(); }
  else if (transform === "fit") view.fit();
  else view.zoom(true);
  paint();
  expect(ctx.strokeRect).not.toHaveBeenCalled();
  view.destroy();
});

it("samples the actual desk and its seat from this floor only", () => {
  let sprite: HTMLCanvasElement | null = null;
  const { view } = walkSurface(() => sprite);
  const [ground, upper] = buildDefaultBuilding().floors;
  const desk = itemsFor(upper).find(item => item.layer === "desk" && item.seat)!;
  const drawImage = vi.fn();
  const image = { hidden: false, getContext: () => ({ drawImage }) } as unknown as HTMLCanvasElement;
  view.setFloor(upper);
  view.sample(image, desk);
  expect(image.hidden).toBe(true);
  sprite = { width: 32, height: 32 } as HTMLCanvasElement;
  view.refreshArtwork();
  view.sample(image, desk);
  expect(image.hidden).toBe(false);
  const [base, x, y, w, h] = drawImage.mock.calls[0];
  const tile = base.width / upper.width;
  expect(x).toBeLessThanOrEqual(Math.min(desk.x, desk.seat!.x) * tile);
  expect(x + w).toBeGreaterThanOrEqual(Math.max(desk.x + desk.w, desk.seat!.x + 1) * tile);
  expect(y).toBeLessThanOrEqual(Math.min(desk.y, desk.seat!.y) * tile);
  expect(y + h).toBeGreaterThanOrEqual(Math.max(desk.y + desk.h, desk.seat!.y + 1) * tile);
  view.setFloor(ground);
  view.sample(image, desk);
  expect(image.hidden).toBe(true);
  expect(drawImage).toHaveBeenCalledOnce();
  view.destroy();
});

it.each([12, 22])("keeps the marker clear of both bottom controls at column %i", x => {
  const { view, render, controls } = walkSurface();
  const point = { x, y: 22 };
  for (let i = 0; i < 3; i++) view.zoom(true);
  const center = render(point);
  expect(center.y).toBeLessThan(controls[1].offsetTop);
  for (let i = 0; i < 6; i++) {
    view.zoom(true);
    const { x, y } = render(point);
    expect(x).toBeGreaterThan(0);
    expect(x).toBeLessThan(320);
    expect(y).toBeGreaterThan(0);
    expect(y).toBeLessThan(controls[1].offsetTop);
  }
  view.destroy();
});

it("allows a manual pan and recovers a hidden marker after a resize, step or blocked move", () => {
  const { view, render, canvas, resize } = walkSurface();
  const point = { x: 17, y: 13 };
  view.zoom(true);
  render(point);
  view.pan(310, 0);
  expect(render(point).x).toBeGreaterThan(320);
  view.reveal(point);
  expect(Math.abs(render(point).x - 160)).toBeLessThanOrEqual(.5);
  view.pan(-310, 0);
  const next = { x: 18, y: 13 };
  expect(Math.abs(render(next).x - 160)).toBeLessThanOrEqual(.5);
  view.pan(0, 300);
  canvas.clientHeight = 180;
  resize();
  const afterResize = render(next);
  expect(afterResize.y).toBeGreaterThan(0);
  expect(afterResize.y).toBeLessThan(180);
  view.destroy();
});
