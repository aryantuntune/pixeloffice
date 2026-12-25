import {
  entryFloor, isLayoutId, parseBuildingDraft,
  type BuildingJSON, type LayoutDraft, type LayoutOverview, type LayoutPublication,
  type RestoreLayout, type SaveLayoutDraft,
} from "@pixeloffice/shared";
import { StudioDocument } from "./document";

/** A new plan, a file and a live snapshot are never authorized by a list row. */
export interface DraftStore {
  overview(signal: AbortSignal): Promise<LayoutOverview>;
  draft(id: string, signal: AbortSignal): Promise<LayoutDraft>;
  history(id: string, signal: AbortSignal): Promise<LayoutPublication[]>;
  save(data: SaveLayoutDraft, signal: AbortSignal): Promise<LayoutDraft>;
  restore(data: RestoreLayout, signal: AbortSignal): Promise<LayoutDraft>;
}

export type DraftOrigin = "live" | "file" | "new" | "draft";
export type DraftCopy = { id: string; name: string };

export function revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const invalidReply = "Cannot verify the server response. Export a copy before reloading the draft.";

function checkedDraft(value: LayoutDraft, id: string, expected?: number): StudioDocument {
  if (!revision(value?.draftRevision) || value.building?.id !== id ||
    (expected !== undefined && value.draftRevision !== expected)) throw new Error(invalidReply);
  return new StudioDocument(value.building);
}

/** Use the versioned schema at the persistence boundary. This records the
 * effective legacy entrance without mutating the local file or repairing a grid. */
function forStorage(plan: BuildingJSON, copy?: DraftCopy): BuildingJSON {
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
  draftRevision?: number;
}

/** One editor's authority to replace one exact draft. No networking from a
 * scene or the canvas. A listing never advances the working copy's revision. */
export class DraftSession {
  private current?: DraftSource;
  private task?: AbortController;

  constructor(private readonly store: DraftStore) {}

  get source() { return this.current; }
  get busy() { return !!this.task; }

  local(doc: StudioDocument, origin: Exclude<DraftOrigin, "draft">): void {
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

  open(id: string) {
    const before = this.current?.doc.plan;
    return this.run(signal => this.store.draft(id, signal), saved => {
      if (this.current?.doc.plan !== before) throw new Error("Your plan changed. Open the draft again to replace it.");
      const doc = checkedDraft(saved, id);
      this.current = { doc, origin: "draft", draftRevision: saved.draftRevision };
      return "Opened draft " + saved.draftRevision + ".";
    });
  }

  save(copy?: DraftCopy) {
    const source = this.current;
    if (!source) throw new Error("Open a plan first.");
    if (source.doc.collision) throw new Error("Review the collision grid before saving. You can still export JSON.");
    const snapshot = source.doc.plan;
    const building = forStorage(snapshot, copy);
    const expectedDraftRevision = copy ? 0 : source.draftRevision ?? 0;
    return this.run(signal => this.store.save({ building, expectedDraftRevision }, signal), saved => {
      const doc = checkedDraft(saved, building.id, expectedDraftRevision + 1);
      if (doc.export() !== JSON.stringify(building)) throw new Error(invalidReply);
      const { draftRevision } = saved;
      if (copy) {
        if (source.doc.plan !== snapshot) return "Copy saved. Your newer edits are still in the original.";
        this.current = { doc, origin: "draft", draftRevision };
        return "Saved and opened a new copy.";
      }
      source.doc.markSaved(snapshot);
      this.current = { doc: source.doc, origin: "draft", draftRevision };
      return "Saved draft " + draftRevision + (source.doc.dirty ? ". You have newer unsaved edits." : ".");
    });
  }

  restore(publication: LayoutPublication) {
    const source = this.current;
    const expectedDraftRevision = source?.draftRevision;
    if (!source || !expectedDraftRevision || publication.id !== source.doc.plan.id || !revision(publication.revision)) {
      throw new Error("Open the saved draft before restoring its history.");
    }
    const before = source.doc.plan;
    const data = { id: before.id, revision: publication.revision, expectedDraftRevision };
    return this.run(signal => this.store.restore(data, signal), saved => {
      const doc = checkedDraft(saved, before.id, expectedDraftRevision + 1);
      if (source.doc.plan !== before) {
        throw new Error("Restored on the server. Your newer edits are here. Export or save a copy before reloading.");
      }
      this.current = { doc, origin: "draft", draftRevision: saved.draftRevision };
      return "Version " + data.revision + " restored as draft " + saved.draftRevision + ". The live office is unchanged.";
    });
  }
}
