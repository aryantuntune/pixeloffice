import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Server } from "colyseus";
import { Client, type Room } from "colyseus.js";
import { beforeAll, expect, it } from "vitest";
import { vi } from "vitest";
import { C2S, ROOM_NAME, S2C, type CallStateS2C, type RoomCallS2C, type WelcomePayload } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { transportLogger } from "../logging/logger";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

interface Peer {
  room: Room;
  welcome?: WelcomePayload;
  messages: { kind: string; payload: any }[];
}
it("isolates the same physical room in two actual WebSocket runtimes, and refuses a full late switch without losing the prior seat", async () => {
  const http = createServer();
  const game = new Server({
    logger: transportLogger, transport: new WebSocketTransport({ server: http }),
    gracefullyShutdown: false, greet: false,
  });
  const rooms = new Map<string, OfficeRoom>();
  class TrackedRoom extends OfficeRoom {
    override onCreate() { super.onCreate(); rooms.set(this.roomId, this); }
    override onDispose() { rooms.delete(this.roomId); super.onDispose(); }
  }
  game.define(ROOM_NAME, TrackedRoom);
  const peers: Peer[] = [];
  try {
    await game.listen(0, "127.0.0.1");
    const host = "ws://127.0.0.1:" + (http.address() as AddressInfo).port;
    async function connect(name: string, join?: string) {
      const client = new Client(host), options = { name, department: "Engineering", avatarId: "ruby" };
      const room = join ? await client.joinById(join, options) : await client.create(ROOM_NAME, options);
      const peer: Peer = { room, messages: [] };
      peers.push(peer);
      room.onMessage("*", (kind, payload) => {
        if (kind === S2C.WELCOME) peer.welcome = payload;
        if (typeof kind === "string" && [
          S2C.CALL_STATE, S2C.CALL_RING, S2C.ROOM_CALL, S2C.CALL_ENDED, S2C.CALL_DECISION, S2C.TOAST,
        ].some(k => k === kind)) peer.messages.push({ kind, payload });
      });
      await vi.waitFor(() => expect(peer.welcome?.self.sessionId).toBe(room.sessionId));
      return peer;
    }
    const a = await connect("Host"), actor = await connect("Pending", a.room.roomId),
      prior = await connect("Prior peer", a.room.roomId);
    const fillers = await Promise.all(["First join", "Second join", "Third join"].map(name => connect(name, a.room.roomId)));
    const b = await connect("Other host"), other = await connect("Other peer", b.room.roomId);
    expect(a.room.roomId).not.toBe(b.room.roomId);
    const latest = <T,>(peer: Peer, kind: string): T | undefined =>
      peer.messages.filter(m => m.kind === kind).at(-1)?.payload as T | undefined;
    const state = (peer: Peer) => latest<CallStateS2C>(peer, S2C.CALL_STATE);
    const roomCard = (peer: Peer) => latest<RoomCallS2C>(peer, S2C.ROOM_CALL);

    // Existing conversation in the first runtime survives the refused switch.
    actor.room.send(C2S.CALL_INVITE, { to: prior.room.sessionId, kind: "video" });
    await vi.waitFor(() => expect(state(actor)?.callId).toBeTruthy());
    const oldCallId = state(actor)!.callId;
    prior.room.send(C2S.CALL_ANSWER, { callId: oldCallId, answer: "accept" });
    await vi.waitFor(() => expect(state(actor)?.participants).toHaveLength(2));
    const oldMembership = state(actor)!.participants.find(p => p.sessionId === actor.room.sessionId)!.membership!;

    // Put the fixture sockets in the same real layout area in both runtime
    // copies. No user traffic, actual media, external provider or device.
    const floor = container.layouts.active.building.floors.find(f => f.anchors["Meeting Room A"])!;
    const anchor = floor.anchors["Meeting Room A"][0];
    const enter = (peer: Peer) => {
      const room = rooms.get(peer.room.roomId)!;
      Object.assign(room["players"].get(peer.room.sessionId)!, anchor, { floorId: floor.id });
      room["refreshRoom"](peer.room.sessionId);
    };
    for (const peer of [a,actor,b,other]) enter(peer);
    await vi.waitFor(() => {
      for (const peer of [a,actor,b,other]) expect(roomCard(peer)?.roomName).toBe("Meeting Room A");
    });

    a.room.send(C2S.CALL_START_ROOM, { kind: "audio", roomName: "Meeting Room A" });
    await vi.waitFor(() => expect(roomCard(a)?.callId).toBeTruthy());
    const target = roomCard(a)!.callId!;
    await vi.waitFor(() => expect(latest(actor, S2C.CALL_RING)).toMatchObject({ callId: target }));
    expect(roomCard(b)?.callId).toBeNull(); expect(roomCard(other)?.callId).toBeNull();
    other.room.send(C2S.CALL_JOIN, { callId: target });
    // A second real call can start in the other office copy of the same area.
    b.room.send(C2S.CALL_START_ROOM, { kind: "video", roomName: "Meeting Room A" });
    await vi.waitFor(() => expect(roomCard(b)?.callId).toBeTruthy());
    const otherId = roomCard(b)!.callId!;
    expect(otherId).not.toBe(target);
    expect(roomCard(b)?.kind).toBe("video");
    expect(roomCard(a)?.kind).toBe("audio");
    expect(rooms.get(b.room.roomId)!["calls"].get(target)).toBeUndefined();
    expect(rooms.get(b.room.roomId)!["calls"].callOf(other.room.sessionId)).toBeUndefined();

    // Other eligible occupants join the first room after the original invite.
    for (const peer of fillers) {
      enter(peer);
      await vi.waitFor(() => expect(roomCard(peer)?.callId).toBe(target));
      peer.room.send(C2S.CALL_JOIN, { callId: target });
      await vi.waitFor(() => expect(state(peer)?.callId).toBe(target));
    }
    expect(state(a)?.participants).toHaveLength(4);
    actor.messages.length = 0;
    actor.room.send(C2S.CALL_ANSWER, {
      callId: target, answer: "switch", pageGeneration: 1, operationId: 1,
      expected: { callId: oldCallId, membership: oldMembership, kind: "video" },
    });
    await vi.waitFor(() => {
      expect(actor.messages.some(m => m.kind === S2C.TOAST && m.payload.message === "That call is full.")).toBe(true);
      expect(latest(actor, S2C.CALL_DECISION)).toMatchObject({ operationId: 1, outcome: "rejected" });
    });
    expect(actor.messages.some(m => m.kind === S2C.CALL_ENDED && m.payload.callId === oldCallId)).toBe(false);
    const firstAuthority = rooms.get(a.room.roomId)!["calls"];
    expect(firstAuthority.callOf(actor.room.sessionId)?.id).toBe(oldCallId);
    expect(firstAuthority.callOf(actor.room.sessionId)?.participants.get(actor.room.sessionId)).toBe(oldMembership);
    expect(firstAuthority.get(target)?.participants.size).toBe(4);
    expect(firstAuthority.get(target)?.invites.has(actor.room.sessionId)).toBe(false);
    expect(container.calls.roomDestinations()).toEqual([
      { floorId: floor.id, areaName: "Meeting Room A" }, { floorId: floor.id, areaName: "Meeting Room A" },
    ]);

    // Dispose either runtime without clearing the other's room-call authority.
    await rooms.get(a.room.roomId)!.disconnect();
    await vi.waitFor(() => expect(container.calls.roomDestinations()).toEqual([
      { floorId: floor.id, areaName: "Meeting Room A" },
    ]));
    expect(rooms.get(b.room.roomId)!["calls"].get(otherId)?.kind).toBe("video");
  } finally {
    await Promise.all(peers.map(p => p.room.leave().catch(() => {})));
    await game.gracefullyShutdown(false);
  }
  expect(container.calls.roomDestinations()).toEqual([]);
}, 25_000);

it.each(["source-first", "survivor-first"] as const)(
  "retires actual pending merge offers by exact old ID, preserving only valid survivor offers (%s)", async order => {
  const http = createServer();
  const game = new Server({
    logger: transportLogger, transport: new WebSocketTransport({ server: http }),
    gracefullyShutdown: false, greet: false,
  });
  game.define(ROOM_NAME, OfficeRoom);
  const peers: Peer[] = [];
  try {
    await game.listen(0, "127.0.0.1");
    const host = "ws://127.0.0.1:" + (http.address() as AddressInfo).port;
    async function connect(name: string, join?: string) {
      const client = new Client(host), options = { name, department: "Engineering", avatarId: "ruby" };
      const room = join ? await client.joinById(join, options) : await client.create(ROOM_NAME, options);
      const peer: Peer = { room, messages: [] };
      peers.push(peer);
      room.onMessage("*", (kind, payload) => {
        if (kind === S2C.WELCOME) peer.welcome = payload;
        if (typeof kind === "string" && [S2C.CALL_STATE, S2C.CALL_RING, S2C.CALL_ENDED, S2C.CALL_DECISION].some(k => k === kind)) {
          peer.messages.push({ kind, payload });
        }
      });
      await vi.waitFor(() => expect(peer.welcome?.self.sessionId).toBe(room.sessionId));
      return peer;
    }
    const a = await connect("Survivor sponsor"), actor = await connect("Merge actor", a.room.roomId),
      c = await connect("Retiring sponsor", a.room.roomId), retiredOnly = await connect("Old offer", a.room.roomId),
      dual = await connect("Dual offer", a.room.roomId), retained = await connect("Survivor offer", a.room.roomId);
    const state = (peer: Peer) => peer.messages.filter(m => m.kind === S2C.CALL_STATE).at(-1)?.payload as CallStateS2C | undefined;
    const invite = async (from: Peer, to: Peer, kind: "audio" | "video") => {
      const priorRings = to.messages.filter(m => m.kind === S2C.CALL_RING).length;
      from.room.send(C2S.CALL_INVITE, { to: to.room.sessionId, kind });
      await vi.waitFor(() => expect(to.messages.filter(m => m.kind === S2C.CALL_RING)).toHaveLength(priorRings + 1));
      return to.messages.filter(m => m.kind === S2C.CALL_RING).at(-1)!.payload.callId as string;
    };
    const survivor = await invite(a, actor, "audio");
    actor.room.send(C2S.CALL_ANSWER, { callId: survivor, answer: "accept" });
    await vi.waitFor(() => expect(state(actor)?.participants).toHaveLength(2));
    const prior = state(actor)!.participants.find(p => p.sessionId === actor.room.sessionId)!.membership!;
    const retired = await invite(c, actor, "video");
    expect(retired).not.toBe(survivor);
    if (order === "source-first") {
      expect(await invite(c, dual, "video")).toBe(retired);
      expect(await invite(a, dual, "audio")).toBe(survivor);
    } else {
      expect(await invite(a, dual, "audio")).toBe(survivor);
      expect(await invite(c, dual, "video")).toBe(retired);
    }
    expect(await invite(c, retiredOnly, "video")).toBe(retired);
    expect(await invite(a, retained, "audio")).toBe(survivor);
    // Wait for the previous roster update too, so no in-flight old UI state can
    // be mistaken for a roster delivered after merger.
    await vi.waitFor(() => {
      expect(state(retiredOnly)?.pending).toHaveLength(3);
      expect(state(retained)?.pending).toHaveLength(2);
      for (const peer of [actor,dual]) {
        expect(peer.messages.some(m => m.kind === S2C.CALL_STATE && m.payload.callId === survivor && m.payload.pending.length === 2)).toBe(true);
        expect(peer.messages.some(m => m.kind === S2C.CALL_STATE && m.payload.callId === retired && m.payload.pending.length === 3)).toBe(true);
      }
    });
    for (const peer of [actor,c,retiredOnly,dual,retained]) peer.messages.length = 0;
    actor.room.send(C2S.CALL_ANSWER, {
      callId: retired, answer: "merge", pageGeneration: 1, operationId: 1,
      expected: { callId: survivor, kind: "audio", membership: prior },
    });
    const cancelled = (peer: Peer) => peer.messages.filter(m => m.kind === S2C.CALL_ENDED)
      .map(m => ({ callId: m.payload.callId, reason: m.payload.reason }));
    await vi.waitFor(() => {
      expect(state(actor)?.participants.map(p => p.sessionId)).toEqual([a,actor,c].map(p => p.room.sessionId));
      expect(state(c)?.callId).toBe(survivor);
      expect(state(retained)?.pending.map(p => p.sessionId)).toEqual([retained.room.sessionId]);
      expect(cancelled(retiredOnly)).toEqual([{ callId: retired, reason: "cancelled" }]);
      expect(cancelled(dual)).toEqual([{ callId: retired, reason: "cancelled" }, { callId: survivor, reason: "cancelled" }]);
      expect(actor.messages.some(m => m.kind === S2C.CALL_DECISION && m.payload.outcome === "unchanged")).toBe(true);
    });
    expect(state(actor)?.participants.find(p => p.sessionId === actor.room.sessionId)?.membership).toBe(prior);
    for (const peer of [retiredOnly,dual]) {
      expect(peer.messages.some(m => m.kind === S2C.CALL_RING || m.kind === S2C.CALL_STATE)).toBe(false);
    }
    // Neither old-ID nor survivor-ID stale answers can join the expanded
    // audience without a separate invitation. The valid original offer can.
    retiredOnly.room.send(C2S.CALL_ANSWER, { callId: retired, answer: "accept" });
    dual.room.send(C2S.CALL_ANSWER, { callId: survivor, answer: "accept" });
    retained.room.send(C2S.CALL_ANSWER, { callId: survivor, answer: "accept" });
    await vi.waitFor(() => expect(state(actor)?.participants.map(p => p.sessionId)).toEqual([a,actor,c,retained].map(p => p.room.sessionId)));
    expect(state(actor)?.pending).toEqual([]);
    expect(state(retiredOnly)).toBeUndefined(); expect(state(dual)).toBeUndefined();
  } finally {
    await Promise.all(peers.map(p => p.room.leave().catch(() => {})));
    await game.gracefullyShutdown(false);
  }
  expect(container.calls.roomDestinations()).toEqual([]);
}, 25_000);
