import { afterEach, expect, it, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { PlanSurface } from "./surface";

afterEach(() => { vi.unstubAllGlobals(); });

it("rebuilds the selected floor when game artwork returns without resetting the viewport", () => {
  const drawImage = vi.fn();
  const base = { getContext: () => ({ drawImage }) };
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
