import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildAuthConfig } from "../auth/auth-config";
import { companyPolicy } from "../auth/company/registration";
import { CompanySignIn } from "../auth/company/sign-in.service";
import { companyId } from "../auth/company/identity";
import { InMemoryUserRepository } from "../repositories/user.repository";
import { createAuthRouter } from "./auth.routes";
import { createCompanyRouter } from "./company.routes";

const issuer = "https://id.example.test";
const member = { id: companyId(issuer, "Sub"), name: "Example", email: "alias@example.test" };
let server: Server;
afterEach(() => { server?.close(); });

async function setup(extra: NodeJS.ProcessEnv = {}) {
  const app = express();
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = "https://127.0.0.1:" + port;
  const base = "http://127.0.0.1:" + port + "/api/auth/";
  const env = {
    OIDC_ENABLED: "true", OIDC_ISSUER: issuer, OIDC_ALLOWED_SUBJECTS: '["Sub"]',
    OIDC_CLIENT_ID: "office", OIDC_CLIENT_SECRET: "private-value", OAUTH_REDIRECT_BASE: origin,
    JWT_SECRET: "fixture", OFFICE_OWNER_IDS: member.id, GOOGLE_CLIENT_ID: "google", GOOGLE_CLIENT_SECRET: "fixture",
    MS_CLIENT_ID: "office", MS_CLIENT_SECRET: "fixture", ...extra,
  };
  const policy = companyPolicy(env, () => {});
  const config = buildAuthConfig(env, policy);
  const users = new InMemoryUserRepository();
  const companySignIn = new CompanySignIn({
    auth: config, users, registration: policy.registration,
    provider: { offer: async () => ({ authorizationUrl: issuer, redeem: async () => member }) },
  });
  app.set("trust proxy", "loopback");
  app.use("/api/auth/company", createCompanyRouter(companySignIn));
  app.use("/api/auth", createAuthRouter({ users, config, companySignIn }));
  const headers = {
    "content-type": "application/json", "x-forwarded-proto": "https", origin, "x-pixeloffice-company": "1",
  };
  const post = (endpoint: string, data: object, custom: Record<string, string> = {}) =>
    fetch(base + "company/" + endpoint, { method: "POST", headers: { ...headers, ...custom }, body: JSON.stringify(data) });
  const callback = (cookie: string, state: string) => fetch(base + "company/callback", {
    method: "POST", headers: { "x-forwarded-proto": "https", origin: issuer, cookie },
    body: new URLSearchParams({ code: "provider-code", state, iss: issuer }),
  });
  return { users, base, post, callback, config };
}

describe("company routes", () => {
  it("requires HTTPS, POST, same-origin actions, JSON and the dedicated header", async () => {
    const { base, post } = await setup();
    const invalid: Record<string, string>[] = [{ origin: "https://elsewhere.test" }, { "x-pixeloffice-company": "" },
      { "x-forwarded-proto": "http" }, { "sec-fetch-site": "cross-site" }];
    for (const custom of invalid) {
      expect((await post("start", {}, custom)).status).toBe(403);
    }
    expect((await post("start", {}, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post("start", { issuer })).status).toBe(400);
    expect((await post("start?redirect=anything", {})).status).toBe(400);
    expect((await post("callback", {})).status).toBe(415);
    expect((await fetch(base + "company/callback")).status).toBe(400);
    const tooLarge = await post("start", { code: "sensitive".repeat(150) });
    expect(tooLarge.status).toBe(400);
    expect(await tooLarge.text()).not.toContain("sensitive");
  });

  it("uses one secure cookie per attempt, accepts a form POST and mints only at the right tab", async () => {
    const { users, post, callback, config } = await setup();
    const start = await post("start", {});
    expect(start.headers.get("cache-control")).toBe("no-store");
    const set = start.headers.get("set-cookie")!;
    for (const part of ["__Host-po-", "Path=/", "HttpOnly", "Secure", "SameSite=None"]) expect(set).toContain(part);
    expect(set).not.toContain("Domain");
    const cookie = set.split(";")[0];
    const attempt = await start.json();
    const { proof, state } = attempt;
    expect(Object.keys(attempt).sort()).toEqual(["authorizationUrl", "proof", "state"]);
    expect((await callback("", state)).status).toBe(400);
    const receipt = await callback(cookie, state);
    expect(receipt.headers.get("content-security-policy")).toContain("script-src 'nonce-");
    expect(receipt.headers.get("referrer-policy")).toBe("no-referrer");
    expect(receipt.headers.get("cache-control")).toBe("no-store");
    const html = await receipt.text();
    for (const part of ["provider-code", "private-value", proof, member.email, member.id]) expect(html).not.toContain(part);
    const ticket = html.match(/"ticket":"([a-zA-Z0-9_-]{43})"/)?.[1];
    expect(ticket).toBeTruthy();
    expect((await callback(cookie, state)).status).toBe(400);
    expect((await post("finish", { proof: state, state, ticket }, { cookie })).status).toBe(400);
    expect(await users.all()).toEqual([]);
    const finish = await post("finish", { state, proof, ticket }, { cookie });
    const session = await finish.json();
    expect(config.jwt.verify(session.token)).toMatchObject({ role: "superadmin", sub: member.id });
    expect(finish.headers.get("set-cookie")).toContain("Expires=");
    expect((await post("finish", { proof, state, ticket }, { cookie })).status).toBe(400);
    expect(await users.all()).toHaveLength(1);
  });

  it("retires only consumed cookies across storage failures and preserves another tab's pending login", async () => {
    const { post, callback, users } = await setup();
    const jar = new Map<string, string>();
    const headers = () => ({ cookie: [...jar.values()].join("; ") });
    const startTab = async () => {
      const response = await post("start", {}, headers());
      expect(response.status).toBe(200);
      const { state, proof } = await response.json();
      const name = "__Host-po-" + state;
      const cookie = response.headers.get("set-cookie")!.split(";")[0];
      expect(cookie.startsWith(name + "=")).toBe(true);
      jar.set(name, cookie);
      return { name, state, proof };
    };
    const receipt = async (state: string) => {
      const reply = await callback(headers().cookie, state);
      return (await reply.text()).match(/"ticket":"([a-zA-Z0-9_-]{43})"/)![1];
    };
    const other = await startTab();
    const save = vi.spyOn(users, "saveIdentity");
    for (let i = 0; i < 5; i++) {
      const tab = await startTab(), ticket = await receipt(tab.state);
      for (const [proof, candidate, cookie] of [
        [other.proof, ticket, headers().cookie], [tab.proof, other.state, headers().cookie],
        [tab.proof, ticket, jar.get(other.name)!],
      ]) {
        const invalid = await post("finish", { state: tab.state, proof, ticket: candidate }, { cookie });
        expect(invalid.status).toBe(400);
        expect(invalid.headers.get("set-cookie")).toBeNull();
      }
      expect(save).toHaveBeenCalledTimes(i);
      if (i % 2) save.mockResolvedValueOnce(null); // an obsolete revision
      else save.mockRejectedValueOnce(new Error("synthetic storage failure"));
      const failed = await post("finish", { state: tab.state, proof: tab.proof, ticket }, headers());
      expect(failed.status).toBe(400);
      expect(await failed.json()).toEqual({ error: "company_sign_in_unavailable" });
      const expired = failed.headers.getSetCookie();
      expect(expired).toHaveLength(1);
      expect(expired[0].split(";")[0]).toBe(tab.name + "=");
      expect(expired[0]).toMatch(/Expires=Thu, 01 Jan 1970/i);
      jar.delete(tab.name);
      const cleanup = await post("cancel", { state: tab.state, proof: tab.proof }, headers());
      expect(cleanup.status).toBe(400);
      expect(cleanup.headers.get("set-cookie")).toBeNull();
    }
    expect(await users.all()).toHaveLength(0);
    const success = await post("finish", { state: other.state, proof: other.proof, ticket: await receipt(other.state) }, headers());
    expect(success.status).toBe(200);
    expect((await success.json()).token).toBeTruthy();
    expect(await users.all()).toHaveLength(1);
  });

  it("distinguishes a canceled attempt from a finalizing write without issuing a late session", async () => {
    const { post, callback, users, config } = await setup();
    const sign = vi.spyOn(config.jwt, "sign");
    const start = async () => {
      const response = await post("start", {});
      const { state, proof } = await response.json();
      const cookie = response.headers.get("set-cookie")!.split(";")[0];
      const html = await (await callback(cookie, state)).text();
      const ticket = html.match(/"ticket":"([a-zA-Z0-9_-]{43})"/)![1];
      return { body: { state, proof, ticket }, headers: { cookie } };
    };
    const a = await start();
    expect((await post("cancel", a.body, a.headers)).status).toBe(204);
    expect((await post("finish", a.body, a.headers)).status).toBe(400);
    expect(await users.all()).toEqual([]);

    const b = await start(), persist = users.saveIdentity.bind(users);
    let started!: () => void, resume!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(users, "saveIdentity").mockImplementationOnce(async (profile, address) => {
      started();
      await gate;
      return persist(profile, address);
    });
    const pending = post("finish", b.body, b.headers);
    await writing;
    try {
      const duplicate = await post("finish", b.body, b.headers);
      expect(duplicate.status).toBe(400);
      expect(duplicate.headers.get("set-cookie")).toBeNull();
      const canceled = await post("cancel", b.body, b.headers);
      expect(canceled.status).toBe(409);
      expect(await canceled.json()).toEqual({ error: "company_sign_in_finalizing" });
      expect(canceled.headers.get("set-cookie")).toContain("__Host-po-" + b.body.state + "=;");
    } finally {
      resume();
    }
    const result = await pending;
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ error: "company_sign_in_unavailable" });
    expect(await users.findById(member.id)).toMatchObject({ email: member.email });
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([{}, { OIDC_CLIENT_SECRET: "" }, { GREYTHR_LOGIN_ENABLED: "true" }])(
    "blocks guest and unapproved legacy login and callback even when Google credentials exist %#", async patch => {
      const { base, config } = await setup(patch);
      expect(config.authRequired).toBe(true);
      const info = await (await fetch(base + "config")).json();
      expect(info.providers).toEqual([]);
      expect(info.company.enabled).toBe(!Object.keys(patch).length);
      expect(JSON.stringify(info)).not.toMatch(/private-value|Sub|issuer|example.test/);
      for (const id of ["google", "microsoft"]) for (const action of ["login", "callback"]) {
        expect((await fetch(base + id + "/" + action, { redirect: "manual" })).status).toBe(404);
      }
    },
  );

  it("keeps explicitly admitted alternatives usable without generic sign-in", async () => {
    const { base, post } = await setup({ OIDC_CLIENT_SECRET: "", OIDC_ALSO_ALLOW: "google" });
    expect((await post("start", {})).status).toBe(503);
    expect((await fetch(base + "google/login", { redirect: "manual" })).status).toBe(302);
    expect((await fetch(base + "microsoft/login", { redirect: "manual" })).status).toBe(404);
  });
});
