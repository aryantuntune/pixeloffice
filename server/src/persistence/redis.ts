// ---------------------------------------------------------------------------
// Redis connection wrapper (Layer 4 — Persistence).
//
// Optional Calendar grant storage. Use the in-memory grant adapter when
// unconfigured or unreachable. Never store presence or session activity here.
// ---------------------------------------------------------------------------

import { diagnostic } from "../logging/logger";
import Redis, { type RedisOptions } from "ioredis";

const STARTUP_BUDGET_MS = 5_000;
const QUIT_BUDGET_MS = 1_500;
const DISCONNECT_BUDGET_MS = 2_000;

export interface RedisConfig {
  /** Redis connection string, e.g. redis://localhost:6379 */
  url: string;
}

/** The active connection's existing reconnect backoff. Retirement is a
 * separate, terminal ownership decision, not a successful health check. */
export function redisRetryStrategy(times: number): number {
  return Math.min(times * 200, 5000);
}

/**
 * A referenced, clearable total budget, not a per-command timeout. Check the
 * monotonic deadline on actual receipt as well as the timer: an overdue
 * response must not win merely because the event loop delayed the timer.
 * The losing operation is observed even after cancellation.
 */
function bounded<T>(
  ms: number,
  operation: (inWindow: () => boolean) => Promise<T>,
): { result: Promise<T | undefined>; cancel(): void } {
  const deadline = performance.now() + ms;
  let settled = false;
  let finish!: (value?: T) => void;
  const inWindow = () => !settled && performance.now() < deadline;
  const result = new Promise<T | undefined>(resolve => {
    finish = value => {
      if (settled) return;
      const accepted = inWindow() ? value : undefined;
      settled = true;
      clearTimeout(timer);
      resolve(accepted);
    };
    const timer = setTimeout(() => finish(), ms);
    void Promise.resolve()
      .then(() => inWindow() ? operation(inWindow) : undefined)
      .then(finish, () => finish());
  });
  return { result, cancel: () => finish() };
}

/**
 * ioredis 5.11.1 (locked in package-lock) accepts positional options in order,
 * using first-defined defaults. Its declarations omit this runtime overload.
 * Put only lifecycle-owned settings before the original URL so URL query
 * parameters cannot defeat termination. Preserve URL precedence for all
 * unrelated settings, including the original command/retry-queue defaults.
 */
const RedisWithLifecycleOptions = Redis as unknown as new (
  lifecycle: RedisOptions, url: string, defaults: RedisOptions,
) => Redis;

// ioredis 5.11.1's optional socketTimeout uses an application timer which
// disconnect()/close() do not cancel. There is no public cancellation API.
// Fence only that retired owner's watchdog method and timer, including
// late partial replies whose driver data callback would otherwise rearm it.
// Active options and command queue/reconnect behavior remain untouched.
type IoredisSocketWatchdog = {
  socketTimeoutTimer?: NodeJS.Timeout;
  setSocketTimeout(): void;
};

// The pinned optional INFO readiness method also owns an anonymous loading
// retry timer with no public cancellation handle. Preserve its protocol and
// configured retry delay (including on an active reconnect), but own the
// attempt and timer for this particular connection epoch.
type ReadyCheckCallback = (error: Error | null, info?: unknown) => void;
type IoredisReadyCheck = {
  connectionEpoch: number;
  _readyCheck(callback: ReadyCheckCallback): void;
};
type ReadyCheckAttempt = {
  epoch: number;
  callbacks: Set<ReadyCheckCallback>;
  timer?: NodeJS.Timeout;
};

/**
 * Owns one connection and its startup selection/terminal close. Construct via
 * fromEnv(); callers fall back only before selecting a grant backend.
 */
export class RedisStore {
  /** The underlying ioredis client (exposed for repositories/stores). */
  readonly client: Redis;
  private state: "unselected" | "selected" | "closing" | "retired" = "unselected";
  private startup?: Promise<boolean>;
  private cancelStartup?: () => void;
  private closePromise?: Promise<void>;
  private readyCheckAttempt?: ReadyCheckAttempt;

  constructor(config: RedisConfig) {
    this.client = new RedisWithLifecycleOptions({
      lazyConnect: true,
      disconnectTimeout: DISCONNECT_BUDGET_MS,
      retryStrategy: times => this.state === "closing" || this.state === "retired"
        ? null : redisRetryStrategy(times),
    }, config.url, {
      // Some managed Redis ACL users block INFO. These are unchanged defaults
      // for the selected legacy backend, not new grant-command timeouts.
      enableReadyCheck: false,
      maxRetriesPerRequest: 1,
    });
    // Never log provider errors, endpoint URLs or grant data.
    this.client.on("error", () => diagnostic("redis.client_failed"));
    const driver = this.client as unknown as IoredisReadyCheck;
    // Before this lazy connection can begin its handshake, replace only its
    // private ready-check implementation. The configured enableReadyCheck
    // option still determines whether the driver calls it.
    driver._readyCheck = callback => this.startReadyCheck(driver, callback);
    const cancelClosedCheck = () => {
      const attempt = this.readyCheckAttempt;
      if (attempt && (driver.connectionEpoch !== attempt.epoch || this.client.status !== "connect")) {
        this.cancelReadyCheck();
      }
    };
    this.client.on("close", cancelClosedCheck);
    this.client.on("end", cancelClosedCheck);
  }

  /** Build from env, or use the in-memory path when unconfigured. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): RedisStore | null {
    const url = env.REDIS_URL?.trim();
    if (!url) return null;
    return new RedisStore({ url });
  }

  /**
   * One startup probe shared by concurrent callers. Includes the complete
   * connection/driver handshake and actual PING in the same five-second
   * budget. This records selection, not ongoing health of a selected store.
   */
  health(): Promise<boolean> {
    if (this.state === "closing" || this.state === "retired") return Promise.resolve(false);
    if (this.startup) return this.startup;
    const probe = bounded(STARTUP_BUDGET_MS, async inWindow => {
      if (this.state !== "unselected") return false;
      if (this.client.status !== "ready") await this.client.connect();
      // In particular, a retired driver may still emit its raw "ready" event
      // after a late setup-command reply. That is not our selection authority.
      if (this.state !== "unselected" || !inWindow()) return false;
      return await this.client.ping() === "PONG";
    });
    this.cancelStartup = probe.cancel;
    this.startup = probe.result.then(ok => {
      this.cancelStartup = undefined;
      if (this.state === "unselected" && ok === true && this.client.status === "ready") {
        this.state = "selected";
        return true;
      }
      if (this.state === "unselected") {
        diagnostic("redis.health_failed");
        this.discard();
      }
      return false;
    });
    return this.startup;
  }

  private cancelReadyCheck(): void {
    const attempt = this.readyCheckAttempt;
    this.readyCheckAttempt = undefined;
    if (attempt?.timer !== undefined) clearTimeout(attempt.timer);
  }

  private startReadyCheck(driver: IoredisReadyCheck, callback: ReadyCheckCallback): void {
    // A late setup completion may reach this method after retirement, or
    // after the underlying connection has closed.
    if (this.state === "closing" || this.state === "retired" || this.client.status !== "connect") return;
    const pending = this.readyCheckAttempt;
    if (pending?.epoch === driver.connectionEpoch) {
      // A driver setup callback from a previous epoch can arrive after a
      // current one. Share the current probe rather than evict its valid
      // callback. The driver's callback itself checks its original epoch.
      pending.callbacks.add(callback);
      return;
    }
    this.cancelReadyCheck();
    const attempt: ReadyCheckAttempt = { epoch: driver.connectionEpoch, callbacks: new Set([callback]) };
    this.readyCheckAttempt = attempt;
    this.queryReadyCheck(driver, attempt);
  }

  private ownsReadyCheck(driver: IoredisReadyCheck, attempt: ReadyCheckAttempt): boolean {
    return this.readyCheckAttempt === attempt && driver.connectionEpoch === attempt.epoch
      && this.state !== "closing" && this.state !== "retired" && this.client.status === "connect";
  }

  private queryReadyCheck(driver: IoredisReadyCheck, attempt: ReadyCheckAttempt): void {
    if (!this.ownsReadyCheck(driver, attempt)) return;
    const complete = (error: Error | null, info?: unknown) => {
      if (!this.ownsReadyCheck(driver, attempt)) return;
      this.cancelReadyCheck();
      for (const callback of attempt.callbacks) {
        try { callback(error, info); }
        catch { diagnostic("redis.client_failed"); }
      }
    };
    const failed = (reason: unknown) => {
      if (!this.ownsReadyCheck(driver, attempt)) return;
      const error = reason instanceof Error ? reason : new Error("Redis readiness check failed");
      // Match ioredis's NOPERM behavior for managed ACLs without printing the
      // Redis reply (which may contain account/endpoint details).
      if (error.message.includes("NOPERM")) {
        diagnostic("redis.ready_check_acl_skipped");
        complete(null, {});
      } else complete(error);
    };
    try {
      void this.client.info().then(response => {
        if (!this.ownsReadyCheck(driver, attempt)) return;
        if (typeof response !== "string") {
          complete(null, response);
          return;
        }
        // Same INFO field parsing as the locked driver, including colon values.
        const info: Record<string, string> = Object.create(null);
        for (const line of response.split("\r\n")) {
          const [field, ...parts] = line.split(":");
          const value = parts.join(":");
          if (value) info[field] = value;
        }
        if (!info.loading || info.loading === "0") {
          complete(null, info);
          return;
        }
        const loadingEtaMs = Number(info.loading_eta_seconds || 1) * 1000;
        const max = this.client.options.maxLoadingRetryTime;
        const delay = max && max < loadingEtaMs ? max : loadingEtaMs;
        // One owned retry, same configured cadence as ioredis. A retired or
        // superseded attempt cannot schedule or dispatch another INFO.
        attempt.timer = setTimeout(() => {
          attempt.timer = undefined;
          this.queryReadyCheck(driver, attempt);
        }, delay);
      }, failed).catch(() => {});
    } catch (reason) {
      failed(reason);
    }
  }

  private retireSocketWatchdog(): void {
    const driver = this.client as unknown as IoredisSocketWatchdog;
    // The pinned driver's once-data callback may call this method again
    // after disconnect, especially if a half-open peer sends a partial reply.
    // Install an instance-only terminal fence before canceling its timer.
    driver.setSocketTimeout = () => {};
    if (driver.socketTimeoutTimer !== undefined) {
      clearTimeout(driver.socketTimeoutTimer);
      driver.socketTimeoutTimer = undefined;
    }
  }

  /**
   * Terminal ownership retirement; failed, unselected candidates have never
   * been given to a grant consumer, so no polite QUIT is necessary. Disable
   * reconnect before disconnecting; the driver's socket destroy budget is
   * finite, but physical closure is not synchronous.
   */
  discard(): void {
    const alreadyRetired = this.state === "retired";
    this.state = "retired";
    // Even a driver already reporting "end" can retain a referenced timer.
    this.retireSocketWatchdog();
    this.cancelReadyCheck();
    if (alreadyRetired) return;
    this.cancelStartup?.();
    if (this.client.status === "end") return;
    try {
      this.client.disconnect(false);
    } catch {
      diagnostic("redis.close_unconfirmed");
    }
  }

  /**
   * One terminal close for a selected backend. Give a ready client a short
   * QUIT opportunity, then disconnect even if it ACKs without closing the
   * socket. Never wait for/retry a reconnect during shutdown. This does not
   * prove every concurrent grant operation was persisted.
   */
  end(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.state !== "selected" || this.client.status !== "ready") {
      this.discard();
      return this.closePromise = Promise.resolve();
    }
    this.state = "closing";
    this.cancelReadyCheck();
    const quit = bounded(QUIT_BUDGET_MS, async inWindow => {
      if (this.state !== "closing" || this.client.status !== "ready" || !inWindow()) return undefined;
      return this.client.quit();
    });
    this.closePromise = quit.result.then(ack => {
      if (ack !== "OK") diagnostic("redis.close_unconfirmed");
      this.discard();
    });
    return this.closePromise;
  }
}
