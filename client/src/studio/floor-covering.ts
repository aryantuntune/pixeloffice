import type { Furniture, FurnitureKind } from "@pixeloffice/shared";

/** Catalog identity prevents stacking two floor coverings, even on a draft
 * whose imported collision flag disagrees with its catalog. */
export function isCoveringKind(kind: FurnitureKind | undefined): boolean {
  return kind === "rug" || kind === "door-mat";
}

/** Only actual, explicitly walkable coverings get the occupancy exemption. */
export function isWalkableCovering(piece: Pick<Furniture, "kind" | "solid"> | undefined): boolean {
  return piece?.solid === false && isCoveringKind(piece.kind);
}
