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
    const edited = { name: "Edited", department: "Design", avatarId: "sapphire" } as const;
    await room["handleUpdateProfile"](seat, { ...edited, requestId: 1 });
    expect(seat.send).toHaveBeenCalledWith(S2C.PROFILE_SAVE_RESULT, { requestId: 1, status: "memory" });
    expect(await container.users.findById(id)).toEqual({ id, ...edited, email });
    room.onLeave(seat);

    const current = "changed@example.invalid";
    exchange.mockResolvedValueOnce({ ...identity, email: current });
    expect(await callback("new")).toContain("#token=");
    const previous = await join(token, "return");
    expect(previous.send).toHaveBeenCalledWith(S2C.WELCOME, expect.objectContaining({
      self: expect.objectContaining(edited),
    }));
    expect(await container.users.findById(id)).toEqual({ id, ...edited, email: current });
    room.onLeave(previous);

    exchange.mockResolvedValueOnce({ ...identity, invitationVerified: undefined });
    expect(await callback("retire")).toContain("#token=");
    await join(token, "older");
    expect(await container.users.findById(id)).toEqual({ id, ...edited });
  });

  it("orders same-account edits and reentry while a different account can still join", async () => {
    const token = (await callback("one")).split("#token=")[1];
    const first = await join(token, "first");
    const second = await join(token, "second");
    const persist = users.save.bind(users);
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const writes = vi.spyOn(users, "save").mockImplementationOnce(async (profile, changes) => {
      await paused;
      return persist(profile, changes);
    });
    const early = room["handleUpdateProfile"](first, { name: "Earlier", requestId: 1 });
    const late = room["handleUpdateProfile"](second, { name: "Latest", department: "Design", requestId: 2 });
    const returning = join(token, "returning");
    try {
      exchange.mockResolvedValueOnce({ ...identity, subject: "other", name: "Another" });
      const other = await join((await callback("other")).split("#token=")[1], "other");
      expect(other.send).toHaveBeenCalledWith(S2C.WELCOME, expect.objectContaining({
        self: expect.objectContaining({ name: "Another" }),
      }));
      expect(writes).toHaveBeenCalledOnce();
      expect(first.send).not.toHaveBeenCalledWith(S2C.PROFILE_SAVE_RESULT, expect.anything());
    } finally {
      release();
    }
    await Promise.all([early, late]);
    const joined = await returning;
    const latest = { name: "Latest", department: "Design" };
    expect(await users.findById(id)).toMatchObject({ ...latest, email });
    expect(joined.send).toHaveBeenCalledWith(S2C.WELCOME, expect.objectContaining({
      self: expect.objectContaining(latest),
    }));
    expect(second.send).toHaveBeenCalledWith(S2C.PROFILE_SAVE_RESULT, { requestId: 2, status: "memory" });
    expect(first.send).not.toHaveBeenCalledWith(S2C.PROFILE_SAVE_RESULT, expect.objectContaining({ requestId: 2 }));
  });

  it("keeps the prior display on failure, then accepts a retry without disclosing storage details", async () => {
    const token = (await callback("one")).split("#token=")[1];
    const seat = await join(token, "seat");
    const before = await users.findById(id);
    vi.spyOn(users, "save").mockRejectedValueOnce(new Error("private storage failure"));
    await room["handleUpdateProfile"](seat, { name: "Edited", requestId: 1 });
    expect(seat.send).toHaveBeenCalledWith(S2C.PROFILE_SAVE_RESULT, { requestId: 1, status: "failed" });
    expect(seat.send).not.toHaveBeenCalledWith(S2C.PLAYER_UPDATED, expect.anything());
    expect(room.listPlayers()).toMatchObject([{ name: before!.name }]);
    expect(await users.findById(id)).toEqual(before);
    await room["handleUpdateProfile"](seat, { name: "Edited", requestId: 2 });
    expect(await users.findById(id)).toMatchObject({ name: "Edited", email });
    expect(seat.send).toHaveBeenCalledWith(S2C.PROFILE_SAVE_RESULT, { requestId: 2, status: "memory" });
  });

  it("never publishes a late edit or receipt to a replacement socket", async () => {
    const token = (await callback("first")).split("#token=")[1];
    const seat = await join(token, "reused");
    const persist = users.save.bind(users);
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(users, "save").mockImplementationOnce(async (profile, changes) => {
      await paused;
      return persist(profile, changes);
    });
    const pending = room["handleUpdateProfile"](seat, { name: "Edited", requestId: 1 });
    room.onLeave(seat);
    exchange.mockResolvedValueOnce({ ...identity, subject: "other", name: "Replacement" });
    const replacement = await join((await callback("new")).split("#token=")[1], "reused");
    release();
    await pending;
    expect(replacement.send).not.toHaveBeenCalledWith(S2C.PROFILE_SAVE_RESULT, expect.anything());
    expect(replacement.send).not.toHaveBeenCalledWith(S2C.PLAYER_UPDATED, expect.anything());
    expect(room.listPlayers()).toMatchObject([{ name: "Replacement" }]);
    expect(await users.findById("google:other")).toMatchObject({ name: "Replacement" });
    expect(await users.findById(id)).toMatchObject({ name: "Edited" });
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
