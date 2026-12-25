// Optional PostgreSQL syntax/transaction fixture. Never uses DATABASE_URL.
// Only an explicitly configured literal-local test DB is permitted. All DDL
// and synthetic rows live in a fresh verified schema inside one rollback.
import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";
import { testPostgresConfig } from "../../persistence/postgres-test-config";
import { companyId } from "../company/identity";
import { PostgresOfficeAuthorityRepository, type AuthorityQueries } from "./office-authority.repository";

const configured = process.env.TEST_DATABASE_URL;
const REVIEWED_MIGRATION_HASH = "5766a09b2fb33a199665aa33a9844ba484144133efbad0c73c3d7574c64ccc03";
const fixtureIssuer = "https://fixture.example.test";
const owner = companyId(fixtureIssuer, "fixture-owner");
const member = companyId(fixtureIssuer, "fixture-member");

describe.skipIf(!configured)("disposable local PostgreSQL office authority contract", () => {
  it("uses an exact, private schema, persists synthetic disable/reenable and rejects stale writes", async () => {
    const config = testPostgresConfig(configured!);
    if (!config.host || !["127.0.0.1", "::1"].includes(config.host)) {
      throw new Error("Office authority fixture requires a literal local disposable PostgreSQL test database.");
    }
    const sql = (await readFile(new URL("../../../db/office-authority.sql", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
    if (createHash("sha256").update(sql).digest("hex") !== REVIEWED_MIGRATION_HASH) {
      throw new Error("Unreviewed office authority fixture migration");
    }
    const pool = new Pool({ ...config, max: 1 });
    pool.on("error", () => {});
    let stage = "connect", client: PoolClient | undefined;
    let discard = false;
    try {
      // The explicit fixture URL has already been parsed and restricted.
      client = await pool.connect();
      client.on("error", () => { discard = true; });
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const name = "poauth_" + randomBytes(12).toString("hex");
      stage = "create private schema";
      await client.query(`CREATE SCHEMA "${name}"`);
      await client.query(`SET LOCAL search_path TO "${name}", pg_catalog, pg_temp`);
      const schema = await client.query(
        "SELECT n.oid FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner WHERE n.nspname = $1 AND n.nspname = pg_catalog.current_schema() AND r.rolname = current_user", [name],
      );
      if (schema.rows.length !== 1) throw Error();
      stage = "apply reviewed migration";
      await client.query(sql);
      const objects = await client.query(
        "SELECT c.relname, c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_roles r ON r.oid = c.relowner WHERE n.nspname = $1 AND r.rolname = current_user AND c.relname = ANY($2::text[]) ORDER BY c.relname",
        [name, ["office_subject_authority", "office_authority_revision_seq"]],
      );
      expect(objects.rows).toEqual([
        { relname: "office_authority_revision_seq", relkind: "S" },
        { relname: "office_subject_authority", relkind: "r" },
      ]);

      // A single already-open fixture transaction, not real multi-connection
      // contention. Production transaction-wrapper ordering is tested separately.
      const db: AuthorityQueries = {
        query: <R extends QueryResultRow>(text: string, params?: readonly unknown[]) => client!.query<R>(text, params ? [...params] : []),
      };
      const tx = { transaction: <T>(operation: (db: AuthorityQueries) => Promise<T>) => operation(db) };
      const repo = new PostgresOfficeAuthorityRepository(tx, fixtureIssuer, [owner]);
      stage = "exercise repository contract";
      const actor = await repo.recordVerifiedAdmission(owner);
      const change = { actor: { subject: owner, revision: actor.revision, expiresAt: Date.now() + 60_000, expiresMono: Math.floor(performance.now()) + 60_000 }, target: member, expectedRevision: null, enabled: false };
      const block = await repo.change(change);
      expect(block.kind).toBe("changed");
      if (block.kind !== "changed") throw Error();
      expect(await repo.recordVerifiedAdmission(member)).toEqual(block.access);
      const enable = await repo.change({ ...change, expectedRevision: block.access.revision, enabled: true });
      expect(enable.kind).toBe("changed");
      if (enable.kind !== "changed") throw Error();
      expect(BigInt(enable.access.revision)).toBeGreaterThan(BigInt(block.access.revision));
      expect(await repo.change({ ...change, expectedRevision: block.access.revision })).toEqual({ kind: "conflict", current: enable.access });
      expect(await repo.read(member)).toEqual(enable.access);
      stage = "finished";
    } catch {
      // Keep DB URLs, errors and identifiers out of test diagnostics.
      throw new Error("Office authority PostgreSQL fixture: " + stage);
    } finally {
      if (client) {
        try { await client.query("ROLLBACK"); } catch { discard = true; }
        client.release(discard);
      }
      await pool.end();
    }
  }, 20000);
});
