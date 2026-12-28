import {
  FloorNavigation, areaAt, entryFloor, floorById,
  type AreaType, type Building, type Floor, type MeetingInfo, type PlayerSnapshot, type TilePos,
} from "@pixeloffice/shared";

export interface Arrival extends TilePos {
  floorId: string;
}

/** The room supplies a fresh view for each synchronous decision. Only geometry
 * is cached. Two rooms sharing the same floor never share occupant state. */
export interface Occupancy {
  players: ReadonlyMap<string, Pick<PlayerSnapshot, "x" | "y" | "floorId">>;
  groundFloorId: string;
  mover?: string;
}

export interface ArrivalService {
  enter(building: Building, department: PlayerSnapshot["department"], room: Occupancy): Arrival | null;
  land(floor: Floor, target: TilePos, room: Occupancy): Arrival | null;
  returnHome(building: Building, home: Arrival, room: Occupancy): Arrival | null;
  areaFloor(building: Building, name: string, preferred: string): Floor | null;
  hasVenue(building: Building, name: string, kind: AreaType, preferred: string): boolean;
  meetingFloor(building: Building, meeting: MeetingInfo, preferred: string): Floor | null;
  seat(floor: Floor, name: string, index: number, room: Occupancy): Arrival | null;
}

export class ReachableArrivals implements ArrivalService {
  private readonly routes = new WeakMap<Floor, FloorNavigation>();

  private navigation(floor: Floor): FloorNavigation {
    let nav = this.routes.get(floor);
    if (!nav) {
      nav = new FloorNavigation(floor);
      this.routes.set(floor, nav);
    }
    return nav;
  }

  private free(floor: Floor, room: Occupancy): (x: number, y: number) => boolean {
    const occupied = new Set<number>();
    for (const [id, player] of room.players) {
      if (id !== room.mover && (player.floorId ?? room.groundFloorId) === floor.id) {
        occupied.add(player.y * floor.width + player.x);
      }
    }
    return (x, y) => !occupied.has(y * floor.width + x);
  }

  enter(building: Building, department: PlayerSnapshot["department"], room: Occupancy): Arrival | null {
    const floor = entryFloor(building);
    if (!floor) return null;
    const nav = this.navigation(floor);
    const free = this.free(floor, room);
    if (building.arrivalPolicy !== "reception-first") {
      for (const { department: team, seatX: x, seatY: y } of floor.desks) {
        if (team === department && nav.canStand(x, y) && free(x, y)) {
          return { floorId: floor.id, x, y };
        }
      }
    }
    const tile = nav.nearest(floor.spawn, free);
    return tile && { floorId: floor.id, ...tile };
  }

  land(floor: Floor, target: TilePos, room: Occupancy): Arrival | null {
    const tile = this.navigation(floor).nearest(target, this.free(floor, room));
    return tile && { floorId: floor.id, ...tile };
  }

  returnHome(building: Building, home: Arrival, room: Occupancy): Arrival | null {
    const floor = floorById(building, home.floorId);
    if (!floor) return null;
    // An edit can remove a former desk. A replacement must be on the same
    // floor, even when the entrance has moved since the session began.
    const origin = this.navigation(floor).canStand(home.x, home.y) ? home : floor.spawn;
    return this.land(floor, origin, room);
  }

  meetingFloor(building: Building, meeting: MeetingInfo, preferred: string): Floor | null {
    const { roomName, roomFloorId } = meeting;
    if (!roomName) return null;
    // Keep the older name-only resolution for legacy invitations. A qualified
    // invitation must never transport a person to a namesake on another floor.
    const floor = roomFloorId === undefined
      ? this.areaFloor(building, roomName, preferred) : floorById(building, roomFloorId);
    return floor?.areas.some(a => a.type === "MEETING_ROOM" && a.name === roomName) ? floor : null;
  }

  areaFloor(building: Building, name: string, preferred: string): Floor | null {
    // Legacy invitations supply a name. Prefer the local room, otherwise
    // require a unique target instead of choosing an arbitrary remote room.
    let candidate: Floor | null = null;
    let matches = 0;
    for (const floor of building.floors) {
      if (!Object.hasOwn(floor.anchors, name) || !floor.anchors[name].length) continue;
      if (floor.id === preferred) return floor;
      candidate = floor;
      matches++;
    }
    return matches === 1 ? candidate : null;
  }

  hasVenue(building: Building, name: string, kind: AreaType, preferred: string): boolean {
    // Resolve first, exactly like projection and publication. A wrong kind on
    // the preferred floor must not redirect an invitation to a namesake.
    const floor = this.areaFloor(building, name, preferred);
    if (!floor) return false;
    const matches = floor.areas.filter(area => area.name === name);
    if (matches.length !== 1 || matches[0].type !== kind) return false;
    const nav = this.navigation(floor);
    // Occupancy is room-local and transient. Only Join checks it.
    return floor.anchors[name].some(({ x, y }) => nav.canStand(x, y) && areaAt(floor, x, y) === matches[0]);
  }

  seat(floor: Floor, name: string, index: number, room: Occupancy): Arrival | null {
    if (!Object.hasOwn(floor.anchors, name)) return null;
    const points = floor.anchors[name];
    const nav = this.navigation(floor);
    const free = this.free(floor, room);
    // A preferred slot may be occupied by a walker or an NPC. Never spill a
    // meeting into a hallway, another meeting or an unrelated spawn marker.
    for (let i = 0; i < points.length; i++) {
      const { x, y } = points[(index + i) % points.length];
      if (nav.canStand(x, y) && free(x, y)) return { floorId: floor.id, x, y };
    }
    return null;
  }
}
