import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import type { PoolConfig, QueryResultRow } from "pg";
import { runPostgresCase, type FixtureClient } from "./postgres-user.fixture";

const url = "postgresql://fixture:synthetic-credential@localhost:5432/test_db";
const sql = () => readFile(new URL("../../db/init.sql", import.meta.url), "utf8");
const privateFailure = () => new Error("driver detail " + url);
const example = { id: "one", name: "Fixture", avatarId: "ruby", department: "Design" } as const;

type Fault = "connect" | "begin" | "begin-unknown" | "create" | "path" | "schema" |
  "bootstrap" | "table" | "query" | "disconnect" | "rollback" | "rollback-unknown" | "release" | "end";

function recorder(...fail: Fault[]) {
  const statements: { text: string; values?: unknown[] }[] = [];
  const hit = (point: Fault) => { if (fail.includes(point)) throw privateFailure(); };
  const release = vi.fn((_destroy?: boolean) => hit("release"));
  const end = vi.fn(async () => hit("end"));
  let disconnect = () => {};
  const connection: FixtureClient = {
    release,
    on: (_, handler) => { disconnect = handler; },
    async query<R extends QueryResultRow>(text: string, values?: unknown[]) {
      statements.push({ text, values });
      let command = text;
      let rows: unknown[] = [];
      if (text === "BEGIN") {
        hit("begin");
        if (fail.includes("begin-unknown")) command = "";
      } else if (text.startsWith("CREATE SCHEMA")) hit("create");
      else if (text.startsWith("SET LOCAL")) hit("path");
      else if (text.includes("CREATE TABLE")) hit("bootstrap");
      else if (text.includes("pg_catalog.current_schema()")) {
        if (!fail.includes("schema")) rows = [{ id: "42" }];
      } else if (text.includes("pg_catalog.to_regclass")) {
        if (!fail.includes("table")) rows = [{ id: "43" }];
      } else if (text === "ROLLBACK") {
        hit("rollback");
        if (fail.includes("rollback-unknown")) command = "";
      } else {
        hit("query");
        if (text.includes("INSERT INTO users")) rows = [{ ...example, display_name: example.name, avatar_id: example.avatarId }];
        if (fail.includes("disconnect")) disconnect();
      }
      return { command, rows: rows as R[] };
    },
  };
  const connect = vi.fn(async () => { hit("connect"); return connection; });
  const pool = vi.fn(async (_: PoolConfig) => ({ connect, end }));
  return { io: { pool, sql }, statements, end, connect, release };
}

it("runs bootstrap and every repository query on one bounded, verified transaction", async () => {
  const r = recorder();
  await runPostgresCase(url, async repo => {
    await repo.save(example);
    await repo.findById(example.id);
    await repo.all();
  }, r.io);
  expect(r.io.pool).toHaveBeenCalledWith(expect.objectContaining({
    max: 1, user: "fixture", database: "test_db", host: "localhost", port: 5432, ssl: false,
    connectionTimeoutMillis: 2500, query_timeout: 4000, statement_timeout: 3000,
    lock_timeout: 1500, idle_in_transaction_session_timeout: 5000,
  }));
  expect(r.connect).toHaveBeenCalledTimes(1);
  const all = r.statements.map(s => s.text);
  const name = /^CREATE SCHEMA "(pixeloffice_test_[0-9a-f]{32})"$/.exec(all[1])?.[1];
  expect(name).toBeTruthy();
  expect(Buffer.byteLength(name!)).toBeLessThanOrEqual(63);
  expect(all).toEqual([
    "BEGIN", `CREATE SCHEMA "${name}"`,
    `SET LOCAL search_path TO "${name}", pg_catalog, pg_temp`,
    expect.stringContaining("n.nspowner = r.oid"),
    (await sql()).replace(/\r\n/g, "\n"),
    expect.stringContaining("c.relnamespace = n.oid"),
    expect.stringContaining("INSERT INTO users"),
    expect.stringContaining("FROM users WHERE id = $1"),
    expect.stringContaining("FROM users ORDER BY"),
    "ROLLBACK",
  ]);
  expect(all[5]).toContain("c.relowner = r.oid");
  expect(all[5]).toContain("pg_catalog.to_regclass('users')");
  expect(r.statements[3].values).toEqual([name]);
  expect(r.statements[5].values).toEqual(["42", name]);
  expect(r.statements[7].values).toEqual([example.id]);
  expect(all.join(" ")).not.toMatch(/\b(?:public|commit|truncate|drop)\b/i);
  expect(r.release.mock.calls).toEqual([[false]]);
  expect(r.end).toHaveBeenCalledTimes(1);
});

it.each([
  "", "invalid", "postgres:///test", "postgres://u:p@localhost:5432", "postgres://u:p@localhost/test",
  "postgresql://:p@localhost:5432/test", "postgresql://u@localhost:5432/test",
  "postgresql://u:p@localhost:0/test", "postgresql://u:p@localhost:5432/%2Ftmp",
  "postgresql://u:p@localhost:5432/%00", "postgresql://u:p@localhost:5432/a/b",
  "postgresql://u:p@localhost:5432/a/../b", "postgresql://u:p@example.invalid:5432/test?sslmode=disable",
  url + "?options=malformed", url + "?host=elsewhere", url + "#fragment",
  url.replace("postgresql", "https"), url.replace("fixture", "%00"),
])("refuses incomplete or ambiguous URLs before pool construction (%#)", async raw => {
  const r = recorder();
  await expect(runPostgresCase(raw, vi.fn(), r.io)).rejects.toThrow(/^PostgreSQL fixture: invalid TEST_DATABASE_URL$/);
  expect(r.io.pool).not.toHaveBeenCalled();
});

it.each(["127.0.0.2", "127.255.255.254", "[::1]", "[0:0:0:0:0:0:0:1]", "[::ffff:127.0.0.2]"])(
  "allows an explicit local TCP fixture on %s", async host => {
    const r = recorder();
    await runPostgresCase(url.replace("localhost", host) + "?sslmode=disable", vi.fn(), r.io);
    expect(r.io.pool.mock.calls[0][0].ssl).toBe(false);
  },
);

it.each(["127.0.0.1.example.invalid", "128.0.0.1", "[::2]", "[::ffff:192.0.2.1]"])(
  "keeps certificate verification for %s", async host => {
    const r = recorder();
    await runPostgresCase(url.replace("localhost", host), vi.fn(), r.io);
    expect(r.io.pool.mock.calls[0][0].ssl).toEqual({ rejectUnauthorized: true });
  },
);

it("decodes an explicit test URL without passing through connection options", async () => {
  const r = recorder();
  const sample = "fixture@/" + randomUUID();
  const encoded = encodeURIComponent(sample);
  await runPostgresCase(`postgres://tester:${encoded}@db.example.invalid:25432/fixture?sslmode=verify-full`,
    vi.fn(), r.io);
  const config = r.io.pool.mock.calls[0][0];
  expect(config).toMatchObject({
    host: "db.example.invalid", user: "tester", password: sample, database: "fixture",
    port: 25432, ssl: { rejectUnauthorized: true },
  });
  expect(config).not.toHaveProperty("connectionString");
});

it("allows only the reviewed SQL, normalizing checkout line endings", async () => {
  const r = recorder();
  const content = await sql();
  await expect(runPostgresCase(url, vi.fn(), {
    ...r.io, sql: async () => content + "\n-- unreviewed migration",
  })).rejects.toThrow(/changed since review/);
  expect(r.io.pool).not.toHaveBeenCalled();
  await runPostgresCase(url, vi.fn(), { ...r.io, sql: async () => content.replace(/\r?\n/g, "\r\n") });
  expect(r.io.pool).toHaveBeenCalledTimes(1);
});

it.each<Fault>(["connect", "begin", "begin-unknown", "create", "path", "schema", "bootstrap", "table"])(
  "never attempts repository writes after failed %s", async fault => {
    const r = recorder(fault);
    const exercise = vi.fn();
    await expect(runPostgresCase(url, exercise, r.io)).rejects.toThrow(/^PostgreSQL fixture: (?!.*(?:driver|credential))/);
    expect(exercise).not.toHaveBeenCalled();
    const uncertain = fault.startsWith("begin");
    const acquired = fault !== "connect";
    expect(r.statements.filter(s => s.text === "ROLLBACK")).toHaveLength(Number(acquired && !uncertain));
    expect(r.release.mock.calls).toEqual(acquired ? [[uncertain]] : []);
    expect(r.end).toHaveBeenCalledTimes(1);
  },
);

it.each<Fault>(["query", "disconnect", "rollback", "rollback-unknown", "release", "end"])(
  "ends the pool exactly once even on %s", async fault => {
    const r = recorder(fault);
    await expect(runPostgresCase(url, async repo => { await repo.save(example); }, r.io))
      .rejects.toThrow(/^PostgreSQL fixture: (?!.*(?:driver|credential))/);
    expect(r.statements.at(-1)?.text).toBe("ROLLBACK");
    const discard = ["disconnect", "rollback", "rollback-unknown"].includes(fault);
    expect(r.release.mock.calls).toEqual([[discard]]);
    expect(r.end).toHaveBeenCalledTimes(1);
  },
);

it("keeps the original sanitized failure ahead of cleanup failures and never retries release", async () => {
  const r = recorder("rollback", "release", "end");
  await expect(runPostgresCase(url, async () => { throw privateFailure(); }, r.io))
    .rejects.toMatchObject({
      message: "PostgreSQL fixture: repository assertion failed, rollback unconfirmed, " +
        "client release failed, pool shutdown failed",
    });
  expect(r.release.mock.calls).toEqual([[true]]);
  expect(r.end).toHaveBeenCalledTimes(1);
});
