// Private, unwired startup boundary. The returned lifecycle never carries a
// subject authority, database, proof, timer, release capability or token.
import { claimProcessOwnership, type BoundOfficeAuthorityStorage } from "./bound-authority-storage.internal";
import type { StrictOfficeRegistration } from "./strict-office-registration";
import type { OfficeProcessOwnership } from "./office-process-ownership.internal";
export type { OfficeProcessOwnership } from "./office-process-ownership.internal";

export function prepareOfficeProcessOwnership(binding: BoundOfficeAuthorityStorage,
  registration: StrictOfficeRegistration): OfficeProcessOwnership {
  return claimProcessOwnership(binding, registration);
}
