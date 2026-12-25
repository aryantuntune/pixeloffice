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
  }
  room.clock.tick();
  game = room["games"].get(gameId)!;
});
afterEach(() => {
  room.onDispose();
  room.clock.clear();
  room.clock.stop();
  vi.restoreAllMocks();
});

function solo() {
  room["handleJoinGame"](a, { gameId, mode: "ai" });
  const timeout = vi.spyOn(room.clock, "setTimeout");
  room["handleGameInput"](a, { gameId, turnId: game.turnId, input: shot });
  expect(game.state).toMatchObject({ currentTurn: POOL_AI_SESSION_ID });
  const timer = room["poolAiTimers"].get(gameId)!;
  expect(timer).toBeDefined();
  const fire = timeout.mock.calls.at(-1)![0];
  return { timer, fire, clear: vi.spyOn(timer, "clear") };
}

describe("pool transitions in the room", () => {
  it("ignores unrelated Leave, rematch and invalid shot without interrupting an AI turn", async () => {
    const { timer, fire, clear } = solo();
    const turnId = game.turnId;
    const before = structuredClone(game);
    room["handleLeaveGame"](b, { gameId });
    for (const c of [a, b]) {
      room["handleGameInput"](c, { gameId, input: { rematch: true } });
      room["handleGameInput"](c, { gameId, turnId, input: shot });
    }
    expect(game).toEqual(before);
    expect(clear).not.toHaveBeenCalled();
    expect(room["poolAiTimers"].get(gameId)).toBe(timer);
    fire();
    await vi.waitFor(() => expect(game.turnId).not.toBe(turnId), { timeout: 3000, interval: 10 });
    const after = game.state;
    fire();
    expect(game.state).toBe(after);
  });

  it("keeps a solo replay with the seated human and cancels work after the delay fires", async () => {
    const gameUpdate = ([type]: unknown[]) => type === S2C.GAME_UPDATE;
    const stranger = vi.mocked(b.send);
    const human = vi.mocked(a.send);
    stranger.mockClear();
    human.mockClear();
    const seed = room["poolSeedCounter"];
    const { fire, clear } = solo();
    expect(human.mock.calls.filter(gameUpdate)).toHaveLength(2);
    expect((game.state as PoolState).trajectory?.length).toBeGreaterThan(0);
    expect(stranger.mock.calls.filter(gameUpdate)).toHaveLength(1); // seat change only
    fire();
    room["handleJoinGame"](b, { gameId });
    const rack = game.state;
    await new Promise(resolve => setImmediate(resolve));
    expect(clear).toHaveBeenCalledOnce();
    expect(room["poolAiTimers"].size).toBe(0);
    expect(room["poolSeedCounter"]).toBe(seed);
    expect(game.state).toBe(rack);
    expect(game.vsAi).toBe(false);
  });

  it("accepts a single in-place switch without transient leave, re-lock or second seat", () => {
    room["handleJoinGame"](a, { gameId });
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
    room["handleJoinGame"](a, { gameId: "lounge:ping-pong" });
    expect(room["games"].get("lounge:ping-pong")?.player1).toBeNull();
  });

  it("honors a friend who joined first and drops delayed solo choices, shots and rematches", () => {
    room["handleJoinGame"](a, { gameId });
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

  it("isolates a broken spectator without disturbing a seated pair", async () => {
    room["handleJoinGame"](a, { gameId });
    room["handleJoinGame"](b, { gameId });
    const spectator = client("watcher");
    room.clients.push(spectator);
    await room.onJoin(spectator, { name: "Watcher", department: "Design", avatarId: "ruby" });
    room.clock.tick();
    const initial = structuredClone(game);
    const send = vi.mocked(spectator.send);
    send.mockClear();
    send.mockImplementation(() => { throw new Error("disconnected"); });
    room["handleJoinGame"](spectator, { gameId });
    expect(send).toHaveBeenCalledWith(S2C.GAME_UPDATE, { game });
    expect(game).toEqual(initial);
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
    expect(room["poolAiTimers"].get(gameId)).toBe(current.timer);
    expect(current.clear).not.toHaveBeenCalled();
    room.onLeave(a);
    expect(current.clear).toHaveBeenCalledOnce();
    expect(room["poolAiTimers"].size).toBe(0);
    expect(game.status).toBe("idle");
  });

  it.each(["record", "generation", "state", "turn", "disposal"])("rejects stale callbacks after %s changes", async reason => {
    const { fire, clear } = solo();
    if (reason === "record") room["games"].set(gameId, { ...game });
    if (reason === "generation") game.turnId = game.turnId! + 1;
    if (reason === "state") game.state = structuredClone(game.state);
    if (reason === "turn") (game.state as PoolState).currentTurn = a.sessionId;
    if (reason === "disposal") {
      room.onDispose();
      expect(clear).toHaveBeenCalledOnce();
    }
    const before = structuredClone(game);
    fire();
    await vi.waitFor(() => expect(room["poolAiTimers"].size).toBe(0), { timeout: 3000, interval: 10 });
    expect(game).toEqual(before);
    expect(room["games"].get(gameId)).toEqual(before);
    expect(room["poolAiTimers"].size).toBe(0);
  });
});
