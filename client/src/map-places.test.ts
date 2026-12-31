import { describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { MapPlaces } from "./map-places";

function setup() {
  const building = buildDefaultBuilding();
  const floor = building.floors.find(entry => entry.index === 2)!;
  const view = { selfId: "self", floor, building };
  const places = new MapPlaces();
  places.update(view);
  return { places, floor, building, view };
}

describe("current floor places", () => {
  it("searches authored names and copies only the name and floor after selection", async () => {
    const { places, floor } = setup();
    const [place] = places.search("  ＬＯＵＮＧＥ ");
    expect(place.name).toBe("Lounge");
    expect(place.areas).toEqual([floor.areas.find(area => area.name === "Lounge")]);
    const write = vi.fn(async () => {});
    expect(await places.copy(write)).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    expect(places.select(place)).toBe(true);
    expect(await places.copy(write)).toBe("copied");
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith("Lounge · " + floor.name);
    expect(places.highlight).toBeUndefined();
    places.showOnMap();
    expect(places.highlight).toBe(place);
    places.clearSelection();
    expect(places.highlight).toBe(place);
    places.clearHighlight();
    expect(places.highlight).toBeUndefined();
  });

  it("keeps overlapping rooms distinct and treats repeated names as a single ambiguous result", async () => {
    const { places, floor, view } = setup();
    const original = floor.areas[0];
    const duplicate = { ...original, name: "  " + original.name.toLowerCase() + " ", x: original.x + 1 };
    const other = { ...original, name: "New room" };
    places.update({ ...view, floor: { ...floor, areas: [original, duplicate, other, { ...other, name: " " }] } });
    expect(places.search("")).toHaveLength(2);
    const [place] = places.search(original.name);
    expect(place.areas).toEqual([original, duplicate]);
    expect(place.meetingPoint).toBeUndefined();
    expect(places.search("new room")[0].meetingPoint).toBe("New room · " + floor.name);
    places.select(place);
    const write = vi.fn(async () => {});
    expect(await places.copy(write)).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    places.showOnMap();
    expect(places.highlight?.areas).toEqual([original, duplicate]);
  });

  it("prevents an ambiguous copy when two floors share a display name", () => {
    const { places, building, view, floor } = setup();
    const other = { ...building.floors[0], name: floor.name.toUpperCase() };
    places.update({ ...view, building: { ...building, floors: [floor, other] } });
    expect(places.search("lounge")[0].meetingPoint).toBeUndefined();
  });

  it("does not invent names from the summary, an unavailable floor or legacy geometry", () => {
    const { places, floor, view } = setup();
    for (const invalid of [
      { ...view, floor: null },
      { ...view, floor: { ...floor, id: undefined } },
      { ...view, floor: { ...floor, name: "Renamed" } },
      { ...view, building: null },
    ]) {
      places.update(invalid);
      expect(places.floorName).toBeUndefined();
      expect(places.search("")).toEqual([]);
    }
    places.update({ ...view, floor: { ...floor, areas: [] } });
    expect(places.floorName).toBe(floor.name);
    expect(places.search("")).toEqual([]);
  });

  it("retires the exact result on every new floor, publication or session, even with the same labels", () => {
    const { places, floor, view } = setup();
    for (const next of [
      { ...view, floor: { ...floor } },
      { ...view, building: { ...view.building } },
      { ...view, selfId: "new" },
    ]) {
      places.update(view);
      const prior = places.search("lounge")[0];
      places.select(prior);
      places.showOnMap();
      expect(places.update({ ...view })).toBe(false);
      expect(places.highlight).toBe(prior);
      expect(places.update(next)).toBe(true);
      expect(places.highlight).toBeUndefined();
      expect(places.selected).toBeUndefined();
      expect(places.select(prior)).toBe(false);
      expect(places.select(places.search("lounge")[0])).toBe(true);
    }
  });

  it("drops a late copy result after a new choice, even when the same place is chosen again", async () => {
    const { places, view, floor } = setup();
    const [place] = places.search("lounge");
    places.select(place);
    let finish!: () => void;
    const write = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const prior = places.copy(write);
    expect(await places.copy(write)).toBeUndefined();
    expect(write).toHaveBeenCalledOnce();
    places.select(place);
    finish();
    expect(await prior).toBeUndefined();
    const replaced = places.copy(write);
    places.update({ ...view, floor: { ...floor } });
    finish();
    expect(await replaced).toBeUndefined();
    places.select(places.search("lounge")[0]);
    expect(await places.copy(async () => { throw Error("denied"); })).toBe("manual");
  });
});
