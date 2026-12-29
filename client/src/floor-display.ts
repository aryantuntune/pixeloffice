import {
  areaAt, buildOfficeMap, floorById, type Building, type Floor, type OfficeMap, type PlayerSnapshot, type TilePos,
  type WelcomePayload,
} from "@pixeloffice/shared";

/** Only the pre-multifloor map and its players have no floor ID. */
export type DisplayFloor = OfficeMap & Partial<Pick<Floor, "id" | "name" | "portals">>;

export function legacyMap(welcome: WelcomePayload): OfficeMap | null {
  if (welcome.building !== undefined || welcome.self.floorId !== undefined ||
      welcome.players.some(p => p.floorId !== undefined)) return null;
  return buildOfficeMap();
}

/** A tile can be valid for display even when it's occupied or no longer walkable. */
export function onFloor(floor: DisplayFloor | null, player: PlayerSnapshot): boolean {
  const { floorId, x, y } = player;
  return !!floor && floor.id === floorId && Number.isInteger(x) && Number.isInteger(y)
    && x >= 0 && x < floor.width && y >= 0 && y < floor.height;
}

export function areaNameFor(floor: DisplayFloor | null, player?: PlayerSnapshot): string | null {
  if (!floor || !player || !onFloor(floor, player)) return null;
  return areaAt(floor, player.x, player.y)?.name ?? "Hallway";
}

/** Identify the actual authored lounge, including when it has been renamed. */
export function loungeAt(floor: DisplayFloor | null, player?: PlayerSnapshot) {
  if (!floor || !player || !onFloor(floor, player)) return null;
  const area = areaAt(floor, player.x, player.y);
  return area?.type === "LOUNGE" ? area : null;
}

/** A landing is authored on the source floor. It need not be adjacent to
 * a return portal, or paired with one. Keep it out of the saved floor. */
export function arrivalTiles(building: Building, floorId: string): TilePos[] {
  const tiles: TilePos[] = [];
  for (const floor of building.floors) {
    for (const p of floor.portals) {
      if (p.toFloorId === floorId) tiles.push({ x: p.toX, y: p.toY });
    }
  }
  return tiles;
}

/** Generate missing hints from this revision's names, preserving authored text and the source document. */
export function displayFloor(building: Building, floor: Floor): Floor {
  if (floor.portals.every(p => p.label !== undefined)) return floor;
  const portals = floor.portals.map(p => {
    if (p.label !== undefined) return p;
    const destination = floorById(building, p.toFloorId)?.name;
    const kind = p.kind === "stairs" ? "Stairs" : "Elevator";
    return { ...p, label: destination ? kind + " → " + destination : kind };
  });
  return { ...floor, portals };
}
