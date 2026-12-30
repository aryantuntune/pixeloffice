// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { BOARD_LIMITS } from "@pixeloffice/shared";
import { boardFiles } from "./whiteboard-files";

const read = vi.hoisted(() => vi.fn());
vi.mock("@excalidraw/excalidraw", () => ({
  CaptureUpdateAction: { IMMEDIATELY: "now" },
  MIME_TYPES: { excalidrawlib: "library" },
  loadSceneOrLibraryFromBlob: read,
  restoreLibraryItems: (items: unknown) => items,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  read.mockReset();
});

const shape = { id: "shape", type: "rectangle", version: 3, versionNonce: 4 };
const image = { id: "image", version: 2, fileId: "missing", type: "image" };
const vector = { type: "scene", data: { elements: [shape], files: {}, appState: {} } };
const file = new File([], "diagram.excalidraw");

function setup() {
  const existing = { ...shape, id: "prior" };
  const api = {
    getAppState: () => ({}), getSceneElements: () => [existing], getSceneElementsIncludingDeleted: () => [existing],
    updateScene: vi.fn(), updateLibrary: vi.fn(),
  };
  const refuse = vi.fn(), confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  let active = true;
  const files = boardFiles(() => active ? api as unknown as ExcalidrawImperativeAPI : null, refuse);
  return { ...api, existing, files, refuse, confirm, retire: () => { active = false; } };
}

it("does not hand image files, unrelated files or oversized drawings to the reader", () => {
  const { files, refuse } = setup();
  files.drop(new File([], "empty.png", { type: "image/png" }));
  files.drop(new File([], "other.txt"));
  files.drop(Object.defineProperty(new File([], "big.json"), "size", { value: BOARD_LIMITS.boardBytes + 1 }));
  expect(read).not.toHaveBeenCalled();
  expect(refuse.mock.calls).toEqual([["image"], ["import"], ["size"]]);
});

it.each([
  { type: "scene", data: { elements: [shape, image], files: {} } },
  { type: "scene", data: { elements: [shape], files: { orphan: {} } } },
  { type: "library", data: { libraryItems: [{ elements: [shape] }, { elements: [image] }] } },
])("rejects the entire $type before confirmation or any SDK write", async mixed => {
  const { files, refuse, confirm, updateScene, updateLibrary } = setup();
  read.mockResolvedValueOnce(mixed);
  files.drop(file);
  await Promise.resolve();
  expect(refuse.mock.calls).toEqual([["image"]]);
  expect(confirm).not.toHaveBeenCalled();
  expect(updateScene).not.toHaveBeenCalled();
  expect(updateLibrary).not.toHaveBeenCalled();
});

it.each(["retire", "new-open", "identity", "version", "nonce", "cancel"])("keeps prior work on %s", async reason => {
  const { files, existing, refuse, retire, confirm, updateScene } = setup();
  read.mockResolvedValueOnce(vector);
  files.drop(file);
  if (reason === "retire") retire();
  if (reason === "new-open") {
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    files.open();
  }
  if (reason === "identity") existing.id = "remote";
  if (reason === "version") existing.version++;
  if (reason === "nonce") existing.versionNonce++;
  if (reason === "cancel") confirm.mockReturnValue(false);
  await Promise.resolve();
  expect(confirm).toHaveBeenCalledTimes(Number(reason === "cancel"));
  expect(refuse.mock.calls).toEqual(["identity", "version", "nonce"].includes(reason) ? [["changed"]] : []);
  expect(updateScene).not.toHaveBeenCalled();
});

it("opens an approved vector file with undo and imports a library without replacing the drawing", async () => {
  const { files, confirm, updateScene, updateLibrary } = setup();
  const library = [{ elements: [shape] }];
  read.mockResolvedValueOnce(vector).mockResolvedValueOnce({ type: "library", data: { library } });
  files.drop(file);
  await Promise.resolve();
  files.drop(file);
  await Promise.resolve();
  expect(confirm).toHaveBeenCalledOnce();
  expect(updateScene.mock.calls).toEqual([[{ elements: [shape], appState: {}, captureUpdate: "now" }]]);
  expect(updateLibrary.mock.calls).toEqual([[{ libraryItems: library, merge: true, openLibraryMenu: true }]]);
});
