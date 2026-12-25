import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, type MovePayload } from "@pixeloffice/shared";
import { validStep } from "./movement";

describe("movement belongs to the accepted floor", () => {
  const floor = buildDefaultBuilding().floors[2];
  const from = { x: 43, y: 20 };
  const move: MovePayload = { ...from, dir: "left", moving: false };
  const here = { ...move, floorId: floor.id, layoutRevision: 4 };

  it("keeps legacy stops and one-tile steps valid, including on the current revision", () => {
    for (const report of [move, here]) {
      expect(validStep(floor, 4, from, report)).toBe(true);
      expect(validStep(floor, 4, from, { ...report, x: 42, moving: true })).toBe(true);
    }
  });

  it("rejects malformed steps, collisions, jumps, and mismatched or stale context", () => {
    expect(validStep(floor, 4, from, undefined)).toBe(false);
    for (const invalid of [
      { x: 41 }, { y: 21 }, { x: 42, y: 19 }, { dir: "south" }, { y: 20.5 },
      { floorId: "ground" }, { layoutRevision: "4" }, { layoutRevision: 5 }, { layoutRevision: 3 },
      { layoutRevision: null }, { floorId: 2 },
    ]) expect(validStep(floor, 4, from, { ...here, ...invalid } as MovePayload)).toBe(false);
  });
});
