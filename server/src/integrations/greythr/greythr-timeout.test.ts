import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { HttpGreytHrEssClient } from "./greythr-ess.client";
import { InMemoryGreytHrSessionStore, type GreytHrOwner } from "../../auth/greythr/greythr-session.store";
import { GreytHrEssAttendanceAdapter } from "../hr/greythr-ess-attendance.adapter";

let server: Server;
afterEach(() => { if (server) { server.closeAllConnections(); server.close(); } });
async function stuckBody() {
  server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"success":');
    // Intentionally incomplete local fixture, not a real provider endpoint.
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

describe("provider deadlines include delayed response bodies", () => {
  it("finishes a login with a typed timeout even after the upstream headers arrived", async () => {
    const proxy = new HttpGreytHrEssClient({ baseUrl: await stuckBody(), timeoutMs: 100 });
    await expect(proxy.login({ subdomain: "fixture", loginId: "member", password: "synthetic" }))
      .rejects.toMatchObject({ kind: "timeout" });
  });
  it("does not confirm attendance or retire a valid connection after a timed out body", async () => {
    const sessions = new InMemoryGreytHrSessionStore();
    const member: GreytHrOwner = { userId: "greythr:member", loginId: "first", tenant: "fixture", expiresAt: Date.now() + 60_000 };
    const initial = sessions.reserveLogin()!;
    expect(sessions.installLogin(member, initial, "fixture")).toBe(true);
    const hr = new GreytHrEssAttendanceAdapter({ baseUrl: await stuckBody(), sessions, timeoutMs: 100 });
    expect(await hr.getStatus(member.userId, member)).toBeNull();
    expect(await hr.checkIn(member.userId, 123, undefined, member)).toMatchObject({ ok: false });
    expect(hr.isConnected(member.userId, member)).toBe(true);
  });
});
