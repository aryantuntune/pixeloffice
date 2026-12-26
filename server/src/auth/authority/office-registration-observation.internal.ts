// Unwired point-in-time observation, NOT an authorization lease or proof of
// the original registration transaction. The production-facing entry point
// claims only real bound storage and an exact concrete layout registration.
import type { LayoutRegistrationClaim } from "../../maps/layout-repository";
import { LAYOUT_TRANSACTION_LOCK } from "../../maps/postgres-layout-store";
import { OfficeAuthorityUnavailable, type AuthorityQueries } from "./office-authority.repository";

export type RegistrationObservation = "sole" | "busy" | "lost" | "unavailable";
export interface ObservedOwnRegistration {
  /** Only local lifetime, never a stored positive durable observation. */
  locallyOwned(): boolean;
  /** A positive result represents this one confirmed, serialized observation. */
  observe(): Promise<RegistrationObservation>;
  /** Terminal local retirement only: never delete a process registration. */
  close(): void;
}
export interface RegistrationConnection {
  readonly schema: string;
  readonly namespace: string;
  readonly current: () => boolean;
  readonly readOnly: <T>(work: (db: AuthorityQueries) => Promise<T>) => Promise<T>;
}
export interface RegistryIdentity { readonly relation: string; readonly primary: string; readonly namespace: string }
type Probe = { kind: "busy" | "lost" } | { kind: "sole"; receipt: RegistryIdentity };

const unavailable = () => new OfficeAuthorityUnavailable();
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const oid = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,9}$/.test(v) && BigInt(v) <= 4294967295n;
const schemaName = (v: unknown): v is string => typeof v === "string" && /^[a-z_][a-z0-9_]{0,62}$/.test(v) &&
  !v.startsWith("pg_") && v !== "public" && v !== "information_schema";

// This catalog is intentionally just the reviewed one-column registry, not
// other layout tables or authority rows. The original strict bound checkout
// has already confirmed the database, session/current role and schema.
const registryCatalog = (write: boolean) => `
WITH target AS (
  SELECT t.oid, t.relnamespace, t.relowner
    FROM pg_catalog.pg_class t JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
   WHERE t.oid = pg_catalog.to_regclass($1) AND t.relname = 'office_layout_processes'
     AND t.relnamespace = $2::pg_catalog.oid AND n.nspname = $3
     AND pg_catalog.current_schema() = $3 AND pg_catalog.pg_my_temp_schema() = 0
     AND t.relkind = 'r' AND t.relpersistence = 'p'
     AND t.relam=(SELECT oid FROM pg_catalog.pg_am WHERE amname='heap' AND amtype='t')
     AND NOT t.relispartition AND NOT t.relrowsecurity AND NOT t.relforcerowsecurity
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits h WHERE t.oid IN (h.inhrelid, h.inhparent))
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_trigger g WHERE g.tgrelid = t.oid)
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_rewrite w WHERE w.ev_class = t.oid)
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
     AND pg_catalog.has_schema_privilege(t.relnamespace, 'USAGE')
     AND pg_catalog.has_table_privilege(t.oid, 'SELECT')
     ${write ? "AND pg_catalog.has_table_privilege(t.oid, 'INSERT') AND pg_catalog.has_table_privilege(t.oid, 'DELETE')" : ""}
), token AS (
  SELECT a.* FROM target t JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid
   WHERE a.attnum = 1 AND a.attname = 'token' AND NOT a.attisdropped
     AND a.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype AND a.atttypmod = -1 AND a.attcollation = 0
     AND a.attnotnull AND NOT a.atthasdef AND NOT a.atthasmissing AND a.attgenerated = '' AND a.attidentity = ''
), exact_key AS (
  SELECT i.indexrelid FROM target t
    JOIN token a ON a.attrelid = t.oid
    JOIN pg_catalog.pg_constraint k ON k.conrelid = t.oid
    JOIN pg_catalog.pg_index i ON i.indexrelid = k.conindid AND i.indrelid = t.oid
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_am m ON m.oid = c.relam
    JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[0]
   WHERE k.contype = 'p' AND k.connamespace = t.relnamespace AND k.conkey = ARRAY[a.attnum]::smallint[]
     AND k.convalidated AND NOT k.condeferrable AND NOT k.condeferred
     AND k.conislocal AND k.coninhcount = 0 AND k.conparentid = 0
     AND i.indisprimary AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
     AND NOT i.indisexclusion AND NOT i.indnullsnotdistinct
     AND i.indnkeyatts = 1 AND i.indnatts = 1 AND i.indkey[0] = a.attnum
     AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indoption[0] = 0 AND i.indcollation[0] = a.attcollation
     AND c.relkind = 'i' AND c.relpersistence = 'p' AND c.relnamespace = t.relnamespace AND c.relowner = t.relowner
     AND m.amname = 'btree' AND op.opcmethod = m.oid
     AND op.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace AND op.opcname = 'uuid_ops'
)
SELECT t.oid::text AS relation_oid, k.indexrelid::text AS primary_oid, t.relnamespace::text AS schema_oid
  FROM target t CROSS JOIN exact_key k
 WHERE (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid = t.oid AND a.attnum > 0) = 1
   AND (SELECT count(*) FROM pg_catalog.pg_constraint c WHERE c.conrelid = t.oid) = 1
   AND (SELECT count(*) FROM pg_catalog.pg_index i WHERE i.indrelid = t.oid) = 1
`;

export function exactRegistryRows(result: unknown, command: "SELECT" | "LOCK"): unknown[] {
  if (!record(result) || result.command !== command || !Array.isArray(result.rows)) throw unavailable();
  return result.rows;
}
export function registryBooleanReceipt(result: unknown, field: string): boolean {
  const rows = exactRegistryRows(result, "SELECT");
  if (rows.length !== 1 || !record(rows[0]) || Object.keys(rows[0]).length !== 1 ||
      !Object.hasOwn(rows[0],field) || typeof rows[0][field] !== "boolean") throw unavailable();
  return rows[0][field];
}
export async function inspectRegistry(db: AuthorityQueries, table: string, namespace: string, schema: string, write = false): Promise<RegistryIdentity | null> {
  const result: unknown = await db.query(registryCatalog(write), [table, namespace, schema]);
  const rows = exactRegistryRows(result, "SELECT");
  if (write && (!record(result) || result.rowCount !== rows.length)) throw unavailable();
  if (!rows.length) return null; // real incompatible/missing catalog, not malformed evidence
  const row = rows[0];
  if (rows.length !== 1 || !record(row) || Object.keys(row).length !== 3 ||
      !["relation_oid", "primary_oid", "schema_oid"].every(key => Object.hasOwn(row, key)) ||
      row.schema_oid !== namespace || !oid(row.relation_oid) || !oid(row.primary_oid) ||
      row.relation_oid === row.primary_oid) throw unavailable();
  return Object.freeze({ relation: row.relation_oid, primary: row.primary_oid, namespace });
}
export const sameRegistry = (a: RegistryIdentity, b: RegistryIdentity) =>
  a.relation === b.relation && a.primary === b.primary && a.namespace === b.namespace;

/** Internal unit seam. The actual binding provides this connection port and
 * the exact local claim. No structural port is accepted by its public entry. */
export function createRegistrationObservation(connection: RegistrationConnection, local: LayoutRegistrationClaim, original?: RegistryIdentity): ObservedOwnRegistration {
  const { schema, namespace, readOnly, current } = connection;
  if (!schemaName(schema) || !oid(namespace)) throw unavailable();
  const table = '"' + schema + '".office_layout_processes';
  let state: "observing" | "lost" | "closed" = "observing", running = false;
  // Strict initialization pins the original same-transaction receipt.
  if (original && (original.namespace !== namespace || !oid(original.relation) || !oid(original.primary) || original.relation === original.primary)) throw unavailable();
  let first = original;
  const retire = () => { if (state === "observing") state = "lost"; };
  const locallyOwned = () => {
    if (state !== "observing") return false;
    try { if (!current() || !local.locallyOwned()) retire(); }
    catch { retire(); }
    return state === "observing";
  };
  const guard = () => { if (!locallyOwned()) throw unavailable(); };

  async function observe(): Promise<RegistrationObservation> {
    if (!locallyOwned()) return "lost";
    if (running) return "busy"; // no cached previous sole receipt
    running = true;
    try {
      const result = await readOnly<Probe>(async db => {
        guard();
        // A separate statement before catalog/data under READ COMMITTED.
        // Do not queue behind layout publication, registration or DDL.
        const locked = registryBooleanReceipt(await db.query(
          "SELECT pg_catalog.pg_try_advisory_xact_lock($1) AS locked", [LAYOUT_TRANSACTION_LOCK]), "locked");
        guard();
        if (!locked) return { kind: "busy" };

        const before = await inspectRegistry(db, table, namespace, schema);
        guard();
        if (!before || (first && !sameRegistry(before, first))) return { kind: "lost" };
        // The qualified ordinary relation was attested before locking it.
        // Repeat exact shape/OIDs under the held relation lock before data;
        // NOWAIT avoids waiting behind unexpected administrator DDL.
        const lock: unknown = await db.query(`LOCK TABLE ONLY ${table} IN ACCESS SHARE MODE NOWAIT`);
        if (exactRegistryRows(lock, "LOCK").length !== 0) throw unavailable();
        guard();
        const after = await inspectRegistry(db, table, namespace, schema);
        guard();
        if (!after || !sameRegistry(before, after) || (first && !sameRegistry(after, first))) return { kind: "lost" };
        const sole = await local.readSole(db);
        guard();
        if (typeof sole !== "boolean") throw unavailable();
        if (!sole) return { kind: "lost" };
        // ACCESS SHARE prevents relation replacement, not all in-place DDL
        // (e.g. CREATE INDEX). Confirm the registry shape/IDs once more
        // AFTER the bounded row observation. This is not a guarantee
        // against administrator changes after this last observation.
        const final = await inspectRegistry(db, table, namespace, schema);
        guard();
        if (!final || !sameRegistry(after, final) || (first && !sameRegistry(final, first))) return { kind: "lost" };
        return { kind: "sole", receipt: final };
      });
      // readOnly returns only after its exact verified COMMIT. Always fence
      // local stop/close/retirement after that async boundary, even on busy.
      if (!locallyOwned()) return "lost";
      if (result.kind === "sole") {
        first = result.receipt; // first confirmed observation, NOT init provenance
        return "sole";
      }
      if (result.kind === "busy") return "busy";
      retire(); return "lost";
    } catch {
      if (!locallyOwned()) return "lost";
      retire(); return "unavailable"; // uncertain storage/COMMIT, never retry this witness
    } finally { running = false; }
  }

  return Object.freeze({ locallyOwned, observe, close: () => { state = "closed"; } });
}
