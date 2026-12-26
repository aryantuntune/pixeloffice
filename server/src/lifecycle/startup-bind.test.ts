import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { StartupBind } from "./startup-bind";
import { shutdownOwner } from "./shutdown";

function close(server: Server): Promise<void> {
  return new Promise(resolve => { server.close(() => resolve()); });
}
function controlledServer() {
  const events = new EventEmitter();
  // Keep a real listener as the transport would; errors after an acknowledged
  // listen must not be interpreted as startup errors by our observer.
  const transportError = vi.fn();
  events.on("error", transportError);
  const listen = vi.fn();
  const server = Object.assign(events, { listen }) as unknown as Server;
  return { server, events, listen, transportError };
}

describe("actual startup bind observation", () => {
  it("permanently cancels a never-attempted listener without manufacturing a bind or listener event", () => {
    const { server, listen, events } = controlledServer();
    const binding = new StartupBind();
    expect(binding.settled).toBe(false);
    binding.cancelBeforeListen();
    expect(binding.settled).toBe(true);
    expect(binding.everListened).toBe(false);
    expect(() => binding.listen(server, 2567, () => {})).toThrow("cancelled before bind");
    expect(listen).not.toHaveBeenCalled();
    expect(events.listenerCount("listening")).toBe(0);
    expect(events.listenerCount("close")).toBe(0);
  });

  it("a never-attempted cancellation permits only independently confirmed drain and release", async () => {
    for (const confirmed of [true, false]) {
      const server = createServer();
      const binding = new StartupBind();
      const release = vi.fn(async () => {}), exit = vi.fn();
      const shutdown = shutdownOwner({
        layouts: { beginDrain: async () => {}, transportDrained: () => confirmed && binding.settled, releaseAfterDrain: release },
        gameServer: { gracefullyShutdown: async () => {} },
        httpServer: server,
        exit, setTimer: () => ({}), logger: { log() {}, error() {} },
      });
      binding.cancelBeforeListen();
      await Promise.all([shutdown.startupFailure(), shutdown.signal("SIGTERM"), shutdown.startupFailure()]);
      expect(release).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      expect(exit.mock.calls).toEqual([[1]]);
      expect(server.listening).toBe(false);
      expect(binding.everListened).toBe(false);
    }
  });

  it("cannot turn an attempted unresolved bind into a never-attempted cancellation", async () => {
    const { server, events } = controlledServer();
    const binding = new StartupBind();
    const result = binding.listen(server, 2567, () => {});
    expect(() => binding.cancelBeforeListen()).toThrow("already attempted");
    expect(binding.settled).toBe(false);
    events.emit("error", Error("synthetic terminal bind failure"));
    expect(await result).toBe(false);
  });

  it("acknowledges listening before the transport handler and detaches startup-only observers", async () => {
    const server = createServer();
    const binding = new StartupBind();
    const failure = vi.fn();
    const initialListeners = ["listening", "error", "close"].map(name => server.listenerCount(name));
    const transport = vi.fn(() => expect(binding.everListened).toBe(true));
    server.once("listening", transport);
    try {
      expect(await binding.listen(server, 0, failure)).toBe(true);
      expect(binding.settled).toBe(true);
      expect(binding.everListened).toBe(true);
      expect(transport).toHaveBeenCalledOnce();
      expect(failure).not.toHaveBeenCalled();
      expect(["listening", "error", "close"].map(name => server.listenerCount(name))).toEqual(initialListeners);
    } finally { await close(server); }
  });

  it("recognizes an actual occupied port before the transport consumes its error, without touching the guard", async () => {
    const guard = createServer();
    await new Promise<void>(resolve => guard.listen(0, "127.0.0.1", resolve));
    const port = (guard.address() as AddressInfo).port;
    const server = createServer();
    const binding = new StartupBind();
    const order: string[] = [];
    server.on("error", () => { order.push("transport"); });
    try {
      expect(await binding.listen(server, port, () => order.push("startup"))).toBe(false);
      expect(order).toEqual(["startup", "transport"]);
      expect(binding.settled).toBe(true);
      expect(binding.everListened).toBe(false);
      expect(server.listening).toBe(false);
      expect(guard.listening).toBe(true);
      expect(() => binding.listen(server, port, () => {})).toThrow("already attempted");
    } finally { await close(server); await close(guard); }
  });

  it("settles a synchronous invalid port exception as a failure, once", async () => {
    const server = createServer();
    const binding = new StartupBind();
    const failure = vi.fn();
    try {
      expect(await binding.listen(server, 65536, failure)).toBe(false);
      expect(failure).toHaveBeenCalledOnce();
      expect(binding.everListened).toBe(false);
      expect(binding.settled).toBe(true);
    } finally { await close(server); }
  });

  it("latches a late listening event after a failure without returning success or double-failing", async () => {
    const { server, events, transportError } = controlledServer();
    const binding = new StartupBind();
    const failure = vi.fn();
    const result = binding.listen(server, 2567, failure);
    events.emit("error", Error("synthetic bind failure"));
    expect(await result).toBe(false);
    expect(binding.everListened).toBe(false);
    events.emit("listening");
    expect(binding.everListened).toBe(true);
    expect(await result).toBe(false);
    events.emit("error", Error("synthetic later error"));
    expect(failure).toHaveBeenCalledOnce();
    expect(transportError).toHaveBeenCalledTimes(2);
    events.emit("close");
    expect(events.listenerCount("error")).toBe(1);
    expect(events.listenerCount("listening")).toBe(0);
    expect(events.listenerCount("close")).toBe(0);
  });

  it("does not infer admission history from closing a pending bind", async () => {
    const { server, events } = controlledServer();
    const binding = new StartupBind();
    const result = binding.listen(server, 2567, () => {});
    events.emit("close");
    expect(binding.settled).toBe(false);
    expect(binding.everListened).toBe(false);
    events.emit("listening");
    expect(await result).toBe(true);
    expect(binding.settled).toBe(true);
    expect(binding.everListened).toBe(true);
  });

  it("retains a registration when shutdown closes a genuinely unresolved bind", async () => {
    const { server, events } = controlledServer();
    const binding = new StartupBind();
    const release = vi.fn(async () => {}), exit = vi.fn();
    const shutdown = shutdownOwner({
      layouts: { beginDrain: async () => {}, transportDrained: () => binding.settled, releaseAfterDrain: release },
      gameServer: { gracefullyShutdown: async () => {} },
      httpServer: { close: cb => { events.emit("close"); cb?.(); } },
      exit, setTimer: () => ({}), logger: { log() {}, error() {} },
    });
    const result = binding.listen(server, 2567, () => { void shutdown.startupFailure(); });
    await shutdown.signal("SIGTERM");
    expect(release).not.toHaveBeenCalled();
    expect(exit.mock.calls).toEqual([[1]]);
    // A later emitted error cannot start cleanup twice or delete a record
    // that the earlier uncertain drain conservatively retained.
    events.emit("error", Error("synthetic late bind error"));
    expect(await result).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledOnce();
  });

  it("a late listening event during a failed bind drain cannot replace positive transport confirmation", async () => {
    const { server, events } = controlledServer();
    const binding = new StartupBind();
    const release = vi.fn(async () => {}), exit = vi.fn();
    let finishTransport!: () => void;
    let drained = false;
    const shutdown = shutdownOwner({
      layouts: { beginDrain: async () => {}, transportDrained: () => drained && binding.settled, releaseAfterDrain: release },
      gameServer: { gracefullyShutdown: () => new Promise<void>(resolve => { finishTransport = resolve; }) },
      httpServer: { close: cb => { events.emit("close"); cb?.(); } },
      exit, setTimer: () => ({}), logger: { log() {}, error() {} },
    });
    const result = binding.listen(server, 2567, () => { void shutdown.startupFailure(); });
    events.emit("error", Error("synthetic startup failure"));
    expect(await result).toBe(false);
    events.emit("listening");
    expect(binding.everListened).toBe(true);
    // A late live event is not itself evidence of successful transport drain.
    drained = false;
    finishTransport();
    await shutdown.startupFailure();
    expect(release).not.toHaveBeenCalled();
    expect(exit.mock.calls).toEqual([[1]]);
  });
});
