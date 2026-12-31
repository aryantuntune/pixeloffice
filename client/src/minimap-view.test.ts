import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, PresenceState, type PlayerSnapshot } from "@pixeloffice/shared";
import { markers, minimapCollapsed, minimapFrame, minimapPreference, minimapWall, nearestMarker } from "./minimap-view";

const base = buildDefaultBuilding().floors[0];
const self: PlayerSnapshot = {
  sessionId: "one", userId: "local", name: "Local", department: "Design", avatarId: "ruby",
  dir: "up", x: 0, y: 0, presence: PresenceState.AVAILABLE, source: "SYSTEM", floorId: base.id,
};
const wide = { width: 1440, height: 900, top: 64, dpr: 1 };
const compact = { width: 700, height: 320, top: 108, dpr: 3 };
const phone = { width: 320, height: 568, top: 161, dpr: 4 };

describe("minimap projection", () => {
  it("reserves the taller Places header only on an open map", () => {
    const normal = minimapFrame(base, wide);
    const places = minimapFrame(base, wide, false, true);
    expect(places.sidebarBottom).toBe(normal.sidebarBottom + 12);
    expect(minimapFrame(base, wide, true, true)).toEqual(minimapFrame(base, wide, true));
    const short = minimapFrame(base, compact, false, true);
    expect(short.showPlaces).toBe(true);
    expect(short.height + 46).toBe(minimapFrame(base, compact).height + 34);
    const limited = { ...compact, height: compact.top + 114 + 54 };
    expect(minimapFrame(base, limited, false, true)).toEqual(minimapFrame(base, limited));
  });

  it.each([[1, 128], [128, 1], [1, 1], [80, 60], [128, 128]])(
    "fits %i × %i on wide, short and narrow screens without stretching or cropping markers", (width, height) => {
      const floor = { ...base, width, height };
      for (const viewport of [wide, compact, phone, { ...wide, dpr: 1.25 }]) {
        const frame = minimapFrame(floor, viewport);
        expect(frame.pixelsWide).toBeLessThanOrEqual(528);
        expect(frame.pixelsHigh).toBeLessThanOrEqual(456);
        expect(frame.pixelsWide).toBe(Math.round(176 * Math.min(3, viewport.dpr)));
        expect(frame.width - frame.left * 2).toBeCloseTo(width * frame.scale);
        expect(frame.height - frame.top * 2).toBeCloseTo(height * frame.scale);
        expect(viewport.height - 104 - 34 - frame.height).toBeGreaterThanOrEqual(viewport.top);
        for (const x of [0, width - 1]) for (const y of [0, height - 1]) {
          const points = markers(floor, frame, [{ ...self, x, y }], self.sessionId, false);
          const [dot] = points;
          expect(Math.min(dot.x, dot.y, frame.width - dot.x, frame.height - dot.y)).toBeGreaterThan(4);
          const rect = { width: frame.width / 2, height: frame.height * 1.5, left: 31, top: 48 };
          expect(nearestMarker(points, frame, rect, 31 + dot.x / 2, 48 + dot.y * 1.5)).toBe(self.sessionId);
        }
      }
    },
  );

  it("keeps a short desktop roster readable next to the map", () => {
    const short = { ...wide, width: 1024, height: 560 };
    const frame = minimapFrame(base, short);
    expect(frame.beside).toBe(true);
    expect(short.height - short.top - frame.sidebarBottom).toBeGreaterThanOrEqual(320);
    expect(minimapFrame(base, { ...short, height: 720 }).beside).toBe(false);
  });

  it("keeps the local avatar and its next full tile clear on short desktops", () => {
    for (const width of [821, 888, 960, 1024, 1140, 1280]) {
      for (const height of [501, 540, 600]) {
        const frame = minimapFrame(base, { ...wide, width, height });
        // Side by side uses 288 CSS px for the rail, margin and gutter.
        const leftEdge = width - (frame.beside ? 288 : 12) - frame.width - 2;
        expect(leftEdge).toBeGreaterThanOrEqual(width / 2 + 96);
        expect(frame.width).toBeGreaterThanOrEqual(112);
        expect(height - wide.top - frame.sidebarBottom).toBeGreaterThanOrEqual(160);
      }
    }
  });

  it("leaves room for Team and frees more space when folded", () => {
    const normal = minimapFrame(base, wide);
    expect(normal.beside).toBe(false);
    expect(normal.sidebarBottom).toBeGreaterThan(104 + 34 + normal.height);
    expect(minimapFrame(base, wide, true).sidebarBottom).toBe(normal.sidebarBottom - normal.height);
    expect(minimapFrame(base, compact).beside).toBe(false);
    expect(minimapFrame(base, phone).beside).toBe(false);
  });

  it("folds first-visit compact views, preserving explicit legacy choices through rotation and resizing", () => {
    for (const [w,h,fold] of [[320,568,true],[390,844,true],[740,360,true],[820,900,true],[1440,900,false]] as const) {
      expect(minimapCollapsed(minimapPreference(null),w,h)).toBe(fold);
      expect(minimapCollapsed(minimapPreference("invalid"),w,h)).toBe(fold);
      expect(minimapCollapsed(minimapPreference("1"),w,h)).toBe(true);
      expect(minimapCollapsed(minimapPreference("0"),w,h)).toBe(false);
    }
    expect(minimapFrame(base, phone, true).width).toBeLessThan(minimapFrame(base, phone).width);
    // Preserve #39's wide, short projection and its desktop layout.
    expect(minimapFrame(base, wide, true).width).toBe(minimapFrame(base, wide).width);
  });

  it("matches the nearest visible player, with self on top for a tie, and ignores missing or collapsed hits", () => {
    const box = minimapFrame(base, wide);
    const rect = { width: box.width, height: box.height, top: 0, left: 0 };
    const others = [
      { ...self, sessionId: "bot", isNpc: true }, { ...self, sessionId: "next", x: 1 },
      { ...self, sessionId: "remote", floorId: "other" }, { ...self, sessionId: "bad", x: -1 },
    ];
    const dots = markers(base, box, [self, ...others], self.sessionId, false);
    expect(dots.map(d => d.sessionId)).toEqual(["bot", "next", "one"]);
    expect(markers(base, box, others, self.sessionId, true).map(d => d.sessionId)).toEqual(["next"]);
    const [bot, next] = dots;
    expect(nearestMarker(dots, box, rect, bot.x, bot.y)).toBe("one");
    expect(nearestMarker(dots, box, rect, next.x, next.y)).toBe("next");
    expect(nearestMarker(dots, box, rect, box.width, box.height)).toBeUndefined();
    expect(nearestMarker([], box, rect, next.x, next.y)).toBeUndefined();
    expect(nearestMarker(dots, box, { ...rect, width: 0 }, next.x, next.y)).toBeUndefined();
  });
});

describe("minimap wall footprints", () => {
  it.each([[128, 128], [128, 32], [32, 128]])("shares edges without consuming empty tiles on %i × %i floors", (width, height) => {
    for (const budget of [wide, compact, { ...compact, width: 740, height: 360 }]) {
      for (const dpr of [1, 1.25, 2, 3]) {
        const frame = minimapFrame({ width, height }, { ...budget, dpr });
        const wall = (x: number, y: number) => minimapWall(frame, { x, y });
        const first = wall(0, 0), last = wall(width - 1, height - 1);
        expect(first.left).toBe(frame.left);
        expect(first.top).toBe(frame.top);
        expect(last.right).toBeCloseTo(frame.width - frame.left);
        expect(last.bottom).toBeCloseTo(frame.height - frame.top);
        const corner = wall(11, 17);
        expect(corner.right).toBe(wall(12, 17).left);
        expect(corner.bottom).toBe(wall(11, 18).top);
        expect(wall(13, 17).left - corner.right).toBeCloseTo(frame.scale);
        expect(wall(11, 19).top - corner.bottom).toBeCloseTo(frame.scale);
      }
    }
  });

  it.each([[390, 320, 235], [740, 360, 214]])("leaves the representable aisle open at %i × %i", (width, height, pixel) => {
    const frame = minimapFrame({ width: 128, height: 128 }, { width, height, dpr: 3, top: 108 });
    const start = minimapWall(frame, { x: 40, y: 0 }).right;
    const end = minimapWall(frame, { x: 42, y: 0 }).left;
    expect(start * frame.pixelsWide / frame.width).toBeLessThanOrEqual(pixel);
    expect(end * frame.pixelsWide / frame.width).toBeGreaterThanOrEqual(pixel + 1);
  });

  it("keeps a subpixel opening proportional without forcing a whole pixel", () => {
    const frame = minimapFrame({ width: 128, height: 128 }, { ...compact, dpr: 1 });
    const start = minimapWall(frame, { x: 0, y: 40 }).bottom;
    const end = minimapWall(frame, { x: 0, y: 42 }).top;
    expect(end - start).toBeGreaterThan(0);
    expect(end - start).toBeLessThan(1);
    expect(end - start).toBeCloseTo(frame.scale);
  });
});
