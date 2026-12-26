import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PoolConfig } from "pg";
import { testPostgresConfig } from "../persistence/postgres-test-config";
import type { LayoutStore } from "./layout-store";
import { MemoryLayoutStore } from "./memory-layout-store";
import { PostgresLayoutStore, type LayoutConnection } from "./postgres-layout-store";

export interface LayoutFixture {
  store: LayoutStore;
  reopen(): Promise<LayoutStore>;
  close(): Promise<void>;
}

export async function memoryFixture(): Promise<LayoutFixture> {
  const store = new MemoryLayoutStore();
  return { store, reopen: async () => store, close: async () => {} };
}

interface FixturePool {
  connect(): Promise<LayoutConnection>;
  end(): Promise<void>;
}

export interface LayoutFixtureDriver {
  migration(): Promise<Buffer>;
  pool(config: PoolConfig): Promise<FixturePool>;
}

export const layoutDriver: LayoutFixtureDriver = {
  migration: () => readFile(new URL("../../db/layouts.sql", import.meta.url)),
  async pool(config) {
    const { Pool } = await import("pg");
    const pool = new Pool(config);
    pool.on("error", () => {});
    return pool;
  },
};

// Exact reviewed bytes in LF and CRLF checkouts. Changes require reviewing the
// five unqualified tables and history index before changing either pin.
const REVIEWED = new Set([
  "6a33634b1085a9f5ceb842cc687ac97bc6aa9820a309c8b62e11f7b6fcc713e0",
  "2ced834fc447d729ce8348b2e7562f4539b15aecaa9a9cc22e04b168b6ed749a",
]);
const TABLES = [
  "office_layout_drafts", "office_layout_publications", "office_layout_active",
  "office_layout_receipts", "office_layout_processes",
];

async function reviewedMigration(driver: LayoutFixtureDriver) {
  try {
    const bytes = await driver.migration();
    if (!REVIEWED.has(createHash("sha256").update(bytes).digest("hex"))) throw new Error();
    return bytes.toString("utf8");
  } catch {
    throw new Error("Layout migration is missing or has changed since review");
  }
}

/** These tests need real COMMIT and more than one connection. Only use a
 * dedicated, disposable database. Each case writes its own random namespace.
 * Discard the test database externally when done, never guess objects to drop. */
export async function postgresFixture(
  url: string, wrap: (client: LayoutConnection) => LayoutConnection | Promise<LayoutConnection> = client => client,
  driver: LayoutFixtureDriver = layoutDriver,
): Promise<LayoutFixture> {
  const config = testPostgresConfig(url);
  if (!/^pixeloffice_layout_test_[a-z0-9_]+$/.test(config.database ?? "")) {
    throw new Error("Expected a dedicated disposable layout test database");
  }
  const sql = await reviewedMigration(driver);
  const schema = "pixeloffice_layout_" + randomBytes(16).toString("hex");
  const connection = () => driver.pool({
    ...config, max: 4, application_name: "pixeloffice_layout_contract",
    options: "-c search_path=" + schema + ",pg_catalog,pg_temp",
  });
  let namespace: string | undefined;
  const tables = new Map<string, string>();

  async function identity(db: LayoutConnection) {
    const { rows } = await db.query(
      "SELECT pg_catalog.current_database()::text AS db, current_user::text AS role",
    );
    if (rows.length !== 1 || rows[0].db !== config.database || rows[0].role !== config.user) throw new Error();
  }

  async function scope(db: LayoutConnection) {
    const { rows } = await db.query(`
      SELECT n.oid::text AS id FROM pg_catalog.pg_namespace n
      JOIN pg_catalog.pg_roles r ON n.nspowner = r.oid
      WHERE n.nspname = $1 AND pg_catalog.current_schema() = n.nspname
        AND r.rolname = current_user`, [schema]);
    if (rows.length !== 1 || !rows[0].id || (namespace && namespace !== rows[0].id)) throw new Error();
    namespace = rows[0].id;
  }

  async function relations(db: LayoutConnection) {
    const { rows } = await db.query(`
      SELECT c.relname::text AS name, c.oid::text AS id
      FROM pg_catalog.unnest($1::text[]) AS expected(name)
      JOIN pg_catalog.pg_class c ON c.oid = pg_catalog.to_regclass(expected.name)
      JOIN pg_catalog.pg_roles r ON c.relowner = r.oid
      WHERE c.relname = expected.name AND c.relnamespace = $2::oid
        AND r.rolname = current_user AND c.relkind = 'r' AND c.relpersistence = 'p'`, [TABLES, namespace]);
    if (rows.length !== TABLES.length) throw new Error();
    for (const name of TABLES) {
      const id = rows.find(r => r.name === name)?.id;
      if (!id || (tables.has(name) && tables.get(name) !== id)) throw new Error();
      tables.set(name, id);
    }
  }

  async function setup(pool: FixturePool, initial: boolean) {
    const db = await pool.connect();
    let failed = false;
    const disconnect = () => { failed = true; };
    db.on("error", disconnect);
    try {
      if ((await db.query("BEGIN")).command !== "BEGIN") throw new Error();
      await identity(db);
      if (initial) await db.query(`CREATE SCHEMA "${schema}"`);
      await db.query(`SET LOCAL search_path TO "${schema}", pg_catalog, pg_temp`);
      await scope(db);
      if (!initial) await relations(db);
      await db.query(sql); // never reread the production migration
      await scope(db);
      await relations(db);
      if (failed || (await db.query("COMMIT")).command !== "COMMIT") throw new Error();
    } catch {
      failed = true;
      await db.query("ROLLBACK").catch(() => {});
      throw new Error("Layout fixture initialization failed");
    } finally {
      db.off("error", disconnect);
      db.release(failed);
    }
  }

  function scoped(source: FixturePool) {
    return new PostgresLayoutStore({
      async connect() {
        const db = await source.connect();
        let failed = false;
        const disconnect = () => { failed = true; };
        db.on("error", disconnect);
        try {
          await identity(db);
          await scope(db);
          await relations(db);
          const wrapped = await wrap(db);
          if (failed) throw new Error();
          db.off("error", disconnect);
          return wrapped;
        } catch {
          db.off("error", disconnect);
          db.release(true);
          throw new Error("Disposable namespace verification failed");
        }
      },
    });
  }

  let pool: FixturePool | undefined;
  async function close() {
    const existing = pool;
    pool = undefined;
    await existing?.end();
  }

  async function open(initial: boolean) {
    try {
      await close();
      pool = await connection();
      await setup(pool, initial);
      return scoped(pool);
    } catch {
      await close().catch(() => {});
      throw new Error("Disposable layout database setup failed");
    }
  }
  return { store: await open(true), reopen: () => open(false), close };
}
