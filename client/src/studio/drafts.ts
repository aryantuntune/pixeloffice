import {
  entryFloor, isLayoutId, isLayoutStoreId, parseBuildingDraft,
  type BuildingJSON, type StudioDraft, type StudioActive, type LayoutOverview, type LayoutPlanInfo, type LayoutPublication,
  type RestoreLayout, type SaveLayoutDraft,
} from "@pixeloffice/shared";
import { StudioDocument } from "./document";

/** A new plan, a file and a live snapshot are never authorized by a list row. */
export type StudioOverview = LayoutOverview & { storeId: string };
export interface DraftStore {
  /** Standalone storage has no room admission to compare. */
  owns?(storeId: string): boolean;
  active(signal: AbortSignal): Promise<StudioActive>;
  overview(signal: AbortSignal): Promise<StudioOverview>;
  draft(id: string, storeId: string, signal: AbortSignal): Promise<StudioDraft>;
  history(id: string, storeId: string, signal: AbortSignal): Promise<LayoutPublication[]>;
  save(data: SaveLayoutDraft & { storeId: string }, signal: AbortSignal): Promise<StudioDraft>;
  restore(data: RestoreLayout & { storeId: string }, signal: AbortSignal): Promise<StudioDraft>;
}

export type DraftOrigin = "live" | "file" | "new" | "draft";
export type DraftCopy = { id: string; name: string };

export function revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const invalidReply = "Cannot verify the server response. Export a copy before reloading the draft.";

export function checkedDraft(value: StudioDraft, id: string, storeId: string, expected?: number): StudioDocument {
  if (!isLayoutStoreId(storeId) || value?.storeId !== storeId || !revision(value.draftRevision) || value.building?.id !== id ||
    (expected !== undefined && value.draftRevision !== expected)) throw new Error(invalidReply);
  return new StudioDocument(value.building);
}

/** The draft endpoint returns the latest revision. A read for inspection
 * must still match the catalogue entry the manager chose. */
export async function readListedDraft(
  store: DraftStore, listed: LayoutPlanInfo, storeId: string, signal: AbortSignal,
): Promise<BuildingJSON> {
  const { id, name, draftRevision } = listed;
  const changed = "This draft has changed. Refresh the list before inspecting it.";
  if (!isLayoutStoreId(storeId) || !isLayoutId(id) || !revision(draftRevision) || store.owns?.(storeId) === false) {
    throw new Error(invalidReply);
  }
  signal.throwIfAborted();
  const saved = await store.draft(id, storeId, signal);
  signal.throwIfAborted();
  if (store.owns?.(storeId) === false) throw new Error(differentStore);
  if (saved?.storeId === storeId && saved.building?.id === id && revision(saved.draftRevision) &&
      saved.draftRevision !== draftRevision) throw new Error(changed);
  const { plan } = checkedDraft(saved, id, storeId, draftRevision);
  if (plan.name !== name) throw new Error(changed);
  return plan;
}

/** Use the versioned schema at the persistence boundary. This records the
 * effective legacy entrance without mutating the local file or repairing a grid. */
export function forStorage(plan: BuildingJSON, copy?: DraftCopy): BuildingJSON {
  const result = { ...plan };
  if (copy) {
    if (!isLayoutId(copy.id) || copy.id === plan.id) throw new Error("Choose a new plan ID.");
    result.id = copy.id;
    result.name = copy.name;
  }
  if (result.schemaVersion === undefined) {
    result.entryFloorId ??= entryFloor(plan)?.id;
    result.schemaVersion = 1;
  }
  return parseBuildingDraft(result);
}

export interface DraftSource {
  doc: StudioDocument;
  origin: DraftOrigin;
  base?: { id: string; storeId: string; draftRevision: number };
  activeRevision?: number;
}

function sourceOf(doc: StudioDocument, saved: StudioDraft): DraftSource {
  const { storeId, draftRevision } = saved;
  return { doc, origin: "draft", base: { id: saved.building.id, storeId, draftRevision } };
}

const differentStore = "Draft storage changed. Open a fresh draft or save a copy.";

/** One editor's authority to replace one exact draft. No networking from a
 * scene or the canvas. A listing never advances the working copy's revision. */
export class DraftSession {
  private current?: DraftSource;
  private task?: AbortController;

  constructor(private readonly store: DraftStore) {}

  get source() { return this.current; }
  get busy() { return !!this.task; }

  get retained(): boolean {
    const id = this.current?.base?.storeId;
    return !!id && this.store.owns?.(id) === false;
  }

  private requireCurrent(): void {
    if (this.retained) throw new Error("This copy belongs to your previous office. Export it or open your current office.");
  }

  private checkActive(snapshot: StudioActive): DraftSource {
    if (!revision(snapshot?.revision)) throw new Error(invalidReply);
    const doc = checkedDraft(snapshot, snapshot.id, snapshot.storeId);
    if (this.store.owns?.(snapshot.storeId) === false) throw new Error("The office changed. Keep this copy and try again.");
    return { ...sourceOf(doc, snapshot), origin: "live", activeRevision: snapshot.revision };
  }

  live(snapshot: StudioActive): StudioDocument {
    const source = this.checkActive(snapshot);
    this.cancel();
    this.current = source;
    return source.doc;
  }

  /** Replace only the previous-office copy the user explicitly chose to leave. */
  reopen() {
    const before = this.current;
    const plan = before?.doc.plan;
    if (!before || !this.retained) throw new Error("The office changed. Reopen Drafts.");
    return this.run(signal => this.store.active(signal), snapshot => {
      if (this.current !== before || before.doc.plan !== plan) throw new Error("Your plan changed. Review your edits first.");
      this.current = this.checkActive(snapshot);
      return "Opened the current office.";
    });
  }

  local(doc: StudioDocument, origin: "new" | "file"): void {
    this.cancel();
    this.current = { doc, origin };
  }

  cancel() {
    this.task?.abort();
    this.task = undefined;
  }

  private async run<T>(work: (signal: AbortSignal) => Promise<T>, accept: (value: T) => string): Promise<string | null> {
    if (this.task) throw new Error("Wait for the current request to finish.");
    const op = this.task = new AbortController();
    try {
      const reply = await work(op.signal);
      return op.signal.aborted ? null : accept(reply);
    } catch (error) {
      if (op.signal.aborted) return null;
      throw error;
    } finally {
      if (this.task === op) this.task = undefined;
    }
  }

  open(id: string, storeId: string) {
    if (!isLayoutStoreId(storeId)) throw new Error(differentStore);
    const before = this.current?.doc.plan;
    return this.run(signal => this.store.draft(id, storeId, signal), saved => {
      if (this.current?.doc.plan !== before) throw new Error("Your plan changed. Open the draft again to replace it.");
      const doc = checkedDraft(saved, id, storeId);
      this.current = sourceOf(doc, saved);
      return "Opened draft " + saved.draftRevision + ".";
    });
  }

  save(storeId: string, copy?: DraftCopy) {
    this.requireCurrent();
    const source = this.current;
    if (!source) throw new Error("Open a plan first.");
    if (source.doc.collision) throw new Error("Review the collision grid before saving. You can still export JSON.");
    const snapshot = source.doc.plan;
    if (!isLayoutStoreId(storeId) || (!copy && source.base &&
      (storeId !== source.base.storeId || source.base.id !== snapshot.id))) throw new Error(differentStore);
    const building = forStorage(snapshot, copy);
    const expectedDraftRevision = copy ? 0 : source.base?.draftRevision ?? 0;
    return this.run(signal => this.store.save({ building, expectedDraftRevision, storeId }, signal), saved => {
      const doc = checkedDraft(saved, building.id, storeId, expectedDraftRevision + 1);
      if (doc.export() !== JSON.stringify(building)) throw new Error(invalidReply);
      const { draftRevision } = saved;
      if (copy) {
        if (source.doc.plan !== snapshot) return "Copy saved. Your newer edits are still in the original.";
        this.current = sourceOf(doc, saved);
        return "Saved and opened a new copy.";
      }
      source.doc.markSaved(snapshot);
      this.current = sourceOf(source.doc, saved);
      return "Saved draft " + draftRevision + (source.doc.dirty ? ". You have newer unsaved edits." : ".");
    });
  }

  restore(publication: LayoutPublication, storeId: string) {
    this.requireCurrent();
    const source = this.current;
    const expectedDraftRevision = source?.base?.draftRevision;
    if (!source || !expectedDraftRevision || publication.id !== source.doc.plan.id || !revision(publication.revision)) {
      throw new Error("Open the saved draft before restoring its history.");
    }
    const before = source.doc.plan;
    if (!isLayoutStoreId(storeId) || storeId !== source.base?.storeId || before.id !== source.base?.id) {
      throw new Error(differentStore);
    }
    const data = { id: before.id, storeId, revision: publication.revision, expectedDraftRevision };
    return this.run(signal => this.store.restore(data, signal), saved => {
      const doc = checkedDraft(saved, before.id, storeId, expectedDraftRevision + 1);
      if (source.doc.plan !== before) {
        throw new Error("Restored on the server. Your newer edits are here. Export or save a copy before reloading.");
      }
      this.current = sourceOf(doc, saved);
      return "Version " + data.revision + " restored as draft " + saved.draftRevision + ". The live office is unchanged.";
    });
  }
}
