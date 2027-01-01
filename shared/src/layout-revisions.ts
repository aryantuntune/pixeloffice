import type { BuildingJSON } from "./layout-model";
import { isLayoutId } from "./layout-codec";

/** A draft revision belongs to one plan. A publication revision orders the
 * entire office, including switches between plans. Zero means a new draft. */
export interface LayoutDraft {
  building: BuildingJSON;
  draftRevision: number;
}

/** Independent UUIDs identify the Studio store and each publish intent. */
function studioUuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

/** An editor can replace only the source document it actually received.
 * Bound to one office boot. A standalone draft router can also own a boot ID.
 * Never used for authentication or durable process ownership. */
export const isLayoutStoreId = studioUuid;

/** A publishing office may be temporarily unable to publish. Its routing
 * identity must still differ from an office that supports only drafts. */
export type StudioOffice = "draft" | "publishing";
export const STUDIO_OFFICE_HEADER = "X-PixelOffice-Studio";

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

/** Only a saved version can be published. An HTTP retry must carry all
 * five original fields, including its original store and operation. */
export interface StudioPublish extends PublishLayout {
  storeId: string;
}

export interface StudioPublication {
  storeId: string;
  receipt: PublicationReceipt;
  applied: boolean;
}

function positiveRevision(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER;
}

const publishFields = ["storeId", "operationId", "id", "expectedDraftRevision", "expectedActiveRevision"] as const;
export function isStudioPublish(input: unknown): input is StudioPublish {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== publishFields.length || !publishFields.every(k => Object.hasOwn(input, k))) return false;
  const { storeId, operationId, id, expectedDraftRevision, expectedActiveRevision } = input as Record<string, unknown>;
  return studioUuid(storeId) && studioUuid(operationId) && storeId !== operationId &&
    isLayoutId(id) && positiveRevision(expectedDraftRevision) && positiveRevision(expectedActiveRevision);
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
