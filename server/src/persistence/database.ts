// ---------------------------------------------------------------------------
// PostgreSQL connection wrapper (Layer 4 — Persistence).
//
// A thin wrapper over a `pg` connection Pool. Activated ONLY when the
// DATABASE_URL env var is present; with no env config the office runs entirely
// in-memory (the zero-config path is sacred — see CLAUDE.md / plan Principle 4).
//
// Lifecycle: lazy connect (the Pool connects on first query), health() for the
// readiness probe, and graceful end() on shutdown. At startup the schema in
// db/init.sql is applied idempotently when AUTO_MIGRATE is enabled (default
// true whenever DATABASE_URL is set).
//
// Framework-independent: imports no Colyseus / Express. The only side effect is
// the database connection it owns.
// ---------------------------------------------------------------------------

import { diagnostic } from "../logging/logger";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { EnterpriseDatabaseConfigurationError, enterprisePostgresConfig } from "./enterprise-database-config";

const __dirname = dirname(fileURLToPath(import.meta.url));
const requirePg = createRequire(import.meta.url);

/** Absolute path to the bootstrap schema (server/db/init.sql). */
export const INIT_SQL_PATH = resolve(__dirname, "../../db/init.sql");

/** Shared with the explicit user-schema maintenance command. */
export const MIGRATION_LOCK_KEY = 0x7058_4f46;

export interface DatabaseConfig {
  /** Postgres connection string, e.g. postgres://user:pass@host:5432/pixeloffice */
  connectionString: string;
  /** Run db/init.sql at startup. Defaults to true when a connection string is set. */
  autoMigrate?: boolean;
  /**
   * SSL override. When omitted it is derived from the connection string's
   * `sslmode` and the DATABASE_SSL / PGSSLMODE env (see sslOption) in legacy
   * mode. Enterprise mode uses an explicit verified TLS pool configuration.
   */
  ssl?: boolean | { rejectUnauthorized: boolean };
}

/**
 * Resolve the pg `ssl` Pool option from an explicit override, the connection
 * string's `sslmode`, or the DATABASE_SSL / PGSSLMODE env. Returns an object to
 * spread into the Pool config (empty = no ssl key, i.e. plain TCP for local dev).
 *
 *   sslmode=disable        -> ssl: false
 *   sslmode=require        -> ssl: { rejectUnauthorized: true }
 *   sslmode=no-verify      -> ssl: { rejectUnauthorized: false }
 *   sslmode=verify-(ca|full) -> ssl: { rejectUnauthorized: true }
 *   DATABASE_SSL=true|1|require        -> ssl: { rejectUnauthorized: true }
 *   DATABASE_SSL=no-verify|insecure    -> ssl: { rejectUnauthorized: false }
 */
export function sslOption(
  connectionString: string,
  override?: boolean | { rejectUnauthorized: boolean },
  env: NodeJS.ProcessEnv = process.env,
): { ssl?: boolean | { rejectUnauthorized: boolean } } {
  if (override !== undefined) return { ssl: override };

  const mode = sslModeFromUrl(connectionString);
  if (mode === "disable") return { ssl: false };
  if (mode === "no-verify") return { ssl: { rejectUnauthorized: false } };
  if (mode) return { ssl: { rejectUnauthorized: true } }; // require / verify-*

  const envSsl = (env.DATABASE_SSL ?? env.PGSSLMODE ?? "").trim().toLowerCase();
  if (!envSsl) return {}; // no SSL configured -> plain TCP (local dev default)
  if (["false", "0", "no", "disable"].includes(envSsl)) return { ssl: false };
  if (["no-verify", "insecure", "allow", "prefer"].includes(envSsl)) {
    return { ssl: { rejectUnauthorized: false } };
  }
  return { ssl: { rejectUnauthorized: true } }; // true / 1 / require / verify-*
}

function sslModeFromUrl(connectionString: string): string | null {
  try {
    const value = new URL(connectionString).searchParams.get("sslmode");
    return value ? value.toLowerCase() : null;
  } catch {
    const m = /[?&]sslmode=([^&]+)/i.exec(connectionString);
    return m ? decodeURIComponent(m[1]).toLowerCase() : null;
  }
}

// Only a Database constructed through the existing strict enterprise pool
// path can mint this internal checkout capability. Do not authorize a
// structurally similar object or trust a caller-supplied profile flag.
const enterpriseCheckouts = new WeakMap<Database, () => Promise<PoolClient>>();
export function enterpriseAuthorityCheckout(database: Database): (() => Promise<PoolClient>) | null {
  return enterpriseCheckouts.get(database) ?? null;
}

/**
 * Owns a single pg Pool. Construct via `Database.fromEnv()` (returns null when
 * DATABASE_URL is absent in legacy/demo); enterprise requires durable storage.
 */
export class Database {
  private readonly pool: Pool;
  private readonly autoMigrate: boolean;
  private readonly enterprise: boolean;
  private readonly failedClients = new WeakSet<PoolClient>();
  private migrated = false;

  constructor(config: DatabaseConfig, env: NodeJS.ProcessEnv = process.env) {
    this.enterprise = env.OFFICE_DEPLOYMENT_PROFILE === "enterprise";
    if (this.enterprise) {
      // Validate before loading pg itself: its package evaluates the forced
      // native flag at import time, and can throw if pg-native is missing.
      // Also reject ambient process flags even when a caller supplies an
      // explicit environment object.
      if (config.ssl !== undefined) throw new Error("Enterprise PostgreSQL requires the documented TLS policy.");
      const strict = enterprisePostgresConfig({
        ...env, DATABASE_URL: config.connectionString,
        NODE_PG_FORCE_NATIVE: process.env.NODE_PG_FORCE_NATIVE || env.NODE_PG_FORCE_NATIVE,
        NODE_TLS_REJECT_UNAUTHORIZED: process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ? "0" : env.NODE_TLS_REJECT_UNAUTHORIZED,
      });
      try {
        const pg: typeof import("pg") = requirePg("pg");
        // The locked package exports its JavaScript client at this path.
        // Guard against a previously cached native driver, never silently
        // assume a helper's TLS object is the effective transport policy.
        if (pg.Client !== requirePg("pg/lib/client")) throw Error();
        this.pool = new pg.Pool(strict);
      } catch { throw new EnterpriseDatabaseConfigurationError("environment"); }
    } else {
      const pg: typeof import("pg") = requirePg("pg");
      this.pool = new pg.Pool({
        connectionString: config.connectionString,
        ...sslOption(config.connectionString, config.ssl, env),
      });
    }
    this.autoMigrate = config.autoMigrate ?? true;
    // A pool-level error handler prevents an idle client error from crashing
    // the process (plan: recover from service restarts / graceful degradation).
    this.pool.on("error", () => diagnostic("postgres.client_failed"));
    // pg-pool removes its idle error listener while a client is checked out.
    // Attach from the connect event, before the first acquire, so a transport
    // close during a migration/transaction cannot become an uncaught EventEmitter
    // error with raw driver detail. Query failures still propagate to callers.
    this.pool.on("connect", client => {
      client.on("error", () => { this.failedClients.add(client); });
    });
    if (this.enterprise) {
      const pool = this.pool;
      enterpriseCheckouts.set(this, () => pool.connect());
    }
  }

  /**
   * Build from env. Returns null when DATABASE_URL is unset outside enterprise.
   * AUTO_MIGRATE=false disables schema bootstrap.
   */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): Database | null {
    const connectionString = env.DATABASE_URL?.trim();
    if (!connectionString) {
      if (env.OFFICE_DEPLOYMENT_PROFILE === "enterprise") enterprisePostgresConfig(env);
      return null;
    }
    const autoMigrate = env.AUTO_MIGRATE ? env.AUTO_MIGRATE !== "false" : true;
    return new Database({ connectionString, autoMigrate }, env);
  }

  /** Run a parameterised query. */
  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    params: ReadonlyArray<unknown> = [],
  ): Promise<QueryResult<R>> {
    return this.pool.query<R>(text, params as unknown[]);
  }

  /** Check out a client for a transaction; caller MUST release it. */
  async connect(): Promise<PoolClient> {
    return this.pool.connect();
  }

  /**
   * Verify connectivity. Resolves true on a successful round-trip, false on any
   * failure so callers can fail closed or select the documented legacy fallback.
   * Runtime monitoring owns its bounded outage diagnostic instead of one log
   * per repeated health query.
   */
  async health(reportFailure = true): Promise<boolean> {
    try {
      // Bound an enterprise probe even if the TLS-connected backend
      // stalls without replying. pg-pool discards a client on query error.
      const probe = { text: "SELECT 1", query_timeout: 5000 };
      await this.pool.query(this.enterprise ? probe : "SELECT 1");
      return true;
    } catch {
      // The periodic readiness monitor reports its own bounded outage state;
      // startup and other ordinary callers retain this fixed diagnostic.
      if (reportFailure) diagnostic("postgres.health_failed");
      return false;
    }
  }

  /**
   * Bootstrap a fresh schema. Existing tables require explicit maintenance. Runs at most
   * once per process and only when autoMigrate is enabled. Throws on SQL error
   * so the factory can decide whether to fall back.
   */
  async migrate(): Promise<void> {
    if (!this.autoMigrate || this.migrated) return;
    const sql = await readFile(INIT_SQL_PATH, "utf8");
    // Serialize migrations across instances with a session advisory lock so two
    // booting replicas don't run concurrent CREATE TABLE/INDEX (which can raise
    // transient duplicate/"tuple concurrently updated" errors and wrongly demote
    // a replica to in-memory). Always release before returning the connection.
    const client = await this.pool.connect();
    let broken = false;
    const requireLive = () => {
      if (this.failedClients.has(client)) throw Error("PostgreSQL migration connection failed");
    };
    try {
      requireLive();
      await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      if (this.enterprise) {
        // A failed or timed-out operation may have acquired a session lock.
        // Do not queue another operation or recycle the uncertain client.
        // Destroying this exact connection releases its advisory lock.
        requireLive();
        await client.query(sql);
        requireLive();
        const { rows } = await client.query<{ pg_advisory_unlock: boolean }>(
          "SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY],
        );
        if (rows[0]?.pg_advisory_unlock !== true) throw Error("PostgreSQL migration lock was not confirmed released");
        requireLive();
      } else {
        try { await client.query(sql); }
        finally { await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]); }
      }
    } catch (error) {
      broken = true;
      throw error;
    } finally {
      client.release(broken || this.failedClients.has(client));
    }
    this.migrated = true;
  }

  /** Close all connections. Safe to call once at shutdown. */
  async end(): Promise<void> {
    await this.pool.end();
  }
}
