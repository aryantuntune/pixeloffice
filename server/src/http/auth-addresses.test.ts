import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Client } from "colyseus";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { S2C } from "@pixeloffice/shared";
import type { OAuthIdentity, OAuthProvider } from "../auth/oauth-provider";
import { createState } from "../auth/oauth-state";
import { container, initContainer } from "../container";
import { InMemoryUserRepository } from "../repositories/user.repository";
import { OfficeRoom } from "../rooms/office.room";
import { createAuthRouter } from "./auth.routes";

const id = "google:opaque";
const email = "verified@example.invalid";
const identity: OAuthIdentity = { subject: "opaque", email, name: "Person", invitationVerified: true };

describe("provider-owned invitation addresses", () => {
  const exchange = vi.fn(async (_code: string) => identity);
  let base: string, server: Server;
  let room: OfficeRoom;
  let users: InMemoryUserRepository;

  beforeEach(async () => {
    await initContainer({});
    users = new InMemoryUserRepository();
    vi.spyOn(container, "users", "get").mockImplementation(() => users);
    exchange.mockReset().mockResolvedValue(identity);
    const provider: OAuthProvider = { id: "google", label: "Example", authorizationUrl: () => "", exchangeCode: exchange };
    const app = express();
    const config = { ...container.authConfig, providers: new Map([[provider.id, provider]]),
      allowedEmailDomains: new Set(["example.invalid"]), clientAppUrl: "https://office.example.invalid" };
    app.use("/api/auth", createAuthRouter({ config, users: container.users }));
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

  async function callback(code: string, calendarId?: string) {
    const state = createState(container.authConfig.stateSecret, { userId: calendarId, provider: calendarId ? undefined : "google" });
    const response = await fetch(base + "/api/auth/google/callback?" + new URLSearchParams({ state, code }),
      { redirect: "manual" });
    return response.headers.get("location") ?? "";
  }

  async function join(token: string, sessionId: string) {
    const send = vi.fn();
    const client = { sessionId, send } as unknown as Client;
    room.clients.push(client);
    await room.onJoin(client, { token, email: "client@example.invalid" });
    room.clock.tick();
    expect(send).toHaveBeenCalledWith(S2C.WELCOME, expect.any(Object));
    expect(JSON.stringify(send.mock.calls)).not.toContain("@example.invalid");
    return client;
  }

  it("allows profile edits and a prior-token reconnect without restoring a changed or retired address", async () => {
    const token = (await callback("first")).split("#token=")[1];
    expect(token).toBeTruthy();
    expect(await container.users.findById(id)).toMatchObject({ id, email });
    const seat = await join(token, "first");
    room["handleUpdateProfile"](seat, { name: "Edited", avatarId: "sapphire" });
    expect(await container.users.findById(id)).toMatchObject({ id, name: "Edited", email });
    room.onLeave(seat);

    const current = "changed@example.invalid";
    exchange.mockResolvedValueOnce({ ...identity, email: current });
    expect(await callback("new")).toContain("#token=");
    const previous = await join(token, "return");
    expect(await container.users.findById(id)).toMatchObject({ email: current });
    room.onLeave(previous);

    exchange.mockResolvedValueOnce({ ...identity, invitationVerified: undefined });
    expect(await callback("retire")).toContain("#token=");
    await join(token, "older");
    expect(await container.users.findById(id)).not.toHaveProperty("email");
  });

  it("rejects an earlier exchange that returns after a later sign-in", async () => {
    let finish!: (result: OAuthIdentity) => void;
    exchange.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = callback("slow");
    await vi.waitFor(() => expect(exchange).toHaveBeenCalledWith("slow", expect.any(String)));
    expect(await callback("fast")).toContain("#token=");
    finish({ ...identity, email: "earlier@example.invalid" });
    expect(await pending).toMatch(/#error=sign_in_superseded$/);
    expect(await container.users.findById(id)).toMatchObject({ email });
  });

  it("cannot use a calendar state, rejected provider or failed storage to replace a destination", async () => {
    expect(await callback("ok")).toContain("#token=");
    expect(await callback("consent", id)).toBe("");
    expect(exchange).toHaveBeenCalledOnce();
    exchange.mockResolvedValueOnce({ ...identity, email: "rejected@external.invalid" });
    expect(await callback("denied")).toContain("#error=domain_not_allowed");
    vi.spyOn(container.users, "saveIdentity").mockRejectedValueOnce(new Error("private database detail"));
    expect(await callback("storage")).toBe("https://office.example.invalid/#error=sign_in_unavailable");
    expect(await container.users.findById(id)).toMatchObject({ email });
  });

  it("cannot reconstruct an address from a session after volatile storage restarts", async () => {
    const token = (await callback("ok")).split("#token=")[1];
    // initContainer is deliberately idempotent. Simulate the next process
    // with a fresh store and the same signing key.
    users = new InMemoryUserRepository();
    expect(await container.users.findById(id)).toBeNull();
    await join(token, "restored");
    expect(await container.users.findById(id)).not.toHaveProperty("email");
  });
});
