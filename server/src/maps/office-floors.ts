import type { Building } from "@pixeloffice/shared";
import { interactionsFor } from "./floor-interactions";
import { officeFloorId } from "./live-dependencies";

/** All map lookups for a room are derived from the same published snapshot. */
export function indexFloors(building: Building) {
  const floors = new Map(building.floors.map(f => [f.id, f]));
  const ground = building.floors.find(f => f.index === 0) ?? building.floors[0];
  const interactions = new Map(building.floors.map(f => [f.id, interactionsFor(f)]));
  function findStation(id: string) {
    for (const index of interactions.values()) {
      const station = index.get(id);
      if (station) return station;
    }
  }
  return { building, floors, interactions, findStation, groundFloorId: ground.id, mainOfficeFloorId: officeFloorId(building) };
}
