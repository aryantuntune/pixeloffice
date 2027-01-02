// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMOTES } from "@pixeloffice/shared";
import { mountEmoteBar, type EmoteBarHandle } from "./emote-bar";

describe("office reactions", () => {
  let root: HTMLElement, handle: EmoteBarHandle;
  const send = vi.fn(() => true);
  let locked: boolean;
  const keyboard = (key: string, options: KeyboardEventInit = {}, target: EventTarget = document) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, ...options, bubbles: true, cancelable: true }));
  const buttons = () => Array.from(root.querySelectorAll<HTMLButtonElement>(".emote-btn"));
  const mount = () => mountEmoteBar(root, { onEmote: send, keysBlocked: () => locked });
  beforeEach(() => {
    root = document.body.appendChild(document.createElement("div"));
    locked = false;
    send.mockReset().mockReturnValue(true);
    handle = mount();
  });
  afterEach(() => {
    handle.destroy();
    root.remove();
    vi.restoreAllMocks();
  });

  it("sends one fresh action per press using the same readable labels and order as the buttons", () => {
    const labels = ["Wave", "Thumbs up", "Coffee", "Heart"];
    expect(buttons()).toHaveLength(4);
    buttons().forEach((button, i) => {
      const key = String(i + 1);
      expect(button.title).toContain(labels[i]);
      expect(button.getAttribute("aria-label")).toContain(labels[i]);
      expect(button.getAttribute("aria-keyshortcuts")).toBe(key);
      keyboard(key);
      keyboard(key, { repeat: true });
      keyboard(key, { repeat: true });
      keyboard(key);
      button.click();
      expect(send).toHaveBeenLastCalledWith(EMOTES[i]);
      expect(send).toHaveBeenCalledTimes((i + 1) * 3);
    });
  });

  it("retires only the digit shortcuts and restores their metadata on the same buttons", () => {
    const original = buttons();
    original[0].focus();
    handle.setOfficeShortcuts(false);
    expect(document.activeElement).toBe(original[0]);
    buttons().forEach((button, i) => {
      expect(button).toBe(original[i]);
      expect(button.hasAttribute("aria-keyshortcuts")).toBe(false);
      expect(button.title).not.toContain("press");
      keyboard(String(i + 1));
    });
    expect(send).not.toHaveBeenCalled();
    original[0].click();
    expect(send).toHaveBeenCalledWith("WAVE");
    handle.setOfficeShortcuts(true);
    keyboard("1", { repeat: true });
    expect(send).toHaveBeenCalledOnce();
    buttons().forEach((button, i) => {
      expect(button.getAttribute("aria-keyshortcuts")).toBe(String(i + 1));
      expect(button.title).toContain("press " + (i + 1));
    });
    keyboard("4");
    expect(send).toHaveBeenLastCalledWith("HEART");
  });

  it("ignores modifiers, composition, unrelated strings and keys claimed by another control", () => {
    for (const options of [{ altKey: true }, { shiftKey: true }, { ctrlKey: true }, { metaKey: true },
      { isComposing: true }, { keyCode: 229 }, { repeat: true }]) keyboard("2", options);
    for (const key of ["", "0", "5", "12", "2.0", " 2", "F2", "ArrowLeft"]) keyboard(key);
    root.onkeydown = e => e.preventDefault();
    keyboard("1", {}, root);
    locked = true;
    keyboard("1");
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves digits with a focused HUD toolbar control until focus returns to the office", () => {
    const toolbar = root.appendChild(document.createElement("div"));
    toolbar.className = "hud-toolbar";
    const status = toolbar.appendChild(document.createElement("button"));
    status.focus();
    for (const key of ["1", "2", "3", "4"]) keyboard(key, {}, status);
    expect(send).not.toHaveBeenCalled();
    status.blur();
    keyboard("1");
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith("WAVE");
  });

  it("defers to input, selection and text editing including an editable ancestor", () => {
    root.insertAdjacentHTML("beforeend", '<input><textarea></textarea><select></select><div contenteditable="true"><span></span></div>');
    for (const el of Array.from(root.querySelectorAll<HTMLElement>("input, textarea, select, [contenteditable] span"))) {
      el.focus();
      keyboard("1", {}, el);
      if (document.activeElement === el) keyboard("2");
      el.blur();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("ignores hidden controls, overlays and an unmounted session", () => {
    for (const className of ["settings-pop", "onboard-overlay", "profile-card"]) {
      const pop = root.appendChild(document.createElement("div"));
      pop.className = className;
      keyboard("1");
      pop.remove();
    }
    const dialog = root.appendChild(document.createElement("dialog"));
    dialog.open = true;
    keyboard("1");
    dialog.remove();
    root.classList.add("hud-hidden");
    keyboard("3");
    buttons()[0]!.click();
    root.classList.remove("hud-hidden");
    root.hidden = true;
    keyboard("4");
    root.hidden = false;
    root.setAttribute("inert", "");
    keyboard("3");
    root.removeAttribute("inert");
    buttons()[0]!.disabled = true;
    keyboard("1");
    buttons()[0]!.disabled = false;
    expect(send).not.toHaveBeenCalled();
    const old = buttons()[0]!;
    handle.destroy();
    keyboard("1");
    old.click();
    handle = mount();
    old.click();
    keyboard("4");
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith("HEART");
  });

  it("keeps native activation but prevents a held key from activating the same button again", () => {
    const button = buttons()[0]!;
    for (const key of ["Enter", " "]) {
      expect(keyboard(key, {}, button)).toBe(true);
      expect(keyboard(key, { repeat: true }, button)).toBe(false);
    }
    send.mockReturnValueOnce(false);
    button.click();
    expect(button.classList.contains("emote-pop")).toBe(false);
    button.click();
    expect(button.classList.contains("emote-pop")).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
