// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { compactScrollTop, mountRowScroll } from "./compact-row-scroll";
import { hudRows } from "./hud-rows";

const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const fit = {
  region: rect(0, 0, 280, 180), toolbar: [rect(4, 8, 171, 52), rect(178, 8, 272, 52)],
  invitation: rect(4, 58, 176, 104), map: rect(182, 58, 272, 92), expanded: false,
  launchers: [rect(188.765625, 96, 272, 134), rect(210, 138, 272, 176)],
  dock: rect(4, 110, 208, 176), field: rect(8, 114, 178, 154),
};

describe("when the compact rows cannot coexist", () => {
  it("uses the remaining gap between full-size controls, including subpixels", () => {
    expect(compactScrollTop(fit)).toBeNull();
    const shorter = [rect(188.765625, 95.984375, 272, 133.984375)];
    expect(compactScrollTop({ ...fit, launchers: shorter })).toBe(55);
    expect(compactScrollTop({ ...fit, map: null, launchers: [] })).toBeNull();
  });

  it("keeps the invitation reservation unless a deliberately opened Map has priority", () => {
    const wide = { ...fit, map: rect(4.765625, 60, 182.765625, 114), dock: rect(4, 120, 208, 176) };
    expect(compactScrollTop(wide)).toBe(55);
    expect(compactScrollTop({ ...wide, expanded: true })).toBeNull();
    expect(compactScrollTop({ ...wide, expanded: true, dock: rect(4, 117, 208, 165) })).toBe(55);
    expect(compactScrollTop({ ...fit, launchers: [], dock: rect(4, 100, 208, 148) })).toBe(55);
  });

  it("keeps the input clear of a wider launcher, even after a manual Chat scroll", () => {
    const wide = [rect(166, 96, 272, 134)];
    expect(compactScrollTop({ ...fit, launchers: wide, invitation: null })).toBe(55);
    expect(compactScrollTop({ ...fit, launchers: wide, field: rect(8, 79, 178, 119) })).toBe(55);
    expect(compactScrollTop({ ...fit, expanded: true, launchers: wide,
      map: rect(4, 60, 182, 114), dock: rect(4, 120, 208, 176) })).toBe(55);
  });

  it("measures the recovery row relative to the visible HUD and rounds outward", () => {
    expect(compactScrollTop({
      ...fit, region: rect(8, 8, 288, 188), toolbar: [rect(68, 16, 130, 67.28125)],
      dock: rect(12, 105, 216, 153),
    })).toBe(63);
  });

  it("retains Team at the measured limit, then yields only a separately wrapped row", () => {
    const hud = document.createElement("div");
    hud.id = "hud-root";
    hudRows(hud);
    const session = mountRowScroll(hud);
    const wrapped = rect(4, 58, 48, 102);
    const check = (height: number, team = wrapped, expanded = false, field = fit.field) => {
      const region = rect(0, 0, 253, height);
      const map = rect(18, 112, 196, expanded ? 166 : 146); // collides with a launcher
      session.fit({ ...fit, region, team, map, expanded, field }, session.beginMeasure());
      return [hud.hasAttribute("data-scroll-team"), hud.style.getPropertyValue("--compact-scroll-top")];
    };
    for (const open of [false, true]) {
      expect(check(163, wrapped, open)).toEqual([false, "105px"]);
      expect(check(162, wrapped, open)).toEqual([true, "55px"]);
      expect(check(163, wrapped, open)).toEqual([false, "105px"]);
    }
    // Even a one-pixel overlap in height means Team shares the fixed row.
    expect(check(106, rect(4, 51, 48, 95))).toEqual([false, "98px"]);
    expect(check(169, wrapped, false, rect(4, 110, 178, 170))).toEqual([true, "55px"]);
    session.destroy();
    expect(hud.hasAttribute("data-scroll-team")).toBe(false);
    expect(hud.style.getPropertyValue("--compact-team-width")).toBe("");
  });

  it("stacks the launchers only when a measured button exceeds its half of the usable width", () => {
    const hud = document.createElement("div");
    hud.id = "hud-root";
    const host = hudRows(hud);
    host.style.cssText = "padding: 6px 24px 7px 16px; column-gap: 8px";
    Object.defineProperty(host, "clientWidth", { value: 260 });
    const session = mountRowScroll(hud);
    const set = (width: number) => {
      const boxes = { ...fit, dock: rect(4, 101, 208, 149),
        launchers: [fit.launchers[1], rect(166, 96, 166 + width, 134)] };
      session.fit(boxes, session.beginMeasure());
      return host.hasAttribute("data-stack-launchers");
    };
    expect(set(106)).toBe(false);
    expect(set(106.015625)).toBe(true);
    expect(set(106)).toBe(false);
    expect(set(112)).toBe(true);
    session.destroy();
    expect(host.hasAttribute("data-stack-launchers")).toBe(false);
  });

  it("reuses the row host without moving controls or leaking scroll state across sessions", () => {
    const hud = document.createElement("div");
    hud.id = "hud-root";
    const outside = document.createElement("dialog");
    hud.append(outside);
    const host = hudRows(hud);
    const chat = document.createElement("input");
    host.append(chat);
    Object.defineProperties(host, { clientHeight: { value: 80 }, scrollHeight: { value: 180 } });
    const short = { ...fit, dock: rect(4, 101, 208, 149) };
    const first = mountRowScroll(hud);
    first.fit(short, first.beginMeasure());
    expect(hud.dataset.scrollRows).toBe("more");
    host.scrollTop = 100;
    host.dispatchEvent(new Event("scroll"));
    expect(hud.dataset.scrollRows).toBe("end");
    first.fit(short, first.beginMeasure());
    expect(host.scrollTop).toBe(100);
    first.destroy();
    expect(hud.hasAttribute("data-scroll-rows")).toBe(false);
    expect(hud.style.getPropertyValue("--compact-scroll-top")).toBe("");
    expect(host.style.length).toBe(0);
    expect(hudRows(hud)).toBe(host);
    expect(chat.parentElement).toBe(host);
    expect(outside.parentElement).toBe(hud);
    // A later compact session owns its own listener.
    hud.dataset.scrollRows = "more";
    host.dispatchEvent(new Event("scroll"));
    expect(hud.dataset.scrollRows).toBe("more");
    const next = mountRowScroll(hud);
    next.fit(fit, next.beginMeasure());
    expect(next.active()).toBe(false);
    next.destroy();
  });
});
