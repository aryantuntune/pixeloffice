import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOARD_TIMING, S2C, readBoardUpdate, type WhiteboardAckS2C } from "@pixeloffice/shared";
import { WhiteboardHub } from "./whiteboard-hub";
import { WhiteboardService } from "./whiteboard.service";

const board = "Design";
const initial = { board, attemptId: 1, epoch: 1, revision: 0 };
const op = { ...initial, operationId: 1 };
const shape = { id: "a", version: 2, versionNonce: 4, points: [[1, 2]] };

function fixture() {
  const store = new WhiteboardService();
  const hub = new WhiteboardHub(store);
  function connect(room = {}, attemptId = 1) {
    const deliver = vi.fn((_type: string, _data: unknown) => true);
    const peer = { key: {}, room, deliver };
    const cursor = () => ({ board, attemptId, ...store.position(board) });
    const confirm = () => hub.confirm(peer.key, cursor(), 3, false);
    const received = (type: string) => deliver.mock.calls.filter(([event]) => event === type).map(([, data]) => data);
    const latest = () => received(S2C.WHITEBOARD_ACK).at(-1) as WhiteboardAckS2C;
    hub.open(peer, board, attemptId, 3);
    return { ...peer, confirm, cursor, received, latest };
  }
  return { store, hub, connect };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("whiteboard admission", () => {
  it("does not grant editing or a layout dependency until the matching confirmation", () => {
    const { hub, connect } = fixture();
    const a = connect();
    expect(a.received(S2C.WHITEBOARD_STATE_CHUNK)).toEqual([
      { ...initial, elements: [], chunkIndex: 0, totalChunks: 1 },
    ]);
    expect(hub.dependencies(a.room)).toEqual([]);
    expect(hub.update(a.key, board, [shape], op)).toBe("closed");
    expect(hub.clear(a.key, board)).toBe("closed");
    expect(hub.confirm(a.key, { ...initial, board: "Engineering" }, 3, false)).toBe("closed");
    expect(a.confirm()).toBeUndefined();
    expect(a.received(S2C.WHITEBOARD_READY)).toEqual([initial]);
    expect(hub.dependencies(a.room)).toEqual([board]);
    expect(hub.confirm(a.key, { ...initial, renew: true }, 4, true)).toBeUndefined();
    expect(hub.update(a.key, board, [shape], op)).toBeUndefined();
    expect(a.latest()?.result).toBe("applied");
    hub.close(a.key, board, 1);
    expect(vi.getTimerCount()).toBe(0);
    expect(hub.dependencies(a.room)).toEqual([]);
  });

  it.each([[true, 3], [false, 4]] as const)("rechecks publication at promotion (paused %s, layout %i)", (paused, rev) => {
    const { hub, connect } = fixture();
    const a = connect();
    expect(hub.confirm(a.key, initial, rev, paused)).toBe("busy");
    expect(a.confirm()).toBe("closed");
    expect(hub.dependencies(a.room)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases failed READY sends, unconfirmed snapshots and both dropped READY and Close", () => {
    const { hub, connect } = fixture();
    const broken = connect(), slow = connect(), lost = connect();
    broken.deliver.mockReturnValueOnce(false);
    expect(broken.confirm()).toBe("delivery");
    expect(hub.dependencies(broken.room)).toEqual([]);
    lost.confirm();
    vi.advanceTimersByTime(BOARD_TIMING.provisional);
    expect(slow.confirm()).toBe("closed");
    expect(hub.dependencies(lost.room)).toEqual([board]);
    vi.advanceTimersByTime(BOARD_TIMING.lease - BOARD_TIMING.provisional);
    expect(hub.dependencies(lost.room)).toEqual([]);
    expect(lost.received(S2C.WHITEBOARD_REJECTED)).toEqual([
      { board, attemptId: 1, action: "update", reason: "closed" },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fences stale opens, closes, confirms, older timer and untagged mutations on the same client", () => {
    const { hub, connect, store } = fixture();
    const a = connect();
    vi.advanceTimersByTime(1_000);
    hub.open(a, board, 2, 3);
    hub.close(a.key, board);
    hub.close(a.key, board, 1);
    hub.open(a, "Engineering", 1, 3);
    hub.open(a, "Engineering");
    vi.advanceTimersByTime(BOARD_TIMING.provisional - 1_000);
    expect(a.confirm()).toBe("closed");
    expect(hub.confirm(a.key, { ...initial, attemptId: 2 }, 3, false)).toBeUndefined();
    expect(hub.update(a.key, board, [shape])).toBe("closed");
    expect(hub.clear(a.key, board, op)).toBe("closed");
    expect(store.position(board)).toEqual({ epoch: 1, revision: 0 });
    expect(hub.dependencies(a.room)).toEqual([board]);
    vi.advanceTimersByTime(BOARD_TIMING.lease - 1);
    expect(hub.confirm(a.key, { ...initial, attemptId: 2, renew: true }, 3, false)).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(hub.dependencies(a.room)).toEqual([board]);
    hub.disposeRoom(a.room);
    expect(vi.getTimerCount()).toBe(0);
    hub.open(a, board, 2, 3);
    expect(hub.confirm(a.key, { ...initial, attemptId: 2 }, 3, false)).toBe("closed");
  });
});

describe("whiteboard receipts", () => {
  it.each([
    { id: "missing", version: 1, type: "image", fileId: null },
    { id: "missing", version: 1, fileId: "orphan" },
    { id: shape.id, version: 1, type: "image", fileId: "losing-id" },
  ])("rejects a mixed batch atomically, including a losing $id proposal", image => {
    const { hub, connect, store } = fixture();
    const author = connect(), peer = connect();
    author.confirm(); peer.confirm();
    hub.update(author.key, board, [shape, image], op);
    expect(author.latest()).toEqual({ ...op, action: "update", result: "rejected", reason: "invalid" });
    expect(hub.update(author.key, board, [shape], op)).toBe("closed");
    expect(peer.received(S2C.WHITEBOARD_UPDATE)).toEqual([]);
    expect(store.position(board)).toEqual({ epoch: 1, revision: 0 });
    expect(store.elements(board)).toEqual([]);
    const legacy = { room: {}, key: {}, deliver: vi.fn(() => true) };
    hub.open(legacy, board);
    expect(hub.update(legacy.key, board, [image, shape])).toBe("invalid");
    hub.update(peer.key, board, [shape], op);
    expect(peer.latest()).toMatchObject({ result: "applied", revision: 1, elements: [shape] });
    expect(legacy.deliver).toHaveBeenCalledWith(S2C.WHITEBOARD_UPDATE, { board, elements: [shape] });
    expect(connect().received(S2C.WHITEBOARD_STATE_CHUNK)[0]).toMatchObject({ elements: [shape] });
  });

  it("keeps old orphans readable, allows companion work and a tombstone but no edit or resurrection", () => {
    const { hub, connect, store } = fixture();
    const image = { id: "old", version: 4, versionNonce: 1, type: "image", fileId: "missing", x: 15 };
    // Seed a pre-fix record without adding a legacy write path to production.
    const [record] = readBoardUpdate([image]);
    store["boards"].set(board, { bytes: record.bytes, records: new Map([[image.id, { ...record, charged: record.bytes }]]) });
    const author = connect(), peer = connect();
    expect(peer.received(S2C.WHITEBOARD_STATE_CHUNK)[0]).toMatchObject({ elements: [image] });
    author.confirm(); peer.confirm();
    hub.update(author.key, board, [{ ...image }, shape], op);
    expect(author.latest()).toMatchObject({ result: "applied", revision: 1, elements: [image, shape] });
    expect(peer.received(S2C.WHITEBOARD_UPDATE)).toEqual([{ ...peer.cursor(), elements: [shape] }]);
    for (const edit of [{ version: 5 }, { versionNonce: 2 }, { fileId: "new" }, { x: 50 }]) {
      const other = connect();
      other.confirm();
      hub.update(other.key, board, [{ ...shape, version: 8 }, { ...image, ...edit }], { ...op, revision: 1 });
      expect(other.latest()).toMatchObject({ result: "rejected", reason: "invalid", revision: 1 });
      expect(store.elements(board)).toEqual([image, shape]);
    }
    const tombstone = { id: image.id, version: 5, versionNonce: 1, isDeleted: true };
    hub.update(peer.key, board, [{ ...image, ...tombstone }], { ...op, revision: 1 });
    expect(peer.latest()).toMatchObject({ result: "applied", revision: 2, elements: [tombstone] });
    expect(author.received(S2C.WHITEBOARD_UPDATE)).toEqual([{ ...author.cursor(), elements: [tombstone] }]);
    hub.update(author.key, board, [{ ...image, version: 6 }], { ...op, operationId: 2, revision: 2 });
    expect(author.latest()).toMatchObject({ result: "rejected", reason: "invalid", revision: 2 });
    expect(store.snapshot(board)).toEqual([[tombstone, shape]]);
  });

  it("acknowledges the canonical nonce winner per ID for applied, no-op and repeated operations", () => {
    const { hub, connect, store } = fixture();
    const a = connect(), b = connect({}, 71);
    a.confirm();
    const winner = { ...shape, versionNonce: 10 };
    hub.update(a.key, board, [shape, winner, shape], op);
    const ack = { ...op, action: "update", result: "applied", revision: 1, elements: [winner] };
    expect(a.latest()).toEqual(ack);
    expect(b.received(S2C.WHITEBOARD_UPDATE)).toEqual([{ ...b.cursor(), elements: [winner] }]);
    expect(hub.confirm(b.key, { ...initial, attemptId: 71 }, 3, false)).toBeUndefined();
    expect(b.received(S2C.WHITEBOARD_READY)).toEqual([b.cursor()]);
    hub.update(a.key, board, [{ ...shape, version: 900 }], op);
    expect(a.latest()).toEqual({ ...ack, duplicate: true });
    const stale = { ...op, attemptId: 71 };
    hub.update(b.key, board, [shape], stale);
    expect(b.latest()).toEqual({ ...ack, attemptId: 71, result: "noop" });
    expect(a.received(S2C.WHITEBOARD_UPDATE)).toEqual([]);
    expect(store.elements(board)).toEqual([winner]);
    expect(store.position(board)).toEqual({ epoch: 1, revision: 1 });
  });

  it("never resurrects a cleared board, even on a repeat or a late edit from an existing attempt", () => {
    const { hub, connect, store } = fixture();
    const a = connect(), b = connect(), c = connect();
    a.confirm(); b.confirm(); c.confirm();
    hub.update(a.key, board, [shape], op);
    const clear = { ...op, revision: 1 };
    hub.clear(b.key, board, clear);
    const ack = { ...op, action: "clear", result: "applied", revision: 2, epoch: 2, elements: [] };
    expect(b.latest()).toEqual(ack);
    expect(a.received(S2C.WHITEBOARD_CLEAR)).toEqual([{ ...initial, epoch: 2, revision: 2 }]);
    hub.clear(b.key, board, clear);
    expect(b.latest()).toEqual({ ...ack, duplicate: true });
    hub.update(a.key, board, [shape], op);
    hub.update(c.key, board, [shape], { ...op, revision: 1 });
    for (const p of [a, c]) {
      expect(p.latest()).toMatchObject({ result: "rejected", reason: "cleared", epoch: 2, revision: 2 });
      expect(hub.dependencies(p.room)).toEqual([]);
    }
    expect(store.elements(board)).toEqual([]);
    expect(store.position(board)).toEqual({ epoch: 2, revision: 2 });
    hub.update(b.key, board, [shape], { ...b.cursor(), operationId: 2 });
    expect(store.elements(board)).toEqual([shape]);
    hub.clear(b.key, board, clear);
    expect(b.latest()).toMatchObject({ result: "rejected" });
    expect(store.elements(board)).toEqual([shape]);
  });

  it("requires an old client to re-open after Clear, but allows modern renewals in flight", () => {
    const { hub, connect, store } = fixture();
    const legacy = { room: {}, key: {}, deliver: vi.fn(() => true) };
    const a = connect(), b = connect();
    a.confirm(); b.confirm();
    hub.open(legacy, board);
    hub.clear(a.key, board, op);
    expect(legacy.deliver).toHaveBeenCalledWith(S2C.WHITEBOARD_CLEAR, { board });
    expect(hub.update(legacy.key, board, [shape])).toBe("closed");
    expect(hub.confirm(b.key, { ...initial, renew: true }, 3, true)).toBeUndefined();
    expect(b.received(S2C.WHITEBOARD_READY).at(-1)).toEqual({ ...initial, epoch: 2, revision: 1 });
    expect(store.elements(board)).toEqual([]);
    hub.open(legacy, board);
    expect(hub.update(legacy.key, board, [shape])).toBeUndefined();
    expect(a.received(S2C.WHITEBOARD_UPDATE)).toEqual([{ ...a.cursor(), elements: [shape] }]);
  });

  it.each(["gap", "stale-clear", "old", "future"])("refuses %s without committing", scenario => {
    const { hub, connect, store } = fixture();
    const a = connect(), b = connect();
    a.confirm(); b.confirm();
    hub.update(b.key, board, [shape], op);
    if (scenario === "stale-clear") hub.clear(a.key, board, op);
    if (scenario === "future") hub.update(a.key, board, [shape], { ...op, revision: 3 });
    if (scenario === "gap") hub.update(a.key, board, [shape], { ...op, operationId: 2 });
    if (scenario === "old") {
      hub.update(a.key, board, [shape], op);
      hub.update(a.key, board, [shape], { ...op, operationId: 2 });
      hub.update(a.key, board, [{ ...shape, version: 99 }], op);
    }
    expect(a.latest()).toMatchObject({ result: "rejected", reason: "resync" });
    expect(store.elements(board)).toEqual([shape]);
    expect(hub.update(a.key, board, [shape], op)).toBe("closed");
  });

  it("preflights a canonical reply that would exceed one frame even with a tiny request", () => {
    const { hub, connect, store } = fixture();
    const large = { ...shape, version: 3, text: "t".repeat(130_000) };
    for (const id of ["a", "b"]) store.applyElements(board, [{ ...large, id }]);
    const a = connect();
    a.confirm();
    hub.update(a.key, board, [shape, { ...shape, id: "b" }, { ...shape, id: "new" }],
      { ...op, revision: 2 });
    expect(a.latest()).toMatchObject({ result: "rejected", reason: "size" });
    expect(store.position(board)).toEqual({ epoch: 1, revision: 2 });
    expect(store.elements(board).map(e => e.id)).toEqual(["a", "b"]);
  });
});
