import type { WhiteboardElement } from "./types";
import type { WhiteboardCursor } from "./protocol";

export const BOARD_TIMING = {
  timeout: 15_000, provisional: 20_000, renew: 20_000, lease: 75_000,
} as const;

/** Protocol counters fit in the installed codecs' plain unsigned integer range. */
export function boardId(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 0xffffffff;
}

export function boardCursor(value: Partial<WhiteboardCursor>): value is WhiteboardCursor {
  return boardId(value.attemptId) && boardId(value.epoch) && (value.revision === 0 || boardId(value.revision));
}

/** One drawing record and one bounded update are the largest atomic units.
 * Leave room for the Colyseus message type and the small, typed envelope. */
export const BOARD_LIMITS = {
  elementBytes: 128 * 1024, updateElements: 2_000, snapshotElements: 400,
  frameBytes: 256 * 1024, envelopeBytes: 4 * 1024,
  records: 8_000, boardBytes: 16 * 1024 * 1024,
  depth: 20, objectKeys: 160, nodes: 20_000, batchNodes: 64_000,
} as const;
const payloadBytes = BOARD_LIMITS.frameBytes - BOARD_LIMITS.envelopeBytes;
// Greedy packing fills a chunk by count or uses at least (payload - max element) bytes.
export const MAX_BOARD_CHUNKS = 1 + Math.ceil(BOARD_LIMITS.records / BOARD_LIMITS.snapshotElements)
  + Math.ceil(BOARD_LIMITS.boardBytes / (payloadBytes - BOARD_LIMITS.elementBytes));

export type BoardDataIssue = "invalid" | "size" | "capacity";
export class BoardDataError extends Error {
  constructor(readonly reason: BoardDataIssue) { super("Whiteboard " + reason); }
}

type Version = Pick<WhiteboardElement, "version" | "versionNonce">;

/** The board carries drawing elements, never the file map used by Excalidraw.
 * Historical references are still readable, and can be explicitly deleted. */
export function isLiveBoardImage(element: { type?: unknown; fileId?: unknown; isDeleted?: boolean }) {
  return !element.isDeleted && (element.type === "image" || element.fileId != null);
}

export function newerElement(next: Version, prior: Version) {
  return next.version !== prior.version ? next.version > prior.version :
    (next.versionNonce ?? 0) > (prior.versionNonce ?? 0);
}

export interface BoardRecord {
  element: WhiteboardElement;
  /** Covers both UTF-8 JSON and the MessagePack upper bound. */
  bytes: number;
  nodes: number;
}

const encoder = new TextEncoder();
function size(text: string) {
  if (text.length > BOARD_LIMITS.elementBytes) throw new BoardDataError("size");
  if (/[\ud800-\udfff]/u.test(text)) throw new BoardDataError("invalid");
  return /^[\x00-\x7f]*$/.test(text) ? text.length : encoder.encode(text).byteLength;
}

interface Remaining { bytes: number; nodes: number }
function decodeRecord(raw: unknown, remaining: Remaining): BoardRecord {
  let wire = 0, nodes = 0;
  function charge(bytes: number) {
    wire += bytes;
    if (wire > BOARD_LIMITS.elementBytes || wire > remaining.bytes) throw new BoardDataError("size");
  }
  function copy(value: unknown, depth: number): unknown {
    nodes++;
    if (depth > BOARD_LIMITS.depth || nodes > BOARD_LIMITS.nodes || nodes > remaining.nodes) {
      throw new BoardDataError("size");
    }
    if (typeof value === "bigint") value = Number(value);
    // Numbers use at most a type tag and eight bytes in either installed
    // MessagePack codec. Strings, maps and arrays have at most five header bytes.
    if (typeof value === "number") {
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
        throw new BoardDataError("invalid");
      }
      charge(9);
      return value;
    }
    if (typeof value === "string") { charge(5 + size(value)); return value; }
    if (value === null || typeof value === "boolean") { charge(1); return value; }
    if (Array.isArray(value)) {
      charge(5);
      if (value.length > Math.min(BOARD_LIMITS.nodes, remaining.nodes) - nodes) throw new BoardDataError("size");
      const detached: unknown[] = [];
      for (const item of value) detached.push(copy(item, depth + 1));
      return detached;
    }
    if (typeof value !== "object" || (Object.getPrototypeOf(value) !== Object.prototype &&
        Object.getPrototypeOf(value) !== null)) throw new BoardDataError("invalid");
    charge(5);
    const detached: Record<string, unknown> = {};
    let count = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (++count > BOARD_LIMITS.objectKeys) throw new BoardDataError("size");
      if (key === "__proto__" || key === "constructor" || key === "prototype") throw new BoardDataError("invalid");
      charge(5 + size(key));
      const item = (value as Record<string, unknown>)[key];
      // Match the browser encoder for optional, unset Excalidraw properties.
      if (item !== undefined) detached[key] = copy(item, depth + 1);
    }
    return detached;
  }

  const element = copy(raw, 0) as WhiteboardElement;
  if (!element || typeof element.id !== "string" || !element.id.trim() || element.id.length > 64 ||
      !Number.isSafeInteger(element.version) || element.version < 0 ||
      (element.versionNonce !== undefined && !Number.isSafeInteger(element.versionNonce)) ||
      (element.isDeleted !== undefined && typeof element.isDeleted !== "boolean")) {
    throw new BoardDataError("invalid");
  }
  // Only stringify the detached, bounded JSON tree. Escaped text can use
  // more bytes than its wire encoding, especially control characters.
  const bytes = Math.max(wire, nodes * 3, size(JSON.stringify(element)));
  if (bytes > BOARD_LIMITS.elementBytes || bytes > remaining.bytes) throw new BoardDataError("size");
  remaining.bytes -= bytes;
  remaining.nodes -= nodes;
  return { element, bytes, nodes };
}

/** Validate the WHOLE batch, including repeated IDs and edits that would lose
 * a version comparison. A malformed item never drops silently. */
export function readBoardUpdate(raw: unknown): BoardRecord[] {
  if (!Array.isArray(raw) || !raw.length) throw new BoardDataError("invalid");
  if (raw.length > BOARD_LIMITS.updateElements) throw new BoardDataError("size");
  const remaining = { bytes: payloadBytes, nodes: BOARD_LIMITS.batchNodes };
  return Array.from(raw, element => decodeRecord(element, remaining));
}

/** Pack a snapshot, or split a local burst before handing it to Colyseus. */
export function boardChunks(records: Iterable<BoardRecord>, limit: number = BOARD_LIMITS.snapshotElements) {
  const chunks: WhiteboardElement[][] = [[]];
  let bytes = 0, nodes = 0;
  for (const record of records) {
    let last = chunks[chunks.length - 1];
    if (last.length >= limit || bytes + record.bytes > payloadBytes || nodes + record.nodes > BOARD_LIMITS.batchNodes) {
      last = [];
      chunks.push(last);
      bytes = nodes = 0;
    }
    bytes += record.bytes;
    nodes += record.nodes;
    last.push(record.element);
  }
  return chunks;
}

/** Split unusually large local changes (for example a multi-select move).
 * Validate all records before submitting the first batch. */
export function localBoardChunks(elements: WhiteboardElement[]): WhiteboardElement[][] {
  if (!elements.length) return [];
  if (elements.length > BOARD_LIMITS.records) throw new BoardDataError("capacity");
  const remaining = { bytes: BOARD_LIMITS.boardBytes, nodes: Math.floor(BOARD_LIMITS.boardBytes / 3) };
  return boardChunks(Array.from(elements, item => decodeRecord(item, remaining)), BOARD_LIMITS.updateElements);
}
