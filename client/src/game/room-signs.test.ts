import { describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, parseBuilding, TILE, validateLayout } from "@pixeloffice/shared";
import { arrivalTiles } from "../floor-display";
import { fitSign, portalSign, roomSign, signPlanner, signText } from "./room-signs";

function landing(toX: number, toY: number, room?: string) {
  const floor = (id: string, index: number) => ({
    id, index, name: id, width: 14, height: 14, spawn: { x: 1, y: 1 },
    walls: [], furniture: [], desks: [],
    areas: !index && room ? [{ type: "MEETING_ROOM", name: room, x: 1, y: 1, w: 2, h: 4 }] : [],
    anchors: !index && room ? { [room]: [{ x: 2, y: 3 }] } : {},
    solid: Array.from({ length: 14 }, () => Array(14).fill(false)),
    portals: [{ x: 6, y: 6, kind: "elevator", toFloorId: index ? "ground" : "upper",
      toX: index ? toX : 4, toY: index ? toY : 6 }],
  });
  const building = parseBuilding({ id: "small", name: "Workshop", entryFloorId: "ground",
    floors: [floor("ground", 0), floor("upper", 1)] });
  expect(validateLayout(building)).toEqual([]);
  return building;
}

describe("physical floor signage", () => {
  it("shortens room and lift labels at visible character boundaries", () => {
    expect(signText("Reception", 5)).toBe("Rece…");
    expect(signText("🪴 HQ", 4)).toBe("🪴 HQ");
    expect(signText("A🌿BCD", 3)).toBe("A🌿…");
    expect(signText("👩🏽‍💻 Team", 2)).toBe("👩🏽‍💻…");
    expect(signText("Cafe\u0301 lounge", 5)).toBe("Cafe\u0301…");
    expect(signText("A".repeat(21) + "🌿 BC", 23)).toBe("A".repeat(21) + "🌿…");
  });

  it("fits plain CJK and emoji on engines without Segmenter but avoids guessing joined sequences", async () => {
    vi.resetModules();
    vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
    try {
      const fallback = await import("./room-signs");
      expect(fallback.signText("A🌿BCD", 3)).toBe("A🌿…");
      expect(fallback.signText("A𝄞BCD", 3)).toBe("A𝄞…");
      expect(fallback.signText("Lift ↓ Workshop", 8)).toBe("Lift ↓ …");
      expect(fallback.signText("🏭工程中心", 4)).toBe("🏭工程…");
      for (const title of ["👩🏽‍💻 Team", "Cafe\u0301 lounge", "🏴‍☠️ Crew", "🇮🇳 India", "👍🏾 Team"]) {
        expect(fallback.signText(title, 3)).toBe(title);
      }
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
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
    const building = buildDefaultBuilding();
    const { floors } = building;
    let count = 0;
    for (const floor of floors) {
      const place = signPlanner(floor, floor.portals, arrivalTiles(building, floor.id));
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

  it.each([[6, 7], [6, 8], [3, 8]])("keeps the lift sign clear of a rider arriving at (%i, %i)", (x, y) => {
    const building = landing(x, y), before = JSON.stringify(building);
    const floor = building.floors[0];
    const arrivals = arrivalTiles(building, floor.id);
    expect(arrivals).toEqual([{ x, y }]);
    const plan = signPlanner(floor, floor.portals, arrivals);
    const point = portalSign(plan, floor, floor.portals[0], 120);
    // The direct landing or the name and icon row occupy pad.y + 1.
    expect(point?.y).toBe(4.5 * TILE);
    expect(JSON.stringify(building)).toBe(before);
  });

  it("protects a landing and name row from other signs, without reserving the whole floor", () => {
    const building = landing(0, 8), floor = building.floors[0];
    const plan = signPlanner(floor, floor.portals, arrivalTiles(building, floor.id));
    expect(plan({ x: 0, y: 8, w: 1, h: 1 }, TILE)).toBeNull();
    expect(plan({ x: 2, y: 7, w: 2, h: 1 }, 50)).toBeNull();
    expect(plan({ x: 10, y: 7, w: 2, h: 1 }, 50)).not.toBeNull();
  });

  it.each([
    ["产品研发与质量控制", "产品研…"],
    ["👩🏽‍💻".repeat(10), "👩🏽‍💻👩🏽‍💻👩🏽‍💻…"],
    ["e\u0301".repeat(10), "E\u0301E\u0301E\u0301…"],
  ])("fits measured graphemes in a two-tile room (%s)", (name, expected) => {
    const building = landing(6, 7, name), floor = building.floors[0];
    const area = floor.areas[0];
    const glyphs = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const label = {
      text: roomSign(area).text,
      get width() { return 10 + Array.from(glyphs.segment(this.text)).length * 12; },
      setText(text: string) { this.text = text; },
    };
    expect(label.width).toBeGreaterThan(area.w * TILE);
    expect(fitSign(label, area.w * TILE)).toBe(true);
    expect(label.text).toBe(expected);
    const plan = signPlanner(floor, floor.portals, arrivalTiles(building, floor.id));
    expect(plan(area, label.width)).toEqual({ x: 2 * TILE, y: 1.5 * TILE });
    expect(fitSign(label, 20)).toBe(false);
  });

  it("leaves a fitting label and its texture untouched", () => {
    const label = { text: "LOBBY", width: 50, setText() { throw new Error("unexpected redraw"); } };
    expect(fitSign(label, 50)).toBe(true);
  });

  it.each([
    [6, 7], [0, 4], [13, 4],
  ])("fits a mixed-script destination at x=%i in the actual %i-tile span", (x, cells) => {
    const building = landing(4, 6);
    const floor = building.floors[0];
    const pad = floor.portals[0];
    pad.x = x;
    pad.label = "🏭🔧产品研发质量控制与工程技术服务中心部门🌿";
    expect(validateLayout(building)).toEqual([]);
    const saved = JSON.stringify(building);
    const glyphs = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const label = {
      text: signText(pad.label, 23),
      get width() { return 8 + Array.from(glyphs.segment(this.text)).length * 10; },
      setText(value: string) { this.text = value; },
    };
    expect(label.width).toBeGreaterThan(cells * TILE);
    const plan = signPlanner(floor, floor.portals, arrivalTiles(building, floor.id));
    const point = portalSign(plan, floor, pad, label);
    expect(point?.y).toBe(7.5 * TILE);
    expect(label.text).toBe(signText(pad.label, Math.floor((cells * TILE - 8) / 10)));
    expect(label.width).toBeLessThanOrEqual(cells * TILE);
    expect(point!.x - label.width / 2).toBeGreaterThanOrEqual(0);
    expect(point!.x + label.width / 2).toBeLessThanOrEqual(floor.width * TILE);
    expect(JSON.stringify(building)).toBe(saved);
  });

  it("uses a clear full row before shortening and never draws over a blocked row", () => {
    const floor = landing(4, 6).floors[0];
    const pad = floor.portals[0];
    const label = {
      text: "Workshop",
      get width() { return this.text.length * 20; },
      setText(value: string) { this.text = value; },
    };
    const obstacle = { x: 6, y: 7 };
    const plan = signPlanner(floor, [pad, obstacle]);
    expect(portalSign(plan, floor, pad, label)?.y).toBe(4.5 * TILE);
    expect(label.text).toBe("Workshop");
    expect(portalSign(plan, floor, pad, label)?.y).toBe(7.5 * TILE);
    expect(label.text).toBe("Wor…");
    const full = Array.from({ length: 7 }, (_, i) => [{ x: 3 + i, y: 7 }, { x: 3 + i, y: 4 }]).flat();
    expect(portalSign(signPlanner(floor, full), floor, pad, label)).toBeNull();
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
