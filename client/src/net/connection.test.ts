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

function pendingRoom() {
  let resolve!: (result: ReturnType<typeof room>) => void;
  let reject!: (reason: unknown) => void;
  join.mockReturnValueOnce(new Promise((yes, no) => { resolve = yes; reject = no; }));
  return { resolve, reject };
}

const foreground = () => document.dispatchEvent(new Event("visibilitychange"));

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

  it.each(["entry", "rejoin"])("offers recovery for one slow %s and accepts its still-current success", async phase => {
    const initial = room("first"), current = room("current");
    const conn = new Connection({ baseDelayMs: 10, maxAttempts: 3 });
    const states = vi.fn(), receive = vi.fn();
    conn.onState(states);
    conn.on("welcome", receive);
    if (phase === "rejoin") join.mockResolvedValueOnce(initial);
    const pending = pendingRoom();
    const entry = conn.connect(profile, "original");
    if (phase === "rejoin") {
      await entry;
      initial.disconnect();
      foreground();
    }
    const count = phase === "entry" ? 1 : 2;
    await vi.advanceTimersByTimeAsync(19_999);
    expect(conn.connectionState).toBe(phase === "entry" ? "connecting" : "reconnecting");
    await vi.advanceTimersByTimeAsync(1);
    expect(conn.connectionState).toBe("stalled");
    expect(vi.getTimerCount()).toBe(0);
    for (let i = 0; i < 4; i++) foreground();
    await expect(conn.connect(profile, "another")).rejects.toThrow("already used");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(join).toHaveBeenCalledTimes(count);
    expect(join).toHaveBeenLastCalledWith("office", { ...profile, token: "original", windowWeave: true, placedGames: true });
    expect(conn.authRejected || conn.sessionExpired).toBe(false);
    expect(conn.trySend("first", "chat", { text: "unsent" })).toBe(false);
    conn.send("action", {});
    expect(initial.send).not.toHaveBeenCalled();
    pending.resolve(current);
    await entry;
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.connectionState).toBe("online");
    expect(conn.sessionId).toBe("current");
    expect(current.send).not.toHaveBeenCalled();
    expect(current.onMessage).toHaveBeenCalledOnce();
    current.onMessage.mock.calls[0][1]("accepted");
    expect(receive.mock.calls).toEqual([["accepted"]]);
    expect(states.mock.calls.flat().slice(-2)).toEqual(["stalled", "online"]);
    expect(vi.getTimerCount()).toBe(0);
    conn.close();
  });

  it("coalesces foreground checks after a clock jump and retires a late room even if leave rejects", async () => {
    const pending = pendingRoom(), late = room("late");
    const conn = new Connection();
    const state = vi.fn();
    conn.onState(state);
    conn.on("welcome", vi.fn());
    const entry = conn.connect(profile);
    vi.setSystemTime(Date.now() + 120_000);
    for (let i = 0; i < 4; i++) foreground();
    expect(state.mock.calls.flat()).toEqual(["connecting", "stalled"]);
    expect(vi.getTimerCount()).toBe(0);
    conn.close();
    late.leave.mockRejectedValueOnce(new Error("already gone"));
    pending.resolve(late);
    await entry;
    expect(late.leave.mock.calls).toEqual([[true]]);
    expect(late.onMessage).not.toHaveBeenCalled();
    expect(join).toHaveBeenCalledOnce();
    expect(state.mock.calls.flat()).toEqual(["connecting", "stalled", "offline"]);
    expect(() => conn.sessionId).toThrow();
  });

  it("clears the timer for a success just before the deadline and for an abandoned entry", async () => {
    const first = pendingRoom();
    const conn = new Connection();
    const entry = conn.connect(profile);
    await vi.advanceTimersByTimeAsync(19_999);
    first.resolve(room("on-time"));
    await entry;
    await vi.advanceTimersByTimeAsync(1);
    expect(conn.connectionState).toBe("online");
    expect(vi.getTimerCount()).toBe(0);
    conn.close();
    const other = new Connection();
    const pending = pendingRoom();
    const abandoned = other.connect(profile);
    other.close();
    expect(vi.getTimerCount()).toBe(0);
    pending.reject({ code: ErrorCode.AUTH_FAILED });
    await abandoned;
    expect(other.authRejected).toBe(false);
    expect(other.connectionState).toBe("offline");
  });

  it.each(["network", "refused"])("only retries after a slow rejoin settles with %s", async failure => {
    const first = room("first"), next = room("next");
    const conn = new Connection({ baseDelayMs: 50, maxAttempts: 2 });
    join.mockResolvedValueOnce(first);
    const pending = pendingRoom();
    join.mockResolvedValueOnce(next);
    await conn.connect(profile);
    first.disconnect();
    foreground();
    await vi.advanceTimersByTimeAsync(22_000);
    expect(conn.connectionState).toBe("stalled");
    pending.reject(failure === "network" ? Error("network") : { code: ErrorCode.AUTH_FAILED });
    await vi.advanceTimersByTimeAsync(0);
    expect(join).toHaveBeenCalledTimes(2);
    expect(conn.connectionState).toBe(failure === "network" ? "reconnecting" : "offline");
    await vi.advanceTimersByTimeAsync(500);
    expect(join).toHaveBeenCalledTimes(failure === "network" ? 3 : 2);
    expect(conn.connectionState).toBe(failure === "network" ? "online" : "offline");
    expect(conn.authRejected).toBe(failure === "refused");
    expect(vi.getTimerCount()).toBe(0);
    conn.close();
  });

  it("does not schedule a retry if the state listener closes during backoff", async () => {
    const first = room("first");
    const conn = new Connection();
    conn.onState(state => { if (state === "reconnecting") conn.close(); });
    join.mockResolvedValueOnce(first);
    await conn.connect(profile);
    first.disconnect();
    expect(vi.getTimerCount()).toBe(0);
    expect(conn.connectionState).toBe("offline");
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

  it.each(["initial", "timer", "visibility"])("stops an incompatible %s join before notifying callers", async trigger => {
    const previous = room("previous");
    const refused = { code: 4412, message: "untrusted" };
    const removed = vi.spyOn(document, "removeEventListener");
    const conn = new Connection({ baseDelayMs: 15 });
    const offline = vi.fn(), errors = vi.fn();
    conn.onState(state => {
      if (state === "offline") offline(conn.updateRequired, conn.authRejected, conn.sessionExpired);
    });
    conn.onError(errors);
    if (trigger !== "initial") {
      join.mockResolvedValueOnce(previous);
      await conn.connect(profile, "original");
      previous.disconnect();
    }
    join.mockRejectedValueOnce(refused);
    if (trigger === "initial") await expect(conn.connect(profile, "original")).rejects.toBe(refused);
    if (trigger === "visibility") document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(50);
    for (let i = 0; i < 5; i++) document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(isRejectedJoin(refused)).toBe(false);
    expect(conn.connectionState).toBe("offline");
    expect(offline.mock.calls).toEqual([[true, false, false]]);
    expect(errors).not.toHaveBeenCalled();
    expect(join).toHaveBeenCalledTimes(trigger === "initial" ? 1 : 2);
    expect(removed).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not treat a message, close event or a numeric string as an incompatible join", async () => {
    const first = room("first"), last = room("last");
    join.mockResolvedValueOnce(first)
      .mockRejectedValueOnce({ code: "4412", message: "Please refresh the office to continue." })
      .mockRejectedValueOnce(new Error("4412"))
      .mockResolvedValueOnce(last);
    const conn = new Connection({ baseDelayMs: 5 });
    await conn.connect(profile);
    first.disconnect(4412);
    await vi.advanceTimersByTimeAsync(100);
    expect(join).toHaveBeenCalledTimes(4);
    expect(conn.updateRequired).toBe(false);
    expect(conn.sessionId).toBe("last");
    conn.close();
  });

  it.each(["entry", "rejoin"])("replaces a stalled %s with the current update requirement", async phase => {
    const conn = new Connection();
    const shown = vi.fn(), errors = vi.fn();
    conn.onState(state => {
      if (state === "stalled" || state === "offline") shown(state, conn.updateRequired);
    });
    conn.onError(errors);
    const first = room("first");
    if (phase === "rejoin") {
      join.mockResolvedValueOnce(first);
      await conn.connect(profile);
    }
    const pending = pendingRoom();
    const attempt = phase === "entry" ? conn.connect(profile) : undefined;
    if (phase === "rejoin") {
      first.disconnect();
      foreground();
    }
    await vi.advanceTimersByTimeAsync(21_000);
    foreground();
    expect(shown.mock.calls).toEqual([["stalled", false]]);
    const refusal = { code: 4412 };
    pending.reject(refusal);
    if (attempt) await expect(attempt).rejects.toBe(refusal);
    await vi.advanceTimersByTimeAsync(0);
    foreground();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(shown.mock.calls).toEqual([["stalled", false], ["offline", true]]);
    expect(conn.authRejected).toBe(false);
    expect(conn.sessionExpired).toBe(false);
    expect(errors).not.toHaveBeenCalled();
    expect(join).toHaveBeenCalledTimes(phase === "entry" ? 1 : 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("consumes a late update refusal without changing the abandoned entry", async () => {
    const conn = new Connection();
    const pending = pendingRoom();
    const attempt = conn.connect(profile);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(conn.connectionState).toBe("stalled");
    conn.close();
    pending.reject({ code: 4412 });
    await expect(attempt).resolves.toBeUndefined();
    expect(conn.connectionState).toBe("offline");
    expect(conn.authRejected).toBe(false);
    expect(conn.updateRequired).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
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

  it("does not take a layout version from login or edited profile data", async () => {
    const first = room("first"), next = room("next");
    join.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const conn = new Connection({ baseDelayMs: 10 });
    await conn.connect({ ...profile, liveLayoutVersion: 42 }, "signed");
    conn.updateJoinProfile({ name: "Changed", liveLayoutVersion: 17 });
    first.disconnect();
    await vi.advanceTimersByTimeAsync(50);
    expect(join.mock.calls).toEqual([
      ["office", { ...profile, token: "signed", windowWeave: true, placedGames: true }],
      ["office", { ...profile, name: "Changed", token: "signed", windowWeave: true, placedGames: true }],
    ]);
    conn.close();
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
    expect(join).toHaveBeenLastCalledWith("office", {
      ...profile, name: "Changed", token: "original", windowWeave: true, placedGames: true,
    });
    conn.close();
    expect(second.leave).toHaveBeenCalledOnce();
  });

  it.each(["success", "auth", "network", "update"])("coalesces visibility events and ignores late %s after close", async outcome => {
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
    else if (outcome === "update") reject({ code: 4412 });
    else reject(outcome === "auth" ? { code: ErrorCode.AUTH_FAILED } : new Error("network"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(conn.connectionState).toBe("offline");
    expect(conn.authRejected).toBe(false);
    expect(error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(conn.updateRequired).toBe(false);
    expect(late.leave).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
  });
});
