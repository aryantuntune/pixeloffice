// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { Department } from "@pixeloffice/shared";
import { mountWhiteboard } from "./whiteboard";
import { createBoardIsland } from "./whiteboard-excalidraw";

vi.mock("./whiteboard-excalidraw", () => ({ createBoardIsland: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  document.body.replaceChildren();
});

const shape = (id: string, index: string, version = 1) =>
  ({ id, type: "rectangle", version, versionNonce: 10 + version, index, x: 0, y: 0, width: 20, height: 20 });
const a = shape("A", "a0"), b = shape("B", "a0"), c = shape("C", "a2"), d = shape("D", "a3");
// The editor repaired the tied key, but B has since changed. Inserting C
// between A and B would require replacing that newer boundary.
const scene = [a, { ...b, version: 3 }, c, d];
const repairs = new Map([["B", { source: b, applied: shape("B", "a1", 2) }]]);

function fixture() {
  const update = vi.fn(), clear = vi.fn(), confirm = vi.fn(), restore = vi.fn();
  const api = mountWhiteboard(document.body, {
    open: vi.fn(), close: vi.fn(), onOpenChange: vi.fn(), clear, confirm, update,
  });
  const dialog = document.querySelector("dialog")!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const note = dialog.querySelector<HTMLElement>(".wb-layer-note")!;
  const panel = dialog.querySelector<HTMLElement>(".wb-notice")!;
  async function open(board: Department, attemptId: number) {
    const address = { board, attemptId, epoch: 1, revision: 1 };
    const tool = document.createElement("button");
    vi.mocked(createBoardIsland).mockImplementationOnce(host => {
      host.append(tool);
      return { ready: Promise.resolve(), updateScene: restore, destroy: () => tool.remove() };
    });
    api.open(board);
    api.handleStateChunk({ ...address, elements: scene, chunkIndex: 0, totalChunks: 1 });
    await vi.dynamicImportSettled();
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining(address));
    api.handleReady(address);
    const { onChange } = vi.mocked(createBoardIsland).mock.calls.at(-1)![1];
    const block = (group = false) => {
      const rows = [a, shape("C", "a0V", 2)];
      if (group) rows.push(shape("D", "a0W", 2));
      onChange(rows, { repairs, order: group ? ["A", "C", "D", "B"] : ["A", "C", "B", "D"],
        moved: new Set(group ? ["C", "D"] : ["C"]) });
    };
    return { address, tool, onChange, block };
  }
  return { api, dialog, note, panel, open, restore, update, clear };
}

it("restores a refused move without covering the editor or changing the dialog name and focus", async () => {
  const { api, dialog, note, panel, open, restore, update } = fixture();
  try {
    const { block, tool, onChange } = await open("Engineering", 1);
    expect(note.textContent).toBe("");
    tool.focus();
    block(true);
    expect(restore).toHaveBeenCalledWith(scene);
    expect(note.textContent).toBe("Layer order unchanged. Try fewer shapes.");
    expect(note.getAttribute("role")).toBe("status");
    expect(note.tabIndex).toBe(-1);
    expect(dialog.getAttribute("aria-labelledby")).toBe("wb-title");
    expect(dialog.querySelector("#wb-title")?.textContent).toBe("Engineering Whiteboard");
    expect(document.activeElement).toBe(tool);
    expect(panel.hidden).toBe(true);
    const original = note.firstChild;
    onChange(scene);
    block(true);
    for (const key of ["Tab", "Shift", "Control"]) tool.dispatchEvent(new KeyboardEvent("keydown", { key }));
    tool.dispatchEvent(new KeyboardEvent("keydown", { key: "[", repeat: true }));
    expect(note.firstChild).toBe(original);
    tool.click();
    expect(note.textContent).toBe("");
    block();
    expect(note.textContent).toBe("Layer order unchanged.");
    expect(update).not.toHaveBeenCalled();
    tool.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
    onChange([{ ...d, x: 1, version: 2 }]);
    expect(note.textContent).toBe("");
    dialog.querySelector<HTMLButtonElement>(".wb-done")!.click();
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0][0].elements).toEqual([{ ...d, x: 1, version: 2 }]);
    api.handleAck({ ...update.mock.calls[0][0], action: "update", result: "applied", revision: 2 });
    expect(dialog.open).toBe(false);
  } finally { api.destroy(); }
});

it("separates refusal feedback from Clear, recovery, board changes and late callbacks", async () => {
  vi.stubGlobal("confirm", () => true);
  const { api, dialog, note, panel, open, clear } = fixture();
  try {
    const first = await open("Engineering", 1);
    first.block(true);
    const second = await open("Design", 2);
    first.block();
    expect(note.textContent).toBe("");
    second.block();
    expect(note.textContent).toBe("Layer order unchanged.");
    dialog.querySelector<HTMLButtonElement>(".wb-clear")!.click();
    expect(clear).toHaveBeenCalledOnce();
    expect(note.textContent).toBe("");
    api.handleRejected({ ...second.address, action: "clear", reason: "delivery" });
    second.block(true);
    expect(note.textContent).toBe("");
    expect(panel.textContent).toContain("Whiteboard unavailable");
    dialog.querySelector<HTMLButtonElement>(".wb-done")!.click();
    const third = await open("Design", 3);
    second.block(true);
    expect(note.textContent).toBe("");
    third.block();
    dialog.querySelector<HTMLButtonElement>(".wb-done")!.click();
    expect(note.textContent).toBe("");
    expect(dialog.open).toBe(false);
  } finally { api.destroy(); }
});
