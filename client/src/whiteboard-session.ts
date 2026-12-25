import {
  BOARD_LIMITS, BoardDataError, MAX_BOARD_CHUNKS, localBoardChunks, newerElement, readBoardUpdate,
  type BoardRecord, type Department, type WhiteboardElement, type WhiteboardRejectedS2C,
  type WhiteboardStateChunkS2C,
} from "@pixeloffice/shared";

export interface BoardTransport {
  open(board: Department): void;
  update(board: Department, elements: WhiteboardElement[]): void;
  clear(board: Department): void;
  close(board: Department): void;
}
interface BoardEditor {
  updateScene(elements: WhiteboardElement[]): void;
  destroy(): void;
}
type EditorFactory = (initial: WhiteboardElement[], change: (elements: WhiteboardElement[]) => void) => BoardEditor;
export type BoardProblem = WhiteboardRejectedS2C["reason"] | "timeout" | "load" | "cleared";
type Phase = "loading" | "editing" | "clearing" | "failed" | "closed";
export interface BoardView {
  load(): Promise<EditorFactory>;
  show(phase: Phase, problem?: BoardProblem): void;
}

/** One attempt owns import, baseline, editor and timers together. This class
 * never writes a local drawing to storage or into another login's connection. */
export class WhiteboardSession {
  private phase: Phase = "loading";
  private factory?: EditorFactory;
  private editor?: BoardEditor;
  private editorGeneration = 0;
  private readonly chunks = new Map<number, BoardRecord[]>();
  private total?: number;
  private count = 0;
  private bytes = 0;
  private baseline = false;
  private readonly merged = new Map<string, WhiteboardElement>();
  // Excalidraw may mutate an element object between callbacks. Capture stamps by value.
  private readonly stamps = new Map<string, Pick<WhiteboardElement, "version" | "versionNonce">>();
  private readonly pending = new Map<string, WhiteboardElement>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private timeout?: ReturnType<typeof setTimeout>;
  private subscribed = false;
  private changed = false;

  constructor(readonly board: Department, private readonly wire: BoardTransport, private readonly view: BoardView) {}

  get failed() { return this.phase === "failed"; }
  get hasLocalEdits() { return this.changed; }

  start() {
    this.view.show("loading");
    this.deadline();
    try {
      this.subscribed = true;
      this.wire.open(this.board);
      void this.view.load().then(factory => {
        if (this.phase !== "loading") return;
        this.factory = factory;
        this.mount();
      }).catch(() => this.fail("load"));
    } catch { this.fail("delivery"); }
  }

  private deadline() {
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.fail("timeout"), 15_000);
  }

  snapshot({ totalChunks, chunkIndex, elements }: WhiteboardStateChunkS2C) {
    if (this.phase !== "loading" || this.baseline) return;
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_BOARD_CHUNKS ||
        !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks ||
        (this.total !== undefined && this.total !== totalChunks) || !Array.isArray(elements) ||
        elements.length > BOARD_LIMITS.snapshotElements || (!elements.length && totalChunks !== 1)) {
      return this.fail("invalid");
    }
    if (this.chunks.has(chunkIndex)) return;
    this.total = totalChunks;
    try {
      const records = elements.length ? readBoardUpdate(elements) : [];
      this.count += records.length;
      for (const record of records) this.bytes += record.bytes;
      if (this.count > BOARD_LIMITS.records || this.bytes > BOARD_LIMITS.boardBytes) return this.fail("size");
      this.chunks.set(chunkIndex, records);
      if (this.chunks.size !== totalChunks) return;
      for (let i = 0; i < totalChunks; i++) for (const { element } of this.chunks.get(i)!) this.merge(element);
      this.chunks.clear();
      this.baseline = true;
      this.mount();
    } catch { this.fail("invalid"); }
  }

  update(elements: WhiteboardElement[]) {
    if (!this.subscribed) return;
    // WebSockets order an open's synchronous snapshot before any live updates.
    if (!this.baseline) return this.fail("invalid");
    try {
      for (const { element } of readBoardUpdate(elements)) {
        if (this.merge(element)) this.pending.delete(element.id);
      }
      if (this.merged.size > BOARD_LIMITS.records) return this.fail("capacity");
      this.editor?.updateScene(this.visible());
    } catch { this.fail("invalid"); }
  }

  private merge(element: WhiteboardElement): boolean {
    const { id, version, versionNonce } = element;
    const prior = this.stamps.get(id);
    if (prior && !newerElement(element, prior)) return false;
    this.stamps.set(id, { version, versionNonce });
    this.merged.set(id, element);
    return true;
  }

  private visible() {
    return Array.from(this.merged.values()).filter(element => !element.isDeleted);
  }

  private mount() {
    if (!this.baseline || !this.factory || this.phase !== "loading") return;
    const generation = ++this.editorGeneration;
    try {
      this.editor = this.factory(this.visible(), elements => {
        if (this.phase !== "editing" || this.editorGeneration !== generation) return;
        for (const element of elements) {
          if (this.merge(element)) {
            this.changed = true;
            this.pending.set(element.id, element);
          }
        }
        if (this.pending.size && !this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 150);
      });
      clearTimeout(this.timeout);
      this.phase = "editing";
      this.view.show(this.phase);
    } catch { this.fail("load"); }
  }

  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.pending.size || this.phase !== "editing") return;
    try {
      const batches = localBoardChunks([...this.pending.values()]);
      for (const elements of batches) this.wire.update(this.board, elements);
      this.pending.clear();
    } catch (error) {
      this.fail(error instanceof BoardDataError ? error.reason : "delivery");
    }
  }

  requestClear() {
    if (this.phase !== "editing") return;
    this.flush();
    if (this.failed) return;
    this.phase = "clearing";
    this.view.show(this.phase);
    this.deadline();
    try { this.wire.clear(this.board); } catch { this.fail("delivery"); }
  }

  cleared() {
    if (!this.subscribed) return;
    if (!this.baseline) return this.fail("invalid");
    if (this.pending.size) return this.fail("cleared");
    this.editorGeneration++;
    this.editor?.destroy();
    this.editor = undefined;
    this.changed = false;
    this.merged.clear();
    this.stamps.clear();
    this.phase = "loading";
    this.mount();
  }

  private detach() {
    clearTimeout(this.timeout);
    clearTimeout(this.flushTimer);
    this.chunks.clear();
    if (!this.subscribed) return;
    this.subscribed = false;
    try { this.wire.close(this.board); } catch { /* Disconnect also releases membership. */ }
  }

  fail(reason: BoardProblem) {
    if (this.phase === "closed" || this.failed) return;
    this.phase = "failed";
    this.detach();
    this.view.show(this.phase, reason);
  }

  exportScene() {
    return JSON.stringify({ type: "excalidraw", version: 2, source: "PixelOffice", elements: this.visible(),
      appState: {}, files: {} });
  }

  /** Keep the overlay open if a final local batch failed validation or send. */
  close(force = false): boolean {
    if (!force && !this.failed) {
      this.flush();
      if (this.failed) return false;
    }
    this.phase = "closed";
    this.detach();
    this.editor?.destroy();
    this.editor = undefined;
    this.pending.clear();
    this.stamps.clear();
    this.merged.clear();
    this.view.show(this.phase);
    return true;
  }
}
