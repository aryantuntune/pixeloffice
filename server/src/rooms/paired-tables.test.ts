import type { Client } from "colyseus";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveCollision, gameStation, parseBuilding, parseBuildingDraft, S2C, STARTER_TABLES, WINDOW_WEAVE_TABLE,
  type ActiveGame, type JoinOptions, type PongState, type WindowWeaveState,
} from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

const gameId = "lounge:ping-pong";
let room: OfficeRoom;
let elapsed: number;
beforeAll(() => initContainer({}));
beforeEach(() => {
  elapsed = 37.5;
  room = new OfficeRoom(undefined, () => elapsed);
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

async function person(sessionId: string, capabilities: Pick<JoinOptions, "windowWeave" | "placedGames"> = {}) {
  const frames: ActiveGame[] = [];
  const send = vi.fn((type: string, data: { game: ActiveGame }) => {
    if (type === S2C.GAME_UPDATE) frames.push(structuredClone(data.game));
  });
  const client = { sessionId, send } as unknown as Client;
  room.clients.push(client);
  await room.onJoin(client, {
    name: sessionId, avatarId: "ruby", department: "Design", ...capabilities,
  });
  room.clock.tick();
  expect(room["welcomed"].has(sessionId)).toBe(true);
  const snap = room["players"].get(sessionId)!;
  return {
    client, frames, send, snap,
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
  it.each(STARTER_TABLES)("admits a placed $type only for the negotiated session and exact approach", async original => {
    const source = container.layouts.active;
    const building = structuredClone(source.building);
    const floor = building.floors[0];
    const copy = { ...building.floors[2].furniture.find(f => f.kind === original.kind)!, x: 40, y: 13 };
    floor.furniture = floor.furniture.map(f => f.kind === "chess-table" ? copy : f);
    floor.solid = deriveCollision(floor);
    const station = gameStation(floor.id, copy)!;
    const published = { ...source, building: parseBuilding(building) };
    vi.spyOn(container.layouts, "active", "get").mockReturnValue(published);
    room["stageLayout"](published).apply();
    const old = await person("old", { windowWeave: true });
    const guest = await person("guest", { placedGames: true });
    expect(old.send).toHaveBeenCalledWith(S2C.WELCOME, expect.not.objectContaining({ placedGames: true }));
    expect(guest.send).toHaveBeenCalledWith(S2C.WELCOME, expect.objectContaining({ placedGames: true }));
    const activity = vi.spyOn(container.presence, "activity");
    old.join(station.id);
    Object.assign(guest.snap, { floorId: floor.id, x: 39, y: 13 });
    room["handleJoinGame"](guest.client, { gameId: "lounge:" + original.type });
    Object.assign(guest.snap, { floorId: building.floors[2].id });
    room["handleJoinGame"](guest.client, { gameId: station.id });
    expect(activity).not.toHaveBeenCalled();
    expect(old.frames).toHaveLength(0);
    expect(guest.frames).toHaveLength(0);
    expect(room["layoutDependencies"]().games).toEqual([]);
    guest.join(station.id);
    expect(guest.frames).toHaveLength(1);
    expect(guest.frames[0]).toMatchObject({
      id: station.id, type: original.type, status: "waiting", player1: { sessionId: "guest" },
    });
    expect(activity).toHaveBeenCalledOnce();
    expect(old.frames).toHaveLength(0);
    guest.leave(station.id);
    expect(room["layoutDependencies"]().games).toEqual([]);
  });

  it("keeps a decorative footprint unplayable and the lobby table distinct from its starter alias", async () => {
    const source = container.layouts.active;
    const building = structuredClone(source.building);
    const floor = building.floors[0];
    const rotated = { ...building.floors[2].furniture.find(f => f.kind === "pool-table")!, x: 40, y: 13, w: 2, h: 3 };
    floor.furniture.push(rotated);
    floor.solid = deriveCollision(floor);
    const published = { ...source, building: parseBuilding(building) };
    vi.spyOn(container.layouts, "active", "get").mockReturnValue(published);
    room["stageLayout"](published).apply();
    const guest = await person("guest", { placedGames: true });
    const activity = vi.spyOn(container.presence, "activity");
    guest.join(gameStation(floor.id, rotated)!.id);
    expect(guest.frames).toHaveLength(0);
    expect(activity).not.toHaveBeenCalled();
    const lobby = gameStation(floor.id, floor.furniture.find(f => f.kind === "chess-table")!)!;
    guest.join(lobby.id);
    expect(guest.frames.at(-1)).toMatchObject({ id: lobby.id, type: "tic-tac-toe", status: "waiting" });
    expect(activity).toHaveBeenCalledOnce();
    expect(room["layoutDependencies"]().games).toEqual([lobby]);
  });

  it.each(["tic-tac-toe", "connect-four"] as const)(
    "keeps a completed %s board separate from a live copy and its next pair", async type => {
      const source = container.layouts.active;
      const building = structuredClone(source.building);
      const [ground, , main] = building.floors;
      const original = STARTER_TABLES.find(item => item.type === type)!;
      const copy = { ...original, x: 40, y: 13, solid: true };
      ground.furniture = ground.furniture.map(item => item.kind === "chess-table" ? copy : item);
      ground.solid = deriveCollision(ground);
      const published = { ...source, building: parseBuilding(building) };
      vi.spyOn(container.layouts, "active", "get").mockReturnValue(published);
      room["stageLayout"](published).apply();
      const first = gameStation(main.id, { ...original, solid: true })!.id;
      const second = gameStation(ground.id, copy)!.id;
      const a = await person("a"), b = await person("b");
      const c = await person("c", { placedGames: true }), d = await person("d", { placedGames: true });
      const watcher = await person("watcher");
      a.join(first);
      b.join(first);
      c.join(second);
      d.join(second);
      const input = (index: number) => type === "tic-tac-toe" ? { cellIndex: index } : { colIndex: index };
      c.control(input(2), second, c.frames.at(-1)!.turnId);
      const playing = d.frames.at(-1)!;
      const moves = type === "tic-tac-toe" ? [0, 3, 1, 4, 2] : [0, 1, 0, 1, 0, 1, 0];
      for (const [n, index] of moves.entries()) {
        const actor = n % 2 ? b : a;
        actor.control(input(index), first, actor.frames.at(-1)!.turnId);
      }
      const lastCell = type === "tic-tac-toe" ? 2 : 14;
      expect(a.frames.at(-1)).toMatchObject({ status: "gameover", score1: 1, winnerSessionId: "a", state: { lastCell } });
      expect(b.frames.at(-1)?.state).toMatchObject({ lastCell });
      expect(d.frames.at(-1)).toBe(playing);
      expect(playing).toMatchObject({
        status: "playing", score1: 0, state: { turn: "d", lastCell: type === "tic-tac-toe" ? 2 : 37 },
      });
      expect(watcher.frames).toHaveLength(0);
      c.leave(second);
      expect(d.frames.at(-1)).toMatchObject({ status: "waiting", player1: { sessionId: "d" } });
      c.join(second);
      expect(d.frames.at(-1)).toMatchObject({ status: "playing", score1: 0, state: { turn: "d" } });
      const replacement = d.frames.at(-1);
      expect(replacement?.state).not.toHaveProperty("lastCell");
      d.control(input(0), second, playing.turnId);
      expect(d.frames.at(-1)).toBe(replacement);
      d.control(input(0), second, replacement!.turnId);
      expect(d.frames.at(-1)?.state).toMatchObject({ turn: "c" });
      expect(a.frames.every(frame => frame.id === first)).toBe(true);
      expect(d.frames.every(frame => frame.id === second)).toBe(true);
      for (const actor of [a, b, c, d]) room.onLeave(actor.client);
      expect(room["layoutDependencies"]().games).toEqual([]);
    },
  );

  it("indexes idle games without opening a match, scheduling a court or sending a frame", async () => {
    const source = container.layouts.active;
    const building = structuredClone(source.building);
    const ground = building.floors[0];
    const cabinet = building.floors[2].furniture.find(item => item.kind === "arcade-cabinet")!;
    for (const y of [11, 12, 14]) {
      for (let x = 35; x <= 42; x++) ground.furniture.push({ ...cabinet, x, y });
    }
    ground.solid = deriveCollision(ground);
    const published = { ...source, building: parseBuilding(building) };
    vi.spyOn(container.layouts, "active", "get").mockReturnValue(published);
    const clock = vi.spyOn(room.clock, "setInterval");
    room["stageLayout"](published).apply();
    const guest = await person("guest", { placedGames: true });
    expect(guest.frames).toHaveLength(0);
    expect(clock).not.toHaveBeenCalled();
    expect(room["layoutDependencies"]().games).toEqual([]);
    expect([...room["tables"].occupied()]).toEqual([]);
    expect([...room["pools"].occupied()]).toEqual([]);
  });

  // The west station seeds its puzzle from the wall time. A first rotation
  // can hand off to Columns or finish the whole window.
  it.each([
    { opening: "passes to Columns", wallMs: 1_740_000_000_000, status: "playing", turn: "columns" },
    { opening: "solves the window", wallMs: 1_740_000_000_032, status: "gameover", turn: null },
  ])("checks admission and isolates two Window Weave pairs when the first rotation $opening", async ({ wallMs, status, turn }) => {
    const source = container.layouts.active;
    const building = structuredClone(source.building);
    const floor = building.floors[2];
    const west = { ...WINDOW_WEAVE_TABLE, x: 38, y: 21 };
    const east = { ...WINDOW_WEAVE_TABLE, x: 43, y: 21 };
    floor.furniture = floor.furniture.filter(item => item.kind !== "pool-table" && item.kind !== "ping-pong-table");
    floor.furniture.push(west, east);
    floor.solid = deriveCollision(floor);
    const first = gameStation(floor.id, west)!, second = gameStation(floor.id, east)!;
    const published = { ...source, building: parseBuildingDraft(building) };
    vi.spyOn(container.layouts, "active", "get").mockReturnValue(published);
    room["stageLayout"](published).apply();
    const weave = { windowWeave: true } as const;
    const a = await person("a", weave), b = await person("b", weave);
    const c = await person("c", weave), d = await person("d", weave);
    const legacy = await person("legacy", { placedGames: true }), observer = await person("observer", weave);
    vi.spyOn(Date, "now").mockReturnValue(wallMs);
    const activity = vi.spyOn(container.presence, "activity");
    const clock = vi.spyOn(room.clock, "setInterval");
    legacy.join(first.id);
    expect(legacy.send).toHaveBeenCalledWith(S2C.TOAST, expect.objectContaining({ message: expect.stringContaining("Refresh") }));
    room["handleJoinGame"](observer.client, { gameId: first.id });
    observer.join("lounge:window-weave");
    expect(activity).not.toHaveBeenCalled();
    expect([...room["tables"].occupied()]).toEqual([]);

    room["handleSetStatus"](a.client, { state: "FOCUS" });
    activity.mockClear();
    a.join(first.id);
    expect(a.frames.at(-1)).toMatchObject({ status: "waiting", type: "window-weave", state: null });
    expect(room["layoutDependencies"]().games).toEqual([first]);
    c.join(second.id);
    b.join(first.id);
    d.join(second.id);
    observer.join(first.id);
    expect(room["layoutDependencies"]().games).toEqual([first, second]);
    expect(activity.mock.calls.map(([id]) => id)).toEqual(["a", "c", "b", "d"]);
    expect(clock).not.toHaveBeenCalled();
    const playing = a.frames.at(-1)!;
    expect(playing).toEqual(b.frames.at(-1));
    expect(playing.state).toMatchObject({ turn: "rows" });
    expect(playing.state).not.toHaveProperty("rotations");
    const seat = { ...a.snap };
    const secondGame = c.frames.at(-1);
    activity.mockClear();
    const move = { action: "rotate", line: 1, direction: "left" };
    a.control(move, first.id);
    b.control(move, first.id, playing.turnId);
    c.control(move, first.id, playing.turnId);
    expect(activity).not.toHaveBeenCalled();
    a.control(move, first.id, playing.turnId);
    a.control(move, first.id, playing.turnId);
    expect(activity.mock.calls.map(([id]) => id)).toEqual(["a"]);
    const updated = a.frames.at(-1)!;
    expect(updated).toEqual(b.frames.at(-1));
    expect(updated.turnId).toBeGreaterThan(playing.turnId!);
    const { target, panes: [left, middle, right, ...rest] } = playing.state as WindowWeaveState;
    expect(updated).toMatchObject({ status, state: { turn, target, panes: [middle, right, left, ...rest] } });
    if (turn === null) expect(updated.state).toMatchObject({ panes: target });
    expect(c.frames.at(-1)).toEqual(secondGame);
    expect(d.frames.at(-1)).toEqual(secondGame);
    expect(container.presence.getPresence("a")).toEqual({ state: "FOCUS", source: "MANUAL" });
    expect(a.snap).toEqual(seat);
    expect(observer.frames).toEqual([]);
    expect(legacy.frames).toEqual([]);
    room.onLeave(a.client);
    expect(b.frames.at(-1)).toMatchObject({ status: "waiting", player1: { sessionId: "b" }, state: null });
    b.leave(first.id);
    expect(room["layoutDependencies"]().games).toEqual([second]);
    d.leave(second.id);
    c.leave(second.id);
    expect(room["layoutDependencies"]().games).toEqual([]);
  });

  it.each([-30_000, 30_000])("keeps the same trajectory after a %i ms wall adjustment", async shift => {
    const a = await person("a"), b = await person("b");
    const seed = 1_740_000_000_000;
    const wall = vi.spyOn(Date, "now").mockReturnValue(seed);
    // Both players join between patches. Using the last patch as the
    // starting sample would incorrectly give this court a head start.
    elapsed += 13;
    a.join();
    b.join();

    const reference = container.tableGames.create();
    const station = container.tableGames.starter(gameId)!;
    const { player1, player2 } = a.frames.at(-1)!;
    reference.join(station, player1!, { wallMs: seed, elapsedMs: 0 });
    const expected = reference.join(station, player2!, { wallMs: seed, elapsedMs: 0 })!.game;
    expect(a.frames.at(-1)).toEqual(expected);

    let age = 0;
    const advance = (delta: number, adjustment: number) => {
      age += delta;
      elapsed += delta;
      wall.mockReturnValue(seed + age + adjustment);
      const sent = a.frames.length;
      room.broadcastPatch();
      const updates = reference.tick(age);
      expect(a.frames).toHaveLength(sent + updates.length);
      expect(a.frames.at(-1)).toEqual(expected);
      expect(b.frames.at(-1)).toEqual(expected);
    };
    for (let i = 0; i < 10; i++) advance(16, 0);
    const input = { dir: "up" };
    a.control(input, gameId, expected.turnId);
    expect(reference.input("a", { gameId, input, turnId: expected.turnId })).toEqual({});
    const before = a.frames.length;
    for (let i = 0; i < 50; i++) advance(16, shift);
    expect(a.frames).toHaveLength(before + 25);
    expect((a.frames.at(-1)!.state as PongState).paddle1Y).toBe(0);
    advance(500, shift);
    for (let i = 0; i < 100; i++) advance(16, 0);
  });

  it("keeps one interval for two active courts and sends frames only to their players", async () => {
    const source = container.layouts.active;
    const building = structuredClone(source.building);
    const ground = building.floors[0];
    const copy = { ...building.floors[2].furniture.find(el => el.kind === "ping-pong-table")!, x: 40, y: 13 };
    ground.furniture = ground.furniture.map(el => el.kind === "chess-table" ? copy : el);
    ground.solid = deriveCollision(ground);
    const other = gameStation(ground.id, copy)!.id;
    const published = { ...source, building: parseBuilding(building) };
    vi.spyOn(container.layouts, "active", "get").mockReturnValue(published);
    room["stageLayout"](published).apply();
    const a = await person("a"), b = await person("b");
    const c = await person("c", { placedGames: true }), d = await person("d", { placedGames: true });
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
    elapsed += 60;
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
    elapsed += 60;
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
    elapsed += 80;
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
    elapsed += 50;
    tick();
    const y = (b.frames.at(-1)!.state as PongState).paddle1Y;
    expect(y).toBeLessThan(160);
    expect(activity).toHaveBeenCalledTimes(48);
    activity.mockClear();
    for (let i = 0; i < 50; i++) a.control({ dir: "up" });
    a.control({ dir: "stop" }, gameId, turn);
    a.control({ dir: "stop" }, gameId, turn);
    now.mockReturnValue(time + 100);
    elapsed += 50;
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
