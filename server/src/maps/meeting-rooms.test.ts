import { describe, expect, it } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { OfficeMeetingRooms } from "./meeting-rooms";

describe("meeting destinations", () => {
  it("uses anchor capacity, stable ties and the largest room for everyone or overflow", () => {
    const building = buildDefaultBuilding();
    const directory = new OfficeMeetingRooms(() => building);
    for (const [size, name] of [
      [1, "Cabin NW"], [6, "Cabin NW"], [7, "Meeting Room A"], [8, "Meeting Room A"],
      [9, "Meeting Room B"], [10, "Meeting Room B"], [11, "Meeting Room C"],
      [100, "Meeting Room C"], [0, "Meeting Room C"],
    ] as const) {
      expect(directory.choose(undefined, undefined, size)?.roomName).toBe(name);
    }
  });

  it("accepts a unique legacy name and follows the next publication without keeping old choices", () => {
    let building = buildDefaultBuilding();
    const directory = new OfficeMeetingRooms(() => building);
    expect(directory.choose("Cabin NE", undefined, 1)).toEqual({ roomName: "Cabin NE", roomFloorId: "floor-1" });
    expect(directory.choose("Coffee Area", undefined, 2)).toBeNull();
    expect(directory.choose("Cabin NE", ["floor-1"], 1)).toBeNull();
    expect(directory.choose("", "floor-1", 1)).toBeNull();
    building = { ...building, floors: [building.floors[0]] };
    expect(directory.list()).toEqual([]);
    expect(directory.choose("Cabin NE", undefined, 1)).toBeNull();
    expect(directory.choose(undefined, undefined, 1)).toEqual({ roomName: "" });
  });
});
