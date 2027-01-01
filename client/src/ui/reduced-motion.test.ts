// @vitest-environment jsdom
import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";
import { afterEach, expect, it, vi } from "vitest";
import { mountSettings, prefersReducedMotion, type SettingsHandle } from "./settings";

const key = "pixeloffice.settings.reducedMotion";
let settings: SettingsHandle | undefined;

afterEach(() => {
  settings?.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
});

function fixture(initial: boolean, legacy = false) {
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => listeners.add(listener);
  const unsubscribe = (listener: () => void) => listeners.delete(listener);
  const media = {
    matches: initial,
    ...legacy ? { addListener: subscribe, removeListener: unsubscribe } : {
      addEventListener: (name: string, fn: () => void) => { if (name === "change") subscribe(fn); },
      removeEventListener: (name: string, fn: () => void) => { if (name === "change") unsubscribe(fn); },
    },
  };
  vi.stubGlobal("matchMedia", vi.fn((query: string) =>
    query === "(prefers-reduced-motion: reduce)" ? media : { matches: false }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const hud = document.body.appendChild(document.createElement("div"));
  hud.id = "hud-root";
  const callbacks = {
    onReducedMotion: vi.fn(), onZoom: vi.fn(), onHideNpcs: vi.fn(), onShowTour: vi.fn(),
    onLocationSync: vi.fn(), onLocationRequest: vi.fn(),
  };
  function mount() {
    settings = mountSettings(hud, callbacks);
    settings.applyToGame();
    hud.querySelector<HTMLButtonElement>(".settings-trigger")!.click();
    return hud.querySelector<HTMLInputElement>(".settings-toggle input")!;
  }
  function system(matches: boolean) {
    media.matches = matches;
    for (const fn of listeners) fn();
  }
  return { hud, callbacks, listeners, system, mount };
}

it("uses system reduced motion until the user explicitly chooses", () => {
  expect(prefersReducedMotion(null, true)).toBe(true);
  expect(prefersReducedMotion(null, false)).toBe(false);
  expect(prefersReducedMotion("0", true)).toBe(false);
  expect(prefersReducedMotion("1", false)).toBe(true);
  expect(prefersReducedMotion("false", true)).toBe(true);
  expect(prefersReducedMotion("true", false)).toBe(false);
});

it.each([false, true])("follows live changes only while mounted, including legacy listeners (%s)", legacy => {
  localStorage.setItem(key, "invalid");
  const { callbacks, listeners, mount, system } = fixture(false, legacy);
  const write = vi.spyOn(Storage.prototype, "setItem");
  const input = mount();
  expect(window.matchMedia).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
  expect(computeAccessibleName(input)).toBe("Reduce motion");
  expect(computeAccessibleDescription(input)).toBe("Follows system");
  expect(listeners.size).toBe(1);
  const [retained] = listeners;
  input.focus();
  for (const value of [true, true, false, true, false]) {
    system(value);
    expect(input.checked).toBe(value);
    expect(settings!.values().reducedMotion).toBe(value);
    expect(document.body.classList.contains("reduced-motion")).toBe(value);
    expect(document.activeElement).toBe(input);
  }
  expect(callbacks.onReducedMotion.mock.calls.flat()).toEqual([false, true, false, true, false]);
  expect(callbacks.onHideNpcs).toHaveBeenCalledTimes(1);
  expect(callbacks.onZoom).toHaveBeenCalledTimes(1);
  settings!.destroy();
  settings!.destroy();
  expect(listeners.size).toBe(0);
  system(true);
  retained();
  input.click();
  expect(callbacks.onReducedMotion).toHaveBeenCalledTimes(5);
  expect(document.body.classList.contains("reduced-motion")).toBe(false);
  expect(mount().checked).toBe(true);
  expect(listeners.size).toBe(1);
  expect(write).not.toHaveBeenCalled();
});

it("keeps the control usable without a system preference API", () => {
  const { mount } = fixture(false);
  vi.stubGlobal("matchMedia", undefined);
  const input = mount();
  expect(input.checked).toBe(false);
  expect(computeAccessibleDescription(input)).toBe("Default");
  input.click();
  expect(settings!.values().reducedMotion).toBe(true);
  expect(computeAccessibleDescription(input)).toBe("Office setting");
});

it.each([false, true])("keeps explicit %s across system changes and remount", choice => {
  const { callbacks, hud, listeners, mount, system } = fixture(!choice);
  const input = mount();
  const [retained] = listeners;
  input.click();
  expect(listeners.size).toBe(0);
  expect(localStorage.getItem(key)).toBe(choice ? "1" : "0");
  expect(computeAccessibleDescription(input)).toBe("Office setting");
  expect(hud.classList.contains("allow-office-motion")).toBe(!choice);
  system(choice);
  system(!choice);
  retained();
  expect(input.checked).toBe(choice);
  expect(callbacks.onReducedMotion.mock.calls.flat()).toEqual([!choice, choice]);
  settings!.destroy();
  expect(hud.classList.contains("allow-office-motion")).toBe(false);
  expect(document.body.classList.contains("reduced-motion")).toBe(false);
  expect(mount().checked).toBe(choice);
  expect(listeners.size).toBe(0);
  const queries = vi.mocked(window.matchMedia).mock.calls.filter(([q]) => q === "(prefers-reduced-motion: reduce)");
  expect(queries).toHaveLength(1);
});

it.each([false, true])("keeps the current choice when writes fail, reads blocked (%s)", blocked => {
  localStorage.setItem(key, "1");
  const fail = () => { throw new Error("blocked"); };
  if (blocked) vi.spyOn(Storage.prototype, "getItem").mockImplementation(fail);
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(fail);
  const { callbacks, listeners, mount, system } = fixture(false);
  const input = mount();
  expect(input.checked).toBe(!blocked);
  input.click();
  expect(computeAccessibleDescription(input)).toBe("This tab only");
  expect(listeners.size).toBe(0);
  system(true);
  system(!blocked);
  settings!.applyToGame();
  expect(callbacks.onReducedMotion.mock.calls.flat()).toEqual([!blocked, blocked, blocked]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(settings!.values().reducedMotion).toBe(blocked);
  expect(input.checked).toBe(blocked);
  settings!.destroy();
  expect(mount().checked).toBe(!blocked);
});
