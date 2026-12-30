import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, type Furniture, type FurnitureKind } from "@pixeloffice/shared";
import { chairTiles } from "./chair-poses";
import { furniturePlan } from "./furniture-plan";

const chair = (kind: FurnitureKind = "chair"): Furniture => ({ kind, x: 4, y: 4, w: 1, h: 1, solid: false });
const supported = ["chair", "chair-engineering", "chair-product", "chair-design", "chair-hr"] as const;
function seats(...items: Furniture[]) {
  const floor = buildDefaultBuilding().floors[2];
  floor.furniture = items;
  floor.solid[4][4] = false;
  floor.walls = [];
  floor.portals = [];
  const read = () => chairTiles(floor, floor.portals, furniturePlan(floor.furniture).pieces);
  return { floor, read, tile: 4 * floor.width + 4 };
}

describe("chairs on the rendered floor", () => {
  it.each(supported)("includes a lone native walkable %s over either ground layer", kind => {
    const { read, tile } = seats(chair(kind), chair("door-mat"), { ...chair("rug"), w: 2, h: 2 });
    expect([...read()]).toEqual([tile]);
  });

  it.each([
    { ...chair(), solid: true }, { ...chair(), w: 2 }, { ...chair(), h: 2 },
    chair("beanbag"), { ...chair("sofa"), w: 3 }, chair("elevator"),
  ])("ignores unsupported or non-native furniture $kind", item => {
    expect(seats(item).read().size).toBe(0);
  });

  it("rejects claims on a shared footprint in either drawing order", () => {
    for (const other of [chair(), chair("chair-design"), { ...chair("table"), x: 2, y: 3, w: 3, h: 2 }]) {
      expect(seats(chair(), other).read().size).toBe(0);
      expect(seats(other, chair()).read().size).toBe(0);
    }
  });

  it("excludes blocked tiles, walls and portal origins even with matching artwork", () => {
    const { floor, read, tile } = seats(chair());
    expect(read().has(tile)).toBe(true);
    floor.solid[4][4] = true;
    expect(read().size).toBe(0);
    floor.solid[4][4] = false;
    floor.walls.push({ x: 4, y: 4 });
    expect(read().size).toBe(0);
    floor.walls = [];
    floor.portals.push({ ...buildDefaultBuilding().floors[2].portals[0], x: 4, y: 4 });
    expect(read().size).toBe(0);
  });
});
