import { describe, expect, it, vi } from "vitest";
import type { AuthorityQueries, AuthorityTransactions } from "./office-authority.repository";
import { inspectOfficeAuthoritySchema, inspectOfficeAuthoritySchemaOnConnection } from "./office-authority-schema";

const row = {
  database_oid: "19", role_oid: "22", schema_oid: "31",
  authority_oid: "55", sequence_oid: "56", compatible: true,
};
function fixture(results: unknown[]) {
  let index = 0;
  const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => {
    if (index >= results.length) throw Error("synthetic unexpected query");
    return { rows: results[index++] };
  });
  const transaction = vi.fn();
  const tx: AuthorityTransactions = {
    transaction<T>(operation: (db: AuthorityQueries) => Promise<T>) {
      transaction();
      return operation({ query } as unknown as AuthorityQueries);
    },
  };
  return { tx, query, transaction };
}
const highest = (value: unknown) => [{ revision: value }];
const sequence = (value: unknown, called: unknown) => [{ last_value: value, is_called: called }];

describe("unwired authority schema attestation", () => {
  it("uses one exact read-only catalog/data/sequence/catalog observation without allocating a revision", async () => {
    const f = fixture([[row], [], sequence("1", false), [row]]);
    expect(await inspectOfficeAuthoritySchema(f.tx, "office_fixture")).toEqual({ ready: true });
    expect(f.transaction).toHaveBeenCalledOnce();
    const calls = f.query.mock.calls;
    expect(calls).toHaveLength(4);
    expect(calls[0][0]).toBe(calls[3][0]);
    expect(calls[0][1]).toEqual(["office_fixture"]);
    expect(calls[3][1]).toEqual(["office_fixture"]);
    expect(calls[0][0]).not.toContain("office_fixture");
    expect(calls[0][0]).toContain("pg_catalog.to_regclass('office_subject_authority')");
    expect(calls[0][0]).toContain("pg_catalog.pg_my_temp_schema() = 0");
    expect(calls[1][0]).toBe("SELECT a.revision::text AS revision FROM office_subject_authority a ORDER BY a.revision DESC LIMIT 1");
    expect(calls[2][0]).toEqual("SELECT last_value::text AS last_value, is_called FROM office_authority_revision_seq");
    for (const [sql] of calls) {
      expect(sql.trim()).toMatch(/^(WITH|SELECT)\b/i);
      expect(sql).not.toMatch(/\b(nextval|setval|CREATE SCHEMA|ALTER TABLE|DROP TABLE|INSERT INTO|UPDATE office_subject_authority)\b/i);
    }
  });

  it("provides an internal exact matcher without serializing schema receipt identifiers", async () => {
    const f = fixture([[row], [], sequence("1", false), [row]]);
    const result = await f.tx.transaction(db => inspectOfficeAuthoritySchemaOnConnection(db, "office_fixture"));
    expect(result.ready).toBe(true);
    if (!result.ready) throw Error();
    expect(result.receipt.matches(row)).toBe(true);
    expect(result.receipt.matches({ ...row, sequence_oid: "99" })).toBe(false);
    expect(JSON.stringify(result)).toBe('{"ready":true,"receipt":{}}');
    expect(Object.isFrozen(result.receipt)).toBe(true);
  });

  it.each(["", "pg_catalog", "pg_temp_1", "information_schema", "public, evil", "UPPER", "x".repeat(64), "x;DROP TABLE a"])(
    "does not query storage for invalid schema %s", async schema => {
      const f = fixture([]);
      expect(await inspectOfficeAuthoritySchema(f.tx, schema)).toEqual({ ready: false, reason: "invalid-schema" });
      expect(f.transaction).not.toHaveBeenCalled();
      expect(f.query).not.toHaveBeenCalled();
    });

  it.each([
    { rows: [] }, { rows: [{ ...row, compatible: false }] }, { rows: [{ ...row, compatible: "true" }] },
    { rows: [{ ...row, authority_oid: "0" }] }, { rows: [{ ...row, role_oid: "4294967296" }] },
    { rows: [{ ...row, sequence_oid: 56 }] }, { rows: [row, row] },
    { rows: {} }, { rows: null }, { rows: { 0: row, length: 1 } }, { rows: [null] }, { rows: [[]] }, { rows: [1] },
  ])("fails closed before private state reads on an invalid catalog result", async ({ rows }) => {
    const f = fixture([rows]);
    expect(await inspectOfficeAuthoritySchema(f.tx, "office_fixture")).toEqual({ ready: false, reason: "catalog-mismatch" });
    expect(f.query).toHaveBeenCalledOnce();
  });

  it.each([
    { max: [], seq: sequence("1", false) },
    { max: highest("5"), seq: sequence("5", true) },
    { max: highest("5"), seq: sequence("6", false) },
    { max: highest("9007199254740993"), seq: sequence("9007199254740994", true) },
  ])("accepts only a non-exhausted sequence whose next revision is ahead", async ({ max, seq }) => {
    const f = fixture([[row], max, seq, [row]]);
    expect(await inspectOfficeAuthoritySchema(f.tx, "office_fixture")).toEqual({ ready: true });
  });

  it.each([
    { max: highest("10"), seq: sequence("9", true) },
    { max: highest("5"), seq: sequence("4", true) },
    { max: highest("5"), seq: sequence("5", false) },
    { max: highest("5"), seq: sequence("9223372036854775807", true) },
    { max: highest("5"), seq: sequence("9223372036854775808", true) },
    { max: highest("0"), seq: sequence("3", true) },
    { max: highest("1"), seq: sequence("01", true) },
    { max: highest(1), seq: sequence("1", true) },
    { max: highest("1"), seq: sequence("1", "true") },
    { max: [], seq: [] },
    { max: [{ revision: "1" }, { revision: "2" }], seq: sequence("2", true) },
    { max: {}, seq: sequence("1", false) },
    { max: { length: 0 }, seq: sequence("1", false) },
    { max: { 0: { revision: "1" }, length: 1 }, seq: sequence("1", true) },
    { max: [null], seq: sequence("1", true) },
    { max: [[]], seq: sequence("1", true) },
    { max: [1], seq: sequence("1", true) },
    { max: [], seq: { 0: { last_value: "1", is_called: false }, length: 1 } },
    { max: [], seq: [null] },
    { max: [], seq: [[]] },
    { max: [], seq: [1] },
  ])("refuses rewound, exhausted, forged or malformed revision state", async ({ max, seq }) => {
    const f = fixture([[row], max, seq]);
    expect(await inspectOfficeAuthoritySchema(f.tx, "office_fixture")).toEqual({ ready: false, reason: "sequence-inconsistent" });
    expect(f.query).toHaveBeenCalledTimes(3);
  });

  it.each(["database_oid", "role_oid", "schema_oid", "authority_oid", "sequence_oid"] as const)(
    "fails closed if final catalog identity changes at %s", async key => {
      const f = fixture([[row], highest("5"), sequence("5", true), [{ ...row, [key]: "98" }]]);
      expect(await inspectOfficeAuthoritySchema(f.tx, "office_fixture")).toEqual({ ready: false, reason: "catalog-mismatch" });
    });

  it.each([{}, null, { 0: row, length: 1 }, [null], [[]], [1]].map(rows => ({ rows })))(
    "refuses malformed final catalog evidence instead of treating it as an attestation", async ({ rows }) => {
      const f = fixture([[row], highest("5"), sequence("5", true), rows]);
      expect(await inspectOfficeAuthoritySchema(f.tx, "office_fixture")).toEqual({ ready: false, reason: "catalog-mismatch" });
    });

  it("does not expose SQL or connection details when checkout, query or commit fails", async () => {
    const tx = { transaction: vi.fn(async () => { throw Error("synthetic private database detail"); }) } satisfies AuthorityTransactions;
    expect(await inspectOfficeAuthoritySchema(tx, "office_fixture")).toEqual({ ready: false, reason: "unavailable" });
    const f = fixture([[row]]);
    expect(await inspectOfficeAuthoritySchema(f.tx, "office_fixture")).toEqual({ ready: false, reason: "unavailable" });
  });
});
