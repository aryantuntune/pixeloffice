// Framework-independent enterprise authority. Not wired into auth routes,
// token minting, readiness or rooms by this slice. Inputs named "verified"
// must come from the authenticated IdP/JWT boundary, never a request body.
import { randomBytes } from "node:crypto";
import { isCompanyId, isIssuer } from "../company/identity";
import type { Role } from "../jwt.service";
import type { RolePolicy } from "../rbac";
import { authorityClock, type AuthorityTime } from "./authority-clock";
import { officeSessionStamp } from "./office-authority-claims";
import {
  authorityRevision, type AuthorityChangeResult, type OfficeAccess, type OfficeAuthorityRepository,
} from "./office-authority.repository";

// The token is an opaque, process-local object, never a client/URL claim.
declare const officeHandoffBrand: unique symbol;
export interface OfficeHandoffFence { readonly [officeHandoffBrand]: never }
interface HandoffState { readonly subject: string; readonly epoch: number; readonly deadline: number; started: boolean }

export interface PrivateOfficeStamp {
  readonly subject: string;
  readonly role: Role;
  readonly officeRevision: string;
  readonly officeLoginId: string;
}
export interface VerifiedOfficeSession {
  readonly sub: string;
  readonly role: Role;
  readonly exp: number;
  readonly officeRevision?: string;
  readonly officeLoginId?: string;
}
/** Process-local checkpoint for one bounded asynchronous operation. Multiple
 * immediate pre/post-await checks are expected; release when the operation
 * ends. It is neither a reusable credential nor the accepted socket lease. */
export interface OfficeOperationFence {
  current(): boolean;
  release(): void;
}
export interface OfficeAuthorityLease extends PrivateOfficeStamp {
  readonly expiresAt: number;
  current(): boolean;
  captureOperation(ttlMs: number): OfficeOperationFence | null;
  release(): void;
}
type Refusal = { kind: "denied" | "unavailable" };
export type OfficeAdmission = Refusal | { kind: "admitted"; stamp: PrivateOfficeStamp };
export type OfficeAuthorization = Refusal | { kind: "authorized"; lease: OfficeAuthorityLease };
export type OfficeChange = Refusal | AuthorityChangeResult;
type RefreshOutcome = "renewed" | "retained" | "unavailable";

interface Session extends PrivateOfficeStamp { expiresAt: number; expiresMono: number }
interface Tracked {
  readonly session: Session;
  readonly onRetire?: () => void;
  readonly expiresMono: number;
  until: number;
  active: boolean;
}

/** The coordinator can inspect actual subject health and quiescence without
 * calling back through ready or holding any authority or login credentials. */
export interface ManagedAuthorityGuard {
  attach(state: { healthyUntil(): number; idle(): boolean }): void;
  sample(): AuthorityTime;
  retire(): void;
  unconfirmedCommit(): void;
}

interface Options {
  repository: OfficeAuthorityRepository;
  issuer: string;
  roles: Pick<RolePolicy, "company">;
  now?: () => number;
  monotonicNow?: () => number;
  /** Production integration must refresh active leases before this deadline. */
  leaseMs?: number;
  maxLeases?: number;
  maxReads?: number;
  managed?: ManagedAuthorityGuard;
}

/** Single-process coordination for already verified session ownership. DB
 * authority wins, never a token's self-asserted role or an expired cache. */
export class OfficeAuthority {
  private readonly repository: OfficeAuthorityRepository;
  private readonly roles: Pick<RolePolicy, "company">;
  private readonly prefix: string;
  private readonly clock: () => AuthorityTime;
  private readonly managed?: ManagedAuthorityGuard;
  private readonly leaseMs: number;
  private readonly maxLeases: number;
  private readonly maxReads: number;
  private readonly leases = new Set<Tracked>();
  // Key lifetime is owned by the bounded, single-use company attempt. A
  // forgotten key cannot keep this state or an enrollment alive.
  private readonly handoffs = new WeakMap<OfficeHandoffFence, HandoffState>();
  private epoch = 0;
  // Shared local boundary generation for independently scoped company
  // handoffs and sensitive operations on already acquired leases.
  private handoffEpoch = 0;
  private readCount = 0;
  private changing = false;
  private refreshing = false;
  private closed = false;
  private healthyUntil = 0;

  constructor(options: Options) {
    if (!isIssuer(options.issuer)) throw new Error("Invalid office authority issuer");
    this.repository = options.repository;
    this.roles = options.roles;
    this.prefix = "oidc:" + Buffer.from(options.issuer).toString("base64url") + ".";
    this.managed = options.managed;
    this.clock = this.managed?.sample ?? authorityClock(options.now, options.monotonicNow);
    this.leaseMs = options.leaseMs ?? 10_000;
    this.maxLeases = options.maxLeases ?? 4096;
    this.maxReads = options.maxReads ?? 64;
    if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs <= 0 || this.leaseMs > 30_000 ||
        !Number.isSafeInteger(this.maxLeases) || this.maxLeases <= 0 || this.maxLeases > 4096 ||
        !Number.isSafeInteger(this.maxReads) || this.maxReads <= 0 || this.maxReads > 64) {
      throw new Error("Invalid office authority limits");
    }
    this.managed?.attach({
      healthyUntil: () => this.healthyUntil,
      idle: () => !this.changing && !this.refreshing && this.readCount === 0,
    });
  }

  private processCurrent(): boolean {
    return !this.managed || (Number.isFinite(this.clock().mono) && !this.closed);
  }

  private validSubject(subject: string): boolean {
    return typeof subject === "string" && subject.startsWith(this.prefix) && isCompanyId(subject);
  }

  private role(subject: string): Role | undefined {
    try {
      const role = this.roles.company(subject);
      return role === "member" || role === "admin" || role === "superadmin" ? role : undefined;
    } catch { return; }
  }

  private session(verified: VerifiedOfficeSession): Session | undefined {
    const { sub, role, exp, officeRevision, officeLoginId } = verified;
    const stamp = officeSessionStamp(sub, officeRevision, officeLoginId);
    const expiresAt = exp * 1000;
    const { wall, mono } = this.clock();
    const expiresMono = mono + (expiresAt - wall);
    if (!this.validSubject(sub) || (role !== "member" && role !== "admin" && role !== "superadmin") || !Number.isInteger(exp) || !Number.isSafeInteger(expiresAt) ||
        expiresAt <= wall || !Number.isSafeInteger(expiresMono) || mono >= expiresMono ||
        !stamp || this.role(sub) !== role) return;
    return { subject: sub, ...stamp, role, expiresAt, expiresMono };
  }

  private checkRecord(access: OfficeAccess, subject: string): void {
    if (access.subject !== subject || !authorityRevision(access.revision) || typeof access.enabled !== "boolean") {
      throw new Error("Invalid authority record");
    }
  }

  /** A health gap invalidates old capability/hand-off checkpoints even if the
   * next durable read succeeds. It need not invalidate a fresh in-flight DB read. */
  private healthyAt(mono: number): boolean {
    if (this.healthyUntil !== 0 && mono >= this.healthyUntil) {
      this.healthyUntil = 0;
      ++this.handoffEpoch;
    }
    return !this.closed && mono < this.healthyUntil;
  }

  /** This is a short authority health lease, not database schema readiness. */
  get ready(): boolean { return this.healthyAt(this.clock().mono); }

  /** Only after the provider verified this company identity. No enrollment,
   * profile or JWT is created here. The initiating tab proof is still needed. */
  captureVerifiedCompanyHandoff(subject: string, ttlMs: number): OfficeHandoffFence | null {
    const { mono } = this.clock(), deadline = mono + ttlMs;
    if (!this.validSubject(subject) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 30_000 ||
        !Number.isSafeInteger(deadline) || this.changing || !this.healthyAt(mono)) return null;
    const key = Object.freeze({}) as OfficeHandoffFence;
    this.handoffs.set(key, { subject, deadline, epoch: this.handoffEpoch, started: false });
    return key;
  }

  companyHandoffCurrent(key: OfficeHandoffFence, subject: string): boolean {
    const { mono } = this.clock();
    const state = this.handoffs.get(key);
    return this.healthyAt(mono) && !this.changing && !!state && state.subject === subject &&
      state.epoch === this.handoffEpoch && mono < state.deadline;
  }

  discardCompanyHandoff(key: OfficeHandoffFence): void { this.handoffs.delete(key); }

  private current(lease: Tracked): boolean {
    if (!lease.active) return false;
    const s = lease.session, { wall: now, mono } = this.clock();
    if (!this.closed && now < s.expiresAt && mono < lease.until &&
        mono < this.healthyUntil && this.role(s.subject) === s.role) {
      if (!this.managed) return true;
      // The role callback may release this lease, close the binding or
      // cross any of the signed, subject or process deadlines.
      const after = this.clock();
      if (lease.active && !this.closed && after.wall < s.expiresAt &&
          after.mono < lease.until && after.mono < this.healthyUntil) return true;
    }
    // Once observed stale, expired, or role-incompatible, the lease is
    // irrevocably retired; a later read or callback cannot resurrect it.
    this.retire(lease, true);
    return false;
  }

  /** The exact acquired lease authorizes ordinary admission until retirement;
   * a new irreversible operation also needs an unchanged local authority
   * boundary. Refuse while a change result is pending, even if its durable
   * commit has not yet been acknowledged to this process. Do not hold a DB
   * lock across external I/O or claim already dispatched requests are revoked. */
  private captureOperation(lease: Tracked, ttlMs: number): OfficeOperationFence | null {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 30_000 || this.closed || this.changing || !lease.active) return null;
    const generation = this.handoffEpoch;
    const time = this.clock();
    const deadlineWall = Math.min(time.wall + ttlMs, lease.session.expiresAt);
    const deadlineMono = Math.min(time.mono + ttlMs, lease.expiresMono);
    if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(time.wall + ttlMs) ||
        !Number.isSafeInteger(time.mono + ttlMs)) return null;
    let active = true;
    const sameBoundary = () => active && lease.active && !this.closed && !this.changing && generation === this.handoffEpoch;
    const current = () => {
      if (!sameBoundary() || !this.current(lease)) { active = false; return false; }
      const { wall, mono } = this.clock();
      // Clock, role and retirement callbacks are injected seams. Recheck the
      // generation and exact lease *after* those callbacks; never return a
      // snapshot made current by a reentrant change, close or lease release.
      if (!this.healthyAt(mono) || !sameBoundary() || wall >= deadlineWall || mono >= deadlineMono ||
          mono >= lease.until || wall >= lease.session.expiresAt) { active = false; return false; }
      return true;
    };
    if (!current()) return null;
    // The fence is owned and bounded by the caller. Authority retains no
    // additional per-operation registry, credential, or timer.
    return Object.freeze({ current, release: () => { active = false; } });
  }

  private retire(lease: Tracked, notify: boolean): void {
    if (!lease.active) return;
    lease.active = false;
    this.leases.delete(lease);
    // Retire state before notifying. A broken or reentrant room callback is
    // never allowed to preserve authority or suppress another retirement.
    if (notify) try { lease.onRetire?.(); } catch { /* caller owns transport cleanup */ }
  }

  prune(): void {
    for (const lease of this.leases) this.current(lease);
  }

  private failClosed(): void {
    if (this.managed && !this.closed) { this.managed.retire(); return; }
    ++this.epoch;
    ++this.handoffEpoch;
    this.healthyUntil = 0;
    for (const lease of this.leases) this.retire(lease, true);
  }

  private startRead(): number | undefined {
    if (this.closed || this.changing) return;
    if (!Number.isFinite(this.clock().mono) || this.closed || this.changing || this.readCount >= this.maxReads) return;
    ++this.readCount;
    return this.epoch;
  }

  private readCurrent(epoch: number): boolean {
    if (this.closed || this.changing) return false;
    return Number.isFinite(this.clock().mono) && !this.closed && !this.changing && epoch === this.epoch;
  }

  private renewedHealth({ wall, mono } = this.clock()): void {
    const until = mono + this.leaseMs;
    this.healthyAt(mono);
    if (!Number.isFinite(wall) || !Number.isSafeInteger(until)) {
      this.failClosed();
      throw new Error("Invalid authority health deadline");
    }
    this.healthyUntil = until;
  }

  /** Verified provider admission is still required on EVERY sign-in. Merely
   * reading an enabled durable subject is never a new authentication. */
  async prepareVerifiedCompanyAdmission(subject: string, handoff?: OfficeHandoffFence): Promise<OfficeAdmission> {
    if (!this.processCurrent()) return { kind: "unavailable" };
    if (!this.validSubject(subject)) return { kind: "denied" };
    if (handoff) {
      const state = this.handoffs.get(handoff);
      if (!state || state.started || !this.companyHandoffCurrent(handoff, subject)) return { kind: "unavailable" };
      state.started = true;
    }
    const fence = this.startRead();
    if (fence === undefined) return { kind: "unavailable" };
    let recorded = false;
    try {
      const access = await this.repository.recordVerifiedAdmission(subject);
      recorded = true;
      this.checkRecord(access, subject);
      if (!this.readCurrent(fence)) return { kind: "unavailable" };
      if (!this.reconcile(subject, access) || !this.readCurrent(fence)) return { kind: "unavailable" };
      this.renewedHealth();
      if (handoff && !this.companyHandoffCurrent(handoff, subject)) return { kind: "unavailable" };
      const role = this.role(subject);
      if (this.managed && (!this.readCurrent(fence) || (handoff && !this.companyHandoffCurrent(handoff, subject)))) {
        return { kind: "unavailable" };
      }
      if (!access.enabled || !role) return { kind: "denied" };
      return { kind: "admitted", stamp: Object.freeze({
        subject, role, officeRevision: access.revision,
        officeLoginId: randomBytes(32).toString("base64url"),
      }) };
    } catch {
      if (this.readCurrent(fence)) this.failClosed();
      return { kind: "unavailable" };
    } finally {
      // Admission may have enrolled a subject. A final role or retirement
      // callback can still withdraw the result after the executor returned.
      if (recorded && this.closed) this.managed?.unconfirmedCommit();
      --this.readCount;
    }
  }

  /** A fresh durable read for each authenticated admission; use the returned
   * bounded lease only on the initiating live operation/socket and release it
   * on completion/close. Do not cache an authorization decision in a profile. */
  async acquire(verified: VerifiedOfficeSession, onRetire?: () => void): Promise<OfficeAuthorization> {
    if (!this.processCurrent()) return { kind: "unavailable" };
    const session = this.session(verified);
    if (!this.processCurrent()) return { kind: "unavailable" };
    if (!session) return { kind: "denied" };
    this.prune();
    if (this.leases.size + this.readCount >= this.maxLeases) return { kind: "unavailable" };
    const fence = this.startRead();
    if (fence === undefined) return { kind: "unavailable" };
    try {
      const access = await this.repository.read(session.subject);
      if (access) this.checkRecord(access, session.subject);
      if (!this.readCurrent(fence)) return { kind: "unavailable" };
      if (!this.reconcile(session.subject, access) || !this.readCurrent(fence)) return { kind: "unavailable" };
      this.renewedHealth();
      const { wall: now, mono } = this.clock();
      if (!access?.enabled || access.revision !== session.officeRevision ||
          now >= session.expiresAt || mono >= session.expiresMono ||
          this.role(session.subject) !== session.role) return { kind: this.processCurrent() ? "denied" : "unavailable" };
      if (this.managed) {
        const after = this.clock();
        if (this.closed || this.changing || this.epoch !== fence || after.mono >= this.healthyUntil) return { kind: "unavailable" };
        if (after.wall >= session.expiresAt || after.mono >= session.expiresMono) return { kind: "denied" };
      }
      if (this.leases.size >= this.maxLeases || mono >= this.healthyUntil) return { kind: "unavailable" };
      const tracked: Tracked = {
        session, onRetire, active: true, expiresMono: session.expiresMono,
        until: Math.min(this.healthyUntil, session.expiresMono),
      };
      this.leases.add(tracked);
      return { kind: "authorized", lease: Object.freeze({
        subject: session.subject, role: session.role, expiresAt: session.expiresAt,
        officeRevision: session.officeRevision, officeLoginId: session.officeLoginId,
        current: () => this.current(tracked),
        captureOperation: (ttlMs: number) => this.captureOperation(tracked, ttlMs),
        release: () => this.retire(tracked, false),
      }) };
    } catch {
      if (this.readCurrent(fence)) this.failClosed();
      return { kind: "unavailable" };
    } finally { --this.readCount; }
  }

  private reconcile(subject: string, row: OfficeAccess | null): boolean {
    if (row) for (const tracked of this.leases) {
      if (tracked.session.subject === subject && BigInt(tracked.session.officeRevision) > BigInt(row.revision)) {
        return false;
      }
    }
    for (const tracked of this.leases) {
      if (tracked.session.subject !== subject) continue;
      if (!row?.enabled || tracked.session.officeRevision !== row.revision ||
          this.clock().wall >= tracked.session.expiresAt || this.role(subject) !== tracked.session.role) {
        this.retire(tracked, true);
      }
    }
    return true;
  }

  /** Called by one shared integration timer, not per socket. Refresh at most
   * one bounded batch. A late refresh never renews a released or retired lease. */
  refresh(): Promise<boolean>;
  refresh(mode: "process"): Promise<RefreshOutcome>;
  async refresh(mode?: "process"): Promise<boolean | RefreshOutcome> {
    const report = (outcome: RefreshOutcome) => mode === "process" ? outcome : outcome === "renewed";
    const retain = () => report(this.managed && this.ready ? "retained" : "unavailable");
    this.prune();
    // A local collision may retain existing managed health only. Never
    // renew or report a healthy bootstrap without the first durable read.
    if (this.refreshing || (this.managed && (this.changing || this.readCount >= this.maxReads))) return retain();
    const fence = this.startRead();
    if (fence === undefined) return report("unavailable");
    // A local change advances the epoch before its storage await. A valid
    // earlier read carries no new evidence for the changed epoch. Failure
    // and closure also advance it, so prior health must still be current.
    const superseded = () => this.epoch !== fence ? retain() : report("unavailable");
    this.refreshing = true;
    const snapshot = [...this.leases];
    const requested = new Set(snapshot.map(lease => lease.session.subject));
    const subjects = [...requested];
    try {
      // The empty batch also accesses the authority relation, proving it can
      // answer reads without enrolling an identity or inventing a membership.
      const records = await this.repository.readMany(subjects);
      for (const [subject, access] of records) {
        if (!requested.has(subject)) throw new Error("Unexpected authority record");
        this.checkRecord(access, subject);
      }
      if (!this.readCurrent(fence)) return superseded();
      // Hold all managed renewals until role and retirement callbacks have
      // finished. A reentrant change can supersede even the last entry.
      const renewals: Tracked[] | undefined = this.managed ? [] : undefined;
      if (!renewals) this.renewedHealth();
      for (const tracked of snapshot) {
        if (!this.readCurrent(fence)) return superseded();
        // A lease added after this read began may have a newer durable revision.
        // Never invalidate/renew it with an older snapshot.
        if (!tracked.active || !this.leases.has(tracked)) continue;
        const s = tracked.session, row = records.get(s.subject);
        const { wall: now, mono } = this.clock();
        if (!row?.enabled || row.revision !== s.officeRevision || now >= s.expiresAt ||
            mono >= tracked.until || this.role(s.subject) !== s.role) this.retire(tracked, true);
        else if (renewals) {
          const after = this.clock();
          if (this.closed || this.changing || this.epoch !== fence) return superseded();
          if (!tracked.active) continue;
          if (after.mono >= tracked.until || after.wall >= s.expiresAt) this.retire(tracked, true);
          else renewals.push(tracked);
        } else tracked.until = Math.min(this.healthyUntil, tracked.expiresMono);
      }
      if (renewals) {
        const at = this.clock();
        if (this.closed || this.changing || this.epoch !== fence) return superseded();
        // No callback between this final sample and deadline publication.
        this.renewedHealth(at);
        for (const tracked of renewals) {
          if (tracked.active && at.mono < tracked.until && at.wall < tracked.session.expiresAt) {
            tracked.until = Math.min(this.healthyUntil, tracked.expiresMono);
          }
        }
        return report("renewed");
      }
      // A callback for the last snapshot entry can synchronously close this
      // authority or start an owner change. Never confirm that stale refresh.
      return report(this.readCurrent(fence) && this.ready ? "renewed" : "unavailable");
    } catch {
      // A rejected or malformed receipt remains a genuine storage failure,
      // even when a concurrent change superseded the read.
      if (this.managed || this.readCurrent(fence)) this.failClosed();
      return report("unavailable");
    } finally { this.refreshing = false; --this.readCount; }
  }

  /** The storage transaction independently checks the current configured actor
   * revision and exact deadline. One local change at a time fences pre-change
   * reads. A changed target is retired BEFORE acknowledging the decision. */
  async change(verified: VerifiedOfficeSession, target: string, expectedRevision: string | null,
    enabled: boolean): Promise<OfficeChange> {
    // A known local clock fault must block mutation before storage receives it.
    if (this.closed || this.changing || !Number.isFinite(this.clock().mono)) return { kind: "unavailable" };
    const actor = this.session(verified);
    if (!this.processCurrent()) return { kind: "unavailable" };
    if (!actor || actor.role !== "superadmin" || !this.validSubject(target) || actor.subject === target ||
        (expectedRevision !== null && !authorityRevision(expectedRevision)) || typeof enabled !== "boolean") {
      return { kind: "denied" };
    }
    const time = this.clock();
    if (!Number.isFinite(time.mono) || (this.managed && (this.closed || this.changing))) return { kind: "unavailable" };
    if (time.wall >= actor.expiresAt || time.mono >= actor.expiresMono) return { kind: "denied" };
    this.changing = true;
    ++this.handoffEpoch;
    const fence = ++this.epoch;
    let changed = false;
    try {
      const result = await this.repository.change({
        actor: { subject: actor.subject, revision: actor.officeRevision, expiresAt: actor.expiresAt,
          expiresMono: actor.expiresMono },
        target, expectedRevision, enabled,
      });
      changed = result.kind === "changed";
      if (!this.processCurrent()) return { kind: "unavailable" };
      if (result.kind === "changed" || result.kind === "unchanged") {
        this.checkRecord(result.access, target);
        if (result.access.enabled !== enabled || (expectedRevision !== null &&
          (result.kind === "changed" ? BigInt(result.access.revision) <= BigInt(expectedRevision) :
            result.access.revision !== expectedRevision))) throw new Error("Unexpected authority result");
        if (!this.reconcile(target, result.access)) {
          this.failClosed();
          return { kind: "unavailable" };
        }
      } else if (result.kind === "conflict") {
        if (result.current) this.checkRecord(result.current, target);
        if (!this.reconcile(target, result.current)) {
          this.failClosed();
          return { kind: "unavailable" };
        }
      } else if (result.kind === "forbidden") {
        // A durable forbidden actor result may be observed before the next
        // batch. Do not keep that same stale authority lease active.
        for (const tracked of this.leases) {
          const s = tracked.session;
          if (s.subject === actor.subject && s.officeRevision === actor.officeRevision &&
              (this.clock().wall < actor.expiresAt || s.officeLoginId === actor.officeLoginId)) this.retire(tracked, true);
        }
      } else throw new Error("Invalid authority change result");
      // An independent failure while this transaction was pending must not be
      // undone by its successful reply. A future fresh read restores health.
      if (!this.closed && fence === this.epoch) this.renewedHealth();
      return !this.processCurrent() || this.closed ? { kind: "unavailable" } : result;
    } catch {
      // Commit may have succeeded. Do not claim failure or retry the write;
      // deny live leases until fresh durable reads reconcile current authority.
      this.failClosed();
      return { kind: "unavailable" };
    } finally {
      // Keep cleanup fenced until the last synchronous retirement callback
      // has completed and this change can actually be acknowledged.
      if (changed && this.closed) this.managed?.unconfirmedCommit();
      this.changing = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.managed?.retire();
    this.failClosed();
  }
}
