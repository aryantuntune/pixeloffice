import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGrantConnection } from "./factories";
import { RedisStore } from "./redis";

// Real locked ioredis against an owned ephemeral RESP peer on literal
// loopback. Only protocol setup, PING and QUIT are accepted. No Redis keys,
// grants, external endpoints or provider operations are involved.
type Mode = {
  setup?: "hold";
  ping?: "hold" | "nonpong";
  quit?: "hold" | "ack-only";
  halfOpen?: boolean;
};

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean, within = 4_000) {
  const deadline = performance.now() + within;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("Synthetic loopback receipt did not arrive");
    await sleep(20);
  }
}

async function peer(mode: Mode = {}) {
  const sockets = new Set<Socket>();
  const setupReplies: Socket[] = [];
  const pingReplies: Socket[] = [];
  const quitReplies: Socket[] = [];
  let accepted = 0;
  let setups = 0;
  let pings = 0;
  let quits = 0;
  let peerEnds = 0;
  let unexpected = 0;
  const server = createServer({ allowHalfOpen: mode.halfOpen === true }, socket => {
    accepted++;
    sockets.add(socket);
    socket.on("end", () => { peerEnds++; });
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on("data", chunk => {
      pending = Buffer.concat([pending, chunk]);
      function reject() { unexpected++; socket.destroy(); }
      if (pending.length > 16_384) return reject();
      while (pending.length) {
        let lineEnd = pending.indexOf("\r\n");
        if (lineEnd < 0) return;
        const header = pending.subarray(0, lineEnd).toString();
        if (!/^\*[1-9][0-9]?$/.test(header)) return reject();
        let offset = lineEnd + 2;
        const args: string[] = [];
        for (let i = 0; i < Number(header.slice(1)); i++) {
          lineEnd = pending.indexOf("\r\n", offset);
          if (lineEnd < 0) return;
          const lengthHeader = pending.subarray(offset, lineEnd).toString();
          if (!/^\$[0-9]+$/.test(lengthHeader)) return reject();
          const length = Number(lengthHeader.slice(1));
          if (length > 4_096) return reject();
          offset = lineEnd + 2;
          if (pending.length < offset + length + 2) return;
          if (pending.subarray(offset + length, offset + length + 2).toString() !== "\r\n") return reject();
          args.push(pending.subarray(offset, offset + length).toString());
          offset += length + 2;
        }
        pending = pending.subarray(offset);
        const command = args[0].toUpperCase();
        const sub = args[1]?.toUpperCase();
        if (command === "CLIENT" && (sub === "SETINFO" || sub === "SETNAME")) {
          setups++;
          if (mode.setup === "hold") setupReplies.push(socket);
          else socket.write("+OK\r\n");
        } else if (command === "PING" && args.length === 1) {
          pings++;
          if (mode.ping === "hold") pingReplies.push(socket);
          else socket.write(mode.ping === "nonpong" ? "+NOT-PONG\r\n" : "+PONG\r\n");
        } else if (command === "QUIT" && args.length === 1) {
          quits++;
          if (mode.quit === "hold") quitReplies.push(socket);
          else if (mode.quit === "ack-only") socket.write("+OK\r\n");
          else socket.end("+OK\r\n");
        } else return reject();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  function release(list: Socket[], response: string) {
    let attempted = 0;
    for (const socket of list.splice(0)) {
      if (!socket.destroyed && socket.writable) { socket.write(response); attempted++; }
    }
    return attempted;
  }
  return {
    url: "redis://127.0.0.1:" + (server.address() as AddressInfo).port,
    stats: () => ({ accepted, setups, pings, quits, peerEnds, open: sockets.size, unexpected }),
    releaseSetup: () => release(setupReplies, "+OK\r\n"),
    releasePing: () => release(pingReplies, "+PONG\r\n"),
    releaseQuit: () => release(quitReplies, "+OK\r\n"),
    dropAll: () => { for (const socket of sockets) socket.destroy(); },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe("actual Redis startup selection and shutdown against loopback RESP", () => {
  beforeEach(() => {
    vi.stubEnv("LOG_LEVEL", "info");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function withPeer(mode: Mode, run: (
    mock: Awaited<ReturnType<typeof peer>>,
    store: RedisStore,
    selection: Promise<RedisStore | null>,
    start: number,
  ) => Promise<void>) {
    const mock = await peer(mode);
    // Exercise real URL parsing and pinning; the URL cannot lengthen the
    // terminal socket-close budget or replace the retry-ownership function.
    const env = { REDIS_URL: mock.url + "?disconnectTimeout=600000&retryStrategy=none&lazyConnect=0" };
    const locate = vi.spyOn(RedisStore, "fromEnv");
    const start = performance.now();
    const selection = createGrantConnection(env);
    const store = locate.mock.results[0].value as RedisStore;
    try {
      await run(mock, store, selection, start);
      expect(mock.stats().unexpected).toBe(0);
    } finally {
      store.discard();
      await mock.close();
      await selection;
    }
  }

  async function terminal(store: RedisStore, mock: Awaited<ReturnType<typeof peer>>, connections: number) {
    // With a half-open TCP peer, its own write side may remain open. Observe
    // the actual driver's destroyed stream, not misleading raw ready status.
    await until(() => store.client.stream.destroyed, 3_500);
    await sleep(450);
    expect(mock.stats().accepted).toBe(connections);
    expect(store.client.options.retryStrategy?.(1)).toBeNull();
    await expect(store.health()).resolves.toBe(false);
  }

  it("abandons the entire silent setup handshake within the startup budget; late setup does not send PING", async () => {
    await withPeer({ setup: "hold", halfOpen: true }, async (mock, store, selection, start) => {
      await until(() => mock.stats().setups === 2);
      expect(mock.stats().pings).toBe(0);
      await expect(selection).resolves.toBeNull();
      expect(performance.now() - start).toBeGreaterThanOrEqual(4_900);
      expect(performance.now() - start).toBeLessThan(6_500);
      await until(() => mock.stats().peerEnds === 1);
      expect(mock.releaseSetup()).toBe(2);
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ accepted: 1, pings: 0, quits: 0 });
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("redis.grants_fallback"));
    });
  }, 13_000);

  it("abandons one held PING in the total startup budget and never selects its late PONG", async () => {
    await withPeer({ ping: "hold", halfOpen: true }, async (mock, store, selection, start) => {
      await until(() => mock.stats().pings === 1);
      await expect(selection).resolves.toBeNull();
      expect(performance.now() - start).toBeGreaterThanOrEqual(4_900);
      expect(performance.now() - start).toBeLessThan(6_500);
      await until(() => mock.stats().peerEnds === 1);
      expect(mock.releasePing()).toBe(1);
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ pings: 1, quits: 0, accepted: 1 });
    });
  }, 13_000);

  it("discards a non-PONG candidate promptly without sending QUIT", async () => {
    await withPeer({ ping: "nonpong", quit: "hold" }, async (mock, store, selection, start) => {
      await expect(selection).resolves.toBeNull();
      expect(performance.now() - start).toBeLessThan(3_000);
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ pings: 1, quits: 0, open: 0 });
    });
  });

  it("retires an accepted setup immediately when closed before selection, even with late setup replies", async () => {
    await withPeer({ setup: "hold", halfOpen: true }, async (mock, store, selection) => {
      await until(() => mock.stats().setups === 2);
      const end = store.end();
      expect(store.end()).toBe(end);
      await end;
      await expect(selection).resolves.toBeNull();
      await until(() => mock.stats().peerEnds === 1);
      expect(mock.releaseSetup()).toBe(2);
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ pings: 0, quits: 0 });
    });
  }, 8_000);

  it("still selects an in-window PONG and reconnects an already-selected active store", async () => {
    await withPeer({}, async (mock, store, selection) => {
      await expect(selection).resolves.toBe(store);
      expect(store.client.status).toBe("ready");
      expect(store.client.options.retryStrategy?.(1)).toBe(200);
      expect(store.client.options.commandTimeout).toBeUndefined();
      expect(mock.stats()).toMatchObject({ pings: 1, accepted: 1 });
      mock.dropAll();
      await until(() => mock.stats().accepted === 2 && store.client.status === "ready");
      await expect(store.client.ping()).resolves.toBe("PONG");
      const end = store.end();
      expect(store.end()).toBe(end);
      await end;
      await terminal(store, mock, 2);
      expect(mock.stats()).toMatchObject({ pings: 2, quits: 1 });
      expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining("redis.close_unconfirmed"));
    });
  }, 8_000);

  it("bounds a silent ready-client QUIT, emits a redacted diagnostic, and never reconnects after a late ACK", async () => {
    await withPeer({ quit: "hold", halfOpen: true }, async (mock, store, selection) => {
      await expect(selection).resolves.toBe(store);
      const start = performance.now();
      const end = store.end();
      expect(store.end()).toBe(end);
      await until(() => mock.stats().quits === 1);
      await end;
      expect(performance.now() - start).toBeGreaterThanOrEqual(1_400);
      expect(performance.now() - start).toBeLessThan(3_000);
      expect(store.end()).toBe(end);
      await until(() => mock.stats().peerEnds === 1);
      expect(mock.releaseQuit()).toBe(1);
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ pings: 1, quits: 1 });
      expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/WARN .* redis\.close_unconfirmed$/));
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(mock.url);
    });
  }, 8_000);

  it("terminally closes the actual driver even when QUIT ACKs and the half-open peer never closes", async () => {
    await withPeer({ quit: "ack-only", halfOpen: true }, async (mock, store, selection) => {
      await expect(selection).resolves.toBe(store);
      const end = store.end();
      expect(store.end()).toBe(end);
      await end;
      await until(() => mock.stats().peerEnds === 1);
      expect(mock.stats().open).toBe(1);
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ pings: 1, quits: 1 });
      expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining("redis.close_unconfirmed"));
    });
  }, 8_000);

  it("retires on abrupt transport closure during QUIT without retry or raw errors", async () => {
    await withPeer({ quit: "hold" }, async (mock, store, selection) => {
      await expect(selection).resolves.toBe(store);
      const ending = store.end();
      await until(() => mock.stats().quits === 1);
      mock.dropAll();
      await ending;
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ pings: 1, quits: 1 });
      expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/WARN .* redis\.close_unconfirmed$/));
    });
  });
});
