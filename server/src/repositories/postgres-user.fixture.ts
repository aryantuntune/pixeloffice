// Test-only. The single-connection contract must never migrate a default
// namespace, reset an existing table or rely on the application's pool.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BlockList, isIPv6 } from "node:net";
import type { PoolConfig, QueryResultRow } from "pg";
import { PostgresUserRepository } from "./postgres-user.repository";
import type { UserRepository } from "./user.repository";

interface Result<R = QueryResultRow> {
  rows: R[];
  command: string;
}

export interface FixtureClient {
  query<R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<Result<R>>;
  on(event: "error", handler: () => void): unknown;
  release(destroy?: boolean): void;
}

export interface FixturePool {
  connect(): Promise<FixtureClient>;
  end(): Promise<void>;
}

interface FixtureDriver {
  sql(): Promise<string>;
  pool(config: PoolConfig): Promise<FixturePool>;
}

export const postgresFixture: FixtureDriver = {
  sql: () => readFile(new URL("../../db/init.sql", import.meta.url), "utf8"),
  async pool(config) {
    const { Pool } = await import("pg");
    const pool = new Pool(config);
    // A dropped idle client must not emit a driver exception to test output.
    pool.on("error", () => {});
    return pool;
  },
};

// Review before changing this pin. The current file contains only transactional,
// unqualified DDL for users and its two indexes. Line endings vary by checkout.
const REVIEWED_BOOTSTRAP = "1f91dce63404d30f8d660c3cf78dc10693dfe2709b54f8d2808d4249ff628bfc";

// Match literal addresses, including IPv4-mapped IPv6. Do not treat DNS
// names beginning with a loopback-looking prefix as local.
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

function configFor(raw: string): PoolConfig {
  const url = new URL(raw);
  const path = raw.slice(raw.indexOf("://") + 3).split(/[?#]/)[0];
  if (path.split("/").length !== 2) throw new Error();
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const database = decodeURIComponent(url.pathname.slice(1));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port);
  const local = host.toLowerCase() === "localhost" || loopback.check(host, isIPv6(host) ? "ipv6" : "ipv4");
  const tls = !local || url.search === "?sslmode=verify-full";
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !user.trim() || !password.trim() || !database.trim() || database.includes("/") ||
      !host || !/^[\w.:-]+$/.test(host) || port < 1 || port > 65535 ||
      /[\s#]/.test(raw) || [user, password, database].some(x => x.includes("\0")) ||
      (url.search && url.search !== (tls ? "?sslmode=verify-full" : "?sslmode=disable"))) {
    throw new Error();
  }
  // Explicit fields prevent driver defaults (PGHOST, PGUSER, PGDATABASE, etc.)
  // and arbitrary URL options from changing the selected database or path.
  return {
    host, port, user, password, database, ssl: tls ? { rejectUnauthorized: true } : false,
    options: "-c search_path=pg_catalog,pg_temp",
    max: 1, application_name: "pixeloffice_repository_contract",
    connectionTimeoutMillis: 2500, query_timeout: 4000,
    statement_timeout: 3000, lock_timeout: 1500, idle_in_transaction_session_timeout: 5000,
  };
}

const OWN_SCHEMA = `
  SELECT n.oid::text AS id
  FROM pg_catalog.pg_namespace n
  JOIN pg_catalog.pg_roles r ON n.nspowner = r.oid
  WHERE n.nspname = $1 AND n.nspname = pg_catalog.current_schema()
    AND r.rolname = current_user`;
const OWN_TABLE = `
  SELECT c.oid::text AS id
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
  JOIN pg_catalog.pg_roles r ON c.relowner = r.oid AND n.nspowner = r.oid
  WHERE c.oid = pg_catalog.to_regclass('users') AND c.relname = 'users' AND c.relkind = 'r'
    AND n.oid = $1::oid AND n.nspname = $2 AND r.rolname = current_user`;

/** A fresh pool per case. Only a repository bound to the verified client escapes
 * setup, and even a successful exercise is rolled back. No commit or DROP path. */
export async function runPostgresCase(
  url: string,
  exercise: (repo: UserRepository) => Promise<void>,
  io: FixtureDriver = postgresFixture,
): Promise<void> {
  let stage = "invalid TEST_DATABASE_URL";
  let pool: FixturePool | undefined;
  let client: FixtureClient | undefined;
  let began = false;
  let broken = false;
  const failures: string[] = [];
  try {
    const config = configFor(url);
    stage = "bootstrap missing or changed since review";
    const sql = (await io.sql()).replace(/\r\n/g, "\n");
    if (createHash("sha256").update(sql).digest("hex") !== REVIEWED_BOOTSTRAP) throw new Error();

    stage = "connection failed";
    pool = await io.pool(config);
    const db = client = await pool.connect();
    db.on("error", () => { broken = true; });
    stage = "transaction could not start";
    if ((await db.query("BEGIN")).command !== "BEGIN") throw new Error();
    began = true;
    stage = "private schema creation failed";
    const name = "pixeloffice_test_" + randomBytes(16).toString("hex");
    await db.query(`CREATE SCHEMA "${name}"`);
    stage = "private schema verification failed";
    await db.query(`SET LOCAL search_path TO "${name}", pg_catalog, pg_temp`);
    const schema = await db.query<{ id: string }>(OWN_SCHEMA, [name]);
    if (schema.rows.length !== 1 || !schema.rows[0].id) throw new Error();
    stage = "bootstrap failed";
    await db.query(sql);
    stage = "users table verification failed";
    const table = await db.query<{ id: string }>(OWN_TABLE, [schema.rows[0].id, name]);
    if (table.rows.length !== 1 || !table.rows[0].id) throw new Error();

    stage = "repository assertion failed";
    const repository = new PostgresUserRepository({
      async query<R extends QueryResultRow>(text: string, params?: readonly unknown[]) {
        try {
          return await db.query<R>(text, params ? [...params] : []);
        } catch {
          stage = "repository query failed";
          throw new Error();
        }
      },
    });
    await exercise(repository);
    if (broken) {
      stage = "connection lost";
      throw new Error();
    }
  } catch {
    // A driver exception may contain the connection string, SQL or row values.
    failures.push(stage);
  } finally {
    if (client) {
      if (began) {
        try {
          if ((await client.query("ROLLBACK")).command !== "ROLLBACK") throw new Error();
        } catch {
          broken = true;
          failures.push("rollback unconfirmed");
        }
      }
      try { client.release(!began || broken); }
      catch { failures.push("client release failed"); }
    }
    if (pool) {
      try { await pool.end(); }
      catch { failures.push("pool shutdown failed"); }
    }
  }
  if (failures.length) throw new Error("PostgreSQL fixture: " + failures.join(", "));
}
