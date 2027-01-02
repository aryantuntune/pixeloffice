import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  deferred, fixture, id, otherSub, sub, token,
} from "../auth/calendar/calendar-consent.fixture";
import type { VerifiedOfficeSession } from "../auth/authority/office-authority.service";
import { JwtService } from "../auth/jwt.service";
import { createCalendarConsentRouter } from "./calendar-consent.routes";

const providerOrigin = "https://calendar.example.test";
const authorizationEndpoint = providerOrigin + "/authorize";
const clientId = "calendar-fixture";
const path = "/calendar";
const sharedEmail = "shared@example.test";
const code = "fixture-provider-code";
let server: Server;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

async function setup() {
  const app = express();
  app.set("trust proxy", "loopback");
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = "https://127.0.0.1:" + port;
  const base = "http://127.0.0.1:" + port + path;
  const jwt = new JwtService({ secret: id(), issuer: origin });
  const f = fixture({}, origin, Date.now());
  const signed = (user: VerifiedOfficeSession) => jwt.sign({ ...user, name: "Member", email: sharedEmail });
  const headers = {
    "x-forwarded-proto": "https", "content-type": "application/json", "x-pixeloffice-calendar": "1",
    "sec-fetch-site": "same-origin", origin, authorization: "Bearer " + signed(f.a.verified),
  };
  const offer = f.provider.offer;
  f.provider.offer = state => {
    const query = new URLSearchParams({
      client_id: clientId, response_type: "code", response_mode: "form_post",
      redirect_uri: origin + path + "/callback", state,
    });
    return { ...offer(state), authorizationUrl: authorizationEndpoint + "?" + query };
  };
  const options = { origin, path, clientId, authorizationEndpoint, jwt, service: f.service };
  app.use(path, createCalendarConsentRouter(options));
  const post = (route: string, body: object | string, extra: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(base + "/" + route, {
      method: "POST", headers: { ...headers, ...extra }, signal,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const callback = (cookie: string, state: string, extra: Record<string, string> = {}, form = new URLSearchParams({ state, code })) =>
    fetch(base + "/callback", {
      method: "POST", headers: { "x-forwarded-proto": "https", origin: providerOrigin, cookie, ...extra }, body: form,
    });
  const status = async (extra: Record<string, string> = {}) => {
    const response = await post("status", {}, extra);
    expect(response.status).toBe(200);
    return await response.json() as { connected: boolean; version: string | null };
  };
  const start = async (extra: Record<string, string> = {}) => {
    const response = await post("start", { expectedVersion: (await status(extra)).version }, extra);
    expect(response.status).toBe(200);
    const data = await response.json() as { state: string; tabProof: string; authorizationUrl: string };
    const set = response.headers.get("set-cookie")!;
    const cookie = set.split(";")[0];
    expect(Object.keys(data).sort()).toEqual(["authorizationUrl", "state", "tabProof"]);
    expect(set).toContain("__Host-pixeloffice-calendar-" + data.state + "=");
    expect(set).toContain("Path=/; Expires=");
    expect(set).toContain("Max-Age=180");
    expect(set).toContain("HttpOnly; Secure; SameSite=None");
    expect(set).not.toContain("Domain=");
    expect(JSON.stringify(data)).not.toContain(cookie.split("=")[1]);
    expect(JSON.stringify(data)).not.toContain(sharedEmail);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const url = new URL(data.authorizationUrl);
    expect(url.searchParams.get("state")).toBe(data.state);
    expect(url.searchParams.get("redirect_uri")).toBe(origin + path + "/callback");
    return { ...data, cookie };
  };
  const receipt = async (attempt: Awaited<ReturnType<typeof start>>) => {
    const response = await callback(attempt.cookie, attempt.state);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const html = await response.text();
    const nonce = /<script nonce="([^"]+)">/.exec(html)![1];
    expect(response.headers.get("content-security-policy")).toContain("script-src 'nonce-" + nonce + "'");
    expect(html).toContain('new BroadcastChannel("pixeloffice.calendar."+message.state)');
    for (const secret of [code, token, attempt.tabProof, attempt.cookie.split("=")[1], sharedEmail, sub]) {
      expect(html).not.toContain(secret);
    }
    const payload = JSON.parse(/const message=(\{[^\n]+\});/.exec(html)![1]);
    expect(payload).toEqual({ state: attempt.state, ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    return { ...payload, tabProof: attempt.tabProof } as { state: string; tabProof: string; ticket: string };
  };
  return { f, origin, base, headers, options, signed, post, callback, status, start, receipt };
}

describe("isolated Calendar consent HTTP boundary", () => {
  it("delivers a single receipt only to the exact owner and tab, with independently versioned disconnect", async () => {
    const t = await setup();
    const other = { authorization: "Bearer " + t.signed(t.f.other.verified) };
    expect(await t.status()).toEqual({ connected: false, version: null });
    const first = await t.start(), second = await t.start(other);
    const one = await t.receipt(first), two = await t.receipt(second);
    const proof = { cookie: first.cookie + "; " + second.cookie };
    for (const [body, headers] of [
      [one, { ...proof, ...other }],
      [one, { ...proof, authorization: "Bearer " + t.signed(t.f.b.verified) }],
      [one, { ...proof, authorization: "Bearer " + t.signed({ ...t.f.a.verified, officeRevision: "2" }) }],
      [{ ...one, tabProof: second.tabProof }, proof],
      [{ ...one, ticket: two.ticket }, proof],
      [one, { cookie: second.cookie }],
      [one, { cookie: first.cookie + "; " + first.cookie }],
    ] as const) {
      const result = await t.post("finish", body, headers);
      expect(result.status).toBe(403);
      expect(result.headers.get("set-cookie")).toBeNull();
    }
    expect(t.f.stats.install).toBe(0);
    const accepted = await t.post("finish", one, proof);
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("set-cookie")).toContain(first.cookie.split("=")[0] + "=;");
    expect(accepted.headers.get("set-cookie")).not.toContain(second.state);
    const connected = await accepted.json();
    expect(connected).toEqual({ connected: true, version: expect.any(String) });
    expect(await t.status()).toEqual(connected);
    expect((await t.status(other)).connected).toBe(false);
    expect((await t.post("finish", one, proof)).status).toBe(403);
    expect((await t.callback(first.cookie, first.state)).status).toBe(403);
    expect((await t.post("finish", two, { ...proof, ...other })).status).toBe(200);
    expect(t.f.stats).toMatchObject({ provider: 2, install: 2 });
    expect((await t.post("disconnect", { expectedVersion: null })).status).toBe(409);
    expect(await t.status()).toEqual(connected);
    const removed = await t.post("disconnect", { expectedVersion: connected.version });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ connected: false, version: expect.any(String) });
    expect((await t.status(other)).connected).toBe(true);
    expect(t.f.rows.get(sub)?.grant).toBeUndefined();
    expect(t.f.rows.get(otherSub)?.grant?.refreshToken).toBe(token);
  });

  it("refuses incorrect request boundaries and caller identities before mutation", async () => {
    const t = await setup();
    const valid = { expectedVersion: null };
    const unstamped = t.options.jwt.sign({ role: "member", name: "Member", email: sharedEmail, sub });
    const invalidHeaders: Record<string, string>[] = [
      { "x-forwarded-proto": "http" }, { origin: providerOrigin },
      { "sec-fetch-site": "same-site" }, { "x-pixeloffice-calendar": "" }, { authorization: "Bearer invalid" },
      { authorization: "Bearer " + unstamped }, { "content-type": "text/plain" },
    ];
    for (const bad of invalidHeaders) {
      const response = await t.post("start", valid, bad);
      expect(response.ok, Object.keys(bad)[0]).toBe(false);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.text()).not.toContain(sharedEmail);
    }
    // Fetch normalizes Host to the destination. Use a direct loopback
    // request so the server really receives the different host header.
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(t.base + "/start", {
        method: "POST", headers: { ...t.headers, host: "wrong.example.test" },
      }, response => { response.resume(); resolve(response.statusCode); });
      req.on("error", reject);
      req.end(JSON.stringify(valid));
    });
    expect(wrongHost).toBe(403);
    for (const invalid of [{}, { expectedVersion: 1 }, { ...valid, sessionId: "room" }, { ...valid, sub },
      '{"expectedVersion":null,"expectedVersion":null}', '{"expectedVersion":null,"expected\\u0056ersion":null}',
      '{"expectedVersion":', " ".repeat(1025) + "{}"]) {
      expect((await t.post("start", invalid)).ok).toBe(false);
    }
    for (const route of ["start?sessionId=room", "Start", "start/", "get"]) {
      expect((await t.post(route, valid)).ok).toBe(false);
    }
    expect((await fetch(t.base + "/start", { headers: t.headers })).ok).toBe(false);
    expect(t.f.stats).toMatchObject({ begin: 0, install: 0, provider: 0 });
    expect((await t.post("start", valid, { cookie: Array.from({ length: 4 }, () =>
      "__Host-pixeloffice-calendar-" + id() + "=" + id()).join("; ") })).status).toBe(429);
    expect(t.f.stats.begin).toBe(0);
  });

  it("requires an exact form callback and preserves a valid attempt after ambiguous or foreign requests", async () => {
    const t = await setup();
    const a = await t.start();
    const invalidHeaders: Record<string, string>[] = [
      { origin: t.origin }, { "x-forwarded-proto": "http" }, { authorization: t.headers.authorization },
      { "content-type": "application/json" },
    ];
    for (const headers of invalidHeaders) {
      expect((await t.callback(a.cookie, a.state, headers)).ok).toBe(false);
    }
    for (const data of [
      "state=" + a.state + "&code=a&code=b", "state=" + a.state + "&state=" + a.state + "&code=a",
      "state=" + a.state + "&code=a&access_token=private-fixture", "state=" + a.state + "&error=access_denied&code=a",
      "state=" + a.state + "&code=", "state=" + a.state + "&code=" + "a".repeat(4097),
    ]) {
      const response = await t.callback(a.cookie, a.state, {}, new URLSearchParams(data));
      expect(response.ok).toBe(false);
      expect(await response.text()).not.toContain("private-fixture");
    }
    for (const browser of ["", a.cookie + "; " + a.cookie, a.cookie.split("=")[0] + "=" + id()]) {
      expect((await t.callback(browser, a.state)).status).toBe(403);
    }
    expect(t.f.stats.provider).toBe(0);
    const handoff = await t.receipt(a);
    expect((await t.post("finish", handoff, { cookie: a.cookie })).status).toBe(200);
    expect(t.f.stats).toMatchObject({ provider: 1, install: 1 });
  });

  it("checks session expiry at the signed deadline and does not begin with an expired login", async () => {
    const t = await setup();
    const now = Math.floor(Date.now() / 1000) * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const short = new JwtService({ secret: id(), issuer: t.origin, expiresIn: 10 });
      t.options.jwt = short;
      const signed = short.sign({ ...t.f.a.verified, name: "Member", email: sharedEmail });
      const headers = { authorization: "Bearer " + signed };
      const a = await t.start(headers);
      const proof = await t.receipt(a);
      clock.mockReturnValue(now + 10_000);
      t.f.advance(10_000);
      expect((await t.post("status", {}, headers)).status).toBe(401);
      expect((await t.post("start", { expectedVersion: null }, headers)).status).toBe(401);
      expect((await t.post("finish", proof, { ...headers, cookie: a.cookie })).status).toBe(401);
      expect(t.f.stats).toMatchObject({ begin: 1, install: 0 });
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves a receipt available when a stale version conflicts and rechecks after a held provider response", async () => {
    const t = await setup();
    const a = await t.start();
    const entered = deferred<void>(), reply = deferred<{ refreshToken: string; scope: string }>();
    t.f.hooks.redeem = async () => { entered.resolve(); return reply.promise; };
    const pending = t.callback(a.cookie, a.state);
    await entered.promise;
    const current = (await t.status()).version;
    expect((await t.post("disconnect", { expectedVersion: id() })).status).toBe(409);
    expect((await t.status()).version).toBe(current);
    reply.resolve({ refreshToken: token, scope: "calendar.readonly" });
    const page = await pending;
    expect(page.status).toBe(200);
    const proof = JSON.parse(/const message=(\{[^\n]+\});/.exec(await page.text())![1]);
    expect((await t.post("finish", { ...proof, tabProof: a.tabProof }, { cookie: a.cookie })).status).toBe(200);
    expect(t.f.stats).toMatchObject({ provider: 1, install: 1 });
  });

  it("clears only an explicitly canceled or denied proof, and rejects a newer owner's stale receipt", async () => {
    const t = await setup();
    const a = await t.start();
    const cancel = { state: a.state, tabProof: a.tabProof };
    const headers = { cookie: a.cookie };
    expect((await t.post("cancel", { ...cancel, tabProof: id() }, headers)).status).toBe(403);
    expect((await t.post("cancel", cancel, headers)).status).toBe(204);
    expect((await t.callback(a.cookie, a.state)).status).toBe(403);
    const b = await t.start();
    const denied = await t.callback(b.cookie, b.state, {}, new URLSearchParams({ state: b.state, error: "access_denied" }));
    expect(denied.status).toBe(403);
    expect(denied.headers.get("set-cookie")).toContain(b.cookie.split("=")[0] + "=;");
    expect(t.f.stats.provider).toBe(0);
    const older = await t.start();
    const receipt = await t.receipt(older);
    const fresh = await t.start({ authorization: "Bearer " + t.signed(t.f.b.verified) });
    expect((await t.post("finish", receipt, { cookie: older.cookie })).status).toBe(403);
    const newer = await t.receipt(fresh);
    expect((await t.post("finish", newer, { cookie: fresh.cookie, authorization: "Bearer " + t.signed(t.f.b.verified) })).status).toBe(200);
    expect(t.f.stats.install).toBe(1);
  });

  it("rejects a wrong endpoint, redirect, state or additional authorization field without a cookie or private error", async () => {
    const t = await setup();
    const offer = t.f.provider.offer;
    for (const mutate of [
      (url: URL) => { url.pathname = "/other"; },
      (url: URL) => { url.hostname = "other.example.test"; },
      (url: URL) => { url.searchParams.set("response_mode", "query"); },
      (url: URL) => { url.searchParams.set("redirect_uri", t.origin + "/other"); },
      (url: URL) => { url.searchParams.set("client_id", "wrong"); },
      (url: URL) => { url.searchParams.append("state", id()); },
      (url: URL) => { url.searchParams.append("private", token); },
    ]) {
      t.f.provider.offer = state => {
        const provided = offer(state);
        const url = new URL(provided.authorizationUrl);
        mutate(url);
        return { ...provided, authorizationUrl: url.href };
      };
      const response = await t.post("start", { expectedVersion: (await t.status()).version });
      expect(response.status).toBe(503);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.json()).toEqual({ error: "calendar_consent_unavailable" });
      expect(t.f.rows.get(sub)?.intent).toBeUndefined();
    }
    expect(t.f.stats).toMatchObject({ provider: 0, install: 0 });
  });

  it("retires a held exchange on disconnect, rejects replay and never installs a late response", async () => {
    const t = await setup();
    const a = await t.start();
    const entered = deferred<AbortSignal>();
    const reply = deferred<{ refreshToken: string; scope: string }>();
    t.f.hooks.redeem = async (_code, signal) => { entered.resolve(signal); return reply.promise; };
    const exchange = t.callback(a.cookie, a.state);
    const signal = await entered.promise;
    expect((await t.callback(a.cookie, a.state)).status).toBe(403);
    const version = (await t.status()).version;
    expect((await t.post("disconnect", { expectedVersion: id() })).status).toBe(409);
    expect(signal.aborted).toBe(false);
    expect((await t.post("disconnect", { expectedVersion: version })).status).toBe(200);
    expect(signal.aborted).toBe(true);
    reply.resolve({ refreshToken: token, scope: "calendar.readonly" });
    expect((await exchange).status).toBe(503);
    expect(t.f.stats).toMatchObject({ provider: 1, install: 0 });
    expect((await t.status()).connected).toBe(false);
  });

  it("invalidates a receipt after uncertain disconnect, expiry, restart or explicit login retirement", async () => {
    const t = await setup();
    const first = await t.start();
    const one = await t.receipt(first);
    t.f.hooks.afterDisconnectFence = async () => { throw Error(token); };
    const uncertain = await t.post("disconnect", { expectedVersion: (await t.status()).version });
    expect(uncertain.status).toBe(503);
    expect(await uncertain.text()).not.toContain(token);
    expect((await t.post("finish", one, { cookie: first.cookie })).status).toBe(403);
    const second = await t.start();
    const two = await t.receipt(second);
    t.f.advance(30_000, true);
    expect((await t.post("finish", two, { cookie: second.cookie })).status).toBe(403);
    const third = await t.start();
    const three = await t.receipt(third);
    t.f.service.close();
    t.options.service = t.f.make();
    expect((await t.post("finish", three, { cookie: third.cookie })).status).toBe(403);
    const fourth = await t.start();
    const four = await t.receipt(fourth);
    t.options.service.retireLogin(t.f.a.verified);
    expect((await t.post("finish", four, { cookie: fourth.cookie })).status).toBe(403);
    expect(t.f.stats.install).toBe(0);
  });

  it("does not serialize a prepared result when the lease changes before the synchronous delivery", async () => {
    const t = await setup();
    const ready = deferred<void>(), resume = deferred<void>();
    const original = t.f.service.start.bind(t.f.service);
    vi.spyOn(t.f.service, "start").mockImplementationOnce(async (ctx, version) => {
      const result = await original(ctx, version);
      ready.resolve();
      await resume.promise;
      return result;
    });
    const pending = t.post("start", { expectedVersion: null });
    await ready.promise;
    t.f.service.retireLogin(t.f.a.verified);
    resume.resolve();
    const response = await pending;
    expect(response.status).toBe(503);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.json()).toEqual({ error: "calendar_consent_unavailable" });
    expect(t.f.rows.get(sub)?.intent).toBeUndefined();
  });

  it("abandons an unsent start on connection loss and releases the private intent", async () => {
    const t = await setup();
    const ready = deferred<void>(), resume = deferred<void>(), closed = deferred<void>();
    const original = t.f.service.start.bind(t.f.service);
    vi.spyOn(t.f.service, "start").mockImplementationOnce(async (ctx, version) => {
      const result = await original(ctx, version);
      ready.resolve();
      await resume.promise;
      return result;
    });
    server.once("request", (_req, res) => res.once("close", () => closed.resolve()));
    const abort = new AbortController();
    const pending = t.post("start", { expectedVersion: null }, {}, abort.signal).catch(() => undefined);
    await ready.promise;
    abort.abort();
    await closed.promise;
    resume.resolve();
    expect(await pending).toBeUndefined();
    await vi.waitFor(() => expect(t.f.rows.get(sub)?.intent).toBeUndefined());
    expect(t.f.stats.cancel).toBe(1);
    expect(t.f.stats.install).toBe(0);
    expect((await t.start()).state).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("rolls back an unsent cookie on serialization failure and keeps all errors fixed", async () => {
    const t = await setup();
    const json = express.response.json;
    const fail = vi.spyOn(express.response, "json").mockImplementationOnce(() => { throw Error(token); });
    try {
      const response = await t.post("start", { expectedVersion: null });
      expect(response.status).toBe(503);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.json()).toEqual({ error: "calendar_consent_unavailable" });
      expect(t.f.rows.get(sub)?.intent).toBeUndefined();
    } finally {
      fail.mockRestore();
      expect(express.response.json).toBe(json);
    }
    t.f.hooks.beforeStatus = async () => { throw Error(token); };
    const failure = await t.post("status", {});
    expect(failure.status).toBe(503);
    expect(await failure.text()).not.toContain(token);
  });
});
