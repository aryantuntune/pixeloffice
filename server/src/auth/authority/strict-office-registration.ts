// Deliberately unwired: original exclusive-at-initialization receipt on the
// actual bound Database and exact never-exposed release, no room activation.
import type { BuildingJSON } from "@pixeloffice/shared";
import type { VersionedLayouts } from "../../maps/layout-repository";
import { claimStrictRegistration, type BoundOfficeAuthorityStorage } from "./bound-authority-storage.internal";
import type { StrictOfficeRegistration } from "./strict-office-registration.internal";
export type { StrictOfficeRegistration } from "./strict-office-registration.internal";

export function prepareStrictOfficeRegistration(bound: BoundOfficeAuthorityStorage, layouts: VersionedLayouts,
  seed: BuildingJSON): Promise<StrictOfficeRegistration> {
  return claimStrictRegistration(bound, layouts, seed);
}
