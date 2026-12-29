// ---------------------------------------------------------------------------
// Pool TABLE lifecycle tests (framework-free): two-human seating, solo-vs-AI,
// rematch reset, and leave/normalize so the table is never left locked.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import {
  POOL_AI_SESSION_ID, POOL_BALL_R, POOL_TABLE_H, POOL_TABLE_W, cuePlacementIssue,
  type ActiveGame, type GamePlayer, type PoolState,
} from "@pixeloffice/shared";
import { rackBalls } from "./pool-setup";
import { joinPool, leavePool, rematchPool } from "./pool-table";

const A: GamePlayer = { sessionId: "alice", name: "Alice", avatarId: "a" };
const B: GamePlayer = { sessionId: "bob", name: "Bob", avatarId: "b" };
const C: GamePlayer = { sessionId: "carol", name: "Carol", avatarId: "c" };

function freshTable(): ActiveGame {
  return {
    id: "lounge:pool",
    type: "pool",
    player1: null,
    player2: null,
    score1: 0,
    score2: 0,
    winnerSessionId: null,
    state: null,
    status: "idle",
  };
}

describe("opening rack", () => {
  it("starts all sixteen balls at rest, in bounds and clear of pockets and one another", () => {
    const balls = rackBalls().sort((a, b) => a.id - b.id);
    expect(balls).toHaveLength(16);
    expect(balls[0]).toMatchObject({ x: POOL_TABLE_W / 4, y: POOL_TABLE_H / 2 });
    for (const [id, ball] of balls.entries()) {
      const kind = id === 0 ? "cue" : id === 8 ? "eight" : id < 8 ? "solid" : "stripe";
      expect(ball).toMatchObject({ id, kind, vx: 0, vy: 0, pocketed: false });
      expect(cuePlacementIssue(ball, [])).toBeNull();
      for (const other of balls.slice(id + 1)) {
        expect(Math.hypot(ball.x - other.x, ball.y - other.y)).toBeGreaterThanOrEqual(POOL_BALL_R * 2);
      }
    }
  });

  it("centers the eight and puts a solid and a stripe at the two rear corners", () => {
    const objects = rackBalls().filter(ball => ball.id !== 0);
    // Reconstruct the triangle from its coordinates, independent of delivery order.
    const xs = [...new Set(objects.map(ball => ball.x))].sort((a, b) => a - b);
    const rows = xs.map(x => objects.filter(ball => ball.x === x).sort((a, b) => a.y - b.y));
    expect(rows.map(row => row.length)).toEqual([1, 2, 3, 4, 5]);
    const gap = POOL_BALL_R * 2.02;
    for (const [i, row] of rows.entries()) {
      expect(xs[i]).toBeCloseTo(POOL_TABLE_W * 0.7 + i * Math.sqrt(3) / 2 * gap);
      for (const [j, ball] of row.entries()) {
        expect(ball.y).toBeCloseTo(POOL_TABLE_H / 2 + (j - i / 2) * gap);
      }
    }
    const rear = rows[4];
    expect({ center: rows[2][1].id, corners: [rear[0].kind, rear[4].kind].sort() })
      .toEqual({ center: 8, corners: ["solid", "stripe"] });
  });
});

describe("two-human seating", () => {
  it("first human takes seat 1 (group, waiting); second human takes seat 2 (playing)", () => {
    const g = freshTable();
    const r1 = joinPool(g, A, undefined);
    expect(g.player1?.sessionId).toBe("alice");
    expect(g.vsAi).toBe(false);
    expect(g.status).toBe("waiting");
    expect(r1.lock).toEqual(["alice"]);

    const r2 = joinPool(g, B, undefined);
    expect(g.player2?.sessionId).toBe("bob");
    expect(g.status).toBe("playing");
    expect(r2.lock).toEqual(["bob"]);
    // A fresh rack with player1 (alice) to break.
    const st = g.state as PoolState;
    expect(st.currentTurn).toBe("alice");
    expect(st.balls).toEqual(rackBalls());
  });

  it("a third human becomes a spectator (no seat)", () => {
    const g = freshTable();
    joinPool(g, A, undefined);
    joinPool(g, B, undefined);
    const r3 = joinPool(g, C, undefined);
    expect(r3.spectator).toBe("carol");
    expect(r3.broadcast).toBe(false);
    expect(g.player1?.sessionId).toBe("alice");
    expect(g.player2?.sessionId).toBe("bob");
  });

  it("re-joining when already seated is a no-op (idempotent)", () => {
    const g = freshTable();
    joinPool(g, A, undefined);
    joinPool(g, B, undefined);
    const again = joinPool(g, A, undefined);
    expect(again.broadcast).toBe(false);
    expect(again.lock).toEqual([]);
    expect(g.player1?.sessionId).toBe("alice");
  });

  it("a human is never stuck as spectator behind the AI: takes over the bot seat", () => {
    const g = freshTable();
    joinPool(g, A, "ai");
    expect(g.vsAi).toBe(true);
    expect(g.player2?.sessionId).toBe(POOL_AI_SESSION_ID);
    // Bob walks up and joins: he takes over the AI seat, two-human game starts.
    const rb = joinPool(g, B, undefined);
    expect(g.vsAi).toBe(false);
    expect(g.player2?.sessionId).toBe("bob");
    expect(g.status).toBe("playing");
    expect(rb.lock).toEqual(["bob"]);
    expect((g.state as PoolState).balls).toEqual(rackBalls());
  });
});

describe("solo vs AI", () => {
  it("'ai' mode seats the bot and starts immediately, player1 breaks", () => {
    const g = freshTable();
    joinPool(g, A, "ai");
    expect(g.vsAi).toBe(true);
    expect(g.status).toBe("playing");
    const st = g.state as PoolState;
    expect(st.currentTurn).toBe("alice");
    expect(st.balls).toEqual(rackBalls());
  });
});

describe("rematch / not locked after game over", () => {
  it("a seated human can rematch a finished two-human game (same seats, re-break)", () => {
    const g = freshTable();
    joinPool(g, A, undefined);
    joinPool(g, B, undefined);
    // Simulate a finished game.
    g.status = "gameover";
    g.winnerSessionId = "bob";
    const previous = g.state as PoolState;
    previous.currentTurn = "bob";
    previous.balls.find(b => b.id === 8)!.pocketed = true;

    const r = rematchPool(g, "bob");
    expect(r.broadcast).toBe(true);
    expect(g.status).toBe("playing");
    expect(g.winnerSessionId).toBeNull();
    expect(g.player1?.sessionId).toBe("alice");
    expect(g.player2?.sessionId).toBe("bob");
    const st = g.state as PoolState;
    expect(st.currentTurn).toBe("alice"); // player1 re-breaks
    expect(st.balls).toEqual(rackBalls());
    expect(r.lock.sort()).toEqual(["alice", "bob"]);
  });

  it("rematch works for a solo vs-AI game and only locks the human", () => {
    const g = freshTable();
    joinPool(g, A, "ai");
    g.status = "gameover";
    g.winnerSessionId = POOL_AI_SESSION_ID;
    (g.state as PoolState).balls.find(b => b.id === 8)!.pocketed = true;

    const r = rematchPool(g, "alice");
    expect(r.broadcast).toBe(true);
    expect(g.status).toBe("playing");
    expect(g.vsAi).toBe(true);
    expect(r.lock).toEqual(["alice"]); // AI seat is synthetic, not locked
    expect((g.state as PoolState).balls).toEqual(rackBalls());
  });

  it("rematch is rejected from a spectator or before game over", () => {
    const g = freshTable();
    joinPool(g, A, undefined);
    joinPool(g, B, undefined);
    // Still playing -> rejected.
    expect(rematchPool(g, "alice").broadcast).toBe(false);
    // Over, but requester is not seated -> rejected.
    g.status = "gameover";
    expect(rematchPool(g, "carol").broadcast).toBe(false);
    expect(g.status).toBe("gameover");
  });
});

describe("leave / normalize — table never left locked", () => {
  it("solo vs-AI: the lone human leaving resets the table to idle", () => {
    const g = freshTable();
    joinPool(g, A, "ai");
    const r = leavePool(g, "alice");
    expect(r.unlock).toEqual(["alice"]);
    expect(g.status).toBe("idle");
    expect(g.player1).toBeNull();
    expect(g.player2).toBeNull();
    expect(g.vsAi).toBe(false);
    expect(g.state).toBeNull();
  });

  it("two humans mid-game: the leaver forfeits, the other wins", () => {
    const g = freshTable();
    joinPool(g, A, undefined);
    joinPool(g, B, undefined);
    const r = leavePool(g, "alice");
    expect(r.unlock).toEqual(["alice"]);
    expect(g.status).toBe("gameover");
    expect(g.winnerSessionId).toBe("bob");
  });

  it("AFTER a vs-AI game over, the human leaving does NOT leave the AI stuck in seat 2", () => {
    // This reproduces the original "stuck after a game / 2 players can't join" bug.
    const g = freshTable();
    joinPool(g, A, "ai");
    g.status = "gameover";
    g.winnerSessionId = POOL_AI_SESSION_ID;

    leavePool(g, "alice");
    // The AI seat must be cleared and the table freed (idle) so anyone can start.
    expect(g.player1).toBeNull();
    expect(g.player2).toBeNull();
    expect(g.vsAi).toBe(false);
    expect(g.status).toBe("idle");

    // Two fresh humans can now both seat themselves.
    joinPool(g, B, undefined);
    joinPool(g, C, undefined);
    expect(g.player1?.sessionId).toBe("bob");
    expect(g.player2?.sessionId).toBe("carol");
    expect(g.status).toBe("playing");
  });

  it("leaving after gameover with a remaining human keeps a lone seat waiting (re-join works)", () => {
    const g = freshTable();
    joinPool(g, A, undefined);
    joinPool(g, B, undefined);
    g.status = "gameover";
    g.winnerSessionId = "bob";

    // Alice leaves; Bob remains -> waiting, promoted to seat 1.
    leavePool(g, "alice");
    expect(g.status).toBe("waiting");
    expect(g.player1?.sessionId).toBe("bob");
    expect(g.player2).toBeNull();
    expect(g.winnerSessionId).toBeNull();

    // A new human can take seat 2 and start fresh.
    const r = joinPool(g, C, undefined);
    expect(g.player2?.sessionId).toBe("carol");
    expect(g.status).toBe("playing");
    expect(r.lock).toEqual(["carol"]);
  });

  it("a spectator leaving is a no-op", () => {
    const g = freshTable();
    joinPool(g, A, undefined);
    joinPool(g, B, undefined);
    const r = leavePool(g, "carol");
    expect(r.broadcast).toBe(false);
    expect(g.player1?.sessionId).toBe("alice");
    expect(g.player2?.sessionId).toBe("bob");
  });
});

describe("pool handoffs", () => {
  it.each([A, B])("keeps the result when $name forfeits, then racks once for two people", leaver => {
    const g = freshTable();
    const winner = leaver === A ? B : A;
    joinPool(g, A, "group");
    joinPool(g, B, "group");
    const previous = g.state as PoolState;
    previous.trajectory = [[], []];
    expect(leavePool(g, leaver.sessionId).unlock).toEqual([leaver.sessionId]);
    expect(g).toMatchObject({ status: "gameover", winnerSessionId: winner.sessionId });
    expect(previous.trajectory).toBeUndefined();
    const before = structuredClone(g);
    expect(rematchPool(g, winner.sessionId).broadcast).toBe(false);
    expect(joinPool(g, C, "ai")).toEqual({ lock: [], unlock: [], broadcast: false });
    expect(joinPool(g, winner, "group").broadcast).toBe(false);
    expect(g).toEqual(before);

    expect(joinPool(g, C, "group")).toEqual({ lock: [C.sessionId], unlock: [], broadcast: true });
    expect(g).toMatchObject({
      player1: winner, player2: C, status: "playing", vsAi: false, winnerSessionId: null,
      state: { currentTurn: winner.sessionId, lastEvent: null },
    });
    expect(g.state).not.toBe(previous);
    expect((g.state as PoolState).balls).toEqual(rackBalls());
    const rack = g.state;
    expect(joinPool(g, C, undefined).broadcast).toBe(false);
    expect(g.state).toBe(rack);
  });

  it.each([A, B])("lets the sole winner choose a bot when $name leaves", leaver => {
    const g = freshTable();
    const winner = leaver === A ? B : A;
    joinPool(g, A, "group");
    joinPool(g, B, "group");
    leavePool(g, leaver.sessionId);
    expect(joinPool(g, winner, "ai")).toEqual({ lock: [], unlock: [], broadcast: true });
    expect(g).toMatchObject({
      player1: winner, player2: { sessionId: POOL_AI_SESSION_ID },
      vsAi: true, status: "playing", winnerSessionId: null, state: { currentTurn: winner.sessionId },
    });
    expect(leavePool(g, winner.sessionId).unlock).toEqual([winner.sessionId]);
    expect(g).toMatchObject({ status: "idle", player1: null, player2: null });
  });

  it("switches a waiting host atomically without unlocking or replacing a human", () => {
    const g = freshTable();
    joinPool(g, A, undefined);
    expect(joinPool(g, C, "ai").broadcast).toBe(false);
    expect(joinPool(g, A, "ai")).toEqual({ lock: [], unlock: [], broadcast: true });
    const rack = g.state;
    expect(joinPool(g, A, "ai").broadcast).toBe(false);
    expect(leavePool(g, POOL_AI_SESSION_ID).broadcast).toBe(false);
    expect(g.state).toBe(rack);
    expect(joinPool(g, B, undefined).lock).toEqual([B.sessionId]);
    expect(joinPool(g, A, "ai").broadcast).toBe(false);
    expect(joinPool(g, C, "ai").broadcast).toBe(false);
    expect(g).toMatchObject({ player1: A, player2: B, status: "playing", vsAi: false });
  });

  it("ignores unexpected modes and synthetic players", () => {
    const g = freshTable();
    expect(joinPool(g, A, "unknown" as "ai").broadcast).toBe(false);
    expect(joinPool(g, { ...A, sessionId: POOL_AI_SESSION_ID }, "group").broadcast).toBe(false);
    expect(g).toEqual(freshTable());
  });
});
