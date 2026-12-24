import type { PublishedLayout, PublishLayout } from "@pixeloffice/shared";
import type { EventDestinations } from "../events/event.service";
import type { ArrivalService } from "./arrival.service";
import type { LayoutRepository, PublishResult } from "./layout-repository";
import { LayoutStorageError } from "./layout-store";
import { liveDependencies, type LiveDependencies } from "./live-dependencies";

export interface LayoutInstall {
  /** Synchronous, idempotent assignment of precomputed state. No I/O, sends,
   * callbacks or changes to human positions, membership or presence. */
  apply(): void;
  /** Runs once, after ALL participating rooms have adopted the revision. */
  notify(): void;
}

export interface LiveOffice {
  dependencies(): LiveDependencies;
  /** Compute derived indexes and NPC changes without mutating the room. */
  stage(next: PublishedLayout): LayoutInstall;
}

export interface LiveLayouts {
  readonly active: PublishedLayout;
  readonly drafts: Pick<LayoutRepository, "mode" | "plans" | "draft" | "save" | "history" | "restore">;
  readonly state: "ready" | "publishing" | "recovering";
  readonly paused: boolean;
  /** Register before admitting anyone. The room must start on active. */
  register(room: LiveOffice): () => void;
  publish(action: PublishLayout): Promise<PublishResult>;
  /** Periodic or explicit retry after a lost transaction response. */
  recover(): Promise<void>;
}

export class PublicationBusy extends Error {
  constructor() { super("A layout publication is in progress"); }
}

interface Handoff {
  action: PublishLayout;
  next: PublishedLayout;
  events: EventDestinations;
  installs: Map<LiveOffice, LayoutInstall>;
}

function samePublication(a: PublishedLayout, b: PublishedLayout) {
  return a.id === b.id && a.revision === b.revision && a.draftRevision === b.draftRevision;
}

/** Single realtime writer. The edit transaction and movement barrier have
 * deliberately different lifetimes. Waiting for SQL, validating a draft or
 * replaying a receipt must not stall the office. */
export class LiveLayoutService implements LiveLayouts {
  private readonly rooms = new Set<LiveOffice>();
  private writing = false;
  private handoff?: Handoff;
  private repairing?: Promise<PublishResult | null>;

  constructor(
    private readonly repository: LayoutRepository,
    private current: PublishedLayout,
    private readonly arrivals: ArrivalService,
    private readonly holdEvents: () => EventDestinations,
    private readonly report: (category: "layout-notification" | "layout-recovery") => void | Promise<void>,
  ) {}

  get active() { return this.current; }
  get drafts(): LiveLayouts["drafts"] { return this.repository; }
  get paused() { return !!this.handoff; }
  get state(): LiveLayouts["state"] {
    return this.writing ? "publishing" : this.paused ? "recovering" : "ready";
  }

  register(room: LiveOffice) {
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
    if (this.writing || this.repairing) throw new PublicationBusy();
    this.writing = true;
    const action = { ...input };
    try {
      // A retry of a lost response can finish the original operation. A new
      // request still goes through normal compare-and-set after reconciliation.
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
        // Failed validation, rollback or failure before COMMIT. Nothing staged
        // was installed, so resume with the last complete snapshot.
        this.release();
        throw error;
      }
      if (result.applied) this.adopt();
      return result;
    } finally {
      this.writing = false;
    }
  }

  private prepare(action: PublishLayout, next: PublishedLayout) {
    if (this.current.revision !== action.expectedActiveRevision) throw new LayoutStorageError();
    const installs = new Map<LiveOffice, LayoutInstall>();
    const events = this.holdEvents();
    this.handoff = { action, next, installs, events };
    const points = liveDependencies(
      this.current.building, next.building, Array.from(this.rooms, room => room.dependencies()),
      events.names, this.arrivals,
    );
    for (const room of this.rooms) installs.set(room, room.stage(next));
    return points;
  }

  private release() {
    this.handoff?.events.release();
    this.handoff = undefined;
  }

  private diagnose(category: "layout-notification" | "layout-recovery") {
    // Do not let a failing log sink affect room delivery or storage decisions.
    try { this.report(category)?.catch(() => {}); } catch { /* best effort */ }
  }

  private adopt() {
    const pending = this.handoff;
    if (!pending) throw new LayoutStorageError(true);
    // If an adapter violates its assignment-only contract, keep the barrier.
    // A later repair can repeat idempotent assignments without a second send.
    try {
      for (const install of pending.installs.values()) install.apply();
    } catch {
      this.diagnose("layout-recovery");
      throw new LayoutStorageError(true);
    }
    this.current = pending.next;
    this.release();
    for (const install of pending.installs.values()) {
      try { install.notify(); }
      catch { this.diagnose("layout-notification"); }
    }
  }

  async recover() {
    if (this.writing || !this.handoff) return;
    await this.repair();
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
    try {
      const { receipt, active } = await this.repository.reconcile(pending.action);
      if (!receipt && samePublication(active, this.current)) {
        this.release();
        return null;
      }
      if (receipt && receipt.revision === pending.next.revision && samePublication(active, pending.next)) {
        this.adopt();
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
