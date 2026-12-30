import { isDeepStrictEqual } from "node:util";
import {
  BOARD_LIMITS, BoardDataError, boardChunks, isLiveBoardImage, newerElement, readBoardUpdate,
  type BoardRecord, type WhiteboardElement,
} from "@pixeloffice/shared";

export interface BoardVersion {
  epoch: number;
  revision: number;
}

export interface BoardCommit {
  /** Sent to other viewers only when something actually changed. */
  applied: WhiteboardElement[];
  /** Authoritative winner for each submitted ID, including no-ops. */
  canonical: WhiteboardElement[];
}

export interface BoardStore {
  position(board: string): BoardVersion;
  snapshot(board: string): WhiteboardElement[][];
  commit(board: string, incoming: unknown, withReceipt: boolean): BoardCommit;
  clear(board: string): void;
}

export const WB_MAX_ELEMENTS = BOARD_LIMITS.records;
interface StoredRecord extends BoardRecord {
  /** Capacity reserved for a later deletion, independent of wire size. */
  charged: number;
}
interface Drawing {
  records: Map<string, StoredRecord>;
  bytes: number;
}

// Keep only the ordering keys for deletions. Reserve enough for even the
// longest possible versions so a full board still accepts a deletion.
function retained(record: BoardRecord): StoredRecord {
  const { id, version, versionNonce, isDeleted } = record.element;
  const reserve = new TextEncoder().encode(JSON.stringify(id)).byteLength + 128;
  if (!isDeleted) return { ...record, charged: Math.max(record.bytes, reserve) };
  const element: WhiteboardElement = { id, version, isDeleted: true };
  if (versionNonce !== undefined) element.versionNonce = versionNonce;
  return { element, charged: reserve, bytes: Math.min(reserve, record.bytes), nodes: versionNonce === undefined ? 4 : 5 };
}

/** Process-local department drawings. No authors, edit log or activity metadata. */
export class WhiteboardService implements BoardStore {
  private readonly versions = new Map<string, BoardVersion>();
  private readonly boards = new Map<string, Drawing>();

  constructor(private readonly maxBytes: number = BOARD_LIMITS.boardBytes) {}

  position(board: string): BoardVersion {
    return { ...(this.versions.get(board) ?? { epoch: 1, revision: 0 }) };
  }

  elements(board: string): WhiteboardElement[] {
    const drawing = this.boards.get(board);
    return drawing ? structuredClone(Array.from(drawing.records.values(), r => r.element)) : [];
  }

  snapshot(board: string): WhiteboardElement[][] {
    return structuredClone(boardChunks(this.boards.get(board)?.records.values() ?? []));
  }

  applyElements(board: string, incoming: unknown): WhiteboardElement[] {
    return this.commit(board, incoming, false).applied;
  }

  /** The entire batch succeeds or the drawing stays unchanged. In particular,
   * capacity depends on final winners, never duplicate IDs or update order. */
  commit(board: string, incoming: unknown, withReceipt: boolean): BoardCommit {
    const drawing: Drawing = this.boards.get(board) ?? { records: new Map(), bytes: 0 };
    const winners = new Map<string, StoredRecord>();
    const offered = readBoardUpdate(incoming);
    for (const record of offered) {
      const { element } = record;
      // Check every proposal, even a losing or repeated ID. A legacy editor
      // can echo an unchanged orphan alongside a supported edit.
      if (isLiveBoardImage(element) && !isDeepStrictEqual(element, drawing.records.get(element.id)?.element)) {
        throw new BoardDataError("invalid");
      }
      const prior = winners.get(element.id) ?? drawing.records.get(element.id);
      if (!prior || newerElement(element, prior.element)) winners.set(element.id, retained(record));
    }
    let count = drawing.records.size;
    let bytes = drawing.bytes;
    for (const [id, winner] of winners) {
      const prior = drawing.records.get(id);
      if (!prior) count++;
      bytes += winner.charged - (prior?.charged ?? 0);
    }
    if (count > WB_MAX_ELEMENTS || bytes > this.maxBytes) throw new BoardDataError("capacity");

    // A few small losing proposals could reference many large existing
    // shapes. Bound the reply BEFORE committing winners to avoid an ambiguous
    // partial success or an oversized frame. No extra copy of the whole board.
    const canonical: WhiteboardElement[] = [];
    if (withReceipt) {
      const ids = new Set(offered.map(r => r.element.id));
      let frameBytes = BOARD_LIMITS.envelopeBytes, nodes = 0;
      for (const id of ids) {
        const record = winners.get(id) ?? drawing.records.get(id)!;
        frameBytes += record.bytes;
        nodes += record.nodes;
        if (frameBytes > BOARD_LIMITS.frameBytes || nodes > BOARD_LIMITS.batchNodes) {
          throw new BoardDataError("size");
        }
        canonical.push(record.element);
      }
    }
    const response = structuredClone({ applied: Array.from(winners.values(), r => r.element), canonical });
    if (!winners.size) return response;
    const { epoch, revision } = this.position(board);
    for (const [id, winner] of winners) drawing.records.set(id, winner);
    drawing.bytes = bytes;
    this.boards.set(board, drawing);
    this.versions.set(board, { epoch, revision: revision + 1 });
    return response;
  }

  /** Only explicit Clear releases version floors. */
  clear(board: string): void {
    const { epoch, revision } = this.position(board);
    this.boards.delete(board);
    this.versions.set(board, { epoch: epoch + 1, revision: revision + 1 });
  }
}
