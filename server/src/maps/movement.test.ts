import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, type MovePayload, type TilePos } from "@pixeloffice/shared";
import { canCommitStep, validStep } from "./movement";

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

describe("ordinary walking destinations", () => {
  const groundFloorId = "entry";
  const from = { x: 2, y: 1 };
  const target = { x: 3, y: 1, dir: "right", moving: true } as const;
  const room = (players: Array<[string, TilePos & { floorId?: string }]>) =>
    ({ players: new Map(players), groundFloorId, mover: "self" });

  it("checks only another occupant on the destination floor, respecting the legacy floor fallback", () => {
    expect(canCommitStep("entry", from, target, room([["peer", { ...target, floorId: "entry" }]]))).toBe(false);
    expect(canCommitStep("entry", from, target, room([["npc", target]]))).toBe(false);
    expect(canCommitStep("annex", from, target, room([["npc", target]]))).toBe(true);
    expect(canCommitStep("entry", from, target, room([["peer", { ...target, floorId: "other" }]]))).toBe(true);
    expect(canCommitStep("entry", from, target, room([["self", target], ["peer", from]]))).toBe(true);
  });

  it("allows idle/facing on an existing overlap and an explicit step away, never a displaced idle", () => {
    const occupied = room([["self", from], ["npc", from]]);
    expect(canCommitStep("entry", from, { ...target, ...from, moving: false }, occupied)).toBe(true);
    expect(canCommitStep("entry", from, target, occupied)).toBe(true);
    for (const moving of [false, undefined, "true", 1]) {
      expect(canCommitStep("entry", from, { ...target, moving } as MovePayload, occupied)).toBe(false);
    }
  });
});
