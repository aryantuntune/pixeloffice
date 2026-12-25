import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { Room } from "colyseus.js";
import { getMessageBytes, Protocol } from "@colyseus/core";
import {
  BOARD_LIMITS, C2S, MAX_BOARD_CHUNKS, S2C, localBoardChunks, readBoardUpdate, type WhiteboardElement,
} from "@pixeloffice/shared";
import { WhiteboardService } from "./whiteboard.service";

// Use the installed Room.send and server frame encoder, including the real
// header. Resolve each decoder relative to the package that consumes it.
const local = createRequire(import.meta.url);
const { unpack } = createRequire(local.resolve("@colyseus/core"))("msgpackr");
const { decode } = local(join(dirname(local.resolve("colyseus.js/package.json")), "lib/msgpack/index.js"));
const board = "Engineering";
const base = { id: "a", version: 1 };
const cursor = { attemptId: 0xffffffff, operationId: 0xfffffffe, epoch: 0xfffffffd, revision: 0xfffffffc };

function fromBrowser(elements: WhiteboardElement[]) {
  let frame!: ArrayBuffer;
  const connection = { send: (buf: ArrayBuffer) => { frame = buf; } };
  Room.prototype.send.call({ connection } as unknown as Room, C2S.WHITEBOARD_UPDATE, { board, ...cursor, elements });
  expect(frame.byteLength).toBeLessThanOrEqual(BOARD_LIMITS.frameBytes);
  // ROOM_DATA + fixstr header + the ASCII type.
  return unpack(new Uint8Array(frame, 2 + C2S.WHITEBOARD_UPDATE.length));
}

function padded(bytes: number, id = "a") {
  const value = { ...base, id, text: "" };
  const available = bytes - readBoardUpdate([value])[0].bytes;
  return { ...value, text: "字".repeat(Math.floor(available / 3)) + "a".repeat(available % 3) };
}

describe("whiteboard transport boundary", () => {
  it("normalizes real 64-bit values only where exact, including nested coordinates", () => {
    const element = { ...base, versionNonce: 123, text: "वर्क ✨ 💡", updated: 1_776_202_240_126,
      points: [[5.125, -6], [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]] };
    const data = fromBrowser([element]);
    expect(typeof data.elements[0].updated).toBe("bigint");
    expect(readBoardUpdate(data.elements)[0].element).toEqual(element);
    expect(readBoardUpdate([{ ...base, version: 2n, nested: { v: -9007199254740991n, missing: undefined } }])
      [0].element).toEqual({ ...base, version: 2, nested: { v: Number.MIN_SAFE_INTEGER } });
  });

  it("rejects malformed data including holes, lossy numbers, binary and invalid keys", () => {
    for (const v of [9007199254740992n, -9007199254740992n, Infinity, NaN, 1e20, new Uint8Array([1]),
      new Date(), [undefined], "\ud800", JSON.parse('{"__proto__":0}'), { constructor: false }, () => {}]) {
      expect(() => readBoardUpdate([{ ...base, nested: [v] }])).toThrow("invalid");
    }
    for (const input of [null, 1, {}, [], [null], Array(1), [{ ...base, id: " " }], [{ ...base, id: "a".repeat(65) }],
      [{ ...base, version: 1.5 }], [{ ...base, version: -1 }], [{ ...base, isDeleted: "no" }],
      [{ ...base, versionNonce: 0.5 }]]) expect(() => readBoardUpdate(input)).toThrow("invalid");
  });

  it("bounds traversal and aggregate work before accepting a batch", () => {
    const circle: unknown[] = [];
    circle.push(circle);
    const broad = Object.fromEntries(Array.from({ length: BOARD_LIMITS.objectKeys + 1 }, (_, i) => [i, null]));
    for (const value of [circle, broad, Array(BOARD_LIMITS.nodes).fill(0), "\n".repeat(70_000)]) {
      expect(() => readBoardUpdate([{ ...base, value }])).toThrow("size");
    }
    expect(readBoardUpdate(Array(2_000).fill(base))).toHaveLength(2_000);
    expect(() => readBoardUpdate(Array(2_001).fill(base))).toThrow("size");
    const dense = { ...base, values: Array(16_000).fill(false) };
    expect(() => readBoardUpdate(Array(4).fill(dense))).toThrow("size");
    expect(() => localBoardChunks(Array(8_001).fill(base))).toThrow("capacity");
  });

  it("fits receipts for both a full ID count and the largest allowed data frame with counters", () => {
    const max = padded(BOARD_LIMITS.elementBytes);
    const rest = padded(BOARD_LIMITS.frameBytes - BOARD_LIMITS.envelopeBytes - BOARD_LIMITS.elementBytes, "b");
    const tiny = Array.from({ length: 2_000 }, (_, i) => ({ id: "shape-" + i, version: 1 }));
    for (const batch of [tiny, [max, rest]]) {
      const store = new WhiteboardService();
      const request = fromBrowser(batch);
      expect(request).toMatchObject(cursor);
      const { canonical } = store.commit(board, request.elements, true);
      const type = S2C.WHITEBOARD_ACK;
      const ack = { ...cursor, board, action: "update", result: "applied", duplicate: true, elements: canonical };
      const frame = getMessageBytes.raw(Protocol.ROOM_DATA, type, ack);
      expect(frame.byteLength).toBeLessThanOrEqual(BOARD_LIMITS.frameBytes);
      expect(decode(Uint8Array.from(frame).buffer, 2 + type.length)).toEqual({ ...ack, elements: batch });
    }
  });

  it("measures per-element and combined UTF-8 and MessagePack ceilings with the envelope", () => {
    const max = padded(BOARD_LIMITS.elementBytes);
    const rest = padded(BOARD_LIMITS.frameBytes - BOARD_LIMITS.envelopeBytes - BOARD_LIMITS.elementBytes, "b");
    expect(readBoardUpdate([max])[0].bytes).toBe(BOARD_LIMITS.elementBytes);
    expect(() => readBoardUpdate([{ ...max, text: max.text + "x" }])).toThrow("size");
    expect(readBoardUpdate(fromBrowser([max, rest]).elements)).toHaveLength(2);
    expect(() => readBoardUpdate([max, { ...rest, text: rest.text + "x" }])).toThrow("size");
    const items = Array.from({ length: 8 }, (_, i) => padded(BOARD_LIMITS.elementBytes, String(i)));
    const store = new WhiteboardService();
    const localBatches = localBoardChunks(items);
    expect(localBatches).toHaveLength(8);
    for (const batch of localBatches) store.applyElements(board, fromBrowser(batch).elements);
    const chunks = store.snapshot(board);
    expect(chunks).toHaveLength(8);
    expect(chunks.length).toBeLessThanOrEqual(MAX_BOARD_CHUNKS);
    const type = S2C.WHITEBOARD_STATE_CHUNK;
    for (const [chunkIndex, elements] of chunks.entries()) {
      const frame = getMessageBytes.raw(Protocol.ROOM_DATA, type, { board, ...cursor, chunkIndex, totalChunks: chunks.length, elements });
      expect(frame.byteLength).toBeLessThanOrEqual(BOARD_LIMITS.frameBytes);
      expect(decode(Uint8Array.from(frame).buffer, 2 + type.length).elements).toEqual([items[chunkIndex]]);
    }
  });
});
