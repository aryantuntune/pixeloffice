import type { BuildingJSON } from "./layout-model";

/** A draft revision belongs to one plan. A publication revision orders the
 * entire office, including switches between plans. Zero means a new draft. */
export interface LayoutDraft {
  building: BuildingJSON;
  draftRevision: number;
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
  storageMode: LayoutStorageMode;
  publicationEnabled: boolean;
}

export interface SaveLayoutDraft {
  building: BuildingJSON;
  expectedDraftRevision: number;
}

export interface RestoreLayout {
  id: string;
  revision: number;
  expectedDraftRevision: number;
}
