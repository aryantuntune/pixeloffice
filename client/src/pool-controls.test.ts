import { expect, it } from "vitest";
import type { PoolState } from "@pixeloffice/shared";
import { PoolControls } from "./pool-controls";

function rack(pocketed: boolean): PoolState {
  return {
    currentTurn: "me", assignedGroups: {}, lastEvent: null, animating: false, ballInHand: true,
    balls: [
      { id: 0, kind: "cue", x: 50, y: 50, vx: 0, vy: 0, pocketed },
      { id: 1, kind: "solid", x: 140, y: 50, vx: 0, vy: 0, pocketed: false },
    ],
  };
}

it("previews and completes the same pull after a scratch without changing the rack", () => {
  const state = rack(true);
  const control = new PoolControls(state);
  const center = { x: 53, y: 50 }, pull = { x: 36, y: 52 };
  control.begin(4, { x: 50, y: 50 });
  control.move(4, center);
  expect(control.candidate).toEqual({ center, issue: null });
  expect(control.end(4, center)).toBeNull();
  expect(control.origin).toEqual(center);
  control.begin(5, center);
  control.move(5, pull);
  const preview = { angleRad: Math.atan2(-2, 17), power: Math.hypot(17, 2) / 100 };
  expect(control.preview).toEqual(preview);
  expect(control.end(6, pull)).toBeNull();
  expect(control.end(5, pull)).toEqual({ ...preview, cueX: 53, cueY: 50 });
  expect(control.end(5, pull)).toBeNull();
  expect(state).toEqual(rack(true));
});

it("offers a live center, ignores taps and cancels release on a collapsed canvas", () => {
  const control = new PoolControls(rack(false));
  const center = { x: 50, y: 50 }, pull = { x: 40, y: 50 };
  control.begin(1, center);
  control.move(1, pull);
  expect(control.end(1, { x: Infinity, y: NaN })).toBeNull();
  expect(control.pointerId).toBeUndefined();
  control.begin(2, center);
  expect(control.end(2, pull)).toEqual({ angleRad: 0, power: 0.1, cueX: 50, cueY: 50 });
  control.reposition();
  control.begin(3, pull);
  expect(control.end(3, pull)).toBeNull();
  expect(control.origin).toBeUndefined();
  control.begin(4, center);
  control.move(4, pull);
  control.cancel();
  expect(control.end(4, pull)).toBeNull();
  expect(control.candidate).toBeUndefined();
  expect(control.origin).toBeUndefined();
});

it("can keep only the most recent legal center while replacing it", () => {
  const state = rack(true);
  const c = new PoolControls(state);
  const place = (x: number) => {
    c.begin(1, { x: 50, y: 50 });
    expect(c.end(1, { x, y: 50 })).toBeNull();
  };
  expect(c.canKeepPosition).toBe(false);
  place(53);
  c.reposition();
  expect(c.canKeepPosition).toBe(true);
  place(140);
  expect(c.candidate?.issue).toBe("ball");
  c.keepPosition();
  expect(c.candidate).toBeUndefined();
  expect(c.origin).toEqual({ x: 53, y: 50 });
  c.reposition();
  place(65);
  expect(c.canKeepPosition).toBe(false);
  c.reposition();
  c.begin(2, { x: 50, y: 50 });
  c.keepPosition();
  expect(c.origin).toBeUndefined();
  c.cancel();
  c.keepPosition();
  expect(c.origin).toEqual({ x: 65, y: 50 });
  expect(state).toEqual(rack(true));
});

it("uses the same placement and shot contracts for a keyboard draft", () => {
  const state = rack(true);
  const control = new PoolControls(state);
  for (const [x, y, issue] of [[140, 50, "ball"], [100, 4, "pocket"], [NaN, 40, "rail"]] as const) {
    control.previewCue({ x, y });
    expect(control.candidate?.issue).toBe(issue);
    expect(control.placeCue()).toBe(false);
    expect(control.shoot()).toBeNull();
  }
  control.previewCue({ x: 53.5, y: 60 });
  expect(control.origin).toBeUndefined();
  expect(control.placeCue()).toBe(true);
  control.aim(90, 50);
  control.move(1, { x: 10, y: 10 });
  expect(control.canShoot).toBe(true);
  expect(control.shoot()).toEqual({ angleRad: Math.PI / 2, power: .5, cueX: 53.5, cueY: 60 });
  expect(control.shoot()).toBeNull();
  expect(state).toEqual(rack(true));
});

it("rejects weak, missing or out-of-range keyboard inputs and cancels the draft on a pull", () => {
  const control = new PoolControls(rack(false));
  for (const [degrees, power] of [[0, 2], [360, 100], [NaN, 50], [0, 101], [0, -1]]) {
    control.aim(0, 50);
    control.aim(degrees, power);
    expect(control.canShoot).toBe(false);
    expect(control.shoot()).toBeNull();
  }
  control.aim(359.5, 100);
  control.begin(1, { x: 50, y: 50 });
  control.aim(90, 90);
  expect(control.canShoot).toBe(false);
  expect(control.end(1, { x: 30, y: 50 })).toEqual({ angleRad: 0, power: .2, cueX: 50, cueY: 50 });
});
