import { describe, expect, it } from "vitest";
import {
  buildDefaultBuilding, deriveCollision, FloorInteractions, gameStation, parseBuilding, STARTER_TABLES,
  type Furniture,
} from "@pixeloffice/shared";
import { tableAction } from "./station-actions";

describe("game choices at a shared approach", () => {
  it("distinguishes original lobby furniture and a second table to its right", () => {
    const building = structuredClone(buildDefaultBuilding());
    const lobby = building.floors[0];
    const first = lobby.furniture.find(f => f.kind === "chess-table")!;
    const second = { ...first, x: 40 };
    lobby.furniture.push(second);
    lobby.solid = deriveCollision(lobby);
    const at = { x: 39, y: 13 };
    const interaction = new FloorInteractions(parseBuilding(building).floors[0]).at(at.x, at.y);
    if (interaction?.kind !== "games") throw Error("Expected two tables");
    expect(tableAction(interaction.choices, at, false)).toBeUndefined();
    expect(tableAction(interaction.choices, at, true)).toEqual({
      label: "Choose a table (2)",
      choices: [
        { label: "Play Tic-Tac-Toe · left", gameId: gameStation(lobby.id, first)!.id },
        { label: "Play Tic-Tac-Toe · right", gameId: gameStation(lobby.id, second)!.id },
      ],
    });
  });

  it("keeps the existing E action when a new cabinet sorts before Table Tennis", () => {
    const building = structuredClone(buildDefaultBuilding());
    const floor = building.floors[2];
    const cabinet = { ...floor.furniture.find(f => f.kind === "arcade-cabinet")!, x: 36, y: 21 };
    floor.furniture.push(cabinet);
    floor.solid = deriveCollision(floor);
    const at = { x: 37, y: 21 };
    const interaction = new FloorInteractions(parseBuilding(building).floors[2]).at(at.x, at.y);
    if (interaction?.kind !== "games") throw Error("Expected two tables");
    const first = { gameId: "lounge:ping-pong", label: "Play Table Tennis" };
    expect(tableAction(interaction.choices, at, false)).toEqual(first);
    expect(tableAction(interaction.choices, at, true)).toEqual({
      label: "Choose a table (2)",
      choices: [first, { gameId: gameStation(floor.id, cabinet)!.id, label: "Play Connect Four" }],
    });
  });

  it("names all eight neighbours in map order and omits a resized decoration", () => {
    const at = { x: 8, y: 8 };
    const furniture: Furniture[] = [
      [8, 7], [7, 8], [9, 8], [8, 9], [7, 7], [9, 7], [7, 9], [9, 9],
    ].map(([x, y]) => ({ x, y, w: 1, h: 1, kind: "chess-table", solid: true }));
    const stations = furniture.map(table => gameStation("annex", table)!);
    const action = tableAction(stations, at, true);
    if (!action || !("choices" in action)) throw Error("Expected a selection");
    expect(action.label).toBe("Choose a table (8)");
    expect(action.choices.map(c => c.label)).toEqual([
      "above", "left", "right", "below", "upper left", "upper right", "lower left", "lower right",
    ].map(dir => "Play Tic-Tac-Toe · " + dir));
    const pool = STARTER_TABLES.find(table => table.type === "pool")!;
    const rotated = gameStation("annex", { ...pool, x: 9, y: 8, w: 2, h: 3, solid: true })!;
    expect(tableAction([stations[1], rotated], at, true)).toEqual({
      gameId: stations[1].id, label: "Play Tic-Tac-Toe",
    });
  });
});
