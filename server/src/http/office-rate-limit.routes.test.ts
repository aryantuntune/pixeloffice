// Actual application router mounts: nested Express routers can consume an
// extra slash after the mount, even if a literal route inside is strict.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAuthConfig, type AuthConfig } from "../auth/auth-config";
import { createRolePolicy } from "../auth/rbac";
import { JwtService } from "../auth/jwt.service";
import { companyPolicy } from "../auth/company/registration";
import { CompanySignIn } from "../auth/company/sign-in.service";
import { companyId } from "../auth/company/identity";
import type { GreytHrAuthService } from "../auth/greythr/greythr-auth.service";
import { InMemoryUserRepository } from "../repositories/user.repository";
import { createAuthRouter } from "./auth.routes";
import { createCompanyRouter } from "./company.routes";
import { createAdminRouter } from "./admin.routes";
import { createOfficeRateLimiter } from "./rate-limit";

const key = createHash("sha256").update("public office rate mounting fixture").digest("hex");
const jwt = new JwtService({ secret: key });
const sign = () => jwt.sign({ sub: "fixture", email: "synthetic@example.invalid", name: "Synthetic", role: "member" });
const issuer = "https://issuer.example.invalid";
const member = { id: companyId(issuer, "Sub"), name: "Synthetic", email: "alias@example.invalid" };
const servers = new Set<Server>();

async function boot() {
  const app = express();
  app.set("trust proxy", "loopback");
  const gate = createOfficeRateLimiter({ capacity: 1, now: () => 0, verifySubject: token => jwt.tryVerify(token)?.sub ?? null });
  app.use("/api", gate);
  const server = createServer(app);
  servers.add(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const host = "127.0.0.1:" + (server.address() as AddressInfo).port;
  const base = "http://" + host;
  const send = (path: string, method = "GET", headers: Record<string, string> = {}, body?: string) =>
    fetch(base + path, { method, headers, body, redirect: "manual" });
  return { app, gate, base, origin: "https://" + host, send };
}
afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  servers.clear();
});
const config = (providers: AuthConfig["providers"] = new Map()): AuthConfig => ({
  jwt, providers, roles: createRolePolicy({}), defaultDepartment: "Engineering",
  clientAppUrl: "http://localhost:5173", authRequired: true, stateSecret: jwt.secretForState(),
  allowedEmailDomains: new Set(),
});
const auth = () => ({ Authorization: "Bearer " + sign() });

describe("ambiguous original paths cannot dispatch through a different rate lane", () => {
  it("blocks the actual legacy OAuth login after enrollment exhaustion, including nested HEAD aliases", async () => {
    const f = await boot();
    const authorize = vi.fn(() => "https://idp.example.invalid/auth?fixture=1");
    const providers: AuthConfig["providers"] = new Map([["google", {
      id: "google", label: "Fixture", authorizationUrl: authorize,
      exchangeCode: async () => { throw Error("No provider exchanges"); },
    }]]);
    f.app.use(express.json());
    f.app.use("/api/auth", createAuthRouter({ config: config(providers), users: new InMemoryUserRepository() }));
    for (let i = 0; i < 4; i++) {
      // Duplicate slash inside a query parameter is not a malformed route.
      expect((await f.send("/api/auth/google/login?fixture=https://example.invalid/a")).status).toBe(302);
    }
    expect((await f.send("/api/auth/google/login", "HEAD", auth())).status).toBe(429);
    expect((await f.send("/api/auth//google/login", "HEAD", auth())).status).toBe(400);
    expect((await f.send("/api//auth/google/login", "GET", auth())).status).toBe(429);
    expect(authorize).toHaveBeenCalledTimes(4);
    expect(f.gate.bucketCounts().verification).toEqual([0]);
  });

  it("blocks a fifth actual company sign-in start at the nested company mount", async () => {
    const f = await boot();
    const env = {
      OIDC_ENABLED: "true", OIDC_ISSUER: issuer, OIDC_ALLOWED_SUBJECTS: '["Sub"]',
      OIDC_CLIENT_ID: "fixture-office", OIDC_CLIENT_SECRET: "fixture-private",
      OAUTH_REDIRECT_BASE: f.origin, JWT_SECRET: key, OFFICE_OWNER_IDS: member.id,
    };
    const policy = companyPolicy(env, () => {});
    const authConfig = buildAuthConfig(env, policy);
    const users = new InMemoryUserRepository();
    const offer = vi.fn(async () => ({ authorizationUrl: issuer, redeem: async () => member }));
    const service = new CompanySignIn({ auth: authConfig, users, registration: policy.registration, provider: { offer } });
    f.app.use("/api/auth/company", createCompanyRouter(service));
    f.app.use(express.json());
    f.app.use("/api/auth", createAuthRouter({ config: authConfig, users, companySignIn: service }));
    const headers = { "content-type": "application/json", "x-forwarded-proto": "https",
      origin: f.origin, "x-pixeloffice-company": "1", ...auth() };
    const post = (path: string) => f.send(path, "POST", headers, "{}");
    for (let i = 0; i < 4; i++) expect((await post("/api/auth/company/start")).status).toBe(200);
    expect((await post("/api/auth/company/start")).status).toBe(429);
    const refused = await post("/api/auth/company//start");
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "invalid_api_route" });
    expect((await post("/api/auth//company/start")).status).toBe(429);
    expect(offer).toHaveBeenCalledTimes(4);
    expect(await users.all()).toEqual([]);
  });

  it("does not admit a second greytHR credential attempt through an anonymous alias", async () => {
    const f = await boot();
    const login = vi.fn(async () => ({ token: "fixture", profile: {} }));
    const service = { loginWithCredentials: login } as unknown as GreytHrAuthService;
    f.app.use(express.json());
    f.app.use("/api/auth", createAuthRouter({
      config: config(), users: new InMemoryUserRepository(), greytHrLogin: { service, subdomain: "fixture" },
    }));
    const post = (path: string) => f.send(path, "POST", { "content-type": "application/json", ...auth() },
      JSON.stringify({ loginId: "synthetic", password: "synthetic-password" }));
    expect((await post("/api/auth/greythr/login")).status).toBe(200);
    expect((await post("/api/auth/greythr/login")).status).toBe(429);
    expect((await post("/api/auth//greythr/login")).status).toBe(400);
    expect((await post("/api/auth//greythr/reconnect")).status).toBe(429);
    expect(login).toHaveBeenCalledOnce();
    expect(f.gate.bucketCounts().verification).toEqual([0]);
  });

  it("rejects a duplicated outer slash before the real readiness/health router, while true GET/HEAD probes stay exempt", async () => {
    const f = await boot();
    const status = vi.fn(() => ({ ready: true, storageReady: true, admissionReady: true }));
    f.app.use("/api", createAdminRouter({ preflightErrors: [], status }));
    const rejected = await f.send("/api//ready", "GET", auth());
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "Invalid API route.", code: "invalid_api_route" });
    expect((await f.send("/api//health", "HEAD", auth())).status).toBe(429);
    expect(status).not.toHaveBeenCalled();
    for (const path of ["/API/READY/?redirect=https://example.invalid/", "/api/health"]) {
      for (const method of ["GET", "HEAD"]) {
        expect((await f.send(path, method, auth())).status).toBe(200);
      }
    }
    expect(status).toHaveBeenCalledTimes(4);
    expect(f.gate.bucketCounts().anonymous).toEqual([1]);
    expect(f.gate.bucketCounts().verification).toEqual([0]);
  });
});
