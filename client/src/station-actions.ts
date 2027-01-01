import { playableStation, type GameStation, type GameType, type TilePos } from "@pixeloffice/shared";

export const GAME_NAMES: Record<GameType, string> = {
  pool: "Pool", "ping-pong": "Table Tennis", "tic-tac-toe": "Tic-Tac-Toe", "connect-four": "Connect Four",
  "window-weave": "Window Weave",
};

export type GameAction = Readonly<{ gameId: string; label: string }>;
export type TableChoices = Readonly<{ label: string; choices: readonly GameAction[] }>;

/** The nearest part of each solid footprint occupies a different adjacent
 * tile. Use screen directions, independent of the avatar's facing. */
function direction(table: GameStation, at: TilePos): string {
  const horizontal = at.x < table.x ? "right" : at.x >= table.x + table.w ? "left" : "";
  const vertical = at.y < table.y ? "lower" : at.y >= table.y + table.h ? "upper" : "";
  if (horizontal && vertical) return vertical + " " + horizontal;
  return horizontal || (vertical === "upper" ? "above" : "below");
}

export function tableAction(stations: readonly GameStation[], at: TilePos, placedGames: boolean):
  GameAction | TableChoices | undefined {
  const tables = stations.filter(s => playableStation(s, placedGames));
  if (!tables.length) return;
  // A new neighbour cannot take over E at an existing starter or puzzle.
  const previous = tables.findIndex(s => playableStation(s));
  if (previous > 0) tables.unshift(...tables.splice(previous, 1));
  const choices = tables.map(table => {
    const name = "Play " + GAME_NAMES[table.type];
    const duplicate = tables.some(other => other !== table && other.type === table.type);
    return { gameId: table.id, label: duplicate ? name + " · " + direction(table, at) : name };
  });
  if (choices.length === 1) return choices[0];
  return { label: "Choose a table (" + choices.length + ")", choices };
}
