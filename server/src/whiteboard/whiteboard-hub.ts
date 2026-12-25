import {
  BoardDataError, S2C, type Department, type WhiteboardElement, type WhiteboardRejectedS2C,
  type WhiteboardStateChunkS2C, type WhiteboardUpdateS2C,
} from "@pixeloffice/shared";

export interface BoardPeer {
  room: object;
  key: object;
  deliver(type: string, payload: unknown): boolean;
}

export interface BoardStore {
  snapshot(board: Department): WhiteboardElement[][];
  applyElements(board: Department, incoming: unknown): WhiteboardElement[];
  clear(board: Department): void;
}

interface View {
  peer: BoardPeer;
  board: Department;
}

type Failure = WhiteboardRejectedS2C["reason"];

/** One process-wide registry for both delivery and live layout protection.
 * The connection object, never a reusable session ID, owns membership. */
export class WhiteboardHub {
  private readonly views = new Map<object, View>();

  constructor(private readonly store: BoardStore) {}

  dependencies(room: object): Department[] {
    const boards = new Set<Department>();
    for (const view of this.views.values()) if (view.peer.room === room) boards.add(view.board);
    return [...boards];
  }

  open(peer: BoardPeer, board: Department): Failure | undefined {
    const view = { peer, board };
    this.views.set(peer.key, view);
    // Admission, snapshot and subscription share one synchronous turn.
    let chunks: WhiteboardElement[][];
    try {
      chunks = this.store.snapshot(board);
    } catch {
      this.close(peer.key, board);
      return "delivery";
    }
    for (const [chunkIndex, elements] of chunks.entries()) {
      const message: WhiteboardStateChunkS2C = { board, elements, chunkIndex, totalChunks: chunks.length };
      if (!this.send(view, S2C.WHITEBOARD_STATE_CHUNK, message)) return "delivery";
    }
  }

  close(key: object, board?: string): void {
    if (board === undefined || this.views.get(key)?.board === board) this.views.delete(key);
  }

  disposeRoom(room: object): void {
    for (const [key, view] of this.views) if (view.peer.room === room) this.views.delete(key);
  }

  update(key: object, board: Department, incoming: unknown): Failure | undefined {
    if (this.views.get(key)?.board !== board) return "closed";
    let elements: WhiteboardElement[];
    try {
      elements = this.store.applyElements(board, incoming);
    } catch (error) {
      if (error instanceof BoardDataError) return error.reason;
      throw error;
    }
    if (elements.length) {
      const message: WhiteboardUpdateS2C = { board, elements };
      this.broadcast(board, S2C.WHITEBOARD_UPDATE, message, key);
    }
  }

  clear(key: object, board: Department): Failure | undefined {
    if (this.views.get(key)?.board !== board) return "closed";
    this.store.clear(board);
    this.broadcast(board, S2C.WHITEBOARD_CLEAR, { board });
  }

  private broadcast(board: Department, type: string, payload: unknown, except?: object) {
    for (const view of this.views.values()) {
      if (view.board !== board || view.peer.key === except) continue;
      if (!this.send(view, type, payload)) {
        // A slow receiver may still have space for a small refusal.
        this.send(view, S2C.WHITEBOARD_REJECTED, { board, action: "update", reason: "delivery" });
      }
    }
  }

  private send(view: View, type: string, payload: unknown): boolean {
    const { peer } = view;
    try {
      if (peer.deliver(type, payload)) return true;
    } catch { /* A broken peer cannot interrupt delivery to anyone else. */ }
    if (this.views.get(peer.key) === view) this.views.delete(peer.key);
    return false;
  }
}
