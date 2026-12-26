import type { Client } from "colyseus";
import { beforeAll, expect, it, vi } from "vitest";
import { S2C, type CallRingS2C, type CallStateS2C } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

const firstAction = { pageGeneration: 1, operationId: 1, expected: null };
function accept(peer: { send: ReturnType<typeof vi.fn> }) {
  const { callId, kind, offerId, rosterRevision } =
    peer.send.mock.calls.filter(([t]) => t === S2C.CALL_RING).at(-1)![1] as CallRingS2C;
  return { ...firstAction, callId, kind, offerId, rosterRevision, answer: "accept" as const };
}

it("returns an exact restored-page decision privately and never relabels an existing seat as new", async () => {
  const room = new OfficeRoom();
  room.setPatchRate(null);
  room.onCreate();
  const peers = ["caller", "answer", "other"].map(sessionId => ({ sessionId, send: vi.fn() }));
  const [a, b, c] = peers;
  const [alice, bob] = peers as unknown as Client[];
  const command = { pageGeneration: 2, operationId: 1, expected: null, intent: "start" as const };
  try {
    vi.spyOn(room, "broadcast").mockImplementation(() => {});
    for (const peer of peers) {
      const client = peer as unknown as Client;
      room.clients.push(client);
      await room.onJoin(client, { name: peer.sessionId, department: "Design", avatarId: "ruby" });
      peer.send.mockClear();
    }
    room.clock.tick();
    for (const peer of peers) peer.send.mockClear();
    room["handleCallInvite"](alice, { ...firstAction, intent: "start", to: "answer", kind: "video" });
    const first = room["calls"].callOf("caller")!;
    const current = { callId: first.id, membership: first.participants.get("caller")! };
    // Caller never observed the first roster, restored and clicked a different action.
    a.send.mockClear();
    c.send.mockClear();
    room["handleCallInvite"](alice, { to: "other", kind: "audio", ...command });
    expect(a.send).toHaveBeenCalledWith(S2C.CALL_DECISION, {
      pageGeneration: 2, operationId: 1, outcome: "stale", current,
    });
    expect(first.invites.has("other")).toBe(false);
    expect(c.send).not.toHaveBeenCalled();
    room["handleCallLeave"](alice, current);
    room["handleCallInvite"](alice, { ...command, operationId: 2, to: "answer", kind: "audio" });
    const next = room["calls"].callOf("caller")!;
    const latest = (peer: typeof a) =>
      peer.send.mock.calls.filter(([type]) => type === S2C.CALL_STATE).at(-1)![1] as CallStateS2C;
    expect(latest(a)).toMatchObject({ pageGeneration: 2, operationId: 2, kind: "audio", callId: next.id });
    expect(b.send.mock.calls.some(([type]) => type === S2C.CALL_STATE)).toBe(false);
    room["handleCallAnswer"](bob, { ...accept(b), pageGeneration: 2 });
    expect(latest(b)).toMatchObject({ pageGeneration: 2, operationId: 1, callId: next.id });
    expect(latest(a).operationId).toBeUndefined();
    const expected = { callId: next.id, membership: next.participants.get("caller")!, kind: next.kind };
    room["handleCallInvite"](alice, { ...command, expected, intent: "invite", operationId: 3, to: "other", kind: "audio" });
    expect(latest(a).operationId).toBeUndefined();
    expect(a.send).toHaveBeenCalledWith(S2C.CALL_DECISION, { pageGeneration: 2, operationId: 3, outcome: "unchanged" });
    expect(c.send.mock.calls.some(([type]) => type === S2C.CALL_DECISION)).toBe(false);
  } finally {
    for (const peer of peers) room.onLeave(peer as unknown as Client);
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
    vi.restoreAllMocks();
  }
});

it("keeps a third party invitation available for an explicit retry after a missed admission", async () => {
  const room = new OfficeRoom();
  room.setPatchRate(null);
  room.onCreate();
  const peers = ["first", "restored", "new"].map(sessionId => ({ sessionId, send: vi.fn() }));
  const [alice, bob, carol] = peers as unknown as Client[];
  const [a, b, c] = peers;
  try {
    vi.spyOn(room, "broadcast").mockImplementation(() => {});
    for (const client of [alice, bob, carol]) {
      room.clients.push(client);
      await room.onJoin(client, { name: client.sessionId, department: "Design", avatarId: "ruby" });
    }
    room.clock.tick();
    for (const peer of peers) peer.send.mockClear();
    room["handleCallInvite"](alice, { ...firstAction, intent: "start", to: "restored", kind: "video" });
    const prior = room["calls"].callOf("first")!;
    room["handleCallAnswer"](bob, accept(b));
    const current = { callId: prior.id, membership: prior.participants.get("restored")! };
    room["handleCallInvite"](carol, { ...firstAction, intent: "start", to: "restored", kind: "audio" });
    const incoming = room["calls"].callOf("new")!;
    const answer = { ...accept(b), pageGeneration: 2 };
    for (const peer of peers) peer.send.mockClear();
    room["handleCallAnswer"](bob, answer);
    expect(b.send).toHaveBeenCalledWith(S2C.CALL_DECISION, {
      outcome: "stale", pageGeneration: 2, operationId: 1, current,
    });
    expect(a.send).not.toHaveBeenCalled();
    expect(c.send).not.toHaveBeenCalled();
    expect(room["calls"].callOf("restored")).toBe(prior);
    room["handleCallLeave"](bob, current);
    expect(room["calls"].callOf("restored")).toBeUndefined();
    expect(incoming.invites.get("restored")?.from).toBe("new");
    expect(incoming.participants.has("restored")).toBe(false);
    room["handleCallAnswer"](bob, { ...answer, operationId: 2 });
    expect(room["calls"].callOf("restored")).toBe(incoming);
    expect(b.send).toHaveBeenCalledWith(S2C.CALL_STATE,
      expect.objectContaining({ callId: incoming.id, pageGeneration: 2, operationId: 2 }));
    expect(incoming.invites.size).toBe(0);
  } finally {
    for (const peer of peers) room.onLeave(peer as unknown as Client);
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
    vi.restoreAllMocks();
  }
});

it("relays only current call admissions and cannot leave a replacement membership", async () => {
  const room = new OfficeRoom();
  room.setPatchRate(null);
  room.onCreate();
  const a = { sessionId: "alice", send: vi.fn() };
  const b = { sessionId: "bob", send: vi.fn() };
  const c = { sessionId: "carol", send: vi.fn() };
  const alice = a as unknown as Client, bob = b as unknown as Client, carol = c as unknown as Client;
  const latest = (who: typeof a) =>
    who.send.mock.calls.filter(([type]) => type === S2C.CALL_STATE).at(-1)![1] as CallStateS2C;
  try {
    vi.spyOn(room, "broadcast").mockImplementation(() => {});
    for (const p of [alice, bob, carol]) {
      room.clients.push(p);
      await room.onJoin(p, { name: p.sessionId, department: "Design", avatarId: "ruby" });
    }
    room.clock.tick();
    room["handleCallInvite"](alice, { ...firstAction, intent: "start", to: "bob", kind: "video", pageGeneration: 2 });
    const { callId } = latest(a);
    expect(latest(a).pageGeneration).toBe(2);
    expect(b.send.mock.calls.some(([type]) => type === S2C.CALL_STATE)).toBe(false);
    room["handleCallAnswer"](bob, { ...accept(b), pageGeneration: 7 });
    expect(latest(a).pageGeneration).toBeUndefined();
    expect(latest(b).pageGeneration).toBe(7);
    room["handleCallInvite"](alice, { to: "carol", kind: "video", pageGeneration: -3 });
    expect(c.send.mock.calls.some(([type]) => type === S2C.CALL_RING)).toBe(false);
    const expected = { callId, kind: "video" as const, membership: latest(a).participants[0].membership! };
    room["handleCallInvite"](alice, { to: "carol", kind: "video", pageGeneration: 2, operationId: 2, expected, intent: "invite" });
    expect(latest(a).pageGeneration).toBeUndefined();
    expect(latest(b).pageGeneration).toBeUndefined();
    const pair = latest(b);
    const fromMembership = pair.participants.find(p => p.sessionId === "alice")!.membership;
    const toMembership = pair.participants.find(p => p.sessionId === "bob")!.membership;
    expect(fromMembership).toBeTruthy();
    expect(toMembership).toBeTruthy();
    const data = { candidate: { candidate: "fixture" } };
    const packet = { to: "bob", callId, fromMembership, toMembership, data };
    b.send.mockClear();
    room["handleRtcSignal"](carol, packet); // pending only
    room["handleRtcSignal"](alice, { ...packet, callId: "obsolete" });
    room["handleRtcSignal"]({ ...a } as unknown as Client, packet);
    expect(b.send).not.toHaveBeenCalled();
    room["handleRtcSignal"](alice, packet);
    expect(b.send).toHaveBeenCalledOnce();
    expect(b.send).toHaveBeenCalledWith(S2C.RTC_SIGNAL, {
      from: "alice", callId, fromMembership, toMembership, data,
    });
    room["handleCallAnswer"](carol, accept(c));
    room["handleCallLeave"](bob, { callId, membership: toMembership });
    const end = b.send.mock.calls.find(([type]) => type === S2C.CALL_ENDED)![1];
    expect(end.membership).toBe(toMembership);
    expect(end.sequence).toBeGreaterThan(pair.sequence!);
    room["handleCallInvite"](alice, { to: "bob", kind: "video", pageGeneration: 2, operationId: 3, expected, intent: "invite" });
    room["handleCallAnswer"](bob, { ...accept(b), pageGeneration: 7, operationId: 2 });
    const next = latest(b);
    const current = next.participants.find(p => p.sessionId === "bob")!.membership;
    expect(next.sequence).toBeGreaterThan(end.sequence);
    expect(current).not.toBe(toMembership);
    b.send.mockClear();
    room["handleRtcSignal"](alice, packet);
    room["handleCallLeave"](bob, { callId, membership: toMembership });
    expect(b.send).not.toHaveBeenCalled();
    expect(room["calls"].callOf("bob")?.id).toBe(callId);
    room["handleRtcSignal"](alice, { to: "bob", data });
    expect(b.send).toHaveBeenCalledWith(S2C.RTC_SIGNAL, {
      from: "alice", callId, fromMembership, toMembership: current, data,
    });
    vi.spyOn(room["actionBuckets"].get("bob")!, "tryRemove").mockReturnValue(false);
    room["handleCallLeave"](bob, { callId, membership: current });
    room["handleCallLeave"](bob, { callId, membership: current });
    expect(room["calls"].callOf("bob")).toBeUndefined();
    expect(b.send.mock.calls.filter(([t]) => t === S2C.CALL_ENDED)).toHaveLength(1);
  } finally {
    for (const client of [alice, bob, carol]) room.onLeave(client);
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
    vi.restoreAllMocks();
  }
});
