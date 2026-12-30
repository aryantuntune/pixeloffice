// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toasts } from "./toasts";

let root: HTMLElement;
let updates: Toasts;
let resize: () => void;
let height: number;
const list = () => root.querySelector<HTMLElement>(".toast-list")!;
const latest = () => root.querySelector<HTMLButtonElement>(".toast-latest")!;
const texts = () => Array.from(root.querySelectorAll(".toast-text"), el => el.textContent);

// Model a two-row viewport. Real font wrapping and scroll clipping are checked
// in the browser, including when the same list moves to Office tools.
beforeEach(() => {
  vi.useFakeTimers();
  height = 100;
  vi.stubGlobal("ResizeObserver", class {
    constructor(fit: () => void) { resize = fit; }
    observe() {}
    disconnect() {}
  });
  root = document.createElement("div");
  document.body.append(root);
  updates = new Toasts(root);
  updates.show("One");
  const viewport = list();
  expect(viewport).not.toBeNull();
  Object.defineProperties(viewport, {
    clientHeight: { get: () => height },
    scrollHeight: { get: () => Array.from(viewport.children).reduce((n, el) => n + ((el as HTMLElement).offsetHeight || 50), 0) },
  });
  resize();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  root.remove();
});

describe("Transient office updates", () => {
  it("keeps the latest in view on arrival, reflow and return from a folded view", () => {
    const draft = document.createElement("input");
    root.append(draft);
    draft.focus();
    updates.show("Two");
    updates.show("Three", "meeting");
    updates.show("Four", "broadcast");
    expect(list().scrollTop).toBe(100);
    expect(latest().hidden).toBe(true);
    height = 60;
    resize();
    expect(list().scrollTop).toBe(140);
    height = 0;
    resize();
    updates.show("Five", "broadcast");
    height = 120;
    resize();
    expect(list().scrollTop).toBe(80);
    expect(texts()).toEqual(["Two", "Three", "Four", "Five"]);
    expect(document.activeElement).toBe(draft);
  });

  it("aligns the newest complete announcement when its scroll arrives after a refit", () => {
    updates.show("Two");
    updates.receive({ kind: "broadcast", purpose: "announcement", message: "Three" });
    expect(list().scrollTop).toBe(50);
    // The fit boundary moves before either the scroll event or resize observer runs.
    height = 75;
    list().dispatchEvent(new Event("scroll"));
    expect(list().scrollTop).toBe(75);
    expect(latest().hidden).toBe(true);
    resize();
    expect(list().scrollTop).toBe(75);
  });

  it("coalesces consecutive alignments, then consumes the matching position once", () => {
    updates.show("Two");
    updates.show("Three");
    height = 85;
    resize();
    height = 70;
    resize();
    expect(list().scrollTop).toBe(80);
    list().dispatchEvent(new Event("scroll"));
    height = 55;
    list().dispatchEvent(new Event("scroll"));
    expect(latest().hidden).toBe(false);
    expect(list().scrollTop).toBe(80);
  });

  it("does not keep a missing scroll event pending across later frames", () => {
    // jsdom's animation frames and the fake timer clock can advance independently.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => window.setTimeout(() => cb(16), 16));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
    updates.show("Two");
    updates.show("Three");
    vi.advanceTimersByTime(100);
    height = 70;
    list().dispatchEvent(new Event("scroll"));
    expect(latest().hidden).toBe(false);
    expect(list().scrollTop).toBe(50);
  });

  it("keeps a different reading position even if resize runs before the scroll event", () => {
    updates.show("Two");
    updates.show("Three");
    list().focus();
    list().scrollTop = 16;
    height = 70;
    resize();
    list().dispatchEvent(new Event("scroll"));
    expect(list().scrollTop).toBe(16);
    expect(latest().hidden).toBe(false);
    latest().focus();
    latest().click();
    expect(document.activeElement).toBe(list());
    expect(latest().hidden).toBe(true);
    expect(list().scrollTop).toBe(80);
  });

  it("forgets alignment when Office tools takes over and after the last card leaves", () => {
    updates.show("Two");
    updates.show("Three");
    root.classList.add("office-tools");
    resize();
    expect(list().hasAttribute("tabindex")).toBe(false);
    root.classList.remove("office-tools");
    height = 70;
    list().dispatchEvent(new Event("scroll"));
    expect(latest().hidden).toBe(false);
    latest().click();
    expect(list().scrollTop).toBe(80);
    vi.advanceTimersByTime(6250);
    height = 100;
    updates.show("First after empty");
    expect(list().scrollTop).toBe(0);
    expect(latest().hidden).toBe(true);
  });

  it("offers Latest immediately on reading back, without waiting for another update", () => {
    updates.show("Two");
    updates.show("Three");
    list().focus();
    list().scrollTop = 0;
    list().dispatchEvent(new Event("scroll"));
    expect(latest().hidden).toBe(false);
    expect(document.activeElement).toBe(list());
    expect(list().scrollTop).toBe(0);
    latest().click();
    expect(list().scrollTop).toBe(50);
    expect(latest().hidden).toBe(true);
  });

  it("leaves a reader in place and makes returning to the latest explicit", () => {
    updates.show("Two");
    updates.show("Three");
    list().focus();
    list().scrollTop = 12;
    list().dispatchEvent(new Event("scroll"));
    updates.show("Four", "broadcast");
    resize();
    expect(list().scrollTop).toBe(12);
    expect(latest()?.hidden).toBe(false);
    expect(document.activeElement).toBe(list());
    latest().focus();
    latest().click();
    expect(list().scrollTop).toBe(100);
    expect(document.activeElement).toBe(list());
    expect(latest().hidden).toBe(true);
  });

  it("keeps a shrinking stack focused and returns to a neutral HUD control on expiry", () => {
    const eye = document.createElement("button");
    eye.className = "hud-toggle-btn";
    root.append(eye);
    updates.show("Two");
    const retire = updates.show("Three");
    list().focus();
    retire();
    expect(document.activeElement).toBe(list());
    expect(list().getAttribute("tabindex")).toBe("-1");
    vi.advanceTimersByTime(6250);
    expect(document.activeElement).toBe(eye);
  });

  it("reveals the beginning of a tall notice and respects scrolling within it", () => {
    updates.show("Two");
    updates.show("An extra tall update");
    Object.defineProperty(list().lastElementChild, "offsetHeight", { value: 140 });
    resize();
    expect(list().scrollTop).toBe(100);
    list().scrollTop = 125;
    list().dispatchEvent(new Event("scroll"));
    expect(latest().hidden).toBe(true);
    updates.show("Four", "broadcast");
    expect(list().scrollTop).toBe(125);
    expect(latest().hidden).toBe(false);
  });

  it("does not mistake positioning an oversized update for reading earlier notices", () => {
    updates.show("Two");
    updates.show("Three");
    Object.defineProperty(list().lastElementChild, "offsetHeight", { value: 140 });
    resize();
    list().dispatchEvent(new Event("scroll"));
    updates.show("Four", "broadcast");
    expect(list().scrollTop).toBe(190);
    expect(latest().hidden).toBe(true);
  });

  it("lets native arrows scroll without also walking, and lets key releases through", () => {
    updates.show("Two");
    updates.show("Three");
    list().focus();
    const received = vi.fn();
    root.addEventListener("keydown", received);
    root.addEventListener("keyup", received);
    for (const key of ["ArrowUp", "ArrowDown"]) {
      expect(list().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))).toBe(true);
      list().dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
    }
    list().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(received.mock.calls.map(([event]) => event.type)).toEqual(["keyup", "keyup", "keydown"]);
  });

  it("anchors a focused integration on insertion and withdrawal in Office tools", () => {
    const action = document.createElement("button");
    root.className = "office-tools-body";
    root.append(action);
    action.getBoundingClientRect = () => new DOMRect(0, 50 * texts().length - root.scrollTop, 120, 40);
    action.focus();
    const retire = updates.show("Two");
    expect(root.scrollTop).toBe(50);
    expect(document.activeElement).toBe(action);
    retire();
    expect(root.scrollTop).toBe(0);
    expect(document.activeElement).toBe(action);
  });

  it("clears the cue after manual scroll and keeps the existing six-second lifetime", () => {
    updates.show("Two");
    updates.show("Three");
    list().scrollTop = 0;
    list().dispatchEvent(new Event("scroll"));
    const retire = updates.show("Four");
    expect(latest()?.hidden).toBe(false);
    list().scrollTop = 100;
    list().dispatchEvent(new Event("scroll"));
    expect(latest().hidden).toBe(true);
    retire();
    expect(texts()).toEqual(["One", "Two", "Three"]);
    vi.advanceTimersByTime(5999);
    expect(root.querySelector(".toast-out")).toBeNull();
    vi.advanceTimersByTime(1);
    expect(root.querySelectorAll(".toast-out")).toHaveLength(3);
    vi.advanceTimersByTime(250);
    expect(root.querySelector(".toast-stack")!.childElementCount).toBe(0);
  });
});
