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
import { InMemoryGreytHrSessionStore, type GreytHrOwner } from "../auth/greythr/greythr-session.store";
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
