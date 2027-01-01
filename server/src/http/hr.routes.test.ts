// ---------------------------------------------------------------------------
// HR routes — identity / IDOR tests.
//
// Verifies that under AUTH_REQUIRED the acting user is taken from the verified
// JWT and a body-supplied sessionId cannot impersonate another user, while the
// zero-config dev path still resolves identity from a live sessionId.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHrRouter, type SessionUser } from "./hr.routes";
import { AttendanceService } from "../integrations/hr/attendance.service";
import { GreytHrEssAttendanceAdapter } from "../integrations/hr/greythr-ess-attendance.adapter";
import { InMemoryGreytHrSessionStore } from "../auth/greythr/greythr-session.store";
import { MockGreytHrAdapter } from "../integrations/hr/mock-greythr.adapter";
import type { AttendanceResult, HrAdapter } from "../integrations/hr/hr-adapter";
import { JwtService } from "../auth/jwt.service";

function makeApp(deps: Parameters<typeof createHrRouter>[0]): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/hr", createHrRouter(deps));
  return app;
}

async function boot(app: express.Express): Promise<{ server: Server; base: string }> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

describe("HR routes — auth required (IDOR closed)", () => {
  let server: Server;
  let base: string;
  let attendance: AttendanceService;
  const jwt = new JwtService({ secret: "hr-test-secret", warn: () => {} });

  // A live session table the resolver reads from. The "victim" has a live
  // Colyseus session whose id is broadcast to everyone in the real protocol.
  const sessions: Record<string, SessionUser> = {
    "victim-session": { userId: "victim", name: "Victim", email: "victim@x.dev" },
    "attacker-session": { userId: "attacker", name: "Attacker", email: "attacker@x.dev" },
  };

  beforeEach(async () => {
    attendance = new AttendanceService(new MockGreytHrAdapter());
    const app = makeApp({
      attendance,
      hr: new MockGreytHrAdapter(),
      resolveSession: (sid) => sessions[sid] ?? null,
      auth: { jwt, required: true },
      now: () => 1000,
    });
    ({ server, base } = await boot(app));
  });

  afterEach(() => {
    server.close();
  });

  it("rejects an unauthenticated check-in (no token) with 401", async () => {
    const res = await fetch(`${base}/api/hr/check-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "victim-session" }),
    });
    expect(res.status).toBe(401);
    // The victim must not have been checked in.
    expect(attendance.getState("victim").status).toBe("NOT_CHECKED_IN");
  });

  it("checks in the TOKEN subject, ignoring a victim sessionId in the body", async () => {
    const token = jwt.sign({
      sub: "attacker",
      email: "attacker@x.dev",
      name: "Attacker",
      role: "member",
    });
    const res = await fetch(`${base}/api/hr/check-in`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      // Attacker supplies the victim's broadcast sessionId.
      body: JSON.stringify({ sessionId: "victim-session" }),
    });
    // Rejected because the supplied session belongs to a different user.
    expect(res.status).toBe(403);
    expect(attendance.getState("victim").status).toBe("NOT_CHECKED_IN");
    expect(attendance.getState("attacker").status).toBe("NOT_CHECKED_IN");
  });

  it("checks in the authenticated user when no/own sessionId is supplied", async () => {
    const token = jwt.sign({
      sub: "attacker",
      email: "attacker@x.dev",
      name: "Attacker",
      role: "member",
    });
    const res = await fetch(`${base}/api/hr/check-in`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("CHECKED_IN");
    expect(attendance.getState("attacker").status).toBe("CHECKED_IN");
    // The victim is untouched.
    expect(attendance.getState("victim").status).toBe("NOT_CHECKED_IN");
  });

  it("status reflects the token subject, not a supplied sessionId", async () => {
    await attendance.checkIn("attacker", 500);
    const token = jwt.sign({
      sub: "attacker",
      email: "attacker@x.dev",
      name: "Attacker",
      role: "member",
    });
    const res = await fetch(`${base}/api/hr/status?sessionId=victim-session`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });
});

describe("HR routes — dev path (no auth)", () => {
  let server: Server;
  let base: string;
  let attendance: AttendanceService;

  const sessions: Record<string, SessionUser> = {
    "alice-session": { userId: "alice", name: "Alice", email: "alice@x.dev" },
  };

  beforeEach(async () => {
    attendance = new AttendanceService(new MockGreytHrAdapter());
    const app = makeApp({
      attendance,
      hr: new MockGreytHrAdapter(),
      resolveSession: (sid) => sessions[sid] ?? null,
      now: () => 1000,
    });
    ({ server, base } = await boot(app));
  });

  afterEach(() => {
    server.close();
  });

  it("resolves identity from a live sessionId (open dev console)", async () => {
    const res = await fetch(`${base}/api/hr/check-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "alice-session" }),
    });
    expect(res.status).toBe(200);
    expect(attendance.getState("alice").status).toBe("CHECKED_IN");
  });

  it("400s when no sessionId is supplied", async () => {
    const res = await fetch(`${base}/api/hr/check-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("404s for an unknown sessionId", async () => {
    const res = await fetch(`${base}/api/hr/check-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "ghost" }),
    });
    expect(res.status).toBe(404);
  });

  it("omits portalUrl from status when not configured (mock path)", async () => {
    const res = await fetch(`${base}/api/hr/status?sessionId=alice-session`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("portalUrl");
  });

  it("omits check-in/out times before any action", async () => {
    const res = await fetch(`${base}/api/hr/status?sessionId=alice-session`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("lastCheckInMs");
    expect(body).not.toHaveProperty("lastCheckOutMs");
  });

  it("includes lastCheckInMs after a check-in (sourced from the adapter)", async () => {
    await fetch(`${base}/api/hr/check-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "alice-session" }),
    });
    const res = await fetch(`${base}/api/hr/status?sessionId=alice-session`);
    const body = (await res.json()) as { lastCheckInMs?: number; lastCheckOutMs?: number };
    // The mock echoes the route clock (now: () => 1000).
    expect(body.lastCheckInMs).toBe(1000);
    expect(body).not.toHaveProperty("lastCheckOutMs");
  });

  it("includes both times after a check-in then check-out, preserving the check-in time", async () => {
    await fetch(`${base}/api/hr/check-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "alice-session" }),
    });
    await fetch(`${base}/api/hr/check-out`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "alice-session" }),
    });
    const res = await fetch(`${base}/api/hr/status?sessionId=alice-session`);
    const body = (await res.json()) as { lastCheckInMs?: number; lastCheckOutMs?: number };
    expect(body.lastCheckInMs).toBe(1000);
    expect(body.lastCheckOutMs).toBe(1000);
  });
});

describe("HR routes — portalUrl surfaced when configured", () => {
  let server: Server;
  let base: string;
  const sessions: Record<string, SessionUser> = {
    "alice-session": { userId: "alice", name: "Alice", email: "alice@x.dev" },
  };
  const PORTAL = "https://kalvium.greythr.com/v3/portal/ess/home";

  beforeEach(async () => {
    const app = makeApp({
      attendance: new AttendanceService(new MockGreytHrAdapter()),
      hr: new MockGreytHrAdapter(),
      resolveSession: (sid) => sessions[sid] ?? null,
      portalUrl: PORTAL,
      now: () => 1000,
    });
    ({ server, base } = await boot(app));
  });

  afterEach(() => {
    server.close();
  });

  it("includes portalUrl in the status response", async () => {
    const res = await fetch(`${base}/api/hr/status?sessionId=alice-session`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { portalUrl?: string };
    expect(body.portalUrl).toBe(PORTAL);
  });
});

// ---------------------------------------------------------------------------
// greythrConnected signal: drives the proactive reconnect banner. Present only
// for greytHR identities and only when the adapter exposes isConnected().
// ---------------------------------------------------------------------------

/** Minimal HR adapter that reports a fixed connection state. */
class FixedConnAdapter implements HrAdapter {
  constructor(private readonly connected: boolean) {}
  async lookupEmployee(): Promise<null> {
    return null;
  }
  async syncDepartments(): Promise<[]> {
    return [];
  }
  async checkIn(_id: string, atMs: number): Promise<AttendanceResult> {
    return { ok: true, recordedAtMs: atMs, status: "CHECKED_IN" };
  }
  async checkOut(_id: string, atMs: number): Promise<AttendanceResult> {
    return { ok: true, recordedAtMs: atMs, status: "CHECKED_OUT" };
  }
  isConnected(): boolean {
    return this.connected;
  }
}

describe("HR routes — greythrConnected signal", () => {
  let server: Server;

  afterEach(() => server?.close());

  async function statusBody(
    hr: HrAdapter,
    sessionUser: SessionUser,
  ): Promise<Record<string, unknown>> {
    const app = makeApp({
      attendance: new AttendanceService(hr),
      hr,
      resolveSession: () => sessionUser,
    });
    let base: string;
    ({ server, base } = await boot(app));
    const res = await fetch(`${base}/api/hr/status?sessionId=s`);
    return (await res.json()) as Record<string, unknown>;
  }

  const greytHrUser: SessionUser = {
    userId: "greythr:KCC123",
    name: "Emp",
    email: "e@kalvium.com",
  };

  it("distinguishes a cached response from a confirmed status while the provider is unavailable", async () => {
    class Unavailable extends FixedConnAdapter {
      async getStatus() { return null; }
    }
    const body = await statusBody(new Unavailable(true), greytHrUser);
    expect(body).toMatchObject({ greythrConnected: true, statusConfirmed: false });
  });

  it("confirms a current read including a change from another session", async () => {
    class Live extends FixedConnAdapter {
      async getStatus() {
        return {
          status: "CHECKED_IN" as const, firstInMs: 123, lastOutMs: null, workLocation: null,
          workLocationId: null, allowLocationSelection: false, locations: [], shiftName: null,
        };
      }
    }
    const body = await statusBody(new Live(true), greytHrUser);
    expect(body).toMatchObject({ statusConfirmed: true, status: "CHECKED_IN", lastCheckInMs: 123 });
  });

  it("publishes only the times in the current confirmed provider snapshot", async () => {
    const { userId } = greytHrUser;
    const hrOwner = { userId, loginId: "fixture", tenant: "example", expiresAt: Date.now() + 60_000 };
    const sessions = new InMemoryGreytHrSessionStore();
    expect(sessions.installLogin(hrOwner, sessions.reserveLogin()!, "fixture")).toBe(true);
    const fetchFn = vi.fn<typeof fetch>();
    const hr = new GreytHrEssAttendanceAdapter({ baseUrl: "https://hr.example", sessions, fetchFn });
    const attendance = new AttendanceService(hr);
    const onChange = vi.fn();
    attendance.on("attendance", onChange);
    const app = makeApp({ attendance, hr, resolveSession: () => ({ ...greytHrUser, hrOwner }) });
    const running = await boot(app);
    server = running.server;
    async function read(data: unknown) {
      fetchFn.mockResolvedValueOnce(Response.json({ success: true, data }));
      const res = await fetch(`${running.base}/api/hr/status?sessionId=s`);
      expect(res.status).toBe(200);
      return res.json();
    }

    const confirmed = { userId, greythrConnected: true, statusConfirmed: true, lastActionAtMs: null };
    const first = "2026-04-08T09:00:00Z", last = "2026-04-08T17:00:00Z";
    const previous = { ...confirmed, status: "CHECKED_OUT", lastCheckInMs: Date.parse(first), lastCheckOutMs: Date.parse(last) };
    expect(await read({ signedIn: false, firstInTime: first, lastOutTime: last })).toEqual(previous);
    // An invalid status envelope is an unconfirmed fallback, not a new shift.
    expect(await read({ signedIn: "no" })).toEqual({ ...previous, statusConfirmed: false });
    expect(await read({ signedIn: false, firstInTime: null, lastOutTime: null }))
      .toEqual({ ...confirmed, status: "NOT_CHECKED_IN" });
    expect(attendance.getState(userId)).toMatchObject({ lastCheckInMs: null, lastCheckOutMs: null });

    const start = "2026-04-09T22:00:00+05:30", end = "2026-04-10T06:00:00+05:30";
    const shift = { signedIn: false, firstInTime: start, lastOutTime: end };
    expect(await read(shift)).toEqual({
      ...confirmed, status: "CHECKED_OUT", lastCheckInMs: Date.parse(start), lastCheckOutMs: Date.parse(end),
    });
    expect(await read({ ...shift, signedIn: true, lastOutTime: null }))
      .toEqual({ ...confirmed, status: "CHECKED_IN", lastCheckInMs: Date.parse(start) });
    expect(await read({ ...shift, firstInTime: null }))
      .toEqual({ ...confirmed, status: "CHECKED_OUT", lastCheckOutMs: Date.parse(end) });
    expect(await read(shift)).toMatchObject({ lastCheckInMs: Date.parse(start), lastCheckOutMs: Date.parse(end) });
    expect(await read({ signedIn: false, firstInTime: "invalid", lastOutTime: "06:00" }))
      .toEqual({ ...confirmed, status: "CHECKED_OUT" });
    expect(fetchFn).toHaveBeenCalledTimes(8);
    for (const [url, init] of fetchFn.mock.calls) {
      expect(url).toBe("https://hr.example/api/attendance/status");
      expect(init?.method).toBe("GET");
    }
    expect(onChange).not.toHaveBeenCalled();
  });

  it("reports greythrConnected:true for a connected greytHR user", async () => {
    const body = await statusBody(new FixedConnAdapter(true), greytHrUser);
    expect(body.greythrConnected).toBe(true);
  });

  it("reports greythrConnected:false when the session is gone", async () => {
    const body = await statusBody(new FixedConnAdapter(false), greytHrUser);
    expect(body.greythrConnected).toBe(false);
  });

  it("omits greythrConnected for a non-greytHR identity", async () => {
    const body = await statusBody(new FixedConnAdapter(false), {
      userId: "google:abc",
      name: "G",
      email: "g@x.dev",
    });
    expect(body).not.toHaveProperty("greythrConnected");
  });

  it("omits greythrConnected when the adapter has no isConnected (mock)", async () => {
    const body = await statusBody(new MockGreytHrAdapter(), greytHrUser);
    expect(body.statusConfirmed).toBe(true);
    expect(body).not.toHaveProperty("greythrConnected");
  });
});
