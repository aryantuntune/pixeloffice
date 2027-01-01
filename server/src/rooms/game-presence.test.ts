import type { Client } from "colyseus";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { S2C, type GameType, type JoinGamePayload, type SetStatusPayload } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

const games = ["pool", "ping-pong", "tic-tac-toe", "connect-four"] as const;
const statuses = ["AVAILABLE", "FOCUS", "AWAY", "BREAK"] as const;
const controls = {
  pool: { angleRad: -3 * Math.PI / 4, power: .2 },
  "ping-pong": { dir: "up" },
  "tic-tac-toe": { cellIndex: 0 },
  "connect-four": { colIndex: 2 },
};
const presence = container.presence;
let room: OfficeRoom;
let now: number;

beforeAll(() => initContainer({}));
beforeEach(() => {
  now = Date.UTC(2026, 0, 1);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  room = new OfficeRoom();
  room.setPatchRate(null);
  room.onCreate();
  vi.spyOn(room, "broadcast").mockImplementation(() => {});
});
afterEach(() => {
  room.onDispose();
  room.clock.clear();
  room.clock.stop();
  vi.restoreAllMocks();
});

async function person(sessionId: string, type: GameType) {
  const gameId = `lounge:${type}`;
  const send = vi.fn();
  const client = { sessionId, send } as unknown as Client;
  room.clients.push(client);
  await room.onJoin(client, { name: sessionId, department: "Design", avatarId: "ruby" });
  room.clock.tick();
  const snap = room["players"].get(sessionId)!;
  const table = room["layout"].findStation(gameId)!;
  Object.assign(snap, { floorId: table.floorId, x: table.x - 1, y: table.y });
  const matches = type === "pool" ? room["pools"] : room["tables"];
  const game = () => [...matches.occupied()].find(g => g.id === gameId)!;
  return {
    client, gameId, game, send, snap,
    join: (mode?: JoinGamePayload["mode"], turnId?: number) =>
      room["handleJoinGame"](client, { gameId, mode, turnId }),
    leave: () => room["handleLeaveGame"](client, { gameId }),
    play: (input: unknown = controls[type], turnId = game().turnId) =>
      room["handleGameInput"](client, { gameId, turnId, input }),
    status: (state: SetStatusPayload["state"]) => room["handleSetStatus"](client, { state }),
    current: () => presence.getPresence(sessionId),
  };
}

describe.each(games)("%s respects the player's status", type => {
  it.each(statuses)("preserves %s through waiting, finish, replacement and exit", async state => {
    const a = await person("a", type), b = await person("b", type), peer = await person("peer", type);
    const source = state === "AVAILABLE" ? "SYSTEM" : "MANUAL";
    if (state !== "AVAILABLE") {
      a.status(state);
      expect(peer.send).toHaveBeenCalledWith(S2C.PRESENCE, { sessionId: "a", state, source });
    }
    peer.send.mockClear();
    const manual = vi.spyOn(presence, "setManual");
    const tick = vi.spyOn(presence, "tick");
    const unchanged = () => {
      expect(a.current()).toEqual({ state, source });
      expect(a.snap).toMatchObject({ presence: state, source });
      expect(peer.send).not.toHaveBeenCalledWith(S2C.PRESENCE, expect.anything());
    };
    a.join();
    expect(a.game().status).toBe("waiting");
    unchanged();
    b.join();
    expect(a.game().status).toBe("playing");
    unchanged();

    if (type === "pool") {
      a.play();
      b.leave(); // Forfeit leaves a winner at the table.
    } else if (type === "ping-pong") {
      a.play();
      for (let frame = 1; frame <= 1_000 && a.game().status === "playing"; frame++) {
        for (const update of room["tables"].tick(now + frame * 100)) room["applyTableChange"](update);
      }
    } else {
      const moves = type === "tic-tac-toe" ? [0, 3, 1, 4, 2] : [1, 2, 1, 2, 1, 2, 1];
      moves.forEach((n, i) => (i % 2 ? b : a).play(type === "tic-tac-toe" ? { cellIndex: n } : { colIndex: n }));
    }
    expect(a.game().status).toBe("gameover");
    unchanged();
    if (type !== "pool") b.leave();
    peer.join();
    expect(a.game().status).toBe("playing");
    unchanged();
    a.leave();
    expect(a.game().player1?.sessionId ?? a.game().player2?.sessionId).toBe("peer");
    unchanged();
    expect(manual).not.toHaveBeenCalled();
    expect(tick).not.toHaveBeenCalled();
  });

  it("credits only the sender of an accepted action, with no per-command sweeps", async () => {
    const a = await person("a", type), b = await person("b", type), peer = await person("peer", type);
    const activity = vi.spyOn(presence, "activity");
    const sweep = vi.spyOn(presence, "tick");
    const paused = vi.spyOn(container.layouts, "paused", "get").mockReturnValue(true);
    a.join();
    paused.mockReturnValue(false);
    const x = a.snap.x;
    a.snap.x = -1;
    a.join();
    a.snap.x = x;
    expect(activity).not.toHaveBeenCalled();
    a.join();
    a.join();
    b.join();
    peer.join(); // full table
    expect(activity.mock.calls).toEqual([["a", now], ["b", now]]);
    activity.mockClear();

    now += 89_990;
    const turnId = a.game().turnId!;
    peer.play();
    peer.leave();
    a.play({});
    a.play(controls[type], turnId - 1);
    if (type !== "ping-pong") b.play(); // out of turn
    room["handleGameInput"]({ ...a.client } as Client, { gameId: a.gameId, turnId, input: controls[type] });
    expect(activity).not.toHaveBeenCalled();
    paused.mockReturnValue(true); // existing controls and Leave remain valid during publication
    a.play();
    a.play(controls[type], turnId); // duplicate held key or superseded turn
    expect(activity.mock.calls).toEqual([["a", now]]);
    expect(sweep).not.toHaveBeenCalled();

    now += 10;
    presence.tick(now);
    expect(a.current()).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
    expect(b.current()).toEqual({ state: "AWAY", source: "AUTO" });
    expect(peer.current()).toEqual(b.current());
    expect(peer.send).toHaveBeenCalledWith(S2C.PRESENCE, { sessionId: "b", ...b.current() });
    now += 89_990;
    presence.tick(now);
    expect(a.current()).toEqual({ state: "AWAY", source: "AUTO" });

    activity.mockClear();
    a.leave();
    a.leave();
    room.onLeave(b.client);
    expect(activity.mock.calls).toEqual([["a", now]]);
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(b.current()).toBeNull();
    expect(a.current()).toEqual({ state: "AWAY", source: "AUTO" });
    presence.tick(now);
    expect(a.current()).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
    expect(peer.current()).toEqual({ state: "AWAY", source: "AUTO" });
  });
});

it("keeps the scratched rack and both idle clocks intact until the shooter places the cue legally", async () => {
  const a = await person("a", "pool"), b = await person("b", "pool"), peer = await person("peer", "pool");
  a.join();
  b.join();
  a.play();
  const before = structuredClone(a.game());
  expect(before.state).toMatchObject({ ballInHand: true, currentTurn: "b", lastEvent: { scratch: true } });
  const turn = before.turnId!;
  const activity = vi.spyOn(presence, "activity");
  const sweep = vi.spyOn(presence, "tick");
  for (const person of [a, b, peer]) person.send.mockClear();

  now += 89_990;
  const shot = { angleRad: Math.PI, power: 0.05 };
  const illegal = [
    { cueX: 140, cueY: 50 }, // object ball
    { cueX: 100, cueY: 4 }, // pocket
    { cueX: 202, cueY: 40 }, // outside the rail
    { cueX: 47 }, { cueY: 29 }, { cueX: Number.NaN, cueY: 50 },
  ];
  for (const point of illegal) {
    b.play({ ...shot, ...point });
    expect(b.game()).toEqual(before);
  }
  const retry = { ...shot, cueX: 53, cueY: 50 };
  b.play(retry, turn - 1);
  a.play(retry);
  expect(b.game()).toEqual(before);
  expect(b.send.mock.calls).toEqual(illegal.map(() => [
    S2C.TOAST, { kind: "info", purpose: "action-result", message: expect.stringMatching(/cue/i) },
  ]));
  expect(a.send).not.toHaveBeenCalled();
  expect(peer.send).not.toHaveBeenCalled();
  expect(activity).not.toHaveBeenCalled();
  expect(sweep).not.toHaveBeenCalled();

  now += 10;
  presence.tick(now);
  expect(b.current()).toEqual({ state: "AWAY", source: "AUTO" });
  expect(a.current()).toEqual(b.current());
  now += 1_000;
  b.play(retry, turn);
  b.play(retry, turn);
  expect(b.game().turnId).toBe(turn + 1);
  expect(activity.mock.calls).toEqual([["b", now]]);
  expect(sweep).toHaveBeenCalledOnce();
  presence.tick(now);
  expect(b.current()).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
  expect(a.current()).toEqual({ state: "AWAY", source: "AUTO" });
  expect(peer.current()).toEqual(a.current());
  expect(peer.send).not.toHaveBeenCalledWith(S2C.GAME_UPDATE, expect.anything());
});

it("keeps newer selections across tables, but never transfers them to a replacement session", async () => {
  const a = await person("a", "pool"), b = await person("b", "connect-four");
  a.status("FOCUS");
  a.join();
  b.join();
  a.status("BREAK");
  a.leave();
  a.join();
  expect(a.current()).toEqual({ state: "BREAK", source: "MANUAL" });
  expect(b.current()).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
  room.onLeave(a.client);
  const fresh = await person("a", "pool");
  fresh.join();
  const activity = vi.spyOn(presence, "activity");
  a.leave(); // old socket with a reused id
  room.onLeave(a.client);
  expect(fresh.current()).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
  expect(room["pools"].seat("a")).toBe(fresh.gameId);
  room.onDispose();
  expect(activity).not.toHaveBeenCalled();
  expect(fresh.current()).toBeNull();
  expect(b.current()).toBeNull();
});

it("preserves event and calendar priority without moving people, joining meetings or marking attendance", async () => {
  const a = await person("a", "tic-tac-toe"), b = await person("b", "tic-tac-toe");
  const position = { x: a.snap.x, y: a.snap.y, floorId: a.snap.floorId };
  const join = vi.spyOn(presence, "markMeetingJoined");
  const checkIn = vi.spyOn(container.attendance, "checkIn");
  const checkOut = vi.spyOn(container.attendance, "checkOut");
  const event = container.events.createEvent("COFFEE_BREAK", "Fixture", 1, now);
  container.events.join(event.id, "a", now);
  a.status("AWAY");
  b.status("FOCUS");
  a.join();
  b.join();
  expect(a.current()).toEqual({ state: "BREAK", source: "EVENT" });
  const meeting = vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockReturnValue({
    id: "fixture", title: "Team", roomName: "Conference", participantIds: [], startTime: now, endTime: now + 500,
  });
  presence.tick(now);
  a.play();
  b.leave();
  a.leave();
  expect(a.current()).toEqual({ state: "IN_MEETING", source: "CALENDAR" });
  expect(b.current()).toEqual(a.current());
  meeting.mockReturnValue(null);
  now += 501;
  presence.tick(now);
  expect(a.current()).toEqual({ state: "BREAK", source: "EVENT" });
  expect(b.current()).toEqual({ state: "FOCUS", source: "MANUAL" });
  expect(event.participantIds).toEqual(["a"]);
  now += 60_000;
  container.events.tick(now);
  presence.tick(now);
  expect(a.current()).toEqual({ state: "AWAY", source: "MANUAL" });
  expect(a.snap).toMatchObject(position);
  for (const action of [join, checkIn, checkOut]) expect(action).not.toHaveBeenCalled();
});
