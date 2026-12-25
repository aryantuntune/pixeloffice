import { isWalkable, type Floor, type MovePayload, type TilePos } from "@pixeloffice/shared";

export function matchesView(floorId: string, revision: number, move: MovePayload): boolean {
  return (move.floorId === undefined || move.floorId === floorId) &&
    (move.layoutRevision === undefined || move.layoutRevision === revision);
}

/** Test the reported step against the current publication. An in-flight
 * step can still look valid on a new floor or lead into a newly added lift.
 * An older client may omit its view of the floor and revision. */
export function validStep(
  floor: Floor, revision: number, from: TilePos, move: MovePayload | null | undefined,
): boolean {
  if (!move || !matchesView(floor.id, revision, move)) return false;
  const { x, y, dir } = move;
  return Number.isInteger(x) && Number.isInteger(y) &&
    (dir === "up" || dir === "down" || dir === "left" || dir === "right") &&
    isWalkable(floor, x, y) && Math.abs(from.x - x) + Math.abs(from.y - y) <= 1;
}
