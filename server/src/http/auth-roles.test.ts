import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Client } from "colyseus";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { S2C, type WelcomePayload } from "@pixeloffice/shared";
import { buildAuthConfig, type AuthConfig } from "../auth/auth-config";
import { companyId } from "../auth/company/identity";
import { companyPolicy } from "../auth/company/registration";
import { CompanySignIn } from "../auth/company/sign-in.service";
import { DevAuthProvider } from "../auth/auth-provider";
import { GreytHrAuthService } from "../auth/greythr/greythr-auth.service";
import { JwtAuthProvider } from "../auth/jwt-auth.provider";
import type { Role } from "../auth/jwt.service";
import { createAdminGuard } from "../auth/middleware";
import type { OAuthIdentity, OAuthProvider, OAuthProviderId } from "../auth/oauth-provider";
import { createState, verifyState } from "../auth/oauth-state";
import { createRolePolicy } from "../auth/rbac";
import { container, initContainer } from "../container";
import type { GreytHrAccount } from "../integrations/greythr/greythr-ess.client";
import { InMemoryUserRepository } from "../repositories/user.repository";
import { OfficeRoom } from "../rooms/office.room";
import { createAuthRouter } from "./auth.routes";

const email = "shared@example.invalid";

describe("deployment role grants across sign-in, protected HTTP and room welcome", () => {
  let server: Server, base: string, room: OfficeRoom, config: AuthConfig, users: InMemoryUserRepository;
  let account: GreytHrAccount;
  const exchange = vi.fn(async (id: OAuthProviderId, subject: string, _nonce?: string): Promise<OAuthIdentity> =>
    ({ name: "Example", subject, email, grantProvider: id }));

  beforeEach(async () => {
    await initContainer({});
    users = new InMemoryUserRepository();
    vi.spyOn(container, "users", "get").mockReturnValue(users);
    config = buildAuthConfig({
      JWT_SECRET: "synthetic-signing-key", AUTH_REQUIRED: "true", ALLOWED_EMAIL_DOMAINS: "example.invalid",
      OFFICE_OWNER_IDS: "google:Exact,microsoft:Eligible", OFFICE_ADMIN_IDS: "microsoft:Admin",
      ADMIN_EMAILS: email,
    });
    exchange.mockClear();
    for (const id of ["google", "microsoft"] as const) {
      const provider: OAuthProvider = {
        id, label: id,
        authorizationUrl: (state, nonce) => "https://provider.invalid/start?" + new URLSearchParams({ state, nonce: nonce! }),
        exchangeCode: (code, nonce) => exchange(id, code, nonce),
      };
      config.providers.set(id, provider);
    }
    const jwtAuth = new JwtAuthProvider({
      jwt: config.jwt, defaultDepartment: config.defaultDepartment,
      fallback: new DevAuthProvider(), authRequired: config.authRequired,
    });
    vi.spyOn(container.auth, "authenticate").mockImplementation(options => jwtAuth.authenticate(options));
    account = {
      employeeId: 100, employeeNo: "Exact", loginId: "Exact", name: "Member", email,
      department: "Design", designation: null, location: null, reportingManager: null,
      company: null, isManager: false, roles: [],
    };
    const service = new GreytHrAuthService({
      ...config, users,
      client: {
        async login() { return { sessionId: "synthetic", account }; },
        async getAccount() { return account; },
        async logout() {},
      },
    });
    const app = express();
    app.use(express.json());
    // The two deployments share the test JWT verifier and role settings.
    // Only the HR deployment mounts the exclusive employee sign-in mode.
    app.use("/api/auth", createAuthRouter({ config, users }));
    app.use("/hr-office", createAuthRouter({ config, users, greytHrLogin: { service, subdomain: "example" } }));
    app.get("/manage", createAdminGuard(config.jwt, config.authRequired), (_req, res) => { res.sendStatus(204); });
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    room = new OfficeRoom();
    room.autoDispose = false;
    room.setPatchRate(null);
    vi.spyOn(room, "broadcast").mockImplementation(() => {});
  });

  afterEach(() => {
    for (const client of room.clients) room.onLeave(client);
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
    server.close();
    vi.restoreAllMocks();
  });

  const callback = (id: OAuthProviderId, state: string, code: string) => fetch(
    base + "/api/auth/" + id + "/callback?" + new URLSearchParams({ state, code }), { redirect: "manual" },
  );

  async function login(id: OAuthProviderId, subject: string) {
    const response = await fetch(base + "/api/auth/" + id + "/login", { redirect: "manual" });
    const { searchParams } = new URL(response.headers.get("location")!);
    const state = searchParams.get("state")!;
    const nonce = searchParams.get("nonce");
    expect(verifyState(state, config.stateSecret)).toMatchObject({ provider: id, nonce });
    const result = await callback(id, state, subject);
    expect(exchange).toHaveBeenLastCalledWith(id, subject, nonce);
    expect(result.headers.get("cache-control")).toBe("no-store");
    const token = new URL(result.headers.get("location")!).hash.slice("#token=".length);
    expect(config.jwt.verify(token).sub).toBe(id + ":" + subject);
    return token;
  }

  async function check(token: string, role: Role, eligible?: boolean) {
    const headers = { Authorization: "Bearer " + token };
    const me = await fetch(base + "/api/auth/me", { headers });
    expect(me.headers.get("cache-control")).toBe("no-store");
    const profile = await me.json();
    expect(profile.role).toBe(role);
    expect(profile.accountIdEligible).toBe(eligible);
    const manage = role !== "member";
    expect((await fetch(base + "/manage", { headers })).status).toBe(manage ? 204 : 403);
    const send = vi.fn();
    const client = { sessionId: "seat" + room.clients.length, send } as unknown as Client;
    room.clients.push(client);
    await room.onJoin(client, { token, role: "superadmin", accountIdEligible: true, canManageOffice: true });
    room.clock.tick();
    const welcome = send.mock.calls.find(([type]) => type === S2C.WELCOME)![1] as WelcomePayload;
    expect(welcome.self.userId).toBe(profile.sub);
    expect(welcome.canManageOffice).toBe(manage);
    expect(welcome.accountIdEligible).toBe(eligible);
    expect(JSON.stringify([welcome.self, ...welcome.players])).not.toMatch(/accountIdEligible|canManageOffice|@example/);
  }

  it("keeps equal subjects and emails separate and applies only the eligible provider's grants", async () => {
    await check(await login("google", "Exact"), "superadmin", true);
    await check(await login("microsoft", "Exact"), "member", true);
    await check(await login("microsoft", "Eligible"), "superadmin", true);
    await check(await login("microsoft", "Admin"), "admin", true);
    // A different Google account can still qualify under the legacy verified-email policy.
    await check(await login("google", "Other"), "admin", true);
    const body = await (await fetch(base + "/api/auth/config")).text();
    expect(body).not.toMatch(/google:Exact|microsoft:Admin|shared@|OFFICE_OWNER_IDS/);
  });

  it("prevents ordinary OAuth entry when HR-only routes are enabled", async () => {
    const info = await (await fetch(base + "/hr-office/config")).json();
    expect(info.providers).toEqual([]);
    expect(info.greythr.enabled).toBe(true);
    for (const id of ["google", "microsoft"]) for (const action of ["login", "callback"]) {
      const response = await fetch(base + "/hr-office/" + id + "/" + action, { redirect: "manual" });
      expect(response.status).toBe(404);
    }
    expect(exchange).not.toHaveBeenCalled();
  });

  it("uses the exact company identity across protected HTTP, profile and welcome", async () => {
    const issuer = "https://id.example.test";
    config.roles = createRolePolicy({
      ADMIN_EMAILS: email, OFFICE_OWNER_IDS: companyId(issuer, "Owner"), OFFICE_ADMIN_IDS: companyId(issuer, "Admin"),
    });
    for (const [source, subject, role] of [
      [issuer, "Owner", "superadmin"], [issuer, "Admin", "admin"], [issuer, "owner", "member"],
      ["https://different.example.test", "Owner", "member"],
    ] as const) {
      const registration = companyPolicy({
        OIDC_ENABLED: "true", OIDC_ISSUER: source, OIDC_CLIENT_ID: "office", OIDC_CLIENT_SECRET: "fixture",
        OIDC_ALLOWED_SUBJECTS: JSON.stringify([subject]), OAUTH_REDIRECT_BASE: "https://office.example.test",
      }).registration!;
      const service = new CompanySignIn({
        auth: config, users, registration,
        provider: { offer: async () => ({
          authorizationUrl: source, redeem: async () => ({ id: companyId(source, subject), name: "Member", email }),
        }) },
      });
      const { state, browser, proof } = (await service.start())!;
      const response = await service.callback(state, browser, { code: "fixture" });
      if (!response || !("ticket" in response)) throw new Error("Missing handoff");
      const result = await service.finish(state, browser, proof, response.ticket);
      if (!result.consumed || !result.session) throw new Error("Missing session");
      await check(result.session.token, role, true);
    }
    expect(await users.all()).toHaveLength(4);
  });

  it("retains the legacy Microsoft profile without granting on a fallback ID or email", async () => {
    exchange.mockResolvedValueOnce({ name: "Example", email, subject: "Eligible" });
    await check(await login("microsoft", "Eligible"), "member", false);
    expect(await users.findById("microsoft:Eligible")).toMatchObject({ name: "Example" });
  });

  it("rejects wrong-provider, pre-migration and Calendar state before the exchange", async () => {
    for (const input of [{ provider: "microsoft" as const }, {}, { userId: "google:Exact" },
      { userId: "google:Exact", provider: "google" as const }]) {
      const response = await callback("google", createState(config.stateSecret, input), "Exact");
      expect(response.status).toBe(400);
    }
    expect(exchange).not.toHaveBeenCalled();
    expect(await users.findById("google:Exact")).toBeNull();
  });

  it("checks the domain before a matching owner can sign in or create a profile", async () => {
    exchange.mockResolvedValueOnce({
      subject: "Exact", name: "Test", email: "external@other.invalid", grantProvider: "google",
    });
    const state = createState(config.stateSecret, { provider: "google" });
    expect((await callback("google", state, "Exact")).headers.get("location")).toMatch(/#error=domain_not_allowed$/);
    expect(await users.findById("google:Exact")).toBeNull();
  });

  it("retains signed claims through a policy change and applies new grants at the next sign-in", async () => {
    const prior = await login("google", "Exact");
    config.roles = createRolePolicy({});
    await check(prior, "superadmin", true);
    await check(await login("google", "Exact"), "member", true);
    expect(config.jwt.verify(prior).role).toBe("superadmin");
  });

  it.each([
    [email, false, "admin"], ["other@example.invalid", true, "admin"], ["other@example.invalid", false, "member"],
  ] as const)("preserves HR policy for %s with manager %s", async (address, manager, role) => {
    account.email = address;
    account.isManager = manager;
    const response = await fetch(base + "/hr-office/greythr/login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ loginId: "Exact", password: "fixture", role: "superadmin" }),
    });
    const { token } = await response.json();
    expect(config.jwt.verify(token).sub).toBe("greythr:Exact");
    await check(token, role);
  });
});
