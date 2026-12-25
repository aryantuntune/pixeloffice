// Unwired enterprise-only storage preparation. No migration, environment
// switch, login route, provider, timer, or independent database pool.
import { Database, enterpriseAuthorityCheckout } from "../../persistence/database";
import { OfficeAuthorityUnavailable } from "./office-authority.repository";
import { bindAuthorityStorage, type AuthorityBindingOptions, type BoundOfficeAuthorityStorage } from "./bound-authority-storage.internal";
export type { AuthorityBindingOptions, BoundOfficeAuthorityStorage } from "./bound-authority-storage.internal";

/** The actual already selected strict Database owns the sole client pool.
 * A legacy Database or structural test object is not a certified source. */
export async function prepareBoundOfficeAuthorityStorage(database: Database, options: AuthorityBindingOptions): Promise<BoundOfficeAuthorityStorage> {
  const checkout = enterpriseAuthorityCheckout(database);
  if (!checkout) throw new OfficeAuthorityUnavailable();
  return bindAuthorityStorage(checkout, options, {}, database);
}
