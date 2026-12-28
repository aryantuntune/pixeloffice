// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { WhiteboardElement } from "@pixeloffice/shared";
import { WhiteboardSession } from "../whiteboard-session";
import { mountWhiteboard } from "./whiteboard";

const island = vi.hoisted(() => ({ edit: (_: WhiteboardElement[]) => {} }));
vi.mock("./whiteboard-excalidraw", () => ({
  createBoardIsland(host: HTMLElement, opts: { onChange(elements: WhiteboardElement[]): void }) {
    island.edit = opts.onChange;
    host.tabIndex = 0;
    return { ready: Promise.resolve(), updateScene() {}, destroy() {} };
  },
}));

const address = { board: "Engineering", epoch: 1, revision: 0, attemptId: 1 } as const;
const first = { id: "a", type: "rectangle", index: "a0", version: 1 };
const next = { ...first, version: 2 };
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function editing() {
  vi.useFakeTimers();
  const allocate = vi.fn(() => "blob:local"), revoke = vi.fn(), choose = vi.fn(() => false);
  vi.stubGlobal("URL", { createObjectURL: allocate, revokeObjectURL: revoke });
  vi.stubGlobal("confirm", choose);
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const scene = vi.spyOn(WhiteboardSession.prototype, "exportScene");
  const wire = { open: vi.fn(), confirm: vi.fn(), close: vi.fn(), clear: vi.fn(), update: vi.fn() };
  const api = mountWhiteboard(document.body, { ...wire, onOpenChange: vi.fn() });
  const dialog = document.querySelector("dialog")!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const copy = () => dialog.querySelector<HTMLButtonElement>(".wb-export");
  const done = dialog.querySelector<HTMLButtonElement>(".wb-done")!;
  const recovery = dialog.querySelector<HTMLButtonElement>(".wb-notice button")!;
  async function begin(attemptId: number) {
    const cursor = { ...address, attemptId };
    api.open(cursor.board);
    expect(copy()).toBeNull();
    api.handleStateChunk({ ...cursor, chunkIndex: 0, totalChunks: 1, elements: [first] });
    await vi.waitFor(() => expect(wire.confirm).toHaveBeenCalledTimes(attemptId));
    expect(copy()).toBeNull();
    api.handleReady(cursor);
    expect(copy()?.textContent).toBe("Download editable copy");
  }
  await begin(1);
  const control = copy()!;
  const status = document.getElementById(control.getAttribute("aria-describedby")!)!;
  const host = dialog.querySelector<HTMLElement>(".wb-surface > div")!;
  const latest = () => JSON.parse(scene.mock.results.at(-1)!.value);
  return { api, wire, click, allocate, revoke, choose, copy, control, status, done, recovery, host, begin, latest };
}

it("requests the local view without flushing, acknowledging or claiming a save", async () => {
  const { api, wire, click, control, status, recovery, latest, revoke } = await editing();
  control.focus();
  recovery.click();
  expect(click).not.toHaveBeenCalled();
  control.click();
  expect(document.activeElement).toBe(control);
  expect(status.textContent).toMatch(/requested.*check/i);
  expect(status.textContent).not.toMatch(/saved|unconfirmed/i);
  expect(click.mock.contexts[0]).toMatchObject({ download: "Engineering.excalidraw" });
  expect(latest()).toEqual({ type: "excalidraw", version: 2, source: "PixelOffice", elements: [first], appState: {}, files: {} });
  island.edit([next]);
  control.click();
  expect(latest().elements).toEqual([next]);
  expect(status.textContent).toContain("unconfirmed");
  expect(wire.update).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(151);
  control.click();
  expect(status.textContent).toContain("unconfirmed");
  expect(wire.update).toHaveBeenCalledOnce();
  api.handleAck({ ...address, revision: 1, operationId: 1, action: "update", result: "applied", elements: [next] });
  api.handleUpdate({ ...address, revision: 2, elements: [{ ...next, version: 3, isDeleted: true }] });
  control.click();
  expect(latest().elements).toEqual([]);
  expect(status.textContent).not.toMatch(/unconfirmed|saved/i);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(revoke).toHaveBeenCalledTimes(4);
  expect(wire.update).toHaveBeenCalledOnce();
  expect(wire.clear).not.toHaveBeenCalled();
  expect(wire.close).not.toHaveBeenCalled();
  api.destroy();
});

it("keeps later recovery and discard choices independent from ordinary copies", async () => {
  const { api, click, choose, copy, control, done, recovery, latest } = await editing();
  island.edit([next]);
  control.click();
  const later = { ...next, version: 3 };
  island.edit([later]);
  done.click();
  expect(copy()).toBeNull();
  control.click();
  expect(click).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(15_001);
  expect(document.activeElement).toBe(recovery);
  done.click();
  expect(choose).toHaveBeenCalledWith(expect.stringMatching(/discard/i));
  expect(recovery.hidden).toBe(false);
  recovery.click();
  expect(latest().elements).toEqual([later]);
  expect(click).toHaveBeenCalledTimes(2);
  api.destroy();
  expect(choose).toHaveBeenCalledOnce();
});

it("does not suppress a disconnect offer after a normal copy of a pending view", async () => {
  const { api, click, choose, control } = await editing();
  island.edit([next]);
  control.click();
  api.destroy();
  expect(choose).toHaveBeenCalledWith(expect.stringMatching(/disconnected/i));
  expect(click).toHaveBeenCalledOnce();
});

it("keeps failures retryable and retires each editing view’s action", async () => {
  const { api, click, allocate, revoke, control, status, begin, done, copy } = await editing();
  const fail = () => { throw Error("local failure"); };
  allocate.mockImplementationOnce(fail);
  control.click();
  expect(status.textContent).toMatch(/prepare.*try again/i);
  expect(click).not.toHaveBeenCalled();
  click.mockImplementationOnce(fail);
  control.click();
  expect(status.textContent).toMatch(/uncertain.*check/i);
  expect(click).toHaveBeenCalledOnce();
  control.click();
  expect(status.textContent).toMatch(/requested/i);
  done.click();
  await begin(2);
  expect(copy()).not.toBe(control);
  expect(status.textContent).not.toMatch(/requested|uncertain/i);
  control.click();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(click).toHaveBeenCalledTimes(2);
  expect(revoke).toHaveBeenCalledTimes(2);
  api.destroy();
});

it("retires the action across a remote Clear and rechecks ownership after focus changes", async () => {
  const { api, click, control, copy, latest } = await editing();
  api.handleClear({ ...address, revision: 1, epoch: 2 });
  expect(copy()).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  control.click();
  expect(click).not.toHaveBeenCalled();
  const fresh = copy()!;
  fresh.click();
  expect(latest().elements).toEqual([]);
  fresh.blur();
  fresh.addEventListener("focus", () => api.destroy());
  fresh.click();
  expect(click).toHaveBeenCalledOnce();
});

it.each(["Win32", "MacIntel"])("guards only the editor’s dead image shortcut on %s", async platform => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const mac = platform === "MacIntel";
  const { api, host, click, control, status, done } = await editing();
  const input = host.appendChild(document.createElement("textarea"));
  const inner = host.appendChild(document.createElement("dialog"));
  const send = (key: string, flags: KeyboardEventInit = {}, target: HTMLElement = host) =>
    target.dispatchEvent(new KeyboardEvent("keydown", {
      key, ctrlKey: !mac, metaKey: mac, shiftKey: true, bubbles: true, cancelable: true, ...flags,
    }));
  expect(send("E")).toBe(false);
  expect(status.textContent).toMatch(/image export/i);
  expect(send("e", { ctrlKey: mac, metaKey: !mac })).toBe(true);
  expect(send("E", { repeat: true })).toBe(false);
  expect(send("E", { isComposing: true })).toBe(true);
  expect(send("E", { altKey: true })).toBe(true);
  expect(send("E", {}, input)).toBe(true);
  expect(send("E", {}, inner)).toBe(true);
  expect(send("E", {}, done)).toBe(true);
  expect(send("s", { shiftKey: false })).toBe(true);
  expect(send("S")).toBe(true);
  expect(send("o", { shiftKey: false })).toBe(true);
  expect(send("Enter", { ctrlKey: false, shiftKey: false, repeat: true }, control)).toBe(false);
  done.click();
  expect(send("E")).toBe(true);
  expect(click).not.toHaveBeenCalled();
  api.destroy();
});
