import type { Client } from "colyseus";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POOL_AI_SESSION_ID, S2C, type ActiveGame, type PoolState } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { FairPoolOpponent } from "../games/pool/pool-opponent";
import { OfficePoolGames } from "../games/pool/pool-matches";
import { manual } from "../games/pool/manual-queue.fixture";
import { OfficeRoom } from "./office.room";

const gameId = "lounge:pool";
const shot = { angleRad: Math.PI / 2, power: 0.04 };
const client = (sessionId: string) => ({ sessionId, send: vi.fn() }) as unknown as Client;
const a = client("alice"), b = client("bob");
let room: OfficeRoom;
let game: ActiveGame;
let io: ReturnType<typeof manual>;

beforeAll(() => initContainer({}));
beforeEach(async () => {
  io = manual();
  const games = new OfficePoolGames(new FairPoolOpponent(io.defer, "medium"));
  vi.spyOn(container.poolGames, "create").mockImplementation((wait, send) => games.create(wait, send));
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
  it("keeps a scratched rack until the shooter retries a legal placement on that turn", () => {
    start();
    room["handleJoinGame"](b, { gameId });
    room["handleGameInput"](a, { gameId, turnId: game.turnId, input: { angleRad: -3 * Math.PI / 4, power: 0.2 } });
    const before = structuredClone(game);
    expect(before.state).toMatchObject({ currentTurn: b.sessionId, ballInHand: true, lastEvent: { scratch: true } });
    const { turnId } = before;
    const first = vi.mocked(a.send).mockClear(), second = vi.mocked(b.send).mockClear();
    const retry = { gameId, turnId, input: { ...shot, cueX: 53, cueY: 50 } };
    room["handleGameInput"](b, { ...retry, input: { ...shot, cueX: 140, cueY: 50 } });
    expect(game).toEqual(before);
    expect(first).not.toHaveBeenCalled();
    expect(second.mock.calls).toEqual([[S2C.TOAST, { kind: "info", purpose: "action-result", message: expect.stringMatching(/cue/i) }]]);
    second.mockClear();
    room["handleGameInput"](b, retry);
    room["handleGameInput"](b, retry);
    expect(game.turnId).not.toBe(turnId);
    expect(game.state).not.toHaveProperty("trajectory");
    expect(first.mock.calls).toEqual(second.mock.calls);
    expect(first.mock.calls).toEqual([[S2C.GAME_UPDATE, {
      game: { ...game, state: { ...game.state, trajectory: expect.any(Array) } },
    }]]);
    const replay = first.mock.calls[0][1] as { game: { state: PoolState } };
    expect(replay.game.state.trajectory![0][0]).toMatchObject({ id: 0, x: 53, y: 50, pocketed: false });
  });

  it("ignores unrelated Leave, rematch and invalid shot without interrupting an AI turn", () => {
    const activity = vi.spyOn(container.presence, "activity");
    const { fire, clear } = solo();
    expect(activity.mock.calls.map(([id]) => id)).toEqual([a.sessionId, a.sessionId]);
    activity.mockClear();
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
    expect(game.turnId).toBe(turnId);
    expect(io.flush()).toBeGreaterThan(1);
    expect(game.turnId).not.toBe(turnId);
    const after = game.state;
    fire();
    expect(io.flush()).toBe(0);
    expect(game.state).toBe(after);
    expect(activity).not.toHaveBeenCalled();
  });

  it("keeps a solo replay with the seated human and cancels work after the delay fires", () => {
    const gameUpdate = ([type]: unknown[]) => type === S2C.GAME_UPDATE;
    const stranger = vi.mocked(b.send);
    const human = vi.mocked(a.send);
    stranger.mockClear();
    human.mockClear();
    const { fire, clear } = solo();
    expect(human.mock.calls.filter(gameUpdate)).toHaveLength(2);
    expect(game.state).not.toHaveProperty("trajectory");
    expect(stranger.mock.calls.filter(gameUpdate)).toHaveLength(0);
    fire();
    room["handleJoinGame"](b, { gameId });
    const rack = game.state;
    expect(io.flush()).toBe(0);
    expect(clear).toHaveBeenCalledOnce();
    expect(room["pools"].seat(b.sessionId)).toBe(gameId);
    expect(game.state).toBe(rack);
    expect(game.vsAi).toBe(false);
  });

  it("credits one in-place switch without a transient leave or second seat", () => {
    start();
    const turnId = game.turnId;
    const manual = vi.spyOn(container.presence, "setManual");
    const activity = vi.spyOn(container.presence, "activity");
    const updates = vi.mocked(a.send);
    updates.mockClear();
    room["handleJoinGame"](a, { gameId, mode: "ai", turnId });
    room["handleJoinGame"](a, { gameId, mode: "ai", turnId });
    expect(game).toMatchObject({ status: "playing", vsAi: true, player1: { sessionId: a.sessionId } });
    expect(game.turnId).not.toBe(turnId);
    expect(manual).not.toHaveBeenCalled();
    expect(activity.mock.calls.map(([id]) => id)).toEqual([a.sessionId]);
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
    const activity = vi.spyOn(container.presence, "activity");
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
    expect(activity.mock.calls.map(([id]) => id)).toEqual([b.sessionId, a.sessionId, b.sessionId]);
  });

  it("credits only the accepted takeover or rematch sender across a publication pause", () => {
    start();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const activity = vi.spyOn(container.presence, "activity");
    const paused = vi.spyOn(container.layouts, "paused", "get").mockReturnValue(true);
    const mode = { gameId, mode: "ai" as const, turnId: game.turnId };
    room["handleJoinGame"](a, mode);
    expect(game.status).toBe("waiting");
    paused.mockReturnValue(false);
    room["handleJoinGame"](a, mode);
    paused.mockReturnValue(true);
    room["handleJoinGame"](b, { gameId });
    expect(game.vsAi).toBe(true);
    paused.mockReturnValue(false);
    room["handleJoinGame"](b, { gameId });
    expect(game.vsAi).toBe(false);
    expect(activity.mock.calls).toEqual([[a.sessionId, now], [b.sessionId, now]]);
    activity.mockClear();

    game.status = "gameover";
    const request = { gameId, turnId: game.turnId, input: { rematch: true } };
    now += 89_990;
    paused.mockReturnValue(true);
    room["handleGameInput"](b, request);
    room["handleGameInput"](a, request);
    room["handleGameInput"](b, { ...request, turnId: game.turnId });
    expect(game.status).toBe("playing");
    expect(activity.mock.calls).toEqual([[b.sessionId, now]]);
    container.presence.tick(now + 10);
    expect(container.presence.getPresence(a.sessionId)).toEqual({ state: "AWAY", source: "AUTO" });
    expect(container.presence.getPresence(b.sessionId)).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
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

  it("does not credit a retired session if delivery disconnects the sender", () => {
    start();
    room["handleJoinGame"](b, { gameId });
    const activity = vi.spyOn(container.presence, "activity");
    vi.mocked(a.send).mockImplementationOnce(() => room.onLeave(a));
    room["handleGameInput"](a, { gameId, turnId: game.turnId, input: shot });
    expect(room["pools"].seat(a.sessionId)).toBeUndefined();
    expect(container.presence.getPresence(a.sessionId)).toBeNull();
    expect(game.status).toBe("gameover");
    expect(activity).not.toHaveBeenCalled();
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
    io.flush();
    expect(game).toEqual(before);
    expect([...room["pools"].occupied()]).toEqual(reason === "disposal" ? [] : [before]);
  });
});
