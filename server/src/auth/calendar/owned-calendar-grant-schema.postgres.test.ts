// Explicit disposable rollback-only local database, reviewed migrations,
// private namespace and synthetic rows only. Exact PG16 catalog contract.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";
import { testPostgresConfig } from "../../persistence/postgres-test-config";
import { companyId } from "../company/identity";
import { inspectOfficeAuthoritySchema } from "../authority/office-authority-schema";
import type { AuthorityQueries, AuthorityTransactions } from "../authority/office-authority.repository";
import { inspectOwnedCalendarGrantSchema, REVIEWED_CALENDAR_GRANT_CHECKS } from "./owned-calendar-grant-schema";

const configured=process.env.TEST_DATABASE_URL;
const migrations=[
  ["office-authority.sql","5766a09b2fb33a199665aa33a9844ba484144133efbad0c73c3d7574c64ccc03"],
  ["office-calendar-grants.sql","59f19e49ffcba1af7e2001d8e63bff3ca5ab6baf25f826c0ac4fb418f870b235"],
] as const;
async function fixture<T>(exercise:(client:PoolClient,schema:string,tx:AuthorityTransactions)=>Promise<T>):Promise<T>{
  const config=testPostgresConfig(configured!);
  if(!["127.0.0.1","::1"].includes(config.host??"") ||
    !/^pixeloffice_repository_test_[a-z0-9_]+$/.test(config.database??""))throw Error("Requires dedicated literal loopback disposable repository DB");
  const sql=await Promise.all(migrations.map(async([file,expected])=>{
    const data=(await readFile(new URL("../../../db/"+file,import.meta.url),"utf8")).replace(/\r\n/g,"\n");
    if(createHash("sha256").update(data).digest("hex")!==expected)throw Error("Unreviewed grant schema fixture migration");
    return data;
  }));
  const pool=new Pool({...config,max:1});
  pool.on("error",()=>{});
  let client:PoolClient|undefined,discard=false,stage="connect";
  try{
    client=await pool.connect();client.on("error",()=>{discard=true;});
    const who=await client.query("SELECT current_database() AS db,current_user AS role,rolsuper,rolcreatedb,rolcreaterole FROM pg_catalog.pg_roles WHERE rolname=current_user");
    if(who.rows.length!==1 || who.rows[0].db!==config.database || who.rows[0].role!==config.user ||
      who.rows[0].rolsuper || who.rows[0].rolcreatedb || who.rows[0].rolcreaterole)throw Error();
    await client.query("BEGIN");
    const schema="pocal_attest_"+randomBytes(12).toString("hex");
    stage="private schema";
    await client.query('CREATE SCHEMA "'+schema+'"');
    await client.query("SELECT pg_catalog.set_config('search_path',pg_catalog.quote_ident($1)||', pg_temp',true)",[schema]);
    const scope=await client.query(
      "SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname=$1 AND pg_catalog.current_schema()=$1 AND pg_catalog.pg_get_userbyid(n.nspowner)=current_user",[schema]);
    if(scope.rows.length!==1)throw Error();
    stage="reviewed migrations";
    for(const migration of sql)await client.query(migration);
    const db:AuthorityQueries={query:<R extends QueryResultRow>(statement:string,params:readonly unknown[]=[])=>client!.query<R>(statement,[...params])};
    const tx:AuthorityTransactions={transaction:operate=>operate(db)};
    stage="catalog fixture";
    return await exercise(client,schema,tx);
  }catch(e){if(e instanceof Error && e.name==="AssertionError")throw e;throw Error("Disposable grant schema fixture: "+stage);}
  finally{if(client){try{await client.query("ROLLBACK");}catch{discard=true;}client.release(discard);}await pool.end();}
}

describe.skipIf(!configured)("disposable PostgreSQL Calendar grant schema attestation",()=>{
  it("pins the actual running PostgreSQL 16 version in both catalog receipts",()=>fixture(async(client,schema,tx)=>{
    const current=await client.query("SELECT pg_catalog.current_setting('server_version_num') AS version");
    expect(current.rows[0].version).toMatch(/^16[0-9]{4}$/);
    const observations:unknown[]=[];
    const observed:AuthorityTransactions={transaction:operate=>tx.transaction(db=>operate({
      query:async <R extends QueryResultRow>(statement:string,params?:readonly unknown[])=>{
        const result=await db.query<R>(statement,params);
        observations.push(result.rows[0]?.server_version_num);
        return result;
      },
    }))};
    expect(await inspectOwnedCalendarGrantSchema(observed,schema)).toEqual({ready:true});
    expect(observations).toEqual([current.rows[0].version,current.rows[0].version]);
  }),20000);
  it("accepts the exact grant schema and unmodified authority schema without reading or changing private synthetic rows",()=>fixture(async(client,schema,tx)=>{
    const sub=companyId("https://fixture.example.test","synthetic-member");
    await client.query("INSERT INTO office_subject_authority(subject,enabled,revision) VALUES($1,true,nextval('office_authority_revision_seq'))",[sub]);
    // Synthetic opaque ciphertext is never decoded or touched by the schema probe.
    await client.query("INSERT INTO office_calendar_grants(subject,authority_revision,state_version,grant_version,grant_ciphertext) VALUES($1,1,$2,$3,$4)",
      [sub,"a".repeat(43),"b".repeat(43),"v2:syntheticfixtureciphertextnotarealgrant"]);
    // Static migration metadata only, not user data: exact deparser coverage
    // gives a useful synthetic CI diagnostic if a future PG version drifts.
    const checks=await client.query("SELECT pg_catalog.pg_get_expr(conbin,conrelid) AS expression FROM pg_catalog.pg_constraint WHERE conrelid='office_calendar_grants'::pg_catalog.regclass AND contype='c'");
    expect(checks.rows.map(r=>r.expression).sort()).toEqual([...REVIEWED_CALENDAR_GRANT_CHECKS].sort());
    const before=await client.query("SELECT * FROM office_calendar_grants");
    expect(await inspectOfficeAuthoritySchema(tx,schema)).toEqual({ready:true});
    expect(await inspectOwnedCalendarGrantSchema(tx,schema)).toEqual({ready:true});
    expect((await client.query("SELECT * FROM office_calendar_grants")).rows).toEqual(before.rows);
  }),20000);
  it.each([
    ["missing grant relation","DROP TABLE office_calendar_grants"],
    ["extra dropped column","ALTER TABLE office_calendar_grants ADD COLUMN hidden text; ALTER TABLE office_calendar_grants DROP COLUMN hidden"],
    ["wrong column type","ALTER TABLE office_calendar_grants ALTER COLUMN authority_revision TYPE numeric USING authority_revision::numeric"],
    ["nullable authority revision","ALTER TABLE office_calendar_grants ALTER COLUMN authority_revision DROP NOT NULL"],
    ["unexpected column default","ALTER TABLE office_calendar_grants ALTER COLUMN grant_ciphertext SET DEFAULT 'synthetic'"],
    ["missing subject PK","ALTER TABLE office_calendar_grants DROP CONSTRAINT office_calendar_grants_pkey"],
    ["weakened subject bound","ALTER TABLE office_calendar_grants DROP CONSTRAINT office_calendar_grants_subject_check,ADD CHECK (char_length(subject) BETWEEN 1 AND 999)"],
    ["unvalidated ciphertext bound","ALTER TABLE office_calendar_grants DROP CONSTRAINT office_calendar_grants_grant_ciphertext_check,ADD CHECK (octet_length(grant_ciphertext) BETWEEN 40 AND 32768) NOT VALID"],
    ["unexpected cross-table FK","ALTER TABLE office_calendar_grants ADD FOREIGN KEY(subject) REFERENCES office_subject_authority(subject)"],
    ["missing connected index","DROP INDEX office_calendar_connected_subjects"],
    ["broadened partial predicate","DROP INDEX office_calendar_connected_subjects; CREATE INDEX office_calendar_connected_subjects ON office_calendar_grants(subject COLLATE \"C\") WHERE grant_version IS NOT NULL OR intent_id IS NOT NULL"],
    ["wrong index collation","DROP INDEX office_calendar_connected_subjects; CREATE INDEX office_calendar_connected_subjects ON office_calendar_grants(subject) WHERE grant_version IS NOT NULL"],
    ["extra index","CREATE INDEX fixture_extra ON office_calendar_grants(state_version)"],
    ["row security","ALTER TABLE office_calendar_grants ENABLE ROW LEVEL SECURITY"],
    ["policy without current RLS","CREATE POLICY fixture_only ON office_calendar_grants USING (false)"],
    ["custom trigger","CREATE FUNCTION fixture_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER fixture_trigger BEFORE INSERT ON office_calendar_grants FOR EACH ROW EXECUTE FUNCTION fixture_trigger()"],
    ["missing grant update privilege","REVOKE UPDATE ON TABLE office_calendar_grants FROM CURRENT_USER"],
  ])("rejects malformed grant catalog: %s",(_label,mutation)=>fixture(async(client,schema,tx)=>{
    await client.query(mutation);
    expect(await inspectOwnedCalendarGrantSchema(tx,schema)).toEqual({ready:false,reason:"catalog-mismatch"});
  }),20000);
  it("rejects noncanonical search path and temporary shadows without reading the temporary relation",async()=>{
    await fixture(async(client,schema,tx)=>{
      await client.query("SELECT pg_catalog.set_config('search_path',pg_catalog.quote_ident($1)||', pg_catalog, pg_temp',true)",[schema]);
      expect(await inspectOwnedCalendarGrantSchema(tx,schema)).toEqual({ready:false,reason:"catalog-mismatch"});
    });
    await fixture(async(client,schema,tx)=>{
      await client.query("CREATE TEMP TABLE office_calendar_grants(shadow text)");
      expect(await inspectOwnedCalendarGrantSchema(tx,schema)).toEqual({ready:false,reason:"catalog-mismatch"});
    });
  },20000);
});
