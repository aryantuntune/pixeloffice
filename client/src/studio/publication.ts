import {
  entryFloor, isStudioPublish, type BuildingJSON, type StudioPublication, type StudioPublish,
} from "@pixeloffice/shared";
import { checkedDraft, forStorage, revision, type DraftSession, type DraftSource, type DraftStore, type StudioOverview } from "./drafts";

export interface PublicationStore extends Pick<DraftStore, "active" | "draft"> {
  publish(input: StudioPublish, signal: AbortSignal): Promise<StudioPublication>;
}

export class PublicationRejected extends Error {}

function describe(plan: BuildingJSON) {
  const entrance = entryFloor(plan);
  if (!entrance) throw new Error("Check the entrance floor before publishing.");
  let desks = 0, rooms = 0;
  for (const floor of plan.floors) {
    desks += floor.desks.length;
    rooms += floor.areas.filter(area => area.type === "MEETING_ROOM").length;
  }
  return Object.freeze({
    id: plan.id, name: plan.name, floors: plan.floors.length, rooms, desks,
    entrance: entrance.name, entranceId: entrance.id,
    arrival: plan.arrivalPolicy === "reception-first" ? "Reception first" : "Desk first",
  });
}

/** Count each affected floor once, including reordering and removal. */
function floorChanges(before: BuildingJSON, after: BuildingJSON) {
  const previous = new Map(before.floors.map((floor, index) => [floor.id, { floor, index }]));
  const changes: string[] = [];
  if (before.id !== after.id) return ["This draft replaces the entire office."];
  after.floors.forEach((floor, index) => {
    const original = previous.get(floor.id);
    previous.delete(floor.id);
    if (original?.index === index && JSON.stringify(original.floor) === JSON.stringify(floor)) return;
    changes.push((original ? "Changed " : "Added ") + floor.name + " · " + floor.id);
  });
  for (const { floor } of previous.values()) changes.push("Removed " + floor.name + " · " + floor.id);
  return changes;
}

interface Decision {
  input: StudioPublish;
  live: ReturnType<typeof describe>;
  saved: ReturnType<typeof describe>;
  temporary: boolean;
  changes: readonly string[];
}

export interface PublicationReview extends Omit<Decision, "input"> {
  version: number;
  draft: number;
  retry: boolean;
}

interface Prepared {
  view: PublicationReview;
  decision: Decision;
  source: DraftSource;
  plan: BuildingJSON;
}

const changed = "The saved draft or live office changed. Reopen the draft and review it again.";
const uncertain = "Publication unconfirmed. Check the live version in Drafts before retrying the same request.";

function operationId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // A development LAN may offer getRandomValues but no secure-context UUID API.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (v, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + v.toString(16).padStart(2, "0")).join("");
}

function confirmed(reply: StudioPublication, input: StudioPublish) {
  const receipt = reply?.receipt;
  return reply?.storeId === input.storeId && typeof reply.applied === "boolean" &&
    receipt?.operationId === input.operationId && receipt.id === input.id &&
    receipt.expectedActiveRevision === input.expectedActiveRevision &&
    receipt.expectedDraftRevision === input.expectedDraftRevision &&
    revision(receipt.revision) && receipt.revision === input.expectedActiveRevision + 1;
}

/** One editor, one explicit decision at a time. Keep only the five submitted
 * fields and two small summaries after an interrupted write. Closing the
 * workspace or changing sessions never persists or replays a request. */
export class StudioPublisher {
  private prepared?: Prepared;
  private reading?: symbol;
  private pending?: Decision;
  private writing = false;

  constructor(
    private readonly store: PublicationStore,
    private readonly drafts: DraftSession,
    private readonly newId: () => string = operationId,
  ) {}

  get unconfirmed() { return !!this.pending; }

  dismissReview() {
    this.prepared = undefined;
    this.reading = undefined;
  }

  retryNotice(list: StudioOverview) {
    const original = this.pending?.input;
    if (!original || original.storeId !== list.storeId) return "Check the latest office before continuing.";
    if (original.id === list.activeId && list.activeDraftRevision === original.expectedDraftRevision) {
      return "The list shows this draft live as version " + list.activeRevision + ". Retry to confirm the original request.";
    }
    return "Check the live version first. Closing this panel does not undo a request.";
  }

  stopRetrying() {
    if (this.writing) return;
    this.dismissReview();
    this.pending = undefined;
  }

  /** The list can prevent a stale write. It can never grant authority to
   * publish a document the editor hasn't explicitly saved or opened. */
  availability(list: StudioOverview) {
    if (this.drafts.retained) return null;
    const source = this.drafts.source;
    if (list.publicationEnabled !== true || list.storageMode === "degraded") {
      return this.pending ? "Publishing is unavailable. Check the current office before continuing." : null;
    }
    if (this.writing || this.drafts.busy) return "Wait for the current request to finish.";
    if (!source?.base || source.doc.dirty) return "Save your edits before reviewing a publication.";
    const { id, storeId, draftRevision } = source.base;
    if (storeId !== list.storeId || id !== source.doc.plan.id) return "Open a draft from the current store.";
    if (this.pending) {
      const original = this.pending.input;
      return original.id === id && original.storeId === storeId && original.expectedDraftRevision === draftRevision
        ? "" : "The unconfirmed request belongs to a different draft. Check the live version first.";
    }
    if (list.activeId === id && list.activeDraftRevision === draftRevision) return "This draft is already live.";
    if (source.origin !== "draft" || list.maps.find(p => p.id === id)?.draftRevision !== draftRevision) return changed;
    if (source.doc.collision || source.doc.validate().length) return "Fix the layout checks before publishing.";
    return "";
  }

  async review(list: StudioOverview, signal: AbortSignal): Promise<PublicationReview> {
    signal.throwIfAborted();
    this.dismissReview();
    const reason = this.availability(list);
    if (reason !== "") throw new Error(reason ?? "Publishing is unavailable.");
    const token = this.reading = Symbol();
    const source = this.drafts.source!;
    const plan = source.doc.plan;
    const retry = this.pending;
    const decision = retry ?? await this.read(list, source, signal);
    signal.throwIfAborted();
    if (this.reading !== token || this.drafts.source !== source || source.doc.plan !== plan || this.pending !== retry || this.drafts.busy) {
      throw new Error(changed);
    }
    const { input, saved, live, temporary, changes } = decision;
    const view = Object.freeze({
      saved, live, temporary, changes, retry: !!retry,
      version: input.expectedActiveRevision, draft: input.expectedDraftRevision,
    });
    this.prepared = { decision, view, source, plan };
    return view;
  }

  private async read(list: StudioOverview, source: DraftSource, signal: AbortSignal): Promise<Decision> {
    const { id, storeId, draftRevision } = source.base!;
    const [draft, active] = await Promise.all([
      this.store.draft(id, storeId, signal), this.store.active(signal),
    ]);
    signal.throwIfAborted();
    if (active?.revision !== list.activeRevision || active.id !== list.activeId ||
        active.draftRevision !== list.activeDraftRevision || active.storageMode !== list.storageMode ||
        draft?.draftRevision !== draftRevision) throw new Error(changed);
    const saved = checkedDraft(draft, id, storeId, draftRevision);
    const live = checkedDraft(active, list.activeId, storeId);
    const contents = saved.export();
    // The first save of a legacy document adds explicit entrance metadata.
    if (contents !== source.doc.export() && contents !== JSON.stringify(forStorage(source.doc.plan))) {
      throw new Error(changed);
    }
    if (saved.collision || saved.validate().length || live.collision || live.validate().length) {
      throw new Error("Check both office layouts before publishing.");
    }
    if (contents === live.export()) throw new Error("This layout is already live.");
    const input = Object.freeze({
      id, storeId, expectedDraftRevision: draftRevision, expectedActiveRevision: active.revision,
      operationId: this.newId(),
    });
    if (!isStudioPublish(input)) throw new Error("Cannot verify the publication request. Reopen Drafts.");
    return {
      input, saved: describe(saved.plan), live: describe(live.plan), temporary: list.storageMode === "memory",
      changes: Object.freeze(floorChanges(live.plan, saved.plan)),
    };
  }

  async confirm(review: PublicationReview, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const offer = this.prepared;
    if (!offer || offer.view !== review || this.writing || this.drafts.busy || this.drafts.source !== offer.source ||
        offer.source.doc.plan !== offer.plan || offer.source.doc.dirty) throw new Error(changed);
    this.dismissReview();
    this.writing = true;
    this.pending = offer.decision;
    try {
      const { input } = offer.decision;
      const reply = await this.store.publish(input, signal);
      signal.throwIfAborted();
      if (!confirmed(reply, input)) throw new Error(uncertain);
      this.pending = undefined;
      return "Draft " + review.draft + " published as version " + reply.receipt.revision + "." +
        (reply.applied ? "" : " This request had already succeeded. Check the latest live version.");
    } catch (error) {
      // A retry can be refused before receipt lookup (e.g. an expired
      // session). It tells us nothing about the first request's outcome.
      if (!review.retry && !signal.aborted && error instanceof PublicationRejected) {
        this.pending = undefined;
        throw error;
      }
      throw new Error(uncertain);
    } finally {
      this.writing = false;
    }
  }
}
