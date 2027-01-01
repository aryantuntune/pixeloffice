import { describe, expect, it, vi } from "vitest";
import { WINDOW_WEAVE_TABLE, buildDefaultBuilding, buildOfficeMap, deriveCollision, gameStation, parseBuilding } from "@pixeloffice/shared";
import { InteractionPrompts } from "./interactions";

describe("office interaction prompts", () => {
  const main = buildDefaultBuilding().floors[2];
  it.each([
    [43, 20, "pool", "Pool"], [37, 20, "ping-pong", "Table Tennis"],
    [34, 15, "connect-four", "Connect Four"], [44, 15, "tic-tac-toe", "Tic-Tac-Toe"],
  ] as const)("retains the starter control at (%s,%s)", (x, y, type, name) => {
    const show = vi.fn();
    const prompts = new InteractionPrompts(main, show);
    prompts.arrive({ x, y });
    const action = prompts.actionAt({ x, y });
    expect(action).toEqual({ gameId: "lounge:" + type, label: "Play " + name });
    expect(show).toHaveBeenLastCalledWith("Press [E] to play " + name, "lounge:" + type, action);
    expect(show.mock.calls[0][2]).toBe(action);
    expect(prompts.actionAt({ x: x + 1, y })).toBeUndefined();
    prompts.clear();
    expect(prompts.actionAt({ x, y })).toBeUndefined();
    expect(show).toHaveBeenLastCalledWith(null);
  });

  it("does not retain a board or game on a portal or during a floor transition", () => {
    const show = vi.fn(), prompts = new InteractionPrompts(main, show);
    const board = { x: 13, y: 12 };
    const portal = main.portals[0];
    const near = { x: portal.x - 1, y: portal.y };
    prompts.arrive(board);
    const action = prompts.actionAt(board);
    expect(action).toEqual({ department: "Engineering", label: "Open Engineering Whiteboard" });
    expect(show).toHaveBeenLastCalledWith("Press [E] to open the Engineering Whiteboard", undefined, action);
    prompts.arrive(near);
    expect(show).toHaveBeenLastCalledWith(expect.stringContaining("walk in"));
    expect(prompts.actionAt(near)).toBeUndefined();
    expect(prompts.actionAt(board)).toBeUndefined();
    prompts.arrive({ x: 44, y: 20 });
    prompts.arrive(portal);
    expect(prompts.actionAt(portal)).toBeUndefined();
    prompts.clear();
    expect(show).toHaveBeenLastCalledWith(null);
  });

  it("offers the authored game only at its current approach", () => {
    const floor = structuredClone(buildDefaultBuilding().floors[0]);
    const table = { ...WINDOW_WEAVE_TABLE, x: 38, y: 13 };
    floor.furniture = floor.furniture.map(f => f.kind === "chess-table" ? table : f);
    floor.solid = deriveCollision(floor);
    const show = vi.fn();
    const prompts = new InteractionPrompts(floor, show);
    const at = { x: 37, y: 13 };
    const station = gameStation(floor.id, table)!;
    prompts.arrive(at);
    const action = prompts.actionAt(at);
    expect(show).toHaveBeenLastCalledWith("Press [E] to play Window Weave", station.id, action);
    expect(action).toEqual({ gameId: station.id, label: "Play Window Weave" });
    prompts.arrive({ x: 1, y: 1 });
    expect(prompts.actionAt(at)).toBeUndefined();
    const moved = { ...table, x: 40 };
    floor.furniture = floor.furniture.map(f => f === table ? moved : f);
    floor.solid = deriveCollision(floor);
    const next = new InteractionPrompts(floor);
    next.arrive(at);
    expect(next.actionAt(at)).toBeUndefined();
  });

  it("hides missing or unsupported tables instead of showing the old prompt", () => {
    const f = structuredClone(main), point = { x: 43, y: 20 };
    f.furniture = f.furniture.filter(item => item.kind !== "pool-table");
    const prompts = new InteractionPrompts(f);
    prompts.arrive(point);
    expect(prompts.actionAt(point)).toBeUndefined();
    const lobby = new InteractionPrompts(buildDefaultBuilding().floors[0]);
    lobby.arrive({ x: 38, y: 12 });
    expect(lobby.actionAt({ x: 38, y: 12 })).toBeUndefined();
    const legacy = new InteractionPrompts(buildOfficeMap());
    legacy.arrive(point);
    expect(legacy.actionAt(point)).toEqual({ gameId: "lounge:pool", label: "Play Pool" });
  });

  it("requires room support for a moved table and retires its former alias and tile", () => {
    const original = { x: 43, y: 20 };
    const floor = structuredClone(main);
    const pool = floor.furniture.find(f => f.kind === "pool-table")!;
    pool.x = 42;
    pool.y = 24;
    floor.solid = deriveCollision(floor);
    const at = { x: 42, y: 23 };
    const oldRoom = new InteractionPrompts(floor);
    oldRoom.arrive(at);
    expect(oldRoom.actionAt(at)).toBeUndefined();
    const current = new InteractionPrompts(floor, undefined, true);
    current.arrive(original);
    expect(current.actionAt(original)).toBeUndefined();
    current.arrive(at);
    expect(current.actionAt(at)).toEqual({ gameId: gameStation(floor.id, pool)!.id, label: "Play Pool" });
    const lobby = new InteractionPrompts(buildDefaultBuilding().floors[0], undefined, true);
    lobby.arrive({ x: 38, y: 12 });
    expect(lobby.actionAt({ x: 38, y: 12 })).toMatchObject({ label: "Play Tic-Tac-Toe" });
  });

  it("accepts only the current arrival's choices, including the matching reply for a pending join", () => {
    const building = structuredClone(buildDefaultBuilding());
    const lobby = building.floors[0];
    const first = lobby.furniture.find(f => f.kind === "chess-table")!;
    lobby.furniture.push({ ...first, x: 40 });
    lobby.solid = deriveCollision(lobby);
    const show = vi.fn();
    const prompts = new InteractionPrompts(parseBuilding(building).floors[0], show, true);
    const at = { x: 39, y: 13 };
    prompts.arrive(at);
    const offer = prompts.actionAt(at);
    if (!offer || !("choices" in offer)) throw Error("Expected a shared approach");
    const [left, right] = offer.choices;
    expect(show).toHaveBeenLastCalledWith("Choose a table (2)", undefined, offer);
    expect(prompts.actionAt(at, { ...left })).toBeUndefined();
    expect(prompts.actionAt({ x: 39, y: 12 }, left)).toBeUndefined();
    expect(prompts.beginJoin(right, 1)).toBe(true);
    prompts.confirmJoin(left.gameId);
    expect(prompts.beginJoin(left, 2)).toBe(false);
    prompts.confirmJoin(right.gameId);
    expect(prompts.beginJoin(left, 2)).toBe(true);
    prompts.arrive(at);
    expect(prompts.actionAt(at, left)).toBeUndefined();
    expect(prompts.beginJoin(right, 5000)).toBe(false);
  });
});
