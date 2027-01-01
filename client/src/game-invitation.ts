import {
  gameStation, playableStation, POOL_AI_SESSION_ID, type ActiveGame, type Area, type GameStation, type GameType,
} from "@pixeloffice/shared";
import { floorInteractions } from "./interactions";
import { MapPlaces, type PlaceView } from "./map-places";
import { GAME_NAMES } from "./station-actions";

export interface WaitingSeat {
  readonly id: string;
  readonly type: GameType;
  readonly turnId: number;
  readonly selfId: string;
  readonly seat: "player1" | "player2";
}

/** Only a current, confirmed lone human seat can offer a partner invitation. */
export function waitingSeat(game: ActiveGame, selfId: string): WaitingSeat | undefined {
  const { id, type, turnId, player1, player2 } = game;
  if (game.status !== "waiting" || game.vsAi || !selfId || selfId === POOL_AI_SESSION_ID ||
      typeof turnId !== "number" || !Number.isSafeInteger(turnId) || turnId < 1) return;
  if (player1?.sessionId === selfId && player2 === null) return { id, type, turnId, selfId, seat: "player1" };
  if (player2?.sessionId === selfId && player1 === null) return { id, type, turnId, selfId, seat: "player2" };
}

export function sameWait(a: WaitingSeat, b: WaitingSeat): boolean {
  return a.id === b.id && a.type === b.type && a.turnId === b.turnId && a.selfId === b.selfId && a.seat === b.seat;
}

function overlaps(area: Area, table: GameStation) {
  return table.x < area.x + area.w && table.x + table.w > area.x &&
    table.y < area.y + area.h && table.y + table.h > area.y;
}

function meetingPoint(wait: WaitingSeat, view: PlaceView, placedGames: boolean) {
  const { floor, building } = view;
  if (!floor?.id || !building || wait.selfId !== view.selfId) return;
  const index = floorInteractions(floor);
  const table = index.get(wait.id);
  if (!table || table.type !== wait.type || !playableStation(table, placedGames) || !index.accessible(table)) return;
  const areas = floor.areas.filter(area => overlaps(area, table));
  const area = areas[0];
  if (areas.length !== 1 || table.x < area.x || table.x + table.w > area.x + area.w ||
      table.y < area.y || table.y + table.h > area.y + area.h) return;

  // A named room with two playable copies cannot identify the intended table.
  for (const item of floor.furniture) {
    const other = gameStation(floor.id, item);
    if (other && other.id !== table.id && other.type === table.type && overlaps(area, other) &&
        playableStation(other, placedGames) && index.accessible(other)) return;
  }
  const places = new MapPlaces();
  places.update(view);
  return places.search("").find(place => place.areas.includes(area))?.meetingPoint;
}

export function invitationText(wait: WaitingSeat, view: PlaceView, placedGames: boolean): string {
  const point = meetingPoint(wait, view, placedGames);
  return "Anyone up for a game of " + GAME_NAMES[wait.type] + (point ? " at " + point : "") + "?";
}
