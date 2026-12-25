import { randomUUID } from "node:crypto";
import {
  FloorNavigation, isLayoutId, parseBuilding, parseBuildingDraft, usesLayoutMetadata, type BuildingJSON, type LayoutConflictCode, type LayoutDraft,
  type LayoutPlanInfo, type LayoutPublication, type LayoutStorageMode, type PublicationReceipt,
  type PublishedLayout, type PublishLayout, type TilePos,
} from "@pixeloffice/shared";
import { LayoutStorageError, type LayoutStore, type LayoutTransaction } from "./layout-store";

export class LayoutConflict extends Error {
  constructor(readonly code: LayoutConflictCode, readonly currentRevision: number) { super(code); }
}

export class LayoutRequestError extends Error {
  constructor(readonly code: "INVALID_REQUEST" | "NOT_FOUND" | "PUBLICATION_DISABLED" |
    "UPGRADE_REQUIRED" | "OCCUPIED" | "MULTIPLE_PROCESSES", readonly floorId?: string) { super(code); }
}

export interface PublishResult {
  receipt: PublicationReceipt;
  /** A replay has a receipt but must never cause a second live handoff. */
  applied: boolean;
}

export interface Reconciliation {
  receipt: PublicationReceipt | null;
  active: PublishedLayout;
}

export interface OccupiedPoint extends TilePos { floorId: string }

/** The caller synchronously gates all rooms and returns their current and
 * reserved positions. It holds that guard through commit and live adoption.
 * No asynchronous work may acquire a guard after the transaction returns. */
export type PreparePublication = (candidate: PublishedLayout) => readonly OccupiedPoint[];

function verifyOccupied(building: BuildingJSON, points: readonly OccupiedPoint[]) {
  if (!Array.isArray(points)) throw new LayoutRequestError("INVALID_REQUEST");
  const navigation = new Map<string, FloorNavigation>();
  for (const { floorId, x, y } of points) {
    let nav = navigation.get(floorId);
    if (!nav) {
      const floor = building.floors.find(f => f.id === floorId);
      if (!floor) throw new LayoutRequestError("OCCUPIED", floorId);
      nav = new FloorNavigation(floor);
      navigation.set(floorId, nav);
    }
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !nav.canStand(x, y)) {
      throw new LayoutRequestError("OCCUPIED", floorId);
    }
  }
}

export interface LayoutRepository {
  readonly mode: LayoutStorageMode;
  readonly accepting: boolean;
  stopWrites(): void;
  releaseProcess(): Promise<void>;
  initialize(seed: BuildingJSON): Promise<PublishedLayout>;
  plans(): Promise<LayoutPlanInfo[]>;
  draft(id: string): Promise<LayoutDraft | null>;
  save(raw: unknown, expectedDraftRevision: number): Promise<LayoutDraft>;
  history(id: string): Promise<LayoutPublication[]>;
  restore(id: string, revision: number, expectedDraftRevision: number): Promise<LayoutDraft>;
  publish(action: PublishLayout, prepare: PreparePublication): Promise<PublishResult>;
  reconcile(action: PublishLayout): Promise<Reconciliation>;
}

function revision(n: number, min = 1): void {
  if (!Number.isSafeInteger(n) || n < min || n >= Number.MAX_SAFE_INTEGER) {
    throw new LayoutRequestError("INVALID_REQUEST");
  }
}

function request(input: PublishLayout): PublishLayout {
  const { id, expectedDraftRevision, expectedActiveRevision, operationId } = input;
  revision(expectedActiveRevision);
  revision(expectedDraftRevision);
  if (!isLayoutId(id) ||
      typeof operationId !== "string" || !/^[a-zA-Z0-9_-]{8,96}$/.test(operationId)) {
    throw new LayoutRequestError("INVALID_REQUEST");
  }
  return { id, expectedDraftRevision, expectedActiveRevision, operationId };
}

function checked(published: PublishedLayout | null): PublishedLayout {
  if (!published || published.id !== published.building.id || published.name !== published.building.name) {
    throw new LayoutStorageError();
  }
  return { ...published, building: parseBuilding(published.building) };
}

async function previous(tx: LayoutTransaction, action: PublishLayout) {
  const prior = await tx.receipt(action.operationId);
  if (!prior) return null;
  if (prior.id !== action.id || prior.expectedActiveRevision !== action.expectedActiveRevision ||
      prior.expectedDraftRevision !== action.expectedDraftRevision) {
    throw new LayoutConflict("OPERATION_CONFLICT", prior.revision);
  }
  return { ...prior };
}

async function expectDraft(tx: LayoutTransaction, id: string, expected: number) {
  const prior = await tx.draft(id);
  const actual = prior?.draftRevision ?? 0;
  if (actual !== expected) throw new LayoutConflict("DRAFT_CONFLICT", actual);
  return prior;
}

async function stage(
  tx: LayoutTransaction, building: BuildingJSON, expected: number, restoring = false,
): Promise<LayoutDraft> {
  if (!await tx.activeRevision()) throw new LayoutStorageError();
  const current = await tx.draftRevision(building.id);
  if (current !== expected) throw new LayoutConflict("DRAFT_CONFLICT", current);
  if (current && !restoring && building.schemaVersion === undefined) {
    // Only a legacy write needs this second read. A deliberate restore uses
    // the entire immutable publication, including its original schema.
    const previous = await tx.draft(building.id);
    if (!previous) throw new LayoutStorageError();
    if (usesLayoutMetadata(previous.building)) throw new LayoutRequestError("UPGRADE_REQUIRED");
  }
  const draft = { building, draftRevision: expected + 1 };
  await tx.putDraft(draft);
  return structuredClone(draft);
}

export class VersionedLayouts implements LayoutRepository {
  readonly mode: LayoutStorageMode;
  private readonly token = randomUUID();
  private status: "new" | "active" | "stopping" | "lost" | "stopped" = "new";
  private opening?: Promise<PublishedLayout>;

  constructor(private readonly store: LayoutStore, degraded = false) {
    if (degraded && store.kind !== "memory") throw new LayoutStorageError();
    this.mode = degraded ? "degraded" : store.kind;
  }

  get accepting() { return this.status === "active"; }

  private requireActive() {
    if (!this.accepting) throw new LayoutStorageError();
  }

  async initialize(seed: BuildingJSON): Promise<PublishedLayout> {
    if (this.accepting) return checked(await this.store.active());
    if (this.status !== "new") throw new LayoutStorageError();
    if (!this.opening) {
      const building = parseBuilding(seed);
      this.opening = this.store.transaction(async tx => {
        const existing = await tx.active();
        let initial: PublishedLayout;
        if (existing) initial = checked(existing);
        else {
          // A missing pointer with existing records is not an empty installation.
          if (!await tx.empty()) throw new LayoutStorageError();
          initial = { id: building.id, name: building.name, draftRevision: 1, revision: 1, building };
          await tx.putDraft({ building, draftRevision: 1 });
          await tx.append(initial);
        }
        await tx.registerProcess(this.token);
        return initial;
      }).then(initial => {
        // Only a confirmed COMMIT permits serving this snapshot. An uncertain
        // registration may have committed. Never attempt automatic removal.
        this.status = "active";
        return initial;
      }).catch(error => {
        this.status = "lost";
        throw error;
      }).finally(() => { this.opening = undefined; });
    }
    return structuredClone(await this.opening);
  }

  stopWrites() {
    if (this.status === "active") this.status = "stopping";
  }

  async releaseProcess() {
    if (this.status === "stopped") return;
    if (this.status !== "stopping") throw new LayoutStorageError();
    await this.store.transaction(async tx => {
      if (!await tx.removeProcess(this.token)) throw new LayoutStorageError();
    });
    this.status = "stopped";
  }

  async plans() {
    const plans = await this.store.plans();
    return plans.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }

  async draft(id: string) {
    const stored = await this.store.draft(id);
    return stored && { draftRevision: stored.draftRevision, building: parseBuildingDraft(stored.building) };
  }

  async save(raw: unknown, expectedDraftRevision: number) {
    this.requireActive();
    revision(expectedDraftRevision, 0);
    // The shape-safe clone is captured before awaiting any storage locks.
    // Unfinished geometry is editable. Only publish requires playability.
    const building = parseBuildingDraft(raw);
    return this.store.transaction(tx => {
      this.requireActive();
      return stage(tx, building, expectedDraftRevision);
    });
  }

  async history(id: string) {
    const history = await this.store.history(id);
    if (!history) throw new LayoutRequestError("NOT_FOUND");
    return history;
  }

  async restore(id: string, publication: number, expectedDraftRevision: number) {
    this.requireActive();
    revision(publication);
    revision(expectedDraftRevision);
    return this.store.transaction(async tx => {
      this.requireActive();
      const saved = await tx.publication(id, publication);
      if (!saved) throw new LayoutRequestError("NOT_FOUND");
      return stage(tx, checked(saved).building, expectedDraftRevision, true);
    });
  }

  async publish(input: PublishLayout, prepare: PreparePublication): Promise<PublishResult> {
    if (this.mode === "degraded") throw new LayoutRequestError("PUBLICATION_DISABLED");
    this.requireActive();
    const action = request(input);
    return this.store.transaction(async tx => {
      // Check the operation first, even if subsequent drafts/publishes exist.
      const receipt = await previous(tx, action);
      if (receipt) return { receipt, applied: false };
      // Check ownership inside the same serialized transaction as preflight
      // and commit. A read-only receipt replay above needs no exclusive owner.
      const authority = await tx.processAuthority(this.token);
      if (authority === "missing") {
        this.status = "lost";
        throw new LayoutStorageError();
      }
      if (authority !== "sole") throw new LayoutRequestError("MULTIPLE_PROCESSES");
      this.requireActive();
      const current = await tx.activeRevision();
      if (current !== action.expectedActiveRevision) throw new LayoutConflict("ACTIVE_CONFLICT", current);
      const draft = await expectDraft(tx, action.id, action.expectedDraftRevision);
      if (!draft || draft.building.id !== action.id) throw new LayoutStorageError();
      const building = parseBuilding(draft.building);
      const next: PublishedLayout = {
        id: building.id, name: building.name, draftRevision: draft.draftRevision,
        revision: current + 1, building,
      };
      const record = { ...action, revision: next.revision };
      this.requireActive();
      verifyOccupied(building, prepare(structuredClone(next)));
      await tx.append(next, record);
      return { receipt: { ...record }, applied: true };
    });
  }

  async reconcile(input: PublishLayout): Promise<Reconciliation> {
    // A fallback cannot establish what the original database committed.
    if (this.mode === "degraded") throw new LayoutRequestError("PUBLICATION_DISABLED");
    const action = request(input);
    // This must queue behind the uncertain transaction, even on a new client.
    return this.store.transaction(async tx => ({
      receipt: await previous(tx, action), active: checked(await tx.active()),
    }), { readOnly: true });
  }
}
