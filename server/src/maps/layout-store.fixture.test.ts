import { randomBytes } from "node:crypto";
import type { QueryResult, QueryResultRow } from "pg";
import { expect, it, vi } from "vitest";
import { layoutDriver, postgresFixture, type LayoutFixtureDriver } from "./layout-store.fixture";
import type { LayoutConnection } from "./postgres-layout-store";

const database = "pixeloffice_layout_test_contract";
const role = "fixture";
const url = new URL("postgresql://127.0.0.1:1/" + database);
url.username = role;
url.password = randomBytes(18).toString("hex");

function recorder() {
  const commands: string[] = [];
  const fault = { at: "" };
  let phase = "I";
  const client: LayoutConnection = {
    on: vi.fn(), off: vi.fn(), release: vi.fn(),
    getTransactionStatus: () => phase,
    readyForQuery: true,
    async query<R extends QueryResultRow>(sql: string, values?: unknown[]) {
      commands.push(sql);
      let rows: unknown[] = [];
      if (sql.includes("current_database()")) {
        rows = [{ db: fault.at === "database" ? "other" : database, role: fault.at === "role" ? "other" : role }];
      } else if (sql.includes("pg_namespace")) {
        rows = [{ id: fault.at === "namespace" ? "29" : "28" }];
      } else if (sql.includes("pg_class")) {
        const names = values?.[0] as string[];
        rows = names.map((name, i) => ({ name, id: String(i + (fault.at === "replacement" ? 102 : 100)) }));
        if (fault.at === "missing") rows.pop();
      }
      if (sql === "BEGIN") phase = "T";
      else if (sql === "COMMIT" || sql === "ROLLBACK") phase = "I";
      return { command: sql, rows } as unknown as QueryResult<R>;
    },
  };
  const end = vi.fn(async () => {});
  const pool = vi.fn(async () => ({ connect: async () => client, end }));
  const migration = vi.fn(layoutDriver.migration);
  const io: LayoutFixtureDriver = { migration, pool };
  const connect = () => postgresFixture(url.href, undefined, io);
  return { connect, io, end, client, fault, commands, pool, migration };
}

it("rejects changed migration bytes before constructing a pool", async () => {
  const test = recorder();
  const reviewed = await layoutDriver.migration();
  test.io.migration = async () => Buffer.concat([reviewed, Buffer.from("\n-- changed")]);
  await expect(test.connect()).rejects.toThrow("changed since review");
  expect(test.pool).not.toHaveBeenCalled();
  expect(test.commands).toEqual([]);
});

it.each(["database", "role"])("checks the actual %s before any DDL", async at => {
  const test = recorder();
  test.fault.at = at;
  await expect(test.connect()).rejects.toThrow("setup failed");
  expect(test.commands).toEqual(["BEGIN", expect.stringContaining("current_database()"), "ROLLBACK"]);
  expect(test.client.release).toHaveBeenCalledWith(true);
  expect(test.end).toHaveBeenCalledOnce();
});

it("checks all five permanent tables before setup commit and discards a partial bootstrap", async () => {
  const test = recorder();
  test.fault.at = "missing";
  await expect(test.connect()).rejects.toThrow("setup failed");
  expect(test.commands).toContain("ROLLBACK");
  expect(test.commands).not.toContain("COMMIT");
  expect(test.client.release).toHaveBeenCalledWith(true);
});

it.each(["database", "role", "namespace", "missing", "replacement"])(
  "stops before repository operations or migration replay on %s drift", async fault => {
    const test = recorder();
    const fixture = await test.connect();
    try {
      test.commands.length = 0;
      test.fault.at = fault;
      await expect(fixture.store.plans()).rejects.toMatchObject({ reason: "checkout" });
      expect(test.commands.join(" ")).not.toContain("FROM office_layout_drafts");
      expect(test.client.release).toHaveBeenLastCalledWith(true);
      await expect(fixture.reopen()).rejects.toThrow();
      expect(test.commands.join(" ")).not.toMatch(/CREATE SCHEMA|CREATE TABLE|COMMIT/);
      expect(test.commands).toContain("ROLLBACK");
    } finally { await fixture.close(); }
  },
);

it("pins the executed copy for setup and reopen and checks every object in the original namespace", async () => {
  const expected = await layoutDriver.migration();
  const test = recorder();
  const fixture = await test.connect();
  try {
    test.migration.mockRejectedValueOnce(new Error("must not read the file again"));
    await fixture.reopen();
    expect(test.migration).toHaveBeenCalledOnce();
    expect(test.commands.filter(q => q === expected.toString("utf8"))).toHaveLength(2);
    expect(test.commands.filter(q => q.startsWith("CREATE SCHEMA"))).toHaveLength(1);
    const checks = test.commands.filter(q => q.includes("pg_class"));
    expect(checks).toHaveLength(3);
    for (const sql of checks) {
      for (const clause of ["pg_catalog.to_regclass", "c.relnamespace = $2", "r.rolname = current_user",
        "c.relkind = 'r'", "c.relpersistence = 'p'"]) expect(sql).toContain(clause);
    }
  } finally { await fixture.close(); }
});
