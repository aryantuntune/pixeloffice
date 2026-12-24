import type { Client } from "colyseus";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { S2C } from "@pixeloffice/shared";
import { GreytHrAuthError, type GreytHrAuthService } from "../auth/greythr/greythr-auth.service";
import { container } from "../container";
import { createAdminRouter } from "../http/admin.routes";
import { createAuthRouter } from "../http/auth.routes";
import { requestErrorHandler } from "../http/request-error";
import { OfficeRoom } from "../rooms/office.room";
import { diagnostic } from "./logger";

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
