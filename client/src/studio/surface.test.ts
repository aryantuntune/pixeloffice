import { afterEach, expect, it, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { blankOffice } from "./floor-edits";
import { PlanSurface } from "./surface";
import { itemsFor } from "./items";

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
  return { view, canvas, controls, render, resize: () => resize() };
}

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
