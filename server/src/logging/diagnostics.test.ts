import { ErrorCode, Server, type Client } from "colyseus";
import { Client as OfficeClient } from "colyseus.js";
import { WebSocketTransport } from "@colyseus/ws-transport";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { C2S, ROOM_NAME, S2C } from "@pixeloffice/shared";
import { GreytHrAuthError, type GreytHrAuthService } from "../auth/greythr/greythr-auth.service";
import { container, initContainer } from "../container";
import { createAdminRouter } from "../http/admin.routes";
import { createAuthRouter } from "../http/auth.routes";
import { requestErrorHandler } from "../http/request-error";
import { OfficeRoom } from "../rooms/office.room";
import { diagnostic, transportLogger } from "./logger";

beforeAll(() => initContainer({}));

const sentinel = "PrivateSentinel";
const lines: unknown[][] = [];
const capture = (...args: unknown[]) => { lines.push(args); };

beforeEach(() => {
  vi.stubEnv("LOG_LEVEL", "debug");
  lines.length = 0;
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "info").mockImplementation(capture);
  vi.spyOn(console, "debug").mockImplementation(capture);
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("operational diagnostics", () => {
  it("only emits known categories and bounded status codes, respecting LOG_LEVEL", () => {
    diagnostic("auth.greythr_rejected", 401);
    diagnostic("calendar.create_fallback", 100_000);
    // @ts-expect-error - exercise runtime filtering of an untyped caller
    diagnostic(sentinel, 502);
    vi.stubEnv("LOG_LEVEL", "error");
    diagnostic("auth.greythr_unavailable", 502);
    diagnostic("redis.health_failed");
    expect(lines).toEqual([
      [expect.stringMatching(/WARN .* auth\.greythr_rejected status=401$/)],
      [expect.stringMatching(/WARN .* calendar\.create_fallback$/)],
      [expect.stringMatching(/ERROR .* redis\.health_failed$/)],
    ]);
  });

  it("delivers meeting, event and elevator updates without recording the session or activity", async () => {
    const room = new OfficeRoom();
    room.autoDispose = false;
    room.setPatchRate(null);
    room["wireServiceListeners"]();
    const send = vi.fn();
    const sessionId = sentinel + "-session";
    const client = { sessionId, send } as unknown as Client;
    room.clients.push(client);
    try {
      await room.onJoin(client, { name: sentinel, department: "Product", avatarId: "ruby" });
      room.clock.tick(); // WELCOME is deliberately deferred until the join handshake completes.
      expect(send).toHaveBeenCalledWith(S2C.WELCOME, expect.anything());
      const snap = room["players"].get(sessionId)!;
      container.presence.emit("meeting-started", {
        sessionId, meeting: { id: "meeting-" + sentinel, title: "Private agenda" },
      });
      container.events.emit("created", {
        id: sentinel, title: "Private event", areaName: "Coffee Area", type: "COFFEE_BREAK",
      });
      expect(send).toHaveBeenCalledWith(S2C.MEETING_STARTED, expect.anything());
      expect(send).toHaveBeenCalledWith(S2C.EVENT_CREATED, expect.anything());
      const origin = room["floors"].get(snap.floorId!)!;
      const lift = origin.portals[0];
      snap.x = lift.x - 1;
      snap.y = lift.y;
      room["handleMove"](client, { x: lift.x, y: lift.y, dir: "right", moving: true });
      expect(snap.floorId).toBe(lift.toFloorId);
      expect(send).toHaveBeenCalledWith(S2C.FLOOR_CHANGED, expect.anything());
      room.onLeave(client);
      expect(lines).toEqual([]);
    } finally {
      room.onDispose();
      room.clock.clear();
      room.clock.stop();
    }
  });

  it("discards arbitrary transport logger arguments on every channel", () => {
    for (const log of Object.values(transportLogger)) {
      (log as (...args: unknown[]) => void)(sentinel, new Error(sentinel), { id: sentinel });
    }
    expect(lines).toEqual([
      [expect.stringMatching(/WARN .* realtime\.transport_warning$/)],
      [expect.stringMatching(/ERROR .* realtime\.transport_error$/)],
    ]);
  });

  it("isolates rejected joins and profile writes across the actual WebSocket transport", async () => {
    const http = createServer();
    const game = new Server({
      logger: transportLogger,
      transport: new WebSocketTransport({ server: http }),
      gracefullyShutdown: false,
      greet: false,
    });
    game.define(ROOM_NAME, OfficeRoom);
    const options = { name: "Probe", department: "Product", avatarId: "ruby" };
    const failure = () => Object.assign(new Error("private-" + sentinel), { code: 12345 });
    try {
      await game.listen(0, "127.0.0.1");
      const client = new OfficeClient("ws://127.0.0.1:" + (http.address() as AddressInfo).port);
      vi.spyOn(container.auth, "authenticate").mockRejectedValueOnce(failure());
      const auth = await client.joinOrCreate(ROOM_NAME, options).catch((err: unknown) => err);
      const save = vi.spyOn(container.users, "save").mockRejectedValueOnce(failure());
      const storage = await client.joinOrCreate(ROOM_NAME, options).catch((err: unknown) => err);

      // A healthy join after two failures must be able to update and keep playing,
      // even if persisting the first profile change fails in the background.
      const room = await client.joinOrCreate(ROOM_NAME, options);
      const names: string[] = [];
      room.onMessage("*", () => {});
      room.onMessage(S2C.PLAYER_UPDATED, (data: { name: string }) => names.push(data.name));
      try {
        save.mockRejectedValueOnce(failure());
        room.send(C2S.UPDATE_PROFILE, { name: "First" });
        await vi.waitFor(() => expect(names).toEqual(["First"]));
        room.send(C2S.UPDATE_PROFILE, { name: "Second" });
        await vi.waitFor(() => expect(names).toEqual(["First", "Second"]));
        expect(save).toHaveBeenCalledTimes(4);
      } finally {
        await room.leave();
      }
      expect(auth).toMatchObject({ code: ErrorCode.AUTH_FAILED, message: "Unable to sign in. Check your profile and try again." });
      expect(storage).toMatchObject({ code: ErrorCode.APPLICATION_ERROR, message: "Unable to join the office. Please try again." });
      expect(lines).toContainEqual([expect.stringMatching(/ERROR .* realtime\.unavailable$/)]);
      expect(lines).toContainEqual([expect.stringMatching(/WARN .* profile\.write_failed$/)]);
      expect(JSON.stringify(lines)).not.toContain(sentinel);
    } finally {
      await game.gracefullyShutdown(false);
    }
  });

  it("keeps names, bodies, credentials and provider errors out of real HTTP diagnostics", async () => {
    const app = express();
    app.use(express.json());
    const service = {
      loginWithCredentials: vi.fn()
        .mockRejectedValueOnce(new GreytHrAuthError("signin-" + sentinel, 401))
        .mockRejectedValueOnce(Object.assign(new Error(sentinel), { name: "provider-" + sentinel })),
    } as unknown as GreytHrAuthService;
    app.use("/auth", createAuthRouter({
      config: container.authConfig, users: container.users, greytHrLogin: { subdomain: sentinel, service },
    }));
    app.use("/admin", createAdminRouter());
    app.get("/failure", () => { throw Object.assign(new Error(sentinel), { status: 10001 }); });
    app.use(requestErrorHandler);
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const post = (path: string, body: string) => fetch(base + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    });
    try {
      const credentials = JSON.stringify({ loginId: sentinel, password: "credential-" + sentinel });
      expect((await post("/auth/greythr/login", credentials)).status).toBe(401);
      expect((await post("/auth/greythr/login", credentials)).status).toBe(502);
      expect((await post("/admin/meetings", JSON.stringify({
        title: "meeting-" + sentinel, startsInMinutes: 8, participantIds: ["user-" + sentinel],
      }))).status).toBe(201);
      const invalid = await post("/failure", '{"report":"' + sentinel);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: "Internal server error" });
      expect((await fetch(base + "/failure")).status).toBe(500);
      expect(lines).toEqual([
        [expect.stringMatching(/auth\.greythr_rejected status=401$/)],
        [expect.stringMatching(/auth\.greythr_unavailable status=502$/)],
        [expect.stringMatching(/http\.request_failed status=400$/)],
        [expect.stringMatching(/http\.request_failed status=500$/)],
      ]);
      expect(JSON.stringify(lines)).not.toContain(sentinel);
    } finally {
      server.close();
    }
  });
});
