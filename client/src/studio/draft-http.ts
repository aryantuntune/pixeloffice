import {
  isLayoutId, isLayoutStoreId, STUDIO_OFFICE_HEADER, type StudioOffice, type StudioActive, type StudioDraft, type LayoutPublication,
  type RestoreLayout, type SaveLayoutDraft, type StudioPublication, type StudioPublish,
} from "@pixeloffice/shared";
import { revision, type DraftStore, type StudioOverview } from "./drafts";
import type { StudioRoom } from "./session";
import { PublicationRejected, type PublicationStore } from "./publication";

export class DraftRequestError extends Error {
  constructor(message: string, readonly recovery?: "conflict" | "uncertain") { super(message); }
}

function failure(status: number, reply: { code?: string; currentRevision?: number } | null, writing: boolean) {
  if (status === 401 || status === 403) {
    return new DraftRequestError("Draft access is unavailable. Export a copy before signing in again.");
  }
  if (status === 409) {
    if (reply?.code === "STORE_CHANGED") return new DraftRequestError(
      "Draft storage changed. Save a copy or open a fresh draft.", "conflict");
    if (reply?.code === "UPGRADE_REQUIRED") return new DraftRequestError("Export your changes and update Map Studio.");
    const current = revision(reply?.currentRevision) ? " Draft " + reply.currentRevision + " is on the server." : "";
    return new DraftRequestError("A different version is saved." + current + " Open it or save your work as a copy.", "conflict");
  }
  if (status === 404) return new DraftRequestError("This plan or version is no longer available. Refresh the list.");
  if (status === 400 || status === 413) return new DraftRequestError("Check the plan format and the 4 MiB size limit.");
  if (status === 429) return new DraftRequestError("Too many requests. Wait a moment and refresh the list.");
  return new DraftRequestError(writing
    ? "Save unconfirmed. Export a copy and check the latest draft before trying again."
    : "Cannot read the drafts right now. Try again or export your local copy.", writing ? "uncertain" : undefined);
}

function publicationFailure(status: number, body: { code?: string; error?: string } | null) {
  if (status === 401 || status === 403) {
    return new PublicationRejected("Publishing needs management access. Check your session and reopen Drafts.");
  }
  if (status === 409 && body && typeof body.error === "string" && body.error.length > 0 && body.error.length <= 240) {
    return new PublicationRejected(body.error);
  }
  if (status === 422) return new PublicationRejected("Fix the layout checks and save the draft again.");
  if ([400, 404, 409, 413].includes(status) || (status === 503 && body?.code === "PUBLICATION_DISABLED")) {
    return new PublicationRejected("Publication unavailable. Check the live office and reopen Drafts.");
  }
  // An upstream error, malformed success or timeout cannot disprove a commit.
  return new Error("Publication unconfirmed.");
}

export interface DraftAccessGuard {
  check(): void;
  denied(): void;
  beforeWrite(signal: AbortSignal): Promise<void>;
  lifetime(): AbortSignal;
  complete(lease: AbortSignal): void;
}

/** Session-bound requests. Never retry an ambiguous write behind the editor's back. */
export class HttpDraftStore implements DraftStore, PublicationStore {
  constructor(
    private readonly base: string,
    private readonly token: string | null,
    private readonly guard?: DraftAccessGuard,
    private readonly room?: Readonly<StudioRoom>,
  ) {}

  // Older draft-only welcomes have no boot ID. A positive draft-only
  // response can pin one to that admission, never to a later reconnect.
  private readonly discovered = new WeakMap<NonNullable<StudioRoom["current"]>, string>();

  private storeOf(admission = this.room?.current): string | undefined {
    if (!admission || (admission.storeId !== undefined && admission.draftStoreId !== undefined)) return;
    const id = admission.storeId ?? admission.draftStoreId ?? this.discovered.get(admission);
    return isLayoutStoreId(id) ? id : undefined;
  }

  owns(storeId: string): boolean {
    return !this.room || this.storeOf() === storeId;
  }

  private async request(
    path: string, signal: AbortSignal, method: "GET" | "PUT" | "POST" = "GET", data?: { storeId: string },
  ) {
    const writing = method !== "GET";
    const admission = this.room?.current;
    const mode: StudioOffice = admission?.storeId === undefined ? "draft" : "publishing";
    const bound = this.storeOf(admission);
    const discover = admission && admission.storeId === undefined && admission.draftStoreId === undefined &&
      !bound && !data && !writing && (path === "" || path === "/studio/active");
    const storeId = data ? data.storeId : bound;
    const checkRoom = () => {
      if (!this.room) return;
      if (!admission || this.room.current !== admission ||
          (!discover && (!bound || storeId !== bound)) || (path === "/publish" && mode !== "publishing")) {
        const message = "The office changed. Export your edits or reopen a draft from this office.";
        if (path === "/publish") throw new PublicationRejected(message);
        throw new DraftRequestError(message, "conflict");
      }
    };
    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = "Bearer " + this.token;
    if (writing) headers["Content-Type"] = "application/json";

    signal.throwIfAborted();
    checkRoom();
    try {
      this.guard?.check();
      if (writing) await this.guard?.beforeWrite(signal);
      // The awaited preflight creates a new microtask boundary. Recheck in
      // this exact continuation before capturing a lease or sending anything.
      signal.throwIfAborted();
      this.guard?.check();
    } catch {
      if (path === "/publish") throw new PublicationRejected("Publishing requires verified management access.");
      throw new DraftRequestError("Management access must be verified. No request was sent.");
    }
    signal.throwIfAborted();
    checkRoom();
    const params = new URLSearchParams();
    if (admission) params.set("office", mode);
    if (storeId && (admission || !writing)) params.set("storeId", storeId);
    const query = params.size ? (path.includes("?") ? "&" : "?") + params : "";
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), 15000);
    const lease = this.guard?.lifetime();
    const cancel = () => timer.abort();
    if (lease?.aborted) timer.abort();
    lease?.addEventListener("abort", cancel, { once: true });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const response = await fetch(this.base + "/api/maps" + path + query, {
        method, headers, body: writing ? JSON.stringify(data) : undefined,
        signal: timer.signal, cache: "no-store", ...(this.guard ? { redirect: "error" as const } : {}),
      });
      const body = await response.json().catch(() => null);
      signal.throwIfAborted();
      if (lease) this.guard?.complete(lease);
      // A late success after suspension can no longer install a draft or
      // settle a receipt. A dispatched write may already have committed.
      if (this.room?.current !== admission) {
        if (path === "/publish") throw new Error("Publication unconfirmed.");
        throw failure(0, null, writing);
      }
      if (response.status === 401 || response.status === 403) this.guard?.denied();
      if (!response.ok || !body) {
        if (path === "/publish") throw publicationFailure(response.status, body);
        throw failure(response.status, body, writing);
      }
      if (admission) {
        const current = this.storeOf(admission);
        if (response.headers.get(STUDIO_OFFICE_HEADER) !== mode || !isLayoutStoreId(body.storeId) ||
            (current !== undefined && body.storeId !== current) || (mode === "draft" && body.publicationEnabled === true)) {
          if (path === "/publish") throw new Error("Publication unconfirmed.");
          if (writing) throw failure(0, null, true);
          throw failure(409, { code: "STORE_CHANGED" }, false);
        }
        if (discover) this.discovered.set(admission, body.storeId);
      }
      return body;
    } catch (error) {
      if (signal.aborted || path === "/publish" || error instanceof DraftRequestError) throw error;
      throw failure(0, null, writing);
    } finally {
      signal.removeEventListener("abort", cancel);
      lease?.removeEventListener("abort", cancel);
      clearTimeout(timeout);
    }
  }

  active(signal: AbortSignal): Promise<StudioActive> {
    return this.request("/studio/active", signal);
  }

  async overview(signal: AbortSignal): Promise<StudioOverview> {
    const data: StudioOverview = await this.request("", signal);
    if (!isLayoutStoreId(data.storeId) || !revision(data.activeDraftRevision) || !Array.isArray(data.maps) || !isLayoutId(data.activeId) || !revision(data.activeRevision) ||
      !["memory", "postgres", "degraded"].includes(data.storageMode) || !data.maps.every(plan =>
        isLayoutId(plan?.id) && isLayoutId(plan.name) && revision(plan.draftRevision))) {
      throw failure(0, null, false);
    }
    return data;
  }

  draft(id: string, storeId: string, signal: AbortSignal): Promise<StudioDraft> {
    return this.request("/draft?id=" + encodeURIComponent(id), signal, "GET", { storeId });
  }

  async history(id: string, storeId: string, signal: AbortSignal): Promise<LayoutPublication[]> {
    const data = await this.request("/history?id=" + encodeURIComponent(id), signal, "GET", { storeId });
    const { history } = data;
    if (data.storeId !== storeId || data.id !== id || !Array.isArray(history) || !history.every(p =>
      p?.id === id && revision(p.revision) && revision(p.draftRevision) && isLayoutId(p.name))) {
      throw failure(0, null, false);
    }
    return history;
  }

  save(data: SaveLayoutDraft & { storeId: string }, signal: AbortSignal): Promise<StudioDraft> {
    return this.request("/draft", signal, "PUT", data);
  }

  publish(data: StudioPublish, signal: AbortSignal): Promise<StudioPublication> {
    return this.request("/publish", signal, "POST", data);
  }

  restore(data: RestoreLayout & { storeId: string }, signal: AbortSignal): Promise<StudioDraft> {
    return this.request("/restore", signal, "POST", data);
  }
}
