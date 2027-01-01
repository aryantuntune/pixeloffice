import type { MapDownloadResult } from "../studio/map-download";
import type { StudioRoom } from "../studio/session";
import type { Sprite } from "../studio/surface";
import type { DraftAccessGuard } from "../studio/draft-http";
import { hudRows } from "./hud-rows";

export interface MapStudioHandle {
  open(): void;
  close(): void;
  exportCopy(): MapDownloadResult;
  refreshArtwork(): void;
  destroy(): void;
  readonly isOpen: boolean;
  readonly dirty: boolean;
}

export interface StudioLauncher extends MapStudioHandle {
  setAvailable(available: boolean): void;
}

export interface MapStudioOptions {
  mountTrigger?: boolean;
  storage: { base: string; token: string | null; guard?: DraftAccessGuard; room?: Readonly<StudioRoom> };
  /** In-office callers share their game's artwork. Standalone callers omit
   * this; Studio then owns a bounded Canvas2D source until teardown. */
  texture?: Sprite;
  onOpenChange(open: boolean): void;
}

/** Load the editor and its stylesheet only for people who open it. The
 * workspace persists through a reconnect but never through a logout. */
export function createMapStudio(parent: HTMLElement, options: MapStudioOptions): StudioLauncher {
  const trigger = document.createElement("button");
  trigger.className = "ms-trigger";
  trigger.type = "button";
  trigger.textContent = "Map Studio";
  trigger.setAttribute("aria-haspopup", "dialog");
  if (options.mountTrigger !== false) hudRows(parent).append(trigger);
  let workspace: MapStudioHandle | undefined;
  let destroyed = false;
  let opening: object | undefined;
  const handle: StudioLauncher = {
    setAvailable(available) {
      if (destroyed) return;
      trigger.disabled = trigger.hidden = !available;
      if (!available) handle.close();
    },
    get isOpen() { return !!workspace?.isOpen; },
    get dirty() { return !!workspace?.dirty; },
    open() {
      if (destroyed || opening || trigger.disabled) return;
      try { options.storage.guard?.check(); } catch { return; }
      if (workspace) return workspace.open();
      const request = {};
      opening = request;
      trigger.setAttribute("aria-busy", "true");
      void import("../studio/workspace").then(({ mountWorkspace }) => {
        if (destroyed || opening !== request) return;
        options.storage.guard?.check();
        workspace = mountWorkspace(parent, options);
        workspace.open();
        trigger.textContent = "Map Studio";
      }).catch(() => {
        if (opening === request) trigger.textContent = "Retry Map Studio";
      }).finally(() => {
        if (opening !== request) return;
        opening = undefined;
        trigger.removeAttribute("aria-busy");
      });
    },
    exportCopy() { return workspace?.exportCopy() ?? "preparation-failed"; },
    refreshArtwork() { workspace?.refreshArtwork(); },
    close() {
      opening = undefined;
      trigger.removeAttribute("aria-busy");
      workspace?.close();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      opening = undefined;
      const retired = workspace;
      workspace = undefined;
      trigger.removeEventListener("click", handle.open);
      trigger.remove();
      // Internal cleanup can throw or start another editor. This launcher
      // must already be unreachable in either case.
      retired?.destroy();
    },
  };
  trigger.addEventListener("click", handle.open);
  return handle;
}
