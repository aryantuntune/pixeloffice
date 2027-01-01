import type { Client } from "colyseus";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gracefulShutdown } from "../lifecycle/shutdown";
import type { RedisStore } from "./redis";

// A private recording client for the connection boundary. No network, user
// keys, Redis database selection or database-wide cleanup in this suite.
function recordingRedis(healthy: boolean) {
  const calls: string[] = [];
  const values = new Map([["unrelated", "keep"]]);
  const users = new Set<string>();
  const client = new Proxy({}, {
    get(_target, command: string) {
      return async (key: string, arg: string) => {
        calls.push(command);
        if (!key?.startsWith("pixeloffice:google-calendar:")) throw new Error("unexpected key");
        switch (command) {
          case "set": values.set(key, arg); return "OK";
          case "get": return values.get(key) ?? null;
          case "del": return Number(values.delete(key));
          case "sadd": users.add(arg); return 1;
          case "srem": return Number(users.delete(arg));
          case "smembers": return [...users];
          default: throw new Error("unexpected command");
        }
      };
    },
  });
  const end = vi.fn(async () => {});
  const discard = vi.fn();
  const connection = { client, health: vi.fn(async () => healthy), end, discard } as unknown as RedisStore;
  return { connection, calls, values, end, discard };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("container grant selection and live-only presence", () => {
  it("lets a rejected grant finish its own disconnect during a calendar sweep", async () => {
    vi.resetModules();
    vi.stubEnv("GOOGLE_CLIENT_ID", "test-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-secret");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false, status: 400, json: async () => ({ error: "invalid_grant" }),
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { container } = await import("../container");
    const calendar = container.googleCalendar!;
    await container.googleTokenStore.save("fixture", { refreshToken: "rejected" });
    await calendar.refreshAll();
    expect(await container.googleTokenStore.get("fixture")).toBeNull();
    expect(calendar.calendarFreshness("fixture", Date.now())).toBe("unconnected");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalid_grant, connection removed"));
  });

  it.each(["healthy", "absent", "unreachable", "throws"] as const)(
    "selects grants before the first poll and cleans up with Redis %s", async mode => {
      vi.resetModules();
      vi.stubEnv("GOOGLE_CLIENT_ID", "test-id");
      vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-secret");
      vi.stubEnv("AUTH_REQUIRED", "false");
      vi.stubEnv("LOG_LEVEL", "info");
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("external request")));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { RedisStore } = await import("./redis");
      const fake = recordingRedis(mode === "healthy");
      const url = "redis://private-fixture.invalid";
      const healthy = mode === "healthy";
      const factory = vi.spyOn(RedisStore, "fromEnv");
      if (mode === "throws") factory.mockImplementation(() => { throw new Error(url); });
      else if (mode !== "absent") factory.mockReturnValue(fake.connection);
      const { container, initContainer } = await import("../container");
      const { OfficeRoom } = await import("../rooms/office.room");
      const calendar = container.googleCalendar!;
      const start = vi.spyOn(calendar, "start");
      const stop = vi.spyOn(calendar, "stop");
      const env = mode === "absent" ? {} : { REDIS_URL: url };
      await initContainer(env);
      await initContainer(env);
      try {
        expect(factory).toHaveBeenCalledOnce();
        expect(factory).toHaveBeenCalledWith(env);
        expect(start).toHaveBeenCalledOnce();
        expect(container.redis).toBe(healthy ? fake.connection : null);
        expect(fake.calls).toEqual(healthy ? ["smembers"] : []);
        if (mode === "unreachable" || mode === "throws") {
          expect(warn).toHaveBeenCalledWith(expect.stringContaining("redis.grants_fallback"));
        }
        expect(JSON.stringify(warn.mock.calls)).not.toContain(url);
        expect(fake.discard).toHaveBeenCalledTimes(mode === "unreachable" ? 1 : 0);
        expect(fake.end).not.toHaveBeenCalled();

        const grants = container.googleTokenStore;
        const record = { refreshToken: "test-grant", connectedAtMs: 10 };
        await grants.save("fixture", record);
        expect(await grants.get("fixture")).toEqual(record);
        expect(await grants.connectedUserIds()).toEqual(["fixture"]);
        await grants.delete("fixture");
        expect(await grants.get("fixture")).toBeNull();
        expect(fake.calls).toEqual(healthy
          ? ["smembers", "set", "sadd", "get", "smembers", "del", "srem", "get"] : []);

        fake.calls.length = 0;
        const room = new OfficeRoom();
        room.autoDispose = false;
        room.setPatchRate(null);
        room["wireServiceListeners"]();
        try {
          for (const sessionId of ["before", "after"]) {
            const client = { sessionId, send: vi.fn() } as unknown as Client;
            room.clients.push(client);
            await room.onJoin(client, { name: "Tester", avatarId: "ruby", department: "Design" });
            for (const state of ["FOCUS", "AWAY", "AVAILABLE"] as const) {
              room["handleSetStatus"](client, { state });
            }
            if (sessionId === "before") room.onLeave(client);
          }
        } finally {
          room.onDispose();
          room.clock.clear();
          room.clock.stop();
        }
        expect(fake.calls).toEqual([]);
        expect([...fake.values]).toEqual([["unrelated", "keep"]]);
        expect(fetch).not.toHaveBeenCalled();

        const exit = vi.fn();
        await gracefulShutdown({
          gameServer: { gracefullyShutdown: async () => {} },
          httpServer: { close: callback => callback?.() },
          closables: container.shutdownResources,
          logger: { log: vi.fn(), error: vi.fn() },
          setTimer: () => ({}),
          exit,
        });
        expect(exit).toHaveBeenCalledWith(0);
        expect(stop).toHaveBeenCalledOnce();
        expect(fake.end).toHaveBeenCalledTimes(healthy ? 1 : 0);
        expect(fake.discard).toHaveBeenCalledTimes(mode === "unreachable" ? 1 : 0);
        if (healthy) expect(stop.mock.invocationCallOrder[0]).toBeLessThan(fake.end.mock.invocationCallOrder[0]);
      } finally {
        calendar.stop();
      }
    },
  );
});


describe("disabled actual Calendar consumer leaves Redis entirely dormant", () => {
  it.each([
    { label: "absent", id: undefined, secret: undefined },
    { label: "empty", id: "", secret: "" },
    { label: "ID only", id: "fixture-id", secret: undefined },
    { label: "secret only", id: undefined, secret: "fixture-secret" },
    { label: "whitespace ID", id: " \t", secret: "fixture-secret" },
    { label: "whitespace secret", id: "fixture-id", secret: " \t" },
    { label: "both blank", id: " ", secret: " \t" },
  ])("does not select or contact Redis with $label Calendar credentials", async ({ id, secret }) => {
    vi.resetModules();
    vi.stubEnv("GOOGLE_CLIENT_ID", id);
    vi.stubEnv("GOOGLE_CLIENT_SECRET", secret);
    vi.stubEnv("AUTH_REQUIRED", "false");
    const fetcher = vi.fn().mockRejectedValue(new Error("unexpected provider request"));
    vi.stubGlobal("fetch", fetcher);
    const factories = await import("./factories");
    const { RedisStore } = await import("./redis");
    const fake = recordingRedis(true);
    const select = vi.spyOn(factories, "createGrantConnection");
    const dial = vi.spyOn(RedisStore, "fromEnv").mockReturnValue(fake.connection);
    const { container, initContainer } = await import("../container");
    // Even differing caller-supplied credential strings cannot make a grant
    // consumer exist if the actual adapter was never constructed.
    const env = { REDIS_URL: "redis://unused-fixture.invalid", GOOGLE_CLIENT_ID: "other-fixture-id", GOOGLE_CLIENT_SECRET: "other-fixture-secret" };
    expect(container.googleCalendar).toBeNull();
    expect(container.googleCalConfigured).toBe(false);
    await initContainer(env);
    await initContainer(env);
    expect(select).not.toHaveBeenCalled();
    expect(dial).not.toHaveBeenCalled();
    expect(fake.connection.health).not.toHaveBeenCalled();
    expect(container.redis).toBeNull();
    expect(container.shutdownResources).not.toContain(fake.connection);
    expect(fake.calls).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
    expect(fake.end).not.toHaveBeenCalled();
    expect(fake.discard).not.toHaveBeenCalled();
  });
});
