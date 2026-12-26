import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, FloorNavigation, FloorInteractions, gameStation, validateLayout } from "@pixeloffice/shared";
import { TEX } from "./textures";
import { wallFinish } from "./wall-faces";

describe("Daylight Workshop", () => {
  it("keeps glass on the interiors of meeting partitions and solid posts at corners", () => {
    const room = { name: "Meet", type: "MEETING_ROOM" as const, x: 3, y: 2, w: 6, h: 4 };
    const finish = wallFinish({ width: 15, height: 9, areas: [room] });
    expect(finish(5, 2)).toBe(TEX.partition);
    expect(finish(8, 3)).toBe(TEX.partition);
    expect(finish(3, 2)).toBe(TEX.wall);
    expect(finish(8, 5)).toBe(TEX.wall);
    expect(finish(6, 0)).toBe(TEX.wallWindow);
    expect(finish(1, 8)).toBe(TEX.wall);
  });
  it("keeps every new-hire desk and existing board/game prompt usable across all floors", () => {
    const plan = buildDefaultBuilding();
    expect(validateLayout(plan)).toEqual([]);
    expect(plan.floors.map(f => f.desks.length)).toEqual([0, 8, 28]);
    for (const floor of plan.floors) {
      const nav = new FloorNavigation(floor), interactions = new FloorInteractions(floor);
      for (const desk of floor.desks) expect(nav.canStand(desk.seatX, desk.seatY)).toBe(true);
      for (const item of floor.furniture) {
        const station = gameStation(floor.id, item);
        if (station) expect(interactions.accessible(station)).toBe(true);
        if (item.kind !== "whiteboard") continue;
        const room = floor.areas.find(a => item.x >= a.x && item.y >= a.y && item.x < a.x+a.w && item.y < a.y+a.h);
        if (room?.department) expect(interactions.boardAccessible(item, room.department)).toBe(true);
      }
    }
  });
});
