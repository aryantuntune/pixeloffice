import type { Building } from "@pixeloffice/shared";
import { officeFloorId } from "./live-dependencies";

/** All map lookups for a room are derived from the same published snapshot. */
export function indexFloors(building: Building) {
  const floors = new Map(building.floors.map(f => [f.id, f]));
  const ground = building.floors.find(f => f.index === 0) ?? building.floors[0];
  return { building, floors, groundFloorId: ground.id, mainOfficeFloorId: officeFloorId(building) };
}
