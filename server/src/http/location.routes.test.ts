import { afterEach, expect, it, vi } from "vitest";
import type { FloorSyncCodePayload } from "@pixeloffice/shared";
import { JwtService } from "../auth/jwt.service";
import { EnvFloorLocationAdapter } from "../location/floor-location.adapter";
import { DefaultSsidFloorResolver } from "../location/ssid-floor";
import { SessionFloorSync } from "../location/floor-sync.service";
import { serveLocation } from "./location.routes.fixture";

const jwt = new JwtService({ warn: () => {} });
const sign = (sub: string) => jwt.sign({ sub, role: "member", email: "", name: "Fixture" });
const close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of close.splice(0)) await stop(); });

async function start(trustProxy = false, authRequired = false, secret?: string, anonymousDev = !authRequired) {
  const sync = new SessionFloorSync(true, new DefaultSsidFloorResolver("studio=annex"), Date.now);
  const networks = new EnvFloorLocationAdapter("127.0.0.1/32=lobby,192.0.2.0/24=annex", undefined);
  const classify = vi.spyOn(networks, "classify");
  const api = await serveLocation({ sync, networks, trustProxy, auth: { authRequired, jwt }, secret });
  close.push(api.close);
  const apply = vi.fn();
  const notices: FloorSyncCodePayload[] = [];
  const consent = sync.open({
    userId: "owner", anonymousDev, live: () => true, hasFloor: () => true,
    apply, notify: p => notices.push(p),
  });
  function issue(kind: "pair" | "network") {
    consent.request(kind);
    return notices.at(-1)!;
  }
  return { post: api.post, issue, apply, classify, notices };
}

it("requires a signed owner when configured, and consumes a request only once", async () => {
  const { issue, post, apply, classify } = await start(false, true);
  const ticket = issue("network").networkTicket;
  for (const token of [undefined, "invalid"]) {
    expect((await post("network", { ticket }, token)).status).toBe(401);
  }
  expect((await post("network", { ticket }, sign("someone-else"))).status).toBe(409);
  expect((await post("network", { ticket: "old" }, sign("owner"))).status).toBe(409);
  expect(classify).not.toHaveBeenCalled();
  const owner = sign("owner");
  expect(await post("network", { ticket }, owner, { "X-Forwarded-For": "192.0.2.5" }))
    .toEqual({ status: 200, cache: "no-store", body: { ok: true } });
  expect((await post("network", { ticket }, owner)).status).toBe(409);
  expect(classify).toHaveBeenCalledTimes(1);
  expect(apply).toHaveBeenCalledWith({ place: "OFFICE", floorId: "lobby" });
});

it("retains the signed subject requirement when the office also admits anonymous guests", async () => {
  const { issue, post, classify } = await start(false, false, undefined, false);
  const ticket = issue("network").networkTicket;
  expect((await post("network", { ticket })).status).toBe(409);
  expect((await post("network", { ticket }, sign("wrong"))).status).toBe(409);
  expect(classify).not.toHaveBeenCalled();
  expect((await post("network", { ticket }, sign("owner"))).status).toBe(200);
  expect(classify).toHaveBeenCalledTimes(1);
});

it("accepts anonymous dev checks but never silently discards supplied credentials", async () => {
  const { issue, post } = await start();
  const ticket = issue("network").networkTicket;
  expect((await post("network", { ticket }, "invalid")).status).toBe(401);
  expect((await post("network", { ticket }, sign("someone-else"))).status).toBe(409);
  expect((await post("network", { ticket })).status).toBe(200);
});

it("requires HTTPS for a remote host and ignores spoofed transport headers by default", async () => {
  const { issue, post } = await start();
  const headers = { Host: "office.example", "X-Forwarded-Proto": "https" };
  const { code } = issue("pair");
  for (const path of ["network", "pair", "floor-report"]) {
    expect(await post(path, { code }, undefined, headers)).toMatchObject({ status: 403, cache: "no-store" });
  }
  expect((await post("pair", { code })).status).toBe(200);
});

it("honors the configured proxy only over HTTPS and never classifies the proxy as the visitor", async () => {
  const { issue, post, apply, notices } = await start(true);
  const ticket = issue("network").networkTicket;
  const proxy = { "X-Forwarded-For": "192.0.2.4" };
  expect((await post("network", { ticket }, undefined, proxy)).status).toBe(403);
  const tls = { "X-Forwarded-Proto": "https" };
  await post("network", { ticket }, undefined, tls);
  expect(apply).not.toHaveBeenCalled();
  expect(notices.at(-1)?.status).toBe("unavailable");
  await post("network", { ticket: issue("network").networkTicket }, undefined, { ...proxy, ...tls });
  expect(apply).toHaveBeenCalledWith({ place: "OFFICE", floorId: "annex" });
});

it("requires a current credential and deployment secret for reports, with no fallback", async () => {
  const secret = "synthetic-secret";
  const { post, issue, apply } = await start(false, false, secret);
  const { code } = issue("pair");
  const reading = { sequence: 1, ssid: "studio" };
  expect((await post("pair", { code, secret: "wrong" })).status).toBe(403);
  expect((await post("pair", { code: "stale", secret })).status).toBe(401);
  const { body, cache } = await post("pair", { code, secret });
  const token = body.token as string;
  expect(token).toMatch(/^[\w-]{43}$/);
  expect(cache).toBe("no-store");
  expect((await post("pair", { code, secret })).status).toBe(401);
  expect((await post("floor-report", { ...reading, secret, pairCode: code })).status).toBe(401);
  expect((await post("floor-report", reading, token)).status).toBe(403);
  expect((await post("floor-report", { ...reading, secret }, "a".repeat(43))).status).toBe(401);
  for (const invalid of [
    { ssid: "" }, { ssid: "x".repeat(129) }, { unavailable: true }, { sequence: "2" },
    { ssid: null }, { sequence: 0 }, { sequence: -1 }, { sequence: 1.4 }, { sequence: 2 ** 54 },
  ]) {
    expect((await post("floor-report", { ...reading, secret, ...invalid }, token)).status).toBe(400);
  }
  expect(apply).not.toHaveBeenCalled();
  expect(await post("floor-report", { ...reading, secret }, token))
    .toEqual({ status: 200, cache: "no-store", body: { ok: true } });
  expect(apply).toHaveBeenCalledWith({ place: "OFFICE", floorId: "annex" });
});

it("limits the short exchange independently of the network check", async () => {
  const { post, issue } = await start();
  for (let i = 0; i < 10; i++) expect((await post("pair", {})).status).toBe(401);
  expect((await post("pair", {})).status).toBe(429);
  expect((await post("network", { ticket: issue("network").networkTicket })).status).toBe(200);
});
