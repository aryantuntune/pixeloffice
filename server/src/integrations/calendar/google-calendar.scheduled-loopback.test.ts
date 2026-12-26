import { createServer as createRedisPeer, type AddressInfo, type Socket } from "node:net";
import { createServer as createHttpPeer } from "node:http";
import { expect, it } from "vitest";
import { InMemoryGoogleTokenStore, RedisGoogleTokenStore } from "../../auth/google-token.store";
import { createGrantConnection } from "../../persistence/factories";
import type { RedisStore } from "../../persistence/redis";
import { GoogleCalendarAdapter } from "./google-calendar.adapter";

// Owned literal-loopback fixtures exercise the actual locked ioredis client,
// real Redis grant adapter and HTTP Calendar fetches. No grant write, real
// identity, provider endpoint, or preexisting Redis database is involved.
const userId = "fixture-calendar-member";
const userIndex = "pixeloffice:google-calendar:users";
const grantKey = "pixeloffice:google-calendar:token:" + Buffer.from(userId).toString("base64url");
const bulk = (value: string) => "$" + Buffer.byteLength(value) + "\r\n" + value + "\r\n";
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function until(predicate: () => boolean, ms = 2_500) {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() >= deadline) throw Error("Owned synthetic fixture receipt did not arrive");
    await sleep(20);
  }
}

async function redisPeer() {
  const sockets = new Set<Socket>();
  const held: Socket[] = [];
  let accepted = 0, reads = 0, grants = 0, pings = 0, quits = 0, unexpected = 0;
  const server = createRedisPeer(socket => {
    accepted++;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let input = Buffer.alloc(0);
    socket.on("data", chunk => {
      input = Buffer.concat([input, chunk]);
      function invalid() { unexpected++; socket.destroy(); }
      if (input.length > 16_384) return invalid();
      while (input.length) {
        let end = input.indexOf("\r\n");
        if (end < 0) return;
        const header = input.subarray(0, end).toString();
        if (!/^\*[1-9][0-9]?$/.test(header)) return invalid();
        let offset = end + 2;
        const args: string[] = [];
        for (let i = 0; i < Number(header.slice(1)); i++) {
          end = input.indexOf("\r\n", offset);
          if (end < 0) return;
          const lengthHeader = input.subarray(offset, end).toString();
          if (!/^\$[0-9]+$/.test(lengthHeader)) return invalid();
          const length = Number(lengthHeader.slice(1));
          if (length > 4_096) return invalid();
          offset = end + 2;
          if (input.length < offset + length + 2) return;
          if (input.subarray(offset + length, offset + length + 2).toString() !== "\r\n") return invalid();
          args.push(input.subarray(offset, offset + length).toString());
          offset += length + 2;
        }
        input = input.subarray(offset);
        const command = args[0].toUpperCase(), sub = args[1]?.toUpperCase();
        if (command === "CLIENT" && ["SETINFO", "SETNAME"].includes(sub)) socket.write("+OK\r\n");
        else if (command === "PING" && args.length === 1) { pings++; socket.write("+PONG\r\n"); }
        else if (command === "SMEMBERS" && args.length === 2 && args[1] === userIndex) {
          reads++;
          held.push(socket);
        } else if (command === "GET" && args.length === 2 && args[1] === grantKey) {
          grants++;
          socket.write(bulk(JSON.stringify({ refreshToken: "synthetic-fixture-record", connectedAtMs: 1 })));
        } else if (command === "QUIT" && args.length === 1) { quits++; socket.end("+OK\r\n"); }
        else return invalid();
      }
    });
  });
  await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  return {
    url: "redis://127.0.0.1:" + (server.address() as AddressInfo).port,
    stats: () => ({ accepted, reads, grants, pings, quits, unexpected, held: held.length, sockets: sockets.size }),
    release(member: boolean) {
      for (const socket of held.splice(0)) {
        if (!socket.destroyed) socket.write(member ? "*1\r\n" + bulk(userId) : "*0\r\n");
      }
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function providerPeer(onEvent: () => void, slowError?: number) {
  const sockets = new Set<Socket>();
  let token = 0, events = 0, unexpected = 0;
  let errorBodyClosed = false;
  const server = createHttpPeer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "POST" && pathname === "/token") {
      req.resume();
      req.once("end", () => {
        token++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"access_token":"synthetic-fixture-access","expires_in":3600}');
      });
    } else if (req.method === "GET" && pathname === "/calendar/v3/calendars/primary/events") {
      events++;
      // Stop at the actual owned request receipt, before replying, so a
      // busy test runner cannot admit an unrelated next timer tick while
      // the assertion loop is waiting to observe an already-finished round.
      onEvent();
      if (slowError && events === 1) {
        // Deliver headers immediately but hold the rest of the error body
        // until teardown. Only the client can close this response early.
        res.once("close", () => { errorBodyClosed = !res.writableEnded; });
        res.writeHead(slowError, { "Content-Type": "application/json" });
        res.write('{"error":');
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"items":[]}');
    } else {
      unexpected++;
      res.writeHead(400);
      res.end();
    }
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  return {
    origin: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    stats: () => ({ token, events, unexpected }),
    errorBodyClosed: () => errorBodyClosed,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

it.each([503, 401])("cancels an unread HTTP %i events body before retry or shutdown", async status => {
  const provider = await providerPeer(() => {}, status);
  const store = new InMemoryGoogleTokenStore();
  store.save(userId, { refreshToken: "fixture-refresh" });
  const calls: string[] = [];
  const calendar = new GoogleCalendarAdapter({
    clientId: "fixture-id", clientSecret: "fixture-not-real", warn: () => {},
    tokenBase: provider.origin, apiBase: provider.origin,
  }, store, (url, init) => {
    if (new URL(url).origin !== provider.origin) throw Error("Unexpected nonfixture endpoint");
    const kind = init?.method === "POST" ? "token" : "events";
    calls.push(kind);
    (init as RequestInit).signal?.addEventListener("abort", () => calls.push("abort " + kind));
    return fetch(url, init);
  });
  try {
    await calendar.refreshUser(userId);
    const retry = status === 401;
    expect(calendar.calendarFreshness(userId, Date.now())).toBe(retry ? "fresh" : "unknown");
    const atReturn = calls.slice();
    calendar.stop();
    await until(provider.errorBodyClosed);
    expect(atReturn).toEqual(["token", "events", "abort events", ...(retry ? ["token", "events"] : [])]);
    expect(calls).toEqual(atReturn);
    expect(provider.stats()).toEqual({ token: retry ? 2 : 1, events: retry ? 2 : 1, unexpected: 0 });
  } finally {
    calendar.stop();
    await provider.close();
  }
});

it("one actual scheduled grant census survives many ticks/stop/restart; stale reply launches no user work, next round works once", async () => {
  const redis = await redisPeer();
  let store: RedisStore | null = null;
  let provider: Awaited<ReturnType<typeof providerPeer>> | undefined;
  let calendar: GoogleCalendarAdapter | undefined;
  let externalAttempts = 0;
  try {
    provider = await providerPeer(() => calendar?.stop());
    const origin = provider.origin;
    store = await createGrantConnection({ REDIS_URL: redis.url });
    expect(store).not.toBeNull();
    if (!store) throw Error("Owned synthetic backend was not selected");
    expect(store.client.status).toBe("ready");
    calendar = new GoogleCalendarAdapter({
      clientId: "fixture-id", clientSecret: "fixture-not-real", tokenBase: origin, apiBase: origin,
      pollIntervalMs: 200, warn: () => {},
    }, new RedisGoogleTokenStore(store), (url, init) => {
      if (new URL(url).origin !== origin) {
        externalAttempts++;
        return Promise.reject(Error("Unexpected nonfixture endpoint"));
      }
      return fetch(url, init);
    });
    calendar.start();
    await until(() => redis.stats().reads === 1);
    await sleep(680); // multiple actual interval callbacks while census held
    expect(redis.stats()).toMatchObject({ accepted: 1, pings: 1, reads: 1, held: 1, grants: 0 });
    expect(store.client.commandQueue.length).toBe(1);
    calendar.stop();
    calendar.start();
    await sleep(470);
    expect(redis.stats()).toMatchObject({ reads: 1, held: 1, grants: 0 });
    expect(store.client.commandQueue.length).toBe(1);

    // The previous generation's late response contains a synthetic member.
    // It must not start a GET or a token/event request in the new generation.
    redis.release(true);
    await until(() => redis.stats().reads === 2);
    expect(redis.stats()).toMatchObject({ reads: 2, held: 1, grants: 0 });
    expect(provider.stats()).toEqual({ token: 0, events: 0, unexpected: 0 });
    await sleep(440);
    expect(redis.stats()).toMatchObject({ reads: 2, held: 1, grants: 0 });
    expect(store.client.commandQueue.length).toBe(1);

    // Release only the current census. There should be one admitted refresh.
    redis.release(true);
    await until(() => provider!.stats().events === 1);
    calendar.stop();
    await sleep(250);
    // Entry, token and page grant checks. Stop at the event receipt prevents
    // the fourth (commit) read and publishing an abandoned response.
    expect(redis.stats()).toMatchObject({ accepted: 1, reads: 2, grants: 3, held: 0, unexpected: 0 });
    expect(calendar.calendarFreshness(userId, Date.now())).toBe("unknown");
    expect(provider.stats()).toEqual({ token: 1, events: 1, unexpected: 0 });
    expect(externalAttempts).toBe(0);
    expect(store.client.commandQueue.length).toBe(0);
    await store.end();
    await until(() => redis.stats().sockets === 0);
    expect(redis.stats()).toMatchObject({ quits: 1, sockets: 0 });
  } finally {
    calendar?.stop();
    redis.release(false);
    if (store) await store.end();
    await Promise.all([redis.close(), provider?.close()]);
  }
}, 10_000);
