// ---------------------------------------------------------------------------
// Auth routes — POST /api/auth/greythr/reconnect.
//
// Verifies the in-place greytHR session refresh: a user who is ALREADY in the
// office (valid PixelOffice JWT) re-enters only their greytHR password to
// repopulate the session store, WITHOUT minting a new office JWT. Identity (the
// Employee No to log in with) is derived from the verified token, never the
// body, so a user can only ever reconnect their OWN account.
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAuthRouter } from "./auth.routes";
import { createHrRouter } from "./hr.routes";
import { AttendanceService } from "../integrations/hr/attendance.service";
import { InMemoryGreytHrSessionStore, greytHrOwner, type GreytHrOwner } from "../auth/greythr/greythr-session.store";
import { GreytHrEssAttendanceAdapter } from "../integrations/hr/greythr-ess-attendance.adapter";
import type { AuthConfig } from "../auth/auth-config";
import { createRolePolicy } from "../auth/rbac";
import { JwtService } from "../auth/jwt.service";
import { InMemoryUserRepository } from "../repositories/user.repository";
import { GreytHrAuthError, GreytHrAuthService } from "../auth/greythr/greythr-auth.service";
import type { GreytHrLoginInput } from "../integrations/greythr/greythr-ess.client";

const SECRET = "reconnect-test-secret";

function makeConfig(): AuthConfig {
  const jwt = new JwtService({ secret: SECRET, warn: () => {} });
  return {
    jwt,
    providers: new Map(),
    roles: createRolePolicy({}),
    defaultDepartment: "Engineering",
    clientAppUrl: "http://localhost:5173",
    authRequired: false,
    stateSecret: jwt.secretForState(),
    allowedEmailDomains: new Set<string>(),
  };
}

/** Records calls and lets each test control the login result. */
interface FakeService {
  service: GreytHrAuthService;
  logins: GreytHrLoginInput[];
  loggedOut: string[];
}

function fakeService(opts: {
  /** userId the login resolves to (defaults to "greythr:<loginId>"). */
  resolvedUserId?: (input: GreytHrLoginInput) => string;
  /** When set, reconnect throws this instead of resolving. */
  throwErr?: Error;
}): FakeService {
  const logins: GreytHrLoginInput[] = [];
  const loggedOut: string[] = [];
  const service = {
    async reconnect(expected: GreytHrOwner, input: GreytHrLoginInput) {
      logins.push(input);
      if (opts.throwErr) throw opts.throwErr;
      const userId = opts.resolvedUserId
        ? opts.resolvedUserId(input)
        : `greythr:${input.loginId}`;
      if (userId !== expected.userId) throw new GreytHrAuthError("Wrong account", 403);
    },
    logout(owner: GreytHrOwner) {
      loggedOut.push(owner.userId);
    },
  } as unknown as GreytHrAuthService;
  return { service, logins, loggedOut };
}

async function boot(config: AuthConfig, svc: GreytHrAuthService, hr?: GreytHrEssAttendanceAdapter): Promise<{ server: Server; base: string }> {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/auth",
    createAuthRouter({
      config,
      users: new InMemoryUserRepository(),
      greytHrLogin: { service: svc, subdomain: "kalvium" },
    }),
  );
  if (hr) app.use("/api/hr", createHrRouter({
    hr, attendance: new AttendanceService(hr), greytHrTenant: "kalvium", resolveSession: () => null, auth: { required: false, jwt: config.jwt },
  }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

describe("POST /api/auth/greythr/reconnect", () => {
  let server: Server;
  afterEach(() => server?.close());

  function tokenFor(config: AuthConfig, sub: string): string {
    return config.jwt.sign({ sub, email: "e@kalvium.com", name: "Emp", role: "member", hrLoginId: "a".repeat(43), hrTenant: "kalvium" });
  }

  it("keeps a new connection after an earlier status request returns 401, without replaying attendance", async () => {
    const config = makeConfig(), sessions = new InMemoryGreytHrSessionStore();
    const account = {
      employeeId: 1, employeeNo: "synthetic", loginId: null, name: "Fixture", email: null, department: null,
      designation: null, location: null, reportingManager: null, company: null, isManager: false, roles: [],
    };
    const login = vi.fn(async () => ({ account, sessionId: "reused-fixture-id" }));
    const service = new GreytHrAuthService({
      client: { login, logout: async () => {}, getAccount: async () => account },
      jwt: config.jwt, users: new InMemoryUserRepository(), roles: config.roles, defaultDepartment: "Engineering", sessions,
    });
    let reading!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { reading = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const transport = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      reading(); await gate;
      return Response.json({ error: { code: "SESSION_EXPIRED" } }, { status: 401 });
    }).mockResolvedValueOnce(Response.json({ success: true, data: { signedIn: true } }));
    const hr = new GreytHrEssAttendanceAdapter({ baseUrl: "https://fixture.invalid", sessions, fetchFn: transport });
    let base: string;
    ({ server, base } = await boot(config, service, hr));
    const headers = { "Content-Type": "application/json" };
    const decision = await fetch(base + "/api/auth/greythr/login", {
      method: "POST", headers, body: JSON.stringify({ loginId: account.employeeNo, password: "fixture" }),
    });
    expect(decision.status).toBe(200);
    const authenticated = { ...headers, Authorization: "Bearer " + (await decision.json()).token };
    const status = () => fetch(base + "/api/hr/status", { headers: authenticated });
    const old = status();
    await started;
    try {
      expect((await fetch(base + "/api/auth/greythr/reconnect", {
        method: "POST", headers: authenticated, body: JSON.stringify({ password: "fixture" }),
      })).status).toBe(200);
    } finally { release(); }
    expect(await (await old).json()).toMatchObject({ greythrConnected: true, statusConfirmed: false });
    expect(await (await status()).json()).toMatchObject({ greythrConnected: true, statusConfirmed: true, status: "CHECKED_IN" });
    expect(login).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls.map(([_, opt]) => opt?.method)).toEqual(["GET", "GET"]);
  });

  it("independently owns two same-employee connections, fences reconnect replies and retires only the caller", async () => {
    const config = makeConfig(), sessions = new InMemoryGreytHrSessionStore();
    const account = {
      employeeId: 1, employeeNo: "member", loginId: null, name: "Fixture", email: null, department: null,
      designation: null, location: null, reportingManager: null, company: null, isManager: false, roles: [],
    };
    const login = vi.fn(async () => ({ account, sessionId: "shared-provider-id" }));
    const logout = vi.fn(async () => {});
    const service = new GreytHrAuthService({
      client: { login, logout, getAccount: async () => account },
      jwt: config.jwt, users: new InMemoryUserRepository(), roles: config.roles, defaultDepartment: "Engineering", sessions,
    });
    const transport = vi.fn(async () => Response.json({ success: true, data: { signedIn: true } }));
    const hr = new GreytHrEssAttendanceAdapter({ baseUrl: "https://fixture.invalid", sessions, fetchFn: transport });
    let base: string;
    ({ server, base } = await boot(config, service, hr));
    const post = (path: string, token?: string, body: object = {}) => fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
      body: JSON.stringify(body),
    });
    const signIn = async () => {
      const result = await post("/api/auth/greythr/login", undefined, { loginId: "member", password: "fixture" });
      expect(result.status).toBe(200);
      return (await result.json()).token as string;
    };
    const a = await signIn(), b = await signIn();
    expect(a).not.toBe(b);
    const get = (path: string, token: string) => fetch(base + path, { headers: { authorization: "Bearer " + token } });
    const status = async (token: string) => (await get("/api/hr/status", token)).json();
    const me = await (await get("/api/auth/me", a)).json();
    expect(me).not.toHaveProperty("hrLoginId");
    expect(me).not.toHaveProperty("hrTenant");
    const legacy = config.jwt.sign({ sub: "greythr:member", name: "Fixture", email: "", role: "member" });
    expect((await get("/api/hr/status", legacy)).status).toBe(403);
    expect((await fetch(base + "/api/hr/status?sessionId=fixture")).status).toBe(401);
    expect(transport).not.toHaveBeenCalled();
    expect(await status(a)).toMatchObject({ greythrConnected: true, statusConfirmed: true });
    expect(await status(b)).toMatchObject({ greythrConnected: true, statusConfirmed: true });

    // Two reconnect attempts for A. The latest accepted response wins.
    let firstStarted!: () => void, firstRelease!: () => void;
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    const gate = new Promise<void>(resolve => { firstRelease = resolve; });
    login.mockImplementationOnce(async () => { firstStarted(); await gate; return { account, sessionId: "obsolete" }; });
    login.mockResolvedValueOnce({ account, sessionId: "newer" });
    const reconnect = (token: string) => post("/api/auth/greythr/reconnect", token, { password: "fixture" });
    const first = reconnect(a);
    await started;
    try { expect((await reconnect(a)).status).toBe(200); } finally { firstRelease(); }
    expect((await first).status).toBe(409);
    expect(await status(a)).toMatchObject({ greythrConnected: true, statusConfirmed: true });

    // An outstanding reconnect cannot resurrect A after logout.
    let secondStarted!: () => void, secondRelease!: () => void;
    const waiting = new Promise<void>(resolve => { secondStarted = resolve; });
    const blocked = new Promise<void>(resolve => { secondRelease = resolve; });
    login.mockImplementationOnce(async () => { secondStarted(); await blocked; return { account, sessionId: "late" }; });
    const pending = reconnect(a);
    await waiting;
    try {
      expect((await post("/api/auth/greythr/logout", a)).status).toBe(200);
      expect((await post("/api/auth/greythr/logout", a)).status).toBe(200);
    } finally { secondRelease(); }
    expect((await pending).status).toBe(409);
    expect((await reconnect(a)).status).toBe(409);
    expect(await status(a)).toMatchObject({ greythrConnected: false, statusConfirmed: false });
    expect(await status(b)).toMatchObject({ greythrConnected: true, statusConfirmed: true });
    let startedRead!: () => void, releaseRead!: () => void;
    const reading = new Promise<void>(resolve => { startedRead = resolve; });
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    transport.mockImplementationOnce(async () => {
      startedRead(); await readGate;
      return Response.json({ success: true, data: { signedIn: true, firstInTime: "08:45 AM" } });
    });
    const valid = status(b);
    await reading;
    try {
      const retired = await status(a);
      expect(retired).toMatchObject({ statusConfirmed: false, greythrConnected: false });
      expect(retired).not.toHaveProperty("lastCheckInMs");
      expect((await post("/api/hr/check-in", a)).status).toBe(502);
    } finally { releaseRead(); }
    expect(await valid).toMatchObject({ statusConfirmed: true, status: "CHECKED_IN", greythrConnected: true });
    expect(logout).not.toHaveBeenCalled();
    expect(login).toHaveBeenCalledTimes(5);
    expect(transport).toHaveBeenCalledTimes(5); // status only; no recycled provider action
  });

  it("does not serialize cached attendance if the fallback owner retires between return and the HTTP response", async () => {
    const config = makeConfig(), sessions = new InMemoryGreytHrSessionStore();
    const account = {
      employeeId: 1, employeeNo: "member", loginId: null, name: "Fixture", email: null, department: null,
      designation: null, location: null, reportingManager: null, company: null, isManager: false, roles: [],
    };
    const service = new GreytHrAuthService({
      client: { login: async () => ({ account, sessionId: "synthetic" }), logout: async () => {}, getAccount: async () => account },
      jwt: config.jwt, users: new InMemoryUserRepository(), roles: config.roles, defaultDepartment: "Engineering", sessions,
    });
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: true, data: { signedIn: true, firstInTime: "2026-06-08T04:15:28.352487" } }))
      .mockRejectedValueOnce(new Error("synthetic transient outage"));
    const hr = new GreytHrEssAttendanceAdapter({ baseUrl: "https://fixture.invalid", sessions, fetchFn: transport });
    let base: string;
    ({ server, base } = await boot(config, service, hr));
    const signIn = await fetch(base + "/api/auth/greythr/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ loginId: "member", password: "fixture" }),
    });
    expect(signIn.status).toBe(200);
    const token = (await signIn.json()).token as string;
    const getStatus = () => fetch(base + "/api/hr/status", { headers: { authorization: "Bearer " + token } });
    expect(await (await getStatus()).json()).toMatchObject({
      status: "CHECKED_IN", statusConfirmed: true, greythrConnected: true,
    });
    const real = AttendanceService.prototype.describeStatus;
    let fallback: Awaited<ReturnType<AttendanceService["describeStatus"]>> | undefined;
    const spy = vi.spyOn(AttendanceService.prototype, "describeStatus").mockImplementationOnce(async function (this: AttendanceService, ...args) {
      const view = await real.apply(this, args);
      fallback = view;
      queueMicrotask(() => sessions.retire(greytHrOwner(config.jwt.verify(token), "kalvium")!));
      return view;
    });
    try {
      const disconnected = await (await getStatus()).json();
      expect(fallback).toMatchObject({ status: "CHECKED_IN", remote: null });
      expect(fallback?.lastCheckInMs).toBe(Date.parse("2026-06-08T04:15:28.352Z"));
      expect(disconnected).toMatchObject({ status: "NOT_CHECKED_IN", statusConfirmed: false, greythrConnected: false, lastActionAtMs: null });
      expect(disconnected).not.toHaveProperty("lastCheckInMs");
      expect(disconnected).not.toHaveProperty("lastCheckOutMs");
    } finally { spy.mockRestore(); }
  });

  it("401 without a bearer token", async () => {
    const config = makeConfig();
    const fake = fakeService({});
    let base: string;
    ({ server, base } = await boot(config, fake.service));
    const res = await fetch(`${base}/api/auth/greythr/reconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pw" }),
    });
    expect(res.status).toBe(401);
    expect(fake.logins).toHaveLength(0);
  });

  it("400 when the identity is not a greytHR account", async () => {
    const config = makeConfig();
    const fake = fakeService({});
    let base: string;
    ({ server, base } = await boot(config, fake.service));
    const res = await fetch(`${base}/api/auth/greythr/reconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(config, "google:abc")}` },
      body: JSON.stringify({ password: "pw" }),
    });
    expect(res.status).toBe(400);
    expect(fake.logins).toHaveLength(0);
  });

  it("400 when the password is missing", async () => {
    const config = makeConfig();
    const fake = fakeService({});
    let base: string;
    ({ server, base } = await boot(config, fake.service));
    const res = await fetch(`${base}/api/auth/greythr/reconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(config, "greythr:KCC123")}` },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(fake.logins).toHaveLength(0);
  });

  it("reconnects with the Employee No derived from the token (not the body)", async () => {
    const config = makeConfig();
    const fake = fakeService({});
    let base: string;
    ({ server, base } = await boot(config, fake.service));
    const res = await fetch(`${base}/api/auth/greythr/reconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(config, "greythr:KCC123")}` },
      // A spoofed loginId in the body must be ignored.
      body: JSON.stringify({ password: "pw", loginId: "KCC999" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(fake.logins).toHaveLength(1);
    expect(fake.logins[0].loginId).toBe("KCC123");
    expect(fake.logins[0].subdomain).toBe("kalvium");
  });

  it("403 without touching another account's session", async () => {
    const config = makeConfig();
    const fake = fakeService({ resolvedUserId: () => "greythr:OTHER" });
    let base: string;
    ({ server, base } = await boot(config, fake.service));
    const res = await fetch(`${base}/api/auth/greythr/reconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(config, "greythr:KCC123")}` },
      body: JSON.stringify({ password: "pw" }),
    });
    expect(res.status).toBe(403);
    expect(fake.loggedOut).toEqual([]);
  });
});
