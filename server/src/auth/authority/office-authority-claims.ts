import { isCompanyId } from "../company/identity";

// Canonical decimal bigint string: no coercion, overflow or leading zeros.
const MAX_REVISION = 9223372036854775807n;
export const authorityRevision = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= MAX_REVISION;

export const officeLoginId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

export interface OfficeSessionStamp {
  readonly officeRevision: string;
  readonly officeLoginId: string;
}

/** Both private server-minted claims are required on a stamped canonical
 * company subject. This validates shape, not IdP admission or durable access. */
export function officeSessionStamp(
  subject: unknown, revision: unknown, login: unknown,
): OfficeSessionStamp | null {
  if (typeof subject !== "string" || !isCompanyId(subject) ||
      !authorityRevision(revision) || !officeLoginId(login)) return null;
  return { officeRevision: revision, officeLoginId: login };
}
