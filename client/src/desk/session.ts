import { displays } from "./artwork";
import type { Decoration, Desk, Display, Frame, Light } from "./types";

export const presets: Record<Light, Desk> = {
  Morning: { light: "Morning", screens: ["Landscape"], left: "Fern", right: "Lamp", frame: "hills", notes: true, mug: true },
  Rain: { light: "Rain", screens: ["Laptop", "Landscape", "Portrait"], left: "Lamp", right: "Pens", frame: "beacon", notes: true, mug: true },
  Dusk: { light: "Dusk", screens: ["Portrait", "Landscape", "Portrait"], left: "Clock", right: "Fern", frame: "moon", notes: true, mug: false },
};
export const scenes: Record<Light, string> = {
  Morning: "Sunlit hills", Rain: "Rain over the bay", Dusk: "Evening skyline",
};
export const decorations: readonly Decoration[] = ["Fern", "Lamp", "Clock", "Pens", "Books", "Empty"];
export const frames: Record<Frame, string> = {
  hills: "Pine hills", beacon: "Lighthouse", moon: "Crescent moon", empty: "No frame",
};
const displayNames: Record<Display, string> = {
  Landscape: "Landscape monitor", Portrait: "Portrait monitor", Laptop: "Laptop",
};

export function describeDesk(desk: Desk): string {
  const screens = desk.screens.map((type, i) => "Display " + (i + 1) + ", " + displayNames[type]);
  return [
    scenes[desk.light], screens.join(". ") || "No displays", "Left side, " + desk.left,
    "Right side, " + desk.right, frames[desk.frame],
    desk.notes && "Notebook and pencil", desk.mug && "Mug",
  ].filter(Boolean).join(". ") + ".";
}

function matches(a: Desk, b: Desk) {
  return a.light === b.light && a.left === b.left && a.right === b.right &&
    a.frame === b.frame && a.notes === b.notes && a.mug === b.mug &&
    a.screens.length === b.screens.length && a.screens.every((type, i) => type === b.screens[i]);
}

/** One office welcome owns the arrangement and its undo history. All edits
 * replace a snapshot. Closing the view simply lets this owner keep it. */
export class DeskSession {
  private desk = presets.Morning;
  private readonly changes: Desk[] = [];

  get current() { return this.desk; }
  get canUndo() { return this.changes.length > 0; }
  get canReset() { return !this.matchesPreset("Morning"); }
  get canClear() {
    const desk = this.desk;
    return !!desk.screens.length || desk.left !== "Empty" || desk.right !== "Empty" ||
      desk.frame !== "empty" || desk.notes || desk.mug;
  }

  matchesPreset(name: Light) { return matches(this.desk, presets[name]); }

  private apply(next: Desk): boolean {
    if (matches(this.desk, next)) return false;
    this.changes.push(this.desk);
    if (this.changes.length > 24) this.changes.shift();
    this.desk = next;
    return true;
  }

  setLight(light: Light) { return this.apply({ ...this.desk, light }); }
  usePreset(name: Light) { return this.apply(presets[name]); }
  reset() { return this.usePreset("Morning"); }

  canSet(index: number, type: Display) {
    return displays.canSet(this.desk.screens, index, type);
  }

  setDisplay(index: number, type: Display) {
    return this.apply({ ...this.desk, screens: displays.set(this.desk.screens, index, type) });
  }

  moveDisplay(index: number, offset: -1 | 1) {
    return this.apply({ ...this.desk, screens: displays.move(this.desk.screens, index, offset) });
  }

  removeDisplay(index: number) {
    return this.apply({ ...this.desk, screens: this.desk.screens.filter((_, i) => i !== index) });
  }

  setSide(side: "left" | "right", value: Decoration) {
    const other = side === "left" ? this.desk.right : this.desk.left;
    if (value !== "Empty" && value === other) return false;
    return this.apply({ ...this.desk, [side]: value });
  }

  swapSides() { return this.apply({ ...this.desk, left: this.desk.right, right: this.desk.left }); }
  setFrame(frame: Frame) { return this.apply({ ...this.desk, frame }); }
  setExtra(item: "notes" | "mug", visible: boolean) { return this.apply({ ...this.desk, [item]: visible }); }

  clear() {
    return this.apply({
      ...this.desk, screens: [], left: "Empty", right: "Empty", frame: "empty", notes: false, mug: false,
    });
  }

  undo() {
    const previous = this.changes.pop();
    if (!previous) return false;
    this.desk = previous;
    return true;
  }
}
