// ---------------------------------------------------------------------------
// Graceful shutdown helper (Reliability: recover from service restarts).
//
// On SIGINT/SIGTERM we want to be a good citizen so connected avatars degrade
// cleanly instead of vanishing:
//   1. stop accepting new joins (lock + later dispose the room)
//   2. broadcast a friendly TOAST so clients show "Office restarting…" and can
//      begin their own reconnect backoff
//   3. gracefully shut down Colyseus (drains connections, runs onDispose)
//   4. close the shared HTTP server (stops the REST API + ws transport)
//   5. end any optional db/redis pools that were wired in (best-effort)
//   6. hard-exit after a deadline so a stuck handle never wedges the container
//
// This module is framework-light: it only touches Colyseus through the small
// interface below, so it stays testable without booting a real server. The
// integrator installs the single drain owner before the Node listener binds.
// ---------------------------------------------------------------------------

import { S2C, type ToastPayload } from "@pixeloffice/shared";

/** Minimal slice of the Colyseus Server we depend on (keeps this testable). */
export interface GameServerLike {
  gracefullyShutdown(exit?: boolean): Promise<void>;
}

/** Minimal slice of node's http.Server. */
export interface HttpServerLike {
  close(callback?: (err?: Error) => void): unknown;
}

/** Anything with an async close()/end() — db pools, redis clients, etc. */
export interface ClosableLike {
  close?: () => unknown | Promise<unknown>;
  end?: () => unknown | Promise<unknown>;
}

/** Broadcasts a message to every connected client (the live room exposes this). */
export interface BroadcasterLike {
  broadcastToLive(type: string, message: unknown): void;
}

/** The transport can swallow an internal drain error. Require a positive
 * completion signal as well as the coordinator's own room checks. */
export interface LayoutDrain {
  beginDrain(): Promise<void>;
  transportDrained(): boolean;
  releaseAfterDrain(): Promise<void>;
}

export interface ShutdownDeps {
  layouts?: LayoutDrain;
  gameServer: GameServerLike;
  httpServer: HttpServerLike;
  /** Lets us reach the live room to broadcast the restart toast (optional). */
  getRoom?: () => BroadcasterLike | null | undefined;
  /** Optional persistence handles to close on the way down (best-effort). */
  closables?: ClosableLike[];
  /** Milliseconds before we stop waiting and force-exit. Default 8000. */
  deadlineMs?: number;
  /** Message shown to clients as they are disconnected. */
  restartMessage?: string;
  /** Injectable for tests; defaults to process.exit. */
  exit?: (code: number) => void;
  /** Injectable for tests; defaults to a real timer. */
  setTimer?: (fn: () => void, ms: number) => { cancel?: () => void };
  /** Injectable for tests; defaults to console. */
  logger?: Pick<Console, "log" | "error">;
}

const DEFAULT_DEADLINE_MS = 8000;
const DEFAULT_RESTART_MESSAGE = "Office restarting… reconnecting shortly.";

/**
 * Run the graceful shutdown sequence exactly once. Exported (separately from
 * the signal wiring) so tests can drive it directly without sending signals.
 * Resolves once the clean path finishes; the hard-exit timer fires independently
 * if anything hangs.
 */
export async function gracefulShutdown(deps: ShutdownDeps): Promise<void> {
  const log = deps.logger ?? console;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(timer) };
  });
  const deadlineMs = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const restartMessage = deps.restartMessage ?? DEFAULT_RESTART_MESSAGE;

  // Keep the deadline referenced: an unresolved cleanup with no active
  // socket (e.g. a pending/cancelled bind) must not let Node naturally exit
  // without the fail-closed timeout. Cancel it on completion and exit once.
  let expired = false, terminated = false;
  let timer: { cancel?: () => void } | undefined;
  function finish(code: number) {
    if (terminated) return;
    terminated = true;
    timer?.cancel?.();
    exit(code);
  }
  timer = setTimer(() => {
    if (terminated) return;
    expired = true;
    log.error("[shutdown] deadline reached — forcing exit");
    finish(1);
  }, deadlineMs);
  if (terminated) timer.cancel?.();

  try {
    let clean = true;
    try { await deps.layouts?.beginDrain(); }
    catch {
      clean = false;
      log.error("[shutdown] failed to settle layout writes");
    }

    // 2. Tell everyone we're going down so clients can show a banner + backoff.
    const room = deps.getRoom?.();
    if (room) {
      try {
        const toast: ToastPayload = { message: restartMessage, kind: "broadcast" };
        room.broadcastToLive(S2C.TOAST, toast);
      } catch {
        log.error("[shutdown] failed to broadcast restart toast");
      }
    }

    // 3. Drain + dispose Colyseus rooms (also closes its transport). We pass
    //    exit=false so WE control process termination after closing the rest.
    try {
      await deps.gameServer.gracefullyShutdown(false);
      if (deps.layouts && !deps.layouts.transportDrained()) {
        clean = false;
        log.error("[shutdown] realtime drain unconfirmed");
      }
    } catch {
      clean = false;
      log.error("[shutdown] colyseus gracefullyShutdown error");
    }

    // 4. Close the shared HTTP server (REST + ws transport live here).
    if (!await closeHttp(deps.httpServer, log)) clean = false;

    if (clean && !expired) {
      try { await deps.layouts?.releaseAfterDrain(); }
      catch {
        clean = false;
        log.error("[shutdown] could not verify layout registration release");
      }
    }

    // 5. End optional persistence pools (postgres/redis) if the integrator
    //    wired any. Best-effort and order-independent.
    for (const c of deps.closables ?? []) {
      await closeClosable(c, log);
    }

    if (clean && !expired) log.log("[shutdown] clean shutdown complete");
    else log.error("[shutdown] incomplete drain, verify registration before publishing");
    finish(clean && !expired ? 0 : 1);
  } catch {
    log.error("[shutdown] unexpected error during shutdown");
    finish(1);
  }
}

/** A startup failure and process signals share exactly one drain. The
 * failure flag is latched even when a signal has already started cleanup. */
export function shutdownOwner(deps: ShutdownDeps) {
  const log = deps.logger ?? console;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  let running: Promise<void> | undefined;
  let startupFailed = false;
  function begin(): Promise<void> {
    if (running) return running;
    // Install the promise before starting synchronous beginDrain work, so
    // even a reentrant trigger cannot become a second drain owner.
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    running = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    void gracefulShutdown({ ...deps, exit: code => exit(startupFailed ? 1 : code) }).then(resolve, reject);
    return running;
  }
  return {
    get started() { return running !== undefined; },
    signal(signal: NodeJS.Signals): Promise<void> {
      if (!running) log.log(`[shutdown] received ${signal} — shutting down gracefully`);
      return begin();
    },
    startupFailure(): Promise<void> {
      startupFailed = true;
      return begin();
    },
  };
}

/** Install one signal owner before binding. Startup failures use the same
 * ordered, bounded cleanup even if SIGINT/SIGTERM has already begun it. */
export function installShutdown(deps: ShutdownDeps): ReturnType<typeof shutdownOwner> {
  const owner = shutdownOwner(deps);
  process.on("SIGINT", signal => { void owner.signal(signal); });
  process.on("SIGTERM", signal => { void owner.signal(signal); });
  return owner;
}

function closeHttp(server: HttpServerLike, log: Pick<Console, "error">): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      server.close((err?: Error & { code?: string }) => {
        // Colyseus's gracefullyShutdown() already closes the shared server;
        // a second close reports ERR_SERVER_NOT_RUNNING — that's success here.
        if (err && err.code !== "ERR_SERVER_NOT_RUNNING") {
          log.error("[shutdown] http close error");
          return resolve(false);
        }
        resolve(true);
      });
    } catch {
      log.error("[shutdown] http close threw");
      resolve(false);
    }
  });
}

async function closeClosable(c: ClosableLike, log: Pick<Console, "error">): Promise<void> {
  try {
    if (typeof c.close === "function") {
      await c.close();
    } else if (typeof c.end === "function") {
      await c.end();
    }
  } catch {
    log.error("[shutdown] error closing resource");
  }
}
