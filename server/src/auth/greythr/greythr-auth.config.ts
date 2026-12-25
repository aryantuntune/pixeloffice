// Reads the greytHR login env vars (GREYTHR_LOGIN_ENABLED / _CLIENT_URL /
// _SUBDOMAIN / _LOGIN_TIMEOUT_MS). Disabled unless GREYTHR_LOGIN_ENABLED=true.

const DEFAULT_CLIENT_URL = "http://localhost:3000";
const DEFAULT_TIMEOUT_MS = 120000;

/** The ESS proxy accepts one DNS label, not a host, URL, or company display name. */
export function greytHrTenant(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 253) return undefined;
  const label = value.trim();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) return undefined;
  return label.toLowerCase();
}

export interface GreytHrLoginConfig {
  /** Base URL of the greytHR ESS client service. */
  baseUrl: string;
  /** Administrator-configured tenant label. An empty value keeps access unavailable. */
  subdomain: string;
  /** Per-request timeout in ms. */
  timeoutMs: number;
}

/** Returns the config, or null when greytHR login is not enabled. */
export function buildGreytHrLoginConfig(
  env: NodeJS.ProcessEnv = process.env,
): GreytHrLoginConfig | null {
  if (env.GREYTHR_LOGIN_ENABLED !== "true") return null;

  const baseUrl = (env.GREYTHR_CLIENT_URL?.trim() || DEFAULT_CLIENT_URL).replace(/\/+$/, "");
  const subdomain = greytHrTenant(env.GREYTHR_SUBDOMAIN) ?? "";
  const timeoutMs = Number(env.GREYTHR_LOGIN_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

  return { baseUrl, subdomain, timeoutMs };
}
