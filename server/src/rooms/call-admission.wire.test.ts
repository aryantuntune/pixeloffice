import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Server } from "colyseus";
import { Client, type Room } from "colyseus.js";
import { beforeAll, expect, it } from "vitest";
import { vi } from "vitest";
import { C2S, ROOM_NAME, S2C, type CallStateS2C, type CallOffersS2C, type CallRingS2C, type RoomCallS2C, type WelcomePayload } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { transportLogger } from "../logging/logger";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

interface Peer {
  room: Room;
  operation?: number;
  welcome?: WelcomePayload;
  messages: { kind: string; payload: any }[];
}
const next = (peer: Peer, pageGeneration = 1) => ({
  pageGeneration, operationId: peer.operation = (peer.operation ?? 0) + 1, expected: null,
});
const latest = <T,>(peer: Peer, kind: string): T | undefined =>
  peer.messages.filter(m => m.kind === kind).at(-1)?.payload as T | undefined;
const ring = (peer: Peer, id: string) =>
  peer.messages.filter(m => m.kind === S2C.CALL_RING && m.payload.callId === id).at(-1)!.payload as CallRingS2C;
const proof = ({ callId, kind, offerId, rosterRevision }: CallRingS2C) => ({ callId, kind, offerId, rosterRevision });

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
    expect(a.welcome?.explicitCalls).toBe(true);
    const state = (peer: Peer) => latest<CallStateS2C>(peer, S2C.CALL_STATE);
    const roomCard = (peer: Peer) => latest<RoomCallS2C>(peer, S2C.ROOM_CALL);

    // Existing conversation in the first runtime survives the refused switch.
    actor.room.send(C2S.CALL_INVITE, { ...next(actor), intent: "start", to: prior.room.sessionId, kind: "video" });
    await vi.waitFor(() => expect(state(actor)?.callId).toBeTruthy());
    const oldCallId = state(actor)!.callId;
    await vi.waitFor(() => expect(latest(prior, S2C.CALL_RING)).toBeTruthy());
    prior.room.send(C2S.CALL_ANSWER, { ...next(prior), ...proof(ring(prior, oldCallId)), answer: "accept" });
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

    a.room.send(C2S.CALL_START_ROOM, { ...next(a), floorId: floor.id, kind: "audio", roomName: "Meeting Room A" });
    await vi.waitFor(() => expect(roomCard(a)?.callId).toBeTruthy());
    const target = roomCard(a)!.callId!;
    await vi.waitFor(() => expect(latest(actor, S2C.CALL_RING)).toMatchObject({ callId: target }));
    expect(roomCard(b)?.callId).toBeNull(); expect(roomCard(other)?.callId).toBeNull();
    other.room.send(C2S.CALL_JOIN, { ...next(other), callId: target, kind: "audio", rosterRevision: 1 });
    await vi.waitFor(() => expect(latest(other, S2C.CALL_DECISION)).toMatchObject({ outcome: "rejected" }));
    // A second real call can start in the other office copy of the same area.
    b.room.send(C2S.CALL_START_ROOM, { ...next(b), floorId: floor.id, kind: "video", roomName: "Meeting Room A" });
    await vi.waitFor(() => expect(roomCard(b)?.callId).toBeTruthy());
    const otherId = roomCard(b)!.callId!;
    expect(otherId).not.toBe(target);
    expect(roomCard(b)?.kind).toBe("video");
    expect(roomCard(a)?.kind).toBe("audio");
    expect(rooms.get(b.room.roomId)!["calls"].get(target)).toBeUndefined();
    expect(rooms.get(b.room.roomId)!["calls"].callOf(other.room.sessionId)).toBeUndefined();

    const joinRoom = (peer: Peer, revision = roomCard(peer)?.rosterRevision) => {
      peer.room.send(C2S.CALL_JOIN, { ...next(peer), callId: target, kind: "audio", rosterRevision: revision });
    };
    const [first, second, third] = fillers;
    enter(first);
    enter(second);
    await vi.waitFor(() => expect(roomCard(second)?.callId).toBe(target));
    const beforeJoin = roomCard(second)!.rosterRevision;
    joinRoom(first, beforeJoin);
    await vi.waitFor(() => expect(state(first)?.callId).toBe(target));

    // Both admitted listeners cross floors. The only person left standing
    // here still needs the real audience, separate from the occupant list.
    const runtime = rooms.get(a.room.roomId)!;
    const away = container.layouts.active.building.floors.find(f => f.id !== floor.id)!;
    for (const p of [a, first, actor]) {
      const id = p.room.sessionId;
      runtime["changeFloor"](runtime["clientFor"](id)!, runtime["players"].get(id)!, floor.id,
        away.id, away.spawn.x, away.spawn.y, "down");
    }
    await vi.waitFor(() => {
      expect(roomCard(second)?.occupants.map(p => p.name)).toEqual(["Second join"]);
      expect(roomCard(second)?.participants).toEqual([
        { sessionId: a.room.sessionId, name: "Host" }, { sessionId: first.room.sessionId, name: "First join" },
      ]);
      for (const p of [a, first, actor]) expect(roomCard(p)?.roomName).toBeNull();
    });
    expect(roomCard(other)?.participants).toEqual([{ sessionId: b.room.sessionId, name: "Other host" }]);
    // A confirmed rename follows the admitted participant to this room's
    // audience only. It must not renew an offer or transfer to another runtime.
    const beforeRename = roomCard(second)!;
    const otherBefore = roomCard(other);
    const offerBefore = ring(actor, target);
    const admissionBefore = state(first);
    first.room.send(C2S.UPDATE_PROFILE, { name: "Rowan" });
    await vi.waitFor(() => expect(roomCard(second)?.participants?.[1].name).toBe("Rowan"));
    expect(roomCard(second)).toEqual({
      ...beforeRename, sequence: beforeRename.sequence! + 1,
      participants: [{ sessionId: a.room.sessionId, name: "Host" }, { sessionId: first.room.sessionId, name: "Rowan" }],
    });
    expect(roomCard(other)).toBe(otherBefore);
    expect(state(first)).toBe(admissionBefore);
    expect(ring(actor, target)).toBe(offerBefore);
    expect(state(second)).toBeUndefined();
    joinRoom(second, beforeJoin);
    await vi.waitFor(() => expect(latest(second, S2C.CALL_DECISION)).toMatchObject({ operationId: 1, outcome: "rejected" }));
    expect(state(second)).toBeUndefined();

    // A former occupant cannot use the old card from another physical room.
    const revision = roomCard(second)!.rosterRevision;
    Object.assign(runtime["players"].get(second.room.sessionId)!, floor.anchors["Meeting Room B"][0]);
    runtime["refreshRoom"](second.room.sessionId);
    await vi.waitFor(() => expect(roomCard(second)?.roomName).toBe("Meeting Room B"));
    expect(roomCard(second)?.participants).toBeUndefined();
    joinRoom(second, revision);
    await vi.waitFor(() => expect(latest(second, S2C.CALL_DECISION)).toMatchObject({ operationId: 2, outcome: "rejected" }));
    expect(state(second)).toBeUndefined();

    for (const peer of [second, third]) {
      enter(peer);
      await vi.waitFor(() => expect(roomCard(peer)?.callId).toBe(target));
      joinRoom(peer);
      await vi.waitFor(() => expect(state(peer)?.callId).toBe(target));
    }
    await vi.waitFor(() => expect(roomCard(second)?.participants).toHaveLength(4));
    for (const p of [a, first, actor]) {
      expect(roomCard(p)?.roomName).toBeNull();
      expect(roomCard(p)?.participants).toBeUndefined();
    }
    expect(roomCard(prior)).toBeUndefined();
    expect(state(a)?.participants).toHaveLength(4);
    await vi.waitFor(() => expect(latest(actor, S2C.CALL_ENDED)).toMatchObject({
      callId: target, reason: "cancelled", offerId: ring(actor, target).offerId,
    }));
    actor.room.send(C2S.CALL_ANSWER, {
      ...next(actor), ...proof(ring(actor, target)), answer: "switch",
      expected: { callId: oldCallId, membership: oldMembership, kind: "video" },
    });
    await vi.waitFor(() => {
      expect(actor.messages.some(m => m.kind === S2C.TOAST && m.payload.message === "That call is full.")).toBe(true);
      expect(latest(actor, S2C.CALL_DECISION)).toMatchObject({ operationId: 2, outcome: "rejected" });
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
  "rejects legacy bulk transfer, restores only current offers and requires fresh consent after an audience change (%s)", async order => {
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
        if (typeof kind === "string" && [S2C.CALL_STATE, S2C.CALL_RING, S2C.CALL_ENDED, S2C.CALL_DECISION, S2C.TOAST, S2C.CALL_OFFERS].some(k => k === kind)) {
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
      const current = state(from);
      const member = current?.participants.find(p => p.sessionId === from.room.sessionId);
      const expected = current && member ? { callId: current.callId, kind: current.kind, membership: member.membership } : null;
      from.room.send(C2S.CALL_INVITE, { ...next(from), expected, intent: expected ? "invite" : "start", to: to.room.sessionId, kind });
      await vi.waitFor(() => expect(to.messages.filter(m => m.kind === S2C.CALL_RING)).toHaveLength(priorRings + 1));
      return to.messages.filter(m => m.kind === S2C.CALL_RING).at(-1)!.payload.callId as string;
    };
    const survivor = await invite(a, actor, "audio");
    actor.room.send(C2S.CALL_ANSWER, { ...next(actor), ...proof(ring(actor, survivor)), answer: "accept" });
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
    await vi.waitFor(() => {
      expect(state(a)?.pending).toHaveLength(2);
      expect(state(c)?.pending).toHaveLength(3);
    });
    // Pending recipients see only their own offers and admitted participants.
    for (const peer of [dual, retiredOnly, retained]) {
      expect(state(peer)).toBeUndefined();
      for (const { payload } of peer.messages.filter(m => m.kind === S2C.CALL_RING)) {
        expect(payload.pending).toBeUndefined();
        expect(payload.participants.every((p: any) => p.membership === undefined)).toBe(true);
      }
    }
    const current = { callId: survivor, kind: "audio", membership: prior };
    const target = proof(ring(actor, retired));
    actor.room.send(C2S.CALL_ANSWER, { callId: retired, answer: "merge" });
    await vi.waitFor(() => expect(latest(actor, S2C.TOAST)).toMatchObject({ message: expect.stringContaining("cannot be merged") }));
    actor.room.send(C2S.CALL_ANSWER, { ...next(actor), expected: current, ...target, answer: "merge" });
    await vi.waitFor(() => expect(latest(actor, S2C.CALL_DECISION)).toMatchObject({ operationId: 2, outcome: "rejected" }));
    expect(state(actor)?.participants.map(p => p.sessionId)).toEqual([a, actor].map(p => p.room.sessionId));
    expect(state(c)?.participants).toHaveLength(1);
    for (const p of peers) expect(latest(p, S2C.CALL_ENDED)).toBeUndefined();

    // A status burst must not silence the new page's read or its future rings.
    for (let i = 0; i < 12; i++) retiredOnly.room.send(C2S.SET_STATUS, { state: "AVAILABLE" });
    retiredOnly.room.send(C2S.CALL_OFFERS, { pageGeneration: 2 });
    await vi.waitFor(() => expect(latest(retiredOnly, S2C.CALL_OFFERS)).toMatchObject({
      pageGeneration: 2, offers: [{ ...proof(ring(retiredOnly, retired)), pageGeneration: 2 }],
    }));

    dual.room.send(C2S.CALL_OFFERS, { pageGeneration: 2 });
    await vi.waitFor(() => expect(latest(dual, S2C.CALL_OFFERS)).toMatchObject({
      pageGeneration: 2, offers: expect.arrayContaining([
        expect.objectContaining(proof(ring(dual, survivor))), expect.objectContaining(proof(ring(dual, retired))),
      ]),
    }));
    // A lost reply can be requested again. The server still owns the deadline.
    const snapshot = () => latest<CallOffersS2C>(dual, S2C.CALL_OFFERS)!;
    const firstRead = snapshot();
    dual.room.send(C2S.CALL_OFFERS, { pageGeneration: 2 });
    await vi.waitFor(() => expect(snapshot().sequence).toBeGreaterThan(firstRead.sequence));
    for (const offer of snapshot().offers) {
      const original = firstRead.offers.find(o => o.offerId === offer.offerId)!;
      expect(offer.remainingMs!).toBeLessThanOrEqual(original.remainingMs!);
    }
    const old = proof(ring(dual, survivor));
    retained.room.send(C2S.CALL_ANSWER, { ...next(retained), ...proof(ring(retained, survivor)), answer: "accept" });
    await vi.waitFor(() => expect(ring(dual, survivor).participants).toHaveLength(3));
    expect(ring(dual, survivor).offerId).toBe(old.offerId);
    expect(ring(dual, survivor).rosterRevision!).toBeGreaterThan(old.rosterRevision!);
    dual.room.send(C2S.CALL_ANSWER, { ...next(dual, 2), ...old, answer: "accept" });
    await vi.waitFor(() => expect(latest(dual, S2C.CALL_DECISION)).toMatchObject({ outcome: "rejected" }));
    expect(state(dual)).toBeUndefined();
    const command = { ...next(actor), expected: current, ...target, answer: "switch" };
    actor.room.send(C2S.CALL_ANSWER, command);
    await vi.waitFor(() => {
      expect(state(actor)).toMatchObject({ operationId: 3, callId: retired, kind: "video" });
      expect(ring(dual, retired).participants).toHaveLength(2);
      expect(ring(dual, survivor).participants).toHaveLength(2);
      expect(state(a)?.participants.map(p => p.sessionId)).toEqual([a, retained].map(p => p.room.sessionId));
    });
    const replacement = state(actor)!.participants.find(p => p.sessionId === actor.room.sessionId)!.membership!;
    expect(replacement).not.toBe(prior);
    actor.room.send(C2S.CALL_ANSWER, command);
    await vi.waitFor(() => expect(latest(actor, S2C.CALL_DECISION)).toMatchObject({ operationId: 3, outcome: "rejected" }));
    expect(state(actor)?.participants.at(-1)?.membership).toBe(replacement);

    const dropped = ring(dual, retired);
    await c.room.leave();
    await vi.waitFor(() => expect(latest(dual, S2C.CALL_ENDED)).toMatchObject({
      callId: retired, offerId: dropped.offerId, reason: "cancelled",
    }));
    dual.room.send(C2S.CALL_OFFERS, { pageGeneration: 3 });
    await vi.waitFor(() => expect(latest(dual, S2C.CALL_OFFERS)).toMatchObject({
      pageGeneration: 3, offers: [proof(ring(dual, survivor))],
    }));
    expect(state(dual)).toBeUndefined();
    dual.room.send(C2S.CALL_ANSWER, { ...next(dual, 3), ...proof(ring(dual, survivor)), answer: "accept" });
    await vi.waitFor(() => expect(state(dual)).toMatchObject({ callId: survivor, pageGeneration: 3 }));
    expect(state(dual)?.participants.map(p => p.sessionId)).toEqual([a, retained, dual].map(p => p.room.sessionId));
    expect(state(retiredOnly)).toBeUndefined();
    expect(latest(retiredOnly, S2C.CALL_ENDED)).toMatchObject({ offerId: ring(retiredOnly, retired).offerId });
  } finally {
    await Promise.all(peers.filter(p => p.room.connection.isOpen).map(p => p.room.leave().catch(() => {})));
    await game.gracefullyShutdown(false);
  }
  expect(container.calls.roomDestinations()).toEqual([]);
}, 25_000);
