import { describe, expect, it, vi } from "vitest";
import { POOL_AI_SESSION_ID, type GamePlayer, type PoolShotInput, type PoolState } from "@pixeloffice/shared";
import { OfficePoolGames, type PoolStation, type PoolUpdate } from "./pool-matches";
import { FairPoolOpponent, type PoolOpponent } from "./pool-opponent";
import { manual } from "./manual-queue.fixture";

const west: PoolStation = { type: "pool", id: "west" };
const east: PoolStation = { type: "pool", id: "east" };
const player = (sessionId: string): GamePlayer => ({ sessionId, name: sessionId, avatarId: "ruby" });
const shot = { angleRad: Math.PI / 2, power: 0.04 };
const now = 42000;

function fixture() {
  type Job = { seed: number; fire: () => void; clear: ReturnType<typeof vi.fn> };
  const jobs: Job[] = [];
  const updates: PoolUpdate[] = [];
  const opponent: PoolOpponent = {
    plan(_state, seed, _wait, play) {
      // Deliberately allow a completed or canceled job to deliver a late result.
      const job = { seed, fire: () => play(shot), clear: vi.fn() };
      jobs.push(job);
      return job;
    },
  };
  const office = new OfficePoolGames(opponent);
  const open = () => office.create(() => { throw Error("unexpected timer"); }, event => {
    updates.push(structuredClone(event));
  });
  const matches = open();
  const game = (id: string) => [...matches.occupied()].find(g => g.id === id)!;
  const hit = (sid: string, id: string, input: PoolShotInput = shot) =>
    matches.input(sid, { gameId: id, turnId: game(id).turnId, input }, now);
  const solo = (table: PoolStation, sid: string) => {
    matches.join(table, player(sid), { mode: "ai" }, now);
    hit(sid, table.id);
    expect((game(table.id).state as PoolState).currentTurn).toBe(POOL_AI_SESSION_ID);
    return jobs.at(-1)!;
  };
  return { office, matches, open, updates, jobs, game, hit, solo };
}

describe("independent pool matches", () => {
  it("reports accepted commands independently of which seats a transition retains", () => {
    const { matches, game, hit } = fixture();
    const playAgain = () => matches.input("b", { gameId: west.id, input: { rematch: true } }, now);
    matches.join(west, player("a"), {}, now);
    matches.join(west, player("b"), {}, now);
    expect(playAgain()).toBeUndefined();
    expect(hit("b", west.id)).toBeUndefined();
    expect(hit("a", west.id)).toBe("accepted");
    game(west.id).status = "gameover";
    expect(playAgain()).toBe("accepted");
    expect(playAgain()).toBeUndefined();
    expect(matches.leave("a", west.id)).toBe("accepted");
    expect(matches.leave("a", west.id)).toBeUndefined();
  });

  it("resolves only the real starter alias and allocates no record on rejected requests", () => {
    const { office, matches, updates } = fixture();
    expect(office.starter("lounge:pool")).toEqual({ id: "lounge:pool", type: "pool" });
    for (const id of ["pool", "lounge:ping-pong", "east", "west"]) {
      expect(office.starter(id)).toBeUndefined();
      matches.leave("a", id);
      matches.input("a", { gameId: id, input: shot }, now);
    }
    expect(matches.join(west, player("a"), { turnId: 1 }, now)).toBe("ignored");
    expect(matches.join(east, player(POOL_AI_SESSION_ID), {}, now)).toBe("ignored");
    expect(matches.join(east, player("a"), { mode: "other" as "ai" }, now)).toBe("ignored");
    expect([...matches.occupied()]).toEqual([]);
    expect(updates).toEqual([]);
  });

  it("separates the two pairs, rejects cross-table controls and keeps only resting positions", () => {
    const { matches, game, hit, updates } = fixture();
    for (const [id, p, q] of [[west, "a", "b"], [east, "c", "d"]] as const) {
      matches.join(id, player(p), {}, now);
      expect(game(id.id).status).toBe("waiting");
      matches.join(id, player(q), {}, now);
      expect(game(id.id).status).toBe("playing");
    }
    const second = structuredClone(game(east.id));
    expect(matches.join(east, player("a"), {}, now)).toBe("ignored");
    expect(matches.join(west, player("watcher"), {}, now)).toBe("full");
    expect(matches.seat("watcher")).toBeUndefined();
    hit("a", east.id);
    hit("d", east.id);
    matches.leave("c", west.id);
    expect(updates).toHaveLength(4);
    hit("a", west.id);
    expect(updates).toHaveLength(5);
    const frame = updates.at(-1)!.game;
    expect(frame.id).toBe(west.id);
    expect((frame.state as PoolState).trajectory!.length).toBeGreaterThan(1);
    expect(game(west.id).state).not.toHaveProperty("trajectory");
    expect(game(west.id).state).toMatchObject({ currentTurn: "b" });
    expect(game(east.id)).toEqual(second);
    matches.leave("a", west.id);
    expect(game(west.id)).toMatchObject({ status: "gameover", winnerSessionId: "b" });
    expect(updates.at(-1)!.unlock).toEqual(["a"]);
    expect(matches.seat("a")).toBeUndefined();
    expect(matches.seat("b")).toBe(west.id);
    expect(game(east.id)).toEqual(second);
    matches.leave("b", west.id);
    expect([...matches.occupied()]).toEqual([second]);
    expect(updates.at(-1)).toMatchObject({ game: { id: west.id, status: "idle" }, unlock: ["b"] });
  });

  it("shares one fair queue across two racks and retires only the canceled search", () => {
    const io = manual(), delay = manual();
    const office = new OfficePoolGames(new FairPoolOpponent(io.defer, "medium"));
    const updates: PoolUpdate[] = [];
    const tables = office.create(delay.defer, value => updates.push(value));
    for (const [station, id] of [[west, "a"], [east, "b"]] as const) {
      tables.join(station, player(id), { mode: "ai" }, now);
      tables.input(id, { gameId: station.id, input: shot }, now);
    }
    expect(delay.queued.size).toBe(2);
    expect(io.queued.size).toBe(1);
    io.pop()();
    io.pop()();
    expect(delay.flush()).toBe(2);
    tables.leave("a", west.id);
    updates.length = 0;
    expect(io.flush()).toBeGreaterThan(1);
    expect(updates.map(u => u.game.id)).toEqual([east.id]);
    expect((updates[0].game.state as PoolState).trajectory!.length).toBeGreaterThan(0);
    expect([...tables.occupied()][0].state).not.toHaveProperty("trajectory");
    tables.dispose();
    expect(io.queued.size).toBe(0);
    expect(delay.queued.size).toBe(0);
  });

  it("delivers bot decisions out of order without allowing one table to take another's turn", () => {
    const { matches, game, solo, updates } = fixture();
    const first = solo(west, "a"), second = solo(east, "b");
    const before = structuredClone(game(west.id));
    second.fire();
    expect(game(west.id)).toEqual(before);
    expect(updates.at(-1)!.game.id).toBe(east.id);
    const advanced = structuredClone(game(east.id));
    second.fire();
    expect(game(east.id)).toEqual(advanced);
    matches.leave("b", east.id);
    expect(first.clear).not.toHaveBeenCalled();
    first.fire();
    expect(game(west.id).turnId).not.toBe(before.turnId);
    expect(updates.at(-1)!.game.id).toBe(west.id);
  });

  it("keeps the random sequence stable when another rack runs between bot turns", () => {
    function seeds(interleave: boolean) {
      const { solo, jobs, hit } = fixture();
      const first = solo(west, "a");
      first.fire();
      if (interleave) {
        const other = solo(east, "b");
        expect(other.seed).not.toBe(first.seed);
        other.fire();
      }
      hit("a", west.id);
      const second = jobs.at(-1)!;
      expect(second.seed).not.toBe(first.seed);
      return [first.seed, second.seed];
    }
    expect(seeds(true)).toEqual(seeds(false));
  });

  it("does not let a late result or stale shot affect a new record with the same station and player", () => {
    const { matches, solo, game, updates } = fixture();
    const old = solo(west, "a");
    const token = game(west.id).turnId;
    matches.leave("a", west.id);
    expect(old.clear).toHaveBeenCalledOnce();
    expect(matches.join(west, player("a"), { mode: "ai", turnId: token }, now)).toBe("ignored");
    const fresh = solo(west, "a");
    const current = structuredClone(game(west.id));
    const delivered = updates.length;
    old.fire();
    matches.input("a", { gameId: west.id, turnId: token, input: shot }, now);
    expect(game(west.id)).toEqual(current);
    expect(updates).toHaveLength(delivered);
    expect(fresh.clear).not.toHaveBeenCalled();
    fresh.fire();
    expect(updates).toHaveLength(delivered + 1);
  });

  it("fences a queued result after takeover, then releases the bot on room disposal", () => {
    const { matches, solo, game, updates } = fixture();
    const replaced = solo(west, "a");
    const pending = solo(east, "c");
    matches.join(west, player("b"), {}, now);
    expect(replaced.clear).toHaveBeenCalledOnce();
    const pair = structuredClone(game(west.id));
    replaced.fire();
    expect(game(west.id)).toEqual(pair);
    expect(pending.clear).not.toHaveBeenCalled();
    const count = updates.length;
    matches.dispose();
    matches.dispose();
    expect(pending.clear).toHaveBeenCalledOnce();
    pending.fire();
    expect(matches.join(east, player("a"), {}, now)).toBe("ignored");
    expect([...matches.occupied()]).toEqual([]);
    for (const sid of ["a", "b", "c"]) expect(matches.seat(sid)).toBeUndefined();
    expect(updates).toHaveLength(count);
  });

  it("keeps rooms using the same factory and table ID independent", () => {
    const { matches, open, game, solo } = fixture();
    const other = open();
    const first = solo(west, "a");
    other.join(west, player("c"), {}, now);
    matches.dispose();
    expect(first.clear).toHaveBeenCalledOnce();
    expect(game(west.id)).toBeUndefined();
    expect([...other.occupied()]).toMatchObject([{ id: west.id, status: "waiting", player1: { sessionId: "c" } }]);
  });
});
