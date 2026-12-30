import { describe, expect, it, vi } from "vitest";
import { GreytHrEssAttendanceAdapter } from "./greythr-ess-attendance.adapter";
import { InMemoryGreytHrSessionStore } from "../../auth/greythr/greythr-session.store";

const BASE = "https://greythr.example.com";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A session store pre-seeded with one user -> session id. */
const expiresAt = Date.now() + 300_000;
const owner = (userId: string) => ({ userId, loginId: "fixture:" + userId, tenant: "example", expiresAt });
function storeWith(userId: string, sessionId: string): InMemoryGreytHrSessionStore {
  const s = new InMemoryGreytHrSessionStore();
  const attempt = s.reserveLogin()!;
  expect(s.installLogin(owner(userId), attempt, sessionId)).toBe(true);
  return s;
}

describe("GreytHrEssAttendanceAdapter — construction", () => {
  it("throws without a baseUrl", () => {
    expect(
      () =>
        new GreytHrEssAttendanceAdapter({
          baseUrl: "",
          sessions: new InMemoryGreytHrSessionStore(),
        }),
    ).toThrow();
  });
});

describe("GreytHrEssAttendanceAdapter — check-in / check-out", () => {
  it("posts sign-in with the user's Bearer session and returns greytHR's swipe time", async () => {
    const sessions = storeWith("greythr:KCC001", "sess-abc");
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(`${BASE}/api/attendance/sign-in`);
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer sess-abc");
      return jsonResponse({
        success: true,
        data: { ok: true, status: "CHECKED_IN", recordedAtMs: 1_700_000_000_000 },
        error: null,
      });
    }) as unknown as typeof fetch;

    const a = new GreytHrEssAttendanceAdapter({ baseUrl: `${BASE}/`, sessions, fetchFn });
    const result = await a.checkIn("greythr:KCC001", 999, undefined, owner("greythr:KCC001"));

    expect(result.ok).toBe(true);
    expect(result.status).toBe("CHECKED_IN");
    expect(result.recordedAtMs).toBe(1_700_000_000_000); // greytHR's time, not the caller's
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("parses the NEW nested greytHR swipe shape (status object, no recordedAtMs)", async () => {
    const sessions = storeWith("greythr:KCC001", "sess-abc");
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        success: true,
        data: {
          action: "sign-in",
          performed: true,
          alreadyDone: false,
          message: "Signed in successfully.",
          swipe: { firstInTime: "09:52 AM", lastOutTime: null, attWorkLocation: 81 },
          status: { signedIn: true, nextAction: "sign-out", firstInTime: "09:52 AM", lastOutTime: null },
        },
        error: null,
      }),
    ) as unknown as typeof fetch;

    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    const result = await a.checkIn("greythr:KCC001", 12_345, undefined, owner("greythr:KCC001"));
    expect(result.ok).toBe(true);
    expect(result.status).toBe("CHECKED_IN");
    // No epoch in greytHR's payload -> fall back to the caller's clock.
    expect(result.recordedAtMs).toBe(12_345);
  });

  it("posts sign-out and maps the status", async () => {
    const sessions = storeWith("u1", "s1");
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(`${BASE}/api/attendance/sign-out`);
      return jsonResponse({
        success: true,
        data: { ok: true, status: "CHECKED_OUT", recordedAtMs: 42 },
        error: null,
      });
    }) as unknown as typeof fetch;

    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    const result = await a.checkOut("u1", 7, undefined, owner("u1"));
    expect(result.ok).toBe(true);
    expect(result.status).toBe("CHECKED_OUT");
    expect(result.recordedAtMs).toBe(42);
  });

  it("returns ok:false (never throws, never calls fetch) when the user has no greytHR session", async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const a = new GreytHrEssAttendanceAdapter({
      baseUrl: BASE,
      sessions: new InMemoryGreytHrSessionStore(),
      fetchFn,
    });
    const result = await a.checkIn("dev:nobody", 123);
    expect(result.ok).toBe(false);
    expect(result.status).toBe("CHECKED_IN");
    expect(result.recordedAtMs).toBe(123); // falls back to the caller's clock
    expect(result.reason).toMatch(/sign in/i);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("drops the session and degrades on a 401 (expired session)", async () => {
    const sessions = storeWith("u1", "stale");
    const fetchFn = vi.fn(async () =>
      jsonResponse(
        { success: false, data: null, error: { code: "UNAUTHORIZED", message: "expired" } },
        401,
      ),
    ) as unknown as typeof fetch;

    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    const result = await a.checkIn("u1", 5, undefined, owner("u1"));

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/expired/i);
    // The dead session is removed so the user is prompted to sign in again.
    expect(sessions.get(owner("u1"))).toBeNull();
  });

  it("degrades gracefully on a network error (returns ok:false, does not throw)", async () => {
    const sessions = storeWith("u1", "s1");
    const fetchFn = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    const result = await a.checkOut("u1", 5, undefined, owner("u1"));
    expect(result.ok).toBe(false);
    expect(result.status).toBe("CHECKED_OUT");
    expect(result.reason).toMatch(/network/i);
  });

  it("getStatus reads /api/attendance/status and maps a live signed-in snapshot", async () => {
    const sessions = storeWith("greythr:KCC001", "sess-abc");
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(`${BASE}/api/attendance/status`);
      expect(init?.method).toBe("GET");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer sess-abc");
      return jsonResponse({
        success: true,
        data: {
          signedIn: true,
          nextAction: "sign-out",
          firstInTime: "2026-06-08T04:15:28.352487",
          lastOutTime: null,
          workLocationId: 81,
          allowLocationSelection: true,
          shift: { name: "9:00 AM -6:30 PM", startTime: "09:00:00", endTime: "18:30:00" },
          locations: [
            { id: 81, code: "OFF", description: "Office" },
            { id: 80, code: "WFH", description: "Work from Home" },
          ],
        },
        error: null,
      });
    }) as unknown as typeof fetch;

    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    const snap = await a.getStatus("greythr:KCC001", owner("greythr:KCC001"));
    expect(snap?.status).toBe("CHECKED_IN");
    // "2026-06-08T04:15:28.352487" is naive UTC -> 09:45:28 IST. Assert the
    // exact UTC epoch so the test is timezone-independent.
    expect(snap?.firstInMs).toBe(Date.parse("2026-06-08T04:15:28.352Z"));
    expect(snap?.lastOutMs).toBeNull();
    expect(snap?.workLocation).toBe("Office");
    expect(snap?.workLocationId).toBe(81);
    expect(snap?.allowLocationSelection).toBe(true);
    expect(snap?.locations).toEqual([
      { id: 81, description: "Office" },
      { id: 80, description: "Work from Home" },
    ]);
    expect(snap?.shiftName).toBe("9:00 AM -6:30 PM");
  });

  it("getStatus maps a signed-out snapshot (signedIn:false with a last-out time)", async () => {
    const sessions = storeWith("u1", "s1");
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        success: true,
        data: {
          signedIn: false,
          lastOutTime: "2026-06-08T14:34:00Z",
          firstInTime: "2026-06-08T04:15:28.352487",
          workLocationId: null,
          allowLocationSelection: false,
          locations: [],
        },
        error: null,
      }),
    ) as unknown as typeof fetch;
    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    const snap = await a.getStatus("u1", owner("u1"));
    expect(snap?.status).toBe("CHECKED_OUT");
    expect(snap?.lastOutMs).toBe(Date.parse("2026-06-08T14:34:00Z"));
    expect(snap?.workLocation).toBeNull();
    expect(snap?.allowLocationSelection).toBe(false);
    expect(snap?.locations).toEqual([]);
  });

  it("posts sign-in with the chosen work location in the body", async () => {
    const sessions = storeWith("u1", "s1");
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
      expect(JSON.parse(String(init?.body))).toEqual({ attLocation: 80 });
      return jsonResponse({
        success: true,
        data: { action: "sign-in", performed: true, status: { signedIn: true } },
        error: null,
      });
    }) as unknown as typeof fetch;
    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    const result = await a.checkIn("u1", 123, { attLocation: 80 }, owner("u1"));
    expect(result.ok).toBe(true);
    expect(result.status).toBe("CHECKED_IN");
  });

  it("posts sign-out WITHOUT a body (no location needed)", async () => {
    const sessions = storeWith("u1", "s1");
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.body).toBeUndefined();
      return jsonResponse({
        success: true,
        data: { action: "sign-out", performed: true, status: { signedIn: false } },
        error: null,
      });
    }) as unknown as typeof fetch;
    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    const result = await a.checkOut("u1", 123, undefined, owner("u1"));
    expect(result.ok).toBe(true);
    expect(result.status).toBe("CHECKED_OUT");
  });

  it("getStatus returns null (and never fetches) when the user has no session", async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const a = new GreytHrEssAttendanceAdapter({
      baseUrl: BASE,
      sessions: new InMemoryGreytHrSessionStore(),
      fetchFn,
    });
    expect(await a.getStatus("nobody")).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    {}, { performed: true }, { performed: true, status: { signedIn: false } },
    { action: "sign-out", performed: true, status: { signedIn: true } },
    { ok: false, status: "CHECKED_IN", recordedAtMs: 456 },
    { ok: true, status: "CHECKED_OUT", recordedAtMs: 456 },
    { performed: false, alreadyDone: true, status: { signedIn: true } },
  ])("requires a matching confirmation before recording a mark locally", async data => {
    const sessions = storeWith("u1", "fixture");
    const fetchFn = vi.fn(async () => jsonResponse({ success: true, data }));
    const adapter = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    expect(await adapter.checkIn("u1", 123, undefined, owner("u1"))).toMatchObject({ ok: false });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it.each([
    {}, { signedIn: "false" }, { signedIn: null },
    { signedIn: true, nextAction: "sign-in" },
    { signedIn: false, allowLocationSelection: true, locations: [] },
    { signedIn: false, locations: [null] },
    { signedIn: false, locations: "missing" },
  ])(
    "does not turn an incomplete provider reply into a confirmed status", async data => {
      const sessions = storeWith("u1", "fixture");
      const adapter = new GreytHrEssAttendanceAdapter({
        baseUrl: BASE, sessions, fetchFn: async () => jsonResponse({ success: true, data }),
      });
      expect(await adapter.getStatus("u1", owner("u1"))).toBeNull();
      expect(adapter.isConnected("u1", owner("u1"))).toBe(true);
    },
  );

  describe.each(["sign-in", "sign-out"] as const)("%s confirmations", action => {
    const signedIn = action === "sign-in";
    const status = { signedIn, nextAction: signedIn ? "sign-out" : "sign-in" };
    function fixture(data: object, overflow = false) {
      const sessions = storeWith("member", "fixture");
      const fetchFn = vi.fn(async () => {
        const text = JSON.stringify({ success: true, data: { action, performed: true, status, ...data } });
        // JSON.stringify(Infinity) becomes null. Exercise the actual JSON parser.
        return new Response(overflow ? text.replace('"overflow"', "1e999") : text);
      });
      const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
      return { fetchFn, mark: () => signedIn ? a.checkIn("member", 123, undefined, owner("member")) : a.checkOut("member", 123, undefined, owner("member")) };
    }

    it("rejects a next action inconsistent with the reported state", async () => {
      const { mark, fetchFn } = fixture({ status: { signedIn, nextAction: action } });
      expect((await mark()).ok).toBe(false);
      expect(fetchFn).toHaveBeenCalledOnce();
    });

    it("rejects overflowing, invalid and unusable timestamps instead of inventing a time", async () => {
      for (const recordedAtMs of ["overflow", null, "123", -1, 9e15]) {
        const { mark } = fixture({ recordedAtMs }, recordedAtMs === "overflow");
        expect((await mark()).ok).toBe(false);
      }
    });

    it("keeps a coherent result and defaults the time only when it was omitted", async () => {
      const expected = signedIn ? "CHECKED_IN" : "CHECKED_OUT";
      expect(await fixture({}).mark()).toEqual({ ok: true, status: expected, recordedAtMs: 123 });
      expect(await fixture({ recordedAtMs: 456 }).mark()).toEqual({ ok: true, status: expected, recordedAtMs: 456 });
    });
  });

  describe.each(["status", "checkIn", "checkOut"] as const)("a delayed %s response", operation => {
    it.each(["expired", "success"] as const)("cannot change a replacement binding or confirm a stale action: %s", async outcome => {
      const sessions = storeWith("member", "synthetic-id");
      let parsing!: () => void, release!: () => void;
      const reading = new Promise<void>(resolve => { parsing = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const response = jsonResponse(outcome === "expired"
        ? { success: false, data: null, error: { code: "SESSION_EXPIRED" } }
        : { success: true, data: operation === "status" ? { signedIn: true } :
          { ok: true, status: operation === "checkIn" ? "CHECKED_IN" : "CHECKED_OUT", recordedAtMs: 100 } },
        outcome === "expired" ? 401 : 200);
      const json = response.json.bind(response);
      vi.spyOn(response, "json").mockImplementationOnce(async () => { parsing(); await gate; return json(); });
      const transport = vi.fn(async () => response);
      const adapter = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn: transport });
      const pending = operation === "status" ? adapter.getStatus("member", owner("member")) : adapter[operation]("member", 100, undefined, owner("member"));
      await reading;
      // Provider IDs may repeat across reconnects. These must still be different bindings.
      const attempt = sessions.beginReconnect(owner("member"))!;
      expect(sessions.completeReconnect(owner("member"), attempt, "synthetic-id")).toBe(true);
      sessions.finish(attempt);
      const current = sessions.get(owner("member"));
      release();
      const result = await pending;
      if (operation === "status") expect(result).toBeNull();
      else expect(result).toMatchObject({ ok: false, reason: "Review current attendance before continuing." });
      expect(sessions.get(owner("member"))).toBe(current);
      expect(adapter.isConnected("member", owner("member"))).toBe(true);
      expect(transport).toHaveBeenCalledOnce();
    });
  });

  it("getStatus drops the session and returns null on a 401", async () => {
    const sessions = storeWith("u1", "stale");
    const fetchFn = vi.fn(async () =>
      jsonResponse({ success: false, data: null, error: { code: "UNAUTHORIZED" } }, 401),
    ) as unknown as typeof fetch;
    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    expect(await a.getStatus("u1", owner("u1"))).toBeNull();
    expect(sessions.get(owner("u1"))).toBeNull();
  });

  it("getStatus degrades to null on a network error (never throws)", async () => {
    const sessions = storeWith("u1", "s1");
    const fetchFn = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const a = new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn });
    await expect(a.getStatus("u1", owner("u1"))).resolves.toBeNull();
  });

  it("lookupEmployee/syncDepartments degrade to null/[] (not part of the swipe path)", async () => {
    const a = new GreytHrEssAttendanceAdapter({
      baseUrl: BASE,
      sessions: new InMemoryGreytHrSessionStore(),
    });
    expect(await a.lookupEmployee("x@y.com")).toBeNull();
    expect(await a.syncDepartments()).toEqual([]);
  });
});

describe("attendance across devices", () => {
  it("rejects an overlapping explicit swipe and cannot publish a read begun before the accepted write", async () => {
    const { AttendanceService } = await import("./attendance.service");
    const a = owner("member"), b = { ...a, loginId: "second-device" };
    const sessions = storeWith("member", "first");
    const permit = sessions.reserveLogin()!;
    expect(sessions.installLogin(b, permit, "second")).toBe(true);
    let startRead!: () => void, releaseRead!: () => void, startWrite!: () => void, releaseWrite!: () => void;
    const readStarted = new Promise<void>(resolve => { startRead = resolve; });
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    const writeStarted = new Promise<void>(resolve => { startWrite = resolve; });
    const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
    const transport = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        startRead(); await readGate;
        return jsonResponse({ success: true, data: { signedIn: false } });
      })
      .mockImplementationOnce(async () => {
        startWrite(); await writeGate;
        return jsonResponse({ success: true, data: { ok: true, status: "CHECKED_IN", recordedAtMs: 123 } });
      });
    const svc = new AttendanceService(new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn: transport }));
    const older = svc.describeStatus("member", undefined, a);
    await readStarted;
    const action = svc.checkIn("member", 123, undefined, undefined, b);
    await writeStarted;
    expect(await svc.checkOut("member", 124, undefined, undefined, a)).toMatchObject({ ok: false });
    expect((await svc.describeStatus("member", undefined, a)).remote).toBeNull();
    releaseWrite();
    expect(await action).toMatchObject({ ok: true });
    releaseRead();
    expect(await older).toMatchObject({ status: "CHECKED_IN", remote: null });
    const receipt = { status: "CHECKED_IN", lastCheckInMs: 123, lastActionAtMs: 123 };
    expect(svc.getState("member")).toMatchObject(receipt);
    expect(transport).toHaveBeenCalledTimes(2);

    // Only a fresh confirmation can replace the receipt's clock. It cannot
    // undo the explicit action or borrow its timestamp for an unknown time.
    transport.mockRejectedValueOnce(new Error("synthetic outage"))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { signedIn: true } }));
    expect(await svc.describeStatus("member", undefined, a)).toMatchObject({ ...receipt, remote: null });
    expect(await svc.describeStatus("member", undefined, a)).toMatchObject({
      ...receipt, lastCheckInMs: null, lastCheckOutMs: null, remote: { status: "CHECKED_IN" },
    });
    expect(transport).toHaveBeenCalledTimes(4);
  });

  const checkedIn = { signedIn: true, firstInTime: "123" };
  const absent = { signedIn: false, firstInTime: null, lastOutTime: null };
  it("does not clear or disclose a cached time when the reader retires during a read", async () => {
    const { AttendanceService } = await import("./attendance.service");
    const a = owner("member"), sessions = storeWith("member", "first");
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: checkedIn }))
      .mockImplementationOnce(async () => {
        sessions.retire(a);
        return jsonResponse({ success: true, data: absent });
      });
    const svc = new AttendanceService(new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn: transport }));
    const first = await svc.describeStatus("member", undefined, a);
    expect(first.stillConfirmed?.()).toBe(true);
    expect(await svc.describeStatus("member", undefined, a)).toEqual({ ...svc.emptyState("member"), remote: null });
    expect(first.stillConfirmed?.()).toBe(false);
    expect(svc.getState("member")).toMatchObject({ status: "CHECKED_IN", lastCheckInMs: 123 });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { early: absent, latest: checkedIn, status: "CHECKED_IN", lastCheckInMs: 123 },
    { early: checkedIn, latest: absent, status: "NOT_CHECKED_IN", lastCheckInMs: null },
  ])("rejects an older successful read after a newer $status snapshot", async ({ early, latest, status, lastCheckInMs }) => {
    const { AttendanceService } = await import("./attendance.service");
    const a = owner("member"), sessions = storeWith("member", "first");
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const transport = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      started(); await gate;
      return jsonResponse({ success: true, data: early });
    }).mockResolvedValueOnce(jsonResponse({ success: true, data: latest }));
    const svc = new AttendanceService(new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn: transport }));
    const old = svc.describeStatus("member", undefined, a);
    await reading;
    const current = await svc.describeStatus("member", undefined, a);
    const expected = { status, lastCheckInMs, lastCheckOutMs: null };
    expect(current).toMatchObject({ ...expected, remote: { status } });
    release();
    expect(await old).toMatchObject({ ...expected, remote: null });
    expect(current.stillConfirmed?.()).toBe(true);
    expect(svc.getState("member")).toMatchObject(expected);
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

it("requires a confirmed current status after an ambiguous explicit action and never resubmits it", async () => {
  const { AttendanceService } = await import("./attendance.service");
  const a = owner("member"), sessions = storeWith("member", "session");
  const transport = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("synthetic outage"))
    .mockResolvedValueOnce(jsonResponse({ success: true, data: { signedIn: false } }))
    .mockResolvedValueOnce(jsonResponse({ success: true, data: { ok: true, status: "CHECKED_IN", recordedAtMs: 124 } }));
  const svc = new AttendanceService(new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn: transport }));
  expect(await svc.checkIn("member", 123, undefined, undefined, a)).toMatchObject({ ok: false });
  expect(await svc.checkIn("member", 123, undefined, undefined, a)).toMatchObject({ ok: false });
  expect(transport).toHaveBeenCalledOnce();
  expect(await svc.describeStatus("member", undefined, a)).toMatchObject({ status: "NOT_CHECKED_IN" });
  expect(await svc.checkIn("member", 124, undefined, undefined, a)).toMatchObject({ ok: true });
  expect(transport.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET", "POST"]);
});

describe("acceptance fence before the first asynchronous boundary", () => {
  it.each(["read", "check-in", "check-out"] as const)("never dispatches an old %s on a replacement binding", async action => {
    const { AttendanceService } = await import("./attendance.service");
    const a = owner("member"), sessions = storeWith("member", "old");
    const transport = vi.fn(async () => jsonResponse({ success: true, data: { signedIn: true } }));
    const svc = new AttendanceService(new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn: transport }));
    const pending = action === "read" ? svc.describeStatus("member", undefined, a)
      : action === "check-in" ? svc.checkIn("member", 100, undefined, undefined, a)
      : svc.checkOut("member", 100, undefined, undefined, a);
    const attempt = sessions.beginReconnect(a)!;
    expect(sessions.completeReconnect(a, attempt, "new")).toBe(true);
    sessions.finish(attempt);
    const result = await pending;
    if (action === "read") expect(result).toMatchObject({ remote: null });
    else expect(result).toMatchObject({ ok: false });
    expect(transport).not.toHaveBeenCalled();
    expect(svc.getState("member").status).toBe("NOT_CHECKED_IN");
    // A new explicit current status is available without replaying anything.
    expect(await svc.describeStatus("member", undefined, a)).toMatchObject({ status: "CHECKED_IN" });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

it("invalidates a previously confirmed view on an uncertain write and hides sibling cached details after retirement", async () => {
  const { AttendanceService } = await import("./attendance.service");
  const a = owner("member"), b = { ...a, loginId: "other-device" };
  const sessions = storeWith("member", "first");
  const permit = sessions.reserveLogin()!;
  expect(sessions.installLogin(b, permit, "second")).toBe(true);
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(jsonResponse({ success: true, data: { signedIn: true, firstInTime: "08:45 AM" } }))
    .mockRejectedValueOnce(new Error("synthetic uncertainty"))
    .mockResolvedValueOnce(jsonResponse({ success: true, data: { signedIn: true, firstInTime: "08:45 AM" } }));
  const svc = new AttendanceService(new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn: transport }));
  const older = await svc.describeStatus("member", undefined, a);
  expect(older.stillConfirmed?.()).toBe(true);
  expect(await svc.checkOut("member", 123, undefined, undefined, b)).toMatchObject({ ok: false });
  expect(older.stillConfirmed?.()).toBe(false);
  expect((await svc.describeStatus("member", undefined, b)).stillConfirmed?.()).toBe(true);
  expect(older.stillConfirmed?.()).toBe(false);
  sessions.retire(a);
  expect(await svc.describeStatus("member", undefined, a)).toEqual({
    userId: "member", status: "NOT_CHECKED_IN", remote: null,
    lastActionAtMs: null, lastCheckInMs: null, lastCheckOutMs: null,
  });
  expect(transport).toHaveBeenCalledTimes(3);
});

it("suppresses a provider confirmation parsed after logout, without revoking a sibling sharing the provider handle", async () => {
  const { AttendanceService } = await import("./attendance.service");
  const a = owner("member"), b = { ...a, loginId: "other-device" }, sessions = storeWith("member", "shared");
  const initial = sessions.reserveLogin()!;
  expect(sessions.installLogin(b, initial, "shared")).toBe(true);
  let parsing!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { parsing = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const response = jsonResponse({ success: true, data: { ok: true, status: "CHECKED_IN", recordedAtMs: 123 } });
  const json = response.json.bind(response);
  vi.spyOn(response, "json").mockImplementationOnce(async () => { parsing(); await gate; return json(); });
  const transport = vi.fn< typeof fetch >().mockResolvedValueOnce(response)
    .mockResolvedValueOnce(jsonResponse({ success: true, data: { signedIn: true } }));
  const svc = new AttendanceService(new GreytHrEssAttendanceAdapter({ baseUrl: BASE, sessions, fetchFn: transport }));
  const pending = svc.checkIn("member", 123, undefined, undefined, a);
  await started;
  sessions.retire(a);
  release();
  expect(await pending).toMatchObject({ ok: false });
  expect(svc.getState("member").status).toBe("NOT_CHECKED_IN");
  expect(sessions.get(b)?.sessionId).toBe("shared");
  expect(await svc.describeStatus("member", undefined, a)).toMatchObject({ remote: null, lastActionAtMs: null });
  // The action may have happened upstream; only a new confirmed read publishes it.
  expect(await svc.describeStatus("member", undefined, b)).toMatchObject({ status: "CHECKED_IN" });
  expect(transport.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET"]);
});
