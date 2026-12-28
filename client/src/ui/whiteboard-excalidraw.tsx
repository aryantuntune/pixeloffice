// ---------------------------------------------------------------------------
// Excalidraw React island. The rest of the client is vanilla TS + Phaser; this
// is the ONLY React in the app and is dynamically imported by whiteboard.ts so
// React + Excalidraw load in a lazy chunk (never on first paint).
//
// It is a thin, render-from-state bridge: it mounts <Excalidraw>, reports local
// element changes up via onChange, and exposes updateScene() so the controller
// can push remote edits in. NO networking, presence, or business logic here —
// whiteboard-session.ts owns the sync + the protocol.
// ---------------------------------------------------------------------------

import { createRoot, type Root } from "react-dom/client";
import { CaptureUpdateAction, Excalidraw, restoreElements } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import "@excalidraw/excalidraw/index.css";
import type { WhiteboardElement } from "@pixeloffice/shared";
import type { LayerMove } from "../whiteboard-layers";
import { changesAfterRestore, DeferredSceneUpdater, type WhiteboardSceneApi } from "./whiteboard-scene-updater";

// Pin Excalidraw's font/asset CDN to the installed version so the hand-drawn
// fonts resolve without bundling binaries (Constitution: no binary assets). On
// a fully offline LAN text falls back to a system font — still fully usable.
const EXCALIDRAW_VERSION = "0.18.0";
declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string;
  }
}
if (typeof window !== "undefined" && !window.EXCALIDRAW_ASSET_PATH) {
  window.EXCALIDRAW_ASSET_PATH = `https://esm.sh/@excalidraw/excalidraw@${EXCALIDRAW_VERSION}/dist/prod/`;
}

export interface BoardIsland {
  /** Resolves only once Excalidraw has finished loading its initial scene. */
  ready: Promise<void>;
  /** Replace the scene's elements with the reconciled set (remote edits in). */
  updateScene(elements: WhiteboardElement[], layerBlocked?: boolean): void;
  /** Unmount the React tree and free the canvas. */
  destroy(): void;
}

export interface BoardIslandOpts {
  initialElements: WhiteboardElement[];
  /** Fired on every local change with the FULL current element set. */
  onChange(elements: WhiteboardElement[], move?: LayerMove): void;
}

export function createBoardIsland(container: HTMLElement, opts: BoardIslandOpts): BoardIsland {
  let editor: ExcalidrawImperativeAPI | null = null;
  let api: WhiteboardSceneApi | null = null;
  let changes: ReturnType<typeof changesAfterRestore>;
  function capture(event: Event) {
    if (editor) changes.capture(event, editor.getSceneElements() as unknown as WhiteboardElement[],
      editor.getAppState().selectedElementIds);
  }
  function prepare(elements: WhiteboardElement[]) {
    const scene = restoreElements(elements as never, null);
    changes = changesAfterRestore(elements, scene as unknown as WhiteboardElement[]);
    return scene;
  }
  const initial = prepare(opts.initialElements);
  const root: Root = createRoot(container);
  const sceneUpdater = new DeferredSceneUpdater();
  let loaded!: () => void;
  const ready = new Promise<void>(resolve => { loaded = resolve; });

  root.render(
    <div style={{ width: "100%", height: "100%" }} onClickCapture={e => capture(e.nativeEvent)}
      onKeyDownCapture={e => capture(e.nativeEvent)}>
      <Excalidraw
        initialData={{ elements: initial, scrollToContent: true }}
        handleKeyboardGlobally={false}
        excalidrawAPI={(a) => {
          editor = a;
          api = { updateScene: ({ elements }) => a.updateScene({
            elements: prepare(elements as WhiteboardElement[]), captureUpdate: CaptureUpdateAction.NEVER,
          }) };
          sceneUpdater.setApi(api);
        }}
        onChange={(_, state) => {
          if (!editor || state.isLoading) return;
          loaded();
          // A delayed callback can refer to an earlier revision. Pair the
          // current full scene (including local deletions) with its own repair stamps.
          const current = editor.getSceneElementsIncludingDeleted() as unknown as WhiteboardElement[];
          opts.onChange(changes.filter(current), changes.movement(current));
        }}
      />
    </div>,
  );

  return {
    ready,
    updateScene(elements, layerBlocked) {
      sceneUpdater.update(elements);
      if (layerBlocked) editor?.setToast({ message: "Couldn’t move these layers together. Try a smaller selection or move to the front or back." });
    },
    destroy() {
      editor = null;
      if (api) sceneUpdater.clearApi(api);
      // Defer so React isn't asked to unmount synchronously during its own render.
      queueMicrotask(() => root.unmount());
    },
  };
}
