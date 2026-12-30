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
import { CaptureUpdateAction, Excalidraw, MainMenu, restoreElements } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import "@excalidraw/excalidraw/index.css";
import { isLiveBoardImage, type WhiteboardElement } from "@pixeloffice/shared";
import type { BoardNotice } from "../whiteboard-session";
import { guardBoardInput } from "./whiteboard-input";
import { boardFiles } from "./whiteboard-files";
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
  updateScene(elements: WhiteboardElement[]): void;
  /** Unmount the React tree and free the canvas. */
  destroy(): void;
}

export interface BoardIslandOpts {
  initialElements: WhiteboardElement[];
  /** Fired on every local change with the FULL current element set. */
  onChange(elements: WhiteboardElement[], move?: LayerMove): void;
  refuse(reason: BoardNotice): void;
}

function restoreScene(elements: WhiteboardElement[]) {
  const images = new Map(elements.filter(isLiveBoardImage).map(element => [element.id, element]));
  if (!images.size) return restoreElements(elements as never, null);
  // An old reference without dimensions would otherwise disappear on
  // restore. Give only its local placeholder a selectable footprint.
  const scene = elements.map(element => element.type === "image"
    ? { ...element, width: element.width || 96, height: element.height || 64 } : element);
  const restored = restoreElements(scene as never, null);
  // Restoring an old scene can repair missing layer indices and bump the
  // version/nonce. Keep those repairs local for historical image placeholders.
  return restored.map(element => {
    const original = images.get(element.id);
    return original ? { ...element, version: original.version || 1, versionNonce: original.versionNonce ?? 0 } : element;
  });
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
    const scene = restoreScene(elements);
    changes = changesAfterRestore(elements, scene as unknown as WhiteboardElement[]);
    return scene;
  }
  const initial = prepare(opts.initialElements);
  const root: Root = createRoot(container);
  const files = boardFiles(() => container.isConnected && !container.closest("[inert]") ? editor : null, opts.refuse);
  const releaseInput = guardBoardInput(container, opts.refuse, files);
  const sceneUpdater = new DeferredSceneUpdater();
  let loaded!: () => void;
  const ready = new Promise<void>(resolve => { loaded = resolve; });

  root.render(
    <div style={{ width: "100%", height: "100%" }} onClickCapture={e => capture(e.nativeEvent)}
      onKeyDownCapture={e => capture(e.nativeEvent)}>
      <Excalidraw
        initialData={{ elements: initial, scrollToContent: true }}
        handleKeyboardGlobally={false}
        UIOptions={{ tools: { image: false }, canvasActions: { loadScene: false, export: false, saveAsImage: false } }}
        onPaste={data => {
          if (!data.elements?.some(isLiveBoardImage) && !Object.keys(data.files ?? {}).length) return true;
          opts.refuse("image");
          return false;
        }}
        onDuplicate={(next, previous) => {
          // Also covers clicking or dragging library items. Refuse the
          // entire group, leaving any existing orphan in place.
          if (!next.some(isLiveBoardImage)) return;
          const existing = new Set(previous.filter(isLiveBoardImage).map(element => element.id));
          if (next.some(element => isLiveBoardImage(element) && !existing.has(element.id))) {
            opts.refuse("image");
            return [...previous];
          }
        }}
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
      >
        <MainMenu>
          <MainMenu.Item
            onSelect={files.open}
            shortcut={/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘O" : "Ctrl+O"}
            aria-keyshortcuts="Control+O Meta+O"
            icon={<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <path d="M3 18V5h7l2 2h8v4M3 18h16l2-7H6l-3 7Z" strokeLinejoin="round" />
            </svg>}
          >Open…</MainMenu.Item>
          {/* Explicit Export and SaveAsImage items bypass UIOptions. The
              whiteboard header owns downloads inside our native dialog. */}
          <MainMenu.DefaultItems.SaveToActiveFile />
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          <MainMenu.DefaultItems.ClearCanvas />
          <MainMenu.Separator />
          <MainMenu.Group title="Excalidraw links"><MainMenu.DefaultItems.Socials /></MainMenu.Group>
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ToggleTheme />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
      </Excalidraw>
    </div>,
  );

  return {
    ready,
    updateScene(elements) {
      sceneUpdater.update(elements);
    },
    destroy() {
      editor = null;
      releaseInput();
      if (api) sceneUpdater.clearApi(api);
      // Defer so React isn't asked to unmount synchronously during its own render.
      queueMicrotask(() => root.unmount());
    },
  };
}
