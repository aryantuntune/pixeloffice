import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Server } from "colyseus";
import { Client, type Room } from "colyseus.js";
import { beforeAll, expect, it, vi } from "vitest";
import {
  C2S, ROOM_NAME, S2C, type WhiteboardRejectedS2C, type WhiteboardStateChunkS2C, type WhiteboardUpdateS2C,
} from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { transportLogger } from "../logging/logger";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

it("round-trips browser-shaped edits, refusals and deletes in two real rooms", async () => {
  const http = createServer();
  const game = new Server({
    logger: transportLogger, transport: new WebSocketTransport({ server: http, maxPayload: 5 * 1024 * 1024 }),
    gracefullyShutdown: false, greet: false,
  });
  game.define(ROOM_NAME, OfficeRoom);
  const connected = new Set<Room>();
  const board = "Engineering";
  async function connect(peer?: Room) {
    const client = new Client("ws://127.0.0.1:" + (http.address() as AddressInfo).port);
    const options = { name: "Test", department: "Engineering", avatarId: "ruby" };
    const room = peer ? await client.joinById(peer.roomId, options) : await client.create(ROOM_NAME, options);
    connected.add(room);
    const chunks: WhiteboardStateChunkS2C[] = [], updates: WhiteboardUpdateS2C[] = [], rejected: WhiteboardRejectedS2C[] = [];
    let welcomed = false;
    room.onMessage("*", (type, payload) => {
      if (type === S2C.WELCOME) welcomed = true;
      if (type === S2C.WHITEBOARD_STATE_CHUNK) chunks.push(payload);
      if (type === S2C.WHITEBOARD_UPDATE) updates.push(payload);
      if (type === S2C.WHITEBOARD_REJECTED) rejected.push(payload);
    });
    await vi.waitFor(() => expect(welcomed).toBe(true));
    return { room, chunks, updates, rejected };
  }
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
