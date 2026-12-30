// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { guardBoardInput } from "./whiteboard-input";

afterEach(() => document.body.replaceChildren());

function setup() {
  const host = document.createElement("div"), canvas = document.createElement("canvas");
  const textarea = document.createElement("textarea");
  host.append(canvas, textarea);
  document.body.append(host);
  const refuse = vi.fn();
  const files = { open: vi.fn(), drop: vi.fn() };
  const release = guardBoardInput(host, refuse, files);
  const key = (target: HTMLElement, key: string, extra?: KeyboardEventInit) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...extra }));
  function transfer(type: "paste" | "drop", data: Record<string, string>, files: File[] = []) {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, type === "paste" ? "clipboardData" : "dataTransfer", {
      value: { files, types: Object.keys(data), getData: (key: string) => data[key] || "" },
    });
    return canvas.dispatchEvent(ev);
  }
  return { host, canvas, textarea, key, transfer, release, refuse, files };
}

it("guards only the current board and leaves text, ordinary tools and undo/redo alone", () => {
  const { host, canvas, textarea, refuse, release, key, files } = setup();
  expect(key(canvas, "9")).toBe(false);
  expect(key(canvas, "o", { ctrlKey: true })).toBe(false);
  expect(key(canvas, "o", { metaKey: true })).toBe(false);
  expect(key(canvas, "o", { ctrlKey: true, repeat: true })).toBe(false);
  expect(key(canvas, "o")).toBe(true);
  expect(key(canvas, "9", { isComposing: true })).toBe(true);
  expect(key(canvas, "9", { ctrlKey: true })).toBe(true);
  expect(key(canvas, "z", { ctrlKey: true, shiftKey: true })).toBe(true);
  expect(key(textarea, "9")).toBe(true);
  expect(key(document.body, "9")).toBe(true);
  host.setAttribute("inert", "");
  expect(key(canvas, "9")).toBe(true);
  host.removeAttribute("inert");
  release();
  expect(key(canvas, "9")).toBe(true);
  expect(refuse.mock.calls).toEqual([["image"]]);
  expect(files.open).toHaveBeenCalledTimes(2);
});

it.each(["paste", "drop"] as const)("refuses mixed %s before parsing files and passes vector and text input", type => {
  const { canvas, transfer, release, refuse, files } = setup();
  const downstream = vi.fn();
  canvas.addEventListener(type, downstream);
  const caption = { "text/plain": "Caption" };
  expect(transfer(type, caption, [new File([], "empty.png", { type: "image/png" })])).toBe(false);
  expect(transfer(type, { ...caption, "text/html": "<p>Caption</p><IMG>" })).toBe(false);
  expect(transfer(type, { "text/plain": "<svg></svg>" })).toBe(false);
  expect(transfer(type, { "image/webp": "" })).toBe(false);
  expect(transfer(type, { Files: "" })).toBe(false);
  expect(transfer(type, caption, [new File([], "empty.excalidraw")])).toBe(false);
  expect(downstream).not.toHaveBeenCalled();
  expect(refuse.mock.calls.slice(0, 5)).toEqual([["image"], ["image"], ["image"], ["image"], ["import"]]);
  expect(refuse).toHaveBeenCalledTimes(type === "paste" ? 6 : 5);
  expect(files.drop).toHaveBeenCalledTimes(type === "drop" ? 1 : 0);
  expect(transfer(type, caption)).toBe(true);
  expect(transfer(type, { ...caption, "text/html": "<b>Caption</b>" })).toBe(true);
  expect(transfer(type, { "application/vnd.excalidrawlib+json": "{}" })).toBe(true);
  release();
  expect(transfer(type, { Files: "" })).toBe(true);
  expect(downstream).toHaveBeenCalledTimes(4);
});

it("guards only SDK Paste, including its row, and releases reused buttons and retired editors", async () => {
  const { host, release } = setup();
  function menu(parent: HTMLElement) {
    const el = document.createElement("div");
    el.className = "excalidraw";
    el.innerHTML = '<ul class="context-menu"><li data-testid="paste"><button>Einfügen</button></li>' +
      '<li data-testid="pasteStyles"><button>Paste styles</button></li></ul>';
    parent.append(el);
    return Array.from(el.querySelectorAll("button"));
  }
  const [owned, styles] = menu(host), [other] = menu(document.body);
  const row = owned.parentElement!, activated = vi.fn();
  row.addEventListener("click", activated);
  await Promise.resolve();
  expect(owned.disabled).toBe(true);
  expect(other.disabled || styles.disabled).toBe(false);
  row.click();
  owned.click();
  expect(activated).not.toHaveBeenCalled();
  row.dataset.testid = "copy";
  styles.parentElement!.dataset.testid = "paste";
  await Promise.resolve();
  expect(owned.disabled).toBe(false);
  expect(styles.disabled).toBe(true);
  owned.click();
  expect(activated).toHaveBeenCalledOnce();
  row.dataset.testid = "paste";
  styles.parentElement!.dataset.testid = "pasteStyles";
  await Promise.resolve();
  expect(styles.disabled).toBe(false);
  expect(owned.disabled).toBe(true);
  release();
  expect(owned.disabled).toBe(false);
  row.click();
  expect(activated).toHaveBeenCalledTimes(2);
});
