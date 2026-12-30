// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { watchSettingsVisibility } from "./settings-visibility";

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function settings() {
  const menu = document.createElement("div");
  menu.innerHTML = `
    <details><summary>Pair</summary></details>
    <div class="settings-popups">
      <label>Desktop alerts<input type="checkbox" aria-describedby="popup-status"></label>
      <p tabindex="-1" id="popup-status">Requires browser permission.</p>
      <button aria-describedby="popup-status" aria-disabled="true">Calls only</button>
    </div>
    <button>Tour</button>`;
  document.body.append(menu);
  Object.defineProperties(menu, { clientWidth: { value: 250 }, clientHeight: { value: 100 }, clientTop: { value: 1 } });
  menu.getBoundingClientRect = () => new DOMRect(0, 19, 252, 102);
  const field = (selector: string, top: number, height: number) => {
    const el = menu.querySelector<HTMLElement>(selector)!;
    el.style.outlineWidth = el.style.outlineOffset = "2px";
    const box = { top, height };
    el.getBoundingClientRect = () => new DOMRect(10, box.top - menu.scrollTop, 180, box.height);
    return { el, box };
  };
  const choice = field("input", 92, 16).el;
  field("label", 85, 30);
  const status = field("#popup-status", 118, 25.2);
  const calls = field(".settings-popups button", 150, 34).el;
  const summary = field("summary", 25, 30).el;
  const tour = field(":scope > button", 190, 20).el;
  let notify = () => {};
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: () => void) { notify = cb; }
    observe = vi.fn();
    disconnect = disconnect;
  });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(++id, cb); return id; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const settle = () => {
    const queued = Array.from(frames.values());
    frames.clear();
    queued.forEach(cb => cb(0));
  };
  stop = watchSettingsVisibility(menu);
  return { menu, choice, status, calls, tour, summary, notify, frames, settle, disconnect };
}

it("reveals the popup choice with its description and rechecks a wrapped status at fixed menu height", () => {
  const { menu, choice, status, settle, frames, notify } = settings();
  choice.focus();
  notify();
  expect(frames.size).toBe(1);
  settle();
  expect(menu.scrollTop).toBe(24);
  status.box.height = 42;
  notify();
  settle();
  expect(menu.scrollTop).toBe(40);
  expect(document.activeElement).toBe(choice);
  menu.scrollTop = 0;
  menu.dispatchEvent(new Event("scroll"));
  notify(); // A later row resized, but this control and its description did not.
  settle();
  expect(menu.scrollTop).toBe(0);
  choice.blur();
  choice.focus();
  settle();
  expect(menu.scrollTop).toBe(40);
});

it("fits a pending calls action and its existing status handoff in both scroll directions", () => {
  const { menu, choice, calls, status, settle } = settings();
  menu.scrollTop = 120;
  calls.focus();
  settle();
  expect(menu.scrollTop).toBe(98);
  status.el.focus({ preventScroll: true });
  calls.hidden = true;
  settle();
  expect(menu.scrollTop).toBe(65);
  expect(document.activeElement).toBe(status.el);
  choice.focus();
  settle();
  expect(menu.scrollTop).toBe(65);
});

it("reserves the final keyboard outline when the first status frame still uses native styling", () => {
  const { menu, status, settle } = settings();
  status.el.style.outlineWidth = "3px";
  status.el.style.outlineOffset = "0px";
  status.el.focus({ preventScroll: true });
  settle();
  // The authored 2px outline and 2px offset arrive without a resize.
  expect(status.el.getBoundingClientRect().bottom + 4).toBeLessThanOrEqual(120);
  expect(menu.scrollTop).toBe(28);
});

it("prioritizes the focused ring if the entire description cannot fit", () => {
  const { menu, choice, status, settle } = settings();
  status.box.height = 160;
  menu.scrollTop = 100;
  choice.focus();
  settle();
  expect(menu.scrollTop).toBe(68);
  expect(document.activeElement).toBe(choice);
});

it("uses the current target, including summary and Tour, and cancels a queued fit on close", () => {
  const { menu, summary, tour, choice, settle, frames, disconnect, notify } = settings();
  choice.focus();
  tour.focus();
  settle();
  expect(menu.scrollTop).toBe(94);
  summary.focus();
  settle();
  expect(menu.scrollTop).toBe(1);
  tour.focus();
  tour.blur();
  settle();
  expect(menu.scrollTop).toBe(1);
  choice.focus();
  expect(frames.size).toBe(1);
  stop!();
  expect(frames.size).toBe(0);
  expect(disconnect).toHaveBeenCalledOnce();
  tour.focus();
  notify();
  expect(frames.size).toBe(0);
});

it("leaves a press, hidden panel or disconnected panel alone", () => {
  const { menu, choice, settle, notify } = settings();
  const matches = menu.matches.bind(menu);
  const active = vi.spyOn(menu, "matches").mockImplementation(s => s === ":active" || matches(s));
  choice.focus();
  settle();
  expect(menu.scrollTop).toBe(0);
  active.mockRestore();
  menu.hidden = true;
  notify();
  settle();
  expect(menu.scrollTop).toBe(0);
  menu.hidden = false;
  choice.focus();
  notify();
  menu.remove();
  settle();
  expect(menu.scrollTop).toBe(0);
});

it("uses the visible part of the panel when a viewport edge cuts through it", () => {
  const { menu, choice, settle } = settings();
  vi.stubGlobal("innerHeight", 110);
  choice.focus();
  settle();
  expect(menu.scrollTop).toBe(34);
  vi.stubGlobal("innerHeight", 100);
  window.dispatchEvent(new Event("resize"));
  settle();
  expect(menu.scrollTop).toBe(44);
});
