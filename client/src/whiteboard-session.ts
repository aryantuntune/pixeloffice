import {
  BOARD_LIMITS, BOARD_TIMING, BoardDataError, MAX_BOARD_CHUNKS, boardCursor, boardId, isLiveBoardImage, readBoardUpdate,
  type BoardRecord, type Department, type WhiteboardAckS2C, type WhiteboardClearC2S, type WhiteboardClearS2C,
  type WhiteboardCloseC2S, type WhiteboardConfirmC2S, type WhiteboardCursor, type WhiteboardElement,
  type WhiteboardOpenC2S, type WhiteboardReadyS2C, type WhiteboardRejectedS2C, type WhiteboardStateChunkS2C,
  type WhiteboardUpdateC2S, type WhiteboardUpdateS2C,
} from "@pixeloffice/shared";
import { WhiteboardDrawing } from "./whiteboard-drawing";
import type { LayerMove } from "./whiteboard-layers";

export interface BoardTransport {
  open(request: WhiteboardOpenC2S): void;
  confirm(request: WhiteboardConfirmC2S): void;
  update(request: WhiteboardUpdateC2S): void;
  clear(request: WhiteboardClearC2S): void;
  close(request: WhiteboardCloseC2S): void;
}
interface BoardEditor {
  ready: Promise<void>;
  updateScene(elements: WhiteboardElement[]): void;
  destroy(): void;
}
export type BoardNotice = "image" | "import" | "size" | "changed";
type EditorFactory = (initial: WhiteboardElement[], change: (elements: WhiteboardElement[], move?: LayerMove) => void,
  refuse: (reason: BoardNotice) => void) => BoardEditor;
export type BoardProblem = WhiteboardRejectedS2C["reason"] | "timeout" | "load" | "upgrade";
type Phase = "loading" | "editing" | "clearing" | "closing" | "failed" | "closed";
export interface BoardView {
  load(): Promise<EditorFactory>;
  show(phase: Phase, problem?: BoardProblem): void;
  layerBlocked?(multiple: boolean): void;
  sharing?(notice?: BoardNotice): void;
}
type Timer = ReturnType<typeof setTimeout>;
type Operation = { action: "update"; elements: WhiteboardElement[] } | { action: "clear" };

/** One attempt owns the baseline, the editor, the subscription and every
 * outstanding receipt. No automatic replay or storage across attempts. */
export class WhiteboardSession {
  private phase: Phase = "loading";
  private factory?: EditorFactory;
  private editor?: BoardEditor;
  private readonly chunks = new Map<number, BoardRecord[]>();
  private total?: number;
  private count = 0;
  private bytes = 0;
  private baseline = false;
  private drawing = new WhiteboardDrawing();
  private epoch = 0;
  private revision = 0;
  private confirmed = false;
  private awaitingReady = false;
  private subscribed = false;
  private sequence = 0;
  private sent?: Operation;
  private closeAfterClear = false;
  private flushTimer?: Timer;
  private responseTimer?: Timer;
  private leaseTimer?: Timer;

  constructor(readonly board: Department, private readonly wire: BoardTransport, private readonly view: BoardView,
    readonly attemptId: number) {}

  get failed() { return this.phase === "failed"; }
  get hasLocalEdits() { return this.drawing.dirty || this.sent?.action === "update"; }
  get hasImages() { return this.drawing.hasImages; }

  private address() { return { board: this.board, attemptId: this.attemptId }; }
  private cursor() { return { ...this.address(), epoch: this.epoch, revision: this.revision }; }

  private accepts(payload: WhiteboardOpenC2S): boolean {
    if (!this.subscribed || payload?.board !== this.board) return false;
    if (payload.attemptId === this.attemptId) return true;
    if (payload.attemptId === undefined) this.fail("upgrade");
    return false;
  }

  start() {
    if (this.phase !== "loading" || this.subscribed) return;
    this.view.show(this.phase);
    this.deadline();
    try {
      this.subscribed = true;
      this.wire.open(this.address());
      void this.view.load().then(factory => {
        if (!this.subscribed) return;
        this.factory = factory;
        this.mount();
      }).catch(() => this.fail("load"));
    } catch { this.fail("delivery"); }
  }

  private deadline() {
    clearTimeout(this.responseTimer);
    this.responseTimer = setTimeout(() => this.fail("timeout"), BOARD_TIMING.timeout);
  }

  snapshot(message: WhiteboardStateChunkS2C) {
    if (!this.accepts(message) || this.baseline) return;
    const { totalChunks, chunkIndex, elements } = message;
    if (!boardCursor(message) || !Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_BOARD_CHUNKS ||
        !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks ||
        (this.total !== undefined && (this.total !== totalChunks || this.epoch !== message.epoch ||
          this.revision !== message.revision)) || !Array.isArray(elements) ||
        elements.length > BOARD_LIMITS.snapshotElements || (!elements.length && totalChunks !== 1)) {
      return this.fail("invalid");
    }
    if (this.chunks.has(chunkIndex)) return;
    this.total = totalChunks;
    this.epoch = message.epoch;
    this.revision = message.revision;
    try {
      const records = elements.length ? readBoardUpdate(elements) : [];
      this.count += records.length;
      for (const record of records) this.bytes += record.bytes;
      if (this.count > BOARD_LIMITS.records || this.bytes > BOARD_LIMITS.boardBytes) return this.fail("size");
      this.chunks.set(chunkIndex, records);
      if (this.chunks.size !== totalChunks) return;
      for (let i = 0; i < totalChunks; i++) for (const { element } of this.chunks.get(i)!) this.drawing.seed(element);
      this.chunks.clear();
      this.baseline = true;
      this.mount();
    } catch { this.fail("invalid"); }
  }

  private mount() {
    if (!this.baseline || !this.factory || this.phase !== "loading") return;
    const drawing = this.drawing;
    const startingRevision = this.revision;
    const current = () => this.phase === "editing" && this.drawing === drawing;
    const refuse = (notice: BoardNotice) => { if (current()) this.view.sharing?.(notice); };
    let restoring = false;
    try {
      const editor = this.editor = this.factory(drawing.visible(), (elements, move) => {
        if (!current()) return;
        try {
          const result = drawing.local(elements, move);
          if (result === "unsupported") {
            // An unexpected SDK change bypassed the ordinary input guards.
            // Restore the optimistic diagram once, never an older snapshot.
            if (!restoring) {
              restoring = true;
              refuse("image");
              this.editor?.updateScene(drawing.visible());
            }
            return;
          }
          restoring = false;
          if (result === "changed") this.view.sharing?.();
          if (result === "blocked") {
            this.editor?.updateScene(drawing.visible());
            this.view.layerBlocked?.((move?.moved.size ?? 0) > 1);
          }
          this.schedule(150);
        } catch (error) { this.dataError(error); }
      }, refuse);
      void editor.ready.then(() => {
        if (!this.subscribed || this.editor !== editor) return;
        // The editor's asynchronous initial scene may supersede an earlier
        // imperative update. Reconcile only if the board actually advanced.
        if (this.revision !== startingRevision) editor.updateScene(drawing.visible());
        if (this.confirmed) this.enable();
        else this.confirm();
      }).catch(() => { if (this.editor === editor) this.fail("load"); });
    } catch { this.fail("load"); }
  }

  private confirm() {
    this.awaitingReady = true;
    clearTimeout(this.leaseTimer);
    this.leaseTimer = setTimeout(() => this.fail("timeout"), BOARD_TIMING.timeout);
    try { this.wire.confirm({ ...this.cursor(), renew: this.confirmed }); }
    catch { this.fail("delivery"); }
  }

  ready(message: WhiteboardReadyS2C) {
    if (!this.accepts(message) || !this.awaitingReady) return;
    if (!boardCursor(message) || message.epoch !== this.epoch || message.revision !== this.revision) {
      return this.fail("resync");
    }
    this.awaitingReady = false;
    clearTimeout(this.leaseTimer);
    this.leaseTimer = setTimeout(() => this.confirm(), BOARD_TIMING.renew);
    if (!this.confirmed) {
      this.confirmed = true;
      this.enable();
    }
  }

  private enable() {
    clearTimeout(this.responseTimer);
    this.phase = "editing";
    this.view.show(this.phase);
  }

  private next(message: WhiteboardOpenC2S & Partial<WhiteboardCursor>, clear: boolean) {
    if (!this.accepts(message)) return false;
    if (!this.baseline || !boardCursor(message)) return this.fail("invalid");
    if (message.revision <= this.revision) return false;
    if (message.revision !== this.revision + 1 || message.epoch !== this.epoch + Number(clear)) {
      return this.fail("resync");
    }
    return true;
  }

  update(message: WhiteboardUpdateS2C) {
    if (!this.next(message, false)) return;
    // A Clear must not cover changes that arrived while flushing earlier work.
    if (this.phase === "clearing") return this.fail("resync");
    try {
      const hadImages = this.hasImages;
      if (this.drawing.remote(message.elements) && (this.phase !== "loading" || this.awaitingReady)) {
        this.editor?.updateScene(this.drawing.visible());
      }
      if (hadImages !== this.hasImages) this.view.sharing?.();
      this.revision++;
    } catch (error) { this.dataError(error); }
  }

  cleared(message: WhiteboardClearS2C) {
    if (!this.next(message, true)) return;
    if (this.hasLocalEdits || this.sent) return this.fail("cleared");
    if (this.awaitingReady && !this.confirmed) return this.fail("resync");
    this.resetDrawing();
  }

  private resetDrawing() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.epoch++;
    this.revision++;
    this.phase = "loading";
    this.drawing = new WhiteboardDrawing();
    this.view.show(this.phase);
    this.editor?.destroy();
    this.editor = undefined;
    // Never extend the deadline of a provisional subscription.
    if (this.confirmed) this.deadline();
    this.mount();
  }

  private schedule(delay: number) {
    if (!this.drawing.dirty || this.sent || this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), delay);
  }

  /** One operation at a time. Keep the editor alive until the final response
   * so a lost ACK on Close can still offer a local copy. */
  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.sent || !this.subscribed || !this.confirmed) return;
    try {
      const elements = this.drawing.take();
      if (elements) this.sent = { action: "update", elements };
      else if (this.phase === "clearing") this.sent = { action: "clear" };
      else {
        if (this.phase === "closing") this.close(true);
        return;
      }
      const request = { ...this.cursor(), operationId: ++this.sequence };
      this.deadline();
      if (this.sent.action === "clear") this.wire.clear(request);
      else this.wire.update({ ...request, elements: this.sent.elements });
    } catch (error) {
      this.fail(error instanceof BoardDataError ? error.reason : "delivery");
    }
  }

  requestClear() {
    if (this.phase !== "editing") return;
    this.phase = "clearing";
    this.view.show(this.phase);
    this.flush();
  }

  acknowledged(message: WhiteboardAckS2C) {
    if (!this.accepts(message)) return;
    if (!boardCursor(message) || !boardId(message.operationId)) return this.fail("invalid");
    if (message.operationId < this.sequence || (!this.sent && message.operationId === this.sequence)) return;
    if (!this.sent || message.operationId !== this.sequence || message.action !== this.sent.action) {
      return this.fail("resync");
    }
    if (message.result === "rejected") return this.fail(message.reason);
    const clear = message.action === "clear";
    if ((message.result !== "applied" && (message.result !== "noop" || clear)) ||
        message.revision !== this.revision + Number(message.result === "applied") ||
        message.epoch !== this.epoch + Number(clear)) return this.fail("resync");
    clearTimeout(this.responseTimer);
    if (this.sent.action === "clear") {
      this.sent = undefined;
      if (this.closeAfterClear) this.close(true);
      else this.resetDrawing();
      return;
    }
    try {
      const hadImages = this.hasImages;
      if (this.drawing.reconcile(this.sent.elements, message.elements)) this.editor?.updateScene(this.drawing.visible());
      if (hadImages !== this.hasImages) this.view.sharing?.();
    } catch (error) { return this.dataError(error); }
    this.revision = message.revision;
    this.sent = undefined;
    // Drain large pastes below the server's per-connection burst limit.
    if (this.drawing.dirty) this.schedule(40);
    else this.flush();
  }

  rejected(message: WhiteboardRejectedS2C) {
    if (this.accepts(message)) this.fail(message.reason);
  }

  private dataError(error: unknown) {
    this.fail(error instanceof BoardDataError ? error.reason : "invalid");
  }

  private detach() {
    clearTimeout(this.responseTimer);
    clearTimeout(this.leaseTimer);
    clearTimeout(this.flushTimer);
    this.chunks.clear();
    if (!this.subscribed) return;
    this.subscribed = false;
    try { this.wire.close(this.address()); } catch { /* Disconnect or lease expiry also releases membership. */ }
  }

  private fail(reason: BoardProblem) {
    if (this.phase === "closed" || this.failed) return;
    this.phase = "failed";
    this.detach();
    // The drawing already owns the recoverable scene. An inert editor must
    // not keep its event listeners, timers or input focus during recovery.
    this.editor?.destroy();
    this.editor = undefined;
    this.view.show(this.phase, reason);
  }

  exportScene() {
    const elements = this.drawing.visible().filter(element => !isLiveBoardImage(element));
    return JSON.stringify({ type: "excalidraw", version: 2, source: "PixelOffice", elements, appState: {}, files: {} });
  }

  close(force = false): boolean {
    if (this.phase === "closed") return true;
    if (!force && !this.failed) {
      if (this.phase === "clearing") {
        this.closeAfterClear = true;
        return false;
      }
      if (this.hasLocalEdits) {
        this.phase = "closing";
        this.view.show(this.phase);
        this.flush();
        return false;
      }
    }
    this.phase = "closed";
    this.detach();
    this.editor?.destroy();
    this.editor = undefined;
    this.sent = undefined;
    this.drawing = new WhiteboardDrawing();
    this.view.show(this.phase);
    return true;
  }
}
