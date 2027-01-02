import { describe, expect, it } from "vitest";
import { boundedCallRect, compactCallSpace, fitCallCard, menuCallSpace } from "./call-placement";
import { intersectRect, type PlayRect } from "./office-viewport";

const viewport = { left: 8, top: 8, right: 1432, bottom: 892 };
const card = { width: 248, height: 226 };
const dock = { left: 552, top: 476, right: 888, bottom: 816 };

describe("profile and call placement", () => {
  it("reserves the open menu and keeps controls available when a complete decision cannot fit", () => {
    const view = { left: 8, top: 108, right: 560, bottom: 226 };
    const status = { left: 281, top: 58, right: 502, bottom: 246 };
    const room = menuCallSpace(view, [status], true, 52)!;
    expect(room.area.right).toBe(277);
    expect(room.deferOffer).toBeUndefined();
    const floor = { left: 44, top: 57, right: 348, bottom: 269 };
    const map = { left: 446, top: 190, right: 560, bottom: 224 };
    const tight = menuCallSpace(view, [floor, map], true, 52)!;
    expect(tight.deferOffer).toBe(true);
    expect(tight.area.left).toBe(352);
    expect(menuCallSpace(view, [view], true, 52)).toBeNull();
  });

  it("shares a short band when the largest invitation slot would consume it", () => {
    const view = { left: 8, top: 8, right: 560, bottom: 312 };
    const occupied = { ...view, bottom: 218 };
    const room = menuCallSpace(view, [occupied], true, 70)!;
    expect(room.deferOffer).toBeUndefined();
    expect(room.offerArea).toEqual({ left: 8, top: 222, right: 287, bottom: 312 });
    expect(room.area).toEqual({ left: 291, top: 222, right: 560, bottom: 312 });
    const minimum = menuCallSpace({ ...view, right: 322 }, [{ ...occupied, right: 322 }], true, 70)!;
    expect(minimum.offerArea?.right).toBe(168);
    expect(minimum.area.left).toBe(172);
    expect(menuCallSpace({ ...view, right: 321 }, [occupied], true, 70)?.deferOffer).toBe(true);
  });

  it("tries the logical leading and trailing sides before above and below", () => {
    expect(fitCallCard(viewport, card, [dock])!.right).toBeLessThan(dock.left);
    expect(fitCallCard(viewport, card, [dock], true)!.left).toBeGreaterThan(dock.right);
    const ring = { left: 8, top: 8, right: 540, bottom: 892 };
    expect(fitCallCard(viewport, card, [dock, ring])!.left).toBeGreaterThan(dock.right);
    expect(fitCallCard(viewport, card, [{ ...dock, left: 8, right: 1432 }])!.bottom).toBeLessThan(dock.top);
    expect(fitCallCard(viewport, card, [{ ...dock, left: 8, right: 1432, top: 8, bottom: 200 }])!.top).toBeGreaterThan(200);
  });

  it("keeps the user's coordinates separate from temporary visual bounds", () => {
    const original = Object.freeze({ left: 800, top: 630 });
    const small = { left: 35, top: 135, right: 355, bottom: 440 };
    expect(boundedCallRect(small, card, original)).toEqual({ left: 107, top: 214, right: 355, bottom: 440 });
    expect(boundedCallRect(viewport, card, original)).toMatchObject(original);
    expect(fitCallCard({ ...small, bottom: small.top }, card, [])).toBeNull();
    expect(fitCallCard(small, card, [small])).toBeNull();
    expect(fitCallCard(small, { ...card, height: 330 }, [])).toBeNull();
  });

  it("keeps calls off the compact toolbar, expanded Map and optional cards while the editor grows", () => {
    const view = { left: 8, top: 8, right: 382, bottom: 836 };
    const toggle = { left: 231, top: 8, right: 282, bottom: 52 };
    const cards = { left: 8, top: 484, right: 268, bottom: 747 };
    for (const height of [40, 144]) {
      const chat = { left: 8, top: 794 - height, right: 274, bottom: 794 };
      for (const width of [112, 176]) {
        const map = { left: 382 - width, top: chat.top - (width === 112 ? 39 : 167), right: 382, bottom: chat.top - 7 };
        const controls = { toggle, map, chat, cards: width === 112 ? cards : undefined };
        const { area, teamHeight } = compactCallSpace(view, controls, true, true);
        expect(teamHeight).toBeUndefined();
        expect(intersectRect(view, area)).toEqual(area);
        for (const other of Object.values(controls)) if (other) expect(intersectRect(area, other)).toBeNull();
      }
    }
  });

  it.each([[740, 360], [844, 390]])("reserves the room prompt in an incoming-only layout at %i × %i",
    (width, height) => {
      const bounds = { left: 8, top: 8, right: width - 8, bottom: height - 8 };
      const toggle = { left: width - 166, top: 8, right: width - 108, bottom: 52 };
      const chat = { left: 8, top: height - 90, right: 348, bottom: height - 8 };
      const meetingRow = { rect: { left: 8, top: 60, right: width - 8, bottom: 96.25 }, minHeight: 139 };
      const controls = { toggle, chat, meetingRow };
      const area = compactCallSpace(bounds, controls, false, true).area;
      expect(area.top).toBe(Math.ceil(meetingRow.rect.bottom + 4));
      expect(area.bottom).toBe(chat.top - 4);
      expect(intersectRect(area, meetingRow.rect)).toBeNull();
      expect(compactCallSpace(bounds, { toggle, chat }, false, true).area.top).toBe(56);
      // The dock needs a separate row in addition to the full decision.
      const combined = compactCallSpace(bounds, controls, true, true).area;
      expect(combined.top).toBe(height === 360 ? 56 : area.top);
      expect(compactCallSpace(bounds, controls, true, false).area).toEqual(area);
      const drawer = { left: width - 318, top: 60, right: width - 8, bottom: height - 8 };
      const beside = compactCallSpace(bounds, { ...controls, drawer }, false, true);
      expect(beside).toEqual({ area: { ...area, right: drawer.left - 4 } });
      expect(intersectRect(beside.area, drawer)).toBeNull();
    });

  it("keeps the existing inbox space when the prompt would cut off a complete first offer", () => {
    const bounds = { left: 8, top: 8, right: 560, bottom: 312 };
    const chat = { left: 8, top: 230, right: 348, bottom: 312 };
    const toggle = { left: 402, top: 8, right: 460, bottom: 52 };
    const meetingRow = { rect: { left: 8, top: 60, right: 560, bottom: 96.25 }, minHeight: 139 };
    const original = compactCallSpace(bounds, { chat, toggle }, false, true);
    expect(compactCallSpace(bounds, { chat, toggle, meetingRow }, false, true)).toEqual(original);
    const tallerChatGap = { ...chat, top: 244 };
    expect(compactCallSpace(bounds, { chat: tallerChatGap, toggle, meetingRow }, false, true).area.top).toBe(101);
  });

  it("uses the column beside the walking notice only when the choices and scroll cue fit", () => {
    const bounds = { left: 8, top: 8, right: 560, bottom: 312 };
    const chat = { left: 8, top: 230, right: 348, bottom: 312 };
    const map = { left: 446, top: 190, right: 560, bottom: 224 };
    const rect = { left: 8, top: 58, right: 374, bottom: 104 };
    const warning = { left: 174, top: 132.2, right: 394, bottom: 187.8 };
    const controls = { chat, map, meetingRow: { rect, warning, minHeight: 60 } };
    const fit = () => compactCallSpace(bounds, controls, false, true).area;
    expect(fit()).toEqual({ left: 8, top: 108, right: 170, bottom: 226 });
    warning.left = 172;
    warning.right = 396;
    expect(fit().right - fit().left).toBe(160);
    warning.left--;
    warning.right++;
    expect(fit()).toEqual(compactCallSpace(bounds, { chat, map }, false, true).area);
    warning.left = 174;
    warning.right = 394;
    controls.meetingRow.minHeight = 118;
    expect(fit().top).toBe(108);
    controls.meetingRow.minHeight++;
    expect(fit()).toEqual(compactCallSpace(bounds, { chat, map }, false, true).area);
  });

  it("keeps the column below the meeting beside Team while a complete action fits", () => {
    const bounds = { left: 8, top: 8, right: 560, bottom: 312 };
    const drawer = { left: 232, top: 108, right: 560, bottom: 312 };
    const chat = { left: 8, top: 230, right: 348, bottom: 312 };
    const meetingRow = { rect: { left: 8, top: 58, right: 410, bottom: 104 }, minHeight: 118 };
    const controls = { drawer, chat, meetingRow };
    const fit = () => compactCallSpace(bounds, controls, false, true);
    const fallback = () => compactCallSpace(bounds, { drawer, chat }, false, true);
    const column = { area: { left: 8, top: 108, right: 228, bottom: 226 } };
    expect(fit()).toEqual(column);
    meetingRow.minHeight++;
    expect(fit()).toEqual(fallback());
    chat.top = 163;
    meetingRow.minHeight = 50;
    expect(fit()).toEqual({ area: { ...column.area, bottom: 159 } });
    chat.top = 161;
    expect(fit()).toEqual(fallback());
    chat.top = 230;
    meetingRow.minHeight = 118;
    drawer.left--;
    expect(fit()).toEqual(fallback());
    drawer.left++;
    expect(fit()).toEqual(column);
    expect(compactCallSpace(bounds, controls, true, true))
      .toEqual(compactCallSpace(bounds, { drawer, chat }, true, true));
  });

  it("fits the active strip across the warning from the offer, including the scroll gutter", () => {
    const bounds = { left: 8, top: 8, right: 560, bottom: 312 };
    const chat = { left: 8, top: 230, right: 348, bottom: 312 };
    const map = { left: 446, top: 190, right: 560, bottom: 224 };
    const rect = { left: 8, top: 58, right: 374, bottom: 104 };
    const warning = { left: 174, top: 132.2, right: 394, bottom: 187.8 };
    const controls = { chat, map, meetingRow: { rect, warning, minHeight: 68 } };
    const fit = () => compactCallSpace(bounds, controls, true, true);
    const { area, offerArea } = fit();
    expect(offerArea).toEqual({ left: 8, top: 108, right: 170, bottom: 226 });
    expect(area).toEqual({ left: 398, top: 108, right: 560, bottom: 186 });
    expect(intersectRect(area, offerArea!)).toBeNull();
    for (const obstacle of [warning, rect, chat, map]) {
      expect(intersectRect(area, obstacle)).toBeNull();
      expect(intersectRect(offerArea!, obstacle)).toBeNull();
    }
    map.top = 170;
    expect(fit().offerArea).toEqual(offerArea);
    map.top--;
    expect(fit().offerArea).toBeUndefined();
  });

  it("keeps a complete choice and the compact safety row beside Team at the height boundary", () => {
    const bounds = { left: 8, top: 8, right: 560, bottom: 312 };
    const drawer = { left: 250, top: 112, right: 560, bottom: 312 };
    const chat = { left: 8, top: 230, right: 348, bottom: 312 };
    const rect = { left: 8, top: 58, right: 374, bottom: 104 };
    const controls = { chat, drawer, meetingRow: { rect, minHeight: 68 } };
    const fit = () => compactCallSpace(bounds, controls, true, true);
    expect(fit().area).toEqual({ left: 8, top: 108, right: 246, bottom: 226 });
    chat.top--;
    expect(fit().area.top).toBe(8);
    chat.top++;
    expect(fit().area.top).toBe(108);
  });

  it("leaves the walking buttons uncovered with a call and a second invitation", () => {
    for (const hidden of [false, true]) {
      const bounds = { left: 8, top: 8, right: 732, bottom: 352 };
      const bottom = hidden ? 352 : 264;
      const walk = { left: 8, top: bottom - 106, right: 170, bottom };
      const toggle = { left: 662, top: 8, right: 714, bottom: 52 };
      const chat = hidden ? undefined : { left: 8, top: 272, right: 348, bottom: 352 };
      const map = hidden ? undefined : { left: 600, top: 210, right: 732, bottom: 264 };
      const { area, offerArea } = compactCallSpace(bounds, { walk, toggle, chat, map }, true, true);
      expect(intersectRect(area, walk)).toBeNull();
      expect(intersectRect(offerArea ?? area, walk)).toBeNull();
      expect(area.right - area.left).toBeGreaterThanOrEqual(220);
      expect(area.bottom - area.top).toBeGreaterThanOrEqual(100);
    }
  });

  it("prefers the free side of a landscape drawer and keeps the same height cap on repeated portrait fits", () => {
    const toggle = { left: 165, top: 8, right: 215, bottom: 52 };
    for (const width of [320, 390, 568, 740]) for (const height of [240, 320, 568, 844]) {
      const right = width - 8, bottom = height - 8;
      const view = { left: 8, top: 8, right, bottom };
      const drawer = { left: Math.max(8, right - 310), top: 60, right, bottom };
      const space = compactCallSpace(view, { toggle, drawer }, true, true);
      const visibleDrawer = { ...drawer, bottom: Math.min(bottom, drawer.top + (space.teamHeight ?? height)) };
      expect(space.teamHeight === undefined).toBe(width >= 568);
      expect(intersectRect(view, space.area)).toEqual(space.area);
      expect(intersectRect(visibleDrawer, space.area)).toBeNull();
      expect(intersectRect(toggle, space.area)).toBeNull();
      expect(space.area.bottom - space.area.top).toBeGreaterThanOrEqual(100);
      expect(compactCallSpace(view, { toggle, drawer: visibleDrawer }, true, true)).toEqual(space);
    }
  });

  it.each([[true, false], [false, true], [true, true]])(
    "uses the space below Team before covering the toolbar or clipping an invitation (active %s, incoming %s)",
    (active, incoming) => {
      const view = { left: 8, top: 8, right: 382, bottom: 836 };
      const toggle = { left: 58, top: 84, right: 98, bottom: 124 };
      const chat = { left: 8, top: 759, right: 274, bottom: 836 };
      const mapButton = { left: 265, top: 707, right: 377, bottom: 739 };
      for (const bottom of [475, 836]) {
        const drawer = { top: 84, left: 102, right: 382, bottom };
        const controls = { toggle, drawer, chat, mapButton };
        const space = compactCallSpace(view, controls, active, incoming);
        const shown = { ...drawer, bottom: Math.min(bottom, drawer.top + (space.teamHeight ?? 752)) };
        expect(space.area.top).toBeGreaterThan(shown.bottom);
        expect(space.area.bottom - space.area.top).toBeGreaterThanOrEqual((active ? 48 : 0) + (incoming ? 139 : 0));
        expect(shown.bottom - drawer.top).toBeGreaterThanOrEqual(68);
        for (const control of [toggle, chat, mapButton]) expect(intersectRect(control, space.area)).toBeNull();
        expect(compactCallSpace(view, { ...controls, drawer: shown }, active, incoming)).toEqual(space);
      }
    },
  );

  it("keeps the media strip off the editor beside an expanded Map on a 320×240 screen", () => {
    const view = { left: 8, top: 8, right: 312, bottom: 232 };
    const toggle = { left: 167, top: 8, right: 212, bottom: 52 };
    const mapButton = { left: 135, top: 91, right: 311, bottom: 123 };
    const chat = { left: 8, top: 150, right: 204, bottom: 190 };
    const map = { ...mapButton, bottom: 143 };
    const { area } = compactCallSpace(view, { mapButton, toggle, chat, map }, true, false);
    expect(area.right - area.left).toBeGreaterThanOrEqual(120);
    expect(area.bottom - area.top).toBeGreaterThanOrEqual(90);
    for (const other of [toggle, map, chat]) expect(intersectRect(area, other)).toBeNull();
    const compact = compactCallSpace(view, { mapButton, toggle, chat, map }, true, true);
    expect(compact.offerArea).toBeDefined();
    expect(intersectRect(compact.area, compact.offerArea!)).toBeNull();
    for (const other of [toggle, mapButton, chat]) {
      expect(intersectRect(compact.area, other)).toBeNull();
      expect(intersectRect(compact.offerArea!, other)).toBeNull();
    }
    const folded = { ...mapButton, left: 199, top: 111, bottom: 143 };
    const voice = compactCallSpace(view, { mapButton: folded, toggle, chat, map: folded }, true, false);
    expect(voice.area.bottom).toBeLessThan(folded.top);
    expect(voice.area.right).toBe(view.right);
  });

  it("finds a genuine free rectangle or reports the need for a combined layout", () => {
    let fits = 0, fallback = 0;
    for (const width of [240, 320, 390, 540, 740, 820, 1024, 1440]) {
      for (const height of [180, 264, 360, 568, 720, 900]) {
        const view = { left: 17, top: 35, right: 17 + width, bottom: 35 + height };
        for (const x of [0, 0.5, 1]) for (const y of [0, 0.5, 1]) {
          const panel = boundedCallRect(view, { width: Math.min(width, 354), height: Math.min(height, 340) },
            { left: 17 + (width - 354) * x, top: 35 + (height - 340) * y })!;
          for (const inset of [0, 80, 140]) for (const rtl of [false, true]) {
            const occupied: PlayRect[] = [panel];
            if (inset) occupied.push({ ...view, bottom: view.top + inset });
            const candidate = fitCallCard(view, card, occupied, rtl);
            if (!candidate) { fallback++; continue; }
            fits++;
            expect(intersectRect(view, candidate)).toEqual(candidate);
            expect(candidate.right - candidate.left).toBe(card.width);
            expect(candidate.bottom - candidate.top).toBe(card.height);
            for (const other of occupied) expect(intersectRect(candidate, other)).toBeNull();
          }
        }
      }
    }
    expect(fits).toBeGreaterThan(0);
    expect(fallback).toBeGreaterThan(0);
  });
});
