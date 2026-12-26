import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Redis from "ioredis";
import { RedisStore, redisRetryStrategy } from "./redis";

describe("redisRetryStrategy", () => {
  it("never gives up (never returns null/undefined), even after many failures", () => {
    for (const times of [1, 2, 3, 4, 10, 100, 100_000]) {
      expect(redisRetryStrategy(times)).toEqual(expect.any(Number));
    }
  });

  it("backs off with each attempt, capped at 5s", () => {
    expect(redisRetryStrategy(1)).toBe(200);
    expect(redisRetryStrategy(5)).toBe(1000);
    expect(redisRetryStrategy(1000)).toBe(5000);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const result = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { result, resolve, reject };
}

describe("startup probe and terminal close ownership", () => {
  let now = 0;
  beforeEach(() => {
    now = 0;
    // Advance the monotonic clock independently of timer callbacks to model a
    // late timer behind a received response. No actual Redis is used here.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.stubEnv("LOG_LEVEL", "info");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function held() {
    const store = new RedisStore({ url: "redis://127.0.0.1:1" });
    const driver = store.client;
    const connection = deferred<void>();
    const pong = deferred<string>();
    const ack = deferred<"OK">();
    const connect = vi.spyOn(driver, "connect").mockReturnValue(connection.result);
    const ping = vi.spyOn(driver, "ping").mockReturnValue(pong.result);
    const quit = vi.spyOn(driver, "quit").mockReturnValue(ack.result);
    const disconnect = vi.spyOn(driver, "disconnect").mockImplementation(() => {
      expect(driver.options.retryStrategy?.(1)).toBeNull();
      driver.status = "end";
    });
    const ready = () => { driver.status = "ready"; connection.resolve(); };
    return { store, driver, connection, pong, ack, connect, ping, quit, disconnect, ready };
  }

  it("coalesces a single probe and accepts a true PONG strictly inside its total budget", async () => {
    const h = held();
    const first = h.store.health();
    expect(h.store.health()).toBe(first);
    await Promise.resolve();
    expect(h.connect).toHaveBeenCalledOnce();
    now = 4_998;
    h.ready();
    await Promise.resolve();
    expect(h.ping).toHaveBeenCalledOnce();
    now = 4_999;
    h.pong.resolve("PONG");
    await expect(first).resolves.toBe(true);
    expect(h.store.health()).toBe(first);
    expect(h.driver.options.retryStrategy?.(2)).toBe(400);
    expect(vi.getTimerCount()).toBe(0);
    const end = h.store.end();
    expect(h.store.end()).toBe(end);
    expect(h.driver.options.retryStrategy?.(1)).toBeNull();
    await Promise.resolve();
    expect(h.quit).toHaveBeenCalledOnce();
    h.ack.resolve("OK");
    await end;
    expect(h.disconnect.mock.calls).toEqual([[false]]);
    expect(h.store.end()).toBe(end);
    await expect(h.store.health()).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([5_000, 5_001])("rejects PONG at monotonic t=%i even before the queued expiry timer", async time => {
    const h = held();
    const first = h.store.health();
    await Promise.resolve();
    h.ready();
    await Promise.resolve();
    expect(h.ping).toHaveBeenCalledOnce();
    now = time;
    h.pong.resolve("PONG");
    await expect(first).resolves.toBe(false);
    expect(h.disconnect.mock.calls).toEqual([[false]]);
    expect(h.quit).not.toHaveBeenCalled();
    h.store.discard();
    await expect(h.store.health()).resolves.toBe(false);
    expect(h.disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not dispatch PING after a late handshake even if the expiry timer did not run", async () => {
    const h = held();
    const first = h.store.health();
    await Promise.resolve();
    now = 5_000;
    h.ready();
    await expect(first).resolves.toBe(false);
    expect(h.ping).not.toHaveBeenCalled();
    expect(h.disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops a held connection when the startup timer fires and observes a late rejection", async () => {
    const h = held();
    const first = h.store.health();
    await Promise.resolve();
    now = 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toBe(false);
    h.connection.reject(new Error("private-fixture-endpoint"));
    await Promise.resolve();
    expect(h.ping).not.toHaveBeenCalled();
    expect(h.disconnect.mock.calls).toEqual([[false]]);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("private-fixture-endpoint");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closing while connecting cancels promptly without QUIT, ignores late driver ready", async () => {
    const h = held();
    const first = h.store.health();
    await Promise.resolve();
    const end = h.store.end();
    expect(h.store.end()).toBe(end);
    await end;
    await expect(first).resolves.toBe(false);
    h.ready();
    await Promise.resolve();
    await expect(h.store.health()).resolves.toBe(false);
    expect(h.ping).not.toHaveBeenCalled();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.disconnect.mock.calls).toEqual([[false]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a late QUIT acknowledgment and emits only the fixed uncertain-close diagnostic", async () => {
    const h = held();
    const selection = h.store.health();
    await Promise.resolve();
    h.ready();
    await Promise.resolve();
    h.pong.resolve("PONG");
    await expect(selection).resolves.toBe(true);
    const end = h.store.end();
    await Promise.resolve();
    now = 1_500;
    h.ack.resolve("OK");
    await end;
    expect(h.quit).toHaveBeenCalledOnce();
    expect(h.disconnect.mock.calls).toEqual([[false]]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/WARN .* redis\.close_unconfirmed$/));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("coalesces driver callbacks for one epoch, preserving the current callback when an older setup finishes late", async () => {
    const h = held();
    const driver = h.driver as unknown as {
      connectionEpoch: number;
      _readyCheck(callback: (error: Error | null, info?: unknown) => void): void;
    };
    const loading = deferred<string>();
    const ready = deferred<string>();
    const info = vi.spyOn(h.driver, "info").mockReturnValueOnce(loading.result).mockReturnValueOnce(ready.result);
    h.driver.options.maxLoadingRetryTime = 120;
    h.driver.status = "connect";
    driver.connectionEpoch = 2;
    const current = vi.fn();
    const retiredEpochCallback = vi.fn();
    driver._readyCheck(current);
    driver._readyCheck(retiredEpochCallback);
    expect(info).toHaveBeenCalledOnce();
    loading.resolve("loading:1\r\nloading_eta_seconds:600\r\n");
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(120);
    expect(info).toHaveBeenCalledTimes(2);
    ready.resolve("loading:0\r\nvalue:contains:colon\r\n");
    await Promise.resolve();
    expect(current).toHaveBeenCalledOnce();
    expect(current).toHaveBeenCalledWith(null, expect.objectContaining({ loading: "0", value: "contains:colon" }));
    expect(retiredEpochCallback).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    h.store.discard();
  });

  it("invalidates the closed epoch and ignores a stale INFO response during a current attempt or retirement", async () => {
    const h = held();
    const driver = h.driver as unknown as {
      connectionEpoch: number;
      _readyCheck(callback: (error: Error | null, info?: unknown) => void): void;
    };
    const old = deferred<string>();
    const current = deferred<string>();
    const info = vi.spyOn(h.driver, "info").mockReturnValueOnce(old.result).mockReturnValueOnce(current.result);
    h.driver.status = "connect";
    driver.connectionEpoch = 1;
    const oldCallback = vi.fn();
    const currentCallback = vi.fn();
    driver._readyCheck(oldCallback);
    h.driver.status = "close";
    h.driver.emit("close");
    driver.connectionEpoch = 2;
    h.driver.status = "connect";
    driver._readyCheck(currentCallback);
    old.resolve("loading:1\r\nloading_eta_seconds:600\r\n");
    await Promise.resolve();
    expect(oldCallback).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(info).toHaveBeenCalledTimes(2);
    h.store.discard();
    current.resolve("loading:1\r\nloading_eta_seconds:600\r\n");
    await Promise.resolve();
    expect(currentCallback).not.toHaveBeenCalled();
    driver._readyCheck(vi.fn());
    expect(info).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears an active epoch loading timer on transport close instead of refreshing the new connection", async () => {
    const h = held();
    const driver = h.driver as unknown as {
      connectionEpoch: number;
      _readyCheck(callback: (error: Error | null, info?: unknown) => void): void;
    };
    const info = vi.spyOn(h.driver, "info").mockResolvedValue("loading:1\r\nloading_eta_seconds:600\r\n");
    h.driver.options.maxLoadingRetryTime = 600_000;
    h.driver.status = "connect";
    driver.connectionEpoch = 1;
    const callback = vi.fn();
    driver._readyCheck(callback);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    h.driver.status = "reconnecting";
    h.driver.emit("close");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(info).toHaveBeenCalledOnce();
    expect(callback).not.toHaveBeenCalled();
    h.store.discard();
  });

  it("also clears the exact lingering driver watchdog when the raw client already reports end", () => {
    const h = held();
    const driver = h.driver as unknown as { socketTimeoutTimer?: NodeJS.Timeout; setSocketTimeout(): void };
    const original = driver.setSocketTimeout;
    driver.socketTimeoutTimer = setTimeout(() => {}, 600_000);
    h.driver.status = "end";
    h.store.discard();
    expect(h.disconnect).not.toHaveBeenCalled();
    expect(driver.socketTimeoutTimer).toBeUndefined();
    expect(driver.setSocketTimeout).not.toBe(original);
    // A late data callback would normally call the raw method again.
    driver.setSocketTimeout();
    expect(vi.getTimerCount()).toBe(0);
    h.store.discard();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("an unready selected connection retires without waiting for a reconnect or QUIT", async () => {
    const h = held();
    const selection = h.store.health();
    await Promise.resolve();
    h.ready();
    await Promise.resolve();
    h.pong.resolve("PONG");
    await expect(selection).resolves.toBe(true);
    h.driver.status = "reconnecting";
    await h.store.end();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.disconnect.mock.calls).toEqual([[false]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("locked ioredis lifecycle option precedence", () => {
  it.each([
    "redis://fixture-user:fixture-password@127.0.0.1:6380/3?connectionName=fixture&family=4",
    "rediss://fixture-user:fixture-password@[::1]:6381/4?connectionName=fixture&family=6",
    "/run/fixture-local.sock?db=5&connectionName=fixture",
  ])("pins lifecycle options without changing other driver URL settings", url => {
    const attempted = url + "&disconnectTimeout=600000&retryStrategy=none&lazyConnect=0&enableOfflineQueue=false&autoResendUnfulfilledCommands=false&maxRetriesPerRequest=9&socketTimeout=600000";
    const legacy = new Redis(attempted, { lazyConnect: true, enableReadyCheck: false, maxRetriesPerRequest: 1, retryStrategy: redisRetryStrategy });
    const store = new RedisStore({ url: attempted });
    try {
      const { lazyConnect, disconnectTimeout, retryStrategy, ...unchanged } = store.client.options;
      const { lazyConnect: _lazy, disconnectTimeout: _disconnect, retryStrategy: _retry, ...original } = legacy.options;
      expect(unchanged).toEqual(original);
      expect(lazyConnect).toBe(true);
      expect(disconnectTimeout).toBe(2_000);
      expect(retryStrategy?.(1)).toBe(200);
      expect(store.client.status).toBe("wait");
      store.discard();
      expect(retryStrategy?.(1)).toBeNull();
    } finally {
      store.discard();
      legacy.disconnect(false);
    }
  });
});
