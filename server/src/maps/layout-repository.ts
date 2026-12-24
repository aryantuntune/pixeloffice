import {
  parseBuilding, parseBuildingDraft, type BuildingJSON, type LayoutConflictCode, type LayoutDraft,
  type LayoutPlanInfo, type LayoutPublication, type LayoutStorageMode, type PublicationReceipt,
  type PublishedLayout, type PublishLayout,
} from "@pixeloffice/shared";
import { LayoutStorageError, type LayoutStore, type LayoutTransaction } from "./layout-store";

export class LayoutConflict extends Error {
  constructor(readonly code: LayoutConflictCode, readonly currentRevision: number) { super(code); }
}

export class LayoutRequestError extends Error {
  constructor(readonly code: "INVALID_REQUEST" | "NOT_FOUND" | "PUBLICATION_DISABLED") { super(code); }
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

/** The caller acquires its live-room guard in prepare, keeps it through the
 * commit and owns the handoff. No event or room reference belongs in storage. */
export type PreparePublication = (candidate: PublishedLayout) => void | Promise<void>;

export interface LayoutRepository {
  readonly mode: LayoutStorageMode;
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
  if (typeof id !== "string" || !id.trim() || id.length > 120 ||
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

async function stage(tx: LayoutTransaction, building: BuildingJSON, expected: number): Promise<LayoutDraft> {
  const current = await tx.draftRevision(building.id);
  if (current !== expected) throw new LayoutConflict("DRAFT_CONFLICT", current);
  const draft = { building, draftRevision: expected + 1 };
  await tx.putDraft(draft);
  return structuredClone(draft);
}

export class VersionedLayouts implements LayoutRepository {
  readonly mode: LayoutStorageMode;

  constructor(private readonly store: LayoutStore, degraded = false) {
    if (degraded && store.kind !== "memory") throw new LayoutStorageError();
    this.mode = degraded ? "degraded" : store.kind;
  }

  async initialize(seed: BuildingJSON): Promise<PublishedLayout> {
    return this.store.transaction(async tx => {
      const existing = await tx.active();
      if (existing) return checked(existing);
      // A missing pointer with existing records is not an empty installation.
      if (!await tx.empty()) throw new LayoutStorageError();
      const building = parseBuilding(seed);
      const first = { id: building.id, name: building.name, draftRevision: 1, revision: 1, building };
      await tx.putDraft({ building, draftRevision: 1 });
      await tx.append(first);
      return structuredClone(first);
    });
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
    revision(expectedDraftRevision, 0);
    // The shape-safe clone is captured before awaiting any storage locks.
    // Unfinished geometry is editable. Only publish requires playability.
    const building = parseBuildingDraft(raw);
    return this.store.transaction(tx => stage(tx, building, expectedDraftRevision));
  }

  async history(id: string) {
    return this.store.history(id);
  }

  async restore(id: string, publication: number, expectedDraftRevision: number) {
    revision(publication);
    revision(expectedDraftRevision);
    return this.store.transaction(async tx => {
      const saved = await tx.publication(id, publication);
      if (!saved) throw new LayoutRequestError("NOT_FOUND");
      return stage(tx, checked(saved).building, expectedDraftRevision);
    });
  }

  async publish(input: PublishLayout, prepare: PreparePublication): Promise<PublishResult> {
    if (this.mode === "degraded") throw new LayoutRequestError("PUBLICATION_DISABLED");
    const action = request(input);
    return this.store.transaction(async tx => {
      // Check the operation first, even if subsequent drafts/publishes exist.
      const receipt = await previous(tx, action);
      if (receipt) return { receipt, applied: false };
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
      await prepare(structuredClone(next));
      await tx.append(next, record);
      return { receipt: { ...record }, applied: true };
    });
  }

  async reconcile(input: PublishLayout): Promise<Reconciliation> {
    const action = request(input);
    // This must queue behind the uncertain transaction, even on a new client.
    return this.store.transaction(async tx => ({
      receipt: await previous(tx, action), active: checked(await tx.active()),
    }));
  }
}
