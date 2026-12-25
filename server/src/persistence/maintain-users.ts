import type { PoolClient } from "pg";
import { MIGRATION_LOCK_KEY } from "./database";
import { inspectUserSchema, type UserSchema, type UserSchemaSnapshot } from "./user-schema";

export interface UserMaintenance {
  action: "check" | "apply" | "restore-unique";
  database: string;
  schema: string;
}

export function maintenanceRequest(args: string[]): UserMaintenance {
  const [action, database, schema] = args;
  if (args.length !== 3 || !database || !schema ||
      !/^[a-z_][a-z0-9_]{0,62}$/.test(schema) || /^(pg_|information_schema$)/.test(schema) ||
      !/^[a-zA-Z0-9_-]{1,63}$/.test(database) ||
      (action !== "check" && action !== "apply" && action !== "restore-unique")) {
    throw new Error("Expected check, apply or restore-unique followed by the database and schema");
  }
  return { action, database, schema };
}

async function verified(db: PoolClient, target: UserMaintenance): Promise<UserSchemaSnapshot> {
  const snapshot = await inspectUserSchema(db);
  if (!snapshot || snapshot.database !== target.database || snapshot.schema !== target.schema ||
      (target.action !== "check" && snapshot.owner !== snapshot.role)) {
    throw new Error("Unverified user schema");
  }
  return snapshot;
}

function sameTable(a: UserSchemaSnapshot, b: UserSchemaSnapshot) {
  return a.namespace === b.namespace && a.relation === b.relation && a.primary === b.primary &&
    a.owner === b.owner && a.role === b.role;
}

/** Operator-only. No startup path invokes this. Supply one dedicated, idle
 * connection and discard it after use. Keep all checks and DDL in one transaction. */
export async function maintainUserSchema(db: PoolClient, target: UserMaintenance): Promise<UserSchema> {
  const request = maintenanceRequest([target.action, target.database, target.schema]);
  const { action, schema } = request;
  const qualified = `"${schema}"`;
  const table = `${qualified}.users`;
  let failure = "Could not verify the requested database, schema and user table";
  try {
    await db.query(action === "check" ? "BEGIN READ ONLY" : "BEGIN");
    await db.query("SET LOCAL lock_timeout = '1s'");
    await db.query("SET LOCAL statement_timeout = '30s'");
    await db.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
    const { rows } = await db.query(`
      SELECT pg_catalog.current_database() = $1 AND pg_catalog.current_schema() = $2
        AND NOT EXISTS (SELECT FROM pg_catalog.unnest(pg_catalog.current_schemas(false)) p
          WHERE p::text NOT IN ($2, 'pg_catalog') AND p::text !~ '^pg_temp_[0-9]+$') AS ok`,
    [request.database, schema]);
    if (!rows[0]?.ok) throw new Error();
    const before = await verified(db, request);
    if (action === "check") {
      if ((await db.query("COMMIT")).command !== "COMMIT") throw new Error();
      return before.state;
    }

    failure = "Maintenance lock or identity recheck failed";
    await db.query("SELECT pg_catalog.pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
    await db.query(`LOCK TABLE ONLY ${table} IN ACCESS EXCLUSIVE MODE`);
    const locked = await verified(db, request);
    if (!sameTable(before, locked) || before.state !== locked.state ||
        before.legacy !== locked.legacy || before.replacement !== locked.replacement ||
        before.sequence !== locked.sequence) throw new Error();

    if (action === "apply" && locked.state !== "ready") {
      failure = "Invitation schema preparation failed";
      if (locked.state === "legacy") {
        await db.query(`ALTER TABLE ONLY ${table} ADD COLUMN invitation_revision bigint`);
        await db.query(`CREATE SEQUENCE ${qualified}.users_invitation_revision_seq
          AS bigint NO CYCLE CACHE 1 OWNED BY ${table}.invitation_revision`);
        await db.query(`CREATE INDEX users_invitation_email_idx ON ${table} (email) WHERE email IS NOT NULL`);
      }
      const prepared = await verified(db, request);
      if (!sameTable(locked, prepared) || prepared.state !== "restricted" ||
          prepared.legacy !== locked.legacy) throw new Error();
      failure = "Could not retire the verified legacy index";
      await db.query(`DROP INDEX ${qualified}.users_email_key RESTRICT`);
    }
    if (action === "restore-unique" && locked.state === "ready") {
      // Leave current profiles, attestation and the nonunique replacement
      // intact. Restrict writes until the operator explicitly resumes.
      failure = "Address collisions or an incomplete check prevent restoration";
      const duplicates = await db.query(`SELECT 1 FROM ${table} WHERE email IS NOT NULL
        GROUP BY pg_catalog.lower(pg_catalog.btrim(email)) HAVING count(*) > 1 LIMIT 1`);
      if (duplicates.rows.length) throw new Error();
      failure = "Unique index restoration failed";
      await db.query(`CREATE UNIQUE INDEX users_email_key ON ${table} (email) WHERE email IS NOT NULL`);
    }
    failure = "Post-migration identity check failed";
    const result = await verified(db, request);
    if (!sameTable(locked, result) || (action === "apply") !== (result.state === "ready")) throw new Error();
    failure = "Commit uncertain. Check the database before retrying";
    if ((await db.query("COMMIT")).command !== "COMMIT") throw new Error();
    return result.state;
  } catch {
    // Never forward driver messages, row data, URLs or SQL to operator logs.
    try {
      if ((await db.query("ROLLBACK")).command !== "ROLLBACK") throw new Error();
    } catch {
      throw new Error("Maintenance outcome uncertain. Inspect the database before retrying");
    }
    throw new Error(failure);
  }
}
