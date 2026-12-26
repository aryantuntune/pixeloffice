import { performance } from "node:perf_hooks";

// Do not borrow an old successful response indefinitely while the datastore
// or event loop stalls. Measure age from dispatch, not eventual settlement.
export const DATABASE_READINESS_INTERVAL_MS = 5_000;
export const DATABASE_READINESS_MAX_AGE_MS = 10_000;

export interface RuntimeDatabaseReadiness {
  readonly fresh: boolean;
  start(): void;
  stop(): void;
}

interface ProbeTimer {
  cancel(): void;
  unref(): void;
}
interface MonitorOptions {
  now?: () => number;
  schedule?: (run: () => void, delay: number) => ProbeTimer;
  unavailable?: () => void;
}
function scheduleProbe(run: () => void, delay: number): ProbeTimer {
  const timer = setTimeout(run, delay);
  return { cancel: () => clearTimeout(timer), unref: () => { timer.unref(); } };
}

/** Cached reachability only. The existing pool owns connect/query deadlines;
 * never race that work against a timer and start a second in-flight query.
 * No request issues a SQL probe, and connectivity is not schema attestation. */
export class DatabaseReadinessMonitor implements RuntimeDatabaseReadiness {
  private state: "new" | "running" | "stopped" = "new";
  private inFlight = false;
  private timer?: ProbeTimer;
  private lastObserved?: number;
  private dispatch?: number;
  private lastGood?: number;
  private clockEpoch = 0;
  private diagnosedUnavailable = false;
  private readonly now: () => number;
  private readonly schedule: (run: () => void, delay: number) => ProbeTimer;
  private readonly report: () => void;

  constructor(private readonly probe: () => Promise<boolean>, options: MonitorOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.schedule = options.schedule ?? scheduleProbe;
    this.report = options.unavailable ?? (() => {});
  }

  start(): void {
    if (this.state !== "new") return;
    this.state = "running";
    this.run();
  }

  get fresh(): boolean {
    if (this.state !== "running") return false;
    const now = this.readClock();
    if (now === undefined) return false;
    if (this.lastGood !== undefined && now - this.lastGood < DATABASE_READINESS_MAX_AGE_MS) return true;
    // Also diagnose an initially unverified hung probe, without another timer
    // or query. Marking stale here is safe even if the next probe is in flight.
    if (this.lastGood !== undefined ||
        (this.dispatch !== undefined && now - this.dispatch >= DATABASE_READINESS_MAX_AGE_MS)) this.unavailable();
    return false;
  }

  stop(): void {
    // Stop is synchronous and terminal, even while the underlying pool query
    // is in flight. Shutdown retains its existing deadline and pool ownership.
    this.state = "stopped";
    this.lastGood = undefined;
    this.dispatch = undefined;
    const timer = this.timer;
    this.timer = undefined;
    try { timer?.cancel(); } catch { /* A late timer also checks stopped. */ }
  }

  private readClock(): number | undefined {
    try {
      const value = this.now();
      if (!Number.isFinite(value) || value < 0 ||
          (this.lastObserved !== undefined && value < this.lastObserved)) throw Error();
      this.lastObserved = value;
      return value;
    } catch {
      // Never resurrect an earlier sample after invalid or regressing time.
      // An already dispatched probe cannot certify across this unknown interval.
      this.clockEpoch++;
      this.unavailable();
      return undefined;
    }
  }

  private unavailable(): void {
    this.lastGood = undefined;
    if (this.state !== "running" || this.diagnosedUnavailable) return;
    this.diagnosedUnavailable = true;
    try { this.report(); } catch { /* A diagnostic sink cannot reopen readiness. */ }
  }

  private next(): void {
    if (this.state !== "running" || this.inFlight || this.timer) return;
    try {
      let timer: ProbeTimer | undefined;
      timer = this.schedule(() => {
        if (!timer || this.timer !== timer || this.state !== "running") return;
        this.timer = undefined;
        this.run();
      }, DATABASE_READINESS_INTERVAL_MS);
      this.timer = timer;
      timer.unref();
    } catch {
      // Scheduling failure is unverified reachability, not a successful probe
      // that can outlive the monitor's ability to renew it.
      const timer = this.timer;
      this.timer = undefined;
      try { timer?.cancel(); } catch { /* Remain unverified. */ }
      this.unavailable();
    }
  }

  private run(): void {
    if (this.state !== "running" || this.inFlight) return;
    const started = this.readClock();
    if (started === undefined) { this.next(); return; }
    const epoch = this.clockEpoch;
    this.inFlight = true;
    this.dispatch = started;
    // Capture synchronous failures too. Keep the in-flight reservation until
    // real settlement, not until the readiness sample expires.
    void Promise.resolve().then(() => {
      // start and stop may happen in the same turn before this continuation.
      // Never dispatch new work after the synchronous drain fence.
      return this.state === "running" && epoch === this.clockEpoch ? this.probe() : false;
    }).then(
      ok => {
        if (this.state !== "running") return;
        const now = this.readClock();
        if (ok === true && now !== undefined && epoch === this.clockEpoch &&
            now - started < DATABASE_READINESS_MAX_AGE_MS) {
          this.lastGood = started;
          this.diagnosedUnavailable = false;
        } else this.unavailable();
      },
      () => { if (this.state === "running") this.unavailable(); },
    ).finally(() => {
      this.inFlight = false;
      this.dispatch = undefined;
      this.next();
    });
  }
}
