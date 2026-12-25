// Live acceptance for the exact reviewed migration on a disposable local
// PostgreSQL DB only. Each case creates its own schema in one rollback.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";
import { testPostgresConfig } from "../../persistence/postgres-test-config";
import { companyId } from "../company/identity";
import type { AuthorityQueries, AuthorityTransactions } from "./office-authority.repository";
import { inspectOfficeAuthoritySchema } from "./office-authority-schema";

const configured = process.env.TEST_DATABASE_URL;
const REVIEWED_MIGRATION_HASH = "5766a09b2fb33a199665aa33a9844ba484144133efbad0c73c3d7574c64ccc03";
const member = companyId("https://fixture.example.test", "synthetic-member");
const authoritySequence = "office_authority_revision_seq";

interface Fixture {
  readonly client: PoolClient;
  readonly schema: string;
  readonly tx: AuthorityTransactions;
}
async function withFixture<T>(scenario: (fixture: Fixture) => Promise<T>): Promise<T> {
  const config = testPostgresConfig(configured!);
  if (!config.host || !["127.0.0.1", "::1"].includes(config.host)) {
    throw Error("Authority schema fixture requires a literal loopback disposable PostgreSQL database.");
  }
  const sql = (await readFile(new URL("../../../db/office-authority.sql", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  if (createHash("sha256").update(sql).digest("hex") !== REVIEWED_MIGRATION_HASH) {
    throw Error("Unreviewed authority schema fixture migration");
  }
  const pool = new Pool({ ...config, max: 1 });
  pool.on("error", () => {});
  let stage = "connect", client: PoolClient | undefined, discard = false;
  try {
    client = await pool.connect();
    client.on("error", () => { discard = true; });
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const schema = "poauth_attest_" + randomBytes(12).toString("hex");
    stage = "create fresh private schema";
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query("SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident($1) || ', pg_temp', true)", [schema]);
    const proof = await client.query(
      "SELECT n.oid FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner WHERE n.nspname = $1 AND n.nspname = pg_catalog.current_schema() AND r.rolname = current_user",
      [schema],
    );
    if (proof.rows.length !== 1) throw Error("private schema not verified");
    stage = "apply reviewed migration";
    await client.query(sql);
    const objects = await client.query(
      "SELECT c.relname, c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_roles r ON r.oid = c.relowner WHERE n.nspname = $1 AND r.rolname = current_user AND c.relname = ANY($2::text[]) ORDER BY c.relname",
      [schema, ["office_subject_authority", authoritySequence]],
    );
    if (objects.rows.length !== 2 || objects.rows[0].relname !== authoritySequence || objects.rows[0].relkind !== "S" ||
        objects.rows[1].relname !== "office_subject_authority" || objects.rows[1].relkind !== "r") {
      throw Error("private migration not verified");
    }
    const connection = client;
    const db: AuthorityQueries = {
      query: <R extends QueryResultRow>(statement: string, params: readonly unknown[] = []) =>
        connection.query<R>(statement, [...params]),
    };
    // Outer test transaction owns rollback; production will use the bounded
    // PostgresAuthorityTransactions adapter instead of this fixture seam.
    const tx: AuthorityTransactions = { transaction: operation => operation(db) };
    stage = "execute synthetic scenario";
    return await scenario({ client, schema, tx });
  } catch {
    throw Error("Authority schema PostgreSQL fixture: " + stage);
  } finally {
    if (client) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      client.release(discard);
    }
    await pool.end();
  }
}

const readSequence = (client: PoolClient) =>
  client.query("SELECT last_value::text AS last_value, is_called FROM office_authority_revision_seq").then(result => result.rows);
const insert = (client: PoolClient, subject = member) => client.query(
  "INSERT INTO office_subject_authority(subject, enabled, revision) VALUES ($1, true, pg_catalog.nextval('office_authority_revision_seq'::pg_catalog.regclass))",
  [subject],
);

describe.skipIf(!configured)("disposable local PostgreSQL office authority schema attestation", () => {
  it("accepts the exact reviewed migration and preserves fresh and allocated sequence state", async () => {
    const result = await withFixture(async ({ client, schema, tx }) => {
      const before = await readSequence(client);
      const fresh = await inspectOfficeAuthoritySchema(tx, schema);
      const afterFresh = await readSequence(client);
      await insert(client);
      const allocatedBefore = await readSequence(client);
      const allocated = await inspectOfficeAuthoritySchema(tx, schema);
      const allocatedAfter = await readSequence(client);
      const { rows } = await client.query("SELECT revision::text AS revision FROM office_subject_authority");
      return { before, fresh, afterFresh, allocatedBefore, allocated, allocatedAfter, rows };
    });
    expect(result.fresh).toEqual({ ready: true });
    expect(result.allocated).toEqual({ ready: true });
    expect(result.before).toEqual([{ last_value: "1", is_called: false }]);
    expect(result.afterFresh).toEqual(result.before);
    expect(result.allocatedBefore).toEqual([{ last_value: "1", is_called: true }]);
    expect(result.allocatedAfter).toEqual(result.allocatedBefore);
    expect(result.rows).toEqual([{ revision: "1" }]);
  }, 20000);

  it.each([
    ["nullable enabled", "ALTER TABLE office_subject_authority ALTER COLUMN enabled DROP NOT NULL"],
    ["wrong column type", "ALTER TABLE office_subject_authority ALTER COLUMN enabled TYPE text USING enabled::text"],
    ["extra column", "ALTER TABLE office_subject_authority ADD COLUMN shadow text"],
    ["missing primary key", "ALTER TABLE office_subject_authority DROP CONSTRAINT office_subject_authority_pkey"],
    ["missing revision uniqueness", "ALTER TABLE office_subject_authority DROP CONSTRAINT office_subject_authority_revision_key"],
    ["incorrect subject check", "ALTER TABLE office_subject_authority DROP CONSTRAINT office_subject_authority_subject_check, ADD CHECK (char_length(subject) BETWEEN 1 AND 700)"],
    ["incorrect revision check", "ALTER TABLE office_subject_authority DROP CONSTRAINT office_subject_authority_revision_check, ADD CHECK (revision >= 0)"],
    ["row security", "ALTER TABLE office_subject_authority ENABLE ROW LEVEL SECURITY"],
    ["disabled row policy", "CREATE POLICY fixture_only ON office_subject_authority USING (false)"],
    ["unexpected trigger", "CREATE FUNCTION fixture_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER fixture_trigger BEFORE INSERT ON office_subject_authority FOR EACH ROW EXECUTE FUNCTION fixture_trigger()"],
    ["cyclic sequence", "ALTER SEQUENCE office_authority_revision_seq CYCLE"],
    ["cached sequence", "ALTER SEQUENCE office_authority_revision_seq CACHE 2"],
    ["unowned sequence", "ALTER SEQUENCE office_authority_revision_seq OWNED BY NONE"],
    ["missing sequence read privilege", "REVOKE SELECT ON SEQUENCE office_authority_revision_seq FROM CURRENT_USER"],
    ["missing table write privilege", "REVOKE INSERT ON TABLE office_subject_authority FROM CURRENT_USER"],
  ])("rejects malformed authority catalog: %s", async (_label, mutation) => {
    const result = await withFixture(async ({ client, schema, tx }) => {
      await client.query(mutation);
      return inspectOfficeAuthoritySchema(tx, schema);
    });
    expect(result).toEqual({ ready: false, reason: "catalog-mismatch" });
  }, 20000);

  it("rejects shadowing temporary objects and noncanonical search paths without reading their data", async () => {
    const paths = await withFixture(async ({ client, schema, tx }) => {
      await client.query("SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident($1) || ', pg_catalog, pg_temp', true)", [schema]);
      return inspectOfficeAuthoritySchema(tx, schema);
    });
    expect(paths).toEqual({ ready: false, reason: "catalog-mismatch" });
    const temporary = await withFixture(async ({ client, schema, tx }) => {
      await client.query("CREATE TEMP TABLE office_subject_authority (shadow text)");
      return inspectOfficeAuthoritySchema(tx, schema);
    });
    expect(temporary).toEqual({ ready: false, reason: "catalog-mismatch" });
  }, 20000);

  it("orders actual bigint revisions numerically across digit boundaries and refuses a colliding sequence rewind", async () => {
    const result = await withFixture(async ({ client, schema, tx }) => {
      await client.query("SELECT pg_catalog.setval('office_authority_revision_seq'::pg_catalog.regclass, 8, true)");
      await insert(client);
      await insert(client, companyId("https://fixture.example.test", "second-synthetic-member"));
      const goodBefore = await readSequence(client);
      const good = await inspectOfficeAuthoritySchema(tx, schema);
      const goodAfter = await readSequence(client);
      await client.query("SELECT pg_catalog.setval('office_authority_revision_seq'::pg_catalog.regclass, 9, true)");
      const badBefore = await readSequence(client);
      const bad = await inspectOfficeAuthoritySchema(tx, schema);
      const badAfter = await readSequence(client);
      const { rows } = await client.query("SELECT a.revision::text AS revision FROM office_subject_authority a ORDER BY a.revision");
      return { goodBefore, good, goodAfter, badBefore, bad, badAfter, rows };
    });
    expect(result.rows).toEqual([{ revision: "9" }, { revision: "10" }]);
    expect(result.good).toEqual({ ready: true });
    expect(result.goodBefore).toEqual([{ last_value: "10", is_called: true }]);
    expect(result.goodAfter).toEqual(result.goodBefore);
    expect(result.bad).toEqual({ ready: false, reason: "sequence-inconsistent" });
    expect(result.badBefore).toEqual([{ last_value: "9", is_called: true }]);
    expect(result.badAfter).toEqual(result.badBefore);
  }, 20000);

  it.each([
    { label: "rewound", value: "1", called: false },
    { label: "exhausted", value: "9223372036854775807", called: true },
  ])("refuses a $label sequence before certifying authority readiness", async ({ value, called }) => {
    const result = await withFixture(async ({ client, schema, tx }) => {
      await insert(client);
      // Deliberately malformed sequence state, only in this rollback-owned
      // fixture schema. The application attestation never writes sequence state.
      await client.query("SELECT pg_catalog.setval('office_authority_revision_seq'::pg_catalog.regclass, $1::bigint, $2)", [value, called]);
      return inspectOfficeAuthoritySchema(tx, schema);
    });
    expect(result).toEqual({ ready: false, reason: "sequence-inconsistent" });
  }, 20000);
});
