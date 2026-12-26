// Actual strict Database pool against a dedicated disposable PG16 role and
// schema. No application URL/provider/credentials, no role or schema used
// by any other test suite. The test-only wrapper injects delayed driver
// receipts without replacing actual SQL/COMMIT. The CI service is destroyed.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import type { PoolClient, QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Database, enterpriseAuthorityCheckout } from "../../persistence/database";
import { buildDefaultBuilding, parseBuilding } from "@pixeloffice/shared";
import { VersionedLayouts } from "../../maps/layout-repository";
import { MemoryLayoutStore } from "../../maps/memory-layout-store";
import { PostgresLayoutStore, LAYOUT_TRANSACTION_LOCK } from "../../maps/postgres-layout-store";
import { prepareObservedOwnRegistration } from "./office-registration-observation";
import { prepareStrictOfficeRegistration, type StrictOfficeRegistration } from "./strict-office-registration";
import { prepareOfficeProcessOwnership } from "./office-process-ownership";
import { OfficeAuthority } from "./office-authority.service";
import { testPostgresConfig } from "../../persistence/postgres-test-config";
import { companyId } from "../company/identity";
import { prepareBoundOfficeAuthorityStorage } from "./bound-office-authority-storage";
import { bindAuthorityStorage, type AuthorityBindingOptions, type AuthorityBoundClient, type AuthorityCheckout } from "./bound-authority-storage.internal";

const url = process.env.TEST_BOUND_AUTHORITY_DATABASE_URL;
const alternateUrl = process.env.TEST_BOUND_AUTHORITY_ALT_URL;
const issuer = "https://fixture.example.test", owner = companyId(issuer, "synthetic-owner"), member = companyId(issuer, "synthetic-member");
const generic = /Office authorization storage is unavailable/;
const ident = (value: string) => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw Error("Invalid fixture identifier");
  return '"' + value + '"';
};
function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(yes => { resolve = yes; }), resolve: (value: T) => resolve(value) }; }
const clientFor = (raw: string) => Database.fromEnv({ OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: raw, AUTO_MIGRATE: "false" })!;
let database: Database, expected: AuthorityBindingOptions, alternateRole: string, authoritySql: string, usersSql: string, layoutsSql: string;

async function withClient<T>(db: Database, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let discard = false;
  try { return await operation(client); }
  catch { discard = true; throw Error("Disposable authority storage fixture operation failed"); }
  finally { client.release(discard); }
}

async function reviewedSql(path: string, digest: string) {
  const sql = (await readFile(new URL(path, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  if (createHash("sha256").update(sql).digest("hex") !== digest) throw Error("Unreviewed bound authority fixture migration");
  return sql;
}

async function fixtureSetup() {
  if (!url || !alternateUrl) throw Error("Dedicated bound authority URLs required");
  const primary = testPostgresConfig(url), alternate = testPostgresConfig(alternateUrl);
  if (!["127.0.0.1", "::1"].includes(primary.host ?? "") || primary.host !== alternate.host || primary.port !== alternate.port ||
      !/^pixeloffice_bound_authority_test_[a-z0-9_]+$/.test(primary.database ?? "") || primary.database !== alternate.database ||
      !/^po_bound_authority_[a-z0-9_]+$/.test(primary.user ?? "") || !/^po_bound_alt_[a-z0-9_]+$/.test(alternate.user ?? "")) throw Error("Bound authority fixture identity mismatch");
  alternateRole = alternate.user!;
  expected = Object.freeze({ database: primary.database!, role: primary.user!, schema: primary.user!, issuer, owners: [owner],
    roles: { company: (id: string) => id === owner ? "superadmin" as const : "member" as const } });
  usersSql = await reviewedSql("../../../db/init.sql", "4c46eee3f170cf8c37cf5b72a82ae8b1b2be64efe387563969e30394eb71d96b");
  authoritySql = await reviewedSql("../../../db/office-authority.sql", "5766a09b2fb33a199665aa33a9844ba484144133efbad0c73c3d7574c64ccc03");
  layoutsSql = await reviewedSql("../../../db/layouts.sql", "6a33634b1085a9f5ceb842cc687ac97bc6aa9820a309c8b62e11f7b6fcc713e0");
  database = clientFor(url);
  await withClient(database, async client => {
    // Verify isolation before any DDL, not just an env variable or URL pattern.
    const { rows } = await client.query(`SELECT current_database()::text AS db, current_user::text AS role, session_user::text AS session_role,
      current_schema()::text AS schema, pg_catalog.pg_get_userbyid(n.nspowner) AS owner,
      r.rolsuper, r.rolcreatedb, r.rolcreaterole, pg_catalog.current_setting('server_version_num') AS version,
      pg_catalog.current_schemas(false) = ARRAY[$1::pg_catalog.name] AS exact_schema,
      pg_catalog.current_setting('search_path') IN (pg_catalog.quote_ident($1) || ', pg_temp', pg_catalog.quote_ident($1) || ',pg_temp') AS exact_path,
      pg_catalog.to_regclass('users') IS NULL AND pg_catalog.to_regclass('office_subject_authority') IS NULL AS empty
      FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles r ON r.rolname=current_user WHERE n.nspname=current_schema()`, [expected.schema]);
    if (rows.length !== 1 || rows[0].db !== expected.database || rows[0].role !== expected.role || rows[0].session_role !== expected.role ||
        rows[0].schema !== expected.schema || rows[0].owner !== expected.role || rows[0].rolsuper || rows[0].rolcreatedb || rows[0].rolcreaterole ||
        !/^16[0-9]{4}$/.test(rows[0].version) || rows[0].exact_schema !== true || rows[0].exact_path !== true || rows[0].empty !== true) throw Error("Dedicated empty pinned fixture not attested");
    await client.query("BEGIN"); await client.query(usersSql); await client.query(authoritySql);
    // A fixture-only, unrelated transaction sentinel; never a runtime table.
    await client.query("CREATE TABLE bound_transaction_sentinel (id text PRIMARY KEY)");
    await client.query(layoutsSql); // reviewed layout migration, same private fixture schema
    await grantAlternate(client); await client.query("COMMIT");
  });
}
async function grantAlternate(client: PoolClient) {
  await client.query(`GRANT SELECT, INSERT, UPDATE ON users, office_subject_authority TO ${ident(alternateRole)}`);
  await client.query(`GRANT USAGE, SELECT ON SEQUENCE users_invitation_revision_seq, office_authority_revision_seq TO ${ident(alternateRole)}`);
}
function actualCheckout(db = database): AuthorityCheckout {
  const checkout = enterpriseAuthorityCheckout(db);
  if (!checkout) throw Error("Missing strict Database capability in disposable fixture");
  return checkout;
}
function observed(raw: AuthorityBoundClient, commands: string[], releases: boolean[], hold?: (sql: string) => Promise<void>): AuthorityBoundClient {
  return {
    query: async <R extends QueryResultRow>(sql: string, params?: unknown[]) => {
      commands.push(sql); const result = await raw.query<R>(sql, params); await hold?.(sql); return result;
    },
    get readyForQuery() { return raw.readyForQuery; },
    getTransactionStatus: () => raw.getTransactionStatus?.(),
    on: (event, listener) => raw.on(event, listener), off: (event, listener) => raw.off(event, listener),
    release: discard => { releases.push(discard === true); raw.release(discard); },
  };
}

async function rejectPoisonedRuntime(sql: string) {
  const separate = clientFor(url!); let poison = false;
  const statements: string[] = [], releases: boolean[] = [];
  try {
    const checkout = actualCheckout(separate);
    const binding = await bindAuthorityStorage(async () => {
      const raw = await checkout();
      if (poison) {
        try { await raw.query(sql); } catch { raw.release(true); throw Error("Fixture runtime connection fault failed"); }
      }
      return observed(raw, statements, releases);
    }, expected);
    try {
      statements.length = 0; poison = true;
      await expect(binding.repository.read(member)).rejects.toThrow(generic);
      expect(statements.filter(s => s.includes("server_version_num"))).toHaveLength(1);
      expect(statements.some(s => s.startsWith("SELECT subject, enabled"))).toBe(false);
      expect(statements).not.toContain("COMMIT"); expect(releases).toEqual([false, true]);
      poison = false; // The discarded socket is not silently repaired/reused.
      const actual = await database.query("SELECT revision::text AS revision, enabled FROM office_subject_authority WHERE subject=$1", [member]);
      expect(await binding.repository.read(member)).toEqual(actual.rows.length ? { subject: member, ...actual.rows[0] } : null);
      expect(releases).toEqual([false, true, false]);
    } finally { binding.close(); }
  } finally { await separate.end(); }
}

// pg rejects a failed query when ErrorResponse arrives; its subsequent
// ReadyForQuery message can arrive in a different packet/event-loop turn.
// Do not release or assert the poisoned transaction until the *actual*
// driver's status byte and readiness both report the intended completed
// state. No SQL, fixed-delay assumption or simulated status is involved.
async function awaitReadyStatus(raw: AuthorityBoundClient, expected: "T" | "E") {
  const deadline = performance.now() + 2000;
  while (performance.now() < deadline) {
    if (raw.readyForQuery === true && raw.getTransactionStatus?.() === expected) return;
    await new Promise<void>(resolve => setTimeout(resolve, 1));
  }
  throw Error("Disposable poisoned transaction did not reach its expected ReadyForQuery state");
}

async function poisonReleasedTransaction(checkout: AuthorityCheckout, id: string, status: "T" | "E") {
  const raw = await checkout();
  try {
    expect(raw.getTransactionStatus?.()).toBe("I"); expect(raw.readyForQuery).toBe(true);
    await raw.query("BEGIN");
    await raw.query("INSERT INTO bound_transaction_sentinel (id) VALUES ($1)", [id]);
    if (status === "E") await expect(raw.query("SELECT 1/0")).rejects.toThrow();
    await awaitReadyStatus(raw, status);
    expect(raw.getTransactionStatus?.()).toBe(status); expect(raw.readyForQuery).toBe(true);
  } catch (error) { raw.release(true); throw error; }
  // Deliberately model a previous failed borrower returning a dirty socket
  // normally. The next owner must not BEGIN/ROLLBACK/COMMIT that transaction.
  raw.release(false);
  return raw;
}

async function expectSentinelAbsent(id: string) {
  expect((await database.query("SELECT id FROM bound_transaction_sentinel WHERE id=$1", [id])).rows).toEqual([]);
}

async function expectNewIdleSocket(checkout: AuthorityCheckout, dirty: AuthorityBoundClient) {
  const clean = await checkout();
  try {
    expect(clean).not.toBe(dirty); expect(clean.getTransactionStatus?.()).toBe("I"); expect(clean.readyForQuery).toBe(true);
  } finally { clean.release(false); }
}

async function replaceFixtureObjects(kind: "authority" | "users") {
  // Intentionally change exact object identity only inside the verified,
  // dedicated test schema. Dropping its table also drops the owned sequence.
  await withClient(database, async client => {
    const { rows } = await client.query(`SELECT current_database()::text AS db, current_user::text AS role, session_user::text AS session_role,
      current_schema()::text AS schema, pg_catalog.pg_get_userbyid(n.nspowner) AS owner,
      pg_catalog.current_schemas(false) = ARRAY[$1::pg_catalog.name] AS exact_schema
      FROM pg_catalog.pg_namespace n WHERE n.nspname=current_schema()`, [expected.schema]);
    if (rows.length !== 1 || rows[0].db !== expected.database || rows[0].role !== expected.role || rows[0].session_role !== expected.role ||
        rows[0].schema !== expected.schema || rows[0].owner !== expected.role || rows[0].exact_schema !== true) throw Error("Fixture replacement identity mismatch");
    await client.query("BEGIN");
    await client.query(`DROP TABLE ${ident(expected.schema)}.${kind === "authority" ? "office_subject_authority" : "users"}`);
    await client.query(kind === "authority" ? authoritySql : usersSql); await grantAlternate(client); await client.query("COMMIT");
  });
}

describe.skipIf(!url)("dedicated real PostgreSQL 16 bound office authority storage", () => {
  beforeAll(fixtureSetup, 20000);
  afterAll(async () => { await database?.end(); });

  it("attests both actual schemas on the strict enterprise pool without allocating a revision", async () => {
    const before = await database.query("SELECT last_value::text AS value, is_called FROM office_authority_revision_seq");
    const usersBefore = await database.query("SELECT last_value::text AS value, is_called FROM users_invitation_revision_seq");
    const bypass = vi.spyOn(database, "connect").mockRejectedValueOnce(Error("synthetic override"));
    let binding;
    try { binding = await prepareBoundOfficeAuthorityStorage(database, expected); expect(bypass).not.toHaveBeenCalled(); }
    finally { bypass.mockRestore(); }
    try {
      expect(before.rows).toEqual([{ value: "1", is_called: false }]);
      expect(usersBefore.rows).toEqual([{ value: "1", is_called: false }]);
      expect(await binding.repository.read(member)).toBeNull();
      expect((await database.query("SELECT last_value::text AS value, is_called FROM office_authority_revision_seq")).rows).toEqual(before.rows);
      expect((await database.query("SELECT last_value::text AS value, is_called FROM users_invitation_revision_seq")).rows).toEqual(usersBefore.rows);
      expect((await database.query("SELECT count(*)::integer AS n FROM office_subject_authority")).rows).toEqual([{ n: 0 }]);
      expect(await binding.repository.recordVerifiedAdmission(member)).toEqual({ subject: member, revision: "1", enabled: true });
      expect(await binding.repository.read(member)).toEqual({ subject: member, revision: "1", enabled: true });
    } finally { binding.close(); }
  }, 20000);

  it("rejects the wrong actual database or login role despite a valid separate restricted role", async () => {
    await expect(prepareBoundOfficeAuthorityStorage(database, { ...expected, database: "wrong_fixture_database" })).rejects.toThrow(generic);
    const different = clientFor(alternateUrl!);
    try {
      await expect(prepareBoundOfficeAuthorityStorage(different, expected)).rejects.toThrow(generic);
      // Same schema, compatible privileges, exact *different* login role.
      const authorized = await prepareBoundOfficeAuthorityStorage(different, { ...expected, role: alternateRole });
      try {
        const actual = await database.query("SELECT revision::text AS revision, enabled FROM office_subject_authority WHERE subject=$1", [member]);
        expect(await authorized.repository.read(member)).toEqual(actual.rows.length ? { subject: member, ...actual.rows[0] } : null);
      }
      finally { authorized.close(); }
    } finally { await different.end(); }
  }, 20000);

  it("rejects a real session_user and current_user mismatch before private queries", async () => {
    const separate = clientFor(url!); const statements: string[] = [], releases: boolean[] = [];
    try {
      const checkout = actualCheckout(separate);
      await expect(bindAuthorityStorage(async () => {
        const raw = await checkout();
        try { await raw.query(`SET ROLE ${ident(alternateRole)}`); } catch { raw.release(true); throw Error("Fixture role switch failed"); }
        return observed(raw, statements, releases);
      }, { ...expected, role: alternateRole })).rejects.toThrow(generic);
      expect(statements.filter(s => s.includes("server_version_num"))).toHaveLength(1);
      expect(statements.some(s => s.includes("WITH target AS"))).toBe(false); expect(releases).toEqual([true]);
    } finally { await separate.end(); }
    await rejectPoisonedRuntime(`SET ROLE ${ident(alternateRole)}`);
  }, 20000);

  it("rejects an actual alternate base search path or expected schema without repinning the checkout", async () => {
    await expect(prepareBoundOfficeAuthorityStorage(database, { ...expected, schema: "unrelated_fixture_schema" })).rejects.toThrow(generic);
    for (const path of ["pg_catalog, pg_temp", `${ident(expected.schema)}, public, pg_temp`]) {
      const separate = clientFor(url!); const statements: string[] = [], releases: boolean[] = [];
      try {
        const checkout = actualCheckout(separate);
        await expect(bindAuthorityStorage(async () => {
          const raw = await checkout();
          try { await raw.query(`SET search_path TO ${path}`); } catch { raw.release(true); throw Error("Fixture search path failed"); }
          return observed(raw, statements, releases);
        }, expected)).rejects.toThrow(generic);
        expect(statements.some(s => /SET (LOCAL )?search_path/i.test(s))).toBe(false);
        expect(statements.some(s => s.includes("WITH target AS"))).toBe(false); expect(releases).toEqual([true]);
      } finally { await separate.end(); }
    }
    await rejectPoisonedRuntime("SET search_path TO pg_catalog, pg_temp");
  }, 20000);

  it("rejects a real temporary relation shadow even when the pinned base path is unchanged", async () => {
    const separate = clientFor(url!); const statements: string[] = [], releases: boolean[] = [];
    try {
      const checkout = actualCheckout(separate);
      await expect(bindAuthorityStorage(async () => {
        const raw = await checkout();
        try { await raw.query("CREATE TEMP TABLE office_subject_authority (shadow text)"); } catch { raw.release(true); throw Error("Fixture temp shadow failed"); }
        return observed(raw, statements, releases);
      }, expected)).rejects.toThrow(generic);
      expect(statements.some(s => s.includes("WITH target AS"))).toBe(false); expect(releases).toEqual([true]);
    } finally { await separate.end(); }
    await rejectPoisonedRuntime("CREATE TEMP TABLE office_subject_authority (shadow text)");
  }, 20000);

  it("rejects an already-open or failed actual prior transaction before startup SQL and never commits its sentinel", async () => {
    for (const state of ["T", "E"] as const) {
      const separate = clientFor(url!), checkout = actualCheckout(separate), id = "startup-" + state;
      try {
        const dirty = await poisonReleasedTransaction(checkout, id, state);
        const query = vi.spyOn(dirty, "query");
        // Production-facing composer must consult the genuine original pool,
        // not trust a "BEGIN" command tag from an already-open transaction.
        try {
          await expect(prepareBoundOfficeAuthorityStorage(separate, expected)).rejects.toThrow(generic);
          expect(query).not.toHaveBeenCalled();
        } finally { query.mockRestore(); }
        await expectSentinelAbsent(id);
        await expectNewIdleSocket(checkout, dirty);
        const fresh = await prepareBoundOfficeAuthorityStorage(separate, expected);
        fresh.close();
      } finally { await separate.end(); }
    }
  }, 20000);

  it("rejects an already-open or failed actual prior transaction before runtime SQL and destroys only that socket", async () => {
    const separate = clientFor(url!), checkout = actualCheckout(separate);
    const statements: string[] = [], releases: boolean[] = [];
    let returned: AuthorityBoundClient | undefined;
    try {
      const binding = await bindAuthorityStorage(async () => {
        returned = await checkout(); return observed(returned, statements, releases);
      }, expected);
      try {
        for (const state of ["T", "E"] as const) {
          const id = "runtime-" + state, dirty = await poisonReleasedTransaction(checkout, id, state);
          statements.length = 0; releases.length = 0;
          await expect(binding.repository.read(member)).rejects.toThrow(generic);
          expect(returned).toBe(dirty); expect(statements).toEqual([]); expect(releases).toEqual([true]);
          await expectSentinelAbsent(id); await expectNewIdleSocket(checkout, dirty);
          const actual = await database.query("SELECT revision::text AS revision, enabled FROM office_subject_authority WHERE subject=$1", [member]);
          expect(await binding.repository.read(member)).toEqual(actual.rows.length ? { subject: member, ...actual.rows[0] } : null);
          expect(releases).toEqual([true, false]);
        }
      } finally { binding.close(); }
    } finally { await separate.end(); }
  }, 20000);

  it("rejects a released actual in-flight query even while its last transaction status byte is idle", async () => {
    const separate = clientFor(url!), checkout = actualCheckout(separate), holder = await database.connect();
    const statements: string[] = [], releases: boolean[] = [];
    let returned: AuthorityBoundClient | undefined;
    // Separate fixture connection holds a private advisory lock so the
    // previous borrower's multi-statement command cannot become ready.
    const lock = 1347371349, id = "runtime-inflight";
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [lock]);
      const binding = await bindAuthorityStorage(async () => {
        returned = await checkout(); return observed(returned, statements, releases);
      }, expected);
      try {
        const dirty = await checkout();
        let outstanding: ReturnType<AuthorityBoundClient["query"]> | undefined;
        try {
          expect(dirty.getTransactionStatus?.()).toBe("I"); expect(dirty.readyForQuery).toBe(true);
          outstanding = dirty.query("BEGIN; INSERT INTO bound_transaction_sentinel (id) VALUES ('runtime-inflight'); SELECT pg_advisory_xact_lock(1347371349)");
          void outstanding.catch(() => {});
          expect(dirty.getTransactionStatus?.()).toBe("I");
          expect(dirty.readyForQuery).toBe(false);
        } catch (error) { dirty.release(true); throw error; }
        dirty.release(false);
        statements.length = 0; releases.length = 0;
        await expect(binding.repository.read(member)).rejects.toThrow(generic);
        expect(returned).toBe(dirty); expect(statements).toEqual([]); expect(releases).toEqual([true]);
        await expect(outstanding).rejects.toThrow();
        await expectSentinelAbsent(id); await expectNewIdleSocket(checkout, dirty);
        const actual = await database.query("SELECT revision::text AS revision, enabled FROM office_subject_authority WHERE subject=$1", [member]);
        expect(await binding.repository.read(member)).toEqual(actual.rows.length ? { subject: member, ...actual.rows[0] } : null);
        expect(releases).toEqual([true, false]);
      } finally { binding.close(); }
    } finally {
      try { await holder.query("SELECT pg_advisory_unlock($1)", [lock]); } finally { holder.release(true); await separate.end(); }
    }
  }, 20000);

  it("rejects a replaced actual authority relation and sequence even with the reviewed catalog shape", async () => {
    const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
    try {
      await replaceFixtureObjects("authority");
      await expect(binding.repository.read(member)).rejects.toThrow(generic);
      const fresh = await prepareBoundOfficeAuthorityStorage(database, expected);
      try { expect(await fresh.repository.read(member)).toBeNull(); } finally { fresh.close(); }
    } finally { binding.close(); }
  }, 20000);

  it("rejects a replaced actual users relation and invitation sequence rather than accepting a stale identity receipt", async () => {
    const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
    try {
      await replaceFixtureObjects("users");
      await expect(binding.repository.read(member)).rejects.toThrow(generic);
      const fresh = await prepareBoundOfficeAuthorityStorage(database, expected);
      fresh.close();
    } finally { binding.close(); }
  }, 20000);

  it("does not acknowledge or replay a real committed authority write whose driver receipt crosses the deadline", async () => {
    let mono = 1000, holdCommit = false; const statements: string[] = [], releases: boolean[] = [];
    const reached = deferred<void>(), response = deferred<void>(), checkout = actualCheckout();
    const binding = await bindAuthorityStorage(async () => observed(await checkout(), statements, releases, async sql => {
      if (holdCommit && sql === "COMMIT") { reached.resolve(); await response.promise; }
    }), { ...expected, monotonicNow: () => mono });
    const unique = companyId(issuer, "held-commit-member"); holdCommit = true;
    try {
      const pending = binding.repository.recordVerifiedAdmission(unique), rejected = expect(pending).rejects.toThrow(generic);
      await reached.promise;
      const durable = await database.query("SELECT revision::text AS revision, enabled FROM office_subject_authority WHERE subject = $1", [unique]);
      expect(durable.rows).toHaveLength(1); expect(durable.rows[0].enabled).toBe(true);
      mono += 8000; response.resolve(); await rejected;
      expect(releases).toEqual([false, true]); expect(statements.filter(s => s === "COMMIT")).toHaveLength(2);
      expect(statements.filter(s => s.includes("INSERT INTO office_subject_authority"))).toHaveLength(1);
      expect(statements).not.toContain("ROLLBACK");
      expect((await database.query("SELECT revision::text AS revision, enabled FROM office_subject_authority WHERE subject = $1", [unique])).rows).toEqual(durable.rows);
    } finally { response.resolve(); binding.close(); }
  }, 20000);

  it("retains a real late checkout reservation until exact client destruction and permits a later fresh checkout", async () => {
    const entered = deferred<void>(), response = deferred<void>(), released = deferred<void>();
    const checkout = actualCheckout(); let hold = false, attempts = 0;
    const lateStatements: string[] = [], lateReleases: boolean[] = [];
    const binding = await bindAuthorityStorage(async () => {
      attempts++; const raw = await checkout();
      if (!hold) return raw;
      const wrapped = observed(raw, lateStatements, lateReleases);
      entered.resolve(); await response.promise;
      return { ...wrapped, release: discard => { wrapped.release(discard); released.resolve(); } };
    }, expected, { budgetMs: 2000, maxPending: 1 });
    try {
      hold = true;
      const pending = binding.repository.read(member), rejected = expect(pending).rejects.toThrow(generic);
      await entered.promise; await rejected;
      await expect(binding.repository.read(member)).rejects.toThrow(generic); expect(attempts).toBe(2);
      hold = false; response.resolve(); await released.promise;
      // Permit the late-release reservation's final microtasks to finish.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(lateStatements).toEqual([]); expect(lateReleases).toEqual([true]);
      const actual = await database.query("SELECT revision::text AS revision, enabled FROM office_subject_authority WHERE subject=$1", [member]);
      expect(await binding.repository.read(member)).toEqual(actual.rows.length ? { subject: member, ...actual.rows[0] } : null); expect(attempts).toBe(3);
    } finally { response.resolve(); binding.close(); }
  }, 20000);

  describe("current own-registration observation (not registration provenance)", () => {
    const registryRead = (sql: string) => sql.includes("bounded_registry");
    const registryCatalog = (sql: string) => sql.includes("WITH target AS") && sql.includes("office_layout_processes");
    async function countRegistrations() {
      const { rows } = await database.query("SELECT count(*)::integer AS n FROM office_layout_processes");
      return rows[0].n;
    }
    async function layouts(source = database) {
      const repository = new VersionedLayouts(new PostgresLayoutStore(source));
      await repository.initialize(buildDefaultBuilding());
      return repository;
    }
    async function drain(repository: VersionedLayouts) {
      repository.stopWrites();
      await repository.releaseProcess();
    }
    async function checkScope(client: PoolClient) {
      const { rows } = await client.query(`SELECT current_database()::text AS db, current_user::text AS role,
        session_user::text AS session_role, current_schema()::text AS schema, pg_catalog.pg_get_userbyid(n.nspowner) AS owner,
        pg_catalog.current_schemas(false) = ARRAY[$1::pg_catalog.name] AS exact_schema
        FROM pg_catalog.pg_namespace n WHERE n.nspname=current_schema()`, [expected.schema]);
      if (rows.length !== 1 || rows[0].db !== expected.database || rows[0].role !== expected.role ||
          rows[0].session_role !== expected.role || rows[0].schema !== expected.schema || rows[0].owner !== expected.role ||
          rows[0].exact_schema !== true) throw Error("Disposable registry fixture scope mismatch");
    }
    async function registryDdl(sql: string) {
      await withClient(database, async client => {
        await checkScope(client); await client.query("BEGIN");
        await client.query(sql); await client.query("COMMIT");
      });
    }
    async function replaceRegistryCopyingOwnToken() {
      // Adversarial test only: preserve the private synthetic row while
      // changing relation/PK identities. Never log or return the UUID.
      await withClient(database, async client => {
        await checkScope(client); await client.query("BEGIN");
        const { rows } = await client.query("SELECT token::text AS token FROM office_layout_processes LIMIT 2");
        if (rows.length !== 1 || typeof rows[0].token !== "string") throw Error("Expected one private synthetic registration");
        await client.query(`DROP TABLE ${ident(expected.schema)}.office_layout_processes`);
        await client.query(layoutsSql);
        await client.query("INSERT INTO office_layout_processes(token) VALUES ($1)", [rows[0].token]);
        await client.query("COMMIT");
      });
    }
    // Real strict original pool, exact driver methods. Holding or observing
    // a response does not substitute another source, connection, or status.
    function watchCheckout(raw: AuthorityBoundClient, hold?: (sql: string) => Promise<void>) {
      // The real pg client has both Promise and callback query overloads.
      // pg.Pool.query uses (text, values, callback) even when its public
      // caller awaits a Promise. Preserve ALL actual arguments and the
      // original callback return path; only our direct Promise receipt can
      // be held. Otherwise a returned/reused client would strand Pool.query
      // and its checkout even after the real SQL had completed.
      const original = raw.query.bind(raw) as unknown as (...args: unknown[]) => unknown;
      const statements: string[] = [];
      const wrapped = ((...args: unknown[]) => {
        const sql = args[0];
        if (typeof sql === "string") statements.push(sql);
        const value = original(...args);
        if (typeof args.at(-1) === "function" || typeof sql !== "string") return value;
        return Promise.resolve(value).then(async result => {
          await hold?.(sql);
          return result;
        });
      }) as AuthorityBoundClient["query"];
      const spy = vi.spyOn(raw, "query").mockImplementation(wrapped);
      let restored = false;
      return { statements, restore: () => {
        if (!restored) { restored = true; spy.mockRestore(); }
      } };
    }

    async function watchNextCheckout(hold?: (sql: string) => Promise<void>) {
      const raw = await actualCheckout()();
      const seen = watchCheckout(raw, hold);
      try { raw.release(false); }
      catch (error) { seen.restore(); throw error; }
      return seen;
    }

    async function checkActualCallbackForwarding() {
      // Make the overload regression explicit on a real directly-owned
      // checkout. If the callback were dropped, this bounded test can
      // discard that exact client itself (unlike a stranded Pool.query).
      const raw = await actualCheckout()();
      const seen = watchCheckout(raw);
      let discard = false, timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await new Promise<{ rows: unknown[] }>((resolve, reject) => {
          timer = setTimeout(() => reject(Error("Disposable actual callback query did not settle")), 2000);
          const callbackQuery = raw.query as unknown as (sql: string, params: unknown[],
            callback: (error: Error | null, result: { rows: unknown[] }) => void) => unknown;
          callbackQuery.call(raw, "SELECT 1::integer AS confirmed", [], (error, result) => {
            if (error) reject(error); else resolve(result);
          });
        });
        expect(result.rows).toEqual([{ confirmed: 1 }]);
        expect(seen.statements).toEqual(["SELECT 1::integer AS confirmed"]);
      } catch (error) { discard = true; throw error; }
      finally { clearTimeout(timer); seen.restore(); raw.release(discard); }
    }

    it("observes one actual current own registration on the same strict Database without changing it", async () => {
      const layout = await layouts(), binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const secondBinding = await prepareBoundOfficeAuthorityStorage(database, expected);
      try {
        expect(await countRegistrations()).toBe(1);
        expect(() => prepareObservedOwnRegistration({ ...binding }, layout)).toThrow(generic);
        expect(() => prepareObservedOwnRegistration(binding, new VersionedLayouts(new PostgresLayoutStore(database)))).toThrow(generic);
        const witness = prepareObservedOwnRegistration(binding, layout);
        const seen = await watchNextCheckout();
        try {
          expect(Object.keys(witness).sort()).toEqual(["close", "locallyOwned", "observe"]);
          expect(witness.locallyOwned()).toBe(true);
          expect(await witness.observe()).toBe("sole");
          expect(seen.statements[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
          expect(seen.statements.filter(registryRead)).toHaveLength(1);
          expect(seen.statements.filter(registryCatalog)).toHaveLength(3);
          expect(seen.statements.filter(sql => sql.includes("server_version_num"))).toHaveLength(2);
          expect(seen.statements.join("\n")).not.toMatch(/INSERT INTO|DELETE FROM|UPDATE office_|DROP TABLE/i);
          expect(seen.statements.at(-1)).toBe("COMMIT");
        } finally { seen.restore(); }
        expect(await countRegistrations()).toBe(1);
        expect(() => prepareObservedOwnRegistration(binding, layout)).toThrow(generic);
        expect(() => prepareObservedOwnRegistration(secondBinding, layout)).toThrow(generic);
        witness.close();
        expect(await witness.observe()).toBe("lost");
        expect(await countRegistrations()).toBe(1);
        expect(layout.accepting).toBe(true);
      } finally { binding.close(); secondBinding.close(); await drain(layout); }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it("denies a different genuine Database object with the same DSN and memory/legacy layouts before observation", async () => {
      const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const other = clientFor(url!);
      const legacy = new Database({ connectionString: url!, autoMigrate: false }, {});
      const wrong = await layouts(other), old = await layouts(legacy);
      const memory = new VersionedLayouts(new MemoryLayoutStore()); await memory.initialize(buildDefaultBuilding());
      try {
        const seen = await watchNextCheckout();
        try {
          expect(() => prepareObservedOwnRegistration(binding, wrong)).toThrow(generic);
          expect(() => prepareObservedOwnRegistration(binding, old)).toThrow(generic);
          expect(() => prepareObservedOwnRegistration(binding, memory)).toThrow(generic);
          expect(() => prepareObservedOwnRegistration(binding, { accepting: true } as VersionedLayouts)).toThrow(generic);
          expect(seen.statements).toEqual([]);
        } finally { seen.restore(); }
      } finally {
        binding.close(); await drain(wrong); await drain(old); await drain(memory);
        await other.end(); await legacy.end();
      }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it("retires on a confirmed actual not-sole registry and never revives after the other process drains", async () => {
      const own = await layouts(), binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const witness = prepareObservedOwnRegistration(binding, own);
      try {
        expect(await witness.observe()).toBe("sole");
        const second = await layouts(), third = await layouts();
        try {
          expect(await countRegistrations()).toBe(3);
          // One claim per bound context even for a different actual process.
          expect(() => prepareObservedOwnRegistration(binding, second)).toThrow(generic);
          expect(await witness.observe()).toBe("lost");
          expect(witness.locallyOwned()).toBe(false); expect(own.accepting).toBe(true);
        } finally { await drain(second); await drain(third); }
        expect(await countRegistrations()).toBe(1);
        expect(await witness.observe()).toBe("lost");
      } finally { witness.close(); binding.close(); await drain(own); }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it("returns actual advisory try-lock busy without registry queries and re-observes only after release", async () => {
      const own = await layouts(), binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const witness = prepareObservedOwnRegistration(binding, own);
      const holder = await database.connect();
      try {
        expect(await witness.observe()).toBe("sole");
        await holder.query("BEGIN"); await holder.query("SELECT pg_advisory_xact_lock($1)", [LAYOUT_TRANSACTION_LOCK]);
        const seen = await watchNextCheckout();
        try {
          expect(await witness.observe()).toBe("busy"); // holder remains locked until this resolves
          expect(seen.statements.filter(sql => sql.includes("pg_try_advisory_xact_lock"))).toHaveLength(1);
          expect(seen.statements.some(sql => sql.includes("office_layout_processes"))).toBe(false);
        } finally { seen.restore(); }
        await holder.query("ROLLBACK");
        expect(await witness.observe()).toBe("sole");
      } finally { holder.release(true); witness.close(); binding.close(); await drain(own); }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it("admits a same-shape copied token before first proof but terminally refuses replacement after the first pin", async () => {
      const own = await layouts(), binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const witness = prepareObservedOwnRegistration(binding, own);
      try {
        await replaceRegistryCopyingOwnToken(); // deliberate limitation: not init provenance
        expect(await witness.observe()).toBe("sole");
        await replaceRegistryCopyingOwnToken();
        const seen = await watchNextCheckout();
        try {
          expect(await witness.observe()).toBe("lost");
          expect(seen.statements.some(registryRead)).toBe(false);
        } finally { seen.restore(); }
        expect(await witness.observe()).toBe("lost"); expect(own.accepting).toBe(true);
      } finally { witness.close(); binding.close(); await drain(own); }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it("pins actual primary-key identity independently of the same registry table", async () => {
      const own = await layouts(), binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const witness = prepareObservedOwnRegistration(binding, own);
      try {
        expect(await witness.observe()).toBe("sole");
        await registryDdl("ALTER TABLE office_layout_processes DROP CONSTRAINT office_layout_processes_pkey; ALTER TABLE office_layout_processes ADD PRIMARY KEY(token)");
        expect(await witness.observe()).toBe("lost");
        expect(own.accepting).toBe(true); expect(await countRegistrations()).toBe(1);
      } finally { witness.close(); binding.close(); await drain(own); }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it("refuses actual concurrent in-place index DDL after the locked catalog receipt before membership can confirm sole", async () => {
      const own = await layouts(), binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const witness = prepareObservedOwnRegistration(binding, own);
      const reached = deferred<void>(), response = deferred<void>();
      let reads = 0, changed = false;
      const seen = await watchNextCheckout(async sql => {
        if (registryCatalog(sql) && ++reads === 2) { reached.resolve(); await response.promise; }
      });
      try {
        const pending = witness.observe();
        await Promise.race([reached.promise, pending.then(() => { throw Error("Actual locked registry catalog receipt was not held"); })]);
        // ACCESS SHARE permits actual CREATE INDEX on another client. No
        // membership query has yet been sent and the original second
        // catalog response cannot be treated as the last shape evidence.
        expect(seen.statements.some(registryRead)).toBe(false);
        await registryDdl("CREATE INDEX fixture_registry_concurrent ON office_layout_processes(token)");
        changed = true;
        response.resolve();
        expect(await pending).toBe("lost");
        expect(seen.statements.filter(registryRead)).toHaveLength(1);
        expect(seen.statements.filter(registryCatalog)).toHaveLength(3);
        expect(await witness.observe()).toBe("lost");
        expect(own.accepting).toBe(true);
      } finally {
        response.resolve(); seen.restore(); witness.close(); binding.close();
        if (changed) await registryDdl("DROP INDEX fixture_registry_concurrent");
        await drain(own);
      }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    // Use distinct exact named cases, with each synthetic DDL reverted before
    // the normal owner release. No real source or external table is touched.
    it.each([
      ["extra column", "ALTER TABLE office_layout_processes ADD COLUMN extra text", "ALTER TABLE office_layout_processes DROP COLUMN extra"],
      ["dropped column", "ALTER TABLE office_layout_processes ADD COLUMN extra text; ALTER TABLE office_layout_processes DROP COLUMN extra", "SELECT 1"],
      ["extra index", "CREATE INDEX fixture_registry_extra ON office_layout_processes(token)", "DROP INDEX fixture_registry_extra"],
      ["row security", "ALTER TABLE office_layout_processes ENABLE ROW LEVEL SECURITY", "ALTER TABLE office_layout_processes DISABLE ROW LEVEL SECURITY"],
      ["policy without RLS", "CREATE POLICY fixture_registry_policy ON office_layout_processes USING (true)", "DROP POLICY fixture_registry_policy ON office_layout_processes"],
      ["same-name view", "ALTER TABLE office_layout_processes RENAME TO fixture_registry_backing; CREATE VIEW office_layout_processes AS SELECT token FROM fixture_registry_backing", "DROP VIEW office_layout_processes; ALTER TABLE fixture_registry_backing RENAME TO office_layout_processes"],
    ])("refuses actual registry catalog mutation without a data SELECT: %s", async (kind, change, restore) => {
      const own = await layouts(), binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const witness = prepareObservedOwnRegistration(binding, own);
      try {
        await registryDdl(change);
        const seen = await watchNextCheckout();
        try {
          expect(await witness.observe()).toBe("lost");
          expect(seen.statements.some(registryRead)).toBe(false);
          expect(seen.statements.some(sql => sql.startsWith("LOCK TABLE"))).toBe(false);
        } finally {
          seen.restore(); await registryDdl(restore);
          // DROP COLUMN retains catalog evidence. Restore the exact reviewed
          // one-column fixture via a fresh relation, preserving only its own
          // synthetic token until the normal coordinator releases it.
          await replaceRegistryCopyingOwnToken();
        }
        expect(await witness.observe()).toBe("lost");
      } finally { witness.close(); binding.close(); await drain(own); }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it.each([
      ["temporary namespace shadow", "CREATE TEMP TABLE office_layout_processes (token uuid)"],
      ["wrong base search path", "SET search_path TO pg_catalog, pg_temp"],
      ["wrong current role", ""],
    ] as const)("rejects a genuine %s before any registry observation", async (kind, statement) => {
      const own = await layouts(), binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const witness = prepareObservedOwnRegistration(binding, own);
      try {
        const raw = await actualCheckout()();
        try { await raw.query(kind === "wrong current role" ? `SET ROLE ${ident(alternateRole)}` : statement); }
        catch (error) { raw.release(true); throw error; }
        const seen = watchCheckout(raw);
        try {
          raw.release(false);
          expect(await witness.observe()).toBe("unavailable");
          expect(seen.statements.filter(sql => sql.includes("server_version_num"))).toHaveLength(1);
          expect(seen.statements.some(sql => sql.includes("office_layout_processes"))).toBe(false);
          expect(await witness.observe()).toBe("lost");
        } finally { seen.restore(); }
      } finally { witness.close(); binding.close(); await drain(own); }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it("fails terminally on an actual NOWAIT relation lock conflict instead of waiting or reading data", async () => {
      const own = await layouts(), binding = await prepareBoundOfficeAuthorityStorage(database, expected);
      const witness = prepareObservedOwnRegistration(binding, own);
      const holder = await database.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE ONLY office_layout_processes IN ACCESS EXCLUSIVE MODE");
        const seen = await watchNextCheckout();
        try {
          expect(await witness.observe()).toBe("unavailable"); // exclusive holder still in tx
          expect(seen.statements.filter(sql => sql.startsWith("LOCK TABLE"))).toHaveLength(1);
          expect(seen.statements.some(registryRead)).toBe(false);
        } finally { seen.restore(); }
        await holder.query("ROLLBACK");
        expect(await witness.observe()).toBe("lost");
      } finally { holder.release(true); witness.close(); binding.close(); await drain(own); }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it("local drain during a held actual COMMIT receipt refuses sole and still releases the exact own registration", async () => {
      const own = await layouts();
      const reached = deferred<void>(), response = deferred<void>();
      let binding: Awaited<ReturnType<typeof prepareBoundOfficeAuthorityStorage>> | undefined;
      let witness: ReturnType<typeof prepareObservedOwnRegistration> | undefined;
      let seen: Awaited<ReturnType<typeof watchNextCheckout>> | undefined;
      let pending: ReturnType<ReturnType<typeof prepareObservedOwnRegistration>["observe"]> | undefined;
      try {
        binding = await prepareBoundOfficeAuthorityStorage(database, expected);
        witness = prepareObservedOwnRegistration(binding, own);
        await checkActualCallbackForwarding();
        seen = await watchNextCheckout(async sql => {
          if (sql === "COMMIT") { reached.resolve(); await response.promise; }
        });
        pending = witness.observe();
        await Promise.race([reached.promise, pending.then(() => { throw Error("Actual registry COMMIT was not held"); })]);
        expect(await witness.observe()).toBe("busy");
        expect(seen.statements.filter(registryRead)).toHaveLength(1);
        expect(seen.statements.filter(sql => sql === "COMMIT")).toHaveLength(1);
        own.stopWrites();
        expect(witness.locallyOwned()).toBe(false);
        response.resolve(); expect(await pending).toBe("lost");
        // The real acknowledged COMMIT releases the checkout; stop watching
        // before any independent Pool.query or drain can borrow it again.
        seen.restore();
        expect(await countRegistrations()).toBe(1);
        expect(await witness.observe()).toBe("lost");
      } finally {
        response.resolve();
        try {
          witness?.close(); binding?.close();
          await pending?.catch(() => {});
        } finally {
          try { seen?.restore(); } finally { await drain(own); }
        }
      }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    it("does not report sole from a real committed read whose receipt crosses its bounded deadline", async () => {
      const own = await layouts(); let mono = 1000;
      const reached = deferred<void>(), response = deferred<void>();
      let binding: Awaited<ReturnType<typeof prepareBoundOfficeAuthorityStorage>> | undefined;
      let witness: ReturnType<typeof prepareObservedOwnRegistration> | undefined;
      let seen: Awaited<ReturnType<typeof watchNextCheckout>> | undefined;
      let pending: ReturnType<ReturnType<typeof prepareObservedOwnRegistration>["observe"]> | undefined;
      try {
        binding = await prepareBoundOfficeAuthorityStorage(database, { ...expected, monotonicNow: () => mono });
        witness = prepareObservedOwnRegistration(binding, own);
        seen = await watchNextCheckout(async sql => {
          if (sql === "COMMIT") { reached.resolve(); await response.promise; }
        });
        pending = witness.observe();
        await Promise.race([reached.promise, pending.then(() => { throw Error("Actual registry COMMIT was not held"); })]);
        mono += 8000; response.resolve(); expect(await pending).toBe("unavailable");
        expect(await witness.observe()).toBe("lost"); expect(own.accepting).toBe(true);
        expect(seen.statements.filter(sql => sql === "COMMIT")).toHaveLength(1);
        seen.restore();
        expect(await countRegistrations()).toBe(1);
      } finally {
        response.resolve();
        try {
          witness?.close(); binding?.close();
          await pending?.catch(() => {});
        } finally {
          try { seen?.restore(); } finally { await drain(own); }
        }
      }
      expect(await countRegistrations()).toBe(0);
    }, 20000);

    describe("strict original registration (no runtime exposure)", () => {
      const own = (source = database) => new VersionedLayouts(new PostgresLayoutStore(source));
      const strict = (binding: Awaited<ReturnType<typeof prepareBoundOfficeAuthorityStorage>>, layout: VersionedLayouts, seed = buildDefaultBuilding()) =>
        prepareStrictOfficeRegistration(binding, layout, seed);
      const tokens = async () => (await database.query<{ token: string }>("SELECT token::text AS token FROM office_layout_processes LIMIT 3")).rows.map(row => row.token);
      async function cleanupExact(token: string) {
        // Only the disposable, known-never-exposed synthetic registration.
        // Production never does this following an unknown receipt/replacement.
        await withClient(database, async client => {
          await checkScope(client); await client.query("BEGIN");
          const removed = await client.query("DELETE FROM office_layout_processes WHERE token=$1::uuid", [token]);
          if (removed.rowCount !== 1) throw Error("Expected exact synthetic orphan");
          await client.query("COMMIT");
        });
      }
      async function resetGeometry() {
        expect(await countRegistrations()).toBe(0);
        await registryDdl("TRUNCATE TABLE office_layout_active, office_layout_receipts, office_layout_publications, office_layout_drafts");
      }
      async function geometryCounts() {
        return (await database.query("SELECT (SELECT count(*)::integer FROM office_layout_drafts) AS drafts, (SELECT count(*)::integer FROM office_layout_publications) AS pubs, (SELECT count(*)::integer FROM office_layout_active) AS active")).rows[0];
      }
      async function onlySyntheticToken() {
        const rows = await tokens();
        if (rows.length !== 1) throw Error("Expected one known disposable registration");
        return rows[0];
      }

      it("strictly seeds exact canonical active and draft in the same real original registration transaction", async () => {
        await resetGeometry();
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected), layout = own();
        let registration: StrictOfficeRegistration | undefined, seen: Awaited<ReturnType<typeof watchNextCheckout>> | undefined;
        try {
          seen = await watchNextCheckout();
          const startup = structuredClone(buildDefaultBuilding());
          const zero = startup.floors.find(floor => floor.index === 0)!;
          zero.index = -0; expect(Object.is(zero.index, -0)).toBe(true);
          registration = await strict(binding, layout, startup);
          const statements = seen.statements.slice(); seen.restore();
          expect(registration.state).toBe("owned"); expect(layout.accepting).toBe(false);
          expect(statements[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED");
          expect(statements.filter(registryCatalog)).toHaveLength(3);
          expect(statements.filter(statement => statement.includes("server_version_num"))).toHaveLength(2);
          expect(statements.some(statement => statement.includes("SHARE ROW EXCLUSIVE MODE NOWAIT"))).toBe(true);
          const draftReceipt = statements.findIndex(statement => statement.includes("SELECT id, name, draft_revision, document"));
          expect(draftReceipt).toBeGreaterThan(-1);
          expect(draftReceipt).toBeLessThan(statements.findIndex(statement => statement.includes("INSERT INTO") && statement.includes(".office_layout_processes")));
          expect(statements.at(-1)).toBe("COMMIT");
          const canonical = parseBuilding(JSON.parse(JSON.stringify(startup)), { rejectUnknownFields: true });
          expect(Object.is(registration.snapshot.building.floors.find(floor => floor.id === zero.id)?.index, 0)).toBe(true);
          expect(Object.is(zero.index, -0)).toBe(true);
          expect(registration.snapshot).toEqual({ id: canonical.id, name: canonical.name, building: canonical, revision: 1, draftRevision: 1 });
          expect((await database.query("SELECT document FROM office_layout_drafts")).rows).toEqual([{ document: canonical }]);
          expect((await database.query("SELECT document FROM office_layout_publications")).rows).toEqual([{ document: canonical }]);
          expect(await geometryCounts()).toEqual({ drafts: 1, pubs: 1, active: 1 });
          expect(await registration.witness.observe()).toBe("sole");
          await expect(layout.initialize(buildDefaultBuilding())).rejects.toThrow();
          await expect(layout.releaseProcess()).rejects.toThrow();
          expect(await countRegistrations()).toBe(1);
        } finally { seen?.restore(); try { if (registration) await registration.releaseNeverExposed(); } finally { binding.close(); } }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("allows only one cooperating actual strict initializer and a fresh owner after exact release", async () => {
        const second = clientFor(url!);
        const a = await prepareBoundOfficeAuthorityStorage(database, expected), b = await prepareBoundOfficeAuthorityStorage(second, expected);
        const first = own(), other = own(second);
        let winners: StrictOfficeRegistration[] = [];
        try {
          expect(await countRegistrations()).toBe(0);
          const results = await Promise.allSettled([strict(a, first), strict(b, other)]);
          winners = results.flatMap(entry => entry.status === "fulfilled" ? [entry.value] : []);
          expect(winners).toHaveLength(1); expect(results.filter(entry => entry.status === "rejected")).toHaveLength(1);
          expect(first.accepting).toBe(false); expect(other.accepting).toBe(false);
          expect(await countRegistrations()).toBe(1);
          expect(await geometryCounts()).toEqual({ drafts: 1, pubs: 1, active: 1 });
        } finally {
          try { for (const registration of winners) await registration.releaseNeverExposed(); }
          finally { a.close(); b.close(); await second.end(); }
        }
        expect(await countRegistrations()).toBe(0);
        const fresh = await prepareBoundOfficeAuthorityStorage(database, expected);
        let registration: StrictOfficeRegistration | undefined;
        try { registration = await strict(fresh, own()); expect(registration.state).toBe("owned"); }
        finally { try { await registration?.releaseNeverExposed(); } finally { fresh.close(); } }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("denies structural and cross-database strict claims synchronously and consumes exact binding and owner once", async () => {
        const other = clientFor(url!);
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
        const secondBinding = await prepareBoundOfficeAuthorityStorage(database, expected);
        const layout = own();
        let registration: StrictOfficeRegistration | undefined, opening: Promise<StrictOfficeRegistration> | undefined;
        const seen = await watchNextCheckout();
        try {
          await expect(strict({ ...binding }, layout)).rejects.toThrow(generic);
          await expect(strict(binding, own(other))).rejects.toThrow(generic);
          await expect(strict(binding, new VersionedLayouts(new MemoryLayoutStore()))).rejects.toThrow(generic);
          expect(seen.statements).toEqual([]);
          opening = strict(binding, layout);
          await expect(strict(binding, own())).rejects.toThrow(generic);
          await expect(strict(secondBinding, layout)).rejects.toThrow(generic);
          await expect(layout.initialize(buildDefaultBuilding())).rejects.toThrow();
          registration = await opening; expect(registration.state).toBe("owned");
          seen.restore(); expect(await countRegistrations()).toBe(1);
        } finally {
          try { registration ??= await opening?.catch(() => undefined); seen.restore(); await registration?.releaseNeverExposed(); }
          finally { seen.restore(); binding.close(); secondBinding.close(); await other.end(); }
        }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("refuses existing actual ordinary registration before seed or mutation and never removes it", async () => {
        const ordinary = await layouts(), original = await tokens();
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected), layout = own();
        const seen = await watchNextCheckout();
        try {
          await expect(strict(binding, layout)).rejects.toThrow(generic);
          expect(seen.statements.some(statement => /\b(INSERT INTO|DELETE FROM|UPDATE office_)/i.test(statement))).toBe(false);
          seen.restore(); expect(await tokens()).toEqual(original); expect(layout.accepting).toBe(false);
          await expect(layout.initialize(buildDefaultBuilding())).rejects.toThrow();
        } finally { seen.restore(); binding.close(); await drain(ordinary); }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it.each(["advisory", "relation"] as const)("refuses actual strict %s lock contention without registered or seeded mutation", async kind => {
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected), layout = own();
        const holder = await database.connect();
        let seen: Awaited<ReturnType<typeof watchNextCheckout>> | undefined;
        try {
          await holder.query("BEGIN");
          await holder.query(kind === "advisory" ? "SELECT pg_advisory_xact_lock($1)" : "LOCK TABLE office_layout_processes IN SHARE ROW EXCLUSIVE MODE", kind === "advisory" ? [LAYOUT_TRANSACTION_LOCK] : []);
          seen = await watchNextCheckout();
          await expect(strict(binding, layout)).rejects.toThrow(generic);
          expect(seen.statements.some(statement => /\b(INSERT INTO|DELETE FROM|UPDATE office_)/i.test(statement))).toBe(false);
          expect(seen.statements).not.toContain("COMMIT");
          if (kind === "advisory") expect(seen.statements.some(registryCatalog)).toBe(false);
          else expect(seen.statements.some(statement => statement.includes("SHARE ROW EXCLUSIVE MODE NOWAIT"))).toBe(true);
          await holder.query("ROLLBACK");
        } finally { holder.release(true); seen?.restore(); binding.close(); }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("refuses actual strict registry write privilege loss before reading membership or mutating", async () => {
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected), layout = own();
        let revoked = false, seen: Awaited<ReturnType<typeof watchNextCheckout>> | undefined;
        try {
          await registryDdl("REVOKE DELETE ON office_layout_processes FROM " + ident(expected.role)); revoked = true;
          expect((await database.query("SELECT has_table_privilege('office_layout_processes','DELETE') AS permitted")).rows).toEqual([{ permitted: false }]);
          seen = await watchNextCheckout();
          await expect(strict(binding, layout)).rejects.toThrow(generic);
          expect(seen.statements.some(statement => statement.includes("SELECT NOT EXISTS") || /\b(INSERT INTO|DELETE FROM)/i.test(statement))).toBe(false);
        } finally {
          seen?.restore(); binding.close();
          if (revoked) await registryDdl("GRANT DELETE ON office_layout_processes TO " + ident(expected.role));
        }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("rolls back actual strict seed whose canonical readback was altered by a fixture-only trigger", async () => {
        await resetGeometry();
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
        let installed = false;
        try {
          await registryDdl("CREATE FUNCTION strict_seed_drift() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.document := jsonb_set(NEW.document::jsonb, '{name}', '\"changed\"'::jsonb)::json; RETURN NEW; END $$; CREATE TRIGGER strict_seed_drift BEFORE INSERT ON office_layout_drafts FOR EACH ROW EXECUTE FUNCTION strict_seed_drift()");
          installed = true;
          await expect(strict(binding, own())).rejects.toThrow(generic);
          expect(await countRegistrations()).toBe(0); expect(await geometryCounts()).toEqual({ drafts: 0, pubs: 0, active: 0 });
        } finally {
          binding.close();
          if (installed) await registryDdl("DROP TRIGGER strict_seed_drift ON office_layout_drafts; DROP FUNCTION strict_seed_drift()");
        }
        // Explicit fresh strict attempt after restoring the fixture, not an
        // automatic retry or a rewrite of a committed unsupported document.
        const fresh = await prepareBoundOfficeAuthorityStorage(database, expected);
        let registration: StrictOfficeRegistration | undefined;
        try { registration = await strict(fresh, own()); expect(registration.snapshot.revision).toBe(1); }
        finally { try { await registration?.releaseNeverExposed(); } finally { fresh.close(); } }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("rolls back actual strict seed when only the relational draft name diverges", async () => {
        await resetGeometry();
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
        let installed = false;
        try {
          await registryDdl("CREATE FUNCTION strict_name_drift() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.name := 'changed relational name'; RETURN NEW; END $$; CREATE TRIGGER strict_name_drift BEFORE INSERT ON office_layout_drafts FOR EACH ROW EXECUTE FUNCTION strict_name_drift()");
          installed = true;
          await expect(strict(binding, own())).rejects.toThrow(generic);
          expect(await countRegistrations()).toBe(0); expect(await geometryCounts()).toEqual({ drafts: 0, pubs: 0, active: 0 });
        } finally {
          binding.close();
          if (installed) await registryDdl("DROP TRIGGER strict_name_drift ON office_layout_drafts; DROP FUNCTION strict_name_drift()");
        }
        const fresh = await prepareBoundOfficeAuthorityStorage(database, expected);
        let registration: StrictOfficeRegistration | undefined;
        try { registration = await strict(fresh, own()); expect(registration.snapshot.revision).toBe(1); }
        finally { try { await registration?.releaseNeverExposed(); } finally { fresh.close(); } }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("refuses actual incompatible active geometry without registering or projecting it", async () => {
        const original = (await database.query("SELECT document FROM office_layout_publications WHERE revision=1")).rows[0].document;
        const unsupported = { ...original, unexpected: { fixture: true } };
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
        try {
          await database.query("UPDATE office_layout_publications SET document=$1::json WHERE revision=1", [JSON.stringify(unsupported)]);
          await expect(strict(binding, own())).rejects.toThrow(generic);
          expect(await countRegistrations()).toBe(0);
          expect((await database.query("SELECT document FROM office_layout_publications WHERE revision=1")).rows[0].document).toEqual(unsupported);
        } finally { binding.close(); await database.query("UPDATE office_layout_publications SET document=$1::json WHERE revision=1", [JSON.stringify(original)]); }
      }, 20000);

      it.each(["T", "E"] as const)("rejects actual strict dirty %s checkout before any SQL or prior-borrower commit", async status => {
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
        let seen: ReturnType<typeof watchCheckout> | undefined;
        const id = "strict-poison-" + status;
        try {
          const dirty = await poisonReleasedTransaction(actualCheckout(), id, status);
          seen = watchCheckout(dirty);
          await expect(strict(binding, own())).rejects.toThrow(generic);
          expect(seen.statements).toEqual([]); seen.restore();
          await expectSentinelAbsent(id); await expectNewIdleSocket(actualCheckout(), dirty);
          expect(await countRegistrations()).toBe(0);
        } finally { seen?.restore(); binding.close(); }
      }, 20000);

      it("refuses actual strict original registry replacement before first observation and never deletes the copied token", async () => {
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
        let registration: StrictOfficeRegistration | undefined, token: string | undefined;
        try {
          registration = await strict(binding, own());
          token = await onlySyntheticToken();
          await replaceRegistryCopyingOwnToken();
          expect(await registration.witness.observe()).toBe("lost");
          await expect(registration.releaseNeverExposed()).rejects.toThrow(generic);
          expect(registration.state).toBe("lost"); expect(await tokens()).toEqual([token]);
        } finally {
          binding.close();
          if (token && (await tokens()).includes(token)) await cleanupExact(token);
          else if (registration?.state === "owned") throw Error("Disposable ownership cleanup lacks exact token");
        }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("cancels strict startup before actual COMMIT dispatch and rolls back registration", async () => {
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected), layout = own();
        const reached = deferred<void>(), response = deferred<void>();
        let identities = 0, pending: Promise<StrictOfficeRegistration> | undefined;
        const seen = await watchNextCheckout(async sql => {
          if (sql.includes("server_version_num") && ++identities === 2) { reached.resolve(); await response.promise; }
        });
        try {
          pending = strict(binding, layout);
          await Promise.race([reached.promise, pending.then(() => { throw Error("Strict final identity not held"); })]);
          layout.stopWrites(); response.resolve(); await expect(pending).rejects.toThrow(generic);
          expect(seen.statements.some(sql => sql.includes("INSERT INTO") && sql.includes(".office_layout_processes"))).toBe(true);
          expect(seen.statements).not.toContain("COMMIT");
          seen.restore(); expect(await countRegistrations()).toBe(0); expect(layout.accepting).toBe(false);
        } finally { response.resolve(); try { await pending?.catch(() => {}); } finally { seen.restore(); binding.close(); } }
      }, 20000);

      it("retains only stopping exact ownership after local cancellation during a held actual committed receipt", async () => {
        const binding = await prepareBoundOfficeAuthorityStorage(database, expected), layout = own();
        const reached = deferred<void>(), response = deferred<void>();
        let pending: Promise<StrictOfficeRegistration> | undefined, registration: StrictOfficeRegistration | undefined;
        const seen = await watchNextCheckout(async sql => { if (sql === "COMMIT") { reached.resolve(); await response.promise; } });
        try {
          pending = strict(binding, layout);
          await Promise.race([reached.promise, pending.then(() => { throw Error("Strict COMMIT not held"); })]);
          layout.stopWrites(); response.resolve(); registration = await pending;
          expect(seen.statements.filter(sql => sql === "COMMIT")).toHaveLength(1);
          seen.restore(); expect(registration.state).toBe("stopping"); expect(layout.accepting).toBe(false);
          expect(await registration.witness.observe()).toBe("lost");
          expect(await countRegistrations()).toBe(1);
        } finally {
          response.resolve();
          try { registration ??= await pending?.catch(() => undefined); seen.restore(); await registration?.releaseNeverExposed(); }
          finally { seen.restore(); binding.close(); }
        }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("does not adopt or automatically remove a real strict committed registration whose receipt is late", async () => {
        let mono = 1000;
        const binding = await prepareBoundOfficeAuthorityStorage(database, { ...expected, monotonicNow: () => mono }), layout = own();
        const reached = deferred<void>(), response = deferred<void>();
        let pending: Promise<StrictOfficeRegistration> | undefined, token: string | undefined;
        const seen = await watchNextCheckout(async sql => { if (sql === "COMMIT") { reached.resolve(); await response.promise; } });
        try {
          expect(await countRegistrations()).toBe(0);
          pending = strict(binding, layout);
          await Promise.race([reached.promise, pending.then(() => { throw Error("Strict COMMIT not held"); })]);
          // Actual COMMIT has completed while its driver acknowledgement is held.
          // Record only this exact known synthetic registration for disposal.
          token = await onlySyntheticToken();
          mono += 8000; response.resolve(); await expect(pending).rejects.toThrow(generic);
          expect(seen.statements.filter(sql => sql === "COMMIT")).toHaveLength(1);
          expect(seen.statements.some(sql => sql.startsWith("DELETE"))).toBe(false);
          seen.restore(); expect(await countRegistrations()).toBe(1); expect(layout.accepting).toBe(false);
          await expect(layout.initialize(buildDefaultBuilding())).rejects.toThrow(); await expect(layout.releaseProcess()).rejects.toThrow();
        } finally {
          response.resolve();
          try { await pending?.catch(() => {}); }
          finally { seen.restore(); binding.close(); if (token && (await tokens()).includes(token)) await cleanupExact(token); } // exact fixture-only cleanup
        }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      it("strict exact never-exposed release preserves unrelated actual registration and refuses missing own token", async () => {
        for (const missing of [false, true]) {
          const binding = await prepareBoundOfficeAuthorityStorage(database, expected);
          let registration: StrictOfficeRegistration | undefined, ordinary: VersionedLayouts | undefined;
          try {
            registration = await strict(binding, own());
            const token = await onlySyntheticToken();
            ordinary = await layouts(); // mixed legacy runtime is explicitly unsupported, tested only to prove release specificity
            const other = (await tokens()).filter(row => row !== token);
            expect(other).toHaveLength(1);
            if (missing) await cleanupExact(token);
            const release = registration.releaseNeverExposed();
            if (missing) await expect(release).rejects.toThrow(generic); else await release;
            expect(registration.releaseNeverExposed()).toBe(release);
            expect(await tokens()).toEqual(other);
          } finally { try { if (registration?.state === "owned") await registration.releaseNeverExposed(); } finally { binding.close(); if (ordinary) await drain(ordinary); } }
          expect(await countRegistrations()).toBe(0);
        }
      }, 20000);

      it("never repeats a real exact strict removal after its committed receipt crosses the deadline", async () => {
        let mono = 1000;
        const binding = await prepareBoundOfficeAuthorityStorage(database, { ...expected, monotonicNow: () => mono });
        const reached = deferred<void>(), response = deferred<void>();
        let registration: StrictOfficeRegistration | undefined, ordinary: VersionedLayouts | undefined;
        let seen: Awaited<ReturnType<typeof watchNextCheckout>> | undefined, pending: Promise<void> | undefined;
        try {
          registration = await strict(binding, own()); const [token] = await tokens();
          ordinary = await layouts(); const other = (await tokens()).filter(row => row !== token); expect(other).toHaveLength(1);
          seen = await watchNextCheckout(async sql => { if (sql === "COMMIT") { reached.resolve(); await response.promise; } });
          pending = registration.releaseNeverExposed();
          await Promise.race([reached.promise, pending.then(() => { throw Error("Strict removal COMMIT not held"); })]);
          mono += 8000; response.resolve(); await expect(pending).rejects.toThrow(generic);
          expect(registration.state).toBe("lost"); expect(registration.releaseNeverExposed()).toBe(pending);
          expect(seen.statements.filter(sql => sql.startsWith("DELETE FROM"))).toHaveLength(1);
          seen.restore(); expect(await tokens()).toEqual(other);
        } finally {
          response.resolve();
          try { await pending?.catch(() => {}); seen?.restore(); if (registration?.state === "owned") await registration.releaseNeverExposed(); }
          finally { seen?.restore(); binding.close(); if (ordinary) await drain(ordinary); }
        }
        expect(await countRegistrations()).toBe(0);
      }, 20000);

      describe("private process ownership on the exact strict binding", () => {
        async function managed() {
          let mono = 1000;
          const options = { ...expected, roles: { ...expected.roles }, monotonicNow: () => mono };
          const binding = await prepareBoundOfficeAuthorityStorage(database, options);
          const registration = await strict(binding, own());
          function reserve() { return prepareOfficeProcessOwnership(binding, registration); }
          async function open() {
            const lifetime = reserve();
            // Test-only observation of the receiver of the real empty refresh.
            // There is no production accessor for a usable authority.
            const spy = vi.spyOn(OfficeAuthority.prototype, "refresh");
            try {
              expect(await lifetime.start()).toBe(true);
              return { lifetime, authority: spy.mock.contexts.at(-1) as OfficeAuthority };
            } finally { spy.mockRestore(); }
          }
          return { binding, registration, options, reserve, open, advance: (ms: number) => { mono += ms; } };
        }

        it("claims one genuine committed owner, fences retained repository references and bootstraps an actual empty subject read", async () => {
          const f = await managed(), other = await prepareBoundOfficeAuthorityStorage(database, expected);
          const retained = f.binding.repository.read;
          const seen = await watchNextCheckout();
          try {
            expect(() => prepareOfficeProcessOwnership({ ...f.binding }, f.registration)).toThrow(generic);
            expect(() => prepareOfficeProcessOwnership(f.binding, { ...f.registration })).toThrow(generic);
            expect(() => prepareOfficeProcessOwnership(other, f.registration)).toThrow(generic);
            // No policy can be supplied at claim time or swapped after binding.
            f.options.issuer = "https://other.example.test";
            f.options.roles.company = () => "member";
            f.options.monotonicNow = () => Number.NaN;
            const { lifetime, authority } = await f.open();
            expect(() => f.reserve()).toThrow(generic);
            await expect(retained(member)).rejects.toThrow(generic);
            await expect(f.binding.repository.recordVerifiedAdmission(member)).rejects.toThrow(generic);
            await expect(f.registration.releaseNeverExposed()).rejects.toThrow(generic);
            expect(seen.statements.filter(registryRead)).toHaveLength(1);
            expect(seen.statements.filter(sql => sql.includes("subject = ANY"))).toHaveLength(1);
            expect(seen.statements.filter(sql => sql === "COMMIT")).toHaveLength(2);
            expect(seen.statements.some(sql => /^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false);
            const actor = await authority.prepareVerifiedCompanyAdmission(owner);
            expect(actor).toMatchObject({ kind: "admitted", stamp: { role: "superadmin" } });
            expect(lifetime.ready).toBe(true);
            lifetime.close(); lifetime.close();
            await expect(retained(member)).rejects.toThrow(generic);
            await f.registration.releaseNeverExposed();
            expect(await countRegistrations()).toBe(0);
          } finally { seen.restore(); f.binding.close(); other.close(); }
        }, 20000);

        it("refuses managed ownership after actual ordinary subject use both in flight and settled", async () => {
          const f = await managed(), entered = deferred<void>(), held = deferred<void>();
          const seen = await watchNextCheckout(async sql => {
            if (sql.startsWith("SELECT subject, enabled")) { entered.resolve(); await held.promise; }
          });
          const read = f.binding.repository.read(member);
          try {
            await Promise.race([entered.promise, read.then(() => { throw Error("Expected held private read"); })]);
            expect(f.reserve).toThrow(generic);
            held.resolve(); await read;
            expect(f.reserve).toThrow(generic);
            await f.registration.releaseNeverExposed();
          } finally { held.resolve(); await read.catch(() => {}); seen.restore(); f.binding.close(); }
        }, 20000);

        it("refuses initial managed observation under a real layout lock and preserves the exact cleanup capability", async () => {
          const f = await managed(), lifetime = f.reserve(), locker = await actualCheckout()();
          try {
            await locker.query("BEGIN");
            await locker.query("SELECT pg_catalog.pg_advisory_xact_lock($1)", [LAYOUT_TRANSACTION_LOCK]);
            expect(await lifetime.start()).toBe(false);
            expect(f.registration.state).toBe("stopping");
            await locker.query("ROLLBACK");
            expect(await lifetime.start()).toBe(false);
            expect(await countRegistrations()).toBe(1);
            await f.registration.releaseNeverExposed();
            expect(await countRegistrations()).toBe(0);
          } finally { locker.release(true); lifetime.close(); f.binding.close(); }
        }, 20000);

        it("retires the managed lifetime after a second real process registers and preserves that unrelated token", async () => {
          const f = await managed(), { lifetime, authority } = await f.open();
          const original = await onlySyntheticToken(), sibling = await layouts();
          try {
            const others = (await tokens()).filter(token => token !== original);
            expect(others).toHaveLength(1);
            expect(await f.registration.witness.observe()).toBe("lost");
            expect(lifetime.ready).toBe(false);
            expect(await authority.refresh()).toBe(false);
            expect(f.registration.state).toBe("stopping");
            await f.registration.releaseNeverExposed();
            expect(await tokens()).toEqual(others);
          } finally { lifetime.close(); f.binding.close(); await drain(sibling); }
        }, 20000);

        it("requires a stopped owner and a quiescent real subject checkout before exact never-exposed removal", async () => {
          const f = await managed(), { lifetime, authority } = await f.open();
          const entered = deferred<void>(), held = deferred<void>();
          const seen = await watchNextCheckout(async sql => {
            if (sql.includes("subject = ANY")) { entered.resolve(); await held.promise; }
          });
          const pending = authority.refresh();
          try {
            await Promise.race([entered.promise, pending.then(() => { throw Error("Expected held subject read"); })]);
            lifetime.close();
            await expect(f.registration.releaseNeverExposed()).rejects.toThrow(generic);
            expect(f.registration.state).toBe("stopping");
            held.resolve();
            expect(await pending).toBe(false);
            expect(seen.statements).not.toContain("COMMIT");
            seen.restore();
            await f.registration.releaseNeverExposed();
            expect(await countRegistrations()).toBe(0);
          } finally { held.resolve(); await pending.catch(() => {}); seen.restore(); lifetime.close(); f.binding.close(); }
        }, 20000);

        async function admit(authority: OfficeAuthority, subject: string) {
          const receipt = await authority.prepareVerifiedCompanyAdmission(subject);
          if (receipt.kind !== "admitted") throw Error("Missing synthetic admission");
          return { sub: subject, role: receipt.stamp.role, exp: Math.floor(Date.now() / 1000) + 3600,
            officeRevision: receipt.stamp.officeRevision, officeLoginId: receipt.stamp.officeLoginId };
        }

        it("preserves registration when a real committed access change loses acknowledgement during synchronous retirement", async () => {
          const f = await managed(), { lifetime, authority } = await f.open();
          const original = await onlySyntheticToken();
          const subject = companyId(issuer, "managed-retirement");
          try {
            const actor = await admit(authority, owner), target = await admit(authority, subject);
            const retired = vi.fn(lifetime.close);
            expect((await authority.acquire(target, retired)).kind).toBe("authorized");
            expect(await authority.change(actor, subject, target.officeRevision, false)).toEqual({ kind: "unavailable" });
            expect(retired).toHaveBeenCalledOnce();
            expect(lifetime.ready).toBe(false);
            expect((await database.query("SELECT enabled FROM office_subject_authority WHERE subject=$1", [subject])).rows)
              .toEqual([{ enabled: false }]);
            await expect(f.registration.releaseNeverExposed()).rejects.toThrow(generic);
            expect(await tokens()).toEqual([original]);
            await cleanupExact(original);
          } finally { lifetime.close(); f.binding.close(); }
        }, 20000);

        async function expireDuring(stage: "admission" | "change" | "insert" | "commit") {
          const f = await managed(), { lifetime, authority } = await f.open();
          const subject = companyId(issuer, "managed-" + stage);
          const original = await onlySyntheticToken();
          const session = await admit(authority, owner);
          const initial = stage === "change" ? await admit(authority, subject) : undefined;
          // Refresh subject health eight seconds into the process proof.
          // The transaction and subject health both have time remaining at
          // the instant the independent ten-second ownership proof expires.
          f.advance(8000);
          expect(await authority.refresh()).toBe(true);
          const entered = deferred<void>(), held = deferred<void>();
          let reads = 0;
          const seen = await watchNextCheckout(async sql => {
            if (sql.startsWith("SELECT subject, enabled")) reads++;
            if ((stage === "admission" && reads === 1) || (stage === "change" && reads === 2) ||
                (stage === "insert" && sql.startsWith("INSERT INTO office_subject_authority")) ||
                (stage === "commit" && sql === "COMMIT")) {
              entered.resolve(); await held.promise;
            }
          });
          const pending = initial ? authority.change(session, subject, initial.officeRevision, false) :
            authority.prepareVerifiedCompanyAdmission(subject);
          try {
            await Promise.race([entered.promise, pending.then(() => { throw Error("Expected held managed receipt"); })]);
            f.advance(2000);
            // No status poll or timer drives retirement. The executor must
            // observe the expired proof when the held receipt arrives.
            held.resolve();
            expect(await pending).toEqual({ kind: "unavailable" });
            expect(lifetime.ready).toBe(false);
            expect(await authority.prepareVerifiedCompanyAdmission(subject)).toEqual({ kind: "unavailable" });
            const sent = seen.statements;
            expect(sent.filter(sql => sql.startsWith("INSERT INTO office_subject_authority"))).toHaveLength(
              stage === "commit" || stage === "insert" ? 1 : 0);
            expect(sent.filter(sql => sql.startsWith("UPDATE office_subject_authority"))).toHaveLength(0);
            expect(sent.filter(sql => sql === "COMMIT")).toHaveLength(stage === "commit" ? 1 : 0);
            seen.restore();
            const actual = await database.query("SELECT enabled FROM office_subject_authority WHERE subject=$1", [subject]);
            expect(actual.rows).toEqual(stage === "commit" || stage === "change" ? [{ enabled: true }] : []);
            if (stage === "commit") {
              await expect(f.registration.releaseNeverExposed()).rejects.toThrow(generic);
              expect(await tokens()).toEqual([original]);
              await cleanupExact(original); // verified disposable fixture only
            } else {
              await f.registration.releaseNeverExposed();
            }
            expect(await countRegistrations()).toBe(0);
          } finally { held.resolve(); await pending.catch(() => {}); seen.restore(); lifetime.close(); f.binding.close(); }
        }
        it("does not dispatch a managed INSERT after the actual locked admission read crosses ownership expiry", () => expireDuring("admission"), 20000);
        it("does not dispatch a managed UPDATE after the actual target read crosses ownership expiry", () => expireDuring("change"), 20000);
        it("does not dispatch a managed COMMIT after an actual insert crosses ownership expiry", () => expireDuring("insert"), 20000);
        it("never adopts or replays a late real managed mutation COMMIT and keeps exact removal ineligible", () => expireDuring("commit"), 20000);
      });
    });
  });
});
