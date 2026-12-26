// Explicit read-only PostgreSQL16 grant schema attestation. This is an
// independent unwired gate; the exact office authority attestation must
// separately pass. Never migrate, inspect private grants or provision keys.
import type { AuthorityTransactions, AuthorityQueries } from "../authority/office-authority.repository";

export type CalendarGrantSchemaStatus = { readonly ready: true } |
  { readonly ready: false; readonly reason: "invalid-schema" | "catalog-mismatch" | "unavailable" };
const mismatch = { ready: false, reason: "catalog-mismatch" } as const;
const unavailable = { ready: false, reason: "unavailable" } as const;

// Exact PG16 deparsed checks from reviewed office-calendar-grants.sql.
// No cross-table FK/RI trigger: existing strict authority attestation is
// deliberately unchanged; mutation obtains the authority lock first.
export const REVIEWED_CALENDAR_GRANT_CHECKS = Object.freeze([
  "((char_length(subject) >= 1) AND (char_length(subject) <= 686))",
  "(authority_revision > 0)",
  "(state_version ~ '^[A-Za-z0-9_-]{43}$'::text)",
  "(intent_id ~ '^[A-Za-z0-9_-]{43}$'::text)",
  "(intent_owner ~ '^[A-Za-z0-9_-]{43}$'::text)",
  "(intent_expires_ms > 0)",
  "(grant_version ~ '^[A-Za-z0-9_-]{43}$'::text)",
  "((octet_length(grant_ciphertext) >= 40) AND (octet_length(grant_ciphertext) <= 32768))",
  "(((intent_id IS NULL) AND (intent_owner IS NULL) AND (intent_expires_ms IS NULL)) OR ((intent_id IS NOT NULL) AND (intent_owner IS NOT NULL) AND (intent_expires_ms IS NOT NULL)))",
  "((grant_version IS NULL) = (grant_ciphertext IS NULL))",
]);
const CATALOG = `
WITH target AS (
  SELECT t.* FROM pg_catalog.pg_class t
  JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
  WHERE n.nspname=$1 AND t.relname='office_calendar_grants'
    AND t.oid=pg_catalog.to_regclass('office_calendar_grants')
    AND t.relkind='r' AND t.relpersistence='p' AND NOT t.relispartition
    AND t.relam=(SELECT oid FROM pg_catalog.pg_am WHERE amname='heap' AND amtype='t')
    AND NOT t.relrowsecurity AND NOT t.relforcerowsecurity
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits h WHERE t.oid IN (h.inhrelid,h.inhparent))
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_trigger z WHERE z.tgrelid=t.oid)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_rewrite z WHERE z.ev_class=t.oid)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_policy z WHERE z.polrelid=t.oid)
), authority AS (
  SELECT a.* FROM target t JOIN pg_catalog.pg_class a ON a.relnamespace=t.relnamespace
  WHERE a.relname='office_subject_authority' AND a.oid=pg_catalog.to_regclass('office_subject_authority')
    AND a.relkind='r' AND a.relpersistence='p' AND NOT a.relispartition AND a.relowner=t.relowner
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_trigger z WHERE z.tgrelid=a.oid)
), cols AS (
  SELECT a.*, y.typcollation FROM target t JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid
  LEFT JOIN pg_catalog.pg_type y ON y.oid=a.atttypid WHERE a.attnum>0
), constraints AS (
  SELECT k.* FROM target t JOIN pg_catalog.pg_constraint k ON k.conrelid=t.oid
), indexes AS (
  SELECT i.*, c.relname, c.relnamespace, c.relowner, c.relkind, c.relpersistence,
    a.attnum, a.attcollation, op.opcname, op.opcnamespace, op.opcdefault,
    m.amname, t.relnamespace AS table_namespace, t.relowner AS table_owner
  FROM target t JOIN pg_catalog.pg_index i ON i.indrelid=t.oid
  JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
  JOIN pg_catalog.pg_am m ON m.oid=c.relam
  JOIN cols a ON a.attnum=i.indkey[0]
  JOIN pg_catalog.pg_opclass op ON op.oid=i.indclass[0]
), exact_indexes AS (
  SELECT i.*,
   (i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
     AND NOT i.indisexclusion AND i.indnatts=1 AND i.indnkeyatts=1 AND i.indexprs IS NULL
     AND i.relnamespace=i.table_namespace AND i.relowner=i.table_owner
     AND i.relkind='i' AND i.relpersistence='p'
     AND i.amname='btree' AND i.attnum=1 AND i.indoption[0]=0
     AND i.opcname='text_ops' AND i.opcnamespace='pg_catalog'::pg_catalog.regnamespace AND i.opcdefault
     AND NOT COALESCE((pg_catalog.to_jsonb(i)->>'indnullsnotdistinct')::boolean,false)
   ) AS base_exact FROM indexes i
)
SELECT pg_catalog.current_setting('server_version_num') AS server_version_num,
       d.oid::text AS database_oid, r.oid::text AS role_oid, t.relnamespace::text AS schema_oid,
       t.oid::text AS grant_oid, a.oid::text AS authority_oid,
       p.indexrelid::text AS primary_oid, b.indexrelid::text AS connected_index_oid,
       (
         pg_catalog.current_schema()=$1
         AND pg_catalog.current_setting('search_path') IN (pg_catalog.quote_ident($1)||', pg_temp',pg_catalog.quote_ident($1)||',pg_temp')
         AND pg_catalog.current_schemas(false)=ARRAY[$1::name]
         AND pg_catalog.pg_my_temp_schema()=0
         AND pg_catalog.has_schema_privilege(t.relnamespace,'USAGE')
         AND pg_catalog.has_table_privilege(t.oid,'SELECT')
         AND pg_catalog.has_table_privilege(t.oid,'INSERT')
         AND pg_catalog.has_table_privilege(t.oid,'UPDATE')
         AND pg_catalog.has_table_privilege(a.oid,'SELECT')
         AND pg_catalog.has_table_privilege(a.oid,'UPDATE')
         AND (SELECT count(*)=8 AND bool_and(
           NOT c.attisdropped AND c.attnotnull=(c.attnum<=3)
           AND c.atttypmod=-1 AND c.attidentity='' AND c.attgenerated=''
           AND NOT c.atthasdef AND NOT c.atthasmissing AND c.attcollation=c.typcollation
           AND (c.attcollation=0 OR EXISTS (SELECT FROM pg_catalog.pg_collation x
                 WHERE x.oid=c.attcollation AND x.collisdeterministic))
           AND CASE c.attnum
             WHEN 1 THEN c.attname='subject' AND c.atttypid='pg_catalog.text'::pg_catalog.regtype
             WHEN 2 THEN c.attname='authority_revision' AND c.atttypid='pg_catalog.int8'::pg_catalog.regtype
             WHEN 3 THEN c.attname='state_version' AND c.atttypid='pg_catalog.text'::pg_catalog.regtype
             WHEN 4 THEN c.attname='intent_id' AND c.atttypid='pg_catalog.text'::pg_catalog.regtype
             WHEN 5 THEN c.attname='intent_owner' AND c.atttypid='pg_catalog.text'::pg_catalog.regtype
             WHEN 6 THEN c.attname='intent_expires_ms' AND c.atttypid='pg_catalog.int8'::pg_catalog.regtype
             WHEN 7 THEN c.attname='grant_version' AND c.atttypid='pg_catalog.text'::pg_catalog.regtype
             WHEN 8 THEN c.attname='grant_ciphertext' AND c.atttypid='pg_catalog.text'::pg_catalog.regtype
             ELSE false END
         ) FROM cols c)
         AND (SELECT count(*)=11 AND bool_and(k.convalidated AND NOT k.condeferrable AND NOT k.condeferred
           AND k.conislocal AND k.coninhcount=0 AND k.conparentid=0
           AND COALESCE((pg_catalog.to_jsonb(k)->>'conenforced')::boolean,true)
           AND k.contype IN ('p','c') AND (k.contype<>'c' OR NOT k.connoinherit)) FROM constraints k)
         AND (SELECT count(*)=1 FROM constraints k WHERE k.contype='p')
         AND ARRAY(SELECT pg_catalog.pg_get_expr(k.conbin,t.oid) FROM constraints k WHERE k.contype='c'
                   ORDER BY pg_catalog.pg_get_expr(k.conbin,t.oid) COLLATE "C")
           = ARRAY(SELECT expression FROM pg_catalog.unnest($2::text[]) x(expression) ORDER BY expression COLLATE "C")
         AND p.base_exact AND p.indisprimary AND p.indisunique AND p.indpred IS NULL AND p.indcollation[0]=p.attcollation
         AND b.base_exact AND NOT b.indisprimary AND NOT b.indisunique
         AND b.indcollation[0]='pg_catalog."C"'::pg_catalog.regcollation
         AND pg_catalog.pg_get_expr(b.indpred,t.oid)='(grant_version IS NOT NULL)'
         AND (SELECT count(*)=2 FROM pg_catalog.pg_index i WHERE i.indrelid=t.oid)
       ) AS compatible
FROM target t CROSS JOIN authority a
JOIN constraints k ON k.contype='p' AND k.conkey=ARRAY[1]::smallint[]
JOIN exact_indexes p ON p.indexrelid=k.conindid
JOIN exact_indexes b ON b.relname='office_calendar_connected_subjects'
JOIN pg_catalog.pg_database d ON d.datname=pg_catalog.current_database()
JOIN pg_catalog.pg_roles r ON r.rolname=current_user
`;

const fields = ["database_oid","role_oid","schema_oid","grant_oid","authority_oid","primary_oid","connected_index_oid"] as const;
type Catalog = Record<typeof fields[number],string> & { server_version_num: string };
const isRecord = (v: unknown): v is Record<string,unknown> => v!==null && typeof v==="object" && !Array.isArray(v);
const isOid = (v: unknown): v is string => typeof v==="string" && /^[1-9][0-9]{0,9}$/.test(v) && BigInt(v)<=4294967295n;
const isPG16 = (v: unknown): v is string => typeof v==="string" && /^16[0-9]{4}$/.test(v);

async function catalog(db: AuthorityQueries, schema: string): Promise<Catalog | null> {
  const result: unknown = await db.query(CATALOG,[schema,REVIEWED_CALENDAR_GRANT_CHECKS]);
  if (!isRecord(result) || !Array.isArray(result.rows) || result.rows.length!==1) return null;
  const row: unknown = result.rows[0];
  if (!isRecord(row) || row.compatible!==true || !isPG16(row.server_version_num) || !fields.every(field=>isOid(row[field]))) return null;
  return { ...Object.fromEntries(fields.map(field=>[field,row[field]])) as Record<typeof fields[number],string>, server_version_num:row.server_version_num };
}

/** Two nonmutating bounded catalog statements, no data/ciphertext read,
 * no sequence allocation or DDL. Required privileges, not proof of a
 * least-privilege role. Exact PG16 catalog; external DDL unsupported. */
export async function inspectOwnedCalendarGrantSchema(tx: AuthorityTransactions, schema: string): Promise<CalendarGrantSchemaStatus> {
  if (typeof schema!=="string" || !/^[a-z_][a-z0-9_]{0,62}$/.test(schema) ||
      schema.startsWith("pg_") || ["public","information_schema"].includes(schema)) return {ready:false,reason:"invalid-schema"};
  try {
    return await tx.transaction(async db=>{
      const before=await catalog(db,schema);
      if(!before)return mismatch;
      const after=await catalog(db,schema);
      if(!after || before.server_version_num!==after.server_version_num || !fields.every(field=>before[field]===after[field]))return mismatch;
      return {ready:true};
    });
  } catch {return unavailable;}
}
