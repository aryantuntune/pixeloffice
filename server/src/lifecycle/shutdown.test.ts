import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { S2C } from "@pixeloffice/shared";
import { gracefulShutdown, shutdownOwner, type ShutdownDeps } from "./shutdown";

const silentLogger = { log: () => {}, error: () => {} };

/** Build deps with stubs; overrides win. Timer is a no-op (never fires). */
function makeDeps(over: Partial<ShutdownDeps> = {}): {
  deps: ShutdownDeps;
  exit: ReturnType<typeof vi.fn>;
  graceful: ReturnType<typeof vi.fn>;
  httpClose: ReturnType<typeof vi.fn>;
} {
  const exit = vi.fn();
  const graceful = vi.fn().mockResolvedValue(undefined);
  const httpClose = vi.fn((cb?: (err?: Error) => void) => cb?.());
  const deps: ShutdownDeps = {
    gameServer: { gracefullyShutdown: graceful },
    httpServer: { close: httpClose },
    exit,
    logger: silentLogger,
    // No-op timer so the deadline never fires during the happy path.
    setTimer: () => ({ cancel: () => {} }),
    ...over,
  };
  return { deps, exit, graceful, httpClose };
}

describe("gracefulShutdown", () => {
  it("broadcasts a restart TOAST, drains colyseus, closes http, exits 0", async () => {
    const broadcast = vi.fn();
    const { deps, exit, graceful, httpClose } = makeDeps({
      getRoom: () => ({ broadcastToLive: broadcast }),
    });

    await gracefulShutdown(deps);

    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast.mock.calls[0][0]).toBe(S2C.TOAST);
    expect(broadcast.mock.calls[0][1]).toMatchObject({ kind: "broadcast" });
    // gracefullyShutdown called with exit=false (we own process exit).
    expect(graceful).toHaveBeenCalledWith(false);
    expect(httpClose).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("closes optional closables (db/redis pools)", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const end = vi.fn().mockResolvedValue(undefined);
    const { deps, exit } = makeDeps({ closables: [{ close }, { end }] });

    await gracefulShutdown(deps);

    expect(close).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("still exits 0 if there is no live room to broadcast to", async () => {
    const { deps, exit } = makeDeps({ getRoom: () => null });
    await gracefulShutdown(deps);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("continues shutting down even if colyseus shutdown rejects", async () => {
    const graceful = vi.fn().mockRejectedValue(new Error("boom"));
    const httpClose = vi.fn((cb?: (err?: Error) => void) => cb?.());
    const { deps, exit } = makeDeps({
      gameServer: { gracefullyShutdown: graceful },
      httpServer: { close: httpClose },
    });

    await gracefulShutdown(deps);

    expect(httpClose).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("gates admissions, confirms both drains and unregisters before the pool closes", async () => {
    const order: string[] = [];
    const { deps, exit } = makeDeps({
      layouts: {
        async beginDrain() { order.push("stop"); },
        transportDrained() { order.push("confirm"); return true; },
        async releaseAfterDrain() { order.push("release"); },
      },
      gameServer: { async gracefullyShutdown() { order.push("rooms"); } },
      httpServer: { close(cb) {
        order.push("http");
        cb?.(Object.assign(new Error(), { code: "ERR_SERVER_NOT_RUNNING" }));
      } },
      closables: [{ end: () => order.push("pool") }],
    });
    await gracefulShutdown(deps);
    expect(order).toEqual(["stop", "rooms", "confirm", "http", "release", "pool"]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it.each(["settle", "throw", "missing callback", "http", "deadline", "release"])(
    "leaves registration alone if the drain is uncertain at %s and closes resources", async fault => {
      let deadline!: () => void;
      const release = vi.fn(async () => { if (fault === "release") throw Error(); });
      const end = vi.fn();
      const { deps, exit } = makeDeps({
        layouts: {
          async beginDrain() { if (fault === "settle") throw Error(); },
          transportDrained: () => fault !== "missing callback",
          releaseAfterDrain: release,
        },
        gameServer: { async gracefullyShutdown() {
          if (fault === "deadline") deadline();
          if (fault === "throw") throw Error();
        } },
        setTimer: fn => { deadline = fn; return {}; },
        httpServer: { close: cb => cb?.(fault === "http" ? new Error() : undefined) },
        closables: [{ end }],
      });
      await gracefulShutdown(deps);
      expect(release).toHaveBeenCalledTimes(fault === "release" ? 1 : 0);
      expect(end).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenLastCalledWith(1);
    },
  );

  it("arms a failsafe during held drain, never releases after the deadline and exits only once", async () => {
    let fired!: () => void, settle!: () => void;
    const exit = vi.fn(), cancel = vi.fn(), release = vi.fn(async () => {});
    const { deps } = makeDeps({
      exit,
      layouts: {
        beginDrain: () => new Promise<void>(resolve => { settle = resolve; }),
        transportDrained: () => true,
        releaseAfterDrain: release,
      },
      setTimer: fn => { fired = fn; return { cancel }; },
    });
    const work = gracefulShutdown(deps);
    expect(exit).not.toHaveBeenCalled();
    fired();
    expect(exit.mock.calls).toEqual([[1]]);
    settle();
    await work;
    expect(release).not.toHaveBeenCalled();
    expect(exit.mock.calls).toEqual([[1]]);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels the failsafe at clean completion and ignores a late callback", async () => {
    let fired!: () => void;
    const cancel = vi.fn();
    const { deps, exit } = makeDeps({ setTimer: fn => { fired = fn; return { cancel }; } });
    await gracefulShutdown(deps);
    expect(cancel).toHaveBeenCalledOnce();
    fired();
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("an actual no-handle held shutdown reaches its deadline instead of naturally exiting 0", () => {
    const loader = createRequire(import.meta.url).resolve("tsx/cjs");
    const entry = fileURLToPath(new URL("./shutdown.ts", import.meta.url));
    const child = spawnSync(process.execPath, ["--require", loader, "-e", `
      const { shutdownOwner } = require(${JSON.stringify(entry)});
      const owner = shutdownOwner({
        deadlineMs: 50,
        layouts: { beginDrain: () => new Promise(() => {}), transportDrained: () => false,
          releaseAfterDrain: () => { throw Error("unexpected release"); } },
        gameServer: { gracefullyShutdown: async () => {} },
        httpServer: { close: callback => callback?.() }
      });
      void owner.signal("SIGTERM");
    `], { env: { SystemRoot: process.env.SystemRoot }, encoding: "utf8", timeout: 10_000 });
    expect(child.status).toBe(1);
    expect(child.signal).toBeNull();
    expect(child.stderr).toContain("deadline reached — forcing exit");
    expect(child.stderr).not.toContain("unexpected release");
  });
});


describe("one startup and signal drain owner", () => {
  it("a definite startup failure exits 1 even after confirmed cleanup and ignores duplicate signals", async () => {
    const release = vi.fn(async () => {}), close = vi.fn(async () => {});
    const { deps, exit, graceful, httpClose } = makeDeps({
      layouts: { beginDrain: async () => {}, transportDrained: () => true, releaseAfterDrain: release },
      closables: [{ close }],
    });
    const owner = shutdownOwner(deps);
    const first = owner.startupFailure();
    expect(owner.started).toBe(true);
    expect(owner.signal("SIGTERM")).toBe(first);
    expect(owner.startupFailure()).toBe(first);
    await first;
    expect(graceful).toHaveBeenCalledOnce();
    expect(httpClose).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it("a startup failure latches nonzero while a signal-owned drain is still awaiting settled writes", async () => {
    let settle!: () => void;
    const release = vi.fn(async () => {});
    const { deps, exit, graceful } = makeDeps({
      layouts: {
        beginDrain: () => new Promise<void>(resolve => { settle = resolve; }),
        transportDrained: () => true,
        releaseAfterDrain: release,
      },
    });
    const owner = shutdownOwner(deps);
    const first = owner.signal("SIGTERM");
    expect(owner.startupFailure()).toBe(first);
    expect(owner.signal("SIGINT")).toBe(first);
    expect(graceful).not.toHaveBeenCalled();
    settle();
    await first;
    expect(graceful).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it("a normal signal still exits 0 only after verified ordinary drain", async () => {
    const { deps, exit, graceful } = makeDeps();
    const owner = shutdownOwner(deps);
    const first = owner.signal("SIGTERM");
    expect(owner.signal("SIGINT")).toBe(first);
    await first;
    expect(graceful).toHaveBeenCalledOnce();
    expect(exit.mock.calls).toEqual([[0]]);
  });
});
