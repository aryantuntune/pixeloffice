import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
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

/** These tests need real COMMIT and more than one connection. Only use a
 * dedicated, disposable database. Each case writes its own random namespace.
 * Discard the test database externally when done, never guess objects to drop. */
export async function postgresFixture(
  url: string, wrap: (client: LayoutConnection) => LayoutConnection = client => client,
): Promise<LayoutFixture> {
  const config = testPostgresConfig(url);
  if (!/^pixeloffice_layout_test_[a-z0-9_]+$/.test(config.database ?? "")) {
    throw new Error("Expected a dedicated disposable layout test database");
  }
  const { Pool } = await import("pg");
  const schema = "pixeloffice_layout_" + randomBytes(16).toString("hex");
  const connection = () => {
    const pool = new Pool({
      ...config, max: 4, application_name: "pixeloffice_layout_contract",
      options: "-c search_path=" + schema + ",pg_catalog,pg_temp",
    });
    pool.on("error", () => {});
    return pool;
  };
  let pool = connection();
  let namespace: string | undefined;

  function scoped(source: Pool) {
    return new PostgresLayoutStore({
      async connect() {
        const client = await source.connect();
        try {
          const { rows } = await client.query(`
            SELECT n.oid::text AS id FROM pg_catalog.pg_namespace n
            JOIN pg_catalog.pg_roles r ON n.nspowner = r.oid
            WHERE n.nspname = $1 AND pg_catalog.current_schema() = n.nspname
              AND r.rolname = current_user`, [schema]);
          if (rows.length !== 1 || !rows[0].id || (namespace && namespace !== rows[0].id)) throw new Error();
          namespace = rows[0].id;
          return wrap(client);
        } catch {
          client.release(true);
          throw new Error("Disposable namespace verification failed");
        }
      },
    });
  }

  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    const store = scoped(pool);
    await store.migrate();
    return {
      store,
      async reopen() {
        await pool.end();
        pool = connection();
        const next = scoped(pool);
        await next.migrate(); // additive bootstrap is safe to run on restart
        return next;
      },
      close: () => pool.end(),
    };
  } catch {
    await pool.end();
    throw new Error("Disposable layout database setup failed");
  }
}
