import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OFFICE_SESSION_EXPIRED_CLOSE_CODE, S2C } from "@pixeloffice/shared";
import { ErrorCode } from "colyseus.js";
import { Connection, isRejectedJoin } from "./connection";

const join = vi.hoisted(() => vi.fn());
vi.mock("colyseus.js", async importOriginal => ({
  ...await importOriginal<typeof import("colyseus.js")>(),
  Client: class { joinOrCreate = join; },
}));

const profile = { name: "Person", department: "Design", avatarId: "ruby" } as const;

function room(sessionId: string) {
  let drop!: (code: number) => void;
  let error!: (code: number) => void;
  return {
    sessionId, leave: vi.fn(), onMessage: vi.fn(), send: vi.fn(), connection: { isOpen: true },
    onLeave(callback: typeof drop) { drop = callback; },
    onError(callback: typeof error) { error = callback; },
    disconnect: (code = 1006) => drop(code), fail: () => error(123),
  };
}

beforeEach(() => {
  join.mockReset();
  vi.useFakeTimers();
  vi.stubGlobal("location", new URL("https://office.invalid"));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("connection recovery", () => {
  it("ignores delayed network classifications from a retired room across reconnect and close", async () => {
    const first = room("first"), second = room("second");
    join.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const conn = new Connection({ baseDelayMs: 5 });
    const receive = vi.fn();
    conn.on(S2C.LOCATION, receive);
    const location = (source: ReturnType<typeof room>) =>
      source.onMessage.mock.calls.find(([type]) => type === S2C.LOCATION)![1];
    const office = { sessionId: "peer", place: "OFFICE" };
    const cleared = { sessionId: "peer", place: "REMOTE", cleared: true };
    await conn.connect(profile);
    location(first)(office);
    first.disconnect();
    location(first)(cleared);
    await vi.advanceTimersByTimeAsync(10);
    location(second)(cleared);
    location(first)(office);
    conn.close();
    location(second)(office);
    expect(receive.mock.calls).toEqual([[office], [cleared]]);
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).not.toHaveBeenCalled();
  });

  it("only hands chat to an open transport in its original room, without replay", async () => {
    const first = room("first");
    const second = room("second");
    join.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const conn = new Connection({ baseDelayMs: 5 });
    const send = (session = "first") => conn.trySend(session, "chat", { text: "draft" });
    expect(send()).toBe(false);
    await conn.connect(profile);
    first.connection.isOpen = false;
    expect(send()).toBe(false); // already closing before the leave event
    expect(first.send).not.toHaveBeenCalled();
    first.connection.isOpen = true;
    first.send.mockImplementationOnce(() => { throw new Error("transport closed"); });
    expect(send()).toBe(false);
    first.disconnect();
    expect(send()).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(conn.connectionState).toBe("online");
    expect(send()).toBe(false);
    expect(second.send).not.toHaveBeenCalled();
    expect(send("second")).toBe(true);
    expect(second.send.mock.calls).toEqual([["chat", { text: "draft" }]]);
    conn.close();
    expect(send("second")).toBe(false);
  });

  it("identifies only a numeric Colyseus auth refusal at initial join", () => {
    expect(isRejectedJoin({ code: ErrorCode.AUTH_FAILED })).toBe(true);
    expect(isRejectedJoin({ code: ErrorCode.MATCHMAKE_EXPIRED })).toBe(false);
    expect(isRejectedJoin(new Error("AUTH_FAILED"))).toBe(false);
    expect(isRejectedJoin(null)).toBe(false);
  });

  it("stops automatic retries and detaches the visibility listener on definitive refusal", async () => {
    const first = room("first");
    join.mockResolvedValueOnce(first).mockRejectedValueOnce({ code: ErrorCode.AUTH_FAILED });
    const removed = vi.spyOn(document, "removeEventListener");
    const conn = new Connection({ baseDelayMs: 10 });
    const state = vi.fn();
    conn.onState(state);
    await conn.connect(profile, "token");
    first.disconnect();
    await vi.advanceTimersByTimeAsync(120_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(conn.authRejected).toBe(true);
    expect(conn.connectionState).toBe("offline");
    expect(removed).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    expect(join).toHaveBeenCalledTimes(2);
    expect(state.mock.calls.flat()).toEqual(["connecting", "online", "reconnecting", "offline"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats the signed office deadline as a definitive refusal, not a reconnect event", async () => {
    const first = room("expired");
    join.mockResolvedValueOnce(first);
    const removed = vi.spyOn(document, "removeEventListener");
    const conn = new Connection({ baseDelayMs: 10 });
    await conn.connect(profile, "fixture");
    const onLeave = vi.fn(() => expect(conn.sessionExpired).toBe(true));
    conn.onLeave(onLeave);
    first.disconnect(OFFICE_SESSION_EXPIRED_CLOSE_CODE);
    await vi.advanceTimersByTimeAsync(120_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(conn.authRejected).toBe(true);
    expect(conn.sessionExpired).toBe(true);
    expect(onLeave).toHaveBeenCalledOnce();
    expect(conn.connectionState).toBe("offline");
    expect(join).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(removed).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
  });

  it("continues transient retries, resends the current profile and ignores obsolete room errors", async () => {
    const first = room("first"), second = room("second");
    join.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("network"))
      .mockRejectedValueOnce({ code: ErrorCode.MATCHMAKE_EXPIRED }).mockResolvedValueOnce(second);
    const conn = new Connection({ baseDelayMs: 10 });
    const error = vi.fn();
    conn.onError(error);
    await conn.connect(profile, "original");
    conn.updateJoinProfile({ name: "Changed" });
    first.disconnect();
    await vi.advanceTimersByTimeAsync(500);
    first.fail();
    expect(error).toHaveBeenCalledTimes(2);
    expect(conn.authRejected).toBe(false);
    expect(conn.connectionState).toBe("online");
    expect(join).toHaveBeenLastCalledWith("office", { ...profile, name: "Changed", token: "original" });
    conn.close();
    expect(second.leave).toHaveBeenCalledOnce();
  });

  it.each(["success", "auth", "network"])("coalesces visibility events and ignores late %s after close", async outcome => {
    const first = room("first"), late = room("late");
    let resolve!: (result: typeof late) => void;
    let reject!: (reason: unknown) => void;
    join.mockResolvedValueOnce(first).mockReturnValueOnce(new Promise((yes, no) => { resolve = yes; reject = no; }));
    const conn = new Connection();
    const error = vi.fn();
    conn.onError(error);
    await conn.connect(profile, "old");
    first.disconnect();
    for (let i = 0; i < 4; i++) document.dispatchEvent(new Event("visibilitychange"));
    expect(join).toHaveBeenCalledTimes(2);
    conn.close();
    if (outcome === "success") resolve(late);
    else reject(outcome === "auth" ? { code: ErrorCode.AUTH_FAILED } : new Error("network"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(conn.connectionState).toBe("offline");
    expect(conn.authRejected).toBe(false);
    expect(error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(late.leave).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
  });
});
