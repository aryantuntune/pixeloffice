import { randomUUID } from "node:crypto";
import {
  BuildingParseError, FloorNavigation, isLayoutId, parseBuilding, parseBuildingDraft, usesLayoutMetadata, type BuildingJSON, type LayoutConflictCode, type LayoutDraft,
  type LayoutPlanInfo, type LayoutPublication, type LayoutStorageMode, type PublicationReceipt,
  type PublishedLayout, type PublishLayout, type TilePos,
} from "@pixeloffice/shared";
import { LayoutStorageError, type LayoutStore, type LayoutTransaction } from "./layout-store";
import type { Database } from "../persistence/database";
import { sameStrictLayoutDatabase } from "./postgres-layout-store";

export class LayoutConflict extends Error {
  constructor(readonly code: LayoutConflictCode, readonly currentRevision: number) { super(code); }
}

export class LayoutRequestError extends Error {
  constructor(readonly code: "INVALID_REQUEST" | "NOT_FOUND" | "PUBLICATION_DISABLED" |
    "UPGRADE_REQUIRED" | "OCCUPIED" | "MULTIPLE_PROCESSES", readonly floorId?: string) { super(code); }
}

/** An incompatible stored format is known before any write. Use the existing
 * upgrade response, never an uncertain-commit error or a lossy projection. */
export class LayoutCompatibilityError extends LayoutRequestError {
  constructor() { super("UPGRADE_REQUIRED"); }
}

/** A known unreadable publication is distinct from a connection failure. */
export class UnreadablePublishedLayout extends LayoutStorageError {}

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

const strict = { rejectUnknownFields: true } as const;

function storedBuilding(raw: unknown, playable = false): BuildingJSON {
  try {
    return playable ? parseBuilding(raw, strict) : parseBuildingDraft(raw, strict);
  } catch (error) {
    if (error instanceof BuildingParseError &&
        error.errors.some(e => e.code === "UNSUPPORTED_FIELD" || e.code === "BAD_VERSION")) {
      throw new LayoutCompatibilityError();
    }
    throw error;
  }
}

function checked(published: PublishedLayout | null): PublishedLayout {
  if (!published || !published.building || typeof published.building !== "object" || Array.isArray(published.building)) {
    throw new UnreadablePublishedLayout();
  }
  let building: BuildingJSON;
  try { building = storedBuilding(published.building, true); }
  catch (error) {
    if (error instanceof BuildingParseError) throw new UnreadablePublishedLayout();
    throw error;
  }
  if (published.id !== building.id || published.name !== building.name) throw new UnreadablePublishedLayout();
  return { ...published, building };
}

function checkedDraft(stored: LayoutDraft, id: string, playable = false): LayoutDraft {
  const building = storedBuilding(stored.building, playable);
  if (building.id !== id) throw new LayoutStorageError();
  return { building, draftRevision: stored.draftRevision };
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
  const prior = await tx.draftForUpdate(id);
  const actual = prior?.draftRevision ?? 0;
  if (actual !== expected) throw new LayoutConflict("DRAFT_CONFLICT", actual);
  return prior;
}

async function stage(
  tx: LayoutTransaction, id: string, expected: number, proposed: () => BuildingJSON, restoring = false,
): Promise<LayoutDraft> {
  if (!await tx.activeRevision()) throw new LayoutStorageError();
  const prior = await expectDraft(tx, id, expected);
  // A matching counter does not authorize dropping fields this server cannot
  // understand. Inspect the exact locked record even for an explicit restore.
  const previous = prior && checkedDraft(prior, id).building;
  const building = proposed();
  if (building.id !== id) throw new LayoutStorageError();
  if (previous && !restoring && building.schemaVersion === undefined && usesLayoutMetadata(previous)) {
    throw new LayoutRequestError("UPGRADE_REQUIRED");
  }
  const draft = { building, draftRevision: expected + 1 };
  await tx.putDraft(draft);
  return structuredClone(draft);
}

// This is a one-time internal *current local registration* claim, not
// a durable sole-owner receipt. Keep the exact UUID in this module/its
// private query closure; never return it in a caller-visible object.
interface LocalRegistration {
  readonly store: LayoutStore;
  readonly token: string;
  readonly accepting: () => boolean;
  claimed: boolean;
}
const localRegistrations = new WeakMap<VersionedLayouts, LocalRegistration>();
export interface LayoutRegistrationClaim {
  locallyOwned(): boolean;
  readSole(db: { query(sql: string, values?: readonly unknown[]): Promise<{ rows: unknown[] }> }): Promise<boolean>;
}

/** Only an active concrete layout coordinator on the exact original strict
 * Database can supply a claim. One per registration, even across bindings.
 * Its registration lifetime/drain remains the layout coordinator's own. */
export function claimLayoutRegistration(
  owner: VersionedLayouts, database: Database, schema: string,
): LayoutRegistrationClaim | null {
  const local = localRegistrations.get(owner);
  if (!local || local.claimed || !local.accepting() || !sameStrictLayoutDatabase(local.store, database) ||
      !/^[a-z_][a-z0-9_]{0,62}$/.test(schema) || schema.startsWith("pg_") || schema === "public" || schema === "information_schema") return null;
  local.claimed = true;
  // The verifier on the same bound RO transaction attests and locks this
  // exact qualified relation BEFORE calling readSole. No other process UUID
  // leaves SQL. A false result means "not sole", not a missing-token claim.
  const table = '"' + schema + '".office_layout_processes';
  return Object.freeze({
    locallyOwned: local.accepting,
    async readSole(db: Parameters<LayoutRegistrationClaim["readSole"]>[0]) {
      if (!local.accepting()) throw new LayoutStorageError();
      const result: unknown = await db.query(
        `SELECT count(*) = 1 AND COALESCE(bool_and(token = $1::pg_catalog.uuid), false) AS sole
          FROM (SELECT token FROM ONLY ${table} LIMIT 2) AS bounded_registry`, [local.token],
      );
      if (!result || typeof result !== "object" || !("command" in result) || result.command !== "SELECT" ||
          !("rows" in result) || !Array.isArray(result.rows) || result.rows.length !== 1) throw new LayoutStorageError();
      const row = result.rows[0];
      if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== 1 ||
          !Object.hasOwn(row, "sole") || typeof row.sole !== "boolean" || !local.accepting()) throw new LayoutStorageError();
      return row.sole;
    },
  });
}

export class VersionedLayouts implements LayoutRepository {
  readonly mode: LayoutStorageMode;
  private readonly token = randomUUID();
  private status: "new" | "active" | "stopping" | "lost" | "stopped" = "new";
  private opening?: Promise<PublishedLayout>;

  constructor(private readonly store: LayoutStore, degraded = false) {
    if (degraded && store.kind !== "memory") throw new LayoutStorageError();
    this.mode = degraded ? "degraded" : store.kind;
    localRegistrations.set(this, {
      store, token: this.token, accepting: () => this.status === "active", claimed: false,
    });
  }

  get accepting() { return this.status === "active"; }

  private requireActive() {
    if (!this.accepting) throw new LayoutStorageError();
  }

  async initialize(seed: BuildingJSON): Promise<PublishedLayout> {
    if (this.accepting) return checked(await this.store.active());
    if (this.status !== "new") throw new LayoutStorageError();
    if (!this.opening) {
      const building = parseBuilding(seed, strict);
      this.opening = this.store.transaction(async tx => {
        const existing = await tx.active();
        let initial: PublishedLayout;
        if (existing) initial = checked(existing);
        else {
          // A missing pointer with existing records is not an empty installation.
          if (!await tx.empty()) throw new UnreadablePublishedLayout();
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
    return stored && checkedDraft(stored, id);
  }

  async save(raw: unknown, expectedDraftRevision: number) {
    this.requireActive();
    revision(expectedDraftRevision, 0);
    // The shape-safe clone is captured before awaiting any storage locks.
    // Unfinished geometry is editable. Only publish requires playability.
    const building = parseBuildingDraft(raw, strict);
    return this.store.transaction(tx => {
      this.requireActive();
      return stage(tx, building.id, expectedDraftRevision, () => building);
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
      return stage(tx, id, expectedDraftRevision, () => {
        const source = checked(saved);
        if (source.id !== id || source.revision !== publication) throw new LayoutStorageError();
        return source.building;
      }, true);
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
      if (!draft) throw new LayoutStorageError();
      const building = checkedDraft(draft, action.id, true).building;
      // A new publication can supersede only a current, understood active
      // document. Receipt replay above does not inspect unrelated geometry.
      if (checked(await tx.active()).revision !== current) throw new LayoutStorageError();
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
