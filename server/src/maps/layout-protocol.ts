import { LIVE_LAYOUT_VERSION } from "@pixeloffice/shared";

/** Draft-only offices also serve the legacy client. Only the server's
 * startup binding can require the live protocol, never a join option. */
export function acceptsLayoutClient(publicationStoreId: string | undefined, options: unknown): boolean {
  if (publicationStoreId === undefined) return true;
  return !!options && typeof options === "object" && !Array.isArray(options) &&
    Object.hasOwn(options, "liveLayoutVersion") &&
    (options as { liveLayoutVersion?: unknown }).liveLayoutVersion === LIVE_LAYOUT_VERSION;
}
