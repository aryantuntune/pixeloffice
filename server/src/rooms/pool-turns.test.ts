import type { Client } from "colyseus";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POOL_AI_SESSION_ID, S2C, type ActiveGame, type PoolState } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

const gameId = "lounge:pool";
const shot = { angleRad: Math.PI / 2, power: 0.04 };
const client = (sessionId: string) => ({ sessionId, send: vi.fn() }) as unknown as Client;
const a = client("alice"), b = client("bob");
let room: OfficeRoom;
let game: ActiveGame;

beforeAll(() => initContainer({}));
beforeEach(async () => {
  room = new OfficeRoom();
  room.setPatchRate(null);
  room.onCreate();
  vi.spyOn(room, "broadcast").mockImplementation(() => {});
  for (const c of [a, b]) {
    room.clients.push(c);
    await room.onJoin(c, { name: c.sessionId, department: "Design", avatarId: "ruby" });
    Object.assign(room["players"].get(c.sessionId)!, { x: c === a ? 43 : 44, y: 20 });
  }
  room.clock.tick();
  expect([...room["pools"].occupied()]).toEqual([]);
  vi.mocked(a.send).mockClear();
  vi.mocked(b.send).mockClear();
});
afterEach(() => {
  room.onDispose();
  room.clock.clear();
  room.clock.stop();
  vi.restoreAllMocks();
});

function start(mode?: "ai") {
  room["handleJoinGame"](a, { gameId, mode });
  [game] = room["pools"].occupied();
}

function solo() {
  start("ai");
  const timeout = vi.spyOn(room.clock, "setTimeout");
  room["handleGameInput"](a, { gameId, turnId: game.turnId, input: shot });
  expect(game.state).toMatchObject({ currentTurn: POOL_AI_SESSION_ID });
  const timer = timeout.mock.results.at(-1)!.value;
  expect(timer).toBeDefined();
  const fire = timeout.mock.calls.at(-1)![0];
  return { timer, fire, clear: vi.spyOn(timer, "clear") };
}

describe("pool transitions in the room", () => {
  it("ignores unrelated Leave, rematch and invalid shot without interrupting an AI turn", () => {
    const { fire, clear } = solo();
    const turnId = game.turnId;
    const before = structuredClone(game);
    room["handleLeaveGame"](b, { gameId });
    for (const c of [a, b]) {
      room["handleGameInput"](c, { gameId, input: { rematch: true } });
      room["handleGameInput"](c, { gameId, turnId, input: shot });
    }
    expect(game).toEqual(before);
    expect(clear).not.toHaveBeenCalled();
    expect(room["pools"].seat(a.sessionId)).toBe(gameId);
    fire();
    expect(game.turnId).not.toBe(turnId);
    const after = game.state;
    fire();
    expect(game.state).toBe(after);
  });

  it("accepts a single in-place switch without transient leave, re-lock or second seat", () => {
    start();
    const turnId = game.turnId;
    const manual = vi.spyOn(container.presence, "setManual");
    const updates = vi.mocked(a.send);
    updates.mockClear();
    room["handleJoinGame"](a, { gameId, mode: "ai", turnId });
    room["handleJoinGame"](a, { gameId, mode: "ai", turnId });
    expect(game).toMatchObject({ status: "playing", vsAi: true, player1: { sessionId: a.sessionId } });
    expect(game.turnId).not.toBe(turnId);
    expect(manual).not.toHaveBeenCalled();
    expect(updates).toHaveBeenCalledOnce();
    expect(updates).toHaveBeenCalledWith(S2C.GAME_UPDATE, { game });
    // This tile reaches the second table, so the existing seat is the only veto.
    Object.assign(room["players"].get(a.sessionId)!, { x: 38, y: 20 });
    expect(room["layout"].interactions.get(room["players"].get(a.sessionId)!.floorId!)!
      .gameAt("lounge:ping-pong", { x: 38, y: 20 })).toBeDefined();
    room["handleJoinGame"](a, { gameId: "lounge:ping-pong" });
    expect(room["tables"].seat(a.sessionId)).toBeUndefined();
  });

  it("honors a friend who joined first and drops delayed solo choices, shots and rematches", () => {
    start();
    const waiting = game.turnId;
    room["handleJoinGame"](b, { gameId });
    const first = game.turnId;
    room["handleJoinGame"](a, { gameId, mode: "ai", turnId: waiting });
    expect(game).toMatchObject({ status: "playing", vsAi: false, player2: { sessionId: b.sessionId } });
    // End the first rack, accept the new one, then deliver a delayed old shot.
    game.status = "gameover";
    room["handleGameInput"](a, { gameId, turnId: first, input: { rematch: true } });
    expect(game.status).toBe("playing");
    expect(game.turnId).not.toBe(first);
    const nextRack = game.state;
    room["handleGameInput"](a, { gameId, turnId: first, input: shot });
    expect(game.state).toBe(nextRack);
    game.status = "gameover";
    room["handleGameInput"](a, { gameId, turnId: first, input: { rematch: true } });
    expect(game.status).toBe("gameover");
    room["handleLeaveGame"](b, { gameId });
    room["handleJoinGame"](a, { gameId, mode: "ai", turnId: waiting });
    expect(game.status).toBe("waiting");
  });

  it("sends a full-table notice without exposing the game or disturbing a seated pair", async () => {
    start();
    room["handleJoinGame"](b, { gameId });
    const spectator = client("watcher");
    room.clients.push(spectator);
    await room.onJoin(spectator, { name: "Watcher", department: "Design", avatarId: "ruby" });
    Object.assign(room["players"].get(spectator.sessionId)!, { x: 45, y: 20 });
    room.clock.tick();
    const initial = structuredClone(game);
    const send = vi.mocked(spectator.send);
    expect(send).not.toHaveBeenCalledWith(S2C.GAME_UPDATE, { game: expect.objectContaining({ id: gameId }) });
    send.mockClear();
    send.mockImplementation(() => { throw new Error("disconnected"); });
    room["handleJoinGame"](spectator, { gameId });
    expect(send).toHaveBeenCalledWith(S2C.TOAST, expect.anything());
    expect(send).not.toHaveBeenCalledWith(S2C.GAME_UPDATE, expect.anything());
    expect(game).toEqual(initial);
    room["handleGameInput"](a, { gameId, input: shot });
    expect(send).not.toHaveBeenCalledWith(S2C.GAME_UPDATE, expect.anything());
  });

  it("delivers a shot to the other seat through a send failure and dismisses each player on exit", () => {
    start();
    expect(b.send).not.toHaveBeenCalledWith(S2C.GAME_UPDATE, expect.anything());
    room["handleJoinGame"](b, { gameId });
    const first = vi.mocked(a.send), second = vi.mocked(b.send);
    first.mockClear().mockImplementationOnce(() => { throw Error("closed"); });
    second.mockClear();
    room["handleGameInput"](a, { gameId, input: shot });
    for (const send of [first, second]) {
      expect(send).toHaveBeenCalledWith(S2C.GAME_UPDATE, {
        game: expect.objectContaining({ state: expect.objectContaining({ trajectory: expect.any(Array) }) }),
      });
    }
    expect(room.broadcast).not.toHaveBeenCalledWith(S2C.GAME_UPDATE, expect.anything());
    room["handleLeaveGame"](a, { gameId });
    expect(first).toHaveBeenCalledWith(S2C.GAME_UPDATE, {
      game: expect.objectContaining({ status: "gameover", player1: null, winnerSessionId: b.sessionId }),
    });
    first.mockClear();
    room["handleLeaveGame"](b, { gameId });
    expect(second).toHaveBeenCalledWith(S2C.GAME_UPDATE, {
      game: expect.objectContaining({ status: "idle", player1: null, player2: null }),
    });
    expect(first).not.toHaveBeenCalledWith(S2C.GAME_UPDATE, expect.anything());
    expect([...room["pools"].occupied()]).toEqual([]);
  });

  it("cannot create a pool record from an unknown id or a player already playing another game", () => {
    room["handleJoinGame"](a, { gameId: "other:pool" });
    const player = room["players"].get(a.sessionId)!;
    Object.assign(player, { x: 38, y: 20 });
    room["handleJoinGame"](a, { gameId: "lounge:ping-pong" });
    Object.assign(player, { x: 43, y: 20 });
    room["handleJoinGame"](a, { gameId, mode: "ai" });
    expect(room["tables"].seat(a.sessionId)).toBe("lounge:ping-pong");
    expect([...room["pools"].occupied()]).toEqual([]);
  });

  it("cancels on takeover and protects a later timer at the same station", () => {
    const prior = solo();
    room["handleJoinGame"](b, { gameId });
    expect(prior.clear).toHaveBeenCalledOnce();
    expect(game.vsAi).toBe(false);
    room["handleLeaveGame"](a, { gameId });
    expect(game).toMatchObject({ status: "gameover", winnerSessionId: b.sessionId });
    room["handleLeaveGame"](b, { gameId });
    const current = solo();
    const turn = game.turnId;
    prior.fire();
    expect(game.turnId).toBe(turn);
    expect([...room["pools"].occupied()]).toEqual([game]);
    expect(current.clear).not.toHaveBeenCalled();
    room.onLeave(a);
    expect(current.clear).toHaveBeenCalledOnce();
    expect([...room["pools"].occupied()]).toEqual([]);
    expect(game.status).toBe("idle");
  });

  it.each(["generation", "state", "turn", "disposal"])("rejects stale callbacks after %s changes", reason => {
    const { fire, clear } = solo();
    if (reason === "generation") game.turnId = game.turnId! + 1;
    if (reason === "state") game.state = structuredClone(game.state);
    if (reason === "turn") (game.state as PoolState).currentTurn = a.sessionId;
    if (reason === "disposal") {
      room.onDispose();
      expect(clear).toHaveBeenCalledOnce();
    }
    const before = structuredClone(game);
    fire();
    expect(game).toEqual(before);
    expect([...room["pools"].occupied()]).toEqual(reason === "disposal" ? [] : [before]);
  });
});
