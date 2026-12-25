import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildAuthConfig } from "../auth/auth-config";
import { buildGreytHrLoginConfig, greytHrTenant } from "../auth/greythr/greythr-auth.config";
import { GreytHrAuthService } from "../auth/greythr/greythr-auth.service";
import { InMemoryUserRepository } from "../repositories/user.repository";
import type { GreytHrLoginInput } from "../integrations/greythr/greythr-ess.client";
import { createAuthRouter } from "./auth.routes";

let server: Server;
afterEach(() => { server?.close(); });

async function office(tenant?: string) {
  const env = {
    JWT_SECRET: "fixture", GREYTHR_LOGIN_ENABLED: "true", GREYTHR_SUBDOMAIN: tenant,
    GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture", OAUTH_REDIRECT_BASE: "https://office.example.test",
  };
  const config = buildAuthConfig(env), greytHr = buildGreytHrLoginConfig(env)!;
  const users = new InMemoryUserRepository();
  const account = {
    employeeId: 1, employeeNo: "member", loginId: null, name: "Fixture", email: null, department: null,
    designation: null, location: null, reportingManager: null, company: null, isManager: false, roles: [],
  };
  const tenants: (string | undefined)[] = [];
  const login = async (input: GreytHrLoginInput) => {
    tenants.push(input.subdomain);
    return { sessionId: "fixture", account };
  };
  const service = new GreytHrAuthService({
    client: { login, logout: async () => {}, getAccount: async () => account },
    defaultDepartment: "Engineering", jwt: config.jwt, roles: config.roles, users,
  });
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRouter({ config, users, greytHrLogin: { service, subdomain: greytHr.subdomain } }));
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/auth/";
  const token = config.jwt.sign({ sub: "greythr:member", role: "member", name: "Fixture", email: "", hrLoginId: "a".repeat(43), hrTenant: "example-team" });
  const submit = (path: string, fields: object = {}) => fetch(root + "greythr/" + path, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ loginId: "member", password: "synthetic", ...fields }),
  });
  return { root, submit, tenants, users };
}

describe("operator-pinned greytHR tenant", () => {
  it("accepts only one ASCII DNS label and keeps the disabled integration opt-in", () => {
    expect(buildGreytHrLoginConfig({ GREYTHR_SUBDOMAIN: "example" })).toBeNull();
    expect(greytHrTenant(" A-1 ")).toBe("a-1");
    expect(greytHrTenant("a".repeat(63))).toHaveLength(63);
    for (const label of ["", "a".repeat(64), "-a", "a-", "a.b", "https://example.test", "a\nb", "K", {}, null]) {
      expect(greytHrTenant(label)).toBeUndefined();
    }
  });

  it.each([undefined, "example.test"])("keeps HR exclusive but unavailable for an invalid office tenant (%s)", async configured => {
    const f = await office(configured);
    expect(await (await fetch(f.root + "config")).json()).toMatchObject({
      authRequired: true, providers: [], greythr: { enabled: false },
    });
    for (const route of ["login", "reconnect"]) {
      expect((await f.submit(route, { subdomain: "supplied" })).status).toBe(503);
    }
    expect((await fetch(f.root + "google/login", { redirect: "manual" })).status).toBe(404);
    expect(f.tenants).toEqual([]);
    expect(await f.users.all()).toEqual([]);
  });

  it("normalizes the configured tenant and never forwards a different namespace on either entry point", async () => {
    const f = await office(" Example-Team ");
    expect(await (await fetch(f.root + "config")).json()).toMatchObject({
      authRequired: true, greythr: { enabled: true, subdomain: "example-team" },
    });
    for (const route of ["login", "reconnect"]) {
      for (const subdomain of ["other-team", "", "example-team.test", false, null, {}]) {
        const rejected = await f.submit(route, { subdomain });
        expect(rejected.status).toBe(400);
      }
    }
    expect(f.tenants).toEqual([]);
    expect(await f.users.all()).toEqual([]);
    expect((await f.submit("login")).status).toBe(200);
    expect((await f.submit("reconnect", { subdomain: "EXAMPLE-Team" })).status).toBe(200);
    expect(f.tenants).toEqual(["example-team", "example-team"]);
    expect(await f.users.all()).toHaveLength(1);
  });
});
