import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { ClientState, ErrorCode, Server, type Client as ServerClient } from "colyseus";
import { Client, type Room } from "colyseus.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { C2S, S2C, ROOM_NAME, OFFICE_SESSION_EXPIRED_CLOSE_CODE } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { DevAuthProvider } from "../auth/auth-provider";
import { JwtAuthProvider } from "../auth/jwt-auth.provider";
import { JwtService } from "../auth/jwt.service";
import { requireAuth } from "../auth/middleware";
import { transportLogger } from "../logging/logger";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));
afterEach(() => vi.restoreAllMocks());

const options = { name: "Fixture", department: "Engineering", avatarId: "ruby" } as const;
const claims = { sub: "google:fixture", name: "Fixture", email: "fixture@example.test", role: "member" } as const;

function auth(lifetime: number) {
  const jwt = new JwtService({ secret: "synthetic-expiry", expiresIn: lifetime, warn: () => {} });
  const provider = new JwtAuthProvider({ jwt, authRequired: false, fallback: new DevAuthProvider(), defaultDepartment: "Engineering" });
  vi.spyOn(container.auth, "authenticate").mockImplementation(input => provider.authenticate(input));
  return jwt;
}

describe("office session deadline", () => {
  it("expires a live signed websocket, releases membership, rejects its HTTP/room token, and leaves a guest healthy", async () => {
    const jwt = auth(3);
    const app = express();
    app.get("/office", requireAuth(jwt), (_req, res) => { res.sendStatus(204); });
    const http = createServer(app);
    const game = new Server({ logger: transportLogger, transport: new WebSocketTransport({ server: http }), gracefullyShutdown: false, greet: false });
    game.define(ROOM_NAME, OfficeRoom);
    const connected = new Set<Room>();
    try {
      await game.listen(0, "127.0.0.1");
      const host = "127.0.0.1:" + (http.address() as AddressInfo).port;
      const client = new Client("ws://" + host);
      const guest = await client.create(ROOM_NAME, { ...options, name: "Guest" });
      connected.add(guest);
      guest.onMessage("*", () => {});
      const departures: string[] = [];
      guest.onMessage(S2C.PLAYER_LEFT, d => departures.push(d.sessionId));
      const token = jwt.sign(claims);
      const who = await client.joinById(guest.roomId, { ...options, token });
      connected.add(who);
      let welcome: any;
      who.onMessage("*", () => {});
      who.onMessage(S2C.WELCOME, value => { welcome = value; });
      const closed = new Promise<number>(resolve => who.onLeave(resolve));
      await vi.waitFor(() => expect(welcome?.self?.userId).toBe(claims.sub));
      expect(welcome.self).not.toHaveProperty("expiresAt");
      expect(welcome.self).not.toHaveProperty("sessionExpiresAt");
      const checkHttp = () => fetch("http://" + host + "/office", { headers: { authorization: "Bearer " + token } });
      expect((await checkHttp()).status).toBe(204);
      expect(container.presence.getPresence(who.sessionId)).not.toBeNull();
      expect(await closed).toBe(OFFICE_SESSION_EXPIRED_CLOSE_CODE);
      connected.delete(who);
      expect(container.presence.getPresence(who.sessionId)).toBeNull();
      await vi.waitFor(() => expect(departures).toContain(who.sessionId));
      expect(container.registry.room?.listPlayers().some(p => p.sessionId === who.sessionId)).toBe(false);
      expect((await checkHttp()).status).toBe(401);
      await expect(client.joinById(guest.roomId, { ...options, token })).rejects.toMatchObject({ code: ErrorCode.AUTH_FAILED });
      const guestUpdated = vi.fn();
      guest.onMessage(S2C.PLAYER_UPDATED, guestUpdated);
      guest.send(C2S.UPDATE_PROFILE, { name: "Guest remains" });
      await vi.waitFor(() => expect(guestUpdated).toHaveBeenCalled());
      const fresh = new JwtService({ secret: "synthetic-expiry", expiresIn: 30, warn: () => {} }).sign(claims);
      const signedAgain = await client.joinById(guest.roomId, { ...options, token: fresh });
      connected.add(signedAgain);
      signedAgain.onMessage("*", () => {});
      expect(signedAgain.sessionId).not.toBe(who.sessionId);
    } finally {
      for (const room of connected) await room.leave().catch(() => {});
      await game.gracefullyShutdown(false);
    }
  }, 10000);

  it("rejects a join whose verified deadline passes while profile persistence is pending", async () => {
    const jwt = auth(60);
    const token = jwt.sign(claims);
    const expires = jwt.verify(token).exp * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(expires - 3000);
    const room = new OfficeRoom();
    room.autoDispose = false;
    room.setPatchRate(null);
    room["wireServiceListeners"]();
    let started!: () => void, release!: () => void;
    const entering = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const persist = container.users.save.bind(container.users);
    vi.spyOn(container.users, "save").mockImplementationOnce(async profile => {
      started(); await gate;
      return persist(profile);
    });
    const send = vi.fn();
    const peer = { sessionId: "delayed", state: ClientState.JOINING, send, leave: vi.fn() } as unknown as ServerClient;
    room.clients.push(peer);
    try {
      const pending = room.onJoin(peer, { ...options, token }).catch(error => error);
      await entering;
      clock.mockReturnValue(expires);
      release();
      expect(await pending).toMatchObject({ code: ErrorCode.AUTH_FAILED });
      room.clock.tick();
      expect(send).not.toHaveBeenCalled();
      expect(room.listPlayers()).toEqual([]);
      expect(container.presence.getPresence(peer.sessionId)).toBeNull();
    } finally {
      release();
      room.onDispose();
      room.clock.clear();
      room.clock.stop();
    }
  });

  it("fences an expired connection before the deadline timer runs, even if the exact session ID is reused", async () => {
    const jwt = auth(60), token = jwt.sign(claims), expires = jwt.verify(token).exp * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(expires - 3000);
    const room = new OfficeRoom();
    room.autoDispose = false;
    room.setPatchRate(null);
    room["wireServiceListeners"]();
    const send = vi.fn(), leave = vi.fn();
    const first = { sessionId: "same", state: ClientState.JOINING, send, leave } as unknown as ServerClient;
    room.clients.push(first);
    try {
      await room.onJoin(first, { ...options, token });
      room.clock.tick();
      send.mockClear();
      clock.mockReturnValue(expires);
      room["handleUpdateProfile"](first, { name: "Not permitted" });
      expect(send).not.toHaveBeenCalled();
      expect(room.listPlayers()).toEqual([]);
      room["expireSessions"](expires);
      expect(leave).toHaveBeenCalledOnce(); expect(leave).toHaveBeenCalledWith(OFFICE_SESSION_EXPIRED_CLOSE_CODE);
      expect(container.presence.getPresence(first.sessionId)).toBeNull();
      const replacement = { sessionId: "same", state: ClientState.JOINING, send: vi.fn(), leave: vi.fn() } as unknown as ServerClient;
      room.clients.push(replacement);
      await room.onJoin(replacement, { ...options, name: "Replacement" }); // guest fixture
      room["retireExpired"](first, expires);
      expect(room.listPlayers()).toMatchObject([{ name: "Replacement" }]);
    } finally {
      room.onDispose();
      room.clock.clear();
      room.clock.stop();
    }
  });
});
