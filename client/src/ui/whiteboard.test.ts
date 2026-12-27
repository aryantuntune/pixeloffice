// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mountWhiteboard } from "./whiteboard";

// These checks exercise only the outer dialog. No baseline or editor.
vi.mock("./whiteboard-excalidraw", () => ({ createBoardIsland: vi.fn() }));
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

function fixture() {
  let notify = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { notify = callback; }
    observe() {}
    disconnect = disconnect;
  });
  const open = vi.fn(), close = vi.fn();
  const api = mountWhiteboard(document.body, {
    open, close, update: vi.fn(), clear: vi.fn(), confirm: vi.fn(), onOpenChange: vi.fn(),
  });
  const dialog = document.querySelector("dialog")!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const done = dialog.querySelector<HTMLButtonElement>(".wb-done")!;
  const panel = dialog.querySelector<HTMLElement>(".wb-notice")!;
  const retry = panel.querySelectorAll("button")[1];
  const fail = (attemptId: number) => api.handleRejected({ board: "Engineering", attemptId, action: "open", reason: "delivery" });
  api.open("Engineering");
  fail(1);
  return { dialog, done, panel, retry, api, open, close, fail, resize: () => notify(), disconnect };
}

it("ignores held activation only on outer buttons across a synchronous retry", () => {
  const { dialog, retry, done, open, close, api } = fixture();
  const key = (target: Element, key: string, repeat = true, isComposing = false) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, repeat, isComposing, bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(retry);
  expect(key(retry, "Enter", false)).toBe(true);
  retry.click();
  expect(document.activeElement).toBe(done);
  expect(open).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(1);
  expect(key(done, "Enter")).toBe(false);
  expect(key(done, " ")).toBe(false);
  expect(key(done, "Enter", true, true)).toBe(true);
  expect(key(done, " ", false)).toBe(true);
  expect(key(done, "Tab")).toBe(true);
  expect(key(done, "Escape")).toBe(true);
  const inner = document.createElement("button");
  dialog.querySelector(".wb-surface")!.append(inner);
  expect(key(inner, "Enter")).toBe(true);
  done.click();
  expect(dialog.open).toBe(false);
  expect(close).toHaveBeenCalledTimes(2);
  api.destroy();
});

it("reveals only focused recovery controls even after a retired close and late reply", () => {
  const { dialog, done, panel, retry, api, fail, resize, disconnect } = fixture();
  let height = 120;
  Object.defineProperties(panel, { clientHeight: { get: () => height }, clientWidth: { value: 300 } });
  panel.getBoundingClientRect = () => new DOMRect(0, 90, 300, 120);
  retry.style.outlineWidth = "2px";
  retry.style.outlineOffset = "2px";
  retry.getBoundingClientRect = () => new DOMRect(90, 195 - panel.scrollTop, 70, 44);
  for (const id of [2, 3]) {
    height = 128;
    retry.click();
    fail(id - 1);
    expect(document.activeElement).toBe(done);
    fail(id);
    dialog.dispatchEvent(new Event("close"));
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(retry);
    panel.scrollTop = 0;
    panel.dispatchEvent(new Event("scroll"));
    expect(panel.scrollTop).toBe(0);
    resize(); // Initial delivery for the current notice is not a resize.
    expect(panel.scrollTop).toBe(0);
    height = 120;
    resize();
    expect(panel.scrollTop).toBe(33);
    panel.scrollTop = 0;
    resize();
    expect(panel.scrollTop).toBe(0);
    done.focus();
    height = 110;
    panel.scrollTop = 0;
    resize();
    expect(panel.scrollTop).toBe(0);
  }
  disconnect.mockClear();
  api.destroy();
  expect(disconnect).toHaveBeenCalled();
  resize();
  expect(panel.scrollTop).toBe(0);
  expect(dialog.isConnected).toBe(false);
});
