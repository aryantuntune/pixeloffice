import { describe, expect, it, vi } from "vitest";
import { areaAt, buildDefaultBuilding, TILE, type OfficeMap } from "@pixeloffice/shared";
import { floorKeys, floorTiles } from "./floor-tiles";
import { floorTextureForArea, TEX } from "./textures";
import { DEPTH_FLOOR } from "./constants";
import { OfficeScene } from "./scene";

vi.mock("phaser", () => ({ default: { Scene: class {} } }));

function blank(width: number, height: number): OfficeMap {
  return {
    width, height, areas: [], anchors: {}, walls: [], desks: [], furniture: [], spawn: { x: 0, y: 0 },
    solid: Array.from({ length: height }, () => Array(width).fill(false)),
  };
}

function originalTextures(floor: OfficeMap) {
  return floor.solid.map((row, y) => row.map((_, x) => {
    const area = areaAt(floor, x, y);
    const base = area ? floorTextureForArea(area.type, area.department) : TEX.hallwayFloor;
    return TEX.floorVariant(base, (x * 7 + y * 13) % 3);
  }));
}

describe("floor tile plan", () => {
  it("matches the old per-image chooser across supplied floors and both size extremes", () => {
    for (const floor of [...buildDefaultBuilding().floors, blank(1, 1), blank(128, 128), blank(3, 127)]) {
      const before = structuredClone(floor);
      const rows = floorTiles(floor);
      expect(rows.map(row => row.map(id => floorKeys[id]))).toEqual(originalTextures(floor));
      expect(floor).toEqual(before);
    }
  });

  it("clips each rectangle and honors the first area even when it uses hallway art", () => {
    const floor = blank(5, 3);
    floor.areas = [
      { name: "Unassigned", type: "DEPARTMENT", x: 1, y: 1, w: 1, h: 1 },
      { name: "Corner", type: "RECEPTION", x: 4, y: 2, w: 4, h: 3 },
      { name: "Studio", type: "DEPARTMENT", department: "Design", x: -2, y: -1, w: 5, h: 3 },
      { name: "Outside", type: "COFFEE", x: -9, y: 0, w: 6, h: 3 },
      { name: "Gather", type: "LOUNGE", x: 0, y: 0, w: 5, h: 3 },
    ];
    const keys = floorTiles(floor).map(row => row.map(id => floorKeys[id]));
    expect(keys).toEqual(originalTextures(floor));
    expect(keys[1][1]).toBe("floor:hallway#2");
    expect(keys[2][4]).toBe("floor:reception#0");
  });
});

function renderer(failure?: string) {
  const scene = new OfficeScene();
  const layer = { setDepth: vi.fn().mockReturnThis(), setCullPadding: vi.fn().mockReturnThis() };
  const map = {
    addTilesetImage: vi.fn((key: string, _texture: string, _w: number, _h: number, _m: number, _s: number, id: number) =>
      failure === "tileset" && id === 4 ? null : { key, id }),
    createLayer: vi.fn(() => failure === "layer" ? null : layer),
    destroy: vi.fn(),
  };
  if (failure === "partial") layer.setCullPadding.mockImplementation(() => { throw new Error("partial"); });
  const tilemap = vi.fn(() => failure === "map" ? null : map);
  const sprite = { setOrigin: vi.fn().mockReturnThis(), setDepth: vi.fn().mockReturnThis(), destroy: vi.fn() };
  const image = vi.fn(() => sprite);
  Object.assign(scene, {
    make: { tilemap }, add: { image }, time: { addEvent: vi.fn() },
    map: failure ? blank(3, 2) : blank(128, 128),
  });
  scene["drawWorld"]();
  return { scene, layer, map, tilemap, image, sprite };
}

describe("floor layer ownership", () => {
  it("uses one culled layer and no per-cell images even for 16,384 tiles", () => {
    const { scene, layer, map, tilemap, image } = renderer();
    expect(image).not.toHaveBeenCalled();
    expect(tilemap).toHaveBeenCalledOnce();
    expect(new Set(floorKeys).size).toBe(27);
    expect(map.addTilesetImage.mock.calls).toEqual(floorKeys.map((key, id) => [key, key, TILE, TILE, 0, 0, id]));
    expect(map.createLayer.mock.calls).toEqual([[0, floorKeys.map((key, id) => ({ key, id })), 0, 0]]);
    expect(layer.setDepth).toHaveBeenCalledWith(DEPTH_FLOOR);
    expect(layer.setCullPadding).toHaveBeenCalledWith(1, 1);
    scene["teardownWorld"]();
    scene["teardownWorld"]();
    expect(map.destroy).toHaveBeenCalledOnce();
  });

  it.each(["map", "tileset", "layer", "partial"])("cleans up a refused %s before using the original art", failure => {
    const { scene, map, image, sprite } = renderer(failure);
    const owned = failure === "map" ? 0 : 1;
    expect(map.destroy).toHaveBeenCalledTimes(owned);
    if (owned) expect(map.destroy.mock.invocationCallOrder[0]).toBeLessThan(image.mock.invocationCallOrder[0]);
    expect(image.mock.calls).toEqual(originalTextures(blank(3, 2)).flatMap((row, y) =>
      row.map((key, x) => [TILE * x, TILE * y, key])));
    scene["teardownWorld"]();
    expect(map.destroy).toHaveBeenCalledTimes(owned);
    expect(sprite.destroy).toHaveBeenCalledTimes(6);
  });
});
