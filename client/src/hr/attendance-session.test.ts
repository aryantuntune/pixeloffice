import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttendanceStatus } from "@pixeloffice/shared";
import { AttendanceSession, type AttendanceOptions, type Mark } from "./attendance-session";

const who = "employee";
const snapshot = (status: AttendanceStatus = "NOT_CHECKED_IN", fields: object = {}) => Response.json({
  userId: who, status, lastActionAtMs: null, greythrConnected: true, statusConfirmed: true, ...fields,
});
const expired = () => Response.json({ ok: false, reason: "greytHR session expired." }, { status: 502 });
const reconnect = () => Response.json({ ok: true });
function delayed() {
  let finish!: (r: Response) => void;
  const promise = new Promise<Response>(resolve => { finish = resolve; });
  return { finish, promise };
}

function fixture() {
  const fetchFn = vi.fn<typeof fetch>();
  const opts: AttendanceOptions = {
    fetchBase: "https://office.test/", sessionId: "s/1", userId: who, token: "first",
    isCurrent: () => true, review: { required: false }, fetchFn,
  };
  const notify = vi.fn();
  const session = new AttendanceSession(opts, notify);
  const calls = () => fetchFn.mock.calls.map(([url, init]) => init!.method + " " + new URL(String(url)).pathname);
  return { fetchFn, session, opts, calls, notify };
}

afterEach(() => { vi.useRealTimers(); });

describe("attendance actions require an explicit decision", () => {
  it.each(["check-in", "check-out"] as const)("reconnect after expired %s only reads status", async kind => {
    const { fetchFn, session, opts, calls } = fixture();
    const from = kind === "check-in" ? "NOT_CHECKED_IN" : "CHECKED_IN";
    const extra = { allowLocationSelection: true, locations: [{ id: 5, description: "Office" }] };
    const next = delayed();
    fetchFn.mockResolvedValueOnce(snapshot(from, extra)).mockResolvedValueOnce(expired())
      .mockResolvedValueOnce(reconnect()).mockReturnValueOnce(next.promise);
    await session.refresh();
    opts.token = "replacement";
    expect(await session.mark(kind, kind === "check-in" ? 5 : undefined)).toBe("expired");
    expect(session.status).toBe("expired");
    await session.refresh();
    expect(session.canMark(kind)).toBe(false);
    const attempt = session.reconnect("  fixture  ");
    expect(await session.reconnect("duplicate")).toBeUndefined();
    expect(await attempt).toBe("");
    expect(session.canMark(kind)).toBe(false);
    expect(session.current).toBeUndefined();
    expect(JSON.parse(String(fetchFn.mock.calls[2][1]?.body)).password === "  fixture  ").toBe(true);
    for (const [, init] of fetchFn.mock.calls) expect(init?.headers).toMatchObject({ Authorization: "Bearer first" });
    expect(calls()).toEqual(["GET /api/hr/status", "POST /api/hr/" + kind, "POST /api/auth/greythr/reconnect", "GET /api/hr/status"]);
    next.finish(snapshot(kind === "check-in" ? "CHECKED_IN" : "CHECKED_OUT"));
    await vi.waitFor(() => expect(session.status).toBe("ready"));
    expect(session.canMark(kind)).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("only accepts a current location, never reuses it and guards duplicate marks", async () => {
    const { fetchFn, session } = fixture();
    const available = (id: number) => snapshot("CHECKED_OUT", { allowLocationSelection: true, locations: [{ id, description: "HQ" }] });
    fetchFn.mockResolvedValueOnce(available(3)).mockResolvedValueOnce(expired())
      .mockResolvedValueOnce(reconnect()).mockResolvedValueOnce(available(7))
      .mockResolvedValueOnce(Response.json({ ok: true, status: "CHECKED_IN", recordedAtMs: 123 }))
      .mockResolvedValueOnce(snapshot("CHECKED_IN", { lastCheckInMs: 123 }));
    await session.refresh();
    await session.mark("check-out");
    await session.mark("check-in");
    await session.mark("check-in", 99);
    expect(fetchFn).toHaveBeenCalledOnce();
    await session.mark("check-in", 3);
    await session.reconnect("fixture");
    await vi.waitFor(() => expect(session.status).toBe("ready"));
    await session.mark("check-in", 3);
    expect(fetchFn).toHaveBeenCalledTimes(4);
    const pending = session.mark("check-in", 7);
    expect(await session.mark("check-in", 7)).toBeUndefined();
    expect(await pending).toBe("confirmed");
    expect(session.current?.lastCheckInMs).toBe(123);
    expect(fetchFn).toHaveBeenCalledTimes(6);
    expect(JSON.parse(String(fetchFn.mock.calls[4][1]?.body))).toEqual({ sessionId: "s/1", attLocation: 7 });
  });

  it.each([
    ["timeout", () => Promise.reject(new Error("network"))],
    ["denied", async () => Response.json({ ok: false, reason: "private detail" }, { status: 502 })],
    ["malformed", async () => Response.json({ ok: "yes" })],
    ["invalid mark time", async () => Response.json({ ok: true, status: "CHECKED_IN", recordedAtMs: 9e15 })],
    ["wrong status", async () => Response.json({ ok: true, status: "CHECKED_OUT", recordedAtMs: 1 })],
  ] as const)("requires explicit confirmation of live status after %s", async (_, response) => {
    const { fetchFn, session, calls } = fixture();
    fetchFn.mockResolvedValueOnce(snapshot()).mockImplementationOnce(response)
      .mockResolvedValueOnce(snapshot("CHECKED_IN", { statusConfirmed: false }))
      .mockResolvedValueOnce(snapshot("CHECKED_IN", { statusConfirmed: undefined }))
      .mockResolvedValueOnce(snapshot("CHECKED_IN", { lastCheckInMs: 9e15 }))
      .mockResolvedValueOnce(snapshot("CHECKED_IN", { userId: "other" }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(snapshot("CHECKED_IN"));
    await session.refresh();
    expect(await session.mark("check-in")).toBe("unconfirmed");
    for (let i = 0; i < 6; i++) {
      expect(session.status).toBe("unknown");
      expect(session.canMark("check-in")).toBe(false);
      expect(session.canMark("check-out")).toBe(false);
      await session.mark("check-in");
      await session.refresh(); // normal poll
      expect(fetchFn).toHaveBeenCalledTimes(2 + i);
      await session.refresh(true);
    }
    expect(session.canMark("check-out")).toBe(true);
    expect(calls().filter(x => x.startsWith("POST"))).toEqual(["POST /api/hr/check-in"]);
  });

  it("keeps the current choices stable while the prompt owns input", async () => {
    const { session, fetchFn } = fixture();
    const late = delayed();
    fetchFn.mockResolvedValueOnce(snapshot("NOT_CHECKED_IN", { allowLocationSelection: true,
      locations: [{ id: 8, description: "Office" }] })).mockReturnValueOnce(late.promise);
    await session.refresh();
    const choices = session.current;
    const poll = session.refresh();
    session.pausePoll();
    late.finish(snapshot("CHECKED_IN"));
    await poll;
    expect(session.current).toBe(choices);
    expect(session.busy).toBe(false);
    expect(session.canMark("check-in")).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("cannot submit an implicit location after a partial status response or a suspended write", async () => {
    const { session, fetchFn, calls } = fixture();
    const late = delayed();
    fetchFn.mockResolvedValueOnce(snapshot()).mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(snapshot("CHECKED_OUT", { allowLocationSelection: true, locations: [] }))
      .mockResolvedValueOnce(snapshot("CHECKED_OUT", { allowLocationSelection: true }))
      .mockResolvedValueOnce(snapshot("CHECKED_IN"));
    await session.refresh();
    const action = session.mark("check-in");
    session.suspend();
    late.finish(Response.json({ ok: true, status: "CHECKED_IN", recordedAtMs: 123 }));
    expect(await action).toBeUndefined();
    await session.refresh();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 2; i++) {
      await session.refresh(true);
      expect(session.status).toBe("unknown");
      await session.mark("check-in");
    }
    await session.refresh(true);
    expect(session.canMark("check-out")).toBe(true);
    expect(calls().filter(x => x.startsWith("POST"))).toEqual(["POST /api/hr/check-in"]);
  });

  it("keeps a failed status read after reconnect read-only until explicit review", async () => {
    const { session, fetchFn } = fixture();
    fetchFn.mockResolvedValueOnce(snapshot("NOT_CHECKED_IN", { greythrConnected: false }))
      .mockResolvedValueOnce(reconnect()).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(snapshot());
    await session.refresh();
    await session.reconnect("fixture");
    await vi.waitFor(() => expect(session.busy).toBe(false));
    expect(session.needsReview).toBe(true);
    await session.refresh();
    expect(fetchFn).toHaveBeenCalledTimes(3);
    await session.refresh(true);
    expect(session.canMark("check-in")).toBe(true);
  });

  it("ignores canceled or superseded reconnects and never displays arbitrary provider text", async () => {
    const { session, fetchFn } = fixture();
    const first = delayed();
    fetchFn.mockResolvedValueOnce(snapshot("NOT_CHECKED_IN", { greythrConnected: false }))
      .mockReturnValueOnce(first.promise).mockResolvedValueOnce(Response.json({ error: "private detail" }, { status: 401 }));
    await session.refresh();
    await session.reconnect("");
    const pending = session.reconnect("fixture");
    session.cancelReconnect();
    const next = session.reconnect("again");
    first.finish(reconnect());
    expect(await pending).toBeUndefined();
    expect(await next).not.toContain("private detail");
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(session.status).toBe("expired");
  });

  it("discards a delayed poll after an action and never repeats a timed-out POST", async () => {
    vi.useFakeTimers();
    const { session, fetchFn, calls } = fixture();
    const poll = delayed();
    fetchFn.mockResolvedValueOnce(snapshot()).mockReturnValueOnce(poll.promise)
      .mockReturnValueOnce(new Promise(() => {}));
    await session.refresh();
    const read = session.refresh();
    const mark = session.mark("check-in");
    poll.finish(snapshot("CHECKED_IN"));
    await read;
    await vi.advanceTimersByTimeAsync(130_000);
    expect(await mark).toBe("unconfirmed");
    expect(session.current).toBeUndefined();
    expect(session.canMark("check-out")).toBe(false);
    await session.refresh();
    expect(calls()).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a replacement room retains the need to review but no command, token or location from the old room", async () => {
    const { session, fetchFn, notify, opts } = fixture();
    const write = delayed();
    fetchFn.mockResolvedValueOnce(snapshot()).mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce(snapshot("CHECKED_IN"));
    await session.refresh();
    const old = session.mark("check-in");
    session.dispose();
    notify.mockClear();
    const next = new AttendanceSession({ ...opts, sessionId: "s2", token: "new" }, notify);
    write.finish(Response.json({ ok: true, status: "CHECKED_IN", recordedAtMs: 1 }));
    expect(await old).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    expect(next.status).toBe("unknown");
    await next.refresh();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await next.refresh(true);
    expect(fetchFn.mock.calls[2][1]?.headers).toMatchObject({ Authorization: "Bearer new" });
    expect(next.canMark("check-out")).toBe(true);
  });

  it("does not permit writes on an absent route or an obsolete session", async () => {
    const { fetchFn, opts } = fixture();
    let active = true;
    const session = new AttendanceSession({ ...opts, isCurrent: () => active }, vi.fn());
    fetchFn.mockResolvedValueOnce(Response.json({ error: "Not found" }, { status: 404 }))
      .mockResolvedValueOnce(snapshot());
    await session.refresh();
    expect(session.status).toBe("hidden");
    await session.refresh();
    active = false;
    for (const kind of ["check-in", "check-out"] as Mark[]) await session.mark(kind);
    await session.reconnect("fixture");
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(session.unavailableForSession).toBe(true);
  });

  it("retries a mounted or legacy unknown-session status instead of retiring it", async () => {
    const { fetchFn, opts } = fixture();
    for (const offered of [true, undefined]) {
      const session = new AttendanceSession({ ...opts, offered }, vi.fn());
      fetchFn.mockResolvedValueOnce(Response.json({ error: "Unknown session" }, { status: 404 }))
        .mockResolvedValueOnce(snapshot());
      await session.refresh();
      expect(session.status).toBe("unknown");
      expect(session.unavailableForSession).toBe(false);
      await session.refresh();
      expect(session.status).toBe("ready");
      session.dispose();
    }
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("does not offer a provider reconnect when that independent capability is false", async () => {
    const { fetchFn, opts } = fixture();
    const session = new AttendanceSession({ ...opts, offered: true, hrSignInOffered: false }, vi.fn());
    fetchFn.mockResolvedValueOnce(snapshot("NOT_CHECKED_IN", { greythrConnected: false }));
    await session.refresh();
    expect(session.status).toBe("unknown");
    expect(await session.reconnect("synthetic")).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});
