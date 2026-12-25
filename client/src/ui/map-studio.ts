import type { Sprite } from "../studio/surface";

export interface MapStudioHandle {
  open(): void;
  close(): void;
  exportCopy(): void;
  refreshArtwork(): void;
  destroy(): void;
  readonly isOpen: boolean;
  readonly dirty: boolean;
}

export interface MapStudioOptions {
  mountTrigger?: boolean;
  load(signal: AbortSignal): Promise<unknown>;
  texture: Sprite;
  onOpenChange(open: boolean): void;
}

/** Load the editor and its stylesheet only for people who open it. The
 * workspace persists through a reconnect but never through a logout. */
export function createMapStudio(parent: HTMLElement, options: MapStudioOptions): MapStudioHandle {
  const trigger = document.createElement("button");
  trigger.className = "ms-trigger";
  trigger.type = "button";
  trigger.textContent = "Map Studio";
  trigger.setAttribute("aria-haspopup", "dialog");
  if (options.mountTrigger !== false) parent.appendChild(trigger);
  let workspace: MapStudioHandle | undefined;
  let destroyed = false;
  let opening = false;
  const handle: MapStudioHandle = {
    get isOpen() { return !!workspace?.isOpen; },
    get dirty() { return !!workspace?.dirty; },
    open() {
      if (destroyed || opening) return;
      if (workspace) return workspace.open();
      opening = true;
      trigger.setAttribute("aria-busy", "true");
      void import("../studio/workspace").then(({ mountWorkspace }) => {
        if (destroyed || !opening) return;
        workspace = mountWorkspace(parent, options);
        workspace.open();
        trigger.textContent = "Map Studio";
      }).catch(() => {
        trigger.textContent = "Retry Map Studio";
      }).finally(() => {
        opening = false;
        trigger.removeAttribute("aria-busy");
      });
    },
    exportCopy() { workspace?.exportCopy(); },
    refreshArtwork() { workspace?.refreshArtwork(); },
    close() { opening = false; workspace?.close(); },
    destroy() {
      destroyed = true;
      workspace?.destroy();
      trigger.remove();
    },
  };
  trigger.addEventListener("click", handle.open);
  return handle;
}
