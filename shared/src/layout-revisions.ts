import type { BuildingJSON } from "./layout-model";

/** A draft revision belongs to one plan. A publication revision orders the
 * entire office, including switches between plans. Zero means a new draft. */
export interface LayoutDraft {
  building: BuildingJSON;
  draftRevision: number;
}

/** An editor can replace only the source document it actually received.
 * Identity is scoped to an HTTP router lifetime, never used for authentication. */
export function isLayoutStoreId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

export interface StudioDraft extends LayoutDraft {
  storeId: string;
}

export interface StudioActive extends PublishedLayout {
  storeId: string;
  storageMode: LayoutStorageMode;
}

export interface LayoutPlanInfo {
  id: string;
  name: string;
  draftRevision: number;
  publishedRevision: number | null;
}

export interface LayoutPublication {
  id: string;
  name: string;
  revision: number;
  draftRevision: number;
}

export interface PublishedLayout extends LayoutPublication {
  building: BuildingJSON;
}

export interface PublishLayout {
  id: string;
  expectedDraftRevision: number;
  expectedActiveRevision: number;
  operationId: string;
}

export interface PublicationReceipt extends PublishLayout {
  revision: number;
}

export type LayoutStorageMode = "memory" | "postgres" | "degraded";
export type LayoutConflictCode = "DRAFT_CONFLICT" | "ACTIVE_CONFLICT" | "OPERATION_CONFLICT";

/** Admin-only overview. Geometry is fetched separately per draft. */
export interface LayoutOverview {
  maps: Array<LayoutPlanInfo & { active: boolean }>;
  activeId: string;
  activeRevision: number;
  activeDraftRevision?: number;
  storeId?: string;
  storageMode: LayoutStorageMode;
  publicationEnabled: boolean;
}

export interface SaveLayoutDraft {
  storeId?: string;
  building: BuildingJSON;
  expectedDraftRevision: number;
}

export interface RestoreLayout {
  storeId?: string;
  id: string;
  revision: number;
  expectedDraftRevision: number;
}
