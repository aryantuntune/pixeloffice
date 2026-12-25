import type { Building, MeetingInfo, MeetingRoomOption } from "@pixeloffice/shared";

type Destination = Pick<MeetingInfo, "roomName" | "roomFloorId">;

export interface MeetingRooms {
  list(): readonly MeetingRoomOption[];
  /** No selection means automatic. Null means an invalid or ambiguous request.
   * An empty name in the result is an explicit calendar-only meeting. */
  choose(name: unknown, floorId: unknown, participants: number): Destination | null;
}

function destination(room?: MeetingRoomOption): Destination {
  return room ? { roomName: room.roomName, roomFloorId: room.roomFloorId } : { roomName: "" };
}

/** The active snapshot is immutable. A new publication swaps its identity. */
export class OfficeMeetingRooms implements MeetingRooms {
  private building?: Building;
  private rooms: MeetingRoomOption[] = [];

  constructor(private readonly active: () => Building) {}

  list(): readonly MeetingRoomOption[] {
    const building = this.active();
    if (building !== this.building) {
      this.rooms = building.floors.flatMap(floor => floor.areas.flatMap(area => {
        if (area.type !== "MEETING_ROOM" || !Object.hasOwn(floor.anchors, area.name)) return [];
        const seats = floor.anchors[area.name].length;
        return seats ? [{
          roomName: area.name, roomFloorId: floor.id, floorName: floor.name, floorIndex: floor.index, seats,
        }] : [];
      }));
      this.building = building;
    }
    return this.rooms;
  }

  choose(name: unknown, floorId: unknown, participants: number): Destination | null {
    const rooms = this.list();
    if (name !== undefined && name !== "") {
      const matches = rooms.filter(r => r.roomName === name && (floorId === undefined || r.roomFloorId === floorId));
      return matches.length === 1 ? destination(matches[0]) : null;
    }
    if (floorId !== undefined) return null;
    // Unknown group size (everyone) or overflow gets the largest room. Ties
    // keep floor and area order. These counts are capacity, not reservations.
    let largest: MeetingRoomOption | undefined;
    let fit: MeetingRoomOption | undefined;
    for (const room of rooms) {
      if (!largest || room.seats > largest.seats) largest = room;
      if (participants > 0 && room.seats >= participants && (!fit || room.seats < fit.seats)) fit = room;
    }
    return destination(fit ?? largest);
  }
}
