// Explicit enterprise storage attestation. It does not migrate, enroll users,
// provide authorization, or probe a production connection outside its caller.
// The supplied transaction adapter must bound checkout and statement times.
import type { AuthorityQueries, AuthorityTransactions } from "./office-authority.repository";

export type OfficeAuthoritySchemaStatus =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: "invalid-schema" | "catalog-mismatch" | "sequence-inconsistent" | "unavailable" };

const mismatch = { ready: false, reason: "catalog-mismatch" } as const;
const inconsistent = { ready: false, reason: "sequence-inconsistent" } as const;
const unavailable = { ready: false, reason: "unavailable" } as const;
const MAX_REVISION = 9223372036854775807n;

interface CatalogRow {
  database_oid: string;
  role_oid: string;
  schema_oid: string;
  authority_oid: string;
  sequence_oid: string;
  compatible: boolean;
}

// Require the exact persistent migration objects on the connection's actual
// search path, not same-named catalog entries somewhere else. The implicit
// pg_catalog search is first; explicit pg_temp is last, not an implicit
// relation-shadowing prefix. Any actual temporary namespace or additional
// application schema is rejected. Pin this search path on EVERY connection.
const CATALOG = `
WITH target AS (
  SELECT t.*, n.nspname
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = $1
     AND t.relname = 'office_subject_authority'
     AND t.oid = pg_catalog.to_regclass('office_subject_authority')
     AND t.relkind = 'r' AND t.relpersistence = 'p'
     AND NOT t.relispartition AND NOT t.relrowsecurity AND NOT t.relforcerowsecurity
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits h
                     WHERE t.oid IN (h.inhrelid, h.inhparent))
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_trigger z WHERE z.tgrelid = t.oid)
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_rewrite z WHERE z.ev_class = t.oid)
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_policy z WHERE z.polrelid = t.oid)
), seq AS (
  SELECT s.*, q.seqtypid, q.seqstart, q.seqincrement, q.seqmax, q.seqmin,
         q.seqcache, q.seqcycle
    FROM pg_catalog.pg_class s
    JOIN target t ON s.relnamespace = t.relnamespace AND s.relowner = t.relowner
    JOIN pg_catalog.pg_sequence q ON q.seqrelid = s.oid
   WHERE s.relname = 'office_authority_revision_seq'
     AND s.oid = pg_catalog.to_regclass('office_authority_revision_seq')
     AND s.relkind = 'S' AND s.relpersistence = 'p'
), cols AS (
  SELECT a.*, y.typcollation
    FROM target t JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid
    LEFT JOIN pg_catalog.pg_type y ON y.oid = a.atttypid
   WHERE a.attnum > 0
), constraints AS (
  SELECT k.* FROM target t JOIN pg_catalog.pg_constraint k ON k.conrelid = t.oid
), keys AS (
  SELECT k.contype, k.conkey, a.attnum, a.attname, op.opcname,
    (i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
     AND NOT i.indisexclusion AND i.indnatts = 1 AND i.indnkeyatts = 1
     AND i.indpred IS NULL AND i.indexprs IS NULL
     AND c.relnamespace = t.relnamespace AND c.relowner = t.relowner
     AND c.relkind = 'i' AND c.relpersistence = 'p'
     AND m.amname = 'btree' AND i.indcollation[0] = a.attcollation
     AND i.indoption[0] = 0
     AND op.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
     AND i.indisprimary = (k.contype = 'p')
     AND NOT COALESCE((pg_catalog.to_jsonb(i)->>'indnullsnotdistinct')::boolean, false)
    ) AS exact_key
    FROM target t JOIN constraints k ON k.contype IN ('p', 'u')
    JOIN pg_catalog.pg_index i ON i.indexrelid = k.conindid AND i.indrelid = t.oid
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_am m ON m.oid = c.relam
    JOIN cols a ON a.attnum = i.indkey[0]
    JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[0]
)
SELECT d.oid::text AS database_oid, r.oid::text AS role_oid,
       t.relnamespace::text AS schema_oid, t.oid::text AS authority_oid, s.oid::text AS sequence_oid,
       (
         pg_catalog.current_schema() = $1
         AND pg_catalog.current_setting('search_path') IN (pg_catalog.quote_ident($1) || ', pg_temp', pg_catalog.quote_ident($1) || ',pg_temp')
         AND pg_catalog.current_schemas(false) = ARRAY[$1::name]
         AND pg_catalog.pg_my_temp_schema() = 0
         AND pg_catalog.has_schema_privilege(t.relnamespace, 'USAGE')
         AND pg_catalog.has_table_privilege(t.oid, 'SELECT')
         AND pg_catalog.has_table_privilege(t.oid, 'INSERT')
         AND pg_catalog.has_table_privilege(t.oid, 'UPDATE')
         AND pg_catalog.has_sequence_privilege(s.oid, 'USAGE')
         AND pg_catalog.has_sequence_privilege(s.oid, 'SELECT')
         AND (SELECT count(*) = 3 AND bool_and(
           NOT a.attisdropped AND a.attnotnull AND a.atttypmod = -1
           AND a.attidentity = '' AND a.attgenerated = '' AND NOT a.atthasdef AND NOT a.atthasmissing
           AND a.attcollation = a.typcollation
           AND CASE a.attnum
             WHEN 1 THEN a.attname = 'subject' AND a.atttypid = 'pg_catalog.text'::pg_catalog.regtype
               AND EXISTS (SELECT FROM pg_catalog.pg_collation c WHERE c.oid = a.attcollation AND c.collisdeterministic)
             WHEN 2 THEN a.attname = 'enabled' AND a.atttypid = 'pg_catalog.bool'::pg_catalog.regtype
             WHEN 3 THEN a.attname = 'revision' AND a.atttypid = 'pg_catalog.int8'::pg_catalog.regtype
             ELSE false
           END
         ) FROM cols a)
         AND (SELECT count(*) = 4 AND bool_and(k.convalidated AND NOT k.condeferrable AND NOT k.condeferred
             AND k.conislocal AND k.coninhcount = 0 AND k.conparentid = 0
             AND COALESCE((pg_catalog.to_jsonb(k)->>'conenforced')::boolean, true)
             AND k.contype IN ('p','u','c')) FROM constraints k)
         AND (SELECT count(*) = 2 AND count(*) FILTER (WHERE k.conkey = ARRAY[1]::smallint[]
                AND pg_catalog.pg_get_expr(k.conbin, t.oid) = '((char_length(subject) >= 1) AND (char_length(subject) <= 686))') = 1
              AND count(*) FILTER (WHERE k.conkey = ARRAY[3]::smallint[]
                AND pg_catalog.pg_get_expr(k.conbin, t.oid) = '(revision > 0)') = 1
              FROM constraints k WHERE k.contype = 'c')
         AND (SELECT count(*) = 2 AND count(*) FILTER (WHERE contype = 'p' AND conkey = ARRAY[1]::smallint[]
                 AND attnum = 1 AND attname = 'subject' AND opcname = 'text_ops' AND exact_key) = 1
              AND count(*) FILTER (WHERE contype = 'u' AND conkey = ARRAY[3]::smallint[]
                 AND attnum = 3 AND attname = 'revision' AND opcname = 'int8_ops' AND exact_key) = 1
              FROM keys)
         AND (SELECT count(*) = 2 FROM pg_catalog.pg_index i WHERE i.indrelid = t.oid)
         AND s.seqtypid = 'pg_catalog.int8'::pg_catalog.regtype
         AND s.seqstart = 1 AND s.seqincrement = 1 AND s.seqmin = 1
         AND s.seqmax = '9223372036854775807'::bigint AND s.seqcache = 1 AND NOT s.seqcycle
         AND (SELECT count(*) = 1 AND bool_and(x.deptype = 'a' AND x.refobjid = t.oid AND x.refobjsubid = 3)
                FROM pg_catalog.pg_depend x
               WHERE x.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND x.objid = s.oid
                 AND x.objsubid = 0 AND x.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
                 AND x.deptype IN ('a','i'))
       ) AS compatible
  FROM target t CROSS JOIN seq s
  JOIN pg_catalog.pg_database d ON d.datname = pg_catalog.current_database()
  JOIN pg_catalog.pg_roles r ON r.rolname = current_user
`;

const identifiers = ["database_oid", "role_oid", "schema_oid", "authority_oid", "sequence_oid"] as const;
const objectId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value) && BigInt(value) <= 4294967295n;
const revision = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= MAX_REVISION;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const resultRows = (result: unknown): unknown[] | null =>
  record(result) && Array.isArray(result.rows) ? result.rows : null;

async function catalog(db: AuthorityQueries, schema: string): Promise<CatalogRow | null> {
  const rows = resultRows(await db.query(CATALOG, [schema]));
  if (!rows || rows.length !== 1) return null;
  const row = rows[0];
  if (!record(row) || row.compatible !== true || !identifiers.every(key => objectId(row[key]))) return null;
  return {
    database_oid: row.database_oid as string, role_oid: row.role_oid as string,
    schema_oid: row.schema_oid as string, authority_oid: row.authority_oid as string,
    sequence_oid: row.sequence_oid as string, compatible: true,
  };
}

/** Internal receipt for the same checked-out connection. It exposes only a
 * matcher, not the private OIDs or an additional readiness DTO. */
export type AuthoritySchemaIdentity = Readonly<Pick<CatalogRow, typeof identifiers[number]>>;
export interface AuthoritySchemaReceipt { matches(identity: AuthoritySchemaIdentity): boolean }
type AuthoritySchemaObservation = Exclude<OfficeAuthoritySchemaStatus, { ready: true }> |
  { readonly ready: true; readonly receipt: AuthoritySchemaReceipt };

function validSchema(schema: string): boolean {
  return typeof schema === "string" && /^[a-z_][a-z0-9_]{0,62}$/.test(schema) &&
    !schema.startsWith("pg_") && schema !== "information_schema";
}

/** Four bounded SELECTs on the caller's exact checked-out transaction. No
 * nextval, setval, DDL, enrollment, or scan of every authority row. */
export async function inspectOfficeAuthoritySchemaOnConnection(
  db: AuthorityQueries, schema: string,
): Promise<AuthoritySchemaObservation> {
  if (!validSchema(schema)) return { ready: false, reason: "invalid-schema" };
  const before = await catalog(db, schema);
  if (!before) return mismatch;
  // Qualify the underlying bigint column: ORDER BY the cast output alias
  // would compare lexically ("9" > "10") and could certify a rewind.
  const highest = resultRows(await db.query("SELECT a.revision::text AS revision FROM office_subject_authority a ORDER BY a.revision DESC LIMIT 1"));
  const sequence = resultRows(await db.query("SELECT last_value::text AS last_value, is_called FROM office_authority_revision_seq"));
  if (!highest || highest.length > 1 || !sequence || sequence.length !== 1) return inconsistent;
  const seq = sequence[0];
  if (!record(seq) || !revision(seq.last_value) || typeof seq.is_called !== "boolean") return inconsistent;
  let max = 0n;
  if (highest.length === 1) {
    const row = highest[0];
    if (!record(row) || !revision(row.revision)) return inconsistent;
    max = BigInt(row.revision);
  }
  const last = BigInt(seq.last_value);
  // nextval returns last_value itself when is_called is false. A rewound
  // sequence or exhausted revision space cannot certify future mutations.
  if (last === MAX_REVISION || last < max || (last === max && !seq.is_called)) return inconsistent;
  const after = await catalog(db, schema);
  if (!after || !identifiers.every(key => after[key] === before[key])) return mismatch;
  return { ready: true, receipt: Object.freeze({
    matches: (identity: AuthoritySchemaIdentity) => record(identity) && identifiers.every(key => objectId(identity[key]) && identity[key] === before[key]),
  }) };
}

/** Preserve the non-receipt public attestation shape. The bound-storage
 * composer instead calls the internal observation inside its own read-only
 * checkout, so the user and authority inspections share one connection. */
export async function inspectOfficeAuthoritySchema(
  tx: AuthorityTransactions, schema: string,
): Promise<OfficeAuthoritySchemaStatus> {
  if (!validSchema(schema)) return { ready: false, reason: "invalid-schema" };
  try {
    const observed = await tx.transaction(db => inspectOfficeAuthoritySchemaOnConnection(db, schema));
    return observed.ready ? { ready: true } : observed;
  } catch {
    return unavailable; // do not expose database, schema, owner or SQL details
  }
}
