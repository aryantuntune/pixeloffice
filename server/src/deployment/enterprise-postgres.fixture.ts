// Test-only guard for actual enterprise entry-point fixtures. Unlike ordinary
// rollback-only tests these child processes may commit their bootstrap, so
// they require separate, literal-local disposable databases and role schemas.
import { Client, type PoolConfig } from "pg";
import { enterprisePostgresConfig } from "../persistence/enterprise-database-config";
import { testPostgresConfig } from "../persistence/postgres-test-config";

export async function verifiedEnterpriseFixture(raw: string, kind: "enterprise" | "startup" | "runtime"): Promise<PoolConfig> {
  const selected = testPostgresConfig(raw);
  const db = new RegExp("^pixeloffice_" + kind + "_test_[a-z0-9_]+$");
  const role = new RegExp("^po_" + kind + "_[a-z0-9_]+$");
  if (!["127.0.0.1", "::1"].includes(selected.host ?? "") ||
      !db.test(selected.database ?? "") || !role.test(selected.user ?? "")) {
    throw Error("Requires a dedicated literal-loopback enterprise fixture");
  }
  const config = enterprisePostgresConfig({ OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: raw });
  const client = new Client(config);
  client.on("error", () => {});
  try {
    await client.connect();
    const { rows } = await client.query(`
      SELECT current_database() AS db,current_user AS role,current_schema() AS schema,
             pg_catalog.pg_get_userbyid(n.nspowner) AS owner,
             r.rolsuper,r.rolcreatedb,r.rolcreaterole
        FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles r ON r.rolname=current_user
       WHERE n.nspname=current_schema()`);
    if (rows.length !== 1 || rows[0].db !== selected.database || rows[0].role !== selected.user ||
        rows[0].schema !== selected.user || rows[0].owner !== selected.user ||
        rows[0].rolsuper || rows[0].rolcreatedb || rows[0].rolcreaterole) throw Error();
  } catch { throw Error("Could not verify the isolated enterprise fixture"); }
  finally { await client.end().catch(() => {}); }
  return config;
}
