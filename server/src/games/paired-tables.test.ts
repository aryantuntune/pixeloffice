import { describe, expect, it } from "vitest";
import {
  PONG_COURT_H, PONG_COURT_W, PONG_WIN_SCORE, type ActiveGame, type GamePlayer, type PongState, type WindowWeaveState,
} from "@pixeloffice/shared";
import { OfficeTableGames, type PairedStation, type PairedTables } from "./paired-tables";

const service = new OfficeTableGames();
const at = (elapsedMs: number, wallMs = elapsedMs) => ({ elapsedMs, wallMs });
const player = (sessionId: string): GamePlayer => ({ sessionId, name: sessionId, avatarId: "ruby" });
const pong: PairedStation = { id: "east", type: "ping-pong" };
const tic: PairedStation = { id: "west", type: "tic-tac-toe" };
const four: PairedStation = { id: "south", type: "connect-four" };
const weave: PairedStation = { id: "window", type: "window-weave" };

function start(tables: PairedTables, station: PairedStation, first = "a", second = "b", now = 1000) {
  tables.join(station, player(first), at(now));
  return tables.join(station, player(second), at(now))!.game;
}
function play(tables: PairedTables, game: ActiveGame, moves: number[]) {
  for (const [i, cell] of moves.entries()) {
    const input = game.type === "tic-tac-toe" ? { cellIndex: cell } : { colIndex: cell };
    const result = tables.input(i % 2 ? "b" : "a", { gameId: game.id, turnId: game.turnId, input });
    expect(result?.update?.game).toBe(game);
  }
}

describe("two-player table lifecycle", () => {
  it("allocates only live records and refuses unknown starter IDs", () => {
    const t = service.create();
    expect(service.starter("__proto__")).toBeUndefined();
    expect(service.starter("lounge:ping-pong")).toEqual({ id: "lounge:ping-pong", type: "ping-pong" });
    expect(t.join(pong, player("AI"), at(0))).toBeNull();
    expect([...t.occupied()]).toEqual([]);
    expect(t.tick(500)).toEqual([]);
    const waiting = t.join(pong, player("a"), at(0))!;
    expect(t.join(pong, player("a"), at(0))).toBeNull();
    expect(t.join(tic, player("a"), at(0))).toBeNull();
    expect(t.join({ ...tic, id: pong.id }, player("b"), at(0))).toBeNull();
    expect(t.leave("a", tic.id)).toBeNull();
    expect(t.leave("b", pong.id)).toBeNull();
    expect(waiting.game.status).toBe("waiting");
    expect(t.playingPong()).toBe(false);
    expect(t.leave("a", pong.id)).toMatchObject({ left: "a", game: { status: "idle" } });
    expect([...t.occupied()]).toEqual([]);
  });

  for (const station of [pong, tic, four, weave]) {
    it.each(["a", "b"])("seats a replacement exactly once at " + station.type + " after %s leaves", leaving => {
      const t = service.create();
      const game = start(t, station);
      const turnId = game.turnId;
      const other = leaving === "a" ? "b" : "a";
      expect(t.join(station, player("c"), at(2000))).toBeNull();
      game.score1 = 4;
      game.score2 = 3;
      const transition = t.leave(leaving, station.id)!;
      expect(transition.game).toMatchObject({
        player1: player(other), player2: null, status: "waiting", state: null, score1: 0, score2: 0,
      });
      expect(t.seat(leaving)).toBeUndefined();
      expect(t.playingPong()).toBe(false);
      expect(t.leave(leaving, station.id)).toBeNull();
      const next = t.join(station, player("c"), at(2200))!;
      expect(next.game).toMatchObject({ player1: player(other), player2: player("c"), status: "playing" });
      expect(next.game.turnId).not.toBe(turnId);
      expect(t.input(other, { gameId: station.id, input: { dir: "up", cellIndex: 1, colIndex: 1 }, turnId })).toBeNull();
      expect(t.join(station, player("c"), at(2210))).toBeNull();
      t.leave("c", station.id);
      t.leave(other, station.id);
      expect([...t.occupied()]).toEqual([]);
      const reused = start(t, station);
      expect(reused).not.toBe(game);
      expect(reused.turnId).not.toBe(turnId);
    });
  }

  it("keeps board contents and turn markers scoped to one table", () => {
    const t = service.create();
    const first = start(t, tic);
    const second = start(t, { ...tic, id: "other floor" }, "c", "d");
    const old = structuredClone(second);
    const turnId = first.turnId, gameId = first.id;
    expect(first.state).not.toHaveProperty("lastCell");
    for (const input of [null, [1], { cellIndex: NaN }, { cellIndex: 1.5 }, { cellIndex: "2" }, { colIndex: 0 }]) {
      expect(t.input("a", { gameId, input })).toBeNull();
    }
    expect(t.input("a", { gameId, input: { cellIndex: 0, dir: "stop" } }, "release")).toBeNull();
    expect(t.input("c", { gameId, input: { cellIndex: 0 } })).toBeNull();
    expect(t.input("b", { gameId, input: { cellIndex: 0 } })).toBeNull();
    expect(t.input("a", { gameId, input: { cellIndex: 0 } })?.update).toBeTruthy(); // legacy
    expect(first.state).toMatchObject({ lastCell: 0 });
    expect(t.input("b", { gameId, input: { cellIndex: 0 } })).toBeNull();
    expect(first.state).toMatchObject({ lastCell: 0 });
    expect(t.input("b", { gameId, input: { cellIndex: 2 } })?.update).toBeTruthy();
    expect(t.input("a", { gameId, input: { cellIndex: 1 }, turnId })).toBeNull();
    expect(first.state).toMatchObject({ lastCell: 2 });
    expect(second).toEqual(old);
    t.clear();
    expect([...t.occupied()]).toEqual([]);
    expect(t.seat("c")).toBeUndefined();
  });
});

describe("cooperative tables", () => {
  function oneMoveLeft(tables: PairedTables) {
    const game = start(tables, weave);
    const state = game.state as WindowWeaveState;
    // Exercise the terminal transition without depending on a particular seed.
    state.panes = [3, 1, 2, 4, 5, 6, 7, 8, 9];
    const move = { gameId: weave.id, turnId: game.turnId, input: { action: "rotate", line: 1, direction: "left" } };
    expect(tables.input("a", move)?.update?.game).toBe(game);
    expect(game.status).toBe("gameover");
    expect(game.state).toEqual({ target: state.target, panes: state.target, turn: null });
    expect(game.winnerSessionId).toBeNull();
    expect([game.score1, game.score2]).toEqual([0, 0]);
    expect(tables.input("a", move)).toBeNull();
    return game;
  }

  it("never dispatches an unknown game to a classic board", () => {
    const tables = service.create();
    const unknown = { id: "unknown", type: "future-game" } as unknown as PairedStation;
    expect(tables.join(unknown, player("a"), at(0))).toBeNull();
    expect(tables.seat("a")).toBeUndefined();
  });

  it("requires an exact turn, isolates players and never schedules a puzzle clock", () => {
    const tables = service.create();
    const first = start(tables, weave);
    const other = start(tables, { ...weave, id: "second" }, "c", "d");
    const before = structuredClone(other);
    const request = { gameId: first.id, turnId: first.turnId, input: { action: "pass" } };
    expect(tables.input("a", { ...request, turnId: undefined })).toBeNull();
    expect(tables.input("a", { ...request, turnId: first.turnId! + 1 })).toBeNull();
    expect(tables.input("b", request)).toBeNull();
    expect(tables.input("c", request)).toBeNull();
    expect(tables.input("a", request, "release")).toBeNull();
    expect(tables.input("a", { ...request, input: { cellIndex: 1, colIndex: 1 } })).toBeNull();
    expect(tables.input("a", request)?.update?.game).toBe(first);
    expect(first.state).toMatchObject({ turn: "columns" });
    expect(first.turnId).toBeGreaterThan(request.turnId!);
    expect(tables.input("a", request)).toBeNull();
    // The new seat can pass now, but the previous generation must still fail.
    expect(tables.input("b", request)).toBeNull();
    expect(first.state).toMatchObject({ turn: "columns" });
    expect(tables.input("b", { ...request, turnId: first.turnId, input: { action: "rotate", direction: "up", line: 2 } }))
      .toMatchObject({ update: { game: { state: { turn: "rows" } } } });
    expect(other).toEqual(before);
    expect(tables.playingPong()).toBe(false);
    expect(tables.tick(100000)).toEqual([]);
    tables.clear();
    expect(tables.input("a", request)).toBeNull();
    expect([...tables.occupied()]).toEqual([]);
  });

  it.each(["a", "b"])("accepts one vote per current seat on the completed puzzle, %s first", voter => {
    const tables = service.create();
    const game = oneMoveLeft(tables);
    const vote = { gameId: game.id, turnId: game.turnId, input: { action: "restart" } };
    const partner = voter === "a" ? "b" : "a";
    expect(tables.input(voter, { ...vote, turnId: undefined })).toBeNull();
    expect(tables.input(voter, vote)?.update?.game).toBe(game);
    expect(game.state).toMatchObject({ turn: null, restartVote: voter === "a" ? "rows" : "columns" });
    expect(tables.input(voter, vote)).toBeNull();
    expect(tables.input("c", vote)).toBeNull();
    expect(tables.input(partner, { ...vote, input: { action: "pass" } })).toBeNull();
    expect(tables.input(partner, vote)?.update?.game).toBe(game);
    expect(game.status).toBe("playing");
    expect(game.turnId).not.toBe(vote.turnId);
    expect(game.state).toMatchObject({ turn: "rows" });
    expect(game.state).not.toHaveProperty("restartVote");
    expect((game.state as WindowWeaveState).panes).not.toEqual((game.state as WindowWeaveState).target);
    expect(tables.input(voter, vote)).toBeNull();
    expect(tables.input(partner, vote)).toBeNull();
  });

  it.each(["a", "b"])("discards the completed window and both seats' consent when %s leaves", leaving => {
    const tables = service.create();
    const game = oneMoveLeft(tables);
    const vote = { gameId: game.id, turnId: game.turnId, input: { action: "restart" } };
    const remaining = leaving === "a" ? "b" : "a";
    tables.input(remaining, vote);
    tables.leave(leaving, game.id);
    expect(game).toMatchObject({ status: "waiting", state: null, player1: player(remaining), player2: null });
    expect(tables.input(remaining, vote)).toBeNull();
    tables.join(weave, player("c"), at(2000));
    expect(game.state).toMatchObject({ turn: "rows" });
    expect(game.state).not.toHaveProperty("restartVote");
    expect(tables.input(remaining, vote)).toBeNull();
    expect(tables.input(leaving, { ...vote, turnId: game.turnId, input: { action: "pass" } })).toBeNull();
  });
});

describe("board outcomes", () => {
  for (const [x, y, z] of [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]]) {
    it("recognizes the tic-tac-toe line " + [x, y, z].join(" "), () => {
      const t = service.create();
      const game = start(t, tic);
      const other = Array.from({ length: 9 }, (_, i) => i).filter(i => ![x, y, z].includes(i));
      play(t, game, [x, other[0], y, other[1], z]);
      expect(game).toMatchObject({ status: "gameover", winnerSessionId: "a", score1: 1 });
      expect(t.input("b", { gameId: tic.id, input: { cellIndex: other[2] } })).toBeNull();
      expect(game.state).toMatchObject({ lastCell: z });
    });
  }

  const diagonal = [0,1,1,2,3,2,2,3,4,3,3];
  it.each([
    ["horizontal", [0,0,1,1,2,2,3]], ["vertical", [0,1,0,1,0,1,0]],
    ["up", diagonal], ["down", diagonal.map(n => 6 - n)],
  ] as const)("recognizes %s four-in-a-row wins", (_, moves) => {
    const t = service.create();
    const game = start(t, four);
    play(t, game, [...moves]);
    expect(game).toMatchObject({ status: "gameover", winnerSessionId: "a", score1: 1 });
  });

  it("rejects a full column and invalid indices, declares draws and recognizes the second player's win", () => {
    const t = service.create();
    const game = start(t, four);
    play(t, game, [2,2,2,2,2,2]);
    for (const colIndex of [2, -1, 7, 1.4, null, false]) {
      expect(t.input("a", { gameId: four.id, input: { colIndex } })).toBeNull();
    }
    expect(game.state).toMatchObject({ lastCell: 2 });
    t.clear();
    const c = start(t, four);
    const times = (n: number) => Array<number>(6).fill(n);
    play(t, c, [0, ...times(2), ...times(3), ...times(6), ...times(0).slice(1), ...times(1), ...times(4), ...times(5)]);
    expect(c).toMatchObject({ status: "gameover", winnerSessionId: null });
    expect(c.state).toMatchObject({ lastCell: 5 });
    t.clear();
    const draw = start(t, tic);
    play(t, draw, [0,1,2,4,3,5,7,6,8]);
    expect(draw).toMatchObject({ status: "gameover", winnerSessionId: null });
    expect(draw.state).toMatchObject({ lastCell: 8 });
    t.clear();
    const win = start(t, tic);
    play(t, win, [3,0,4,1,7,2]);
    expect(win).toMatchObject({ status: "gameover", winnerSessionId: "b", score2: 1 });
    expect(win.state).toMatchObject({ lastCell: 2 });
  });
});

describe("court simulation", () => {
  it("holds only the opening ball at center while both players can position their paddles", () => {
    const t = service.create();
    const game = start(t, pong);
    const state = () => game.state as PongState;
    const center = { ballX: PONG_COURT_W / 2, ballY: PONG_COURT_H / 2 };
    expect(game).toMatchObject({ status: "playing", score1: 0, score2: 0, state: { ...center, serveIn: 1500 } });
    const opening = state();
    expect(opening.ballVelX).toBeGreaterThan(0);
    const input = (who: string, dir: string) => t.input(who, { gameId: game.id, turnId: game.turnId, input: { dir } });
    expect(input("a", "up")).toEqual({});
    expect(input("b", "down")).toEqual({});

    // Stop just before the boundary using ordinary 16 ms patches.
    for (let ms = 16; ms <= 1488; ms += 16) {
      if (!t.tick(1000 + ms).length) continue;
      expect(state()).toMatchObject({ ...center, serveIn: 1500 - ms });
      expect(game.score1 + game.score2).toBe(0);
      if (ms === 32) {
        expect(state().paddle1Y).toBeLessThan(opening.paddle1Y);
        expect(state().paddle2Y).toBeGreaterThan(opening.paddle2Y);
        expect(input("a", "stop")).toEqual({});
        expect(input("b", "stop")).toEqual({});
      }
    }
    t.tick(2504);
    expect(state()).toMatchObject({ ...center, serveIn: 0 });
    t.tick(2536);
    expect(state().ballX).toBeGreaterThan(center.ballX);
    expect(state().ballVelX).toBe(opening.ballVelX);
    expect(state().ballVelY).toBe(opening.ballVelY);
    for (let ms = 2552; ms < 30000 && !game.score1 && !game.score2; ms += 16) t.tick(ms);
    expect(game.score1 + game.score2).toBe(1);
    expect(state()).toMatchObject({ ...center, serveIn: 700 });
    expect(Math.sign(state().ballVelX!)).toBe(game.score1 ? 1 : -1);
  });

  it("gives a replacement pair its own full opening without resetting a neighboring court", () => {
    const t = service.create();
    const first = start(t, pong);
    const neighbor = start(t, { ...pong, id: "second" }, "c", "d");
    const turnId = first.turnId;
    expect(t.input("a", { gameId: pong.id, turnId, input: { dir: "down" } })).toEqual({});
    for (let ms = 16; ms <= 960; ms += 16) t.tick(1000 + ms);
    expect(first.state).toMatchObject({ serveIn: 540 });
    t.leave("b", pong.id);
    expect(first.state).toBeNull();
    const next = t.join(pong, player("e"), at(1960))!.game;
    expect(next.turnId).not.toBe(turnId);
    expect(t.input("a", { gameId: pong.id, turnId, input: { dir: "up" } })).toBeNull();
    expect(next.state).toMatchObject({ serveIn: 1500 });
    const initial = next.state as PongState;
    for (let ms = 16; ms <= 640; ms += 16) t.tick(1960 + ms);
    expect(next.state).toEqual({ ...initial, serveIn: 860 });
    expect(neighbor.state).toMatchObject({ serveIn: 0 });
    expect((neighbor.state as PongState).ballX).toBeGreaterThan(PONG_COURT_W / 2);
  });

  it("seeds serves with wall time independently of elapsed origin, including replacement", () => {
    const match = (origin: number, wallMs: number) => {
      const t = service.create();
      t.join(pong, player("a"), at(origin - 20, wallMs - 20));
      const game = t.join(pong, player("b"), at(origin, wallMs))!.game;
      const first = structuredClone(game.state);
      t.input("a", { gameId: game.id, input: { dir: "up" } });
      const states = [first];
      for (let frame = 1; frame <= 200; frame++) {
        if (t.tick(origin + 16 * frame).length) states.push(structuredClone(game.state));
      }
      t.leave("b", pong.id);
      const next = t.join(pong, player("c"), at(origin + 5000, wallMs))!.game;
      expect(next.state).toEqual(first);
      expect(t.tick(origin + 5016)).toEqual([]);
      expect(t.tick(origin + 5032)).toHaveLength(1);
      expect((next.state as PongState).paddle1Y).toBe((first as PongState).paddle1Y);
      return states;
    };
    const reference = match(0, 12345);
    expect(match(91_001.5, 12345)).toEqual(reference);
    expect(match(0, 54321)[0]).not.toEqual(reference[0]);
  });

  it("bounds delays and gives each court independent inputs, frame cadence and serve stream", () => {
    const t = service.create();
    const solo = service.create();
    const reference = start(solo, pong);
    const a = start(t, pong), b = start(t, { ...pong, id: "second" }, "c", "d", 1016);
    expect(t.tick(900)).toEqual([]);
    expect(t.input("a", { gameId: b.id, input: { dir: "up" } })).toBeNull();
    expect(t.input("a", { gameId: a.id, input: { dir: "bad" } })).toBeNull();
    expect(t.input("d", { gameId: b.id, input: { dir: "down" } })).toEqual({});
    expect(t.input("d", { gameId: b.id, input: { dir: "down" } })).toBeNull();
    expect(t.tick(1016)).toEqual([]);
    solo.tick(1016);
    expect(t.tick(1032).map(u => u.game.id)).toEqual([a.id]);
    solo.tick(1032);
    expect(t.tick(1048).map(u => u.game.id)).toEqual([b.id]);
    solo.tick(1048);
    expect((b.state as PongState).paddle2Y).toBeGreaterThan((a.state as PongState).paddle2Y);
    t.tick(4200);
    solo.tick(1148);
    expect(a.state).toEqual(reference.state);
    for (let i = 0; i < 200; i++) {
      t.tick(4216 + 16 * i);
      solo.tick(1164 + 16 * i);
    }
    expect(a).toEqual(reference);
    t.leave("d", b.id);
    expect(t.playingPong()).toBe(true);
    const game = t.join({ ...pong, id: b.id }, player("e"), at(7800))!.game;
    const initial = game.state as PongState;
    t.tick(7900);
    expect((game.state as PongState).paddle2Y).toBe(initial.paddle2Y);
    t.clear();
    expect(t.playingPong()).toBe(false);
    expect(t.tick(8000)).toEqual([]);
  });

  it("bounds 60 simultaneous courts by active pairs and releases every record", () => {
    const t = service.create();
    const stations = Array.from({ length: 60 }, (_, n) => ({ ...pong, id: "court-" + n }));
    for (const { id } of stations) start(t, { ...pong, id }, id + "-a", id + "-b");
    expect([...t.occupied()]).toHaveLength(60);
    let count = 0;
    for (let i = 1; i <= 180; i++) {
      const frames = t.tick(1000 + i * 16);
      expect(frames.length).toBeLessThanOrEqual(60);
      count += frames.length;
    }
    expect(count).toBeGreaterThanOrEqual(60 * 90);
    for (const { id } of stations) {
      t.leave(id + "-b", id);
      t.leave(id + "-a", id);
    }
    expect(t.playingPong()).toBe(false);
    expect([...t.occupied()]).toHaveLength(0);
    expect(t.tick(8000)).toEqual([]);
  });

  it("emits a terminal frame once and stops the clock with both seats retained", () => {
    const t = service.create();
    const game = start(t, pong);
    t.input("a", { gameId: game.id, input: { dir: "up" } });
    t.input("b", { gameId: game.id, input: { dir: "down" } });
    let finished = 0;
    for (let ms = 1016; ms <= 61000; ms += 16) {
      const updates = t.tick(ms);
      if (updates.some(u => u.game.status === "gameover")) finished++;
    }
    expect(finished).toBe(1);
    expect(game.status).toBe("gameover");
    expect(Math.max(game.score1, game.score2)).toBe(PONG_WIN_SCORE);
    expect(game.winnerSessionId).toBe(game.score1 === PONG_WIN_SCORE ? "a" : "b");
    expect(t.playingPong()).toBe(false);
    expect(t.seat("a")).toBe(game.id);
    expect(t.seat("b")).toBe(game.id);
    t.leave("a", game.id);
    const next = t.join(pong, player("new"), at(70000))!.game;
    expect(next).toMatchObject({ status: "playing", score1: 0, score2: 0, winnerSessionId: null });
    expect(t.playingPong()).toBe(true);
  });
});
