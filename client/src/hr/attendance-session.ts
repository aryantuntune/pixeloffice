import { isAttendanceTime, type AttendanceSnapshot } from "@pixeloffice/shared";
import { signInProblem } from "./credentials";
import { HrRequest } from "./request";
import { absentLegacyRoute } from "../integrations/office-integrations";

export type Mark = "check-in" | "check-out";
export interface AttendanceOptions {
  fetchBase: string;
  userId: string;
  sessionId: string;
  token?: string;
  isCurrent(): boolean;
  /** Undefined only for a legacy/incomplete WELCOME. False forbids work. */
  offered?: boolean;
  hrSignInOffered?: boolean;
  /** Shared by successive room connections of this sign-in. No stored action. */
  review: { required: boolean };
  fetchFn?: typeof fetch;
}

function validStatus(data: unknown, userId: string): data is AttendanceSnapshot {
  const s = data as AttendanceSnapshot | null;
  return !!s && s.userId === userId &&
    ["CHECKED_IN", "NOT_CHECKED_IN", "CHECKED_OUT"].includes(s.status) &&
    (s.greythrConnected === undefined || typeof s.greythrConnected === "boolean") &&
    (s.statusConfirmed === undefined || typeof s.statusConfirmed === "boolean") &&
    [s.lastCheckInMs, s.lastCheckOutMs].every(t => t === undefined || isAttendanceTime(t)) &&
    (s.workLocation === undefined || typeof s.workLocation === "string") &&
    (s.allowLocationSelection === undefined || typeof s.allowLocationSelection === "boolean") &&
    (s.status === "CHECKED_IN" || !s.allowLocationSelection || !!s.locations?.length) &&
    (s.locations === undefined || Array.isArray(s.locations) &&
      s.locations.every(l => Number.isSafeInteger(l?.id) && typeof l?.description === "string"));
}

/** One owner, one request at a time. A fresh action is the only way to
 * send attendance. Neither a status read nor a reconnect has a mark to replay. */
export class AttendanceSession {
  private readonly http: HrRequest;
  private readonly base: string;
  private readonly owner: AttendanceOptions;
  private generation = 0;
  private pending?: "status" | "reconnect" | Mark;
  private stopped = false;
  private absent = false;
  private state: "hidden" | "unknown" | "expired" | "ready" = "hidden";
  private snapshot?: AttendanceSnapshot;

  constructor(options: AttendanceOptions, private readonly notify: () => void) {
    this.owner = { ...options };
    this.base = options.fetchBase.replace(/\/+$/, "");
    this.http = new HrRequest(options.fetchFn);
    this.absent = options.offered === false;
    if (options.review.required && !this.absent) this.state = "unknown";
  }

  get status() { return this.state; }
  get current() { return this.snapshot; }
  get busy() { return this.pending !== undefined; }
  get reconnecting() { return this.pending === "reconnect"; }
  get needsReview() { return this.owner.review.required; }
  get unavailableForSession() { return this.absent; }

  private active() { return !this.stopped && !this.absent && this.owner.isCurrent(); }
  private owns(generation: number) { return generation === this.generation && this.active(); }

  private update(status: typeof this.state, snapshot?: AttendanceSnapshot) {
    this.pending = undefined;
    this.state = status;
    this.snapshot = snapshot;
    this.notify();
  }

  private invalidate() {
    this.generation++;
    this.pending = undefined;
    this.http.cancel();
  }

  dispose() {
    this.stopped = true;
    this.invalidate();
    this.snapshot = undefined;
  }

  suspend() {
    if (this.stopped) return;
    this.invalidate();
    this.update(this.state === "hidden" ? "hidden" : "unknown");
  }

  cancelReconnect() {
    if (!this.reconnecting) return;
    this.invalidate();
    this.update("expired");
  }

  async refresh(explicit = false): Promise<void> {
    if (!this.active() || this.pending || (this.needsReview && !explicit)) return;
    const { userId, sessionId, token } = this.owner;
    const generation = ++this.generation;
    this.pending = "status";
    this.notify();
    const reply = await this.http.send(this.base + "/api/hr/status?sessionId=" + encodeURIComponent(sessionId), token);
    if (!reply || !this.owns(generation)) return;
    const { status, body } = reply;
    if (this.owner.offered === undefined && absentLegacyRoute(status, body)) {
      // A definitive legacy absence is terminal only for this WELCOME. Never
      // erase the shared uncertain-action review flag; a later session may
      // enable attendance and require explicit reconciliation.
      this.absent = true;
      this.update("hidden");
    } else if (status !== 200 || !validStatus(body, userId)) {
      this.update("unknown");
    } else if (body.greythrConnected === false && token && this.owner.hrSignInOffered !== false) {
      this.update("expired");
    } else if (body.greythrConnected === false || body.statusConfirmed === false ||
        (this.needsReview && body.statusConfirmed !== true)) {
      this.update("unknown");
    } else {
      this.owner.review.required = false;
      this.update("ready", body);
    }
  }

  canMark(kind: Mark) {
    return this.active() && !this.needsReview && this.state === "ready" &&
      (!this.pending || this.pending === "status") &&
      (kind === "check-out") === (this.snapshot?.status === "CHECKED_IN");
  }

  /** Keep the displayed location choices stable while the prompt owns input. */
  pausePoll() {
    if (this.pending === "status" && this.state === "ready") this.invalidate();
  }

  async mark(kind: Mark, location?: number): Promise<"confirmed" | "expired" | "unconfirmed" | undefined> {
    if (!this.canMark(kind)) return;
    const options = this.snapshot!;
    const choose = kind === "check-in" && options.allowLocationSelection && options.locations?.length;
    if (choose ? !options.locations!.some(l => l.id === location) : location !== undefined) return;

    // A slower poll cannot overwrite the result of this explicit action.
    this.invalidate();
    const generation = this.generation;
    const { token, sessionId, review } = this.owner;
    this.pending = kind;
    review.required = true;
    this.notify();
    const reply = await this.http.send(this.base + "/api/hr/" + kind, token, { sessionId, attLocation: location });
    if (!reply || !this.owns(generation)) return;
    const data = reply.body as { ok?: unknown; reason?: unknown; status?: unknown; recordedAtMs?: unknown } | null;
    const expected = kind === "check-in" ? "CHECKED_IN" : "CHECKED_OUT";
    if (reply.status === 200 && data?.ok === true && data.status === expected && isAttendanceTime(data.recordedAtMs)) {
      review.required = false;
      this.update("ready", {
        ...options, status: expected, lastActionAtMs: data.recordedAtMs,
        ...(kind === "check-in" ? { lastCheckInMs: data.recordedAtMs, lastCheckOutMs: undefined }
          : { lastCheckOutMs: data.recordedAtMs }),
      });
      void this.refresh();
      return "confirmed";
    }
    if (token && this.owner.hrSignInOffered !== false && data?.ok === false && typeof data.reason === "string" &&
        /sign in with greythr|session expired|sign in again/i.test(data.reason)) {
      this.update("expired");
      return "expired";
    }
    this.update("unknown");
    return "unconfirmed";
  }

  reconnect(password: string): Promise<string | undefined> {
    if (!this.active() || this.owner.hrSignInOffered === false || !this.owner.token || this.state !== "expired" || this.pending || !password) {
      return Promise.resolve(undefined);
    }
    const generation = ++this.generation;
    this.pending = "reconnect";
    this.notify();
    return this.http.send(this.base + "/api/auth/greythr/reconnect", this.owner.token, { password }).then(reply => {
      if (!reply || !this.owns(generation)) return;
      if (reply.status !== 200 || (reply.body as { ok?: unknown } | null)?.ok !== true) {
        this.update("expired");
        return signInProblem(reply.status);
      }
      this.owner.review.required = true;
      this.update("unknown");
      // Reconnect explicitly requests an up-to-date status. Failed reads
      // keep the controls locked until the employee chooses Check status.
      void this.refresh(true);
      return "";
    });
  }
}
