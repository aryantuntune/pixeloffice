// ---------------------------------------------------------------------------
// Auth routes — OAuth callback domain allowlist + state CSRF gate.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAuthRouter } from "./auth.routes";
import type { AuthConfig } from "../auth/auth-config";
import { createRolePolicy } from "../auth/rbac";
import { JwtService } from "../auth/jwt.service";
import { createState } from "../auth/oauth-state";
import { InMemoryUserRepository } from "../repositories/user.repository";
import type { OAuthIdentity, OAuthProvider, OAuthProviderId } from "../auth/oauth-provider";

const SECRET = "auth-routes-test-secret";

/** A stub provider that returns a fixed identity from exchangeCode. */
function stubProvider(id: OAuthProviderId, identity: OAuthIdentity): OAuthProvider {
  return {
    id,
    label: id,
    authorizationUrl: (state: string) => `https://idp.example/auth?state=${state}`,
    exchangeCode: async () => identity,
  };
}

function makeConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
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
    ...overrides,
  };
}

async function boot(config: AuthConfig): Promise<{ server: Server; base: string }> {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRouter({ config, users: new InMemoryUserRepository() }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

describe("auth callback — domain allowlist", () => {
  let server: Server;

  afterEach(() => server?.close());

  async function callback(config: AuthConfig): Promise<Response> {
    let base: string;
    ({ server, base } = await boot(config));
    const state = createState(config.stateSecret, { provider: "google", department: "Engineering" });
    return fetch(`${base}/api/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`, {
      redirect: "manual",
    });
  }

  it("rejects an email outside the allowlist with #error=domain_not_allowed", async () => {
    const providers = new Map<OAuthProviderId, OAuthProvider>([
      ["google", stubProvider("google", { subject: "g1", email: "x@evil.com", name: "X" })],
    ]);
    const config = makeConfig({ providers, allowedEmailDomains: new Set(["company.com"]) });
    const res = await callback(config);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("#error=domain_not_allowed");
  });

  it("admits an email inside the allowlist with a #token", async () => {
    const providers = new Map<OAuthProviderId, OAuthProvider>([
      ["google", stubProvider("google", { subject: "g1", email: "a@company.com", name: "A" })],
    ]);
    const config = makeConfig({ providers, allowedEmailDomains: new Set(["company.com"]) });
    const res = await callback(config);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("#token=");
  });

  it("no allowlist configured admits any verified email", async () => {
    const providers = new Map<OAuthProviderId, OAuthProvider>([
      ["google", stubProvider("google", { subject: "g1", email: "anyone@anywhere.io", name: "A" })],
    ]);
    const config = makeConfig({ providers });
    const res = await callback(config);
    expect(res.headers.get("location")).toContain("#token=");
  });
});

describe("auth callback — state CSRF gate", () => {
  let server: Server;
  afterEach(() => server?.close());

  it("rejects a missing/invalid state with 400", async () => {
    const providers = new Map<OAuthProviderId, OAuthProvider>([
      ["google", stubProvider("google", { subject: "g1", email: "a@company.com", name: "A" })],
    ]);
    const config = makeConfig({ providers });
    let base: string;
    ({ server, base } = await boot(config));
    const res = await fetch(`${base}/api/auth/google/callback?code=abc&state=tampered`, {
      redirect: "manual",
    });
    expect(res.status).toBe(400);
  });
});

describe("sign-in discovery and restore", () => {
  let server: Server;
  afterEach(() => server?.close());

  it("returns an explicit policy, no cached credentials, and the signed department on restore", async () => {
    const providers = new Map<OAuthProviderId, OAuthProvider>([
      ["google", stubProvider("google", { subject: "g1", email: "member@example.invalid", name: "Example" })],
    ]);
    const config = makeConfig({ providers, authRequired: true, defaultDepartment: "Product" });
    let base: string;
    ({ server, base } = await boot(config));
    const policy = await fetch(base + "/api/auth/config");
    expect(policy.headers.get("cache-control")).toBe("no-store");
    expect(await policy.json()).toMatchObject({ authRequired: true, providers: [{ id: "google" }], greythr: { enabled: false } });
    const rejected = await fetch(base + "/api/auth/me");
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("cache-control")).toBe("no-store");
    const start = await fetch(base + "/api/auth/google/login?department=Design", { redirect: "manual" });
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const complete = await fetch(base + "/api/auth/google/callback?" + new URLSearchParams({ state, code: "fixture" }),
      { redirect: "manual" });
    const token = new URLSearchParams(new URL(complete.headers.get("location")!).hash.slice(1)).get("token");
    const headers = { Authorization: "Bearer " + token };
    const me = await fetch(base + "/api/auth/me", { headers });
    expect(me.headers.get("cache-control")).toBe("no-store");
    expect(await me.json()).toMatchObject({ sub: "google:g1", department: "Design" });
    const old = config.jwt.sign({ sub: "google:g1", email: "member@example.invalid", name: "Example", role: "member" });
    const prior = await fetch(base + "/api/auth/me", { headers: { Authorization: "Bearer " + old } });
    expect(await prior.json()).toMatchObject({ department: "Product" });
  });
});

describe("standalone Studio OAuth destination", () => {
  let server: Server;
  afterEach(() => server?.close());
  async function fixture() {
    const providers = new Map<OAuthProviderId, OAuthProvider>([
      ["google", stubProvider("google", { subject: "manager", email: "manager@example.invalid", name: "Manager" })],
    ]);
    const config = makeConfig({ providers, clientAppUrl: "https://office.example.invalid/app" });
    let base: string;
    ({ server, base } = await boot(config));
    const endpoint = base + "/api/auth/google/";
    const start = async (query = "") => fetch(endpoint + "login" + query, { redirect: "manual" });
    const complete = async (state: string, query = "code=fixture") =>
      fetch(endpoint + "callback?" + new URLSearchParams({ state }) + "&" + query, { redirect: "manual" });
    return { config, start, complete };
  }
  it("binds a fixed Studio path and attempted tab to the signed successful/error response", async () => {
    const { start, complete } = await fixture();
    const nonce = "1".repeat(64);
    const response = await start("?destination=studio&studioAttempt=" + nonce);
    const state = new URL(response.headers.get("location")!).searchParams.get("state")!;
    for (const result of [await complete(state), await complete(state, "error=access_denied")]) {
      const url = new URL(result.headers.get("location")!);
      expect(url.origin + url.pathname).toBe("https://office.example.invalid/studio");
      const fragment = new URLSearchParams(url.hash.slice(1));
      expect(fragment.get("studioAttempt")).toBe(nonce);
      expect(fragment.has("token") || fragment.get("error") === "oauth_cancelled").toBe(true);
    }
  });
  it("rejects arbitrary destinations, unbound attempts, and tampered error callbacks", async () => {
    const { start, complete } = await fixture();
    for (const query of ["?destination=https://outside.invalid", "?destination=studio",
      "?studioAttempt=" + "1".repeat(64), "?destination=studio&studioAttempt=bad"]) {
      expect((await start(query)).status).toBe(400);
    }
    expect((await complete("invalid", "error=access_denied&destination=studio")).status).toBe(400);
    const office = await start();
    const state = new URL(office.headers.get("location")!).searchParams.get("state")!;
    const result = await complete(state, "code=fixture&destination=studio");
    const url = new URL(result.headers.get("location")!);
    expect(url.pathname).toBe("/app/");
    expect(url.hash).not.toContain("studioAttempt");
  });
});
