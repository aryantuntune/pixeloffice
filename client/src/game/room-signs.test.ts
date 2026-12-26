import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, TILE } from "@pixeloffice/shared";
import { portalSign, roomSign, signPlanner, signText } from "./room-signs";

describe("physical floor signage", () => {
  it("shortens room and lift labels at visible character boundaries", () => {
    expect(signText("Reception", 5)).toBe("Rece…");
    expect(signText("🪴 HQ", 4)).toBe("🪴 HQ");
    expect(signText("A🌿BCD", 3)).toBe("A🌿…");
    expect(signText("👩🏽‍💻 Team", 2)).toBe("👩🏽‍💻…");
    expect(signText("Cafe\u0301 lounge", 5)).toBe("Cafe\u0301…");
    expect(signText("A".repeat(21) + "🌿 BC", 23)).toBe("A".repeat(21) + "🌿…");
  });

  it("keeps the starter lettering but draws Unicode room names in one shaped run", () => {
    expect(roomSign({ name: "Meeting Room A", w: 9 })).toEqual({ text: "MEETING ROOM A", letterSpacing: 0.8 });
    expect(roomSign({ name: "Reception", w: 2 })).toEqual({ text: "RECEP…", letterSpacing: 0.8 });
    expect(roomSign({ name: "North Studio 👩🏽‍💻 Cafe\u0301", w: 9 })).toEqual({
      text: "NORTH STUDIO 👩🏽‍💻 CAFE\u0301", letterSpacing: 0,
    });
    expect(roomSign({ name: "Cafe\u0301", w: 2 }).letterSpacing).toBe(0);
    expect(roomSign({ name: "Meet🌿 annex", w: 2 })).toEqual({ text: "MEET🌿…", letterSpacing: 0 });
  });

  it("keeps all four lift signs clear of the landing, name and badge rows", () => {
    const { floors } = buildDefaultBuilding();
    let count = 0;
    for (const floor of floors) {
      const place = signPlanner(floor, floor.portals);
      for (const area of floor.areas) place(area, area.name.length * 8 + 12);
      const arrivals = floors.flatMap(f => f.portals).filter(p => p.toFloorId === floor.id);
      for (const pad of floor.portals) {
        const point = portalSign(place, floor, pad, 120);
        expect(point, pad.label).not.toBeNull();
        for (const landing of arrivals) expect(point!.y).toBeGreaterThan((landing.toY + 1) * TILE);
        count++;
      }
    }
    expect(count).toBe(4);
  });

  it("uses a free upper row at an edge, or omits the sign when both rows are full", () => {
    const floor = buildDefaultBuilding().floors[0];
    const pad = { x: 2, y: 4 };
    const map = { ...floor, width: 5, height: 5, furniture: [] };
    const place = signPlanner(map, [pad]);
    expect(portalSign(place, map, pad, 5 * TILE)?.y).toBe(2.5 * TILE);
    expect(portalSign(place, map, pad, TILE)).toBeNull();
    const covered = { ...map, furniture: [{ x: 0, y: 2, w: 5, h: 1, kind: "sofa" as const, solid: true }] };
    expect(portalSign(signPlanner(covered, [pad]), covered, pad, TILE)).toBeNull();
  });

  it("places each starter sign completely away from furnishings and retains actual room names", () => {
    for (const floor of buildDefaultBuilding().floors) {
      const plan = signPlanner(floor, floor.portals);
      for (const area of floor.areas) {
        const width = area.name.length * 8 + 12;
        const pos = plan(area, width);
        expect(pos, area.name).not.toBeNull();
        const { x, y } = pos!;
        for (const f of floor.furniture) {
          if (f.kind === "door-mat" || f.kind === "rug") continue;
          const collision = x + width / 2 > f.x * TILE && x - width / 2 < (f.x + f.w) * TILE &&
            y >= f.y * TILE && y < (f.y + f.h) * TILE;
          expect(collision, area.name + " under " + f.kind).toBe(false);
        }
      }
    }
  });
  it("declines impossible placements without altering authored geometry or colliding signs", () => {
    const floor = buildDefaultBuilding().floors[0];
    const before = JSON.stringify(floor), place = signPlanner(floor, floor.portals);
    const one = {x: 24, y: 20, w: 1, h: 1};
    const imported = signPlanner(floor, [one]);
    expect(imported(one, 12)).toBeNull(); // a portal need not have associated elevator art
    expect(place(one, TILE + 1)).toBeNull();
    expect(place(one, 12)).not.toBeNull();
    expect(place(one, 12)).toBeNull();
    expect(JSON.stringify(floor)).toBe(before);
  });
});
