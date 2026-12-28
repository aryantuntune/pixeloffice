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
import { Excalidraw, restoreElements } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { WhiteboardElement } from "@pixeloffice/shared";
import { DeferredSceneUpdater, type WhiteboardSceneApi } from "./whiteboard-scene-updater";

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

// Minimal shape of the Excalidraw imperative API we use.
type ExcalidrawApi = WhiteboardSceneApi;

export interface BoardIsland {
  /** Resolves only once Excalidraw has finished loading its initial scene. */
  ready: Promise<void>;
  /** Replace the scene's elements with the reconciled set (remote edits in). */
  updateScene(elements: WhiteboardElement[]): void;
  /** Unmount the React tree and free the canvas. */
  destroy(): void;
}

export interface BoardIslandOpts {
  initialElements: WhiteboardElement[];
  /** Fired on every local change with the FULL current element set. */
  onChange(elements: WhiteboardElement[]): void;
}

export function createBoardIsland(container: HTMLElement, opts: BoardIslandOpts): BoardIsland {
  let api: ExcalidrawApi | null = null;
  const root: Root = createRoot(container);
  const sceneUpdater = new DeferredSceneUpdater();
  let loaded!: () => void;
  const ready = new Promise<void>(resolve => { loaded = resolve; });

  root.render(
    <div style={{ width: "100%", height: "100%" }}>
      <Excalidraw
        initialData={{ elements: opts.initialElements as never, scrollToContent: true }}
        handleKeyboardGlobally={false}
        UIOptions={{ canvasActions: { export: false, saveAsImage: false } }}
        excalidrawAPI={(a) => {
          api = a as unknown as ExcalidrawApi;
          sceneUpdater.setApi(api);
        }}
        onChange={(elements, state) => {
          if (!api || state.isLoading) return;
          loaded();
          opts.onChange(elements as unknown as WhiteboardElement[]);
        }}
      />
    </div>,
  );

  return {
    ready,
    updateScene(elements) {
      // Excalidraw ignores externally-injected elements that haven't been
      // normalized. restoreElements() fills derived fields while PRESERVING
      // each element's `version` (so it doesn't trip our echo guard), making a
      // remote collaborator's drawings actually render. Empty stays empty.
      const restored = restoreElements(elements as never, null);
      sceneUpdater.update(restored);
    },
    destroy() {
      if (api) sceneUpdater.clearApi(api);
      // Defer so React isn't asked to unmount synchronously during its own render.
      queueMicrotask(() => root.unmount());
    },
  };
}
