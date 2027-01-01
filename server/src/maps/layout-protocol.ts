import { LIVE_LAYOUT_VERSION, WINDOW_WEAVE_TABLE, type Building } from "@pixeloffice/shared";

/** Draft-only offices also serve the legacy client. Only the server's
 * startup binding can require the live protocol, never a join option. */
export function acceptsLayoutClient(publicationStoreId: string | undefined, options: unknown): boolean {
  if (publicationStoreId === undefined) return true;
  return !!options && typeof options === "object" && !Array.isArray(options) &&
    Object.hasOwn(options, "liveLayoutVersion") &&
    (options as { liveLayoutVersion?: unknown }).liveLayoutVersion === LIVE_LAYOUT_VERSION;
}

/** Older office clients reject unknown furniture kinds. Give them the same
 * solid footprint as a plain table. Studio always reads the full document. */
export function activeGeometry(building: Building, windowWeave: boolean): Building {
  if (windowWeave || !building.floors.some(f => f.furniture.some(item => item.kind === WINDOW_WEAVE_TABLE.kind))) {
    return building;
  }
  return {
    ...building,
    floors: building.floors.map(floor => ({
      ...floor,
      furniture: floor.furniture.map(item => item.kind === WINDOW_WEAVE_TABLE.kind ? { ...item, kind: "table" } : item),
    })),
  };
}
