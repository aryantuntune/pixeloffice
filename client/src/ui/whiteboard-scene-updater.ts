import type { WhiteboardElement } from "@pixeloffice/shared";

import { sameLayer, type LayerMove, type LayerStamp } from "../whiteboard-layers";

type Selection = Readonly<Record<string, boolean>>;

/** Only synchronous native layer actions in this island count as intent.
 * A restore, selection, undo or an asynchronous render is not such an action. */
function layerCommand(event: Event) {
  if (!event.isTrusted || !(event.target instanceof Element)) return false;
  if (event instanceof KeyboardEvent) {
    return !event.isComposing && (event.metaKey || event.ctrlKey) &&
      (event.code === "BracketLeft" || event.code === "BracketRight") &&
      !event.target.closest('input,textarea,[contenteditable="true"]');
  }
  return event.type === "click" && !!event.target.closest("button.zIndexButton, .context-menu li:is([data-testid=sendBackward]," +
    "[data-testid=bringForward],[data-testid=sendToBack],[data-testid=bringToFront])");
}

/** Remember repairs, by value, for just this editor's applied scene. Even
 * the first callback can also contain an unrelated or newer real edit. */
export function changesAfterRestore(source: WhiteboardElement[], restored: readonly WhiteboardElement[]) {
  const originals = new Map(source.map(e => [e.id, e]));
  const duplicates = new Set(source.filter((e, i) => i > 0 && typeof e.index === "string" &&
    e.index === source[i - 1].index).map(e => e.id));
  const repairs = new Map<string, { source: LayerStamp; applied: LayerStamp }>();
  for (const { id, version, versionNonce, index } of restored) {
    const original = originals.get(id);
    if (original && !sameLayer(original, { version, versionNonce, index })) {
      const source = { version: original.version, versionNonce: original.versionNonce, index: original.index };
      repairs.set(id, { source, applied: { version, versionNonce, index } });
    }
  }
  let gesture: { event: Event; selected: Map<string, LayerStamp & { position: number }> } | undefined;
  function capture(event: Event, elements: readonly WhiteboardElement[], selection: Selection) {
    if (!duplicates.size || !layerCommand(event)) return;
    const selected = new Map<string, LayerStamp & { position: number }>();
    for (const [position, { id, index, version, versionNonce }] of elements.entries()) {
      if (selection[id]) selected.set(id, { position, index, version, versionNonce });
    }
    gesture = { event, selected };
  }
  function movement(elements: WhiteboardElement[]): LayerMove | undefined {
    if (!gesture?.event.eventPhase) return;
    const order: string[] = [], moved = new Set<string>();
    const unchanged = new Map<string, { source: LayerStamp; applied: LayerStamp }>();
    for (const element of elements) {
      if (element.isDeleted) continue;
      const { id } = element;
      const prior = gesture.selected.get(id), repair = repairs.get(id);
      if (prior && prior.position !== order.length && prior.version < element.version && prior.index !== element.index) moved.add(id);
      if (repair && duplicates.has(id) && sameLayer(element, repair.applied)) unchanged.set(id, repair);
      order.push(id);
    }
    if (!moved.size) return;
    gesture = undefined;
    if (unchanged.size) return { order, moved, repairs: unchanged };
  }
  function filter(elements: WhiteboardElement[]) {
    return !repairs.size ? elements : elements.filter(e => {
      const repair = repairs.get(e.id);
      return !repair || e.isDeleted || !sameLayer(e, repair.applied);
    });
  }
  return { capture, movement, filter };
}

export interface WhiteboardSceneApi {
  updateScene(scene: { elements: readonly unknown[] }): void;
}

export class DeferredSceneUpdater {
  private api: WhiteboardSceneApi | null = null;
  private pending: readonly unknown[] | null = null;

  setApi(api: WhiteboardSceneApi): void {
    this.api = api;
    this.flush();
  }

  update(elements: readonly unknown[]): void {
    this.pending = elements;
    this.flush();
  }

  clearApi(api: WhiteboardSceneApi): void {
    if (this.api === api) this.api = null;
  }

  private flush(): void {
    if (!this.api || !this.pending) return;
    const elements = this.pending;
    this.pending = null;
    this.api.updateScene({ elements });
  }
}
