import { describe, expect, it, vi } from "vitest";
import { POOL_AI_SESSION_ID as bot, type PoolShotInput } from "@pixeloffice/shared";
import { pickShot, searchShots } from "./pool-ai";
import { FairPoolOpponent, poolDifficulty, type Defer } from "./pool-opponent";
import { applyShot, evaluateShot } from "./pool-physics";
import { freshPoolState } from "./pool-setup";
import { makePrng } from "./prng";

function manual() {
  const queued = new Set<() => void>();
  const defer: Defer = run => {
    queued.add(run);
    return { clear: () => queued.delete(run) };
  };
  function pop() {
    const next = queued.values().next().value;
    if (!next) throw new Error("No pending callback");
    queued.delete(next);
    return next;
  }
  function flush() {
    let ticks = 0;
    while (queued.size) {
      if (++ticks > 500) throw new Error("A job kept an idle clock alive");
      pop()();
    }
    return ticks;
  }
  return { queued, defer, pop, flush };
}

function setup() {
  const io = manual(), delay = manual();
  const opponent = new FairPoolOpponent(io.defer, "medium");
  const state = freshPoolState(bot);
  const play = vi.fn<(shot: PoolShotInput) => void>();
  function submit(seed = 71) { return opponent.plan(state, seed, delay.defer, play); }
  return { io, delay, state, opponent, play, submit };
}

describe("budgeted pool decisions", () => {
  it("keeps the same physics outcome without generating throwaway frames", () => {
    const { balls } = freshPoolState(bot);
    const before = structuredClone(balls);
    for (const [angle, power] of [[0, 1], [Math.PI / 2, .04], [Math.PI / 4, .85], [-.33, 0]]) {
      const shot = applyShot(balls, angle, power);
      const decision = evaluateShot(balls, angle, power);
      expect(shot.trajectory.length).toBeGreaterThan(0);
      expect(decision).toEqual({ ...shot, trajectory: [] });
    }
    expect(balls).toEqual(before);
  });

  it("yields once per candidate without drawing extra randomness", () => {
    const state = freshPoolState(bot);
    const random = vi.fn(makePrng(7));
    const search = searchShots(state, bot, "medium", random);
    const expected = pickShot(state, bot, "medium", makePrng(7));
    let count = 0;
    for (;;) {
      const step = search.next();
      if (step.done) {
        expect(step.value).toEqual(expected);
        break;
      }
      count++;
      expect(random).not.toHaveBeenCalled();
    }
    expect(count).toBe(14 * 3);
    expect(random).toHaveBeenCalledOnce();
    expect(poolDifficulty("HARD")).toBe("hard");
    expect(poolDifficulty("easy")).toBe("easy");
    expect(poolDifficulty("other")).toBe("medium");
    expect(poolDifficulty(undefined)).toBe("medium");
  });

  it("keeps the think delay when computation finishes early and spreads simultaneous completions", () => {
    const { submit, delay, io, play } = setup();
    submit();
    submit();
    expect(io.queued.size).toBe(1);
    expect(io.flush()).toBe(86);
    expect(play).not.toHaveBeenCalled();
    const tick = delay.pop();
    tick();
    tick();
    delay.flush();
    expect(play).not.toHaveBeenCalled();
    expect(io.queued.size).toBe(1);
    io.pop()();
    expect(play).toHaveBeenCalledOnce();
    io.pop()();
    expect(play).toHaveBeenCalledTimes(2);
    tick();
    expect(io.queued.size).toBe(0);
  });

  it("interleaves active rooms after a slow turn and delivers independent seeded choices", () => {
    const { state, submit, io, delay, play } = setup();
    const early = pickShot(state, bot, "medium", makePrng(71));
    const late = pickShot(state, bot, "medium", makePrng(72));
    submit(71);
    io.pop()();
    submit(72);
    delay.flush();
    // First job has one candidate in hand and one pending before job two.
    for (let i = 0; i < 82; i++) io.pop()();
    expect(play).not.toHaveBeenCalled();
    io.pop()();
    expect(play.mock.calls).toEqual([[early]]);
    expect(io.flush()).toBe(2);
    expect(play.mock.calls).toEqual([[early], [late]]);
    expect(io.queued.size).toBe(0);
  });

  it.each(["initial", "timer", "search", "both"])("cancels from the %s boundary and ignores stale wakes", boundary => {
    const { submit, io, delay, play } = setup();
    const plan = submit();
    const timer = delay.pop();
    if (boundary === "timer") {
      io.pop()();
      timer();
    }
    if (boundary === "search" || boundary === "both") io.flush();
    if (boundary === "both") timer();
    const old = io.queued.size ? io.pop() : undefined;
    plan.clear();
    plan.clear();
    expect(io.queued.size).toBe(0);
    submit();
    const wake = [...io.queued][0];
    timer();
    old?.();
    expect(play).not.toHaveBeenCalled();
    expect([...io.queued]).toEqual([wake]);
    delay.flush();
    expect(io.flush()).toBe(43);
    expect(play).toHaveBeenCalledOnce();
  });

  it("removes canceled work immediately and stops the final pending wake", () => {
    const { submit, io, delay } = setup();
    const a = submit(), b = submit();
    io.pop()();
    a.clear();
    expect(delay.queued.size).toBe(1);
    expect(io.queued.size).toBe(1);
    b.clear();
    expect(delay.queued.size).toBe(0);
    expect(io.queued.size).toBe(0);
  });
});
