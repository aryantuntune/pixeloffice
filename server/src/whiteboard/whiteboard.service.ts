import {
  BOARD_LIMITS, BoardDataError, boardChunks, newerElement, readBoardUpdate,
  type BoardRecord, type WhiteboardElement,
} from "@pixeloffice/shared";

export const WB_MAX_ELEMENTS = BOARD_LIMITS.records;
interface Drawing {
  records: Map<string, BoardRecord>;
  bytes: number;
}

// Keep only the ordering keys for deletions. Reserve enough for even the
// longest possible versions so a full board still accepts a deletion.
function retained(record: BoardRecord): BoardRecord {
  const { id, version, versionNonce, isDeleted } = record.element;
  const reserve = new TextEncoder().encode(JSON.stringify(id)).byteLength + 128;
  if (!isDeleted) return { ...record, bytes: Math.max(record.bytes, reserve) };
  const element: WhiteboardElement = { id, version, isDeleted: true };
  if (versionNonce !== undefined) element.versionNonce = versionNonce;
  return { element, bytes: reserve, nodes: 5 };
}

/** Process-local department drawings. No authors, edit log or activity metadata. */
export class WhiteboardService {
  private readonly boards = new Map<string, Drawing>();

  constructor(private readonly maxBytes: number = BOARD_LIMITS.boardBytes) {}

  elements(board: string): WhiteboardElement[] {
    const drawing = this.boards.get(board);
    return drawing ? structuredClone(Array.from(drawing.records.values(), r => r.element)) : [];
  }

  snapshot(board: string): WhiteboardElement[][] {
    return structuredClone(boardChunks(this.boards.get(board)?.records.values() ?? []));
  }

  /** The entire batch succeeds or the drawing stays unchanged. In particular,
   * capacity depends on final winners, never duplicate IDs or update order. */
  applyElements(board: string, incoming: unknown): WhiteboardElement[] {
    const drawing: Drawing = this.boards.get(board) ?? { records: new Map(), bytes: 0 };
    const winners = new Map<string, BoardRecord>();
    for (const record of readBoardUpdate(incoming)) {
      const { element } = record;
      const prior = winners.get(element.id) ?? drawing.records.get(element.id);
      if (!prior || newerElement(element, prior.element)) winners.set(element.id, record);
    }
    let count = drawing.records.size;
    let bytes = drawing.bytes;
    for (const [id, winner] of winners) {
      const prior = drawing.records.get(id);
      if (!prior) count++;
      const next = retained(winner);
      bytes += next.bytes - (prior?.bytes ?? 0);
      winners.set(id, next);
    }
    if (count > WB_MAX_ELEMENTS || bytes > this.maxBytes) throw new BoardDataError("capacity");

    const applied = structuredClone(Array.from(winners.values(), r => r.element));
    for (const [id, winner] of winners) drawing.records.set(id, winner);
    drawing.bytes = bytes;
    this.boards.set(board, drawing);
    return applied;
  }

  /** Only explicit Clear releases version floors. */
  clear(board: string): void {
    this.boards.delete(board);
  }
}
