import { describe, expect, it, vi } from "vitest";
import type { CallStateS2C } from "@pixeloffice/shared";
import { CallSession } from "./call-session";

function setup() {
  const manager = { join: vi.fn(), leave: vi.fn(), setPeers: vi.fn(), handleSignal: vi.fn() };
  const events = { selfId: () => "me", sendLeave: vi.fn(), changed: vi.fn() };
  const session = new CallSession(manager, events);
  return { manager, events, session };
}

function state(sequence?: number, membership?: string, callId = "room"): CallStateS2C {
  return {
    callId, sequence, kind: "video", pending: [],
    participants: [{ sessionId: "me", name: "Me", membership }, { sessionId: "other", name: "Other" }],
  };
}

describe("admitted calls", () => {
  it("retires a late admission while hidden or restored and requires a matching fresh action", () => {
    const { session, manager, events } = setup();
    const send = vi.fn();
    session.request(send);
    session.suspend();
    session.suspend();
    session.request(send);
    expect(send.mock.calls).toEqual([[{}]]);
    session.state(state(1, "old"));
    session.state(state(2, "old"));
    session.restore();
    session.state(state(3, "different"));
    session.request(send);
    expect(send).toHaveBeenLastCalledWith({ pageGeneration: 1 });
    session.state(state(4, "late"));
    expect(manager.join).not.toHaveBeenCalled();
    expect(events.sendLeave.mock.calls).toEqual(["old", "different", "late"]
      .map(membership => [{ callId: "room", membership }]));
    session.state({ ...state(5, "new"), pageGeneration: 1 });
    session.state(state(6, "new"));
    expect(manager.join).toHaveBeenCalledOnce();
    expect(manager.join).toHaveBeenCalledWith("room", "video", "new");
    session.suspend();
    expect(manager.leave).toHaveBeenCalledOnce();
    session.restore();
    session.request(send);
    session.state({ ...state(7, "prior"), pageGeneration: 1 });
    expect(manager.join).toHaveBeenCalledOnce();
    session.state({ ...state(8, "current"), pageGeneration: 2 });
    expect(manager.join).toHaveBeenCalledTimes(2);
    session.destroy();
    session.restore();
    session.request(send);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("retains a pending invitation without starting or interrupting another call", () => {
    const { session, manager } = setup();
    const next = state(1, "one");
    const pending = { ...state(2, undefined, "other"), participants: [], pending: next.participants };
    session.state(next);
    session.state(pending);
    expect(manager.join).toHaveBeenCalledOnce();
    expect(manager.leave).not.toHaveBeenCalled();
    session.state({ ...pending, sequence: 3, callId: "room" });
    expect(manager.leave).toHaveBeenCalledOnce();
  });

  it("sends one exact departure, ignores a late roster, and accepts a new membership", () => {
    const { session, events, manager } = setup();
    const first = state(1, "first");
    session.state(first);
    session.leave(first);
    session.leave(first);
    session.state(state(2, "first"));
    session.signal({ from: "other", data: {} });
    expect(manager.handleSignal).not.toHaveBeenCalled();
    expect(manager.join).toHaveBeenCalledOnce();
    expect(events.sendLeave.mock.calls).toEqual([[{ callId: "room", membership: "first" }]]);
    session.state(state(4, "next"));
    session.leave(first);
    session.state(state(3, "first"));
    session.state(state());
    expect(session.ended({ callId: "room", reason: "left", membership: "first", sequence: 5 })).toBe(false);
    expect(manager.join).toHaveBeenCalledTimes(2);
    expect(manager.leave).toHaveBeenCalledOnce();
    session.state(state(6, "next"));
    expect(manager.join).toHaveBeenCalledTimes(2);
    session.destroy();
    session.destroy();
    session.state(state(7, "third"));
    expect(manager.join).toHaveBeenCalledTimes(2);
    expect(manager.leave).toHaveBeenCalledTimes(2);
    expect(events.sendLeave).toHaveBeenLastCalledWith({ callId: "room", membership: "next" });
  });

  it("accepts a switch before the old end and ignores earlier events in a different call", () => {
    const { manager, session, events } = setup();
    session.state(state(1, "first"));
    session.state(state(4, "next", "second"));
    session.ended({ callId: "room", membership: "first", sequence: 3, reason: "left" });
    session.state(state(2, "first"));
    expect(manager.leave).toHaveBeenCalledOnce();
    expect(manager.join).toHaveBeenLastCalledWith("second", "video", "next");
    expect(session.ended({ callId: "second", membership: "next", sequence: 5, reason: "empty" })).toBe(true);
    expect(manager.leave).toHaveBeenCalledTimes(2);
    expect(events.sendLeave).not.toHaveBeenCalled();
  });

  it("holds a legacy call until its end acknowledgement and clears before notifying the server", () => {
    const { manager, session, events } = setup();
    session.state(state());
    events.sendLeave.mockImplementation(() => {
      expect(manager.leave).toHaveBeenCalledOnce();
      expect(events.changed).toHaveBeenLastCalledWith(null, false);
      session.state(state());
    });
    session.leave();
    expect(manager.join).toHaveBeenCalledOnce();
    expect(events.sendLeave).toHaveBeenCalledWith({ callId: "room" });
    session.ended({ callId: "room", reason: "left" });
    session.state(state());
    expect(manager.join).toHaveBeenCalledTimes(2);
  });
});
