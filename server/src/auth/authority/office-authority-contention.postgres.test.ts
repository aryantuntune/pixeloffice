// Real multi-connection transactions, separate from the rollback-only authority
// smoke. Committed synthetic rows are left in an isolated verified namespace
// for the disposable CI database to discard; never use an application DB.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";
import { testPostgresConfig } from "../../persistence/postgres-test-config";
import { companyId } from "../company/identity";
import {
  PostgresAuthorityTransactions, PostgresOfficeAuthorityRepository,
  type AuthorityActor, type AuthorityClient, type AuthorityChangeResult, type OfficeAccess,
} from "./office-authority.repository";

const url = process.env.TEST_AUTHORITY_DATABASE_URL;
const migrationHash = "5766a09b2fb33a199665aa33a9844ba484144133efbad0c73c3d7574c64ccc03";
const issuer = "https://fixture.example.test";
const a = companyId(issuer, "fixture-owner-a");
const b = companyId(issuer, "fixture-owner-b");
const member = companyId(issuer, "fixture-member");
const lock = "SELECT pg_catalog.pg_advisory_xact_lock";
const lockKey = 0x504f_4155;
const actor = (access: OfficeAccess): AuthorityActor => ({
  subject: access.subject, revision: access.revision,
  expiresAt: Date.now() + 60_000, expiresMono: Math.floor(performance.now()) + 60_000,
});

interface Hooks {
  /** Called immediately after issuing the real lock statement. */
  started?(statement: string): void;
  /** Can inject a fault only after a real query succeeds. */
  finished?(statement: string): void;
}

async function fixture(exercise: (repo: PostgresOfficeAuthorityRepository, open: () => Promise<PoolClient>, hooks: Hooks) => Promise<void>) {
  const config = testPostgresConfig(url!);
  if (!["127.0.0.1", "::1"].includes(config.host ?? "") ||
      !/^pixeloffice_authority_test_[a-z0-9_]+$/.test(config.database ?? "")) {
    throw new Error("Requires a separate literal-loopback disposable authority test database");
  }
  const sql = (await readFile(new URL("../../../db/office-authority.sql", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  if (createHash("sha256").update(sql).digest("hex") !== migrationHash) {
    throw new Error("Unreviewed authority test migration");
  }
  const schema = "poauth_concurrent_" + randomBytes(12).toString("hex");
  const pool = new Pool({
    ...config, max: 4, options: "-c search_path=" + schema + ",pg_catalog,pg_temp",
    // Fixture setup/catalog checks should not be what races in the production
    // lock test. Real authority transactions still apply their own 2s lock /
    // 5s statement policy via PostgresAuthorityTransactions.
    connectionTimeoutMillis: 8000, query_timeout: 15000, statement_timeout: 12000, lock_timeout: 8000,
  });
  pool.on("error", () => {});
  pool.on("connect", client => client.on("error", () => {}));
  let namespace: string | undefined;
  const relations = new Map<string, string>();
  const hooks: Hooks = {};
  const checkedOut = new Set<PoolClient>();
  async function identity(client: PoolClient) {
    const { rows } = await client.query(
      "SELECT current_database() AS db, current_user AS role, rolsuper, rolcreatedb, rolcreaterole FROM pg_catalog.pg_roles WHERE rolname=current_user",
    );
    if (rows.length !== 1 || rows[0].db !== config.database || rows[0].role !== config.user ||
        rows[0].rolsuper || rows[0].rolcreatedb || rows[0].rolcreaterole) throw Error();
  }
  async function scope(client: PoolClient, tables: boolean) {
    const { rows } = await client.query(
      "SELECT n.oid::text AS id FROM pg_catalog.pg_namespace n WHERE n.nspname=$1 AND pg_catalog.current_schema()=$1 AND pg_catalog.pg_get_userbyid(n.nspowner)=current_user",
      [schema],
    );
    if (rows.length !== 1 || (namespace && rows[0].id !== namespace)) throw Error();
    namespace = rows[0].id;
    if (!tables) return;
    const result = await client.query(
      `SELECT c.relname::text AS name,c.oid::text AS id,c.relkind FROM pg_catalog.pg_class c
       WHERE c.relnamespace=$1::oid AND c.relowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user)
         AND c.relkind IN ('r','S') AND c.relname IN ('office_subject_authority','office_authority_revision_seq')
         AND c.relpersistence='p' AND c.oid=pg_catalog.to_regclass(c.relname::text)`,
      [namespace],
    );
    if (result.rows.length !== 2 || result.rows.some(row => row.relkind !== (row.name === "office_subject_authority" ? "r" : "S") ||
      (relations.has(row.name) && relations.get(row.name) !== row.id))) throw Error();
    for (const row of result.rows) relations.set(row.name, row.id);
  }
  async function open() {
    const c = await pool.connect();
    checkedOut.add(c);
    try { await identity(c); await scope(c, true); return c; }
    catch (error) { checkedOut.delete(c); c.release(true); throw error; }
  }
  function release(c: PoolClient, destroy = false) {
    checkedOut.delete(c); c.release(destroy);
  }
  try {
    const creator = await pool.connect();
    checkedOut.add(creator);
    try {
      await identity(creator);
      await creator.query("BEGIN");
      await creator.query(`CREATE SCHEMA "${schema}"`);
      await scope(creator, false);
      await creator.query(sql);
      await scope(creator, true);
      await creator.query("COMMIT");
    } catch (error) {
      await creator.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { release(creator, true); }
    // Prewarm independent connections before exercising actual simultaneous
    // lock statements; CI connection startup cannot consume the lock deadline.
    const warm = [await open(), await open(), await open()];
    for (const connection of warm) release(connection);
    // Exercise the actual production transaction wrapper with independent
    // real pg clients, checking the private namespace before every checkout.
    const tx = new PostgresAuthorityTransactions({
      async connect(): Promise<AuthorityClient> {
        const c = await open();
        return {
          query: async <R extends QueryResultRow>(statement: string, params?: readonly unknown[]) => {
            const pending = c.query<R>(statement, params ? [...params] : []);
            hooks.started?.(statement);
            const result = await pending;
            hooks.finished?.(statement);
            return result;
          },
          release: destroy => release(c, destroy),
        };
      },
    });
    await exercise(new PostgresOfficeAuthorityRepository(tx, issuer, [a, b]), open, hooks);
  } catch (error) {
    if (error instanceof Error && error.name === "AssertionError") throw error;
    throw new Error("Disposable PostgreSQL authority contention fixture failed");
  } finally {
    for (const client of checkedOut) client.release(true);
    checkedOut.clear();
    await pool.end();
  }
}

function changed(result: AuthorityChangeResult): OfficeAccess {
  if (result.kind !== "changed") throw new Error("Expected verified authority change");
  return result.access;
}

describe.skipIf(!url)("disposable committed PostgreSQL authority transactions", () => {
  it("serializes real concurrent owner changes and leaves exactly one owner enabled", async () => fixture(async (repo, open, hooks) => {
    const first = await repo.recordVerifiedAdmission(a), second = await repo.recordVerifiedAdmission(b);
    const blocker = await open();
    // Hold the exact transaction lock so both real client statements must be
    // in flight before releasing. No scheduler-dependent sleep decides outcome.
    await blocker.query("BEGIN");
    await blocker.query(lock + "($1)", [lockKey]);
    let attempts = 0, arrive!: () => void;
    const bothAttempted = new Promise<void>(resolve => { arrive = resolve; });
    hooks.started = statement => { if (statement.startsWith(lock) && ++attempts === 2) arrive(); };
    const changes = Promise.allSettled([
      repo.change({ actor: actor(first), target: b, expectedRevision: second.revision, enabled: false }),
      repo.change({ actor: actor(second), target: a, expectedRevision: first.revision, enabled: false }),
    ]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let barrierFailure: unknown;
    try {
      await Promise.race([bothAttempted, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Both real lock statements did not start")), 1500);
      })]);
      expect(attempts).toBe(2);
      // Observe real server-side lock contention, not simply JS promises.
      // This is a separate disposable database, so the only contenders on
      // this exact advisory lock are these two fixture transactions.
      const deadline = performance.now() + 1000;
      let waiting = 0;
      do {
        const { rows } = await blocker.query(
          `SELECT count(*)::integer AS waiting FROM pg_catalog.pg_locks
             WHERE locktype='advisory' AND NOT granted
               AND database=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())
               AND classid=0::oid AND objid=$1::oid AND objsubid=1`, [lockKey],
        );
        waiting = rows[0]?.waiting ?? 0;
        if (waiting === 2) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      } while (performance.now() < deadline);
      expect(waiting).toBe(2);
    } catch (error) {
      barrierFailure = error;
    } finally {
      if (timer) clearTimeout(timer);
      hooks.started = undefined;
      try { await blocker.query("COMMIT"); }
      catch (error) { barrierFailure ??= error; await blocker.query("ROLLBACK").catch(() => {}); }
    }
    // Always await both real in-flight transactions before fixture teardown.
    const results = await changes;
    if (barrierFailure) throw barrierFailure;
    expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(results.flatMap(result => result.status === "fulfilled" ? [result.value.kind] : []).sort()).toEqual(["changed", "forbidden"]);
    const remaining = await Promise.all([repo.read(a), repo.read(b)]);
    expect(remaining.filter(value => value?.enabled)).toHaveLength(1);
  }), 20000);

  it("a rolled-back authority write does not leak an enabled/disabled change or consume its expected revision", async () => fixture(async (repo, _open, hooks) => {
    const owner = await repo.recordVerifiedAdmission(a);
    const before = await repo.recordVerifiedAdmission(member);
    const input = { actor: actor(owner), target: member, expectedRevision: before.revision, enabled: false };
    hooks.finished = statement => {
      if (statement.trimStart().startsWith("UPDATE office_subject_authority")) throw Error("synthetic post-write fault");
    };
    await expect(repo.change(input)).rejects.toThrow("Office authorization storage is unavailable");
    hooks.finished = undefined;
    expect(await repo.read(member)).toEqual(before);
    const after = changed(await repo.change(input));
    expect(after.enabled).toBe(false);
    expect(BigInt(after.revision)).toBeGreaterThan(BigInt(before.revision));
    expect(await repo.read(member)).toEqual(after);
  }), 20000);
});
