import {
  BOARD_LIMITS, BoardDataError, isLiveBoardImage, localBoardChunks, newerElement, readBoardUpdate,
  type WhiteboardElement,
} from "@pixeloffice/shared";

/** One generation of an editor. The snapshot, newer deltas and optimistic
 * local changes share a version order. Only accepted server data can win a tie. */
export class WhiteboardDrawing {
  private readonly merged = new Map<string, WhiteboardElement>();
  private readonly images = new Set<string>();
  private readonly pending = new Map<string, WhiteboardElement>();
  private queued: WhiteboardElement[][] = [];

  get dirty() { return this.pending.size > 0 || this.queued.length > 0; }
  get hasImages() { return this.images.size > 0; }

  visible() {
    // The editor mutates its inputs in place, including nested point arrays.
    return structuredClone(Array.from(this.merged.values()).filter(element => !element.isDeleted));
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

  local(elements: WhiteboardElement[]) {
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
    return repaint;
  }

  /** Only one burst is materialised at once. Never mutate the editor's
   * objects or a batch that is already waiting for an acknowledgement. */
  take(): WhiteboardElement[] | undefined {
    if (!this.queued.length && this.pending.size) {
      this.queued = localBoardChunks([...this.pending.values()]);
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
    return repaint;
  }
}
