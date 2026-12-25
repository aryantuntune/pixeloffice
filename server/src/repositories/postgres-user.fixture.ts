// Test-only. The single-connection contract must never migrate a default
// namespace, reset an existing table or rely on the application's pool.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { testPostgresConfig } from "../persistence/postgres-test-config";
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
// fresh-schema DDL for users, its indexes and its owned sequence. Line endings vary by checkout.
const REVIEWED_BOOTSTRAP = "4c46eee3f170cf8c37cf5b72a82ae8b1b2be64efe387563969e30394eb71d96b";

export async function reviewedUserBootstrap(io: FixtureDriver = postgresFixture): Promise<string> {
  const sql = (await io.sql()).replace(/\r\n/g, "\n");
  if (createHash("sha256").update(sql).digest("hex") !== REVIEWED_BOOTSTRAP) throw new Error();
  return sql;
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
    const config = testPostgresConfig(url);
    stage = "bootstrap missing or changed since review";
    const sql = await reviewedUserBootstrap(io);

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
    }, true);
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
