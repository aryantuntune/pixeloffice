import {
  BOARD_TIMING, BoardDataError, S2C, boardCursor, boardId,
  type Department, type WhiteboardAckS2C, type WhiteboardConfirmC2S, type WhiteboardElement,
  type WhiteboardOperation, type WhiteboardReadyS2C, type WhiteboardRejectedS2C,
  type WhiteboardStateChunkS2C,
} from "@pixeloffice/shared";
import type { BoardStore } from "./whiteboard.service";

export interface BoardPeer {
  room: object;
  key: object;
  deliver(type: string, payload: unknown): boolean;
}

interface View {
  peer: BoardPeer;
  board: Department;
  attemptId?: number;
  layoutRevision: number;
  active: boolean;
  expiry?: ReturnType<typeof setTimeout>;
  sequence: number;
  receipt?: WhiteboardAckS2C;
}

type Failure = WhiteboardRejectedS2C["reason"];
type Action = WhiteboardAckS2C["action"];

/** Membership, delivery and publication use the same connection object.
 * Loading attempts can receive ordered deltas but cannot edit or pin geometry. */
export class WhiteboardHub {
  private readonly views = new Map<object, View>();
  private readonly attempts = new WeakMap<object, number>();

  constructor(private readonly store: BoardStore) {}

  dependencies(room: object): Department[] {
    const boards = new Set<Department>();
    for (const view of this.views.values()) {
      if (view.active && view.peer.room === room) boards.add(view.board);
    }
    return [...boards];
  }

  open(peer: BoardPeer, board: Department, attemptId?: number, layoutRevision = 0, refused?: Failure): Failure | undefined {
    const previous = this.attempts.get(peer.key);
    if (attemptId !== undefined && !boardId(attemptId)) return "invalid";
    // A delayed Open must never drop a newer attempt, even after it closed.
    if (previous !== undefined && (attemptId === undefined || attemptId <= previous)) return;
    if (attemptId !== undefined) this.attempts.set(peer.key, attemptId);
    this.close(peer.key);
    if (refused) return refused;

    const view: View = { peer, board, attemptId, layoutRevision, active: attemptId === undefined, sequence: 0 };
    this.views.set(peer.key, view);
    if (!view.active) this.lease(view);
    // Admission, membership and the entire snapshot share a synchronous turn.
    try {
      const chunks = this.store.snapshot(board);
      const cursor = this.cursor(view);
      for (const [chunkIndex, elements] of chunks.entries()) {
        const message: WhiteboardStateChunkS2C = { board, ...cursor, elements, chunkIndex, totalChunks: chunks.length };
        if (!this.send(view, S2C.WHITEBOARD_STATE_CHUNK, message)) return "delivery";
      }
    } catch {
      this.drop(view);
      return "delivery";
    }
  }

  confirm(key: object, request: WhiteboardConfirmC2S, layoutRevision: number, paused: boolean): Failure | undefined {
    const view = this.views.get(key);
    if (!view || !boardId(request.attemptId) || view.attemptId !== request.attemptId ||
        view.board !== request.board) return "closed";
    const version = this.store.position(view.board);
    const refuse = (reason: Failure) => { this.drop(view); return reason; };
    if (!boardCursor(request) || (request.renew !== undefined && typeof request.renew !== "boolean") ||
        !!request.renew !== view.active) return refuse("invalid");
    // Existing editors can renew and keep working through a publication.
    if (!view.active && (paused || layoutRevision !== view.layoutRevision)) return refuse("busy");
    // A Clear and an existing editor's read-only renewal may cross in transit.
    // Ready follows Clear on the same ordered socket and confirms the new epoch.
    if (request.revision > version.revision || request.epoch > version.epoch ||
        (!view.active && request.epoch !== version.epoch)) return refuse("resync");

    const ready: WhiteboardReadyS2C = { board: view.board, attemptId: request.attemptId, ...version };
    view.active = true;
    this.lease(view);
    if (!this.send(view, S2C.WHITEBOARD_READY, ready)) return "delivery";
  }

  /** Leave/dispose are unconditional. A Close on the wire is always exact. */
  close(key: object, board?: string, attemptId?: number): void {
    const view = this.views.get(key);
    if (view && (board === undefined || (view.board === board && view.attemptId === attemptId))) this.drop(view);
  }

  disposeRoom(room: object): void {
    for (const view of this.views.values()) if (view.peer.room === room) this.drop(view);
  }

  private drop(view: View) {
    clearTimeout(view.expiry);
    if (this.views.get(view.peer.key) === view) this.views.delete(view.peer.key);
  }

  private lease(view: View) {
    clearTimeout(view.expiry);
    const expiry = setTimeout(() => {
      if (view.expiry !== expiry || this.views.get(view.peer.key) !== view) return;
      this.drop(view);
      this.refusal(view, "closed");
    }, view.active ? BOARD_TIMING.lease : BOARD_TIMING.provisional);
    view.expiry = expiry;
    expiry.unref();
  }

  update(key: object, board: Department, elements: unknown, meta: Partial<WhiteboardOperation> = {}) {
    return this.submit(key, board, "update", meta, elements);
  }

  clear(key: object, board: Department, meta: Partial<WhiteboardOperation> = {}) {
    return this.submit(key, board, "clear", meta);
  }

  private submit(key: object, board: Department, action: Action, meta: Partial<WhiteboardOperation>,
    incoming?: unknown): Failure | undefined {
    const view = this.views.get(key);
    const { attemptId, operationId } = meta;
    if (!view?.active || view.board !== board || view.attemptId !== attemptId) return "closed";
    const position = this.store.position(board);
    const reject = (reason: Failure) => {
      if (attemptId === undefined || !boardId(operationId)) return reason;
      const ack: WhiteboardAckS2C = { board, attemptId, operationId, action, ...position, result: "rejected", reason };
      // A refused attempt cannot retry the same ID with different data.
      this.drop(view);
      this.send(view, S2C.WHITEBOARD_ACK, ack);
    };

    if (attemptId === undefined) {
      if (operationId !== undefined || meta.epoch !== undefined || meta.revision !== undefined) return "invalid";
    } else {
      if (!boardCursor(meta) || !boardId(operationId)) return reject("invalid");
      if (view.receipt?.operationId === operationId && view.receipt.action === action) {
        this.send(view, S2C.WHITEBOARD_ACK, { ...view.receipt, duplicate: true });
        return;
      }
      if (meta.epoch !== position.epoch) return reject("cleared");
      if (operationId !== view.sequence + 1 || meta.revision > position.revision ||
          (action === "clear" && meta.revision !== position.revision)) return reject("resync");
    }

    let canonical: WhiteboardElement[] = [];
    let changed = true;
    if (action === "clear") {
      this.store.clear(board);
      this.broadcast(view, S2C.WHITEBOARD_CLEAR, {});
    } else {
      try {
        const result = this.store.commit(board, incoming, attemptId !== undefined);
        canonical = result.canonical;
        changed = !!result.applied.length;
        if (changed) this.broadcast(view, S2C.WHITEBOARD_UPDATE, { elements: result.applied });
      } catch (error) {
        if (error instanceof BoardDataError) return reject(error.reason);
        throw error;
      }
    }
    if (attemptId !== undefined && operationId !== undefined) {
      const ack: WhiteboardAckS2C = { board, attemptId, operationId, ...this.store.position(board), action,
        result: changed ? "applied" : "noop", elements: canonical };
      view.sequence = operationId;
      view.receipt = ack;
      if (!this.send(view, S2C.WHITEBOARD_ACK, ack)) return "delivery";
    }
  }

  private cursor(view: View) {
    return view.attemptId === undefined ? {} : { attemptId: view.attemptId, ...this.store.position(view.board) };
  }

  private broadcast(author: View, type: string, payload: object) {
    for (const view of this.views.values()) {
      if (view.board !== author.board) continue;
      // Never retain superseded drawing content. The sequence floor persists.
      view.receipt = undefined;
      const legacyClear = type === S2C.WHITEBOARD_CLEAR && view.attemptId === undefined;
      if (view === author && !legacyClear) continue;
      const sent = this.send(view, type, { board: view.board, ...this.cursor(view), ...payload });
      if (!sent) this.refusal(view, "delivery");
      // Peers without an epoch must reopen before they can write again.
      if (legacyClear) this.drop(view);
    }
  }

  private refusal(view: View, reason: Failure) {
    const message: WhiteboardRejectedS2C = { board: view.board, action: view.active ? "update" : "open", reason };
    if (view.attemptId !== undefined) message.attemptId = view.attemptId;
    this.send(view, S2C.WHITEBOARD_REJECTED, message);
  }

  private send(view: View, type: string, payload: unknown): boolean {
    try {
      if (view.peer.deliver(type, payload)) return true;
    } catch { /* A broken peer cannot interrupt delivery to anyone else. */ }
    this.drop(view);
    return false;
  }
}
