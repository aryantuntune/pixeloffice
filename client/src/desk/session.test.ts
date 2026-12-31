import { describe, expect, it } from "vitest";
import { displays } from "./artwork";
import { DeskSession, describeDesk, presets } from "./session";
import type { Display } from "./types";

const arrangements: Display[][] = [[]];
for (let count = 1; count <= 3; count++) {
  for (const screens of arrangements.filter(s => s.length === count - 1)) {
    for (const type of ["Landscape", "Portrait", "Laptop"] as const) {
      if (type !== "Laptop" || !screens.includes(type)) arrangements.push([...screens, type]);
    }
  }
}

function arrange(screens: Display[]) {
  const session = new DeskSession();
  session.clear();
  screens.forEach((type, index) => expect(session.setDisplay(index, type)).toBe(true));
  return session;
}

describe("one welcome's illustrated desk", () => {
  it("admits the 32 ordered layouts with no spare positions or second laptop", () => {
    expect(new Set(arrangements.map(s => s.join(","))).size).toBe(32);
    for (const screens of arrangements) {
      const session = arrange(screens);
      expect(session.current.screens).toEqual(screens);
      const original = session.current;
      for (const type of displays.types) {
        for (let index = 0; index <= screens.length; index++) {
          const valid = index < 3 && (type !== "Laptop" || !screens.includes("Laptop") || screens[index] === type);
          expect(session.canSet(index, type)).toBe(valid);
          const change = valid && type !== screens[index];
          expect(session.setDisplay(index, type)).toBe(change);
          if (change) {
            const next = screens.slice();
            next[index] = type;
            expect(session.current.screens).toEqual(next);
            expect(session.undo()).toBe(true);
          }
          expect(session.current).toBe(original);
        }
      }
      for (const index of [-1, 0.5, NaN, screens.length + 1]) {
        expect(session.setDisplay(index, "Portrait")).toBe(false);
        expect(session.removeDisplay(index)).toBe(false);
        expect(session.moveDisplay(index, 1)).toBe(false);
      }
      expect(session.moveDisplay(0, -1)).toBe(false);
      expect(session.moveDisplay(screens.length - 1, 1)).toBe(false);
    }
  });

  it("moves and removes at the selected position, preserving the order of all other screens", () => {
    for (const screens of arrangements) {
      const session = arrange(screens);
      const original = session.current;
      for (let index = 0; index < screens.length; index++) {
        for (const offset of [-1, 1] as const) {
          const other = index + offset;
          const change = other >= 0 && other < screens.length && screens[index] !== screens[other];
          expect(session.moveDisplay(index, offset)).toBe(change);
          if (change) {
            const next = screens.slice();
            [next[index], next[other]] = [screens[other], screens[index]];
            expect(session.current.screens).toEqual(next);
            session.undo();
          }
          expect(session.current).toBe(original);
        }
        expect(session.removeDisplay(index)).toBe(true);
        expect(session.current.screens).toEqual(screens.filter((_, i) => i !== index));
        session.undo();
        expect(session.current).toBe(original);
      }
      session.reset();
      expect(session.current).toEqual(presets.Morning);
      session.undo();
      expect(session.current).toBe(original);
    }
  });

  it("keeps displays through lighting and decor edits and only replaces them for an explicit preset", () => {
    const session = new DeskSession();
    session.usePreset("Rain");
    const screens = session.current.screens;
    session.setLight("Dusk");
    expect(session.current).toEqual({ ...presets.Rain, light: "Dusk" });
    expect(session.matchesPreset("Dusk")).toBe(false);
    session.setSide("right", "Books");
    expect(session.setSide("left", "Books")).toBe(false);
    session.swapSides();
    session.setFrame("moon");
    session.setExtra("notes", false);
    session.setExtra("mug", false);
    expect(session.current.screens).toBe(screens);
    expect(describeDesk(session.current)).toBe(
      "Evening skyline. Display 1, Laptop. Display 2, Landscape monitor. Display 3, Portrait monitor. " +
      "Left side, Books. Right side, Lamp. Crescent moon.",
    );
    const edited = session.current;
    session.usePreset("Dusk");
    expect(session.current).toEqual(presets.Dusk);
    session.undo();
    expect(session.current).toBe(edited);
    session.clear();
    expect(session.canClear).toBe(false);
    expect(session.clear()).toBe(false);
    expect(describeDesk(session.current)).toBe("Evening skyline. No displays. Left side, Empty. Right side, Empty. No frame.");
    session.undo();
    expect(session.current).toBe(edited);
    expect(new DeskSession().current).toEqual(presets.Morning);
  });

  it("bounds the undo stack and ignores unsuccessful edits", () => {
    const session = new DeskSession();
    for (let i = 0; i < 30; i++) {
      session.setLight(i % 2 ? "Dusk" : "Rain");
      session.setDisplay(3, "Laptop");
    }
    for (let i = 0; i < 24; i++) expect(session.undo()).toBe(true);
    expect(session.undo()).toBe(false);
    expect(session.current.light).toBe("Dusk");
  });
});
