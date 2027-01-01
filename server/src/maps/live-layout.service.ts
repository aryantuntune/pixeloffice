import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CallService } from "../calls/call.service";
import type { PublicationReceipt, PublishedLayout, PublishLayout } from "@pixeloffice/shared";
import type { EventDestinations } from "../events/event.service";
import type { ArrivalService } from "./arrival.service";
import type { LayoutRepository, PublishResult } from "./layout-repository";
import { LayoutStorageError } from "./layout-store";
import { liveDependencies, type LiveDependencies } from "./live-dependencies";

export interface LayoutInstall {
  /** Synchronous, idempotent assignment of precomputed state. No I/O, sends,
   * callbacks or changes to human positions, membership or presence. */
  apply(): undefined;
  /** Runs once, after ALL participating rooms have adopted the revision. */
  notify(): void | Promise<void>;
}

export interface LiveOffice {
  dependencies(): LiveDependencies;
  /** Compute derived indexes and NPC changes without mutating the room. */
  stage(next: PublishedLayout): LayoutInstall;
  /** Release deferred baselines after rollback or after all commit notifications. */
  resume?(): void;
}

export interface LiveLayouts {
  /** Public correlation only. Never use the durable registration token here. */
  readonly publicationStoreId?: string;
  readonly draftStoreId?: string;
  readonly active: PublishedLayout;
  readonly drafts: Pick<LayoutRepository, "mode" | "plans" | "draft" | "save" | "history" | "restore">;
  readonly state: "ready" | "publishing" | "recovering";
  readonly paused: boolean;
  /** Admission and deployment readiness have different fallback semantics. */
  readonly admitting: boolean;
  readonly ready: boolean;
  beginDrain(): Promise<void>;
  releaseAfterDrain(): Promise<void>;
  /** Register before admitting anyone. The room must start on active. */
  register(room: LiveOffice): () => void;
  publish(action: PublishLayout): Promise<PublishResult>;
  /** Periodic or explicit retry after a lost transaction response. */
  recover(): Promise<void>;
}

export class PublicationBusy extends Error {
  constructor() { super("A layout publication is in progress"); }
}

export class LayoutAlreadyActive extends Error {
  constructor(readonly revision: number) { super("This layout is already live"); }
}

interface Handoff {
  action: PublishLayout;
  next: PublishedLayout;
  events: EventDestinations;
  /** An acknowledged commit can only finish installing, never roll back. */
  committed?: PublicationReceipt;
  installs: Map<LiveOffice, LayoutInstall>;
}

/** Layouts have already passed the bounded JSON decoder. Every adapter gets
 * the same read-only graph. Derived indexes must live outside the snapshot. */
function snapshot(layout: PublishedLayout): PublishedLayout {
  function freeze(value: unknown) {
    if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  const copy = structuredClone(layout);
  freeze(copy);
  return copy;
}

/** Single realtime writer. The edit transaction and movement barrier have
 * deliberately different lifetimes. Waiting for SQL, validating a draft or
 * replaying a receipt must not stall the office. */
export class LiveLayoutService implements LiveLayouts {
  readonly draftStoreId = randomUUID();
  private readonly rooms = new Set<LiveOffice>();
  private writing?: Promise<PublishResult>;
  private draining = false;
  private retry?: ReturnType<typeof setTimeout>;
  private delay = 1_000;
  private handoff?: Handoff;
  private repairing?: Promise<PublishResult | null>;

  constructor(
    private readonly repository: LayoutRepository,
    private current: PublishedLayout,
    private readonly arrivals: ArrivalService,
    private readonly holdEvents: () => EventDestinations,
    private readonly calls: Pick<CallService, "roomDestinations">,
    private readonly report: (category: "layout-notification" | "layout-recovery") => void | Promise<void>,
    readonly publicationStoreId?: string,
  ) {
    this.current = snapshot(current);
  }

  get active() { return this.current; }
  get drafts(): LiveLayouts["drafts"] { return this.repository; }
  get paused() { return !!this.handoff; }
  get admitting() { return !this.draining && this.repository.accepting; }
  get ready() { return this.admitting && !this.paused && this.repository.mode !== "degraded"; }
  get state(): LiveLayouts["state"] {
    return this.writing ? "publishing" : this.paused ? "recovering" : "ready";
  }

  register(room: LiveOffice) {
    if (!this.admitting) throw new LayoutStorageError();
    if (this.rooms.has(room)) throw new Error("Office already registered");
    // A new room may appear after the last preflight. It starts empty and its
    // join path observes the same pause as every existing room.
    if (this.handoff) {
      const live = room.dependencies();
      if (live.people.length || live.meetings.length || live.games.length || live.boards.length) {
        throw new PublicationBusy();
      }
      this.handoff.installs.set(room, room.stage(this.handoff.next));
    }
    this.rooms.add(room);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      if (this.rooms.delete(room)) this.handoff?.installs.delete(room);
    };
  }

  async publish(input: PublishLayout): Promise<PublishResult> {
    if (!this.admitting) throw new LayoutStorageError();
    if (this.writing || this.repairing) throw new PublicationBusy();
    const { id, expectedActiveRevision, expectedDraftRevision, operationId } = input;
    const action = { id, expectedActiveRevision, expectedDraftRevision, operationId };
    this.cancelRetry();
    this.writing = this.attempt(action);
    try { return await this.writing; }
    finally {
      this.writing = undefined;
      this.scheduleRecovery();
    }
  }

  private async attempt(action: PublishLayout): Promise<PublishResult> {
    // A retry may finish the original publish. A new request still goes
    // through the normal compare-and-set after reconciliation.
    if (this.handoff) await this.repair();
    let result: PublishResult;
    try {
      result = await this.repository.publish(action, next => this.prepare(action, next));
    } catch (error) {
      if (this.handoff && error instanceof LayoutStorageError && error.uncertain) {
        const committed = await this.repair();
        if (committed) return committed;
        throw new LayoutStorageError(false, error.reason);
      }
      this.release();
      throw error;
    }
    if (result.applied) this.adopt(result.receipt);
    return result;
  }

  /** Shut the gate before the first await. An in-flight receipt read may
   * finish a previous install but it cannot reopen admission or start a write. */
  async beginDrain() {
    this.draining = true;
    this.repository.stopWrites();
    this.cancelRetry();
    await Promise.allSettled([this.writing, this.repairing]);
  }

  /** Called only after independent confirmation of transport and HTTP drain. */
  async releaseAfterDrain() {
    if (!this.draining || this.rooms.size || this.handoff || this.writing || this.repairing) {
      throw new LayoutStorageError();
    }
    await this.repository.releaseProcess();
  }

  private prepare(action: PublishLayout, candidate: PublishedLayout) {
    if (this.current.revision !== action.expectedActiveRevision) throw new LayoutStorageError();
    // The repository has already checked replay, both revisions and the
    // candidate. An identical save needs no history entry or movement barrier.
    if (isDeepStrictEqual(candidate.building, this.current.building)) {
      throw new LayoutAlreadyActive(this.current.revision);
    }
    const next = snapshot(candidate);
    const installs = new Map<LiveOffice, LayoutInstall>();
    const events = this.holdEvents();
    this.handoff = { action, next, installs, events };
    const points = liveDependencies(
      this.current.building, next.building, Array.from(this.rooms, room => room.dependencies()),
      events.names, this.arrivals, this.calls.roomDestinations(),
    );
    for (const room of this.rooms) installs.set(room, room.stage(next));
    return points;
  }

  private release(announce = false) {
    const pending = this.handoff;
    if (!pending) return;
    pending.events.release();
    this.handoff = undefined;
    this.delay = 1_000;
    this.cancelRetry();
    if (announce) {
      for (const install of pending.installs.values()) {
        try { install.notify()?.catch(() => this.diagnose("layout-notification")); }
        catch { this.diagnose("layout-notification"); }
      }
    }
    // A pending WELCOME is the baseline. Send it only after notifying clients
    // who already had a baseline, including when a failed install is repaired.
    for (const room of this.rooms) {
      try { room.resume?.(); }
      catch { this.diagnose("layout-notification"); }
    }
  }

  private diagnose(category: "layout-notification" | "layout-recovery") {
    // Do not let a failing log sink affect room delivery or storage decisions.
    try { this.report(category)?.catch(() => {}); } catch { /* best effort */ }
  }

  private adopt(receipt: PublicationReceipt) {
    const pending = this.handoff;
    if (!pending) throw new LayoutStorageError(true);
    pending.committed = { ...receipt };
    // If an adapter violates its assignment-only contract, keep the barrier.
    // A later repair can repeat idempotent assignments without a second send.
    try {
      for (const install of pending.installs.values()) install.apply();
    } catch {
      this.diagnose("layout-recovery");
      throw new LayoutStorageError(true);
    }
    this.current = pending.next;
    this.release(true);
  }

  private cancelRetry() {
    clearTimeout(this.retry);
    this.retry = undefined;
  }

  private scheduleRecovery() {
    if (this.retry || !this.admitting || !this.handoff || this.writing || this.repairing) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      // reconcile() diagnoses failures. Timer retries only read the receipt
      // and active snapshot or finish an already acknowledged assignment.
      void this.recover().catch(() => {});
    }, this.delay);
    this.retry.unref();
    this.delay = Math.min(30_000, this.delay * 2);
  }

  async recover() {
    if (!this.admitting || this.writing || !this.handoff) return;
    this.cancelRetry();
    try { await this.repair(); }
    finally { this.scheduleRecovery(); }
  }

  private repair(): Promise<PublishResult | null> {
    if (!this.repairing) {
      this.repairing = this.reconcile().finally(() => { this.repairing = undefined; });
    }
    return this.repairing;
  }

  private async reconcile(): Promise<PublishResult | null> {
    const pending = this.handoff;
    if (!pending) return null;
    if (pending.committed) {
      this.adopt(pending.committed);
      return { receipt: pending.committed, applied: true };
    }
    try {
      const { receipt, active } = await this.repository.reconcile(pending.action);
      if (!receipt && isDeepStrictEqual(active, this.current)) {
        this.release();
        return null;
      }
      if (receipt && isDeepStrictEqual(receipt, { ...pending.action, revision: pending.next.revision }) &&
          isDeepStrictEqual(active, pending.next)) {
        this.adopt(receipt);
        return { receipt, applied: true };
      }
    } catch {
      // A failed read does not prove whether the database committed. Keep
      // geometry changes paused, including new joins, until an ordered read.
    }
    this.diagnose("layout-recovery");
    throw new LayoutStorageError(true);
  }
}
