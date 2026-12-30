import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Server } from "colyseus";
import { Client, type Room } from "colyseus.js";
import { beforeAll, expect, it, vi } from "vitest";
import {
  C2S, ROOM_NAME, S2C, type WhiteboardAckS2C, type WhiteboardReadyS2C, type WhiteboardClearS2C,
  type WhiteboardRejectedS2C, type WhiteboardStateChunkS2C, type WhiteboardUpdateS2C,
} from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { transportLogger } from "../logging/logger";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

function fixture() {
  const http = createServer();
  const game = new Server({
    logger: transportLogger, transport: new WebSocketTransport({ server: http, maxPayload: 5 * 1024 * 1024 }),
    gracefullyShutdown: false, greet: false,
  });
  game.define(ROOM_NAME, OfficeRoom);
  const connected = new Set<Room>();
  async function connect(peer?: Room) {
    const client = new Client("ws://127.0.0.1:" + (http.address() as AddressInfo).port);
    const options = { name: "Test", department: "Engineering", avatarId: "ruby" };
    const room = peer ? await client.joinById(peer.roomId, options) : await client.create(ROOM_NAME, options);
    connected.add(room);
    const chunks: WhiteboardStateChunkS2C[] = [], updates: WhiteboardUpdateS2C[] = [], rejected: WhiteboardRejectedS2C[] = [];
    const ready: WhiteboardReadyS2C[] = [], acks: WhiteboardAckS2C[] = [], clears: WhiteboardClearS2C[] = [];
    let welcomed = false;
    room.onMessage("*", (type, payload) => {
      if (type === S2C.WELCOME) welcomed = true;
      if (type === S2C.WHITEBOARD_READY) ready.push(payload);
      if (type === S2C.WHITEBOARD_ACK) acks.push(payload);
      if (type === S2C.WHITEBOARD_CLEAR) clears.push(payload);
      if (type === S2C.WHITEBOARD_STATE_CHUNK) chunks.push(payload);
      if (type === S2C.WHITEBOARD_UPDATE) updates.push(payload);
      if (type === S2C.WHITEBOARD_REJECTED) rejected.push(payload);
    });
    await vi.waitFor(() => expect(welcomed).toBe(true));
    return { room, chunks, updates, rejected, ready, acks, clears };
  }
  return { game, connect, connected };
}

it("round-trips browser-shaped edits, refusals and deletes in two real rooms", async () => {
  const { game, connect, connected } = fixture();
  const board = "Engineering";
  try {
    await game.listen(0, "127.0.0.1");
    const a = await connect(), b = await connect(a.room), c = await connect();
    expect(a.room.roomId).not.toBe(c.room.roomId);
    for (const member of [a, b, c]) member.room.send(C2S.WHITEBOARD_OPEN, { board });
    await vi.waitFor(() => {
      for (const member of [a, b, c]) expect(member.chunks).toEqual([{ board, elements: [], totalChunks: 1, chunkIndex: 0 }]);
    });
    const element = { id: "draw", type: "freedraw", version: 8, versionNonce: 507, updated: 1_791_222_222_111,
      points: [[0, 3.25], [-22, 1.125]], customData: { label: "朝 ☀" }, isDeleted: false };
    a.room.send(C2S.WHITEBOARD_UPDATE, { board, elements: [element] });
    await vi.waitFor(() => {
      for (const member of [b, c]) expect(member.updates).toEqual([{ board, elements: [element] }]);
    });
    expect(a.updates).toEqual([]);
    const changed = { ...element, versionNonce: 508 };
    b.room.send(C2S.WHITEBOARD_UPDATE, { board, elements: [changed, { id: "broken", version: -1 }] });
    await vi.waitFor(() => expect(b.rejected).toEqual([{ action: "update", board, reason: "invalid" }]));
    expect(container.whiteboard.elements(board)).toEqual([element]);
    c.room.send(C2S.WHITEBOARD_UPDATE, { board, elements: [changed] });
    await vi.waitFor(() => expect(a.updates).toEqual([{ board, elements: [changed] }]));
    b.room.send(C2S.WHITEBOARD_UPDATE, { board, elements: [{ ...element, version: 9, isDeleted: true }] });
    b.room.send(C2S.WHITEBOARD_CLOSE, { board });
    const tombstone = { id: "draw", version: 9, versionNonce: 507, isDeleted: true };
    await vi.waitFor(() => expect(a.updates[1]?.elements).toEqual([tombstone]));
    await c.room.leave();
    connected.delete(c.room);
    b.room.send(C2S.WHITEBOARD_OPEN, { board });
    await vi.waitFor(() => expect(b.chunks[1]?.elements).toEqual([tombstone]));
    b.room.send(C2S.WHITEBOARD_CLOSE, { board });
    b.room.send(C2S.WHITEBOARD_UPDATE, { board, elements: [changed] });
    await vi.waitFor(() => expect(b.rejected[1]?.reason).toBe("closed"));
  } finally {
    await Promise.all([...connected].map(room => room.leave()));
    await game.gracefullyShutdown(false);
    container.whiteboard.clear(board);
  }
}, 15_000);

it("confirms both rooms, returns canonical receipts and fences delayed edits across Clear and reopen", async () => {
  const { game, connect, connected } = fixture();
  const board = "Design";
  try {
    await game.listen(0, "127.0.0.1");
    const a = await connect(), b = await connect(), observer = await connect(a.room);
    expect(a.room.roomId).not.toBe(b.room.roomId);
    const start = { board, ...container.whiteboard.position(board) };
    const east = { ...start, attemptId: 5 }, west = { ...start, attemptId: 12 };
    for (const [peer, request] of [[a, east], [b, west]] as const) {
      peer.room.send(C2S.WHITEBOARD_OPEN, { board, attemptId: request.attemptId });
      await vi.waitFor(() => expect(peer.chunks).toEqual([
        { ...request, totalChunks: 1, chunkIndex: 0, elements: [] },
      ]));
      peer.room.send(C2S.WHITEBOARD_CONFIRM, request);
      await vi.waitFor(() => expect(peer.ready).toEqual([request]));
    }

    const shape = { id: "line", version: 8, versionNonce: 400, updated: 1_791_222_222_111,
      points: [[-1.125, 4], [51, 72.3]], text: "朝 ☀" };
    const edit = { ...east, operationId: 1, elements: [shape] };
    a.room.send(C2S.WHITEBOARD_UPDATE, edit);
    a.room.send(C2S.WHITEBOARD_UPDATE, edit);
    const v1 = start.revision + 1;
    await vi.waitFor(() => {
      expect(a.acks).toHaveLength(2);
      expect(b.updates).toEqual([{ ...west, revision: v1, elements: [shape] }]);
    });
    const applied = { ...edit, result: "applied", action: "update", revision: v1 };
    expect(a.acks).toEqual([applied, { ...applied, duplicate: true }]);
    b.room.send(C2S.WHITEBOARD_UPDATE, { ...west, operationId: 1, elements: [{ ...shape, versionNonce: 20 }] });
    await vi.waitFor(() => expect(b.acks[0]).toEqual({
      ...applied, result: "noop", attemptId: west.attemptId,
    }));
    b.room.send(C2S.WHITEBOARD_CLEAR, { ...west, operationId: 2, revision: v1 });
    const cleared = { epoch: start.epoch + 1, revision: v1 + 1 };
    await vi.waitFor(() => {
      expect(a.clears).toEqual([{ ...east, ...cleared }]);
      expect(b.acks[1]).toMatchObject({ ...cleared, action: "clear", result: "applied" });
    });
    // A delayed batch from the still-live attempt predates the Clear.
    a.room.send(C2S.WHITEBOARD_UPDATE, { ...edit, revision: v1, operationId: 2 });
    await vi.waitFor(() => expect(a.acks[2]).toMatchObject({ ...cleared, result: "rejected", reason: "cleared" }));
    expect(container.whiteboard.elements(board)).toEqual([]);

    const reopened = { board, ...cleared, attemptId: 6 };
    a.room.send(C2S.WHITEBOARD_OPEN, { board, attemptId: reopened.attemptId });
    await vi.waitFor(() => expect(a.chunks[1]).toMatchObject({ ...reopened, elements: [] }));
    a.room.send(C2S.WHITEBOARD_CLOSE, { board, attemptId: east.attemptId });
    a.room.send(C2S.WHITEBOARD_CONFIRM, reopened);
    await vi.waitFor(() => expect(a.ready[1]).toEqual(reopened));
    a.room.send(C2S.WHITEBOARD_UPDATE, { ...reopened, operationId: 1, elements: [shape] });
    await vi.waitFor(() => expect(b.updates[1]).toEqual({
      ...west, ...cleared, revision: v1 + 2, elements: [shape],
    }));
    const mixed = { ...reopened, operationId: 2, revision: v1 + 2 };
    a.room.send(C2S.WHITEBOARD_UPDATE, { ...mixed, elements: [
      { ...shape, version: 9 }, { type: "image", id: "old-client", fileId: "unavailable", version: 1 },
    ] });
    await vi.waitFor(() => expect(a.acks.at(-1)).toEqual({
      ...mixed, action: "update", result: "rejected", reason: "invalid",
    }));
    expect(container.whiteboard.elements(board)).toEqual([shape]);
    expect(observer.updates).toEqual([]);
    expect(observer.clears).toEqual([]);
    expect(observer.acks).toEqual([]);
    expect(b.updates).toHaveLength(2);
  } finally {
    await Promise.all([...connected].map(room => room.leave()));
    await game.gracefullyShutdown(false);
    container.whiteboard.clear(board);
  }
}, 15_000);
