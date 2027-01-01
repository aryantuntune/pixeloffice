import { describe, expect, it, vi } from "vitest";
import {
  POOL_AI_SESSION_ID, POOL_BALL_R, POOL_POCKETS, POOL_TABLE_H, POOL_TABLE_W,
  cuePlacementIssue, defaultCuePosition, type PoolBall, type PoolState,
} from "@pixeloffice/shared";
import { OfficePoolGames, type PoolUpdate } from "./pool-matches";
import { FairPoolOpponent } from "./pool-opponent";
import { manual } from "./manual-queue.fixture";
import { rackBalls } from "./pool-setup";
import { pickShot } from "./pool-ai";
import { applyShot } from "./pool-physics";
import { makePrng } from "./prng";

const head = { x: 50, y: 50 };
const scratch = { angleRad: -3 * Math.PI / 4, power: 0.2 };
const miss = { angleRad: Math.PI / 2, power: 0.04 };
const r = POOL_BALL_R;

describe("cue geometry on a resting rack", () => {
  it("allows rail tangency but rejects crossing any rail and non-finite centers", () => {
    for (const x of [r, POOL_TABLE_W - r]) {
      expect(cuePlacementIssue({ x, y: 50 }, [])).toBeNull();
      expect(cuePlacementIssue({ x: x + Math.sign(x - 100) * 1e-6, y: 50 }, [])).toBe("rail");
    }
    for (const y of [r, POOL_TABLE_H - r]) {
      expect(cuePlacementIssue({ x: 50, y }, [])).toBeNull();
      expect(cuePlacementIssue({ x: 50, y: y + Math.sign(y - 50) * 1e-6 }, [])).toBe("rail");
    }
    expect(cuePlacementIssue({ x: NaN, y: 50 }, [])).toBeTruthy();
    expect(cuePlacementIssue({ x: 50, y: Infinity }, [])).toBeTruthy();
  });

  it.each(POOL_POCKETS)("rejects capture-circle equality and the interior around ($x,$y)", ({ x, y }) => {
    const inward = x === POOL_TABLE_W ? -1 : 1;
    const center = { x: x + 3 * inward, y: y + (y ? -4 : 4) };
    expect(cuePlacementIssue(center, [])).toBe("pocket");
    expect(cuePlacementIssue({ ...center, x: center.x - inward * 0.1 }, [])).toBe("pocket");
    expect(cuePlacementIssue({ ...center, x: center.x + inward * 0.1 }, [])).toBeNull();
  });

  it("accepts exact object tangency on either side, ignores the cue and sunk objects", () => {
    const balls = rackBalls();
    for (const sign of [-1, 1]) {
      const point = { x: 140 + sign * 2 * r, y: 50 };
      expect(cuePlacementIssue(point, balls.slice(0, 2))).toBeNull();
      expect(cuePlacementIssue({ ...point, x: point.x - sign * 1e-6 }, balls)).toBe("ball");
    }
    expect(cuePlacementIssue(head, balls)).toBeNull();
    balls[1].pocketed = true;
    expect(cuePlacementIssue({ x: 140, y: 50 }, balls.slice(0, 2))).toBeNull();
  });

  it("chooses a legal fallback independently of rack order and reports exhaustion", () => {
    const balls = rackBalls();
    balls[0].pocketed = true;
    expect(defaultCuePosition(balls)).toEqual(head);
    // Progressively occupy each selected center, including the head spot.
    for (let i = 0; i < 15; i++) {
      const next = defaultCuePosition(balls)!;
      expect(cuePlacementIssue(next, balls)).toBeNull();
      Object.assign(balls[i + 1], next);
    }
    const next = defaultCuePosition(balls)!;
    expect(cuePlacementIssue(next, balls)).toBeNull();
    expect(defaultCuePosition([...balls].reverse())).toEqual(next);
    const blocked: PoolBall[] = [balls[0]];
    for (let x = r; x <= POOL_TABLE_W; x += 4) {
      for (let y = r; y <= POOL_TABLE_H; y += 4) blocked.push({ ...balls[1], id: blocked.length, x, y });
    }
    expect(defaultCuePosition(blocked)).toBeNull();
  });
});

function fixture(solo = false) {
  const io = manual(), delay = manual();
  const bot = new FairPoolOpponent(io.defer, "medium");
  const plan = vi.spyOn(bot, "plan");
  const updates: PoolUpdate[] = [];
  const matches = new OfficePoolGames(bot).create(delay.defer, update => updates.push(structuredClone(update)));
  const table = { id: "test", type: "pool" } as const;
  for (const id of solo ? ["a"] : ["a", "b"]) {
    matches.join(table, { name: id, sessionId: id, avatarId: "ruby" }, { mode: solo ? "ai" : "group" }, 1);
  }
  const [game] = matches.occupied();
  const state = () => game.state as PoolState;
  const replay = () => (updates.at(-1)!.game.state as PoolState).trajectory!;
  function hit(who: string, input: unknown, turnId = game.turnId) {
    return matches.input(who, { gameId: table.id, turnId, input }, 2);
  }
  return { hit, game, state, updates, plan, io, delay, replay, matches };
}

describe("pool shot admission", () => {
  it("rejects malformed and illegal placements before publishing or scheduling any change", () => {
    const f = fixture();
    f.hit("a", scratch);
    expect(f.state().lastEvent?.scratch).toBe(true);
    const saved = structuredClone(f.game), prior = f.state();
    f.updates.length = 0;
    for (const fields of [
      { cueX: 42 }, { cueY: 15 }, { cueX: undefined, cueY: undefined }, { cueX: null, cueY: null },
      { cueX: 50, cueY: NaN }, { cueX: -Infinity, cueY: 50 }, { cueX: 50, cueY: "10" },
      { cueX: 140, cueY: 50 }, { cueX: 100, cueY: 2.6 }, { cueX: 199, cueY: 50 },
    ]) {
      expect(f.hit("b", { ...miss, ...fields })).toBe("invalid-placement");
      expect(f.game).toEqual(saved);
      expect(f.state()).toBe(prior);
    }
    expect(f.updates).toEqual([]);
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.hit("b", { ...miss, cueX: null }, saved.turnId! - 1)).toBeUndefined();
    f.hit("b", { ...miss, cueX: 62, cueY: 30 });
    expect(f.replay()[0][0]).toMatchObject({ x: 62, y: 30, pocketed: false });
    expect(f.updates).toHaveLength(1);
  });

  it("ignores stale coordinates in ordinary play and retains a legal live cue on omission", () => {
    const f = fixture();
    f.hit("a", { ...miss, cueX: 140, cueY: 50 });
    expect(f.replay()[0][0]).toMatchObject(head);
    const { x, y, pocketed } = f.state().balls[0];
    expect(pocketed).toBe(false);
    expect(f.state().ballInHand).toBe(true);
    expect(y).not.toBe(head.y);
    f.matches.input("b", { gameId: f.game.id, input: miss }, 3);
    expect(f.replay()[0][0]).toMatchObject({ x, y });
  });

  it("cannot queue a bot or spend a solo turn with an invalid center", () => {
    const f = fixture(true);
    f.state().ballInHand = true;
    const before = structuredClone(f.game);
    expect(f.hit("a", { ...miss, cueX: 140, cueY: 50 })).toBe("invalid-placement");
    expect(f.game).toEqual(before);
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.delay.queued.size + f.io.queued.size).toBe(0);
  });

  it("does not schedule a bot if a synthetic oversized rack blocks every fallback", () => {
    const f = fixture(true);
    const balls = f.state().balls;
    const cue = balls[0];
    Object.assign(cue, { x: 20, y: 20, pocketed: true });
    for (let i = 0; i < 25; i++) {
      const center = defaultCuePosition(balls)!;
      balls.push({ ...balls[1], id: balls.length, ...center });
    }
    cue.pocketed = false;
    f.hit("a", scratch);
    expect(f.state().lastEvent?.scratch).toBe(true);
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.delay.queued.size + f.io.queued.size).toBe(0);
  });

  it("uses a free head spot for a legacy scratch, falling back if occupied", () => {
    for (const blocked of [false, true]) {
      const f = fixture();
      f.hit("a", scratch);
      const balls = f.state().balls;
      if (blocked) Object.assign(balls[1], head);
      f.hit("b", miss);
      const [cue, object] = f.replay()[0];
      expect(cue.pocketed).toBe(false);
      expect(cuePlacementIssue(cue, balls)).toBeNull();
      expect(cue.x === head.x && cue.y === head.y).toBe(!blocked);
      expect(object).toMatchObject({ x: balls[1].x, y: balls[1].y });
    }
  });

  it("plans and plays from the same free center after a real scratch with an occupied head spot", () => {
    const f = fixture(true);
    Object.assign(f.state().balls[0], { x: 35, y: 35 });
    Object.assign(f.state().balls[1], head);
    f.hit("a", scratch);
    const saved = structuredClone(f.state());
    expect(saved.lastEvent?.scratch).toBe(true);
    expect(saved.balls[0].pocketed).toBe(true);
    expect(f.plan).toHaveBeenCalledTimes(1);
    const [prepared, seed] = f.plan.mock.calls[0];
    expect(prepared.balls[0].pocketed).toBe(false);
    expect(cuePlacementIssue(prepared.balls[0], saved.balls)).toBeNull();
    expect({ ...prepared, balls: [saved.balls[0], ...prepared.balls.slice(1)] }).toEqual(saved);
    const best = pickShot(prepared, POOL_AI_SESSION_ID, "medium", makePrng(seed));
    const expected = applyShot(prepared.balls, best.angleRad, best.power);
    f.hit("a", { ...miss, cueX: 123 }); // must not interrupt the queued turn
    expect(f.io.flush()).toBeGreaterThan(1);
    expect(f.state()).toEqual(saved);
    f.delay.pop()();
    f.io.pop()();
    expect(f.replay()).toEqual(expected.trajectory);
    expect(f.state().balls).toEqual(expected.balls);
    f.matches.dispose();
  });
});
