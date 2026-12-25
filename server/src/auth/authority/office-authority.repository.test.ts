import { describe, expect, it, vi } from "vitest";
import { performance } from "node:perf_hooks";
import type { QueryResultRow } from "pg";
import { companyId } from "../company/identity";
import {
  OfficeAuthorityUnavailable, PostgresAuthorityTransactions, PostgresOfficeAuthorityRepository,
  type AuthorityChangeResult, type AuthorityQueries, type AuthorityTransactions, type OfficeAccess,
} from "./office-authority.repository";

const issuer = "https://fixture.example.test";
const a = companyId(issuer, "first-owner"), b = companyId(issuer, "second-owner"), member = companyId(issuer, "member");
const foreign = companyId("https://other.example.test", "member");
const expiresAt = Date.now() + 120_000, expiresMono = Math.floor(performance.now()) + 120_000;

/** Synthetic transaction/SQL contract, not a PostgreSQL implementation. The
 * real optional fixture executes the same statements in a private rolled-back
 * local schema; this fake deterministically models transaction serialization. */
class RecordingTransactions implements AuthorityTransactions {
  private records = new Map<string, OfficeAccess>();
  private next = 0n;
  private queue = Promise.resolve();
  readonly statements: string[] = [];
  failUpdate = false;
  corruptRead = false;

  async transaction<T>(operation: (query: AuthorityQueries) => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.queue;
    this.queue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    const staged = new Map(this.records);
    let locked = false;
    try {
      const result = await operation({
        query: async <R extends QueryResultRow>(statement: string, params: readonly unknown[] = []) => {
          this.statements.push(statement.trim());
          let rows: unknown[] = [];
          if (statement.startsWith("SELECT pg_catalog.pg_advisory_xact_lock")) {
            locked = true;
          } else if (statement.startsWith("SELECT subject") && statement.includes("ANY(")) {
            rows = (params[0] as string[]).flatMap(subject => {
              const row = staged.get(subject);
              return row ? [row] : [];
            });
          } else if (statement.startsWith("SELECT subject")) {
            const row = staged.get(String(params[0]));
            if (row) rows = [this.corruptRead ? { ...row, revision: "not-a-revision" } : row];
          } else if (statement.startsWith("INSERT INTO office_subject_authority")) {
            if (!locked) throw Error("Missing authority transaction lock");
            const subject = String(params[0]), enabled = Boolean(params[1]);
            if (staged.has(subject)) throw Error("Duplicate subject");
            const row = { subject, enabled, revision: String(++this.next) };
            staged.set(subject, row);
            rows = [row];
          } else if (statement.startsWith("UPDATE office_subject_authority")) {
            if (!locked) throw Error("Missing authority transaction lock");
            const subject = String(params[0]), enabled = Boolean(params[1]);
            const old = staged.get(subject);
            if (old && old.revision === params[2]) {
              const row = { subject, enabled, revision: String(++this.next) };
              staged.set(subject, row);
              if (this.failUpdate) throw new OfficeAuthorityUnavailable();
              rows = [row];
            }
          } else throw Error("Unexpected SQL contract");
          return { rows: rows as R[] };
        },
      });
      this.records = staged;
      return result;
    } finally { release(); }
  }
}

const changed = (result: AuthorityChangeResult): OfficeAccess => {
  if (result.kind !== "changed" && result.kind !== "unchanged") throw Error("authority mutation not accepted");
  return result.access;
};

describe("durable company subject authority repository", () => {
  it("requires canonical exact-issuer owners/subjects and never grants a role on its own", async () => {
    const tx = new RecordingTransactions();
    expect(() => new PostgresOfficeAuthorityRepository(tx, issuer, [])).toThrow();
    expect(() => new PostgresOfficeAuthorityRepository(tx, issuer, [foreign])).toThrow();
    const repo = new PostgresOfficeAuthorityRepository(tx, issuer, [a]);
    await expect(repo.read(foreign)).rejects.toThrow(/invalid/i);
    await expect(repo.recordVerifiedAdmission("google:fixture")).rejects.toThrow(/invalid/i);
    expect(tx.statements).toEqual([]);
    const first = await repo.recordVerifiedAdmission(member);
    expect(first).toEqual({ subject: member, enabled: true, revision: "1" });
    expect(await repo.recordVerifiedAdmission(member)).toEqual(first);
    expect(tx.statements.filter(sql => sql.startsWith("INSERT"))).toHaveLength(1);
    // A verified member is not a configured owner, even with a current row.
    expect(await repo.change({ actor: { subject: member, revision: first.revision, expiresAt, expiresMono }, target: a, enabled: false, expectedRevision: null }))
      .toEqual({ kind: "forbidden" });
  });

  it("persists a preemptive block, makes disable/reenable explicit and fences stale writes and old tokens across a new instance", async () => {
    const tx = new RecordingTransactions();
    const repo = new PostgresOfficeAuthorityRepository(tx, issuer, [a]);
    const owner = await repo.recordVerifiedAdmission(a);
    const actor = { subject: a, revision: owner.revision, expiresAt, expiresMono };
    expect(await repo.change({ actor, target: member, expectedRevision: null, enabled: true }))
      .toEqual({ kind: "conflict", current: null });
    const blocked = changed(await repo.change({ actor, target: member, expectedRevision: null, enabled: false }));
    expect(blocked.enabled).toBe(false);
    const restarted = new PostgresOfficeAuthorityRepository(tx, issuer, [a]);
    expect(await restarted.recordVerifiedAdmission(member)).toEqual(blocked);
    expect(changed(await restarted.change({ actor, target: member, expectedRevision: blocked.revision, enabled: false }))).toEqual(blocked);
    const enabled = changed(await restarted.change({ actor, target: member, expectedRevision: blocked.revision, enabled: true }));
    expect(enabled.enabled).toBe(true);
    expect(BigInt(enabled.revision)).toBeGreaterThan(BigInt(blocked.revision));
    expect(await restarted.change({ actor, target: member, expectedRevision: blocked.revision, enabled: false }))
      .toEqual({ kind: "conflict", current: enabled });
    const disabled = changed(await restarted.change({ actor, target: member, expectedRevision: enabled.revision, enabled: false }));
    expect(disabled.enabled).toBe(false);
    expect(BigInt(disabled.revision)).toBeGreaterThan(BigInt(enabled.revision));
    expect(await restarted.read(member)).toEqual(disabled);
  });

  it("does not let concurrent owners disable each other or a stale/disabled actor change another row", async () => {
    const tx = new RecordingTransactions(), repo = new PostgresOfficeAuthorityRepository(tx, issuer, [a, b]);
    const first = await repo.recordVerifiedAdmission(a), second = await repo.recordVerifiedAdmission(b);
    expect(await repo.change({ actor: { subject: a, revision: first.revision, expiresAt, expiresMono }, target: a, expectedRevision: first.revision, enabled: false }))
      .toEqual({ kind: "forbidden" });
    const results = await Promise.all([
      repo.change({ actor: { subject: a, revision: first.revision, expiresAt, expiresMono }, target: b, expectedRevision: second.revision, enabled: false }),
      repo.change({ actor: { subject: b, revision: second.revision, expiresAt, expiresMono }, target: a, expectedRevision: first.revision, enabled: false }),
    ]);
    expect(results.map(result => result.kind).sort()).toEqual(["changed", "forbidden"]);
    const survivors = [await repo.read(a), await repo.read(b)].filter(row => row?.enabled);
    expect(survivors).toHaveLength(1);
    const loser = (await repo.read(a))?.enabled ? b : a;
    const disabled = (await repo.read(loser))!;
    expect(await repo.change({ actor: { subject: loser, revision: disabled.revision, expiresAt, expiresMono }, target: member, expectedRevision: null, enabled: false }))
      .toEqual({ kind: "forbidden" });
  });

  it("serializes first admission against preemptive disable and preserves request identity across a waiting transaction", async () => {
    const tx = new RecordingTransactions(), repo = new PostgresOfficeAuthorityRepository(tx, issuer, [a]);
    const owner = await repo.recordVerifiedAdmission(a), actor = { subject: a, revision: owner.revision, expiresAt, expiresMono };
    const [blocked, login] = await Promise.all([
      repo.change({ actor, target: member, expectedRevision: null, enabled: false }),
      repo.recordVerifiedAdmission(member),
    ]);
    expect(login).toEqual(changed(blocked));
    expect(login.enabled).toBe(false);
    const other = companyId(issuer, "another");
    let started!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held = tx.transaction(async () => { started(); await gate; });
    await waiting;
    const request = { actor, target: other, expectedRevision: null, enabled: false };
    const pending = repo.change(request);
    actor.subject = member;
    actor.revision = login.revision;
    request.target = member;
    release();
    await held;
    expect(changed(await pending)).toMatchObject({ subject: other, enabled: false });
  });

  it("rechecks the exact actor deadline after waiting on the authority transaction", async () => {
    let time = 10;
    const tx = new RecordingTransactions(), repo = new PostgresOfficeAuthorityRepository(tx, issuer, [a], () => time, () => time);
    const owner = await repo.recordVerifiedAdmission(a);
    let started!: () => void, resume!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const held = tx.transaction(async () => { started(); await gate; });
    await waiting;
    const pending = repo.change({ actor: { subject: a, revision: owner.revision, expiresAt: 20, expiresMono: 20 },
      target: member, expectedRevision: null, enabled: false });
    time = 20;
    resume();
    await held;
    expect(await pending).toEqual({ kind: "forbidden" });
    expect(await repo.read(member)).toBeNull();
    expect(await repo.readMany([a, a, member])).toEqual(new Map([[a, owner]]));
  });

  it("rejects a stalled-wall actor whose captured monotonic ceiling expires while the transaction waits", async () => {
    let time = 10, elapsed = 100;
    const tx = new RecordingTransactions(), repo = new PostgresOfficeAuthorityRepository(tx, issuer, [a], () => time, () => elapsed);
    const owner = await repo.recordVerifiedAdmission(a);
    let started!: () => void, resume!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const held = tx.transaction(async () => { started(); await gate; });
    await waiting;
    const pending = repo.change({ actor: { subject: a, revision: owner.revision,
      expiresAt: 20, expiresMono: 110 }, target: member, expectedRevision: null, enabled: false });
    elapsed = 110;
    resume();
    await held;
    expect(await pending).toEqual({ kind: "forbidden" });
    expect(await repo.read(member)).toBeNull();
  });

  it("rejects an owner mutation if the server clock moves backward while the transaction waits", async () => {
    let time = 10;
    const tx = new RecordingTransactions(), repo = new PostgresOfficeAuthorityRepository(tx, issuer, [a], () => time, () => time);
    const owner = await repo.recordVerifiedAdmission(a);
    let started!: () => void, resume!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const held = tx.transaction(async () => { started(); await gate; });
    await waiting;
    const request = { actor: { subject: a, revision: owner.revision, expiresAt: 20, expiresMono: 20 },
      target: member, expectedRevision: null, enabled: false };
    const pending = repo.change(request);
    time = 9;
    resume();
    await held;
    expect(await pending).toEqual({ kind: "forbidden" });
    time = 11;
    expect(await repo.change(request)).toEqual({ kind: "forbidden" });
    expect(await repo.read(member)).toBeNull();
  });

  it("rolls back a failed change, never returns fabricated authority, and fails closed on malformed persisted state", async () => {
    const tx = new RecordingTransactions(), repo = new PostgresOfficeAuthorityRepository(tx, issuer, [a]);
    const owner = await repo.recordVerifiedAdmission(a), old = await repo.recordVerifiedAdmission(member);
    const request = { actor: { subject: a, revision: owner.revision, expiresAt, expiresMono }, target: member, expectedRevision: old.revision, enabled: false };
    tx.failUpdate = true;
    await expect(repo.change(request)).rejects.toThrow(OfficeAuthorityUnavailable);
    tx.failUpdate = false;
    expect(await repo.read(member)).toEqual(old);
    const next = changed(await repo.change(request));
    expect(BigInt(next.revision)).toBeGreaterThan(BigInt(old.revision));
    tx.corruptRead = true;
    await expect(repo.read(member)).rejects.toThrow(OfficeAuthorityUnavailable);
  });
});

describe("Postgres transaction adapter", () => {
  it("begins a fresh read-committed transaction with bounded statements, commits, and releases", async () => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: [] })), release = vi.fn();
    const connection = { query, release };
    const tx = new PostgresAuthorityTransactions({ connect: async () => connection });
    await expect(tx.transaction(async db => { await db.query("SELECT synthetic"); return "accepted"; })).resolves.toBe("accepted");
    expect(query.mock.calls.map(call => call[0])).toEqual([
      "BEGIN ISOLATION LEVEL READ COMMITTED", "SET LOCAL statement_timeout = '5000ms'",
      "SET LOCAL lock_timeout = '2000ms'", "SET LOCAL idle_in_transaction_session_timeout = '10000ms'",
      "SELECT synthetic", "COMMIT",
    ]);
    expect(release).toHaveBeenCalledWith(false);
  });

  it("does not confirm a failed/ambiguous commit and discards a connection that cannot roll back", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === "COMMIT" || sql === "ROLLBACK") throw Error("Private DB detail");
      return { rows: [] };
    });
    const release = vi.fn();
    const tx = new PostgresAuthorityTransactions({ connect: async () => ({ query, release }) });
    await expect(tx.transaction(async () => "never confirmed")).rejects.toThrow(OfficeAuthorityUnavailable);
    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(release).toHaveBeenCalledWith(true);
  });
});
