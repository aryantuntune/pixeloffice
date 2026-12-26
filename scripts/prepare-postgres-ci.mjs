// Run only on the dedicated GitHub Actions service job, never against an
// application URL. Every fixture role/database is created for this run;
// the runner disposes of the whole service, including committed test schemas.
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import pg from "pg";
const { Client } = pg;
const fixtureAdmin = "pixeloffice_ci_admin";
const port = Number(process.env.CI_POSTGRES_PORT);
const adminPassword = process.env.CI_POSTGRES_ADMIN_PASSWORD;
const envFile = process.env.GITHUB_ENV;

const ident = value => {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(value)) throw Error("Invalid fixture identifier");
  return '"' + value + '"';
};
const password = () => randomBytes(24).toString("hex");
const url = (role, pass, database) =>
  `postgresql://${role}:${pass}@127.0.0.1:${port}/${database}?sslmode=disable`;

async function admin(database, operation) {
  const client = new Client({
    host: "127.0.0.1", port, user: fixtureAdmin, password: adminPassword,
    database, ssl: false, connectionTimeoutMillis: 5000, application_name: "pixeloffice_ci_fixture_setup",
  });
  client.on("error", () => {});
  try {
    await client.connect();
    const { rows } = await client.query(
      "SELECT current_database()::text AS db, current_user::text AS role, rolsuper FROM pg_roles WHERE rolname=current_user",
    );
    if (rows.length !== 1 || rows[0].db !== database ||
        rows[0].role !== fixtureAdmin || rows[0].rolsuper !== true) throw Error("Fixture admin identity mismatch");
    await operation(client);
  } finally { await client.end().catch(() => {}); }
}

async function main() {
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.PIXELOFFICE_DISPOSABLE_PG_CI !== "1" ||
      !envFile || !adminPassword || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error("Disposable CI service context required");
  }
  const nonce = randomBytes(6).toString("hex");
  const definitions = [
    { name: "repository", key: "TEST_DATABASE_URL" },
    { name: "layout", key: "TEST_LAYOUT_DATABASE_URL" },
    { name: "identity", key: "TEST_IDENTITY_DATABASE_URL" },
    { name: "authority", key: "TEST_AUTHORITY_DATABASE_URL" },
    { name: "bound_authority", key: "TEST_BOUND_AUTHORITY_DATABASE_URL" },
    { name: "enterprise", key: "TEST_ENTERPRISE_DATABASE_URL" },
    { name: "startup", key: "TEST_ENTERPRISE_STARTUP_DATABASE_URL" },
    { name: "runtime", key: "TEST_ENTERPRISE_RUNTIME_DATABASE_URL" },
  ].map(item => ({
    ...item, database: `pixeloffice_${item.name}_test_${nonce}`,
    role: `po_${item.name}_${nonce}`, pass: password(),
  }));
  const denied = { role: "po_denied_" + nonce, pass: password() };
  const alternate = { role: "po_bound_alt_" + nonce, pass: password() };
  const environment = [];
  // Mask even synthetic passwords and complete URLs before writing GITHUB_ENV.
  const set = (key, role, pass, database) => {
    const value = url(role, pass, database);
    console.log("::add-mask::" + pass);
    console.log("::add-mask::" + value);
    environment.push(key + "=" + value);
  };

  await admin("postgres", async client => {
    await client.query("REVOKE CONNECT ON DATABASE postgres FROM PUBLIC");
    await client.query("REVOKE CONNECT ON DATABASE template1 FROM PUBLIC");
    for (const d of definitions) {
      await client.query(`CREATE ROLE ${ident(d.role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${d.pass}'`);
      await client.query(`CREATE DATABASE ${ident(d.database)}`);
      await client.query(`REVOKE ALL ON DATABASE ${ident(d.database)} FROM PUBLIC`);
      await client.query(`GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${ident(d.database)} TO ${ident(d.role)}`);
      set(d.key, d.role, d.pass, d.database);
    }
    const bound = definitions.find(item => item.name === "bound_authority");
    await client.query(`CREATE ROLE ${ident(alternate.role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${alternate.pass}'`);
    await client.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${ident(bound.database)} TO ${ident(alternate.role)}`);
    await client.query(`GRANT ${ident(alternate.role)} TO ${ident(bound.role)}`);
    set("TEST_BOUND_AUTHORITY_ALT_URL", alternate.role, alternate.pass, bound.database);
    const repository = definitions[0];
    await client.query(`CREATE ROLE ${ident(denied.role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${denied.pass}'`);
    await client.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${ident(repository.database)} TO ${ident(denied.role)}`);
    set("TEST_DATABASE_NO_CREATE_URL", denied.role, denied.pass, repository.database);
    const { rows } = await client.query(
      "SELECT has_database_privilege($1, $2, 'CREATE') AS allowed, has_database_privilege($3, $2, 'CREATE') AS denied",
      [repository.role, repository.database, denied.role],
    );
    if (rows[0].allowed !== true || rows[0].denied !== false) throw Error("Fixture privileges mismatch");
  });
  for (const d of definitions) {
    await admin(d.database, async client => {
      await client.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
      // Only the enterprise entry process actually runs its production
      // bootstrap. Give that fixture role its own empty default $user schema,
      // never write an application's public/schema or another fixture's data.
      if (d.name === "bound_authority") {
        await client.query(`CREATE SCHEMA ${ident(d.role)} AUTHORIZATION ${ident(d.role)}`);
        // Verified original connection path for the actual strict Database
        // constructor. These role-specific settings exist only in this fixture.
        await client.query(`GRANT USAGE ON SCHEMA ${ident(d.role)} TO ${ident(alternate.role)}`);
        await client.query(`ALTER ROLE ${ident(d.role)} IN DATABASE ${ident(d.database)} SET search_path TO ${ident(d.role)}, pg_temp`);
        await client.query(`ALTER ROLE ${ident(alternate.role)} IN DATABASE ${ident(d.database)} SET search_path TO ${ident(d.role)}, pg_temp`);
      }
      if (d.name === "enterprise" || d.name === "startup" || d.name === "runtime") {
        await client.query(`CREATE SCHEMA ${ident(d.role)} AUTHORIZATION ${ident(d.role)}`);
      }
    });
  }
  appendFileSync(envFile, environment.join("\n") + "\n", { encoding: "utf8" });
  console.log("Provisioned independent disposable PostgreSQL fixtures and a create-denied role.");
}

// Never log the raw driver error, URLs, SQL, password or role identifiers.
main().catch(() => {
  console.error("Could not provision the dedicated disposable PostgreSQL CI fixtures.");
  process.exitCode = 1;
});
