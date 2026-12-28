import { afterEach, expect, it, vi } from "vitest";
import { blankOffice } from "./floor-edits";
import { itemsFor } from "./items";
import { bindPointer } from "./pointer";
import { PlanSurface } from "./surface";

afterEach(() => { vi.unstubAllGlobals(); });

function setup() {
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(run: () => void) { resize = run; }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("document", {
    createElement: () => Object.assign(new EventTarget(), { getContext: () => null }),
  });
  const bounds = { left: 20, top: 40 };
  const release = vi.fn();
  const canvas = {
    clientWidth: 800, clientHeight: 600, parentElement: { querySelectorAll: () => [] },
    getBoundingClientRect: () => bounds, focus: vi.fn(), setPointerCapture: vi.fn(),
    hasPointerCapture: () => true, releasePointerCapture: release,
  } as unknown as HTMLCanvasElement;
  const view = new PlanSurface(canvas, () => null, () => {});
  const floor = blankOffice("test", "Office", { name: "Lobby", width: 32, height: 24 }).floors[0];
  floor.furniture.push({ kind: "plant", x: 5, y: 4, w: 1, h: 1, solid: false });
  const plant = itemsFor(floor).find(i => i.layer === "furniture")!;
  view.setFloor(floor); // 23 px tiles, plan origin at client (52, 64).
  const cancel = vi.fn(), drop = vi.fn(), hover = vi.fn(), select = vi.fn();
  bindPointer(view, {
    mode: () => "select", hit: p => p.x === plant.x && p.y === plant.y ? plant : undefined, highlight() {}, draw() {},
    drop, cancel, hover, select,
  });
  const point = (x: number, y: number, id = 1, button = 0) =>
    ({ clientX: x, clientY: y, isPrimary: true, pointerId: id, button } as PointerEvent);
  const end = point(293, 282);
  const start = (button = 0, x = 178, y = 167) => {
    canvas.onpointerdown!(point(x, y, 1, button));
    canvas.onpointermove!(end);
  };
  return { view, bounds, canvas, start, point, end, cancel, release, drop, hover, select, plant, resize };
}

it.each(["zoom", "fit", "resize", "origin before release"])("retires the old furniture target on %s", change => {
  const { view, bounds, canvas, start, end, cancel, release, drop, hover, select, plant, resize } = setup();
  if (change === "fit") view.zoom(true, 158, 127);
  start();
  expect(hover).toHaveBeenLastCalledWith(view.tileAt(end), plant);
  const shown = hover.mock.calls[0][0];
  // Lost capture can run during release. It must not cancel the same owner twice.
  release.mockImplementation(() => canvas.onlostpointercapture!(end));
  if (change === "zoom") view.zoom(true);
  if (change === "fit") view.fit();
  if (change === "resize") {
    Object.assign(canvas, { clientWidth: 480, clientHeight: 360 });
    resize();
  }
  if (change === "origin before release") bounds.left += 50;
  else expect(cancel).toHaveBeenCalledOnce();
  expect(view.tileAt(end)).not.toEqual(shown);
  canvas.onpointerup!(end);
  expect(cancel).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledWith(1);
  expect(drop).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  view.fit();
  if (change === "resize") start(0, 123, 122);
  else start(0, bounds.left + 158, bounds.top + 127);
  canvas.onpointerup!(end);
  expect(drop).toHaveBeenCalledOnce();
  expect(drop).toHaveBeenCalledWith(plant, hover.mock.calls.at(-1)![0]);
  view.destroy();
});

it("ignores a second pointer and retires on the owning move if the canvas moved", () => {
  const { view, canvas, start, bounds, point, end, hover, drop, cancel } = setup();
  start();
  bounds.top += 50;
  canvas.onpointermove!(point(305, 275, 2));
  expect(cancel).not.toHaveBeenCalled();
  canvas.onpointermove!(point(305, 275));
  expect(cancel).toHaveBeenCalledOnce();
  expect(hover).toHaveBeenCalledOnce();
  canvas.onpointerup!(end);
  expect(drop).not.toHaveBeenCalled();
  view.destroy();
});

it("preserves no-op transforms, the last release movement, pointer identity and own pan", () => {
  const { view, canvas, start, end, point, cancel, release, drop, hover, plant, resize } = setup();
  start();
  expect(hover).toHaveBeenCalledWith({ x: 10, y: 9 }, plant);
  view.fit();
  resize();
  canvas.onpointercancel!(point(300, 265, 2));
  canvas.onpointerup!(point(300, 265, 2));
  expect(drop).not.toHaveBeenCalled();
  canvas.onpointerup!(point(316, 282));
  expect(drop).toHaveBeenCalledWith(plant, { x: 11, y: 9 });
  for (let i = 0; i < 10; i++) view.zoom(true, 158, 127);
  start();
  view.zoom(true, 158, 127);
  canvas.onpointerup!(end);
  expect(drop).toHaveBeenCalledTimes(2);
  const before = view.tileAt(end);
  start(1);
  canvas.onpointermove!(point(491, 435));
  canvas.onpointerup!(end);
  expect(view.tileAt(end)).not.toEqual(before);
  expect(cancel).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
  expect(drop).toHaveBeenCalledTimes(2);
  view.destroy();
});
