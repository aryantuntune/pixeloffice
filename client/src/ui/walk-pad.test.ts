// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { WalkInput } from "../game/walk-input";
import { mountWalkPad } from "./walk-pad";
import { mountSettings } from "./settings";
import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function setup() {
  const root = document.createElement("div");
  document.body.append(root);
  const input = new WalkInput(() => "idle", vi.fn());
  const pad = mountWalkPad(root, input);
  cleanup.push(pad.destroy);
  pad.show(true);
  const down = root.querySelector<HTMLButtonElement>(".walk-down")!;
  const right = root.querySelector<HTMLButtonElement>(".walk-right")!;
  const captures = new Map<HTMLButtonElement, number>();
  for (const button of Array.from(root.querySelectorAll("button"))) {
    button.setPointerCapture = id => { captures.set(button, id); };
    button.hasPointerCapture = id => captures.get(button) === id;
    button.releasePointerCapture = () => { captures.delete(button); };
  }
  function send(type: string, id = 1, button = down, primary = true) {
    if (type === "lostpointercapture") captures.delete(button);
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
    Object.assign(event, { pointerId: id, isPrimary: primary });
    button.dispatchEvent(event);
  }
  return { root, input, pad, down, right, captures, send };
}

describe("Walk buttons", () => {
  it("exposes four named directions and disallows a secondary press or compatibility click", () => {
    const { root, input, down, right, captures, send } = setup();
    expect(Array.from(root.querySelectorAll("button"), b => b.getAttribute("aria-label")))
      .toEqual(["Walk left", "Walk up", "Walk down", "Walk right"]);
    send("pointerdown", 3, right, false);
    expect(captures.size).toBe(0);
    send("pointerdown");
    send("pointerdown", 2, right);
    send("pointerup", 2, right);
    expect(captures.get(down)).toBe(1);
    expect(captures.size).toBe(1);
    expect(down.classList.contains("is-held")).toBe(true);
    send("pointerup");
    send("lostpointercapture");
    expect(captures.size).toBe(0);
    expect(input.take(null)).toBe("down");
    down.dispatchEvent(new MouseEvent("click", { detail: 1 }));
    expect(input.take(null)).toBeNull();
    right.click();
    expect(input.take(null)).toBe("right");
    expect(input.take(null)).toBeNull();
  });

  it.each(["pointercancel", "lostpointercapture", "blur", "resize", "visibilitychange",
    "pagehide", "hide", "destroy", "keyboard", "reset"])("retires capture on %s", reason => {
    const { input, pad, down, captures, send } = setup();
    send("pointerdown");
    if (reason === "hide") pad.show(false);
    else if (reason === "destroy") pad.destroy();
    else if (reason === "keyboard") expect(input.held("up")).toBe("up");
    else if (reason === "reset") input.reset();
    else if (reason === "visibilitychange") document.dispatchEvent(new Event(reason));
    else if (reason === "lostpointercapture" || reason === "pointercancel") send(reason);
    else window.dispatchEvent(new Event(reason));
    expect(captures.size).toBe(0);
    expect(down.classList.contains("is-held")).toBe(false);
    send("pointerup");
    expect(input.take(null)).toBeNull();
    if (reason === "destroy" || reason === "hide") {
      down.click();
      expect(input.take(null)).toBeNull();
    }
  });

  it("fails closed if the pointer already disappeared and suppresses held Enter", () => {
    const { input, down, send } = setup();
    down.setPointerCapture = () => { throw new Error("no pointer"); };
    send("pointerdown");
    expect(input.take(null)).toBeNull();
    expect(down.classList.contains("is-held")).toBe(false);
    for (const key of ["Enter", " "]) {
      for (const repeat of [true, false]) {
        const event = new KeyboardEvent("keydown", { key, repeat, cancelable: true });
        expect(down.dispatchEvent(event)).toBe(!repeat);
      }
    }
  });
});

describe("Walking button preference", () => {
  const key = "pixeloffice.settings.walkPad";
  function preferences(coarse: boolean) {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: coarse && query === "(pointer: coarse)" }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const parent = document.body.appendChild(document.createElement("div"));
    const onWalkPad = vi.fn();
    const settings = mountSettings(parent, {
      onZoom: vi.fn(), onHideNpcs: vi.fn(), onReducedMotion: vi.fn(), onWalkPad,
      onShowTour: vi.fn(), onLocationSync: vi.fn(), onLocationRequest: vi.fn(),
    });
    cleanup.push(settings.destroy);
    parent.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!.click();
    const checkbox = parent.querySelector<HTMLInputElement>('[aria-labelledby="office-walk-label"]')!;
    settings.applyToGame();
    return { checkbox, settings, onWalkPad };
  }

  it.each([true, false])("starts from the primary pointer and preserves the choice across welcomes (%s)", coarse => {
    const { checkbox, settings, onWalkPad } = preferences(coarse);
    expect(computeAccessibleName(checkbox)).toBe("Walking buttons");
    expect(checkbox.checked).toBe(coarse);
    expect(localStorage.getItem(key)).toBeNull();
    checkbox.click();
    expect(localStorage.getItem(key)).toBe(coarse ? "0" : "1");
    settings.applyToGame();
    expect(onWalkPad.mock.calls).toEqual([[coarse], [!coarse], [!coarse]]);
    settings.destroy();
    expect(preferences(coarse).checkbox.checked).toBe(!coarse);
  });

  it("retains a tab-only choice when storage rejects the write", () => {
    const { checkbox, settings, onWalkPad } = preferences(false);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Blocked"); });
    checkbox.click();
    settings.applyToGame();
    expect(computeAccessibleDescription(checkbox)).toBe("This tab only");
    expect(settings.values().walkPad).toBe(true);
    expect(onWalkPad).toHaveBeenLastCalledWith(true);
  });
});
