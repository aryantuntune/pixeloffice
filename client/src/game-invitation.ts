import {
  gameStation, playableStation, type Area, type GameStation,
} from "@pixeloffice/shared";
import type { WaitingSeat } from "./game-seats";
import { floorInteractions } from "./interactions";
import { MapPlaces, type PlaceView } from "./map-places";
import { GAME_NAMES } from "./station-actions";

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
