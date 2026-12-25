import { expect, it } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { PreviewWalk } from "./preview";

it("moves only a private marker, including both directions through a lift", () => {
  const plan = structuredClone(buildDefaultBuilding());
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
  const plan = structuredClone(buildDefaultBuilding());
  const f = plan.floors[0];
  f.portals[0].toFloorId = "missing";
  f.solid[f.spawn.y][f.spawn.x + 1] = true;
  const probe = new PreviewWalk(plan, f);
  expect(probe.step(0, -1)).toBe(false);
  expect(probe.step(1, 0)).toBe(false);
  expect(probe.point).toEqual(f.spawn);
});

it("announces every usable adjacent exit, custom labels and the actual renamed destination", () => {
  const plan = structuredClone(buildDefaultBuilding());
  const [ground, first, second] = plan.floors;
  first.name = "Library";
  second.name = "Roof garden";
  const { x, y } = ground.spawn;
  const lift = ground.portals[0];
  lift.label = "Elevator ↑ Old floor";
  ground.portals.push({
    x: x + 1, y, toX: second.spawn.x, toY: second.spawn.y,
    toFloorId: second.id, kind: "stairs", label: "Stairs by design",
  }, { ...lift, x: x - 1, y: y - 1, label: "Diagonal" });
  const probe = new PreviewWalk(plan, ground);
  expect(probe.guidance("start")).toBe(
    "Up · elevator to Library\nRight · stairs to Roof garden (“Stairs by design”)",
  );
  expect(probe.step(1, 1)).toBe(false);
  expect(probe.guidance("blocked")).toContain("Choose a clear neighboring tile.");
  expect(probe.guidance("blocked")).toContain("Up · elevator to Library");
  expect(probe.point).toEqual(ground.spawn);
  expect(probe.step(1, 0)).toBe(true);
  expect(probe.guidance("arrival")).toContain("Arrived on Roof garden.");
  expect(probe.guidance("arrival")).not.toContain("Stairs by design");
  expect(probe.floor).toBe(second);
  expect(probe.point).toEqual(second.spawn);
});

it("does not advertise a missing, blocked or looping landing as a way across", () => {
  const plan = structuredClone(buildDefaultBuilding());
  const [from, target] = plan.floors;
  const lift = from.portals[0];
  const probe = new PreviewWalk(plan, from);
  const check = () => {
    expect(probe.guidance("start")).not.toContain("Up");
    expect(probe.step(0, -1)).toBe(false);
    expect(probe.point).toEqual(from.spawn);
  };
  target.solid[lift.toY][lift.toX] = true;
  check();
  lift.toX = target.portals[0].x;
  lift.toY = target.portals[0].y;
  check();
  lift.toFloorId = "missing";
  check();
});
