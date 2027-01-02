// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";
import { mountSettings } from "./settings";

const key = "pixeloffice.settings.hideNpcs";
const parent = document.createElement("div");
const onHideNpcs = vi.fn(), onZoom = vi.fn(), onReducedMotion = vi.fn();
function controls() {
  const settings = mountSettings(parent, {
    onZoom, onReducedMotion, onHideNpcs,
    onShowTour: vi.fn(), onLocationSync: vi.fn(), onLocationRequest: vi.fn(),
  });
  parent.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!.click();
  return settings;
}
const checkbox = () => Array.from(parent.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
  .find(el => computeAccessibleName(el) === "Hide office bots")!;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.body.append(parent);
  localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  parent.replaceChildren();
  parent.remove();
  localStorage.clear();
  document.body.classList.remove("reduced-motion");
});

describe("Hide office bots in the current tab", () => {
  it.each([null, "0", "1", "true", "invalid"])("restores only a valid saved choice (%s) and saves explicit changes", value => {
    if (value !== null) localStorage.setItem(key, value);
    const write = vi.spyOn(Storage.prototype, "setItem");
    const settings = controls();
    const input = checkbox();
    expect(input.checked).toBe(value === "1");
    expect(computeAccessibleDescription(input)).toBe("Hidden bots still occupy tiles.");
    settings.applyToGame();
    expect(write).not.toHaveBeenCalled();
    expect(onHideNpcs).toHaveBeenLastCalledWith(value === "1");
    input.click();
    expect(write.mock.calls).toEqual([[key, value === "1" ? "0" : "1"]]);
    settings.destroy();
    const reload = controls();
    expect(checkbox().checked).toBe(value !== "1");
    reload.destroy();
  });

  it.each(["0", "1"])("keeps either choice when writes fail over a saved %s until an actual reload", value => {
    localStorage.setItem(key, value);
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    const settings = controls();
    const input = checkbox();
    for (const hidden of [value === "0", value === "1", value === "0"]) {
      input.click();
      expect(input.checked).toBe(hidden);
      expect(settings.values().hideNpcs).toBe(hidden);
      expect(computeAccessibleDescription(input)).toContain("reload");
      expect(onHideNpcs).toHaveBeenLastCalledWith(hidden);
      expect(localStorage.getItem(key)).toBe(value);
    }
    expect(onZoom).not.toHaveBeenCalled();
    expect(onReducedMotion).not.toHaveBeenCalled();
    settings.destroy();
    input.click();
    settings.applyToGame();
    expect(onHideNpcs).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenCalledTimes(3);
    const reload = controls();
    expect(checkbox().checked).toBe(value === "1");
    reload.destroy();
  });

  it("discloses a blocked read and stays usable even if storage itself throws", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new DOMException("Blocked", "SecurityError"); });
    const settings = controls();
    const input = checkbox();
    expect(input.checked).toBe(false);
    expect(computeAccessibleDescription(input)).toContain("reload");
    input.click();
    settings.applyToGame();
    expect(onHideNpcs.mock.calls).toEqual([[true], [true]]);
    expect(settings.values().hideNpcs).toBe(true);
    settings.destroy();
  });

  it("clears a failed save notice once a later choice succeeds", () => {
    const settings = controls();
    const input = checkbox();
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("Full"); });
    input.click();
    expect(parent.querySelector("#office-bot-storage")?.getAttribute("role")).toBe("status");
    expect(computeAccessibleDescription(input)).toBe("Hidden bots still occupy tiles. Bot visibility may reset on reload.");
    input.click();
    expect(computeAccessibleDescription(input)).toBe("Hidden bots still occupy tiles.");
    expect(localStorage.getItem(key)).toBe("0");
    settings.destroy();
  });

  it("keeps zoom and motion independent when only the bot preference cannot be read", () => {
    localStorage.setItem("pixeloffice.settings.zoom.v2", "1.7");
    localStorage.setItem("pixeloffice.settings.reducedMotion", "1");
    localStorage.setItem(key, "1");
    const read = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function(this: Storage, name) {
      if (name === key) throw new Error("Blocked");
      return read.call(this, name);
    });
    const settings = controls();
    settings.applyToGame();
    expect(settings.values()).toEqual({ zoom: 1.7, reducedMotion: true, hideNpcs: false, walkPad: false, officeShortcuts: true });
    const input = checkbox();
    input.click();
    expect(settings.values()).toEqual({ zoom: 1.7, reducedMotion: true, hideNpcs: true, walkPad: false, officeShortcuts: true });
    expect(computeAccessibleDescription(input)).toContain("reload");
    expect(onZoom).toHaveBeenCalledOnce();
    expect(onReducedMotion).toHaveBeenCalledOnce();
    settings.destroy();
  });
});
