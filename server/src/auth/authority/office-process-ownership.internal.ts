// One private process lifetime. A positive observation is usable only from
// its attempt start, and only while the previous proof and subject health
// are both intact. The interval is a wake-up, never the source of validity.
import { authorityClock, type AuthorityTime } from "./authority-clock";
import { OfficeAuthority, type ManagedAuthorityGuard } from "./office-authority.service";
import type { OfficeAuthorityRepository } from "./office-authority.repository";
import type { StrictOfficeRegistration } from "./strict-office-registration.internal";
import type { RolePolicy } from "../rbac";

export interface OfficeProcessOwnership {
  readonly ready: boolean;
  start(): Promise<boolean>;
  close(): void;
}

export interface ProcessPolicy {
  readonly repository: OfficeAuthorityRepository;
  readonly roles: Pick<RolePolicy, "company">;
  readonly issuer: string;
  readonly now: () => number;
  readonly monotonicNow: () => number;
}

const HORIZON_MS = 10_000, INTERVAL_MS = 3_000;
const invalid = Object.freeze({ mono: Infinity, wall: Infinity });

/** Internal test seam. Only claimProcessOwnership can install this guard on
 * an original binding. Neither entry point hands out the managed authority. */
export function createProcessOwnership(policy: ProcessPolicy, registration: StrictOfficeRegistration) {
  const clock = authorityClock(policy.now, policy.monotonicNow);
  const { witness } = registration;
  let closed = false, retired = false, active = false, running = false, sampling = false, uncertain = false;
  let proofUntil = 0;
  let interval: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let opening: Promise<boolean> | undefined, finishOpen: ((ready: boolean) => void) | undefined;
  let subject!: { healthyUntil(): number; idle(): boolean };

  function close(): void {
    if (closed) return;
    closed = true;
    if (interval !== undefined) clearInterval(interval);
    if (timeout !== undefined) clearTimeout(timeout);
    finishOpen?.(false);
    registration.stop(); // also closes its witness, never removes a row
    authority.close();
    retired = true; // callbacks during retirement cannot authorize cleanup
  }

  function sample(initialObservation = false): AuthorityTime {
    if (closed) return invalid;
    if (sampling) { close(); return invalid; }
    sampling = true;
    try {
      // Both clock functions may reenter. Inspect all live state AFTER them,
      // without calling the clock again via authority.ready.
      const time = clock();
      const health = subject.healthyUntil();
      if (!Number.isFinite(time.mono) || (!initialObservation && time.mono >= proofUntil) ||
          ((active || health !== 0) && time.mono >= health) || !witness.locallyOwned() || closed) {
        close();
        return invalid;
      }
      return time;
    } finally { sampling = false; }
  }

  const guard: ManagedAuthorityGuard = Object.freeze({
    attach: (state: typeof subject) => { subject = state; },
    sample: () => sample(),
    retire: close,
    unconfirmedCommit: () => { uncertain = true; close(); },
  });
  const authority = new OfficeAuthority({ ...policy, managed: guard });
  const current = () => Number.isFinite(sample().mono);

  async function round(first: boolean): Promise<boolean> {
    if (running || closed) return false;
    running = true;
    try {
      const until = sample(first).mono + HORIZON_MS;
      if (!Number.isSafeInteger(until)) return false;
      const receipt = await witness.observe();
      // Keep the prior horizon while the positive receipt is outstanding.
      const observed = sample(first);
      if (observed.mono >= until) return false;
      if (receipt === "busy") return !first;
      if (receipt !== "sole") return false;
      proofUntil = until;
      // Bootstrap requires its own empty read. Later local contention or
      // supersession may retain only independently current subject health.
      const batch = await authority.refresh("process");
      return (batch === "renewed" || (!first && batch === "retained")) && current();
    } catch { return false; }
    finally { running = false; }
  }

  function tick(): void {
    // Still observe expiry on a held round. Never queue a catch-up.
    if (!active || !current() || running) return;
    void round(false).then(ok => { if (!ok || !current()) close(); });
  }

  function start(): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (active) return Promise.resolve(current());
    if (opening) return opening;
    opening = new Promise<boolean>(resolve => { finishOpen = resolve; });
    // Bound the caller even if two individually bounded transactions span
    // the startup ceiling. The driver may still be draining after this fires.
    timeout = setTimeout(close, HORIZON_MS);
    void round(true).then(ok => {
      if (!ok || !current()) { close(); return; }
      clearTimeout(timeout);
      timeout = undefined;
      interval = setInterval(tick, INTERVAL_MS);
      active = true;
      finishOpen?.(true);
    });
    return opening;
  }

  const lifecycle: OfficeProcessOwnership = Object.freeze({
    get ready() { return active && current(); }, start, close,
  });
  return Object.freeze({
    lifecycle,
    transaction: Object.freeze({
      sample: guard.sample,
      failed: (commitDispatched: boolean) => commitDispatched ? guard.unconfirmedCommit() : close(),
    }),
    canRelease: () => retired && !running && !uncertain && subject.idle(),
  });
}
