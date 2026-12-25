// Needs real commits and independent connections. Only use the dedicated
// disposable database. Keep every schema for inspection until it is discarded.
import { randomBytes } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { reviewedUserBootstrap } from "../repositories/postgres-user.fixture";
import { PostgresUserRepository } from "../repositories/postgres-user.repository";
import { MIGRATION_LOCK_KEY } from "./database";
import { maintainUserSchema, maintenanceRequest, type UserMaintenance } from "./maintain-users";
import { testPostgresConfig } from "./postgres-test-config";
import { inspectUserSchema } from "./user-schema";

const url = process.env.TEST_IDENTITY_DATABASE_URL;
const oldTable = `CREATE TABLE users (
  id text PRIMARY KEY, email text, display_name text NOT NULL, avatar_id text NOT NULL,
  department text NOT NULL, role text NOT NULL DEFAULT 'member',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
)`;
const legacy = oldTable + "; CREATE UNIQUE INDEX users_email_key ON users(email) WHERE email IS NOT NULL";
const profile = { id: "google:opaque", name: "One", avatarId: "ruby", department: "Design" } as const;
const address = "shared@example.invalid";

interface Scope {
  db: PoolClient;
  target: UserMaintenance;
  open(): Promise<PoolClient>;
  bootstrap: string;
}

async function isolated(exercise: (scope: Scope) => Promise<void>) {
  const config = testPostgresConfig(url!);
  const database = config.database;
  if (!database || !/^pixeloffice_identity_test_[a-z0-9_]+$/.test(database)) {
    throw new Error("Requires a dedicated disposable identity test database");
  }
  const schema = "identity_test_" + randomBytes(16).toString("hex");
  const bootstrap = await reviewedUserBootstrap();
  const pool = new Pool({ ...config, max: 4, options: "-c search_path=" + schema + ",pg_catalog,pg_temp" });
  pool.on("error", () => {});
  const clients = new Set<PoolClient>();
  let namespace: string | undefined;

  async function open() {
    const client = await pool.connect();
    clients.add(client);
    client.on("error", () => {});
    const { rows } = await client.query("SELECT current_database() AS db, current_user AS role");
    if (rows[0].db !== database || rows[0].role !== config.user) throw new Error();
    if (!namespace) await client.query(`CREATE SCHEMA "${schema}"`);
    const scope = await client.query(`
      SELECT n.oid::text AS id FROM pg_catalog.pg_namespace n
       WHERE n.nspname = $1 AND pg_catalog.current_schema() = $1
         AND pg_catalog.pg_get_userbyid(n.nspowner) = current_user`, [schema]);
    const oid = scope.rows[0]?.id;
    if (!oid || (namespace && namespace !== oid)) throw new Error();
    namespace = oid;
    return client;
  }

  try {
    await exercise({ db: await open(), open, bootstrap, target: { database, schema, action: "apply" } });
  } catch (error) {
    if (error instanceof Error && error.name === "AssertionError") throw error;
    throw new Error("Isolated user schema exercise failed");
  } finally {
    for (const client of clients) client.release(true);
    await pool.end();
  }
}

it("requires explicit target names before opening a maintenance connection", () => {
  for (const args of [[], ["apply"], ["apply", "db", "pg_catalog"], ["check", "db", "other,public"],
    ["apply", "db", "a\"b"], ["delete", "db", "public"], ["restore-unique", "db", "users", "extra"]]) {
    expect(() => maintenanceRequest(args)).toThrow();
  }
});

describe.skipIf(!url)("isolated user schema maintenance", () => {
  it("verifies fresh and repeated bootstrap, check and repeat apply", () => isolated(async ({ db, target, bootstrap }) => {
    await db.query(bootstrap);
    const snapshot = await inspectUserSchema(db);
    expect(snapshot?.state).toBe("ready");
    await db.query(bootstrap);
    expect(await maintainUserSchema(db, { ...target, action: "check" })).toBe("ready");
    expect(await maintainUserSchema(db, target)).toBe("ready");
    expect(await inspectUserSchema(db)).toEqual(snapshot);
  }));

  it("keeps the old contract until manual migration and requires fresh attestation after", () =>
    isolated(async ({ db, target, bootstrap, open }) => {
      await db.query(legacy);
      await db.query(`INSERT INTO users(id,email,display_name,department,avatar_id,role)
        VALUES ($1,$2,$3,$4,$5,'admin')`, [profile.id, address, profile.name, profile.department, profile.avatarId]);
      const before = await inspectUserSchema(db);
      expect(before?.state).toBe("legacy");
      await db.query(bootstrap);
      expect(await inspectUserSchema(db)).toEqual(before);
      const old = new PostgresUserRepository(db, false);
      expect(await old.beginSignIn()).toBeNull();
      expect(await old.findById(profile.id)).toEqual(profile);
      expect(await old.saveIdentity(profile, { revision: null, email: address })).toEqual(profile);
      expect(await maintainUserSchema(db, target)).toBe("ready");
      const after = await inspectUserSchema(db);
      expect(after?.relation).toBe(before?.relation);
      expect(after?.legacy).toBeNull();
      const repo = new PostgresUserRepository(db, true);
      expect(await repo.all()).toEqual([profile]);
      expect((await db.query("SELECT email, role FROM users")).rows).toEqual([{ email: address, role: "admin" }]);
      await repo.saveIdentity(profile, { revision: await repo.beginSignIn(), email: address });
      const other = { ...profile, id: "microsoft:opaque" };
      await repo.saveIdentity(other, { revision: await repo.beginSignIn(), email: address });
      const next = await open();
      expect(await inspectUserSchema(next)).toEqual(after);
      const reopened = new PostgresUserRepository(next, true);
      expect(await reopened.findById(profile.id)).toEqual({ ...profile, email: address });
      expect(await reopened.findById(other.id)).toEqual({ ...other, email: address });
      await expect(maintainUserSchema(next, { ...target, action: "restore-unique" })).rejects.toThrow(/collisions/);
      expect(await inspectUserSchema(db)).toEqual(after);
      expect(await reopened.all()).toHaveLength(2);
    }));

  it("restores uniqueness without changing rows, disables shared addresses and can resume", () =>
    isolated(async ({ db, target, bootstrap }) => {
      await db.query(bootstrap);
      const repo = new PostgresUserRepository(db, true);
      await repo.saveIdentity(profile, { revision: await repo.beginSignIn(), email: address });
      const before = await db.query("SELECT * FROM users");
      const rollback = { ...target, action: "restore-unique" as const };
      expect(await maintainUserSchema(db, rollback)).toBe("restricted");
      expect(await maintainUserSchema(db, rollback)).toBe("restricted");
      await db.query(bootstrap);
      expect((await inspectUserSchema(db))?.state).toBe("restricted");
      expect(await maintainUserSchema(db, target)).toBe("ready");
      expect((await db.query("SELECT * FROM users")).rows).toEqual(before.rows);
    }));

  it.each([
    ["missing default role", "ALTER TABLE users ALTER COLUMN role DROP DEFAULT"],
    ["different role", "ALTER TABLE users ALTER COLUMN role SET DEFAULT 'admin'"],
    ["missing creation time", "ALTER TABLE users ALTER COLUMN created_at DROP DEFAULT"],
    ["missing update time", "ALTER TABLE users ALTER COLUMN updated_at DROP DEFAULT"],
    ["unexpected required input", "ALTER TABLE users ADD COLUMN required text NOT NULL"],
    ["unexpected check", "ALTER TABLE users ADD CHECK (department <> 'Design')"],
    ["rewrite", "CREATE RULE skip_insert AS ON INSERT TO users DO INSTEAD NOTHING"],
    ["insert trigger", "CREATE FUNCTION skip_insert() RETURNS trigger LANGUAGE plpgsql AS " +
      "'BEGIN RETURN NULL; END'; CREATE TRIGGER skip BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION skip_insert()"],
    ["restricted maximum", "ALTER SEQUENCE users_invitation_revision_seq MAXVALUE 20"],
    ["unexpected start", "ALTER SEQUENCE users_invitation_revision_seq START WITH 4"],
    ["exhausted counter", "SELECT setval('users_invitation_revision_seq', 9223372036854775807, true)"],
  ])("withholds readiness for %s and makes no implicit repair", (_, ddl) =>
    isolated(async ({ db, target, bootstrap }) => {
      await db.query(bootstrap);
      await db.query(ddl);
      expect(await inspectUserSchema(db)).toBeNull();
      for (const action of ["check", "apply"] as const) {
        await expect(maintainUserSchema(db, { ...target, action })).rejects.toThrow(/verify/);
      }
      expect(await inspectUserSchema(db)).toBeNull();
    }));

  it("refuses to migrate an incompatible legacy insert contract", () => isolated(async ({ db, target }) => {
    await db.query(legacy);
    await db.query("ALTER TABLE users ALTER COLUMN created_at DROP DEFAULT");
    await expect(maintainUserSchema(db, target)).rejects.toThrow(/verify/);
    expect((await db.query("SELECT to_regclass('users_invitation_revision_seq') AS seq")).rows).toEqual([{ seq: null }]);
  }));

  it("checks the next issued number against committed clears without allocating one", () =>
    isolated(async ({ db, target, bootstrap }) => {
      await db.query(bootstrap);
      const repo = new PostgresUserRepository(db, true);
      const check = { ...target, action: "check" as const };
      const state = async () => (await db.query("SELECT last_value, is_called FROM users_invitation_revision_seq")).rows;
      expect(await maintainUserSchema(db, check)).toBe("ready");
      expect(await state()).toEqual([{ last_value: "1", is_called: false }]);
      await repo.saveIdentity(profile, { revision: await repo.beginSignIn(), email: address });
      await repo.saveIdentity(profile, { revision: await repo.beginSignIn(), email: null });
      expect(await maintainUserSchema(db, check)).toBe("ready");
      expect(await state()).toEqual([{ last_value: "2", is_called: true }]);
      for (const [value, called] of [[1, false], [1, true], [2, false]] as const) {
        await db.query("SELECT setval('users_invitation_revision_seq', $1, $2)", [value, called]);
        await expect(maintainUserSchema(db, check)).rejects.toThrow(/verify/);
        expect(await state()).toEqual([{ last_value: String(value), is_called: called }]);
      }
      await db.query("ALTER SEQUENCE users_invitation_revision_seq RESTART WITH 3");
      expect(await maintainUserSchema(db, check)).toBe("ready");
      expect(await repo.beginSignIn()).toBe(3n);
    }));

  it("reads only selected, currently attested addresses in one statement", () =>
    isolated(async ({ db, open, bootstrap }) => {
      await db.query(bootstrap);
      const other = { ...profile, id: "different" };
      const more = { ...profile, id: "different-again" };
      const writer = new PostgresUserRepository(await open(), true);
      const reader = new PostgresUserRepository(db, true);
      for (const p of [profile, other, more]) {
        await writer.saveIdentity(p, { revision: await writer.beginSignIn(), email: address });
      }
      const ids = [profile.id, "missing", other.id];
      const first = await reader.invitationAddresses(ids);
      expect(first).toEqual(new Map([[profile.id, address], [other.id, address]]));
      await writer.saveIdentity(profile, { revision: await writer.beginSignIn(), email: null });
      await db.query("UPDATE users SET invitation_revision = NULL WHERE id = $1", [other.id]);
      expect(await reader.invitationAddresses(ids)).toEqual(new Map());
      expect(first.get(profile.id)).toBe(address);
      expect(await new PostgresUserRepository(db, false).invitationAddresses([more.id])).toEqual(new Map());
    }));

  it("handles racing writes and late clears on separate connections", () =>
    isolated(async ({ db, open, bootstrap }) => {
      await db.query(bootstrap);
      const first = new PostgresUserRepository(db, true);
      const second = new PostgresUserRepository(await open(), true);
      const edit = { ...profile, name: "Edited" };
      const late = await first.beginSignIn();
      const accepted = await second.beginSignIn();
      await first.save(profile);
      await Promise.all([first.save(edit), second.saveIdentity(profile, { revision: accepted, email: address })]);
      expect(await first.saveIdentity(profile, { revision: late, email: null })).toBeNull();
      expect(await second.findById(profile.id)).toEqual({ ...edit, email: address });
    }));

  it.each([
    ["wrong relation", "CREATE TABLE users_email_key(id text)"],
    ["nonunique", "CREATE INDEX users_email_key ON users(email) WHERE email IS NOT NULL"],
    ["wrong key", "CREATE UNIQUE INDEX users_email_key ON users(id) WHERE email IS NOT NULL"],
    ["predicate", "CREATE UNIQUE INDEX users_email_key ON users(email) WHERE email IS NULL"],
    ["constraint", "ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE(email)"],
    ["different collation", 'CREATE UNIQUE INDEX users_email_key ON users(email COLLATE "C") WHERE email IS NOT NULL'],
    ["competing uniqueness", "CREATE UNIQUE INDEX users_email_key ON users(email) WHERE email IS NOT NULL;" +
       " CREATE UNIQUE INDEX arbitrary ON users(lower(email))"],
    ["ambiguous replacement", "CREATE UNIQUE INDEX users_email_key ON users(email) WHERE email IS NOT NULL;" +
       " CREATE INDEX users_invitation_email_idx ON users(department)"],
  ])("rejects %s without adopting or dropping the object", (_, ddl) => isolated(async ({ db, target }) => {
    await db.query(oldTable + "; " + ddl);
    const before = (await db.query("SELECT 'users_email_key'::regclass::oid AS id")).rows;
    expect(await inspectUserSchema(db)).toBeNull();
    await expect(maintainUserSchema(db, target)).rejects.toThrow(/verify/);
    expect((await db.query("SELECT 'users_email_key'::regclass::oid AS id")).rows).toEqual(before);
  }));

  it("refuses the wrong target, a competing path and a shadow table", () => isolated(async ({ db, target }) => {
    await db.query(legacy);
    const before = await inspectUserSchema(db);
    expect(before?.state).toBe("legacy");
    await expect(maintainUserSchema(db, { ...target, database: "other" })).rejects.toThrow();
    await expect(maintainUserSchema(db, { ...target, schema: "other" })).rejects.toThrow();

    // PostgreSQL excludes namespaces without USAGE from the effective path.
    // CI intentionally revokes public from the fixture role, so naming public
    // would not establish a competing namespace. Create and verify a genuinely
    // accessible role-owned schema in this same disposable database instead.
    const competing = target.schema + "_competing";
    await db.query(`CREATE SCHEMA "${competing}"`);
    await db.query(`SET search_path TO "${target.schema}", "${competing}"`);
    const effective = await db.query(
      "SELECT pg_catalog.current_schemas(false)::text[] AS path, pg_catalog.has_schema_privilege($1::text, 'USAGE') AS usable",
      [competing],
    );
    expect(effective.rows).toEqual([{ path: [target.schema, competing], usable: true }]);
    await expect(maintainUserSchema(db, target)).rejects.toThrow(/verify/);

    // Eliminate that independent rejection cause before testing the temporary
    // relation shadow. Omitting explicit pg_temp puts it first for relations.
    await db.query(`SET search_path TO "${target.schema}", pg_catalog`);
    expect(await inspectUserSchema(db)).toEqual(before);
    await db.query("CREATE TEMPORARY TABLE users(id text PRIMARY KEY)");
    const shadow = await db.query(
      "SELECT pg_catalog.to_regclass('users')::oid = pg_catalog.to_regclass('pg_temp.users')::oid AS shadows",
    );
    expect(shadow.rows).toEqual([{ shadows: true }]);
    expect(await inspectUserSchema(db)).toBeNull();
    await expect(maintainUserSchema(db, target)).rejects.toThrow(/verify/);
  }));

  it("detects old bootstrap returning on a new schema and a changed generation sequence", () =>
    isolated(async ({ db, bootstrap }) => {
      await db.query(bootstrap);
      await db.query("CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users(email) WHERE email IS NOT NULL");
      expect((await inspectUserSchema(db))?.state).toBe("restricted");
      await db.query("ALTER SEQUENCE users_invitation_revision_seq CACHE 5");
      expect(await inspectUserSchema(db)).toBeNull();
    }));

  it("rejects a changed table identity and a same-named index on another table", () =>
    isolated(async ({ db, target }) => {
      await db.query(oldTable);
      await db.query("CREATE TABLE other(email text)");
      await db.query("CREATE UNIQUE INDEX users_email_key ON other(email) WHERE email IS NOT NULL");
      expect(await inspectUserSchema(db)).toBeNull();
      await expect(maintainUserSchema(db, target)).rejects.toThrow(/verify/);
    }));

  it.each(["table", "advisory"])("times out on a held %s lock without changing the table", kind =>
    isolated(async ({ db, target, open }) => {
      await db.query(legacy);
      const before = await inspectUserSchema(db);
      const blocker = await open();
      await blocker.query("BEGIN");
      try {
        if (kind === "table") await blocker.query("LOCK TABLE users IN ACCESS SHARE MODE");
        else await blocker.query("SELECT pg_catalog.pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
        await expect(maintainUserSchema(db, target)).rejects.toThrow(/lock/);
      } finally {
        await blocker.query("ROLLBACK");
      }
      expect(await inspectUserSchema(db)).toEqual(before);
    }), 12_000);

  it("rolls back a failure after preparing the new index and before retiring the old one", () =>
    isolated(async ({ db, target }) => {
      await db.query(legacy);
      const before = await inspectUserSchema(db);
      let interrupted = false;
      const failing = new Proxy(db, {
        get(client, key) {
          if (key !== "query") return Reflect.get(client, key);
          return (sql: string, params?: unknown[]) => {
            if (sql.startsWith("DROP INDEX")) {
              interrupted = true;
              throw new Error("simulated interruption");
            }
            return client.query(sql, params);
          };
        },
      });
      await expect(maintainUserSchema(failing, target)).rejects.toThrow(/retire/);
      expect(interrupted).toBe(true);
      expect(await inspectUserSchema(db)).toEqual(before);
      expect(await maintainUserSchema(db, target)).toBe("ready");
    }));
});
