// @vitest-environment jsdom
import { computeAccessibleName } from "dom-accessibility-api";
import { expect, it, vi } from "vitest";
import { EMOTES } from "@pixeloffice/shared";
import { paintSymbol, SYMBOL_SIZE } from "../game/office-symbols";
import { mountEmoteBar } from "./emote-bar";

it("renders the same decorative art in each named native button without sending on mount or focus", () => {
  const parent = document.createElement("div");
  document.body.append(parent);
  const onEmote = vi.fn(() => true);
  const handle = mountEmoteBar(parent, { onEmote, keysBlocked: () => false });
  const labels = ["Wave", "Thumbs up", "Coffee", "Heart"];
  try {
    const buttons = Array.from(parent.querySelectorAll("button"));
    expect(buttons).toHaveLength(EMOTES.length);
    buttons.forEach((button, index) => {
      const emote = EMOTES[index];
      expect(button.type).toBe("button");
      expect(button.title).toBe(`${labels[index]} (press ${index + 1})`);
      expect(button.getAttribute("aria-keyshortcuts")).toBe(String(index + 1));
      expect(computeAccessibleName(button)).toBe(`Send reaction to this floor: ${labels[index]}`);
      expect(button.textContent).toBe("");
      const icon = button.querySelector("svg")!;
      expect(icon.getAttribute("aria-hidden")).toBe("true");
      expect(icon.getAttribute("focusable")).toBe("false");
      expect(icon.getAttribute("viewBox")).toBe(`0 0 ${SYMBOL_SIZE} ${SYMBOL_SIZE}`);
      const colors = new Set<string>();
      paintSymbol(emote, (_x, _y, _width, paint) => colors.add(paint.color));
      const paths = Array.from(icon.querySelectorAll("path"));
      expect(paths.map(p => p.getAttribute("fill"))).toEqual([...colors]);
      expect(paths.some(p => p.classList.contains("ink"))).toBe(true);
      expect(paths.some(p => !p.classList.contains("ink"))).toBe(true);
      button.focus();
      expect(document.activeElement).toBe(button);
      expect(onEmote).toHaveBeenCalledTimes(index);
      button.click();
      expect(onEmote).toHaveBeenLastCalledWith(emote);
    });
    expect(onEmote).toHaveBeenCalledTimes(EMOTES.length);
  } finally {
    handle.destroy();
    expect(parent.querySelector("button")).toBeNull();
    parent.remove();
  }
});
