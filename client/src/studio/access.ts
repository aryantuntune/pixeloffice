import { parseAccount, parseMethods } from "../auth/sign-in-source";
import type { TabSession } from "../auth/tab-session";

export type AccessState =
  | { kind: "allowed"; subject: string | null }
  | { kind: "unsupported"; subject: string | null }
  | { kind: "checking" | "unavailable" | "denied" | "expired" | "changed" };

type Result = Extract<AccessState, { kind: "allowed" | "unsupported" }> | "denied" | "expired";

/** Neither a missing response nor a failed account check establishes dev mode. */
export async function verifyManagement(base: string, token: string | null, signal: AbortSignal,
  request: typeof fetch = fetch): Promise<Result> {
  const options: RequestInit = { cache: "no-store", redirect: "error", signal };
  const policy = await request(base + "/api/auth/config", options);
  if (policy.status !== 200) throw new Error("Management policy unavailable");
  const methods = parseMethods(await policy.json());
  signal.throwIfAborted();
  if (!token) return methods.type === "hr" ? { kind: "unsupported", subject: null } :
    methods.guest ? { kind: "allowed", subject: null } : "denied";
  const account = await request(base + "/api/auth/me", { ...options, headers: { Authorization: "Bearer " + token } });
  if (account.status === 401) return "expired";
  if (account.status === 403) return "denied";
  if (account.status !== 200) throw new Error("Management session unavailable");
  const data = await account.json();
  parseAccount(data);
  signal.throwIfAborted();
  // HR-backed Studio remains disabled, but a restored, server-verified HR
  // identity must retain its own logout cleanup path. No token decoding or
  // policy-based guessing of the identity is permitted.
  if (methods.type === "hr" || data.sub.startsWith("greythr:"))
    return { kind: "unsupported", subject: data.sub };
  // In explicitly auth-disabled development, the existing maps guard is open.
  // A supplied token must still be checked and cannot fall back after expiry.
  if (!methods.guest && data.role !== "admin" && data.role !== "superadmin") return "denied";
  return { kind: "allowed", subject: data.sub };
}

/** One editor and all its HTTP requests belong to the same tab session. A late
 * verification (even from a mock that ignores abort) cannot restore access. */
export class ManagementAccess {
  private pending?: AbortController;
  private state: AccessState = { kind: "checking" };
  private subject?: string | null;
  private disposed = false;
  private leases = new AbortController();
  constructor(private readonly token: string | null, private readonly session: TabSession,
    private readonly verify: (signal: AbortSignal) => Promise<Result>, private readonly show: (state: AccessState) => void,
    private readonly restoredHrSession?: true) {}

  private set(state: AccessState) {
    if (this.disposed) return;
    if (state.kind !== "allowed" && state.kind !== "checking") this.leases.abort();
    if (state.kind === "allowed" && this.leases.signal.aborted) this.leases = new AbortController();
    this.state = state;
    this.show(state);
  }
  sameAccount(): boolean {
    if (this.disposed || this.state.kind === "changed") return false;
    if (this.session.read() === this.token) return true;
    this.cancel();
    this.set({ kind: "changed" });
    return false;
  }
  /** Only a verified original subject can request the existing server-side
   * exact-owner HR logout. The caller's CAS still protects a newer tab token. */
  linkedHrForLogout(): boolean {
    if (!this.sameAccount() || !this.token) return false;
    // Before the second Studio check finishes (or if its policy read fails),
    // the preceding restored-login /me already verified this exact bearer.
    // This flag authorizes cleanup only and cannot open Studio.
    if (this.subject === undefined) return this.restoredHrSession === true;
    return typeof this.subject === "string" && this.subject.startsWith("greythr:") &&
      this.subject.length > "greythr:".length;
  }
  private cancel() {
    this.pending?.abort();
    this.pending = undefined;
  }
  async refresh(): Promise<void> {
    if (!this.sameAccount() || this.pending) return;
    this.set({ kind: "checking" });
    const attempt = this.pending = new AbortController();
    const timeout = setTimeout(() => {
      if (this.pending !== attempt) return;
      this.cancel();
      if (this.sameAccount()) this.set({ kind: "unavailable" });
    }, 12000);
    attempt.signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
    try {
      const stopped = new Promise<"cancelled">(resolve =>
        attempt.signal.addEventListener("abort", () => resolve("cancelled"), { once: true }));
      const result = await Promise.race([this.verify(attempt.signal), stopped]);
      if (result === "cancelled") return;
      if (this.pending !== attempt || !this.sameAccount()) return;
      if (typeof result === "string") this.set({ kind: result });
      else if (this.subject !== undefined && this.subject !== result.subject) this.set({ kind: "changed" });
      else {
        this.subject = result.subject;
        this.set(result);
      }
    } catch {
      if (this.pending === attempt && this.sameAccount()) this.set({ kind: "unavailable" });
    } finally {
      clearTimeout(timeout);
      if (this.pending === attempt) this.pending = undefined;
    }
  }
  check(): void {
    if (!this.sameAccount() || this.state.kind !== "allowed") throw new Error("Management access unavailable");
  }
  lifetime(): AbortSignal { return this.leases.signal; }
  complete(lease: AbortSignal): void {
    // Revalidation freezes new writes but does not turn an acknowledged,
    // still-owned in-flight write into a spurious uncertain result.
    if (!this.sameAccount() || lease !== this.leases.signal || lease.aborted)
      throw new Error("Management session no longer current");
  }
  async beforeWrite(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.check();
    await this.refresh();
    signal.throwIfAborted();
    this.check();
  }
  denied(): void {
    this.cancel();
    if (this.sameAccount()) this.set({ kind: "denied" });
  }
  suspend(): void {
    this.leases.abort();
    this.cancel();
    if (this.sameAccount()) this.set({ kind: "checking" });
  }
  dispose(): void {
    this.disposed = true;
    this.leases.abort();
    this.cancel();
  }
}
