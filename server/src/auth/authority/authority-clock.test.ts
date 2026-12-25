import { describe, expect, it } from "vitest";
import { authorityClock } from "./authority-clock";

describe("guarded process-local authority time", () => {
  it("anchors effective UTC to elapsed monotonic time without losing forward wall jumps", () => {
    let wall = 1000, mono = 0;
    const clock = authorityClock(() => wall, () => mono);
    expect(clock()).toEqual({ wall: 1000, mono: 0 });
    mono = 1500;
    expect(clock()).toEqual({ wall: 2500, mono: 1500 });
    wall = 5000;
    mono = 1600;
    expect(clock()).toEqual({ wall: 5000, mono: 1600 });
    mono = 1700;
    expect(clock()).toEqual({ wall: 5100, mono: 1700 });
    wall = 4999;
    expect(clock()).toEqual({ wall: Infinity, mono: Infinity });
    wall = 6000;
    expect(clock()).toEqual({ wall: Infinity, mono: Infinity });
  });

  it("never revives an invalid or overflowing effective authority time", () => {
    let mono = 0;
    const clock = authorityClock(() => Number.MAX_SAFE_INTEGER - 1, () => mono);
    expect(clock().wall).toBe(Number.MAX_SAFE_INTEGER - 1);
    mono = 2;
    expect(clock()).toEqual({ wall: Infinity, mono: Infinity });
    mono = 0;
    expect(clock()).toEqual({ wall: Infinity, mono: Infinity });
    expect(authorityClock(() => { throw Error("invalid clock"); })()).toEqual({ wall: Infinity, mono: Infinity });
  });
});
