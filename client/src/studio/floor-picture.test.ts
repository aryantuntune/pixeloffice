// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { blankOffice } from "./floor-edits";
import { requestFloorPicture } from "./floor-picture";

const material = document.createElement("canvas");
const ground = buildDefaultBuilding().floors.find(f => f.name === "Ground Floor")!;
const png = new Blob(["encoded"], { type: "image/png" });
const allocate = vi.fn(() => "blob:picture");
const release = vi.fn(), click = vi.fn(), encode = vi.fn();
const fillText = vi.fn(), fillRect = vi.fn(), drawImage = vi.fn();
const canvases = new Set<HTMLCanvasElement>();
const context = {
  fillText, fillRect, drawImage, strokeText() {},
  measureText: (s: string) => ({ width: Array.from(s).length * 12 }),
  getImageData: () => ({ data: [10, 30, 40, 255] }),
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("URL", { createObjectURL: allocate, revokeObjectURL: release });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    click(this.download, this.href);
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    canvases.add(this);
    return context as unknown as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, done, type) {
    encode(this.width, this.height, type);
    done(png);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  const sizes = Array.from(canvases, c => c.width);
  canvases.clear();
  expect(sizes.every(w => w === 0)).toBe(true);
});

it.each([[1, 1], [1, 128], [128, 1], [128, 128]])("fits %i × %i and the full title inside 2048", async (width, height) => {
  const name = "Garden 🪴 " + "W".repeat(110);
  const floor = blankOffice("private-id", "Private name", { name, width, height }).floors[0];
  floor.portals.push({ kind: "stairs", x: 0, y: 0, toFloorId: "other", toX: 0, toY: 0 });
  expect(await requestFloorPicture(floor, () => material, () => true)).toBe("requested");
  const [w, h, mime] = encode.mock.calls[0];
  expect(mime).toBe("image/png");
  expect(w).toBeLessThanOrEqual(2048);
  expect(w).toBeGreaterThanOrEqual(512);
  expect(h).toBeLessThanOrEqual(2048);
  const [, x, header] = drawImage.mock.calls.at(-1)!;
  const tile = (h - header) / height;
  expect(header).toBeGreaterThanOrEqual(80);
  expect(Number.isInteger(tile)).toBe(true);
  expect(tile).toBeGreaterThanOrEqual(12);
  expect(x).toBe(Math.floor((w - width * tile) / 2));
  expect(drawImage.mock.calls[0]).toEqual([material, 0, 0, tile, tile]);
  const labels = fillText.mock.calls.map(([text]) => text);
  expect(labels[0]).toBe("Map Studio working plan · image only");
  expect(labels.slice(1, -2).join("")).toBe(name);
  expect(labels.slice(-2)).toEqual(["Not a live-office capture", width + " × " + height + " tiles"]);
  // Stairs have no associated furniture. The preview painter marks all three steps.
  expect(fillRect.mock.calls.length).toBeGreaterThanOrEqual(6);
  expect(click.mock.calls).toEqual([["floor-plan.png", "blob:picture"]]);
  vi.advanceTimersByTime(1499);
  expect(release).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(release.mock.calls).toEqual([["blob:picture"]]);
});

it("uses the furnished plan and never encodes a partial or blank floor", async () => {
  expect(await requestFloorPicture(ground, () => material, () => true)).toBe("requested");
  expect(fillText.mock.calls.some(([text]) => text === "Reception")).toBe(true);
  expect(drawImage.mock.calls.length).toBeGreaterThan(ground.width * ground.height + ground.walls.length);
  const missing = vi.fn(() => material as HTMLCanvasElement | null).mockReturnValueOnce(null);
  expect(await requestFloorPicture(ground, missing, () => true)).toBe("artwork");
  vi.spyOn(context, "getImageData").mockReturnValueOnce({ data: [0, 0, 0, 0] });
  expect(await requestFloorPicture(ground, () => material, () => true)).toBe("artwork");
  expect(encode).toHaveBeenCalledTimes(1);
  expect(click).toHaveBeenCalledTimes(1);
});

it.each(["null", "throw", "empty", "wrong type"])("refuses a failed encoder (%s) and allows retry", async mode => {
  vi.mocked(HTMLCanvasElement.prototype.toBlob).mockImplementationOnce(done => {
    if (mode === "throw") throw new Error("Unavailable");
    done(mode === "null" ? null : mode === "empty" ? new Blob([], { type: "image/png" }) : new Blob(["jpeg"]));
  });
  const request = () => requestFloorPicture(ground, () => material, () => true);
  expect(await request()).toBe("encoding");
  expect(allocate).not.toHaveBeenCalled();
  expect(await request()).toBe("requested");
});

it("holds one physical encoder across retirement and checks again just before activation", async () => {
  let finish!: BlobCallback;
  vi.mocked(HTMLCanvasElement.prototype.toBlob).mockImplementationOnce(done => { finish = done; });
  let current = false;
  const sprite = vi.fn(() => material);
  const request = () => requestFloorPicture(ground, sprite, () => current);
  expect(await request()).toBe("cancelled");
  expect(sprite).not.toHaveBeenCalled();
  current = true;
  const previous = request();
  current = false;
  expect(await requestFloorPicture(ground, sprite, () => true)).toBe("busy");
  finish(png);
  expect(await previous).toBe("cancelled");
  expect(allocate).not.toHaveBeenCalled();
  current = true;
  allocate.mockImplementationOnce(() => { current = false; return "blob:retired"; });
  expect(await request()).not.toBe("requested");
  expect(click).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1500);
  expect(release.mock.calls).toEqual([["blob:retired"]]);
});
