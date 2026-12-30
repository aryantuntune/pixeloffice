import {
  CaptureUpdateAction, loadSceneOrLibraryFromBlob, MIME_TYPES, restoreLibraryItems,
} from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { BOARD_LIMITS, isLiveBoardImage } from "@pixeloffice/shared";
import type { BoardNotice } from "../whiteboard-session";

export interface BoardFiles {
  open(): void;
  drop(file: File): void;
}

// The SDK's built-in Open and Drop apply files to its image cache before
// onChange. Use its standalone reader first, without touching the live scene.
export function boardFiles(editor: () => ExcalidrawImperativeAPI | null, refuse: (notice: BoardNotice) => void): BoardFiles {
  let attempt = 0;
  async function read(file: File, ticket: number) {
    const api = editor();
    if (!api || ticket !== attempt) return;
    const current = () => ticket === attempt && editor() === api;
    if (file.type.startsWith("image/")) return refuse("image");
    if (!/\.(excalidraw|excalidrawlib|json)$/i.test(file.name) &&
        file.type !== MIME_TYPES.excalidraw && file.type !== MIME_TYPES.excalidrawlib &&
        file.type !== "application/json") return refuse("import");
    if (file.size > BOARD_LIMITS.boardBytes) return refuse("size");
    try {
      const previous = api.getSceneElementsIncludingDeleted();
      // The editor mutates objects in place. A late file must never replace a
      // diagram edited by this viewer or a peer while the reader was busy.
      const stamps = previous.map(({ id, version, versionNonce }) => ({ id, version, versionNonce }));
      const result = await loadSceneOrLibraryFromBlob(file, api.getAppState(), previous);
      if (!current()) return;
      if (result.type === MIME_TYPES.excalidrawlib) {
        const items = restoreLibraryItems(result.data.libraryItems ?? result.data.library, "unpublished");
        if (items.some(item => item.elements.some(isLiveBoardImage))) return refuse("image");
        await api.updateLibrary({ libraryItems: items, merge: true, openLibraryMenu: true });
        return;
      }
      const { elements, files, appState } = result.data;
      if (elements.some(isLiveBoardImage) || Object.keys(files).length) return refuse("image");
      const latest = api.getSceneElementsIncludingDeleted();
      if (latest.length !== stamps.length || latest.some((element, i) => element.id !== stamps[i].id ||
          element.version !== stamps[i].version || element.versionNonce !== stamps[i].versionNonce)) return refuse("changed");
      if (api.getSceneElements().length &&
          !confirm("Open this drawing in place of your current view? This won’t clear the shared board.")) return;
      if (current()) api.updateScene({ elements, appState, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    } catch {
      if (current()) refuse("import");
    }
  }
  return {
    open() {
      const ticket = ++attempt;
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".excalidraw,.excalidrawlib,.json";
      input.onchange = () => {
        const file = input.files?.[0];
        if (file) void read(file, ticket);
      };
      input.click();
    },
    drop(file) { void read(file, ++attempt); },
  };
}
