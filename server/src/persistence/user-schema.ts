import type { UserQueries } from "../repositories/postgres-user.repository";

export type UserSchema = "legacy" | "ready" | "restricted";

export interface UserSchemaSnapshot {
  database: string;
  schema: string;
  role: string;
  owner: string;
  relation: string;
  namespace: string;
  primary: string;
  legacy: string | null;
  replacement: string | null;
  sequence: string | null;
  state: UserSchema;
}

interface CatalogRow extends Omit<UserSchemaSnapshot, "state"> {
  compatible: boolean;
  attested: boolean;
  legacy_ok: boolean;
  replacement_ok: boolean;
  sequence_ok: boolean;
}

// Resolve the relation exactly as this application's connection does. Never
// trust the existence of a same-named index, even after successful bootstrap.
const CATALOG = `
WITH target AS (
  SELECT t.*, n.nspname
    FROM pg_catalog.pg_class t JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
   WHERE t.oid = pg_catalog.to_regclass('users') AND n.nspname = pg_catalog.current_schema()
     AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
     AND t.relname = 'users' AND t.relkind = 'r' AND t.relpersistence = 'p'
     AND NOT t.relispartition AND NOT t.relrowsecurity
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits h WHERE t.oid IN (h.inhrelid, h.inhparent))
), cols AS (
  SELECT a.*, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value
    FROM pg_catalog.pg_attribute a JOIN target t ON a.attrelid = t.oid
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attnum > 0 AND NOT a.attisdropped
), indexes AS (
  SELECT c.relname, c.oid, i.indisunique, i.indisprimary, i.indisexclusion, a.attname,
         pg_catalog.pg_get_expr(i.indpred, i.indrelid) AS predicate,
         (i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
          AND NOT i.indisexclusion AND i.indnatts = 1 AND i.indnkeyatts = 1
          AND i.indexprs IS NULL AND c.relnamespace = t.relnamespace AND c.relowner = t.relowner
          AND c.relkind = 'i' AND c.relpersistence = 'p' AND m.amname = 'btree'
          AND i.indcollation[0] = a.attcollation AND i.indoption[0] = 0
          AND op.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace AND op.opcname = 'text_ops'
          AND NOT COALESCE((pg_catalog.to_jsonb(i)->>'indnullsnotdistinct')::boolean, false)
         ) AS exact_key,
         (NOT i.indisreplident AND NOT i.indisclustered
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint k WHERE k.conindid = c.oid)
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d
                WHERE d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid = c.oid)
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d
                WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = c.oid AND NOT
                  (d.deptype = 'a' AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
                   AND d.refobjid = t.oid AND d.refobjsubid = a.attnum))
         ) AS standalone
    FROM target t JOIN pg_catalog.pg_index i ON i.indrelid = t.oid
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_am m ON m.oid = c.relam
    LEFT JOIN cols a ON a.attnum = i.indkey[0]
    LEFT JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[0]
), emails AS (
  SELECT * FROM indexes WHERE exact_key AND standalone AND NOT indisprimary
    AND attname = 'email' AND predicate = '(email IS NOT NULL)'
)
SELECT pg_catalog.current_database() AS database, t.nspname AS schema, current_user AS role,
       pg_catalog.pg_get_userbyid(t.relowner) AS owner, t.oid::text AS relation,
       t.relnamespace::text AS namespace, pk.oid::text AS primary,
       old.oid::text AS legacy, fresh.oid::text AS replacement, seq.oid::text AS sequence,
       (NOT EXISTS (
         SELECT FROM (VALUES ('id', 'text', true, NULL), ('email', 'text', false, NULL),
            ('display_name', 'text', true, NULL), ('avatar_id', 'text', true, NULL),
            ('department', 'text', true, NULL), ('role', 'text', true, '''member''::text'),
            ('created_at', 'timestamptz', true, 'now()'), ('updated_at', 'timestamptz', true, 'now()')
           ) AS expected(col, typ, required, default_value)
          WHERE NOT EXISTS (SELECT FROM cols a WHERE a.attname = expected.col
            AND a.atttypid = ('pg_catalog.' || expected.typ)::pg_catalog.regtype
            AND a.attnotnull = expected.required AND a.attgenerated = '' AND a.attidentity = ''
            AND a.default_value IS NOT DISTINCT FROM expected.default_value
            AND (expected.typ <> 'text' OR a.attcollation = 'pg_catalog.default'::pg_catalog.regcollation))
        ) AND (SELECT count(*) FROM cols WHERE attname <> 'invitation_revision') = 8
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_rewrite r WHERE r.ev_class = t.oid)
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_trigger g WHERE g.tgrelid = t.oid AND NOT g.tgisinternal)
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint k WHERE k.conrelid = t.oid
                            AND k.contype NOT IN ('p', 'n'))
          AND NOT EXISTS (SELECT FROM indexes i WHERE (i.indisunique OR i.indisexclusion)
            AND NOT i.indisprimary AND i.relname <> 'users_email_key')
          AND pg_catalog.has_table_privilege(t.oid, 'SELECT')
          AND pg_catalog.has_table_privilege(t.oid, 'INSERT')
          AND pg_catalog.has_table_privilege(t.oid, 'UPDATE')
       ) AS compatible,
       EXISTS (SELECT FROM cols WHERE attname = 'invitation_revision') AS attested,
       EXISTS (SELECT FROM emails e WHERE e.oid = old.oid AND e.indisunique) AS legacy_ok,
       EXISTS (SELECT FROM emails e WHERE e.oid = fresh.oid AND NOT e.indisunique) AS replacement_ok,
       EXISTS (
         SELECT FROM pg_catalog.pg_sequence s JOIN pg_catalog.pg_depend d ON d.objid = s.seqrelid
           JOIN cols a ON a.attnum = d.refobjsubid
          WHERE seq.oid = s.seqrelid AND seq.relkind = 'S' AND seq.relpersistence = 'p'
            AND seq.relowner = t.relowner AND s.seqtypid = 'pg_catalog.int8'::pg_catalog.regtype
            AND s.seqstart = 1 AND s.seqmin = 1 AND s.seqmax = 9223372036854775807
            AND s.seqincrement = 1 AND s.seqcache = 1 AND NOT s.seqcycle
            AND a.attname = 'invitation_revision' AND a.atttypid = 'pg_catalog.int8'::pg_catalog.regtype
            AND NOT a.attnotnull AND NOT a.atthasdef AND a.attgenerated = '' AND a.attidentity = ''
            AND d.deptype = 'a' AND d.refobjid = t.oid
            AND d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refclassid = d.classid
            AND pg_catalog.to_regclass('users_invitation_revision_seq') = seq.oid
            AND pg_catalog.has_sequence_privilege(seq.oid, 'USAGE')
            AND pg_catalog.has_sequence_privilege(seq.oid, 'SELECT')
       ) AS sequence_ok
  FROM target t
  JOIN indexes pk ON pk.indisprimary AND pk.indisunique AND pk.exact_key AND pk.attname = 'id'
    AND pk.predicate IS NULL
  LEFT JOIN pg_catalog.pg_class old ON old.relnamespace = t.relnamespace AND old.relname = 'users_email_key'
  LEFT JOIN pg_catalog.pg_class fresh ON fresh.relnamespace = t.relnamespace AND fresh.relname = 'users_invitation_email_idx'
  LEFT JOIN pg_catalog.pg_class seq ON seq.relnamespace = t.relnamespace AND seq.relname = 'users_invitation_revision_seq'`;

// Only read sequence state after the catalog has verified its type and grants.
// Reconfirm relation identities on this connection. A fresh or restarted
// sequence returns last_value itself on the first nextval when is_called=false.
// Compare without addition so even an exhausted bigint fails closed.
const PROGRESSION = `
SELECT s.last_value >= 1 AND s.last_value < 9223372036854775807
       AND (r.lowest IS NULL OR r.lowest > 0)
       AND (r.highest IS NULL OR r.highest < s.last_value
            OR (s.is_called AND r.highest = s.last_value)) AS ready
  FROM users_invitation_revision_seq s
 CROSS JOIN (SELECT min(invitation_revision) AS lowest, max(invitation_revision) AS highest FROM users) r
 WHERE pg_catalog.to_regclass('users')::oid = $1::oid
   AND pg_catalog.to_regclass('users_invitation_revision_seq')::oid = $2::oid`;

// Trust the catalog evidence only if it has the actual pg output shape.
// PostgreSQL identifiers are opaque (including quoted spaces/non-ASCII);
// canonical numeric OIDs and booleans are not coercible strings/numbers.
const identityNames = ["database", "schema", "role", "owner"] as const;
const relationIds = ["relation", "primary"] as const;
const optionalIds = ["legacy", "replacement", "sequence"] as const;
const flags = ["compatible", "attested", "legacy_ok", "replacement_ok", "sequence_ok"] as const;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 63 && !value.includes("\0");
const oid = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value) && BigInt(value) <= 4294967295n;
const nullableOid = (value: unknown): value is string | null => value === null || oid(value);

function catalogRow(value: unknown): value is CatalogRow & Record<string, unknown> {
  if (!record(value) || Object.keys(value).length !== identityNames.length + relationIds.length + optionalIds.length + flags.length + 1 ||
      ![...identityNames, ...relationIds, ...optionalIds, ...flags, "namespace"].every(key => Object.hasOwn(value, key)) ||
      !identityNames.every(key => identifier(value[key])) || !oid(value.namespace) ||
      !relationIds.every(key => oid(value[key])) || !optionalIds.every(key => nullableOid(value[key])) ||
      !flags.every(key => typeof value[key] === "boolean")) return false;
  // These all belong to pg_class; required/optional object identities cannot
  // alias each other. A pg_namespace OID belongs to a different catalog.
  const objects = [...relationIds, ...optionalIds].map(key => value[key]).filter(v => v !== null);
  return new Set(objects).size === objects.length;
}

/** An unknown shape or unverified counter is never a successful readiness check. */
export async function inspectUserSchema(db: UserQueries): Promise<UserSchemaSnapshot | null> {
  const catalog: unknown = await db.query<CatalogRow>(CATALOG);
  if (!record(catalog) || !Array.isArray(catalog.rows) || catalog.rows.length !== 1 || !catalogRow(catalog.rows[0])) return null;
  const { compatible, attested, legacy_ok, replacement_ok, sequence_ok, ...snapshot } = catalog.rows[0];
  if (!compatible || legacy_ok !== (snapshot.legacy !== null) ||
      replacement_ok !== (snapshot.replacement !== null) || sequence_ok !== (snapshot.sequence !== null)) return null;
  if (legacy_ok && !attested && !sequence_ok && !replacement_ok) {
    return { ...snapshot, state: "legacy" };
  }
  // Both new physical objects and the column must be attested, with a
  // verified positive sequence after their exact identities are resolved.
  if (!replacement_ok || !sequence_ok || !attested) return null;
  const progress: unknown = await db.query<{ ready: boolean }>(PROGRESSION, [snapshot.relation, snapshot.sequence]);
  if (!record(progress) || !Array.isArray(progress.rows) || progress.rows.length !== 1 ||
      !record(progress.rows[0]) || Object.keys(progress.rows[0]).length !== 1 ||
      !Object.hasOwn(progress.rows[0], "ready") || progress.rows[0].ready !== true) return null;
  return { ...snapshot, state: snapshot.legacy !== null ? "restricted" : "ready" };
}
