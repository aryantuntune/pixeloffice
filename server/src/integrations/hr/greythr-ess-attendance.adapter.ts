// HrAdapter that records explicit check-in/out against the self-hosted greytHR
// ESS API (POST /api/attendance/sign-in|out), authenticated with the per-user
// session captured at login. Failures are returned, never thrown.

import { isAttendanceTime } from "@pixeloffice/shared";
import type { GreytHrSessionStore, GreytHrOwner } from "../../auth/greythr/greythr-session.store";
import type {
  AttendanceLocation,
  AttendanceMarkOptions,
  AttendanceResult,
  DepartmentMapping,
  EmployeeRecord,
  HrAdapter,
  RemoteAttendanceSnapshot,
} from "./hr-adapter";

/** A selectable greytHR work location (id -> human description). */
interface GreytHrLocation {
  id: number;
  code?: string | null;
  description?: string | null;
}

/**
 * Normalized status payload from the greytHR ESS API
 * (GET /api/attendance/status). Times are IST display strings ("09:52 AM").
 */
interface GreytHrStatusData {
  signedIn?: boolean;
  nextAction?: "sign-in" | "sign-out";
  firstInTime?: string | null;
  lastOutTime?: string | null;
  workLocationId?: number | null;
  allowLocationSelection?: boolean;
  shift?: { name?: string | null; startTime?: string | null; endTime?: string | null } | null;
  locations?: GreytHrLocation[] | null;
}

/**
 * Swipe response from the greytHR ESS API (POST /api/attendance/sign-in|out).
 * The authoritative post-action status is nested under `status`.
 */
interface GreytHrActionData {
  action?: "sign-in" | "sign-out";
  performed?: boolean;
  alreadyDone?: boolean;
  message?: string;
  swipe?: { firstInTime?: string | null; lastOutTime?: string | null; attWorkLocation?: number | null } | null;
  status?: GreytHrStatusData | "CHECKED_IN" | "CHECKED_OUT" | null;
  ok?: boolean;
  /** Legacy flat field (older backend); used as a fallback for recordedAtMs. */
  recordedAtMs?: number;
}

interface GreytHrEnvelope<T> {
  success: boolean;
  data: T | null;
  error: { code?: string; message?: string } | null;
}

/** The same provider status may arrive alone or inside a swipe result. */
function coherentStatus(d: GreytHrActionData["status"]): d is GreytHrStatusData {
  if (!d || typeof d !== "object" || typeof d.signedIn !== "boolean") return false;
  if (d.nextAction !== undefined && d.nextAction !== (d.signedIn ? "sign-out" : "sign-in")) return false;
  if (d.allowLocationSelection !== undefined && typeof d.allowLocationSelection !== "boolean") return false;
  if (d.locations != null && (!Array.isArray(d.locations) || d.locations.some(l =>
    !Number.isSafeInteger(l?.id) || (l?.description != null && typeof l.description !== "string")))) return false;
  return d.signedIn || !d.allowLocationSelection || !!d.locations?.length;
}

/** Map greytHR's boolean signedIn + last-out time onto the office status enum. */
function snapshotStatus(
  signedIn: boolean | undefined,
  lastOutTime: string | null | undefined,
): RemoteAttendanceSnapshot["status"] {
  if (signedIn) return "CHECKED_IN";
  if (lastOutTime) return "CHECKED_OUT";
  return "NOT_CHECKED_IN";
}

/** Resolve a work-location id to its description via the status `locations` list. */
function resolveWorkLocation(data: GreytHrStatusData): string | null {
  const id = data.workLocationId;
  if (typeof id !== "number") return null;
  const match = (data.locations ?? []).find((l) => l.id === id);
  return match?.description ?? null;
}

/** Clean, id+description-only view of greytHR's selectable work locations. */
function toLocations(data: GreytHrStatusData): AttendanceLocation[] {
  return (data.locations ?? [])
    .filter((l): l is GreytHrLocation & { id: number } => typeof l.id === "number")
    .map((l) => ({ id: l.id, description: (l.description ?? "").trim() || `Location ${l.id}` }));
}

/**
 * Parse a greytHR attendance time into epoch ms, or null when unparseable.
 * greytHR sends a naive ISO datetime in UTC (e.g. "2026-06-08T04:15:28.352487");
 * microseconds are trimmed to ms and a missing zone is treated as UTC.
 */
function parseHrTimeToMs(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (s === "") return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    let iso = s.replace(/(\.\d{3})\d+/, "$1");
    if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(iso)) iso += "Z";
    const ms = Date.parse(iso);
    return isAttendanceTime(ms) ? ms : null;
  }
  const n = Number(s);
  return isAttendanceTime(n) && n > 0 ? n : null;
}

export interface GreytHrEssAttendanceAdapterConfig {
  baseUrl: string;
  sessions: GreytHrSessionStore;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 8000;

export class GreytHrEssAttendanceAdapter implements HrAdapter {
  private readonly baseUrl: string;
  private readonly sessions: GreytHrSessionStore;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(config: GreytHrEssAttendanceAdapterConfig) {
    if (!config.baseUrl) {
      throw new Error("GreytHrEssAttendanceAdapter requires a baseUrl");
    }
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.sessions = config.sessions;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
  }

  /** Not used on the ESS path: greytHR identifies the employee from the session. */
  async lookupEmployee(_email: string): Promise<EmployeeRecord | null> {
    return null;
  }

  /** Department sync is handled by the login/account flow, not attendance. */
  async syncDepartments(): Promise<DepartmentMapping[]> {
    return [];
  }

  /**
   * True when a greytHR session is held for this user. The session store is the
   * single source of truth: login writes it; a 401 on a current swipe/status read
   * deletes that binding (the greytHR ESS API has no refresh endpoint). So "absent" means
   * the session expired, was logged out, or was wiped by a server restart — in
   * every case the user must reconnect with their password.
   */
  isConnected(userId: string, owner?: GreytHrOwner): boolean {
    return !!owner && owner.userId === userId && this.sessions.get(owner) != null;
  }

  captureConnection(userId: string, owner?: GreytHrOwner): (() => boolean) | null {
    if (!owner || owner.userId !== userId) return null;
    const binding = this.sessions.get(owner);
    return binding ? () => this.sessions.get(owner) === binding : null;
  }

  /** Record an explicit check-in for the user (with the chosen work location). */
  async checkIn(userId: string, atMs: number, options?: AttendanceMarkOptions, owner?: GreytHrOwner, expectedConnection?: () => boolean): Promise<AttendanceResult> {
    return this.swipe(userId, atMs, "sign-in", "CHECKED_IN", options, owner, expectedConnection);
  }

  /** Record an explicit check-out for the user. */
  async checkOut(userId: string, atMs: number, options?: AttendanceMarkOptions, owner?: GreytHrOwner, expectedConnection?: () => boolean): Promise<AttendanceResult> {
    return this.swipe(userId, atMs, "sign-out", "CHECKED_OUT", options, owner, expectedConnection);
  }

  /**
   * Fetch the user's current attendance from greytHR (GET /api/attendance/status).
   * Read-only. Returns null on any failure; a 401 drops the dead session.
   */
  async getStatus(userId: string, owner?: GreytHrOwner, expectedConnection?: () => boolean): Promise<RemoteAttendanceSnapshot | null> {
    const binding = owner?.userId === userId ? this.sessions.get(owner) : null;
    if (!owner || !binding || (expectedConnection && !expectedConnection())) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/api/attendance/status`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${binding.sessionId}`,
        },
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      return null; // network/timeout -> degrade to local state
    }

    let envelope: GreytHrEnvelope<GreytHrStatusData> | null = null;
    try {
      envelope = (await res.json()) as GreytHrEnvelope<GreytHrStatusData>;
    } catch {
      envelope = null;
    } finally {
      clearTimeout(timer);
    }

    if (controller.signal.aborted) return null;
    // Reading the response body also yields. Never apply a late result to a replacement.
    if (this.sessions.get(owner) !== binding) return null;
    if (!res.ok || !envelope || !envelope.success || !envelope.data) {
      const code = envelope?.error?.code;
      if (res.status === 401 || code === "UNAUTHORIZED" || code === "SESSION_EXPIRED") {
        this.sessions.deleteIfCurrent(owner, binding);
      }
      return null;
    }

    const d = envelope.data;
    if (envelope.success !== true || !coherentStatus(d)) return null;
    return {
      status: snapshotStatus(d.signedIn, d.lastOutTime),
      firstInMs: parseHrTimeToMs(d.firstInTime),
      lastOutMs: parseHrTimeToMs(d.lastOutTime),
      workLocation: resolveWorkLocation(d),
      workLocationId: typeof d.workLocationId === "number" ? d.workLocationId : null,
      allowLocationSelection: d.allowLocationSelection === true,
      locations: toLocations(d),
      shiftName: d.shift?.name ?? null,
    };
  }

  /** POST the swipe with the user's session; degrade to {ok:false} on any failure. */
  private async swipe(
    userId: string,
    atMs: number,
    action: "sign-in" | "sign-out",
    intended: "CHECKED_IN" | "CHECKED_OUT",
    options?: AttendanceMarkOptions,
    owner?: GreytHrOwner,
    expectedConnection?: () => boolean,
  ): Promise<AttendanceResult> {
    const binding = owner?.userId === userId ? this.sessions.get(owner) : null;
    if (!owner || !binding || (expectedConnection && !expectedConnection())) {
      return {
        ok: false,
        recordedAtMs: atMs,
        status: intended,
        reason: "Sign in with greytHR to record attendance.",
      };
    }

    // Forward the chosen work location/remarks; send a body only when present.
    const body: Record<string, unknown> = {};
    if (typeof options?.attLocation === "number") body.attLocation = options.attLocation;
    if (typeof options?.location === "string" && options.location.trim() !== "") {
      body.location = options.location.trim();
    }
    if (typeof options?.remarks === "string" && options.remarks !== "") body.remarks = options.remarks;
    const hasBody = Object.keys(body).length > 0;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/api/attendance/${action}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${binding.sessionId}`,
          ...(hasBody ? { "Content-Type": "application/json" } : {}),
        },
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const reason =
        err instanceof Error && err.name === "AbortError"
          ? `greytHR attendance timed out after ${this.timeoutMs}ms`
          : "greytHR attendance network error";
      return { ok: false, recordedAtMs: atMs, status: intended, reason };
    }

    let envelope: GreytHrEnvelope<GreytHrActionData> | null = null;
    try {
      envelope = (await res.json()) as GreytHrEnvelope<GreytHrActionData>;
    } catch {
      envelope = null;
    } finally {
      clearTimeout(timer);
    }

    if (controller.signal.aborted || this.sessions.get(owner) !== binding) {
      // The provider might have accepted the swipe. Do not assume success or resubmit.
      return { ok: false, recordedAtMs: atMs, status: intended, reason: "Review current attendance before continuing." };
    }
    if (!res.ok || !envelope || !envelope.success || !envelope.data) {
      const code = envelope?.error?.code;
      let reason = "greytHR could not confirm attendance.";
      if (res.status === 401 || code === "UNAUTHORIZED" || code === "SESSION_EXPIRED") {
        this.sessions.deleteIfCurrent(owner, binding);
        reason = "greytHR session expired. Sign in again to record attendance.";
      }
      return { ok: false, recordedAtMs: atMs, status: intended, reason };
    }

    // A transport success alone does not confirm an attendance action.
    // Keep the older flat result, or require a matching post-action state.
    const data = envelope.data;
    const timestamp = data.recordedAtMs;
    const timeValid = timestamp === undefined || isAttendanceTime(timestamp);
    const flat = data.ok === true && data.status === intended && timestamp !== undefined;
    const performed = data.performed === true && coherentStatus(data.status) &&
      data.status.signedIn === (action === "sign-in");
    if (envelope.success !== true || !timeValid ||
        (data.ok !== undefined && data.ok !== true) ||
        (data.performed !== undefined && data.performed !== true) ||
        (data.alreadyDone !== undefined && data.alreadyDone !== false) ||
        (data.action !== undefined && data.action !== action) || (!flat && !performed)) {
      return { ok: false, recordedAtMs: atMs, status: intended, reason: "Review current attendance before continuing." };
    }
    return {
      ok: true,
      recordedAtMs: timestamp ?? atMs,
      status: intended,
    };
  }
}
