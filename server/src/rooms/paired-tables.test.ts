import type { Client } from "colyseus";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveCollision, gameStation, parseBuildingDraft, S2C, type ActiveGame, type PongState } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

const gameId = "lounge:ping-pong";
let room: OfficeRoom;
beforeAll(() => initContainer({}));
beforeEach(() => {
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

async function person(sessionId: string) {
  const frames: ActiveGame[] = [];
  const send = vi.fn((type: string, data: { game: ActiveGame }) => {
    if (type === S2C.GAME_UPDATE) frames.push(structuredClone(data.game));
  });
  const client = { sessionId, send } as unknown as Client;
  room.clients.push(client);
  await room.onJoin(client, { name: sessionId, avatarId: "ruby", department: "Design" });
  room.clock.tick();
  expect(room["welcomed"].has(sessionId)).toBe(true);
  const snap = room["players"].get(sessionId)!;
  return {
    client, frames, send,
    join: (id = gameId) => {
      const table = room["layout"].findStation(id);
      if (table) Object.assign(snap, { floorId: table.floorId, x: table.x - 1, y: table.y });
      room["handleJoinGame"](client, { gameId: id });
    },
    leave: (id = gameId) => room["handleLeaveGame"](client, { gameId: id }),
    control: (input: unknown, id = gameId, turnId?: number) =>
      room["handleGameInput"](client, { gameId: id, input, turnId }),
  };
}

describe("room delivery for two-player tables", () => {
  it("keeps one interval for two active courts and sends frames only to their players", async () => {
    // A trusted test directory supplies another table, independently of the starter aliases.
    const source = container.layouts.active;
    const building = structuredClone(source.building);
    const ground = building.floors[0];
    const copy = { ...building.floors[2].furniture.find(el => el.kind === "ping-pong-table")!, x: 38, y: 13 };
    ground.furniture = ground.furniture.map(el => el.kind === "chess-table" ? copy : el);
    ground.solid = deriveCollision(ground);
    const other = gameStation(ground.id, copy)!.id;
    const published = { ...source, building: parseBuildingDraft(building) };
    vi.spyOn(container.layouts, "active", "get").mockReturnValue(published);
    room["stageLayout"](published).apply();
    const lookup = container.tableGames.starter.bind(container.tableGames);
    vi.spyOn(container.tableGames, "starter").mockImplementation(id =>
      id === other ? { id: other, type: "ping-pong" } : lookup(id));
    const a = await person("a"), b = await person("b"), c = await person("c"), d = await person("d");
    const watcher = await person("observer");
    expect(watcher.frames).toEqual([]);
    const activity = vi.spyOn(container.presence, "activity");
    const clock = vi.spyOn(room.clock, "setInterval");
    a.join();
    c.join(other);
    expect(clock).not.toHaveBeenCalled();
    expect(room["layoutDependencies"]().games).toEqual([room["layout"].findStation(gameId), room["layout"].findStation(other)]);
    b.join();
    d.join(other);
    watcher.join();
    expect(clock).toHaveBeenCalledOnce();
    const tick = clock.mock.calls[0][0];
    const clear = vi.spyOn(room["pongInterval"]!, "clear");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60);
    tick();
    expect(watcher.frames).toHaveLength(0);
    expect(a.frames.map(g => g.id)).toEqual([gameId, gameId, gameId]);
    expect(c.frames.map(g => g.id)).toEqual([other, other, other]);
    expect(room.broadcast).not.toHaveBeenCalled();
    a.leave();
    expect(a.frames.at(-1)?.player1?.sessionId).toBe("b");
    expect(b.frames.at(-1)?.status).toBe("waiting");
    expect(clear).not.toHaveBeenCalled();
    const old = b.frames.length;
    now.mockReturnValue(Date.now() + 60);
    tick();
    expect(b.frames).toHaveLength(old);
    expect(d.frames.at(-1)?.status).toBe("playing");
    room.onLeave(c.client);
    expect(clear).toHaveBeenCalledOnce();
    expect(room["pongInterval"]).toBeUndefined();
    expect(d.frames.at(-1)?.player1?.sessionId).toBe("d");
    a.join();
    expect(clock).toHaveBeenCalledTimes(2);
    const before = a.frames.length;
    now.mockReturnValue(Date.now() + 80);
    tick();
    expect(a.frames).toHaveLength(before);
    const next = vi.spyOn(room["pongInterval"]!, "clear");
    room.onDispose();
    expect(next).toHaveBeenCalledOnce();
    expect([...room["tables"].occupied()]).toEqual([]);
    expect(room["controlBuckets"].size).toBe(0);
    expect(activity.mock.calls.map(([id]) => id)).toEqual(["a", "c", "b", "d", "a", "a"]);
  });

  it("keeps Leave and an authorized key release usable after a burst and checks socket ownership", async () => {
    const a = await person("a"), b = await person("b");
    const interval = vi.spyOn(room.clock, "setInterval");
    const time = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(time);
    a.join();
    b.join();
    const tick = interval.mock.calls[0][0];
    const turn = a.frames.at(-1)!.turnId;
    const activity = vi.spyOn(container.presence, "activity");
    const sweep = vi.spyOn(container.presence, "tick");
    const forged = { ...a.client } as Client;
    room["handleGameInput"](forged, { gameId, input: { dir: "down" } });
    expect(room["controlBuckets"].get("a")?.available(time)).toBe(48);
    for (let i = 0; i < 48; i++) a.control({ dir: i % 2 ? "up" : "down" });
    expect(room["controlBuckets"].get("a")?.available(time)).toBe(0);
    a.control({ dir: "down" }); // no direction change after exhaustion
    a.control({ dir: "stop" }, gameId, turn! - 1);
    now.mockReturnValue(time + 50);
    tick();
    const y = (b.frames.at(-1)!.state as PongState).paddle1Y;
    expect(y).toBeLessThan(160);
    expect(activity).toHaveBeenCalledTimes(48);
    activity.mockClear();
    for (let i = 0; i < 50; i++) a.control({ dir: "up" });
    a.control({ dir: "stop" }, gameId, turn);
    a.control({ dir: "stop" }, gameId, turn);
    now.mockReturnValue(time + 100);
    tick();
    expect((b.frames.at(-1)!.state as PongState).paddle1Y).toBe(y);
    expect(activity.mock.calls).toEqual([["a", time + 50]]);
    expect(sweep).not.toHaveBeenCalled();
    a.leave();
    expect(b.frames.at(-1)?.status).toBe("waiting");
    b.leave();
    expect(b.frames.at(-1)?.status).toBe("idle");
    expect(room["layoutDependencies"]().games).toEqual([]);
  });

  it("enforces one seat across pool and other games without allocating unknown IDs", async () => {
    const a = await person("a"), b = await person("b");
    const pool = "lounge:pool";
    a.join("new untrusted id");
    expect(a.frames).toHaveLength(0);
    a.join();
    a.join(pool);
    expect([...room["pools"].occupied()]).toEqual([]);
    b.join(pool);
    b.join();
    expect(room["tables"].seat("b")).toBeUndefined();
    expect(room["tables"].seat("a")).toBe(gameId);
    expect(room["pools"].seat("b")).toBe(pool);
  });

  it("keeps a broken player from blocking the other player's update or disposal", async () => {
    const a = await person("a"), b = await person("b");
    const id = "lounge:tic-tac-toe";
    a.join(id);
    b.join(id);
    a.send.mockImplementation(() => { throw new Error("transport gone"); });
    a.control({ cellIndex: 3 }, id);
    expect(b.frames.at(-1)?.state).toMatchObject({ turn: "b" });
    room.onLeave(a.client);
    expect(b.frames.at(-1)?.status).toBe("waiting");
    expect(room["controlBuckets"].has("a")).toBe(false);
    room.onLeave(b.client);
    expect(room["layoutDependencies"]().games).toEqual([]);
  });
});
