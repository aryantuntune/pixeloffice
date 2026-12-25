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
let database: Database, expected: AuthorityBindingOptions, alternateRole: string, authoritySql: string, usersSql: string;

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
});
