import { isDeepStrictEqual } from "node:util";
import type { Floor, PlayerSnapshot } from "@pixeloffice/shared";
import type { Arrival } from "../maps/arrival.service";
import type { indexFloors } from "../maps/office-floors";
import type { NpcService } from "./npc.service";

type Layout = ReturnType<typeof indexFloors>;
export interface Population {
  engines: Map<string, NpcService>;
  npcs: Map<string, PlayerSnapshot>;
}

export interface RoomPopulation {
  stage(next: Layout, current: Layout, engines: ReadonlyMap<string, NpcService>,
    players: ReadonlyMap<string, PlayerSnapshot>, homes: Iterable<Arrival>, now: number): Population;
}

export function npcKey(floorId: string, primaryId: string, id: string): string {
  return floorId === primaryId ? id : `${floorId}:${id}`;
}

/** Floor titles and display order have no bearing on a walk in progress. */
function sameRoutes(a: Floor, b: Floor): boolean {
  return a.width === b.width && a.height === b.height &&
    isDeepStrictEqual(a.spawn, b.spawn) && isDeepStrictEqual(a.solid, b.solid) &&
    isDeepStrictEqual(a.desks, b.desks) && isDeepStrictEqual(a.areas, b.areas) &&
    isDeepStrictEqual(a.anchors, b.anchors) && isDeepStrictEqual(a.portals, b.portals);
}

/** Prepare just the ambient portion of the roster. Humans stay in the live
 * map so departures and profile/presence changes during a write always win. */
export class OfficePopulation implements RoomPopulation {
  constructor(private readonly create: (floor: Floor, primary: boolean) => NpcService) {}

  stage(next: Layout, current: Layout, engines: ReadonlyMap<string, NpcService>,
    players: ReadonlyMap<string, PlayerSnapshot>, homes: Iterable<Arrival>, now: number): Population {
    const result: Population = { engines: new Map(), npcs: new Map() };
    const reserved = new Map<string, Set<number>>();
    const reserve = (id: string, x: number, y: number) => {
      const floor = next.floors.get(id);
      if (!floor) return;
      let cells = reserved.get(id);
      if (!cells) reserved.set(id, cells = new Set());
      cells.add(y * floor.width + x);
    };
    for (const p of players.values()) if (!p.isNpc) reserve(p.floorId ?? current.groundFloorId, p.x, p.y);
    for (const home of homes) reserve(home.floorId, home.x, home.y);

    for (const floor of next.floors.values()) {
      const old = current.floors.get(floor.id);
      const engine = engines.get(floor.id);
      const primary = floor.id === next.mainOfficeFloorId;
      if (engine && old && primary === (floor.id === current.mainOfficeFloorId) && sameRoutes(old, floor)) {
        result.engines.set(floor.id, engine);
        for (const id of engine.npcSessionIds()) {
          const key = npcKey(floor.id, next.mainOfficeFloorId, id);
          const snap = players.get(key);
          if (snap?.isNpc) result.npcs.set(key, snap);
        }
        continue;
      }

      const fresh = this.create(floor, primary);
      result.engines.set(floor.id, fresh);
      const cells = reserved.get(floor.id);
      for (const snap of fresh.spawnAll(now, (x, y) => cells?.has(y * floor.width + x) ?? false)) {
        const sessionId = npcKey(floor.id, next.mainOfficeFloorId, snap.sessionId);
        if (players.has(sessionId) && !players.get(sessionId)?.isNpc) throw new Error("Reserved session identifier");
        result.npcs.set(sessionId, { ...snap, sessionId, floorId: floor.id });
      }
    }
    return result;
  }
}
