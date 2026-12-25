// One strict, shared policy for the enterprise startup preflight, application
// pool and maintenance commands. Do not give pg a connectionString in this
// mode: its parser can replace an explicit TLS object with URL options.
import { X509Certificate } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { checkServerIdentity, createSecureContext } from "node:tls";
import type { PoolConfig } from "pg";

type ConfigurationIssue = "uri" | "tls" | "environment" | "ca";
const guidance: Record<ConfigurationIssue, string> = {
  uri: "Enterprise mode requires a complete durable DATABASE_URL (PostgreSQL user, password, host and database).",
  tls: "Enterprise PostgreSQL requires verified TLS; set DATABASE_SSL=require or verify-full, or explicitly disable only for a literal loopback database. Remove contradictory or unsupported URL options.",
  environment: "Enterprise PostgreSQL rejects ambiguous PG driver environment settings, forced native driver, or disabled global TLS verification. Configure only DATABASE_URL, DATABASE_SSL and the optional trusted CA file.",
  ca: "Enterprise PostgreSQL DATABASE_SSL_CA_FILE must identify a readable PEM CA certificate bundle for the intended database.",
};

export class EnterpriseDatabaseConfigurationError extends Error {
  constructor(issue: ConfigurationIssue) { super(guidance[issue]); }
}

// Fixed operator-facing messages: do not propagate driver errors that can
// include connection coordinates, credentials, SQL or private row values.
export class EnterpriseStorageError extends Error {
  constructor(stage: "connection" | "migration" | "identity-schema" | "layout") {
    super({
      connection: "Enterprise PostgreSQL is unavailable. Verify the intended host, credentials, verified TLS and trusted CA; no temporary office was started.",
      migration: "Enterprise user schema bootstrap failed. Verify the database privileges and reviewed schema; no temporary office was started.",
      "identity-schema": "Enterprise identity storage is not ready. Run the documented user schema check and reviewed maintenance before admitting staff.",
      layout: "Enterprise layout storage is not ready. Verify migration, active layout and process registrations before admitting staff.",
    }[stage]);
  }
}

const LIMIT = 1024 * 1024;
// Nonempty ambient driver settings are refused rather than silently allowing
// credentials, server choice, session options or TLS identities from elsewhere.
const driverSettings = new Set([
  "PGHOST", "PGHOSTADDR", "PGPORT", "PGUSER", "PGPASSWORD", "PGPASSFILE", "PGDATABASE",
  "PGOPTIONS", "PGSERVICE", "PGSERVICEFILE", "PGAPPNAME", "PGCONNECT_TIMEOUT",
  "PGCLIENT_ENCODING", "PGBINARY", "PGREPLICATION", "PGSSL", "PGSSLCERT", "PGSSLKEY",
  "PGSSLROOTCERT", "PGSSLCRL", "PGSSLCRLDIR", "PGSSLCOMPRESSION", "PGSSLSNI",
  "PGGSSENCMODE", "PGTARGETSESSIONATTRS", "PGCHANNELBINDING",
]);

function isLoopback(host: string): boolean {
  // Explicit literal addresses only, not DNS names that might resolve remotely.
  return host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

function validHost(host: string): boolean {
  return !!isIP(host) || (host.length <= 253 && host.split(".").every(label =>
    /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label),
  ));
}

function mode(value: string, source: "url" | "env"): "verify" | "disable" {
  if (["require", "verify-full"].includes(value) ||
      (source === "env" && ["true", "1"].includes(value))) return "verify";
  if (value === "disable" || (source === "env" && ["false", "0"].includes(value))) return "disable";
  throw new EnterpriseDatabaseConfigurationError("tls");
}

function caBundle(path: string): string {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size < 1 || stat.size > LIMIT) throw Error();
    const pem = readFileSync(path, "utf8");
    if (Buffer.byteLength(pem) > LIMIT) throw Error();
    const pattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
    const certificates = pem.match(pattern);
    if (!certificates?.length || pem.replace(pattern, "").trim() ||
        certificates.some(cert => !new X509Certificate(cert).ca)) throw Error();
    createSecureContext({ ca: pem });
    return pem;
  } catch { throw new EnterpriseDatabaseConfigurationError("ca"); }
}

/** Returns explicit driver fields, never a URL that pg can reparse.
 * Verified remote TLS is the default; one explicit local loopback exception
 * exists for controlled development/test sidecars. A correctly configured
 * client still does not establish that the remote service is reachable. */
export function enterprisePostgresConfig(env: NodeJS.ProcessEnv): PoolConfig {
  if ([...driverSettings].some(name => !!env[name]?.trim()) ||
      env.NODE_TLS_REJECT_UNAUTHORIZED === "0" || !!env.NODE_PG_FORCE_NATIVE) {
    throw new EnterpriseDatabaseConfigurationError("environment");
  }
  let url: URL, host: string, user: string, password: string, database: string, port: number;
  try {
    const raw = env.DATABASE_URL?.trim();
    if (!raw || !/^postgres(?:ql)?:\/\//.test(raw) || /[\s#\\]/.test(raw)) throw Error();
    url = new URL(raw);
    host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
    port = url.port ? Number(url.port) : 5432;
    if (!validHost(host) || !user.trim() || !password.trim() || !database.trim() ||
        database.includes("/") || database.includes("\\") ||
        [user, password, database].some(value => /[\x00-\x1f\x7f]/.test(value)) ||
        !Number.isInteger(port) || port < 1 || port > 65535) throw Error();
  } catch { throw new EnterpriseDatabaseConfigurationError("uri"); }
  const modes: ("verify" | "disable")[] = [];
  const query = [...url.searchParams];
  if (query.length > 1 || query.some(([key]) => key !== "sslmode")) {
    throw new EnterpriseDatabaseConfigurationError("tls");
  }
  if (query.length) modes.push(mode(query[0][1], "url"));
  for (const value of [env.DATABASE_SSL, env.PGSSLMODE]) {
    if (value?.trim()) modes.push(mode(value.trim().toLowerCase(), "env"));
  }
  if (new Set(modes).size > 1) throw new EnterpriseDatabaseConfigurationError("tls");
  const localPlaintext = modes[0] === "disable";
  if (localPlaintext && (!isLoopback(host) || !!env.DATABASE_SSL_CA_FILE)) {
    throw new EnterpriseDatabaseConfigurationError("tls");
  }
  const ca = env.DATABASE_SSL_CA_FILE ? caBundle(env.DATABASE_SSL_CA_FILE) : undefined;
  return {
    host, port, user, password, database,
    ssl: localPlaintext ? false : {
      rejectUnauthorized: true, minVersion: "TLSv1.2",
      ...(ca ? { ca } : {}),
      // Bind validation to the chosen host even for literal IPs, for which
      // node-postgres deliberately omits the DNS SNI servername.
      checkServerIdentity: (_servername, cert) => checkServerIdentity(host, cert),
    },
    application_name: "pixeloffice",
    // Bound pool checkout, wire-response, statement and lock waits. The
    // existing layout/authority transactions keep their tighter local limits.
    connectionTimeoutMillis: 5000,
    query_timeout: 20000,
    statement_timeout: 15000,
    lock_timeout: 5000,
  };
}
