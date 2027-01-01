import { describe, expect, it, vi } from "vitest";
import { WINDOW_WEAVE_TABLE, buildDefaultBuilding, buildOfficeMap, deriveCollision, gameStation } from "@pixeloffice/shared";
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
    const floor = buildDefaultBuilding().floors[0];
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
});
