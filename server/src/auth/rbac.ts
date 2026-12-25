import { isCompanyId } from "./company/identity";
import type { Role } from "./jwt.service";
import type { OAuthIdentity, OAuthProviderId } from "./oauth-provider";

const ROLE_RANK: Record<Role, number> = { member: 0, admin: 1, superadmin: 2 };

/** Same verified-role hierarchy for the room capability and HTTP guards. */
export function hasRole(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

/** Resolve only after the provider and the office have admitted the account. */
export interface RolePolicy {
  oauth(provider: OAuthProviderId, identity: OAuthIdentity): { role: Role; accountIdEligible: boolean };
  greytHr(email: string, manager: boolean): Role;
  company(id: string): Role;
}

type Setting = "OFFICE_OWNER_IDS" | "OFFICE_ADMIN_IDS";

function subjectKey(value: string): boolean {
  if (isCompanyId(value)) return true;
  const colon = value.indexOf(":");
  const provider = value.slice(0, colon);
  const subject = value.slice(colon + 1);
  return colon > 0 && (provider === "google" || provider === "microsoft") &&
    subject.length > 0 && subject.length <= 255 && !/[^!-~]|[,*?]/.test(subject);
}

function parseIds(name: Setting, raw: string | undefined, warn: (message: string) => void): Set<string> {
  if (!raw?.trim()) return new Set();
  const ids = raw.split(",").map(value => value.trim());
  if (!ids.every(subjectKey)) {
    warn(`[PixelOffice] Invalid ${name}. No grants from this setting.`);
    return new Set();
  }
  return new Set(ids);
}

/** The private sets are per deployment. Neither the environment nor the
 * returned policy exposes a live membership list to another configuration. */
export function createRolePolicy(
  env: NodeJS.ProcessEnv, warn: (message: string) => void = console.warn,
): RolePolicy {
  const owners = parseIds("OFFICE_OWNER_IDS", env.OFFICE_OWNER_IDS, warn);
  const admins = parseIds("OFFICE_ADMIN_IDS", env.OFFICE_ADMIN_IDS, warn);
  const emails = new Set((env.ADMIN_EMAILS ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
  const configuredEmail = (email: string) => emails.has(email.trim().toLowerCase());

  const policy: RolePolicy = {
    oauth(provider, identity) {
      const key = provider + ":" + identity.subject;
      const accountIdEligible = identity.grantProvider === provider && subjectKey(key);
      let role: Role = "member";
      if (accountIdEligible && owners.has(key)) role = "superadmin";
      else if (accountIdEligible && admins.has(key)) role = "admin";
      else if (provider === "google" && identity.grantProvider === "google" && configuredEmail(identity.email)) {
        role = "admin";
      }
      return { role, accountIdEligible };
    },
    company(id) {
      if (!isCompanyId(id)) return "member";
      return owners.has(id) ? "superadmin" : admins.has(id) ? "admin" : "member";
    },
    greytHr(email, manager) {
      return manager || configuredEmail(email) ? "admin" : "member";
    },
  };
  return Object.freeze(policy);
}
