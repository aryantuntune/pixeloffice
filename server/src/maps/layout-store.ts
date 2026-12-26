import type {
  LayoutDraft, LayoutPlanInfo, LayoutPublication, PublicationReceipt, PublishedLayout,
} from "@pixeloffice/shared";

/** Keep the latest publication of each plan and up to ten predecessors.
 * Receipts have no geometry or identity and survive history rotation. */
export const RETAIN_PUBLICATIONS = 11;

export interface LayoutReader {
  plans(): Promise<LayoutPlanInfo[]>;
  draft(id: string): Promise<LayoutDraft | null>;
  active(): Promise<PublishedLayout | null>;
  publication(id: string, revision: number): Promise<PublishedLayout | null>;
  /** Missing plan → null. An unpublished draft has an empty history. */
  history(id: string): Promise<LayoutPublication[] | null>;
}

/** Durable process registrations are independent of sessions, rooms and
 * connection pools. All checks and changes run under the layout write lock. */
export interface ProcessRegistry {
  registerProcess(token: string): Promise<void>;
  processAuthority(token: string): Promise<"sole" | "shared" | "missing">;
  removeProcess(token: string): Promise<boolean>;
  registeredProcesses(): Promise<string[]>;
}

export interface LayoutTransaction extends LayoutReader, ProcessRegistry {
  empty(): Promise<boolean>;
  activeRevision(): Promise<number>;
  /** One locked full row for the replacement CAS and compatibility check. */
  draftForUpdate(id: string): Promise<LayoutDraft | null>;
  receipt(operationId: string): Promise<PublicationReceipt | null>;
  putDraft(draft: LayoutDraft): Promise<void>;
  append(publication: PublishedLayout, receipt?: PublicationReceipt): Promise<void>;
}

/** Internal storage boundary. Records belong to the transaction. The public
 * repository validates inputs and returns independent copies to its callers. */
export interface LayoutStore extends LayoutReader {
  readonly kind: "memory" | "postgres";
  transaction<T>(work: (tx: LayoutTransaction) => Promise<T>, options?: { readOnly: boolean }): Promise<T>;
}

/** A client that lost a COMMIT acknowledgement must reconcile through a new
 * serialized transaction before allowing more layout-dependent actions. */
export class LayoutStorageError extends Error {
  constructor(readonly uncertain = false, readonly reason:
    "invalid" | "checkout" | "query" | "schema" | "timeout" | "disconnect" | "release" = "invalid") {
    super(uncertain ? "Layout commit requires reconciliation" : "Layout storage unavailable");
  }
}
