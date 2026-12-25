// Dedicated disposable literal-loopback PostgreSQL authority DB; all synthetic
// identities and grant secrets, explicit reviewed migrations, no real provider.
// Committed rows remain only in random private schema for CI DB disposal.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";
import { testPostgresConfig } from "../../persistence/postgres-test-config";
import { companyId } from "../company/identity";
import { PostgresAuthorityTransactions, PostgresOfficeAuthorityRepository, type OfficeAccess,
  type AuthorityClient, type AuthorityPool } from "../authority/office-authority.repository";
import { inspectOfficeAuthoritySchema } from "../authority/office-authority-schema";
import { PostgresOwnedCalendarGrants, PostgresCalendarGrantTransactions,
  type CalendarGrantMutation, type CalendarGrantOwner } from "./owned-calendar-grants";

const configured = process.env.TEST_AUTHORITY_DATABASE_URL;
const issuer = "https://fixture.example.test";
const officeOwner = companyId(issuer, "fixture-owner");
const member = companyId(issuer, "fixture-member");
const member2 = companyId(issuer, "fixture-member-2");
const secret = "synthetic-calendar-storage-key-not-for-deployment";
const newId = () => randomBytes(32).toString("base64url");
const now = () => Date.now();
const intent = () => ({ id: newId(), expiresAt: now() + 60_000 });
const owner = (access: OfficeAccess, current = () => true): CalendarGrantOwner => ({
  subject: access.subject, officeRevision: access.revision, officeLoginId: newId(), expiresAt: now()+120_000, current,
});
const token1 = { refreshToken: "fake-provider-token-one", scope: "calendar.readonly" };
const token2 = { refreshToken: "fake-provider-token-two", scope: "calendar.readonly" };
const ok = (result: CalendarGrantMutation) => {
  if (result.kind !== "ok") throw Error("Expected successful Calendar grant mutation");
  return result.status;
};
const reviewed = [
  ["office-authority.sql", "5766a09b2fb33a199665aa33a9844ba484144133efbad0c73c3d7574c64ccc03"],
  ["office-calendar-grants.sql", "59f19e49ffcba1af7e2001d8e63bff3ca5ab6baf25f826c0ac4fb418f870b235"],
] as const;
interface Hooks { started?(statement: string): void; finished?(statement: string): void }

async function fixture(exercise: (store: PostgresOwnedCalendarGrants, authority: PostgresOfficeAuthorityRepository,
  pool: Pool, schema: string, hooks: Hooks, authorityTx: PostgresAuthorityTransactions) => Promise<void>) {
  const config = testPostgresConfig(configured!);
  if (!["127.0.0.1","::1"].includes(config.host ?? "") ||
      !/^pixeloffice_authority_test_[a-z0-9_]+$/.test(config.database ?? "")) throw Error("Requires a separate disposable authority test DB");
  const sql = await Promise.all(reviewed.map(async ([file, hash]) => {
    const data = (await readFile(new URL("../../../db/" + file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
    if (createHash("sha256").update(data).digest("hex") !== hash) throw Error("Unreviewed fixture migration");
    return data;
  }));
  const schema = "pocal_" + randomBytes(12).toString("hex");
  const pool = new Pool({ ...config, max: 4, options: "-c search_path="+schema+",pg_temp",
    connectionTimeoutMillis: 8000, query_timeout: 15000, statement_timeout: 12000, lock_timeout: 8000 });
  pool.on("error", () => {});
  pool.on("connect", c => c.on("error", () => {}));
  const hooks: Hooks = {};
  const clients = new Set<PoolClient>();
  let stage = "identity";
  try {
    const creator = await pool.connect();
    clients.add(creator);
    try {
      const { rows } = await creator.query(
        "SELECT current_database() AS db,current_user AS role,rolsuper,rolcreatedb,rolcreaterole FROM pg_catalog.pg_roles WHERE rolname=current_user");
      if (rows.length !== 1 || rows[0].db !== config.database || rows[0].role !== config.user ||
          rows[0].rolsuper || rows[0].rolcreatedb || rows[0].rolcreaterole) throw Error();
      await creator.query("BEGIN");
      stage = "reviewed migration";
      await creator.query('CREATE SCHEMA "'+schema+'"');
      const ns = await creator.query("SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname=$1 AND pg_catalog.current_schema()=$1 AND pg_catalog.pg_get_userbyid(n.nspowner)=current_user",[schema]);
      if (ns.rows.length !== 1) throw Error();
      for (const migration of sql) await creator.query(migration);
      await creator.query("COMMIT");
    } catch (error) { await creator.query("ROLLBACK").catch(() => {}); throw error; }
    finally { clients.delete(creator); creator.release(); }
    const adapter: AuthorityPool = { async connect(): Promise<AuthorityClient> {
      const c = await pool.connect();
      clients.add(c);
      return {
        query: async <R extends QueryResultRow>(statement: string, params?: readonly unknown[]) => {
          const p = c.query<R>(statement, params ? [...params] : []);
          hooks.started?.(statement);
          const result = await p;
          hooks.finished?.(statement);
          return result;
        },
        release: destroy => { clients.delete(c); c.release(destroy); },
      };
    }};
    const authorityTx = new PostgresAuthorityTransactions(adapter);
    const authority = new PostgresOfficeAuthorityRepository(authorityTx, issuer, [officeOwner]);
    const store = new PostgresOwnedCalendarGrants(new PostgresCalendarGrantTransactions(adapter),
      { schema, issuer, officeNamespace: "fixture-office", encryptionSecret: secret });
    stage = "exercise contract";
    await exercise(store, authority, pool, schema, hooks, authorityTx);
  } catch (e) {
    if (e instanceof Error && e.name === "AssertionError") throw e;
    throw Error("Disposable Calendar grant PostgreSQL fixture: "+stage);
  } finally {
    for (const c of clients) c.release(true);
    await pool.end();
  }
}

describe.skipIf(!configured)("disposable PostgreSQL owned Calendar grant contract", () => {
  it("installs both reviewed migrations while preserving the unchanged exact authority schema attestation", () => fixture(async (_store, authority, _pool, schema, _hooks, tx) => {
    expect(await inspectOfficeAuthoritySchema(tx,schema)).toEqual({ready:true});
    await authority.recordVerifiedAdmission(member);
    expect(await inspectOfficeAuthoritySchema(tx,schema)).toEqual({ready:true});
  }), 20000);

  it("skips orphan candidates with a bounded cursor and never reattaches an old grant after fresh admission", () => fixture(async (store, authority, pool, schema) => {
    const [first, second] = [member,member2].sort();
    const firstAccess=await authority.recordVerifiedAdmission(first);
    const old=owner(firstAccess), live=owner(await authority.recordVerifiedAdmission(second));
    for (const o of [old,live]) {
      const attempt=intent();ok(await store.begin(o,null,attempt));ok(await store.install(o,attempt.id,token1));
    }
    const accepted=await store.readGrant(first);
    const pending=intent(), status=ok(await store.status(old));
    ok(await store.begin(old,status.version,pending));
    // Adversarial deletion is deliberately NOT an application path. Only
    // this synthetic disposable fixture may delete a test authority row.
    await pool.query('DELETE FROM "'+schema+'".office_subject_authority WHERE subject=$1',[first]);
    expect(await store.readGrant(first)).toBeNull();
    expect(await store.status(old)).toEqual({kind:"denied"});
    expect(await store.install(old,pending.id,token2)).toEqual({kind:"denied"});
    expect(await store.intentCurrent(old,pending.id)).toBe(false);
    expect(await store.retireGrant(first,accepted!.version)).toBe(false);
    const orphan=await store.connectedSubjects(null,1);
    expect(orphan).toEqual({subjects:[],next:first});
    expect(await store.connectedSubjects(orphan.next,1)).toEqual({subjects:[second],next:null});
    const freshAccess=await authority.recordVerifiedAdmission(first);
    expect(BigInt(freshAccess.revision)).toBeGreaterThan(BigInt(firstAccess.revision));
    const fresh=owner(freshAccess);
    expect(await store.readGrant(first)).toBeNull();
    expect(await store.status(old)).toEqual({kind:"denied"});
    expect(await store.install(old,pending.id,token2)).toEqual({kind:"denied"});
    expect(await store.intentCurrent(old,pending.id)).toBe(false);
    expect(ok(await store.status(fresh))).toEqual({connected:false,version:null});
    const reconnect=intent();ok(await store.begin(fresh,null,reconnect));ok(await store.install(fresh,reconnect.id,token2));
    expect((await store.readGrant(first))?.refreshToken).toBe(token2.refreshToken);
    expect((await store.readGrant(first))?.version).not.toBe(accepted?.version);
    expect(await store.retireGrant(first,accepted!.version)).toBe(false);
  }), 20000);

  it("proves exact unexpired owner intent without mutating the real durable grant row", () => fixture(async (store, authority, pool, schema) => {
    const access=await authority.recordVerifiedAdmission(member), a=owner(access), b=owner(access);
    const old=intent(), started=ok(await store.begin(a,null,old));
    const snapshot=async()=>(await pool.query('SELECT * FROM "'+schema+'".office_calendar_grants WHERE subject=$1',[member])).rows;
    const before=await snapshot();
    expect(await store.intentCurrent(a,old.id)).toBe(true);
    expect(await store.intentCurrent(b,old.id)).toBe(false);
    expect(await store.intentCurrent(a,newId())).toBe(false);
    expect(await snapshot()).toEqual(before);
    const newer=intent();ok(await store.begin(b,started.version,newer));
    expect(await store.intentCurrent(a,old.id)).toBe(false);
    expect(await store.intentCurrent(b,newer.id)).toBe(true);
    // Synthetic fixture only, representing a persisted attempt whose wall
    // expiry has elapsed. The subsequent proof must not mutate or revive it.
    await pool.query('UPDATE "'+schema+'".office_calendar_grants SET intent_expires_ms=$2::bigint WHERE subject=$1',[member,now()-1]);
    const expired=await snapshot();
    expect(await store.intentCurrent(b,newer.id)).toBe(false);
    expect(await snapshot()).toEqual(expired);
  }),20000);

  it("invokes the real mutation fence only for matched changes and refuses a retired owner before any write", () => fixture(async (store, authority, pool, schema) => {
    const access=await authority.recordVerifiedAdmission(member), a=owner(access), b=owner(access);
    const first=intent(), second=intent();
    let matched=0;
    const fence=()=>{matched++;return true;};
    const empty=await store.disconnect(a,null,fence);
    expect(ok(empty)).toEqual({connected:false,version:null});expect(matched).toBe(0);
    const started=ok(await store.begin(a,null,first,fence));expect(matched).toBe(1);
    expect((await store.begin(b,null,second,fence)).kind).toBe("conflict");expect(matched).toBe(1);
    expect((await store.install(b,first.id,token1,fence)).kind).toBe("conflict");expect(matched).toBe(1);
    const snapshot=async()=>(await pool.query('SELECT * FROM "'+schema+'".office_calendar_grants WHERE subject=$1',[member])).rows;
    const pending=await snapshot();
    expect(await store.install(a,first.id,token1,()=>false)).toEqual({kind:"denied"});
    expect(await snapshot()).toEqual(pending);
    const connected=ok(await store.install(a,first.id,token1,fence));expect(matched).toBe(2);
    expect((await store.disconnect(b,started.version,fence)).kind).toBe("conflict");expect(matched).toBe(2);
    let active=true;
    const c=owner(access,()=>active);
    const beforeDisconnect=await snapshot();
    expect(await store.disconnect(c,connected.version,()=>{active=false;return true;})).toEqual({kind:"denied"});
    expect(await snapshot()).toEqual(beforeDisconnect);
    const removed=ok(await store.disconnect(b,connected.version,fence));expect(matched).toBe(3);
    expect(removed.connected).toBe(false);
    expect(ok(await store.disconnect(a,removed.version,fence))).toEqual(removed);expect(matched).toBe(3);
  }),20000);

  it("atomically binds accepted grants to stable subject and latest owner-specific intent, denies stale disconnect", () => fixture(async (store, authority, pool, schema) => {
    const access = await authority.recordVerifiedAdmission(member);
    const a = owner(access), b = owner(access), other = owner(await authority.recordVerifiedAdmission(member2));
    expect(ok(await store.status(a))).toEqual({ connected: false, version: null });
    const first = intent(), firstStatus = ok(await store.begin(a, null, first));
    expect(firstStatus.connected).toBe(false);
    expect(await store.intentCurrent(a,first.id)).toBe(true);
    expect(await store.intentCurrent(b,first.id)).toBe(false);
    expect((await store.install(b, first.id, token1)).kind).toBe("conflict");
    const second = intent();
    expect((await store.begin(b, null, second)).kind).toBe("conflict");
    const secondStatus = ok(await store.begin(b, firstStatus.version, second));
    expect(secondStatus.version).not.toBe(firstStatus.version);
    expect(await store.intentCurrent(a,first.id)).toBe(false);
    expect(await store.intentCurrent(b,second.id)).toBe(true);
    expect(await store.intentCurrent(other,second.id)).toBe(false);
    expect(await store.cancelIntent({ subject: member, revision: access.revision, loginId: a.officeLoginId,id:first.id })).toBe(false);
    expect((await store.install(a, first.id, token1)).kind).toBe("conflict");
    expect((await store.install(other, second.id, token1)).kind).toBe("conflict");
    const accepted = ok(await store.install(b, second.id, token1));
    expect(accepted.connected).toBe(true);
    expect(await store.intentCurrent(b,second.id)).toBe(false);
    expect(ok(await store.status(a))).toEqual(accepted);
    expect((await store.install(b, second.id, token1)).kind).toBe("conflict");
    const original = await store.readGrant(member);
    expect(original).toMatchObject({ subject: member, revision: access.revision, refreshToken: token1.refreshToken });
    expect(await store.readGrant(member2)).toBeNull();
    const raw = await pool.query('SELECT grant_ciphertext FROM "'+schema+'".office_calendar_grants WHERE subject=$1',[member]);
    expect(raw.rows[0].grant_ciphertext).toMatch(/^v2:/);
    expect(raw.rows[0].grant_ciphertext).not.toContain(token1.refreshToken);
    const third = intent(), thirdStatus = ok(await store.begin(a, accepted.version, third));
    expect(thirdStatus.connected).toBe(true); // accepted grant survives other tab enrollment
    expect((await store.disconnect(b, accepted.version)).kind).toBe("conflict");
    expect(await store.cancelIntent({ subject: member, revision: access.revision, loginId: b.officeLoginId,id:third.id })).toBe(false);
    expect(await store.retireGrant(member, original!.version)).toBe(true); // newer pending intent survives old grant rejection
    const replacementStatus = ok(await store.install(a, third.id, token2));
    const replacement = await store.readGrant(member);
    expect(replacement?.refreshToken).toBe(token2.refreshToken);
    expect(replacement?.version).not.toBe(original?.version);
    expect(await store.retireGrant(member, original!.version)).toBe(false);
    expect((await store.disconnect(b, thirdStatus.version)).kind).toBe("conflict");
    expect(ok(await store.disconnect(b, replacementStatus.version)).connected).toBe(false);
    expect(await store.readGrant(member)).toBeNull();
    expect(await store.connectedSubjects(null, 1)).toEqual({ subjects: [], next: null });
  }), 20000);

  it("atomically excludes disabled and superseded authority revisions from grants and paged index", () => fixture(async (store, authority) => {
    const admin = await authority.recordVerifiedAdmission(officeOwner);
    const access = await authority.recordVerifiedAdmission(member), access2 = await authority.recordVerifiedAdmission(member2);
    const a = owner(access), b = owner(access2);
    for (const o of [a,b]) {
      const attempt = intent(); ok(await store.begin(o,null,attempt)); ok(await store.install(o,attempt.id,token1));
    }
    const p1 = await store.connectedSubjects(null,1);
    expect(p1.subjects).toHaveLength(1);
    expect(p1.next).toBe(p1.subjects[0]);
    expect((await store.connectedSubjects(p1.next,1)).subjects).toHaveLength(1);
    const actor = { subject: admin.subject, revision: admin.revision, expiresAt: now()+60_000, expiresMono: Math.floor(performance.now())+60_000 };
    const blocked = await authority.change({ actor,target:member,expectedRevision:access.revision,enabled:false });
    expect(blocked.kind).toBe("changed");
    expect(await store.readGrant(member)).toBeNull();
    expect(ok(await store.status(b)).connected).toBe(true);
    expect(await store.status(a)).toEqual({ kind:"denied" });
    expect(await store.connectedSubjects(null,10)).toEqual({ subjects:[member2],next:null });
    if (blocked.kind !== "changed") throw Error();
    const enabled = await authority.change({ actor,target:member,expectedRevision:blocked.access.revision,enabled:true });
    if (enabled.kind !== "changed") throw Error();
    const fresh = owner(enabled.access);
    expect(await store.readGrant(member)).toBeNull();
    expect(ok(await store.status(fresh))).toEqual({ connected:false,version:null });
    expect(await store.status(a)).toEqual({ kind:"denied" });
    const attempt = intent(); ok(await store.begin(fresh,null,attempt));ok(await store.install(fresh,attempt.id,token2));
    expect((await store.readGrant(member))?.refreshToken).toBe(token2.refreshToken);
  }), 20000);

  it("rolls back a real grant write when the initiating owner retires before commit dispatch", () => fixture(async (store, authority, _pool, _schema, hooks) => {
    let current = true;
    const access = await authority.recordVerifiedAdmission(member);
    const a = owner(access, () => current), b = owner(access);
    const attempt = intent(), started = ok(await store.begin(a,null,attempt));
    hooks.finished = statement => { if (statement.trimStart().startsWith("UPDATE") && statement.includes("office_calendar_grants")) current = false; };
    try { expect(await store.install(a,attempt.id,token1)).toEqual({ kind:"denied" }); }
    finally { hooks.finished = undefined; }
    expect(await store.readGrant(member)).toBeNull();
    expect(ok(await store.status(b))).toEqual(started);
    expect(await store.cancelIntent({ subject:member,revision:access.revision,loginId:a.officeLoginId,id:attempt.id })).toBe(true);
    expect(ok(await store.status(b)).connected).toBe(false);
    expect((await store.install(b,attempt.id,token1)).kind).toBe("conflict");
  }), 20000);

  it("serializes actual concurrent grant intent CAS through the durable authority subject lock", () => fixture(async (store, authority, pool, schema, hooks) => {
    const access = await authority.recordVerifiedAdmission(member), a = owner(access), b = owner(access);
    const blocker = await pool.connect();
    await blocker.query("BEGIN");
    await blocker.query('SELECT subject FROM "'+schema+'".office_subject_authority WHERE subject=$1 FOR UPDATE',[member]);
    let arrivals = 0, reached!: () => void;
    const both = new Promise<void>(resolve => { reached=resolve; });
    hooks.started = statement => { if (statement.includes("office_subject_authority") && statement.includes("FOR UPDATE") && ++arrivals===2) reached(); };
    const operations = Promise.allSettled([store.begin(a,null,intent()),store.begin(b,null,intent())]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failure: unknown;
    try { await Promise.race([both,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("Missing lock contention")),1300);})]); }
    catch (error) { failure=error; }
    finally {
      if(timer) clearTimeout(timer);
      hooks.started=undefined;
      await blocker.query("COMMIT").catch(error=>{failure??=error;});
      blocker.release();
    }
    const results=await operations;
    if(failure) throw failure;
    expect(arrivals).toBe(2);
    expect(results.map(r=>r.status)).toEqual(["fulfilled","fulfilled"]);
    expect(results.flatMap(r=>r.status==="fulfilled"?[r.value.kind]:[]).sort()).toEqual(["conflict","ok"]);
  }), 20000);

  it("fails closed when encrypted storage is corrupted, never accepting plaintext as a legacy migration", () => fixture(async (store, authority, pool, schema) => {
    const a=owner(await authority.recordVerifiedAdmission(member)), attempt=intent();
    ok(await store.begin(a,null,attempt));ok(await store.install(a,attempt.id,token1));
    const plaintext=JSON.stringify({...token1,connectedAtMs:now(),padding:"synthetic fixture only"});
    await pool.query('UPDATE "'+schema+'".office_calendar_grants SET grant_ciphertext=$2 WHERE subject=$1',[member,plaintext]);
    await expect(store.readGrant(member)).rejects.toThrow("Office Calendar grant storage is unavailable");
    await expect(store.status(a)).rejects.toThrow("Office Calendar grant storage is unavailable");
  }), 20000);
});
