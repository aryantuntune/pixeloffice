import { openCompany, type CompanyLogin } from "./company";
import { DEPARTMENTS, type Department } from "@pixeloffice/shared";

export interface ProviderChoice {
  id: "google" | "microsoft";
  label: string;
}

export type SignInMethods =
  | { type: "hr"; subdomain?: string }
  | { type: "office"; guest: boolean; providers: ProviderChoice[]; company?: "company" | "email" | "unavailable" };

export interface SessionProfile {
  name: string;
  department: Department;
  /** Cleanup hint from the server-verified subject only; never a join option. */
  verifiedHrSession?: true;
}

export interface SignInSource {
  company?(signal: AbortSignal): Promise<CompanyLogin>;
  methods(signal: AbortSignal): Promise<SignInMethods>;
  account(token: string, signal: AbortSignal): Promise<SessionProfile | "expired">;
  logoutHr(token: string, signal: AbortSignal): Promise<void>;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function invalid(): never {
  throw new Error("Unavailable sign-in response");
}

/** Never infer guest access from an absent, unsupported or partial policy. */
export function parseMethods(input: unknown): SignInMethods {
  if (!object(input) || typeof input.authRequired !== "boolean" || !Array.isArray(input.providers) ||
      !object(input.greythr) || typeof input.greythr.enabled !== "boolean") invalid();
  const { enabled, subdomain } = input.greythr;
  if (subdomain !== undefined && (typeof subdomain !== "string" || subdomain.length > 253 ||
      /[\x00-\x1f\x7f]/.test(subdomain))) invalid();
  const providers: ProviderChoice[] = [];
  for (const entry of input.providers) {
    if (!object(entry) || typeof entry.label !== "string" || !entry.label.trim() ||
        (entry.id !== "google" && entry.id !== "microsoft") ||
        providers.some(p => p.id === entry.id)) invalid();
    providers.push({ id: entry.id, label: entry.id === "google" ? "Google" : "Microsoft" });
  }
  const { company } = input;
  if (company !== undefined) {
    if (!input.authRequired || enabled || !object(company) || typeof company.enabled !== "boolean") invalid();
    if (company.enabled && company.label !== "company" && company.label !== "email") invalid();
    return { type: "office", guest: false, providers,
      company: !company.enabled ? "unavailable" : company.label === "email" ? "email" : "company" };
  }
  return enabled ? { type: "hr", subdomain } : { type: "office", guest: !input.authRequired, providers };
}

export function parseAccount(input: unknown): SessionProfile {
  if (!object(input) || typeof input.sub !== "string" || !input.sub.trim() ||
      typeof input.email !== "string" || typeof input.name !== "string" ||
      !["member", "admin", "superadmin"].includes(input.role as string)) invalid();
  const name = input.name.trim() || input.email.trim();
  const department = input.department === undefined ? DEPARTMENTS[0] : input.department;
  if (!name || !DEPARTMENTS.includes(department as Department)) invalid();
  const profile: SessionProfile = { name, department: department as Department };
  if (input.sub.startsWith("greythr:") && input.sub.length > "greythr:".length)
    profile.verifiedHrSession = true;
  return profile;
}

export function signInSource(base: string, request: typeof fetch = fetch): SignInSource {
  const url = base + "/api/auth/";
  const options: RequestInit = { cache: "no-store", redirect: "error" };
  return {
    company: signal => openCompany(base, signal, request),
    async methods(signal) {
      const res = await request(url + "config", { ...options, signal });
      if (res.status !== 200) invalid();
      return parseMethods(await res.json());
    },
    async account(token, signal) {
      const headers = { Authorization: "Bearer " + token };
      const res = await request(url + "me", { ...options, headers, signal });
      if (res.status === 401) return "expired";
      if (res.status !== 200) invalid();
      return parseAccount(await res.json());
    },
    async logoutHr(token, signal) {
      const headers = { Authorization: "Bearer " + token };
      await request(url + "greythr/logout", { ...options, headers, method: "POST", signal });
    },
  };
}
