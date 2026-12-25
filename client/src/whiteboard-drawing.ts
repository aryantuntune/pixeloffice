import {
  BOARD_LIMITS, BoardDataError, localBoardChunks, newerElement, readBoardUpdate,
  type WhiteboardElement,
} from "@pixeloffice/shared";

type Stamp = Pick<WhiteboardElement, "version" | "versionNonce">;

/** One generation of an editor. The snapshot, newer deltas and optimistic
 * local changes share a version order. Only accepted server data can win a tie. */
export class WhiteboardDrawing {
  private readonly merged = new Map<string, WhiteboardElement>();
  // The editor mutates element objects in place. A stamp must be a value copy.
  private readonly stamps = new Map<string, Stamp>();
  private readonly pending = new Map<string, WhiteboardElement>();
  private queued: WhiteboardElement[][] = [];

  get dirty() { return this.pending.size > 0 || this.queued.length > 0; }

  visible() {
    return Array.from(this.merged.values()).filter(element => !element.isDeleted);
  }

  private merge(element: WhiteboardElement, authoritative = false) {
    const { id, version, versionNonce } = element;
    const prior = this.stamps.get(id);
    if (prior && !newerElement(element, prior) && (!authoritative || newerElement(prior, element))) return false;
    this.stamps.set(id, { version, versionNonce });
    this.merged.set(id, element);
    return true;
  }

  seed(element: WhiteboardElement) {
    if (this.merged.has(element.id)) throw new BoardDataError("invalid");
    this.merge(element);
  }

  local(elements: WhiteboardElement[]) {
    for (const element of elements) {
      if (this.merge(element)) this.pending.set(element.id, element);
    }
    if (this.merged.size > BOARD_LIMITS.records) throw new BoardDataError("capacity");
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
