import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, TILE } from "@pixeloffice/shared";
import { signPlanner } from "./room-signs";

describe("physical floor signage", () => {
  it("places each starter sign completely away from furnishings and retains actual room names", () => {
    for (const floor of buildDefaultBuilding().floors) {
      const plan = signPlanner(floor, floor.portals);
      for (const area of floor.areas) {
        const width = area.name.length * 8 + 12;
        const pos = plan(area, width);
        expect(pos, area.name).not.toBeNull();
        const { x, y } = pos!;
        for (const f of floor.furniture) {
          if (f.kind === "door-mat" || f.kind === "rug") continue;
          const collision = x + width / 2 > f.x * TILE && x - width / 2 < (f.x + f.w) * TILE &&
            y >= f.y * TILE && y < (f.y + f.h) * TILE;
          expect(collision, area.name + " under " + f.kind).toBe(false);
        }
      }
    }
  });
  it("declines impossible placements without altering authored geometry or colliding signs", () => {
    const floor = buildDefaultBuilding().floors[0];
    const before = JSON.stringify(floor), place = signPlanner(floor, floor.portals);
    const one = {x: 24, y: 20, w: 1, h: 1};
    const imported = signPlanner(floor, [one]);
    expect(imported(one, 12)).toBeNull(); // a portal need not have associated elevator art
    expect(place(one, TILE + 1)).toBeNull();
    expect(place(one, 12)).not.toBeNull();
    expect(place(one, 12)).toBeNull();
    expect(JSON.stringify(floor)).toBe(before);
  });
});
