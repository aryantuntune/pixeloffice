import {
  BOARD_LIMITS, BoardDataError, isLiveBoardImage, localBoardChunks, newerElement, readBoardUpdate,
  type WhiteboardElement,
} from "@pixeloffice/shared";
import { boardLayers, splitLayers, type LayerMove } from "./whiteboard-layers";

/** One generation of an editor. The snapshot, newer deltas and optimistic
 * local changes share a version order. Only accepted server data can win a tie. */
export class WhiteboardDrawing {
  private readonly merged = new Map<string, WhiteboardElement>();
  private readonly images = new Set<string>();
  private readonly pending = new Map<string, WhiteboardElement>();
  private readonly tied = new Set<string>();
  // A moved ID can sometimes fit the original tie. Keep that mapping for
  // this applied scene, including edits and redo at the same SDK index.
  private readonly represented = new Map<string, { editor: unknown; saved: unknown }>();
  private queued: WhiteboardElement[][] = [];

  get dirty() { return this.pending.size > 0 || this.queued.length > 0; }
  get hasImages() { return this.images.size > 0; }

  visible() {
    return boardLayers(this.merged);
  }

  private merge(element: WhiteboardElement, authoritative = false) {
    const { id } = element;
    const prior = this.merged.get(id);
    if (prior && !newerElement(element, prior) && (!authoritative || newerElement(prior, element))) return false;
    // Remote records are already detached. Copy only local winners so the
    // working diagram and pending changes survive a refused mixed insertion.
    const record = authoritative ? element : structuredClone(element);
    this.merged.set(id, record);
    if (isLiveBoardImage(record)) this.images.add(id);
    else this.images.delete(id);
    return record;
  }

  seed(element: WhiteboardElement) {
    if (this.merged.has(element.id)) throw new BoardDataError("invalid");
    this.merge(element, true);
  }

  local(elements: WhiteboardElement[], move?: LayerMove) {
    // Excalidraw reports the entire scene. An unchanged missing image from an
    // old board must not block unrelated drawing, text or deletion.
    for (const element of elements) {
      if (!isLiveBoardImage(element)) continue;
      const prior = this.merged.get(element.id);
      if (!prior || !isLiveBoardImage(prior) || element.type !== prior.type ||
          (element.fileId ?? null) !== (prior.fileId ?? null) ||
          (element.version !== prior.version && element.version !== (prior.version || 1)) ||
          (element.versionNonce ?? 0) !== (prior.versionNonce ?? 0)) return "unsupported";
    }
    if (this.represented.size) elements = elements.map(e => {
      const key = this.represented.get(e.id);
      return key && !move?.moved.has(e.id) && !e.isDeleted && e.index === key.editor ? { ...e, index: key.saved } : e;
    });
    let patch = move && splitLayers(this.merged, elements, move);
    if (patch && patch !== "blocked") {
      const combined = new Map(patch);
      for (const id of this.tied) {
        const item = this.pending.get(id);
        if (item && !combined.has(id)) combined.set(id, item);
      }
      try {
        if ([...combined.values()].some(isLiveBoardImage)) patch = "blocked";
        else readBoardUpdate([...combined.values()]);
      }
      catch { patch = "blocked"; }
    }
    if (move && patch) {
      // Keep any unrelated edits from this same callback, even on refusal.
      if (patch === "blocked") this.represented.clear();
      else for (const e of elements) {
        const replacement = patch.get(e.id);
        if (replacement && replacement.index !== e.index) this.represented.set(e.id, { editor: e.index, saved: replacement.index });
      }
      elements = elements.filter(e => !move.moved.has(e.id));
      if (patch !== "blocked") {
        for (const [id, value] of patch) {
          this.tied.add(id);
          elements.push(value);
        }
      }
    }
    let changed = false;
    for (const element of elements) {
      // Never send a restored placeholder, even when the editor normalizes
      // an old zero version to its minimum of one.
      if (isLiveBoardImage(element)) continue;
      const record = this.merge(element);
      if (record) {
        this.pending.set(record.id, record);
        changed = true;
      }
    }
    if (this.merged.size > BOARD_LIMITS.records) throw new BoardDataError("capacity");
    if (patch === "blocked") return patch;
    return changed ? "changed" : "unchanged";
  }

  remote(elements: WhiteboardElement[]) {
    let repaint = false;
    for (const { element } of readBoardUpdate(elements)) {
      // A pending newer edit survives. A later Clear must still be able to
      // stop a previously transmitted or queued batch.
      if (this.merge(element, true)) {
        this.pending.delete(element.id);
        repaint = true;
      }
    }
    if (this.merged.size > BOARD_LIMITS.records) throw new BoardDataError("capacity");
    if (repaint) this.represented.clear();
    return repaint;
  }

  /** Only one burst is materialised at once. Never mutate the editor's
   * objects or a batch that is already waiting for an acknowledgement. */
  take(): WhiteboardElement[] | undefined {
    if (!this.queued.length && this.pending.size) {
      const pending = [...this.pending.values()];
      // A later large paste must not split the boundary and its move.
      if (this.tied.size) pending.sort((a, b) => Number(this.tied.has(b.id)) - Number(this.tied.has(a.id)));
      const chunks = localBoardChunks(pending);
      if (this.tied.size && chunks.slice(1).some(batch => batch.some(e => this.tied.has(e.id)))) throw new BoardDataError("size");
      this.queued = chunks;
      this.tied.clear();
      this.pending.clear();
    }
    return this.queued.shift();
  }

  reconcile(offered: WhiteboardElement[], accepted: WhiteboardElement[]) {
    const expected = new Map(offered.map(element => [element.id, element]));
    const canonical = readBoardUpdate(accepted);
    if (canonical.length !== expected.size) throw new BoardDataError("invalid");
    const replacements: WhiteboardElement[] = [];
    for (const { element } of canonical) {
      const local = expected.get(element.id);
      if (!local || newerElement(local, element)) throw new BoardDataError("invalid");
      expected.delete(element.id);
      // Don't interrupt an ongoing drag when the server accepted our own
      // exact edit. Equal stamps may nevertheless have different contents.
      if (JSON.stringify(local) !== JSON.stringify(element)) replacements.push(element);
    }
    let repaint = false;
    for (const element of replacements) if (this.merge(element, true)) repaint = true;
    if (repaint) this.represented.clear();
    return repaint;
  }
}
