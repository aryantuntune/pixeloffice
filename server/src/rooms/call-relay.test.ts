import type { Client } from "colyseus";
import { beforeAll, expect, it, vi } from "vitest";
import { S2C, type CallStateS2C } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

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
    room["handleCallInvite"](alice, { to: "bob", kind: "video", pageGeneration: 2 });
    const { callId } = latest(a);
    expect(latest(a).pageGeneration).toBe(2);
    expect(latest(b).pageGeneration).toBeUndefined();
    room["handleCallAnswer"](bob, { callId, answer: "accept", pageGeneration: 7 });
    expect(latest(a).pageGeneration).toBeUndefined();
    expect(latest(b).pageGeneration).toBe(7);
    room["handleCallInvite"](alice, { to: "carol", kind: "video", pageGeneration: -3 });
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
    room["handleCallAnswer"](carol, { callId, answer: "accept" });
    room["handleCallLeave"](bob, { callId, membership: toMembership });
    const end = b.send.mock.calls.find(([type]) => type === S2C.CALL_ENDED)![1];
    expect(end.membership).toBe(toMembership);
    expect(end.sequence).toBeGreaterThan(pair.sequence!);
    room["handleCallInvite"](alice, { to: "bob", kind: "audio" });
    room["handleCallAnswer"](bob, { callId, answer: "accept" });
    const next = latest(b);
    const current = next.participants.find(p => p.sessionId === "bob")!.membership;
    expect(next.sequence).toBeGreaterThan(end.sequence);
    expect(current).not.toBe(toMembership);
    b.send.mockClear();
    room["handleRtcSignal"](alice, packet);
    room["handleCallLeave"](bob, { callId, membership: toMembership });
    expect(b.send).not.toHaveBeenCalled();
    expect(container.calls.callOf("bob")?.id).toBe(callId);
    room["handleRtcSignal"](alice, { to: "bob", data });
    expect(b.send).toHaveBeenCalledWith(S2C.RTC_SIGNAL, {
      from: "alice", callId, fromMembership, toMembership: current, data,
    });
    vi.spyOn(room["actionBuckets"].get("bob")!, "tryRemove").mockReturnValue(false);
    room["handleCallLeave"](bob, { callId, membership: current });
    room["handleCallLeave"](bob, { callId, membership: current });
    expect(container.calls.callOf("bob")).toBeUndefined();
    expect(b.send.mock.calls.filter(([t]) => t === S2C.CALL_ENDED)).toHaveLength(1);
  } finally {
    for (const client of [alice, bob, carol]) room.onLeave(client);
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
    vi.restoreAllMocks();
  }
});
