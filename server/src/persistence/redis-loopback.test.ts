import { createServer, type AddressInfo, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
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
  socketTimeout?: boolean;
  readyCheck?: "loading" | "hold" | "load-once" | "reconnect-loading" | "noperm" | "error";
  loadingRetryMs?: number;
};

function bulk(value: string) {
  return "$" + Buffer.byteLength(value) + "\r\n" + value + "\r\n";
}
const LOADING_INFO = bulk("loading:1\r\nloading_eta_seconds:600\r\n");
const READY_INFO = bulk("loading:0\r\nfixture:value:with:colons\r\n");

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
  const infoReplies: Socket[] = [];
  let accepted = 0;
  let setups = 0;
  let pings = 0;
  let quits = 0;
  let infos = 0;
  let peerEnds = 0;
  let unexpected = 0;
  const server = createServer({ allowHalfOpen: mode.halfOpen === true }, socket => {
    const connection = ++accepted;
    let connectionInfos = 0;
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
        } else if (command === "INFO" && args.length === 1 && mode.readyCheck) {
          infos++;
          connectionInfos++;
          if (mode.readyCheck === "hold") infoReplies.push(socket);
          else if (mode.readyCheck === "noperm") socket.write("-NOPERM private-fixture-info\r\n");
          else if (mode.readyCheck === "error") socket.write("-ERR private-fixture-info\r\n");
          else if (mode.readyCheck === "loading"
            || (mode.readyCheck === "load-once" && connectionInfos === 1)
            || (mode.readyCheck === "reconnect-loading" && connection > 1)) socket.write(LOADING_INFO);
          else socket.write(READY_INFO);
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
  function fragment(list: Socket[], response: string) {
    const socket = list[0];
    if (!socket || socket.destroyed || !socket.writable) return 0;
    socket.write(response);
    return 1;
  }
  return {
    url: "redis://127.0.0.1:" + (server.address() as AddressInfo).port,
    stats: () => ({ accepted, setups, infos, pings, quits, peerEnds, open: sockets.size, unexpected }),
    releaseOneSetup: () => release(setupReplies.splice(0, 1), "+OK\r\n"),
    releaseSetup: () => release(setupReplies, "+OK\r\n"),
    fragmentPing: (part: string) => fragment(pingReplies, part),
    releasePing: (rest = "+PONG\r\n") => release(pingReplies, rest),
    fragmentQuit: (part: string) => fragment(quitReplies, part),
    releaseQuit: (rest = "+OK\r\n") => release(quitReplies, rest),
    fragmentInfo: (part: string) => fragment(infoReplies, part),
    releaseInfo: (rest = LOADING_INFO) => release(infoReplies, rest),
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
    const env = { REDIS_URL: mock.url + "?disconnectTimeout=600000&retryStrategy=none&lazyConnect=0"
      + (mode.socketTimeout ? "&socketTimeout=600000" : "")
      + (mode.readyCheck ? "&enableReadyCheck=1&maxLoadingRetryTime=" + (mode.loadingRetryMs ?? 600_000) : "") };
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

  function socketWatchdog(store: RedisStore) {
    return (store.client as unknown as { socketTimeoutTimer?: NodeJS.Timeout }).socketTimeoutTimer;
  }

  async function observeFragment(store: RedisStore, write: () => number) {
    const stream = store.client.stream;
    let seen = false;
    const received = () => { seen = true; };
    stream.once("data", received);
    try {
      expect(write()).toBe(1);
      await until(() => seen, 1_000);
      expect(socketWatchdog(store)).toBeUndefined();
    } finally {
      stream.off("data", received);
    }
  }

  async function terminal(store: RedisStore, mock: Awaited<ReturnType<typeof peer>>, connections: number) {
    // With a half-open TCP peer, its own write side may remain open. Observe
    // the actual driver's destroyed stream, not misleading raw ready status.
    await until(() => store.client.stream.destroyed, 3_500);
    await sleep(450);
    expect(mock.stats().accepted).toBe(connections);
    expect(store.client.options.retryStrategy?.(1)).toBeNull();
    expect(socketWatchdog(store)).toBeUndefined();
    await expect(store.health()).resolves.toBe(false);
  }

  it("abandons the entire silent setup handshake within the startup budget; late setup does not send PING", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const cancel = vi.spyOn(globalThis, "clearTimeout");
    await withPeer({ setup: "hold", halfOpen: true, socketTimeout: true }, async (mock, store, selection, start) => {
      await until(() => mock.stats().setups === 2);
      const original = socketWatchdog(store);
      expect(original?.hasRef()).toBe(true);
      expect(store.client.options.socketTimeout).toBe("600000");
      expect(mock.stats().pings).toBe(0);
      await expect(selection).resolves.toBeNull();
      expect(performance.now() - start).toBeGreaterThanOrEqual(4_900);
      expect(performance.now() - start).toBeLessThan(6_500);
      await until(() => mock.stats().peerEnds === 1);
      expect(cancel).toHaveBeenCalledWith(original);
      expect(socketWatchdog(store)).toBeUndefined();
      // Send just one late setup reply, leaving the other queued. Without
      // the terminal fence, the real driver's once-data handler rearms its
      // ten-minute timer precisely in this state.
      expect(store.client.commandQueue.length).toBe(2);
      const previous = timer.mock.calls.length;
      await observeFragment(store, mock.releaseOneSetup);
      expect(store.client.commandQueue.length).toBe(1);
      expect(timer.mock.calls.slice(previous).some(call => Number(call[1]) === 600_000)).toBe(false);
      expect(mock.releaseSetup()).toBe(1);
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ accepted: 1, pings: 0, quits: 0 });
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("redis.grants_fallback"));
    });
  }, 13_000);

  it("abandons one held PING in the total startup budget and never selects its late PONG", async () => {
    const cancel = vi.spyOn(globalThis, "clearTimeout");
    await withPeer({ ping: "hold", halfOpen: true, socketTimeout: true }, async (mock, store, selection, start) => {
      await until(() => mock.stats().pings === 1);
      const original = socketWatchdog(store);
      expect(original?.hasRef()).toBe(true);
      await expect(selection).resolves.toBeNull();
      expect(performance.now() - start).toBeGreaterThanOrEqual(4_900);
      expect(performance.now() - start).toBeLessThan(6_500);
      await until(() => mock.stats().peerEnds === 1);
      expect(cancel).toHaveBeenCalledWith(original);
      expect(socketWatchdog(store)).toBeUndefined();
      await observeFragment(store, () => mock.fragmentPing("+PO"));
      expect(store.client.commandQueue.length).toBe(1);
      expect(mock.releasePing("NG\r\n")).toBe(1);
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
    await withPeer({ socketTimeout: true }, async (mock, store, selection) => {
      await expect(selection).resolves.toBe(store);
      expect(store.client.options.socketTimeout).toBe("600000");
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
    const cancel = vi.spyOn(globalThis, "clearTimeout");
    await withPeer({ quit: "hold", halfOpen: true, socketTimeout: true }, async (mock, store, selection) => {
      await expect(selection).resolves.toBe(store);
      const start = performance.now();
      const end = store.end();
      expect(store.end()).toBe(end);
      await until(() => mock.stats().quits === 1);
      const original = socketWatchdog(store);
      expect(original?.hasRef()).toBe(true);
      await end;
      expect(performance.now() - start).toBeGreaterThanOrEqual(1_400);
      expect(performance.now() - start).toBeLessThan(3_000);
      expect(store.end()).toBe(end);
      await until(() => mock.stats().peerEnds === 1);
      expect(cancel).toHaveBeenCalledWith(original);
      expect(socketWatchdog(store)).toBeUndefined();
      await observeFragment(store, () => mock.fragmentQuit("+O"));
      expect(store.client.commandQueue.length).toBe(1);
      expect(mock.releaseQuit("K\r\n")).toBe(1);
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ pings: 1, quits: 1 });
      expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/WARN .* redis\.close_unconfirmed$/));
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(mock.url);
    });
  }, 8_000);

  it("terminally closes the actual driver even when QUIT ACKs and the half-open peer never closes", async () => {
    await withPeer({ quit: "ack-only", halfOpen: true, socketTimeout: true }, async (mock, store, selection) => {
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

  it("cancels the actual configured loading retry when the total startup budget expires", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const cancel = vi.spyOn(globalThis, "clearTimeout");
    await withPeer({ readyCheck: "loading", socketTimeout: true, halfOpen: true }, async (mock, store, selection, start) => {
      await until(() => timer.mock.calls.some(call => Number(call[1]) === 600_000) && mock.stats().infos === 1);
      // INFO itself may have a short-lived socket watchdog of the same
      // duration. Wait until its PONG-independent response has been parsed.
      await until(() => (store as unknown as { readyCheckAttempt?: { timer?: NodeJS.Timeout } }).readyCheckAttempt?.timer !== undefined);
      const owned = (store as unknown as { readyCheckAttempt: { timer: NodeJS.Timeout } }).readyCheckAttempt.timer;
      expect(owned.hasRef()).toBe(true);
      expect(store.client.options.enableReadyCheck).toBe("1");
      expect(store.client.options.maxLoadingRetryTime).toBe("600000");
      await expect(selection).resolves.toBeNull();
      expect(performance.now() - start).toBeLessThan(6_500);
      expect(cancel).toHaveBeenCalledWith(owned);
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ infos: 1, pings: 0, quits: 0 });
    });
  }, 13_000);

  it("does not arm a loading timer or dispatch INFO from a late fragmented readiness reply", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    await withPeer({ readyCheck: "hold", socketTimeout: true, halfOpen: true }, async (mock, store, selection) => {
      await until(() => mock.stats().infos === 1);
      await expect(selection).resolves.toBeNull();
      await until(() => mock.stats().peerEnds === 1);
      const previous = timer.mock.calls.length;
      const first = LOADING_INFO.slice(0, 11);
      await observeFragment(store, () => mock.fragmentInfo(first));
      expect(mock.releaseInfo(LOADING_INFO.slice(first.length))).toBe(1);
      await terminal(store, mock, 1);
      expect(timer.mock.calls.slice(previous).some(call => Number(call[1]) === 600_000)).toBe(false);
      expect(mock.stats()).toMatchObject({ infos: 1, pings: 0, quits: 0 });
    });
  }, 13_000);

  it("preserves configured loading retry cadence and reaches readiness on startup and on selected reconnect", async () => {
    await withPeer({ readyCheck: "load-once", loadingRetryMs: 120, socketTimeout: true }, async (mock, store, selection, start) => {
      await expect(selection).resolves.toBe(store);
      expect(performance.now() - start).toBeGreaterThanOrEqual(110);
      expect(mock.stats()).toMatchObject({ accepted: 1, infos: 2, pings: 1 });
      expect(store.client.options.maxLoadingRetryTime).toBe("120");
      mock.dropAll();
      await until(() => mock.stats().accepted === 2 && store.client.status === "ready");
      expect(mock.stats().infos).toBe(4);
      await expect(store.client.ping()).resolves.toBe("PONG");
      await store.end();
      await terminal(store, mock, 2);
      expect(mock.stats()).toMatchObject({ infos: 4, pings: 2, quits: 1 });
    });
  }, 8_000);

  it("cancels a selected backend's loading reconnect when it retires, without QUIT or another INFO", async () => {
    const cancel = vi.spyOn(globalThis, "clearTimeout");
    await withPeer({ readyCheck: "reconnect-loading", socketTimeout: true, halfOpen: true }, async (mock, store, selection) => {
      await expect(selection).resolves.toBe(store);
      mock.dropAll();
      await until(() => mock.stats().accepted === 2 && mock.stats().infos === 2);
      await until(() => (store as unknown as { readyCheckAttempt?: { timer?: NodeJS.Timeout } }).readyCheckAttempt?.timer !== undefined);
      const owned = (store as unknown as { readyCheckAttempt: { timer: NodeJS.Timeout } }).readyCheckAttempt.timer;
      expect(store.client.status).toBe("connect");
      expect(owned.hasRef()).toBe(true);
      expect(store.client.options.retryStrategy?.(1)).toBe(200);
      await store.end();
      expect(cancel).toHaveBeenCalledWith(owned);
      await terminal(store, mock, 2);
      expect(mock.stats()).toMatchObject({ infos: 2, pings: 1, quits: 0 });
    });
  }, 9_000);

  it.each(["noperm", "error"] as const)("preserves configured INFO %s behavior without logging the peer reply", async readyCheck => {
    await withPeer({ readyCheck }, async (mock, store, selection) => {
      if (readyCheck === "noperm") {
        await expect(selection).resolves.toBe(store);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("redis.ready_check_acl_skipped"));
        await store.end();
      } else {
        await expect(selection).resolves.toBeNull();
      }
      await terminal(store, mock, 1);
      expect(mock.stats()).toMatchObject({ infos: 1, pings: readyCheck === "noperm" ? 1 : 0, quits: readyCheck === "noperm" ? 1 : 0 });
      expect(JSON.stringify([vi.mocked(console.warn).mock.calls, vi.mocked(console.error).mock.calls])).not.toContain("private-fixture-info");
    });
  }, 8_000);

  it.each(["startup", "shutdown", "startup-loading", "reconnect-loading"] as const)("an actual %s child exits naturally with ten-minute configured driver timeouts", async phase => {
    const mock = await peer({
      ...(phase === "startup" ? { ping: "hold" } : phase === "shutdown" ? { quit: "hold" }
        : { readyCheck: phase === "startup-loading" ? "loading" : "reconnect-loading" }),
      halfOpen: true,
    });
    const childScript = [
      'const { createGrantConnection } = require("./src/persistence/factories.ts");',
      '(async () => {',
      '  const selected = await createGrantConnection({ REDIS_URL: process.env.FIXTURE_REDIS_URL });',
      '  if (process.env.FIXTURE_PHASE.startsWith("startup")) {',
      '    if (selected !== null) throw new Error("unexpected selection");',
      '  } else {',
      '    if (selected === null) throw new Error("unexpected fallback");',
      '    if (process.env.FIXTURE_PHASE === "reconnect-loading") {',
      '      console.log("OWNED-REDIS-SELECTED");',
      '      await new Promise(resolve => process.stdin.once("data", resolve));',
      '      process.stdin.pause();',
      '      if (!selected.readyCheckAttempt?.timer?.hasRef() || selected.client.status !== "connect") throw new Error("not reconnect-loading");',
      '    }',
      '    await selected.end();',
      '  }',
      '  console.log("OWNED-REDIS-RETIRED");',
      // No forced process exit. A leaked referenced watchdog prevents exit.
      '})().catch(() => { console.error("synthetic fixture failed"); process.exitCode = 1; });',
    ].join("\n");
    const child = spawn(process.execPath, ["--import", "tsx", "-e", childScript], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        LOG_LEVEL: "info", FIXTURE_PHASE: phase,
        FIXTURE_REDIS_URL: mock.url + "?socketTimeout=600000&disconnectTimeout=600000&retryStrategy=none"
          + (phase.endsWith("loading") ? "&enableReadyCheck=1&maxLoadingRetryTime=600000" : ""),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", data => { output += data.toString(); });
    child.stdin.on("error", () => {});
    child.stderr.resume();
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    void closed.catch(() => {});
    let timeout: NodeJS.Timeout | undefined;
    try {
      if (phase === "reconnect-loading") {
        await until(() => output.includes("OWNED-REDIS-SELECTED"));
        mock.dropAll();
        await until(() => mock.stats().accepted === 2 && mock.stats().infos === 2);
        await sleep(100);
        child.stdin.end("retire");
      } else child.stdin.end();
      const exit = await Promise.race([closed, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Retired child retained an active resource")), 12_000);
      })]);
      expect(exit).toEqual({ code: 0, signal: null });
      expect(output).toContain("OWNED-REDIS-RETIRED");
      expect(mock.stats()).toMatchObject({
        accepted: phase === "reconnect-loading" ? 2 : 1,
        infos: phase === "startup-loading" ? 1 : phase === "reconnect-loading" ? 2 : 0,
        pings: phase === "startup-loading" ? 0 : 1,
        quits: phase === "shutdown" ? 1 : 0,
        unexpected: 0,
      });
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      try { await closed; } finally { await mock.close(); }
    }
  }, 18_000);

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
