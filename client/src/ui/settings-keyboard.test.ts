// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeAccessibleName } from "dom-accessibility-api";
import { EMOTES } from "@pixeloffice/shared";
import { EMOTE_TEXT } from "../emote-feedback";
import { OfficeInputLocks } from "../input-locks";
import { mountSettings, type SettingsHandle } from "./settings";

describe("Settings keyboard reference", () => {
  const hud = document.createElement("div");
  const input = { setInputLocked: vi.fn() };
  const locks = new OfficeInputLocks();
  const actions = {
    onZoom: vi.fn(), onReducedMotion: vi.fn(), onHideNpcs: vi.fn(), onShowTour: vi.fn(),
    onLocationSync: vi.fn(), onLocationRequest: vi.fn(),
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
    vi.unstubAllGlobals();
  });

  it("uses the same reaction labels in order and exposes no action or preference", () => {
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
