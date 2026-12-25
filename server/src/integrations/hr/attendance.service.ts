// ---------------------------------------------------------------------------
// Attendance service — framework-free per-user attendance state machine that
// delegates to the HrAdapter.
//
// State machine (re-check-in allowed):
//
//     NOT_CHECKED_IN ──checkIn──> CHECKED_IN ──checkOut──> CHECKED_OUT
//            ^                         |                        |
//            |                      checkIn (idempotent)     checkIn (re-check-in)
//            |                         |                        |
//            └─────────────────────────┴────────────────────────┘ -> CHECKED_IN
//
// HUMAN-AGENCY / NON-SURVEILLANCE (plan.md "GreytHR Integration Rules"):
//   "All attendance actions must be explicit."  FORBIDDEN: auto-check-in,
//   auto-check-out, auto-logout. Therefore EVERY transition in this service is
//   triggered ONLY by checkIn()/checkOut(), which are called ONLY from the HR
//   REST routes in direct response to a user clicking a button. This service
//   contains NO timers, NO activity tracking, and NO session lifecycle hooks —
//   nothing can advance the machine on the user's behalf.
//
// GRACEFUL DEGRADATION (plan Principle 4): adapter calls are wrapped so a
// failure NEVER throws out of the service. On failure we return {ok:false} with
// a reason and DO NOT mutate the user's local state — the office is unaffected.
// ---------------------------------------------------------------------------

import type { GreytHrOwner } from "../../auth/greythr/greythr-session.store";
import { EventEmitter } from "node:events";
import type {
  AttendanceMarkOptions,
  AttendanceResult,
  HrAdapter,
  RemoteAttendanceSnapshot,
} from "./hr-adapter";

import type { AttendanceStatus } from "@pixeloffice/shared";
export type { AttendanceStatus } from "@pixeloffice/shared";

export interface AttendanceState {
  userId: string;
  status: AttendanceStatus;
  /** Epoch ms of the last successful attendance action, or null. */
  lastActionAtMs: number | null;
  /**
   * Epoch ms of the last successful CHECK-IN, sourced from the ADAPTER result's
   * `recordedAtMs`. On the real GreytHR path this is greytHR's accepted swipe
   * time (the authoritative "when you checked in"); on the dev/mock path it is
   * the mock's echoed server clock. null until the user has ever checked in.
   *
   * Sourced from the adapter result rather than greythr.adapter.ts's swipe
   * history because that history query is tenant-specific and not reliably
   * available; the timestamp GreytHR returns when it ACCEPTS our swipe is the
   * reliable source. (See the "do not touch greythr.adapter.ts" note.)
   */
  lastCheckInMs: number | null;
  /** Epoch ms of the last successful CHECK-OUT (adapter `recordedAtMs`), or null. */
  lastCheckOutMs: number | null;
}

/** Payload emitted on the "attendance" event after a successful transition. */
export interface AttendanceChange {
  userId: string;
  status: AttendanceStatus;
}

/** Local attendance state reconciled with the live HR snapshot (when available). */
export interface AttendanceView extends AttendanceState {
  remote: RemoteAttendanceSnapshot | null;
  /** Private recheck at HTTP serialization; never sent to clients. */
  stillConfirmed?: () => boolean;
}

/**
 * Emits:
 *   "attendance" (change: AttendanceChange) — after a SUCCESSFUL check-in/out.
 *
 * Failures are NOT emitted (no state changed) — they are returned to the caller.
 */
interface Work {
  readers: number;
  latest?: object;
  writing: boolean;
  needsReview: boolean;
}

export class AttendanceService extends EventEmitter {
  // In-flight work only: one explicit provider mutation per stable employee.
  // Superseded status requests may finish but may not publish their snapshot.
  private readonly work = new Map<string, Work>();
  private workFor(userId: string): Work | undefined {
    const old = this.work.get(userId);
    if (old) return old;
    if (this.work.size >= 4096) return;
    const fresh: Work = { readers: 0, writing: false, needsReview: false };
    this.work.set(userId, fresh);
    return fresh;
  }
  private prune(userId: string, work: Work): void {
    if (!work.writing && !work.readers && !work.needsReview && this.work.get(userId) === work) this.work.delete(userId);
  }
  private readonly states = new Map<string, AttendanceState>();
  /** Cache: office user email -> resolved GreytHR employee id (or null miss). */
  private readonly employeeIdByEmail = new Map<string, string | null>();

  constructor(private readonly hr: HrAdapter) {
    super();
  }

  /** No private cached attendance when the caller has no active HR connection. */
  emptyState(userId: string): AttendanceState {
    return { userId, status: "NOT_CHECKED_IN", lastActionAtMs: null, lastCheckInMs: null, lastCheckOutMs: null };
  }

  /** Current aggregate attendance state for a user (NOT_CHECKED_IN if never acted). */
  getState(userId: string): AttendanceState {
    return this.states.get(userId) ?? this.emptyState(userId);
  }

  /**
   * Read a user's attendance, reconciled with the live HR system when the
   * adapter exposes one. Read-only: performs no swipe and emits no event.
   * Degrades to local state on any failure.
   */
  async describeStatus(userId: string, email?: string, owner?: GreytHrOwner): Promise<AttendanceView> {
    // Capture at invocation, before even trivial async ID resolution. A missing
    // or replaced owner may not see another device's aggregate cached facts.
    const current = this.hr.captureConnection ? this.hr.captureConnection(userId, owner) : () => true;
    const localOnly = (): AttendanceView => ({
      ...(current?.() ? this.getState(userId) : this.emptyState(userId)), remote: null,
    });
    if (!this.hr.getStatus || !current) return localOnly();
    const employeeId = await this.resolveEmployeeId(userId, email, Date.now());
    if (typeof employeeId !== "string" || !current()) return localOnly();
    // Only a current, about-to-dispatch reader may supersede a sibling.
    const work = this.workFor(userId);
    if (!work || work.writing) return localOnly();
    const read = {};
    work.latest = read;
    work.readers++;
    try {
      let remote: RemoteAttendanceSnapshot | null;
      try { remote = await this.hr.getStatus(employeeId, owner, current); } catch { remote = null; }
      if (!remote || !current() || work.writing || work.latest !== read) return localOnly();
      const local = this.getState(userId);
      const reconciled: AttendanceState = {
        ...local, userId, status: remote.status,
        lastCheckInMs: remote.firstInMs ?? local.lastCheckInMs,
        lastCheckOutMs: remote.lastOutMs ?? local.lastCheckOutMs,
      };
      this.states.set(userId, reconciled);
      work.needsReview = false;
      return { ...reconciled, remote, ...(this.hr.captureConnection && { stillConfirmed: () => {
        const ongoing = this.work.get(userId);
        return current() && this.states.get(userId) === reconciled && !ongoing?.writing && !ongoing?.needsReview;
      } }) };
    } finally {
      work.readers--;
      this.prune(userId, work);
    }
  }

  /**
   * EXPLICIT user-initiated check-in. The ONLY caller is the /api/hr/check-in
   * route, invoked by a button click. Allowed from any state (re-check-in from
   * CHECKED_OUT; idempotent if already CHECKED_IN — still records the action).
   */
  async checkIn(
    userId: string,
    atMs: number,
    email?: string,
    options?: AttendanceMarkOptions,
    owner?: GreytHrOwner,
  ): Promise<AttendanceResult> {
    return this.mark(userId, atMs, "CHECKED_IN", email, options, owner);
  }

  /**
   * EXPLICIT user-initiated check-out. The ONLY caller is the /api/hr/check-out
   * route, invoked by a button click.
   */
  async checkOut(
    userId: string,
    atMs: number,
    email?: string,
    options?: AttendanceMarkOptions,
    owner?: GreytHrOwner,
  ): Promise<AttendanceResult> {
    return this.mark(userId, atMs, "CHECKED_OUT", email, options, owner);
  }

  private async mark(userId: string, atMs: number, intended: "CHECKED_IN" | "CHECKED_OUT",
    email?: string, options?: AttendanceMarkOptions, owner?: GreytHrOwner): Promise<AttendanceResult> {
    const current = this.hr.captureConnection ? this.hr.captureConnection(userId, owner) : () => true;
    const uncertain = (): AttendanceResult => ({ ok: false, status: intended, recordedAtMs: atMs,
      reason: "Review current attendance before continuing." });
    if (!current) return { ...uncertain(), reason: "Sign in with greytHR to record attendance." };
    const employeeId = await this.resolveEmployeeId(userId, email, atMs);
    if (typeof employeeId !== "string") return employeeId;
    if (!current()) return uncertain();
    // Reject before taking the shared employee epoch when the caller cannot act.
    const work = this.workFor(userId);
    if (!work || work.writing || work.needsReview) return uncertain();
    work.writing = true;
    work.latest = undefined;
    try {
      // Any admitted action invalidates an earlier response even if it fails
      // without changing the cache. Copying the snapshot advances its epoch
      // without inventing any status or recording activity history.
      const cache = this.states.get(userId);
      if (cache) this.states.set(userId, { ...cache });
      const result = await this.safe(() => intended === "CHECKED_IN"
        ? this.hr.checkIn(employeeId, atMs, options, owner, current)
        : this.hr.checkOut(employeeId, atMs, options, owner, current), atMs, intended);
      // Once a real provider write was dispatched, any ambiguous result
      // requires a fresh live read before another explicit swipe is admitted.
      if (owner && (!result.ok || !current())) {
        work.needsReview = true;
        if (result.ok) return uncertain();
      }
      if (result.ok) this.commit(userId, intended, result.recordedAtMs);
      return result;
    } finally {
      work.writing = false;
      this.prune(userId, work);
    }
  }

  /** Drop a user's local attendance state (e.g. on disconnect). NOT an action. */
  forget(userId: string): void {
    this.states.delete(userId);
  }

  // --- private --------------------------------------------------------------

  /**
   * Resolve the GreytHR EMPLOYEE id to swipe against. The office userId
   * (`dev:<slug>:<rand>` or an IdP subject) is NOT a GreytHR employee code, so
   * when an `email` is supplied we look the employee up and swipe against the
   * returned id (cached per email). Returns the employee id on success, or a
   * graceful {ok:false} AttendanceResult when the lookup yields no employee.
   *
   * When no email is supplied (mock/dev convenience and unit tests), the userId
   * is passed through unchanged — the mock adapter ignores the id anyway.
   */
  private async resolveEmployeeId(
    userId: string,
    email: string | undefined,
    atMs: number,
  ): Promise<string | AttendanceResult> {
    if (!email) return userId;

    const key = email.toLowerCase();
    let employeeId = this.employeeIdByEmail.get(key);
    if (employeeId === undefined) {
      try {
        const employee = await this.hr.lookupEmployee(email);
        employeeId = employee && employee.id ? employee.id : null;
      } catch {
        employeeId = null; // lookup failed; treat as a miss this call (don't cache)
        return {
          ok: false,
          recordedAtMs: atMs,
          status: "CHECKED_IN",
          reason: "HR employee lookup unavailable",
        };
      }
      this.employeeIdByEmail.set(key, employeeId);
    }
    if (!employeeId) {
      return {
        ok: false,
        recordedAtMs: atMs,
        status: "CHECKED_IN",
        reason: "No GreytHR employee found for this user",
      };
    }
    return employeeId;
  }

  /**
   * Mutate local state + emit. Only reached on a successful adapter call.
   *
   * `atMs` is the adapter result's `recordedAtMs` (greytHR's accepted swipe time
   * on the real path; the mock's echoed clock on the dev path). We record it
   * into the direction-specific field (lastCheckInMs / lastCheckOutMs) AND the
   * generic lastActionAtMs, carrying the opposite direction's timestamp forward
   * so "checked in at" survives a later check-out and vice versa.
   */
  private commit(userId: string, status: AttendanceStatus, atMs: number): void {
    const prev = this.getState(userId);
    this.states.set(userId, {
      userId,
      status,
      lastActionAtMs: atMs,
      lastCheckInMs: status === "CHECKED_IN" ? atMs : prev.lastCheckInMs,
      lastCheckOutMs: status === "CHECKED_OUT" ? atMs : prev.lastCheckOutMs,
    });
    const change: AttendanceChange = { userId, status };
    this.emit("attendance", change);
  }

  /**
   * Run an adapter call so it can NEVER throw out of the service. Any thrown
   * error (network/timeout/http/parse) or an explicit {ok:false} becomes a
   * graceful {ok:false, reason}. No local state is changed on failure.
   */
  private async safe(
    call: () => Promise<AttendanceResult>,
    atMs: number,
    intended: "CHECKED_IN" | "CHECKED_OUT",
  ): Promise<AttendanceResult> {
    try {
      const result = await call();
      if (!result || !result.ok) {
        return {
          ok: false,
          recordedAtMs: atMs,
          status: intended,
          reason: result?.reason ?? "HR rejected the attendance action",
        };
      }
      return result;
    } catch (err) {
      return {
        ok: false,
        recordedAtMs: atMs,
        status: intended,
        reason: err instanceof Error ? err.message : "HR integration unavailable",
      };
    }
  }
}
