import { expect, it } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { PreviewWalk } from "./preview";

it("moves only a private marker, including both directions through a lift", () => {
  const plan = buildDefaultBuilding();
  const [ground, first] = plan.floors;
  const probe = new PreviewWalk(plan, ground);
  expect(probe.step(0, -2)).toBe(false);
  expect(probe.step(-1, -1)).toBe(false);
  expect(probe.step(.5, -.5)).toBe(false);
  expect(probe.point).toEqual(ground.spawn);
  expect(probe.step(0, -1)).toBe(true);
  expect(probe.floor).toBe(first);
  expect(probe.point).toEqual({ x: 19, y: 27 });
  expect(probe.step(1, 0)).toBe(true);
  expect(probe.step(1, 0)).toBe(true);
  expect(probe.floor).toBe(ground);
  expect(probe.point).toEqual({ x: 22, y: 18 });
  expect(plan).toEqual(buildDefaultBuilding());
});

it("cannot cross a wall or a missing lift target", () => {
  const plan = buildDefaultBuilding();
  const f = plan.floors[0];
  f.portals[0].toFloorId = "missing";
  f.solid[f.spawn.y][f.spawn.x + 1] = true;
  const probe = new PreviewWalk(plan, f);
  expect(probe.step(0, -1)).toBe(false);
  expect(probe.step(1, 0)).toBe(false);
  expect(probe.point).toEqual(f.spawn);
});
