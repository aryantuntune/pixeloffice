// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";
import { EMOTES } from "@pixeloffice/shared";
import { EMOTE_TEXT } from "../emote-feedback";
import { OfficeInputLocks } from "../input-locks";
import { mountSettings, type SettingsHandle } from "./settings";

describe("Settings keyboard reference", () => {
  const hud = document.createElement("div");
  const input = { setInputLocked: vi.fn() };
  const locks = new OfficeInputLocks();
  const preference = "pixeloffice.settings.officeShortcuts";
  const shortcut = () => hud.querySelector<HTMLInputElement>(".settings-shortcuts input")!;
  const actions = {
    onZoom: vi.fn(), onReducedMotion: vi.fn(), onHideNpcs: vi.fn(), onShowTour: vi.fn(),
    onLocationSync: vi.fn(), onLocationRequest: vi.fn(), onOfficeShortcuts: vi.fn(),
  };
  let settings: SettingsHandle;
  let gear: HTMLButtonElement, guide: HTMLDetailsElement, summary: HTMLElement;
  const toggle = () => guide.dispatchEvent(new Event("toggle"));

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    document.body.append(hud);
    locks.attach(input);
    settings = mountSettings(hud, { ...actions, onGuideLock: open => locks.set("settingsGuide", open) });
    gear = hud.querySelector('[aria-label="Settings"]')!;
    guide = hud.querySelector(".settings-keyboard")!;
    summary = guide.querySelector("summary")!;
    gear.click();
    vi.clearAllMocks();
  });
  afterEach(() => {
    settings.destroy();
    locks.detach();
    hud.remove();
    hud.replaceChildren();
    hud.className = "";
    vi.restoreAllMocks();
    localStorage.removeItem(preference);
    vi.unstubAllGlobals();
  });

  it("keeps the preference separate from the read-only guide and its reaction labels", () => {
    expect(guide.open).toBe(false);
    expect(computeAccessibleName(summary)).toBe("Keyboard controls");
    expect(guide.querySelector("button, input, a, select")).toBeNull();
    expect(Array.from(guide.querySelectorAll("kbd"), key => key.textContent)).toEqual(
      ["W", "A", "S", "D", "E", "Enter", "Escape", ...EMOTES.map((_, i) => String(i + 1))],
    );
    expect(Array.from(guide.querySelectorAll(".settings-reactions span"), row => row.textContent)).toEqual(
      EMOTES.map((emote, i) => (i + 1) + " " + EMOTE_TEXT[emote].label),
    );
    const writes = vi.spyOn(Storage.prototype, "setItem");
    summary.focus();
    summary.click();
    toggle();
    expect(guide.open).toBe(true);
    expect(locks.locked).toBe(true);
    for (const key of ["Enter", " "]) {
      const press = (repeat: boolean) => new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true });
      expect(summary.dispatchEvent(press(false))).toBe(true);
      expect(summary.dispatchEvent(press(true))).toBe(false);
    }
    summary.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.activeElement).toBe(gear);
    expect(locks.locked).toBe(false);
    expect(guide.open).toBe(false);
    expect(writes).not.toHaveBeenCalled();
    for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
  });

  it("updates the guide and the current session without moving focus or activating an action", () => {
    const input = shortcut();
    expect(input.checked).toBe(true);
    expect(computeAccessibleName(input)).toBe("Office letter and number shortcuts");
    expect(computeAccessibleDescription(input)).toContain("Arrow keys and action buttons still work.");
    expect(computeAccessibleDescription(input)).toContain("Games, whiteboards and Map Studio have their own controls.");
    expect(guide.previousElementSibling).toBe(input.closest(".settings-shortcuts"));
    input.focus();
    input.click();
    expect(document.activeElement).toBe(input);
    expect(settings.values().officeShortcuts).toBe(false);
    expect(localStorage.getItem(preference)).toBe("0");
    expect(guide.querySelector(".settings-move")?.textContent).toBe("Arrow keys");
    expect(guide.querySelector(".settings-station")?.textContent).toContain("Enter or Space");
    expect(guide.querySelector(".settings-reactions kbd")).toBeNull();
    expect(guide.querySelector(".settings-reactions p")?.textContent).toBe("Use the reaction buttons.");
    expect(Array.from(guide.querySelectorAll("kbd"), el => el.textContent)).toEqual(["Enter", "Space", "Enter", "Escape"]);
    expect(Array.from(guide.querySelectorAll(".settings-reactions span"), el => el.textContent))
      .toEqual(EMOTES.map(emote => EMOTE_TEXT[emote].label));
    expect(actions.onOfficeShortcuts).toHaveBeenCalledWith(false);
    settings.endSession();
    settings.applyToGame();
    expect(actions.onOfficeShortcuts).toHaveBeenLastCalledWith(false);
    input.click();
    expect(actions.onOfficeShortcuts).toHaveBeenLastCalledWith(true);
    expect(localStorage.getItem(preference)).toBe("1");
    expect(guide.querySelector(".settings-station kbd")?.textContent).toBe("E");
    expect(guide.querySelector(".settings-reactions p")).toBeNull();
  });

  it.each([["0", false], ["1", true], ["invalid", true]] as const)("loads a saved value of %s", (value, enabled) => {
    settings.destroy();
    localStorage.setItem(preference, value);
    settings = mountSettings(hud, actions);
    expect(shortcut().checked).toBe(enabled);
    expect(settings.values().officeShortcuts).toBe(enabled);
    expect(!!hud.querySelector(".settings-reactions kbd")).toBe(enabled);
  });

  it("clears the unavailable notice when a write succeeds after a failed initial read", () => {
    settings.destroy();
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw Error("Unavailable"); });
    settings = mountSettings(hud, actions);
    const note = hud.querySelector("#office-shortcut-storage")!;
    expect(note.textContent).toContain("This tab only");
    shortcut().click();
    expect(note.textContent).toBe("");
    read.mockRestore();
    expect(localStorage.getItem(preference)).toBe("0");
    settings.destroy();
    settings = mountSettings(hud, actions);
    expect(shortcut().checked).toBe(false);
  });

  it.each(["read", "write"])("preserves the tab choice when storage fails on %s", failure => {
    if (failure === "read") {
      settings.destroy();
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw Error("Unavailable"); });
      settings = mountSettings(hud, actions);
      hud.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!.click();
    }
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error("Unavailable"); });
    const input = shortcut();
    input.focus();
    input.click();
    expect(input.checked).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(computeAccessibleDescription(input)).toContain("This tab only");
    expect(hud.querySelector("#office-shortcut-storage")?.textContent).toContain("could not be saved");
    settings.endSession();
    settings.applyToGame();
    expect(actions.onOfficeShortcuts).toHaveBeenLastCalledWith(false);
    settings.destroy();
    input.click();
    expect(actions.onOfficeShortcuts).toHaveBeenLastCalledWith(false);
  });

  it("passes arrows through both closed toolbar controls without forwarding disabled letters", () => {
    shortcut().click();
    gear.click();
    const trusted = vi.fn();
    hud.addEventListener("keydown", trusted);
    for (const button of [gear, hud.querySelector<HTMLButtonElement>(".hud-toggle-btn")!]) {
      button.focus();
      for (const keyCode of [87, 65, 83, 68, 69, 37, 38, 39, 40]) {
        button.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, keyCode }));
      }
    }
    expect(trusted.mock.calls.map(([event]) => event.keyCode)).toEqual([37, 38, 39, 40, 37, 38, 39, 40]);
    hud.removeEventListener("keydown", trusted);
  });

  it("keeps another lock intact and retires a queued toggle with its session", () => {
    summary.focus();
    expect(input.setInputLocked.mock.calls).toEqual([[true]]);
    summary.click();
    toggle();
    locks.set("studio", true);
    settings.endSession();
    expect(guide.open).toBe(false);
    expect(gear.getAttribute("aria-expanded")).toBe("false");
    expect(locks.locked).toBe(true);
    locks.set("studio", false);
    expect(input.setInputLocked.mock.calls).toEqual([[true], [false]]);
    summary.click();
    toggle();
    expect(guide.open).toBe(false);
    expect(locks.locked).toBe(false);
    gear.click();
    expect(guide.open).toBe(false);
    expect(document.activeElement).not.toBe(summary);
  });

  it("releases only its own lock on explicit close, hiding the HUD, outside focus and disposal", () => {
    const other = document.createElement("button");
    hud.append(other);
    for (const close of [
      () => gear.click(),
      () => hud.querySelector<HTMLButtonElement>(".hud-toggle-btn")!.click(),
      () => other.focus(),
    ]) {
      summary.click();
      toggle();
      expect(locks.locked).toBe(true);
      close();
      expect(guide.open).toBe(false);
      expect(locks.locked).toBe(false);
      if (hud.classList.contains("hud-hidden")) hud.querySelector<HTMLButtonElement>(".hud-toggle-btn")!.click();
      gear.click();
    }
    summary.click();
    toggle();
    settings.destroy();
    expect(locks.locked).toBe(false);
    summary.click();
    toggle();
    expect(guide.open).toBe(false);
    expect(locks.locked).toBe(false);
  });
});
