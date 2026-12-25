// Unwired point-in-time current-own-registration observation. Not a startup
// authority, process lease, original registration receipt or exclusive
// registration. No runtime caller, listener, provider or DB mutation.
import type { VersionedLayouts } from "../../maps/layout-repository";
import { claimObservedRegistration, type BoundOfficeAuthorityStorage } from "./bound-authority-storage.internal";
import type { ObservedOwnRegistration } from "./office-registration-observation.internal";
export type { ObservedOwnRegistration, RegistrationObservation } from "./office-registration-observation.internal";

/** Both actual object identities must match the same original strict
 * Database. Does not execute SQL until observe() is explicitly called.
 * A returned handle by itself is never evidence of a sole registration. */
export function prepareObservedOwnRegistration(
  bound: BoundOfficeAuthorityStorage, layouts: VersionedLayouts,
): ObservedOwnRegistration {
  return claimObservedRegistration(bound, layouts);
}
