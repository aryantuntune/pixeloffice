import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallStateS2C, RoomCallS2C } from "@pixeloffice/shared";
import { CallSession } from "./call-session";
import type { CallOffer } from "./call-offers";

function setup(explicitCalls = true) {
  const manager = {
    join: vi.fn(), leave: vi.fn(), setPeers: vi.fn(), handleSignal: vi.fn(),
    wantsMic: () => true, wantsCamera: () => false,
  };
  const events = {
    selfId: () => "me", explicitCalls,
    sendInvite: vi.fn(), sendAnswer: vi.fn(), sendLeave: vi.fn(), sendStart: vi.fn(), sendJoin: vi.fn(),
    changed: vi.fn(), requestOffers: vi.fn(), notify: vi.fn(), choices: vi.fn(), notice: vi.fn(),
  };
  const session = new CallSession(manager, events);
  const start = () => session.invite("other", "video", session.snapshot());
  const choices = () => events.choices.mock.calls.at(-1)?.[0] as CallOffer[];
  return { manager, events, session, start, choices };
}

function state(sequence: number, membership: string, operationId = 1, pageGeneration = 1, callId = "room"): CallStateS2C {
  return {
    callId, sequence, kind: "video", pending: [], pageGeneration, operationId,
    participants: [{ sessionId: "me", name: "Me", membership }, { sessionId: "other", name: "Other" }],
  };
}

function ring(sequence: number, callId = "target", offerId = "offer"): CallOffer {
  return { callId, sequence, offerId, rosterRevision: 1, kind: "video", remainingMs: 60_000,
    from: "friend", fromName: "Friend", participants: [{ sessionId: "friend", name: "Friend" }] };
}

describe("admitted calls", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("observes only this caller's live kinds without publishing a new seat or copying the audience", () => {
    const { session, events, manager } = setup();
    const snapshot = session.snapshot();
    const update = vi.fn();
    session.ring({ ...ring(1), kind: "audio", remainingMs: 1000 });
    const watch = session.watchIncoming("friend", update);
    expect(watch.kinds).toBe("audio");
    session.ring({ ...ring(2, "second", "other"), from: "same-name", fromName: "Friend" });
    session.ring({ ...ring(3), kind: "audio", rosterRevision: 2, remainingMs: 1000 });
    expect(update).not.toHaveBeenCalled();
    session.ring(ring(4, "third", "group"));
    expect(watch.kinds).toBe("both");
    vi.advanceTimersByTime(1000);
    expect(watch.kinds).toBe("video");
    session.ended({ sequence: 5, callId: "third", offerId: "group", reason: "cancelled" });
    expect(watch.kinds).toBeUndefined();
    expect(update).toHaveBeenCalledTimes(3);
    expect(session.snapshot()).toBe(snapshot);
    watch.destroy();
    session.ring(ring(6));
    expect(update).toHaveBeenCalledTimes(3);
    expect(events.sendInvite).not.toHaveBeenCalled();
    expect(events.sendAnswer).not.toHaveBeenCalled();
    expect(manager.join).not.toHaveBeenCalled();
  });

  it("drops replaced callers, follows restored choices and clears a subscription at teardown", () => {
    const { session, events } = setup();
    const update = vi.fn();
    const watch = session.watchIncoming("friend", update);
    session.ring(ring(1));
    expect(watch.kinds).toBe("video");
    session.ring({ ...ring(2, "target", "new"), from: "different" });
    expect(watch.kinds).toBeUndefined();
    session.ring(ring(3, "third", "restored"));
    session.suspend();
    expect(watch.kinds).toBeUndefined();
    session.restore();
    session.ring(ring(4));
    expect(watch.kinds).toBeUndefined();
    session.reconcile({ sequence: 5, pageGeneration: 2, offers: [ring(4)] });
    expect(watch.kinds).toBe("video");
    session.destroy();
    expect(watch.kinds).toBeUndefined();
    expect(update).toHaveBeenCalledTimes(6);
    expect(events.sendAnswer).not.toHaveBeenCalled();
  });

  it("fails closed with an old server, absent stamps and unsolicited first-page states", () => {
    const old = setup(false);
    expect(old.start()).toBe(false);
    old.session.state(state(1, "legacy"));
    old.session.ring(ring(2));
    expect(old.manager.join).not.toHaveBeenCalled();
    expect(old.events.sendLeave).not.toHaveBeenCalled();
    expect(old.events.notify).not.toHaveBeenCalled();
    const { session, manager, events } = setup();
    session.state({ ...state(1, "one"), sequence: undefined });
    session.state(state(2, "unsolicited"));
    expect(events.sendLeave).toHaveBeenCalledWith({ callId: "room", membership: "unsolicited" });
    expect(manager.join).not.toHaveBeenCalled();
  });

  it("serializes from the first page and starts capture only for the one requested operation and kind", () => {
    const { session, start, manager, events } = setup();
    expect(start()).toBe(true);
    expect(start()).toBe(false);
    expect(events.sendInvite).toHaveBeenCalledWith({
      to: "other", kind: "video", intent: "start", pageGeneration: 1, operationId: 1, expected: null,
    });
    session.decision({ pageGeneration: 1, operationId: 2, outcome: "rejected" });
    expect(session.snapshot().waiting).toBe(true);
    session.state(state(1, "other", 2));
    session.state({ ...state(2, "wrong-kind"), kind: "audio" });
    expect(manager.join).not.toHaveBeenCalled();
    expect(events.sendLeave).toHaveBeenCalledTimes(2);
    session.state(state(3, "mine"));
    expect(manager.join).toHaveBeenCalledOnce();
    session.state({ ...state(4, "mine"), kind: "audio" });
    session.state(state(5, "unrelated", 3, 1, "different"));
    expect(session.snapshot().current).toMatchObject({ membership: "mine", kind: "video" });
    expect(manager.leave).not.toHaveBeenCalled();
    expect(manager.setPeers).toHaveBeenCalledOnce();
  });

  it("publishes immutable admitted snapshots and binds Add to that exact kind and membership", () => {
    const { session, start, events, manager } = setup();
    const change = vi.fn();
    const unsubscribe = session.subscribe(change);
    const idle = session.snapshot();
    start();
    expect(session.snapshot()).toMatchObject({ current: null, waiting: true });
    const first = state(1, "first");
    session.state(first);
    const admitted = session.snapshot();
    expect(Object.isFrozen(admitted.current?.participants[0])).toBe(true);
    expect(session.invite("new", "audio", idle)).toBe(false);
    expect(session.invite("other", "audio", admitted)).toBe(false);
    expect(session.invite("new", "audio", admitted)).toBe(true);
    expect(events.sendInvite).toHaveBeenLastCalledWith({
      intent: "invite", kind: "video", to: "new", operationId: 2, pageGeneration: 1,
      expected: { callId: "room", kind: "video", membership: "first" },
    });
    session.state({ ...state(2, "first"), pending: [{ sessionId: "new", name: "New" }] });
    expect(manager.join).toHaveBeenCalledOnce();
    expect(session.snapshot().current?.pending).toHaveLength(1);
    expect(session.snapshot().waiting).toBe(true);
    session.decision({ operationId: 2, pageGeneration: 1, outcome: "unchanged" });
    expect(session.invite("new", "video", session.snapshot())).toBe(false);
    expect(session.snapshot().waiting).toBe(false);
    session.leave(first); // detached control
    expect(manager.leave).not.toHaveBeenCalled();
    session.leave();
    expect(session.invite("new", "video", admitted)).toBe(false);
    expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ current: null }));
    unsubscribe();
    change.mockClear();
    session.destroy();
    expect(change).not.toHaveBeenCalled();
  });

  it("rejects stale, busy and duplicate room controls before sending", () => {
    const { session, manager, events } = setup();
    const room: RoomCallS2C = { roomName: "Lab", floorId: "floor", callId: null, occupants: [], joined: false };
    const shown = session.snapshot();
    expect(session.room(room, "video", shown)).toBe(true);
    expect(events.sendStart).toHaveBeenCalledWith({
      expected: null, pageGeneration: 1, operationId: 1, roomName: "Lab", floorId: "floor", kind: "video",
    });
    session.state({ ...state(1, "old"), roomName: "Wrong" });
    expect(manager.join).not.toHaveBeenCalled();
    session.decision({ pageGeneration: 1, operationId: 1, outcome: "rejected" });
    const open: RoomCallS2C = { ...room, callId: "room", kind: "video", rosterRevision: 4 };
    expect(session.room(open, "video", shown)).toBe(false);
    expect(session.room(open, "audio", session.snapshot())).toBe(false);
    expect(session.room(open, "video", session.snapshot())).toBe(false);
    expect(events.sendJoin).not.toHaveBeenCalled();
    expect(session.room({ ...open, participants: [{ sessionId: "outside", name: "Remote host" }] },
      "video", session.snapshot())).toBe(true);
    expect(events.sendJoin).toHaveBeenCalledWith({
      callId: "room", kind: "video", rosterRevision: 4, expected: null, pageGeneration: 1, operationId: 2,
    });
    session.state({ ...state(2, "active", 2), roomName: "Lab" });
    expect(session.room(room, "video", session.snapshot())).toBe(false);
    expect(session.room(open, "video", session.snapshot())).toBe(false);
    expect(manager.join).toHaveBeenCalledOnce();
  });

  it("does not admit a timed-out decision or a late response after a new click", () => {
    const { session, start, events, manager } = setup();
    start();
    vi.advanceTimersByTime(10_000);
    expect(events.sendInvite).toHaveBeenCalledOnce();
    expect(start()).toBe(true);
    session.state(state(1, "expired"));
    expect(manager.join).not.toHaveBeenCalled();
    expect(events.sendLeave).toHaveBeenCalledOnce();
    session.suspend();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops media on confirmed roster removal and ignores pending rosters for unrelated calls", () => {
    const { session, start, manager } = setup();
    start();
    session.state(state(1, "active"));
    const pending = { ...state(2, "unused"), participants: [], pending: state(1, "active").participants };
    session.state({ ...pending, callId: "other" });
    expect(manager.leave).not.toHaveBeenCalled();
    session.state({ ...pending, sequence: 3 });
    expect(manager.leave).toHaveBeenCalledOnce();
    expect(session.snapshot().current).toBeNull();
  });

  it("sends one exact departure, ignores a late roster, and accepts a new membership", () => {
    const { session, start, events, manager } = setup();
    start();
    const first = state(1, "first");
    session.state(first);
    session.leave(first);
    session.leave(first);
    session.state(state(2, "first"));
    session.signal({ from: "other", data: {} });
    expect(manager.handleSignal).not.toHaveBeenCalled();
    expect(events.sendLeave.mock.calls).toEqual([[{ callId: "room", membership: "first" }]]);
    start();
    session.state(state(4, "next", 2));
    session.leave(first);
    session.state(state(3, "first"));
    expect(session.ended({ callId: "room", reason: "left", membership: "first", sequence: 5 })).toBe(false);
    session.state(state(6, "next"));
    expect(manager.join).toHaveBeenCalledTimes(2);
    expect(manager.leave).toHaveBeenCalledOnce();
    session.destroy();
    session.destroy();
    session.state(state(7, "third"));
    expect(manager.join).toHaveBeenCalledTimes(2);
    expect(manager.leave).toHaveBeenCalledTimes(2);
    expect(events.sendLeave).toHaveBeenLastCalledWith({ callId: "room", membership: "next" });
  });

  it("keeps a healthy seat across repeated rings, stale decisions and delayed ends, then switches once", () => {
    const { session, start, events, manager, choices } = setup();
    start();
    session.state(state(1, "first"));
    session.ring(ring(2));
    const old = choices()[0];
    session.ring({ ...ring(3), rosterRevision: 2 });
    expect(session.answer(old, "switch", session.snapshot())).toBe(false);
    expect(session.answer(choices()[0], "accept", session.snapshot())).toBe(false);
    expect(session.answer(choices()[0], "switch", session.snapshot())).toBe(true);
    expect(events.sendAnswer).toHaveBeenCalledWith({
      answer: "switch", offerId: "offer", kind: "video", callId: "target", rosterRevision: 2,
      expected: { callId: "room", membership: "first", kind: "video" }, operationId: 2, pageGeneration: 1,
    });
    session.decision({ operationId: 2, pageGeneration: 1, outcome: "stale", current: { callId: "room", membership: "first" } });
    expect(manager.leave).not.toHaveBeenCalled();
    expect(events.sendLeave).not.toHaveBeenCalled();
    expect(manager.join).toHaveBeenCalledOnce();
    expect(session.answer(choices()[0], "switch", session.snapshot())).toBe(true);
    session.state(state(4, "next", 3, 1, "target"));
    expect(choices()).toHaveLength(0);
    session.ended({ callId: "room", membership: "first", sequence: 5, reason: "left" });
    expect(manager.join).toHaveBeenLastCalledWith("target", "video", "next", { mic: true, cam: false });
    expect(session.ended({ callId: "target", membership: "next", sequence: 6, reason: "empty" })).toBe(true);
    expect(manager.leave).toHaveBeenCalledOnce();
  });

  it("restores only this page's current offers and retires delayed admissions without media or retry", () => {
    const { session, manager, events, choices } = setup();
    session.ring(ring(1, "before"));
    const detached = choices()[0];
    session.suspend();
    session.suspend();
    session.ring(ring(2, "during"));
    session.restore();
    session.restore();
    expect(events.requestOffers.mock.calls).toEqual([[{ pageGeneration: 2 }]]);
    session.ring({ ...ring(2, "queued"), pageGeneration: 1 });
    expect(choices()).toEqual([]);
    session.reconcile({ sequence: 3, pageGeneration: 2, offers: [ring(1, "before"), ring(2, "during", "another")] });
    expect(choices()).toHaveLength(2);
    expect(session.answer(detached, "accept", session.snapshot())).toBe(false);
    expect(session.answer(choices()[0], "accept", session.snapshot())).toBe(true);
    session.suspend();
    session.state(state(4, "late", 1, 2, "before"));
    session.restore();
    session.reconcile({ sequence: 5, pageGeneration: 2, offers: [ring(1)] });
    expect(choices()).toHaveLength(0);
    const current = { callId: "before", membership: "late" };
    session.reconcile({ sequence: 6, pageGeneration: 3, offers: [], current });
    expect(events.sendLeave.mock.calls).toEqual([[current]]);
    expect(events.sendAnswer).toHaveBeenCalledOnce();
    expect(manager.join).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries only a lost read, preserves newer rings and stops on the first fresh snapshot", () => {
    const { session, manager, events, choices } = setup();
    session.suspend();
    session.restore();
    vi.advanceTimersByTime(1_000);
    expect(events.requestOffers.mock.calls).toEqual([[{ pageGeneration: 2 }], [{ pageGeneration: 2 }]]);
    const newer = { ...ring(4), pageGeneration: 2 };
    session.ring(newer);
    const visible = choices()[0];
    session.reconcile({ pageGeneration: 2, sequence: 3, offers: [] });
    expect(choices()[0]).toBe(visible);
    vi.advanceTimersByTime(2_000);
    expect(events.requestOffers).toHaveBeenCalledTimes(3);
    session.reconcile({ pageGeneration: 2, sequence: 5, offers: [newer, ring(2, "other", "before")] });
    expect(choices()[0]).toBe(visible);
    expect(choices()).toHaveLength(2);
    expect(events.notify).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(15_000);
    expect(events.requestOffers).toHaveBeenCalledTimes(3);
    expect(events.sendAnswer).not.toHaveBeenCalled();
    expect(manager.join).not.toHaveBeenCalled();
    session.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("supersedes old reads on another suspension, legacy sessions and destruction", () => {
    const { session, events } = setup();
    session.suspend();
    session.restore();
    session.suspend();
    vi.advanceTimersByTime(5_000);
    session.restore();
    session.reconcile({ pageGeneration: 2, sequence: 9, offers: [ring(2)] });
    vi.advanceTimersByTime(1_000);
    expect(events.requestOffers.mock.calls.map(([p]) => p.pageGeneration)).toEqual([2, 3, 3]);
    session.destroy();
    const old = setup(false);
    old.session.suspend();
    old.session.restore();
    vi.advanceTimersByTime(12_000);
    expect(old.events.requestOffers).not.toHaveBeenCalled();
    expect(events.requestOffers).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["cancel", "replace", "teardown"])("does not resurrect an old restore after %s", scenario => {
    const { session, manager, choices } = setup();
    session.suspend();
    session.restore();
    if (scenario === "cancel") session.ended({ sequence: 3, callId: "target", offerId: "offer", reason: "cancelled" });
    if (scenario === "replace") session.ring({ ...ring(3, "target", "new"), pageGeneration: 2 });
    if (scenario === "teardown") session.destroy();
    session.reconcile({ sequence: 2, pageGeneration: 2, offers: [ring(1)] });
    expect(choices().map(o => o.offerId)).toEqual(scenario === "replace" ? ["new"] : []);
    expect(manager.join).not.toHaveBeenCalled();
  });
});
