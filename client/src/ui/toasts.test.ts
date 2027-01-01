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
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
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
  it("distinguishes a new peer selection from stale, unrelated and canceled gestures", () => {
    const select = (target: Element, start: number, end: number) => {
      const range = document.createRange();
      range.setStart(target.firstChild!, start);
      range.setEnd(target.firstChild!, end);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    };
    const pointer = (target: Element, type: string, pointerId = 1) => {
      target.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true }), { pointerId, isPrimary: true }));
    };
    const click = (target: Element) => target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    const peer = () => {
      updates.showPeerChat("Mira: QA", "Trace: PO-71");
      return list().lastElementChild!.querySelector(".toast-text")!;
    };
    const text = peer();
    pointer(text, "pointerdown");
    select(text, 10, 15);
    pointer(text, "pointerup");
    click(text);
    expect(text.closest(".toast-out")).toBeNull();
    expect(document.getSelection()!.toString()).toBe("Trace");
    pointer(text, "pointerdown");
    pointer(text, "pointerup");
    click(text);
    expect(text.closest(".toast-out")).not.toBeNull();
    for (const scenario of ["elsewhere", "canceled", "different pointer"]) {
      const item = peer();
      pointer(item, "pointerdown");
      select(scenario === "elsewhere" ? list().querySelector(".toast-text")! : item, 0, 3);
      if (scenario === "canceled") pointer(item, "pointercancel");
      pointer(item, "pointerup", scenario === "different pointer" ? 2 : 1);
      click(item);
      expect(item.closest(".toast-out")).not.toBeNull();
    }
    updates.show("Mira: QA: Trace: PO-71");
    const ordinary = list().lastElementChild!.querySelector(".toast-text")!;
    pointer(ordinary, "pointerdown");
    select(ordinary, 0, 3);
    pointer(ordinary, "pointerup");
    click(ordinary);
    expect(ordinary.closest(".toast-out")).not.toBeNull();
    expect(root.querySelector(".toast-status")?.textContent).toBe("");
  });

  it("removes just the current peer message on session retirement", () => {
    const retire = updates.showPeerChat("Mira", "PO-71");
    const original = list().lastElementChild!;
    updates.clearOfficeUpdates();
    expect(original.isConnected).toBe(false);
    updates.showPeerChat("Mira", "PO-71");
    retire();
    expect(texts()).toEqual(["One", "Mira: PO-71"]);
  });

  it("reserves space around an actionable peer notice only while one is present", () => {
    const stack = root.querySelector(".toast-stack")!;
    const first = updates.showPeerChat("Mira", "First");
    const second = updates.showPeerChat("Riley", "Second");
    expect(stack.classList.contains("has-peer")).toBe(true);
    expect(stack.classList.contains("has-announcement")).toBe(false);
    first();
    expect(stack.classList.contains("has-peer")).toBe(true);
    second();
    expect(stack.classList.contains("has-peer")).toBe(false);
    expect(texts()).toEqual(["One"]);
  });

  it("copies only the exact peer text on a fresh action and reports actual outcomes once", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const message = "Trace: PO-71 🧵 https://example.invalid/u?q=a:b";
    updates.showPeerChat("Mira: QA", message);
    const button = root.querySelector<HTMLButtonElement>(".toast-copy")!;
    const status = root.querySelector<HTMLElement>(".toast-status")!;
    button.focus();
    expect(writeText).not.toHaveBeenCalled();
    expect(status.textContent).toBe("");
    button.click();
    expect(button.getAttribute("aria-disabled")).toBe("true");
    button.click();
    expect(writeText.mock.calls).toEqual([[message]]);
    expect(status.textContent).toBe("");
    await Promise.resolve();
    expect(status.textContent).toBe("Message copied.");
    expect(root.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(document.activeElement).toBe(button);
    for (const key of ["Enter", " "]) {
      const held = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
      expect(button.dispatchEvent(held)).toBe(false);
    }
    writeText.mockRejectedValueOnce(new Error("Denied"));
    button.click();
    await Promise.resolve();
    expect(status.textContent).toBe("Copy unavailable. Select the text.");
    expect(button.getAttribute("aria-disabled")).toBeNull();
    expect(texts()).toEqual(["One", "Mira: QA: " + message]);
    vi.stubGlobal("navigator", {});
    button.click();
    expect(status.textContent).toBe("Copy unavailable. Select the text.");
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(root.querySelectorAll(".toast-out")).toHaveLength(0);
  });

  it.each(["focus", "selection"])("allows a single bounded reading interval for the peer %s", how => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const eye = document.createElement("button");
    eye.className = "hud-toggle-btn";
    root.append(eye);
    updates.showPeerChat("Mira", "Read this");
    const button = root.querySelector<HTMLButtonElement>(".toast-copy")!;
    if (how === "focus") button.focus();
    else {
      const text = button.closest(".toast")!.querySelector(".toast-text")!;
      document.getSelection()!.selectAllChildren(text);
    }
    vi.advanceTimersByTime(6000);
    expect(button.isConnected).toBe(true);
    expect(button.closest(".toast-out")).toBeNull();
    vi.advanceTimersByTime(5999);
    expect(button.isConnected).toBe(true);
    vi.advanceTimersByTime(1);
    expect(button.isConnected).toBe(false);
    if (how === "focus") expect(document.activeElement).toBe(eye);
    button.click();
    expect(writeText).not.toHaveBeenCalled();
  });

  it.each(["eviction", "dismissal", "expiry", "retirement"])("drops late copy results on %s", async reason => {
    let complete!: () => void;
    const writeText = vi.fn(() => new Promise<void>(resolve => { complete = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const draft = root.appendChild(document.createElement("input"));
    updates.showPeerChat("Mira", "First");
    const old = root.querySelector<HTMLButtonElement>(".toast-copy")!;
    old.focus();
    old.click();
    if (reason === "eviction") {
      updates.showPeerChat("Sam", "Second");
      updates.show("Third");
      updates.show("Fourth");
      updates.show("Fifth");
      expect(document.activeElement).toBe(list());
    } else if (reason === "dismissal") {
      draft.focus();
      old.closest(".toast")!.querySelector<HTMLElement>(".toast-text")!.click();
      expect(old.closest(".toast-out")).not.toBeNull();
    } else if (reason === "expiry") vi.advanceTimersByTime(12000);
    else {
      draft.focus();
      updates.clearOfficeUpdates();
    }
    complete();
    await Promise.resolve();
    expect(root.querySelector(".toast-status")!.textContent).toBe("");
    old.click();
    expect(writeText.mock.calls).toEqual([["First"]]);
    if (reason === "retirement" || reason === "dismissal") expect(document.activeElement).toBe(draft);
  });

  it("refuses an activation beyond the absolute deadline even if the timer has not run", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(100);
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      updates.showPeerChat("Riley", "Current message");
      const button = root.querySelector<HTMLButtonElement>(".toast-copy")!;
      button.focus();
      now.mockReturnValue(12100);
      button.click();
      expect(writeText).not.toHaveBeenCalled();
      expect(root.querySelector(".toast-status")!.textContent).toBe("");
      vi.advanceTimersByTime(6000);
      expect(button.isConnected).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it("finishes a deliberate dismissal by the original deadline even during grace", () => {
    updates.showPeerChat("Mira", "Read this");
    const copy = root.querySelector<HTMLButtonElement>(".toast-copy")!;
    copy.focus();
    vi.advanceTimersByTime(11990);
    copy.closest(".toast")!.querySelector<HTMLElement>(".toast-text")!.click();
    vi.advanceTimersByTime(10);
    expect(copy.isConnected).toBe(false);
    expect(root.querySelector(".toast-out")).toBeNull();
  });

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
