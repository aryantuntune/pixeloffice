import type { QueryResult, QueryResultRow } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgresLayoutStore, type LayoutConnection } from "./postgres-layout-store";
import type { LayoutTransaction } from "./layout-store";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

// Model the driver's changing status byte separately from the last command
// tag and actual readiness. Real pooled sockets are covered in the contract.
function connection() {
  const state = { status: "I", ready: true };
  const commands: string[] = [];
  const fault: {
    after?: (text: string, result: QueryResult) => QueryResult | QueryResult[] | void;
    before?: (text: string) => Promise<void> | void;
  } = {};
  const release = vi.fn();
  const client: LayoutConnection = {
    on: vi.fn(), off: vi.fn(), release,
    getTransactionStatus: () => state.status,
    get readyForQuery() { return state.ready; },
    async query<R extends QueryResultRow>(text: string): Promise<QueryResult<R>> {
      commands.push(text);
      state.ready = false;
      await fault.before?.(text);
      const command = text.split(" ")[0];
      if (command === "BEGIN") state.status = "T";
      if (command === "COMMIT" || command === "ROLLBACK") state.status = "I";
      state.ready = true;
      const result = { command, rows: [], rowCount: 0, oid: 0, fields: [] };
      return (fault.after?.(text, result) ?? result) as QueryResult<R>;
    },
  };
  const connect = vi.fn(async () => client);
  const store = new PostgresLayoutStore({ connect });
  return { state, client, fault, release, commands, connect, store };
}

const begin = "BEGIN ISOLATION LEVEL READ COMMITTED";
const readOnlyBegin = begin + " READ ONLY";
const set = expect.stringContaining("SET LOCAL idle_in_transaction_session_timeout");
const lock = expect.stringContaining("pg_advisory_xact_lock");
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("layout storage owns only a verified PostgreSQL transaction", () => {
  it.each(["T", "E", "busy I", "missing status", "missing readiness", "throwing status"])(
    "rejects %s before any SQL, including a bare reader or read-only transaction", async fault => {
      for (const mode of ["read", "write", "read-only"] as const) {
        const test = connection();
        if (fault === "T" || fault === "E") test.state.status = fault;
        if (fault === "busy I") test.state.ready = false;
        if (fault === "missing status") delete test.client.getTransactionStatus;
        if (fault === "missing readiness") Object.defineProperty(test.client, "readyForQuery", { value: undefined });
        if (fault === "throwing status") test.client.getTransactionStatus = () => { throw Error("private driver detail"); };
        const work = vi.fn(async () => 1);
        const error = await (mode === "read" ? test.store.plans() :
          test.store.transaction(work, { readOnly: mode === "read-only" })).catch(e => e);
        expect(error).toMatchObject({ reason: "checkout", uncertain: false });
        expect(String(error) + JSON.stringify(error)).not.toContain("private driver detail");
        expect(work).not.toHaveBeenCalled();
        expect(test.commands).toEqual([]);
        expect(test.release.mock.calls).toEqual([[true]]);
      }
    },
  );

  it("uses idle readers and exact BEGIN/COMMIT while allowing ordinary multi-statement results", async () => {
    const test = connection();
    await expect(test.store.plans()).resolves.toEqual([]);
    expect(test.commands).toHaveLength(1);
    expect(test.release.mock.calls).toEqual([[false]]);
    test.commands.length = 0;
    test.fault.after = (text, result) => text.startsWith("SET LOCAL") || text.includes("CREATE TABLE IF NOT EXISTS")
      ? [result, result, result] : undefined;
    await expect(test.store.transaction(async tx => tx.registeredProcesses(), { readOnly: true })).resolves.toEqual([]);
    expect(test.commands).toEqual([readOnlyBegin, set, lock, expect.stringContaining("SELECT token"), "COMMIT"]);
    expect(test.state).toEqual({ status: "I", ready: true });
    await test.store.migrate();
    expect(test.commands.slice(-5)).toEqual([begin, set, lock, expect.stringContaining("CREATE TABLE IF NOT EXISTS"), "COMMIT"]);
    expect(test.release.mock.calls).toEqual([[false], [false], [false]]);
  });

  it.each(["unexpected transaction", "unfinished"])("rejects a bare reader whose completed query reports %s", async fault => {
    const test = connection();
    test.fault.after = () => {
      if (fault === "unexpected transaction") test.state.status = "T";
      else test.state.ready = false;
    };
    await expect(test.store.plans()).rejects.toMatchObject({ reason: "query", uncertain: false });
    expect(test.commands).toHaveLength(1);
    expect(test.release.mock.calls).toEqual([[true]]);
  });

  it.each(["wrong tag", "multiple tags", "idle instead of T", "unfinished"])(
    "refuses a BEGIN with %s without running SQL or rollback in an unconfirmed transaction", async fault => {
      const test = connection();
      test.fault.after = (text, result) => {
        if (text !== begin) return;
        if (fault === "wrong tag") return { ...result, command: "SELECT" };
        if (fault === "multiple tags") return [result, result];
        if (fault === "idle instead of T") test.state.status = "I";
        if (fault === "unfinished") test.state.ready = false;
      };
      await expect(test.store.transaction(async () => 1)).rejects.toMatchObject({ reason: "query", uncertain: false });
      expect(test.commands).toEqual([begin]);
      expect(test.release.mock.calls).toEqual([[true]]);
    },
  );

  it.each(["idle instead of T", "unfinished"])("does not issue another query after ordinary SQL becomes %s", async fault => {
    const test = connection();
    test.fault.after = text => {
      if (text.includes("pg_advisory_xact_lock")) {
        if (fault === "idle instead of T") test.state.status = "I";
        else test.state.ready = false;
      }
    };
    const work = vi.fn(async () => 1);
    await expect(test.store.transaction(work)).rejects.toMatchObject({ reason: "query", uncertain: false });
    expect(work).not.toHaveBeenCalled();
    expect(test.commands).toEqual([begin, set, lock]);
    expect(test.release.mock.calls).toEqual([[true]]);
  });

  it.each(["idle", "busy", "missing evidence"])("refuses COMMIT before dispatch on %s state", async fault => {
    const test = connection();
    await expect(test.store.transaction(async () => {
      if (fault === "idle") test.state.status = "I";
      if (fault === "busy") test.state.ready = false;
      if (fault === "missing evidence") delete test.client.getTransactionStatus;
      return 1;
    })).rejects.toMatchObject({ reason: "query", uncertain: false });
    expect(test.commands).toEqual([begin, set, lock]);
    expect(test.release.mock.calls).toEqual([[true]]);
  });

  it.each(["wrong tag", "multiple tags", "wrong phase", "unfinished", "lost reply"])(
    "treats dispatched COMMIT with %s as uncertain and never attempts rollback or replay", async fault => {
      const test = connection();
      test.fault.after = (text, result) => {
        if (text !== "COMMIT") return;
        if (fault === "wrong tag") return { ...result, command: "ROLLBACK" };
        if (fault === "multiple tags") return [result, result];
        if (fault === "wrong phase") test.state.status = "T";
        if (fault === "unfinished") test.state.ready = false;
        if (fault === "lost reply") throw Error("private driver detail");
      };
      const error = await test.store.transaction(async () => 1).catch(e => e);
      expect(error).toMatchObject({ reason: "query", uncertain: true });
      expect(String(error) + JSON.stringify(error)).not.toContain("private driver detail");
      expect(test.commands).toEqual([begin, set, lock, "COMMIT"]);
      expect(test.release.mock.calls).toEqual([[true]]);
    },
  );

  it("rolls back a known owned domain rejection, then seals the retained transaction", async () => {
    const test = connection();
    const conflict = Error("sentinel domain rejection");
    let retained: LayoutTransaction | undefined;
    await expect(test.store.transaction(async tx => { retained = tx; throw conflict; })).rejects.toBe(conflict);
    expect(test.commands).toEqual([begin, set, lock, "ROLLBACK"]);
    expect(test.release.mock.calls).toEqual([[false]]);
    await expect(retained!.plans()).rejects.toMatchObject({ uncertain: false });
    expect(test.commands).toEqual([begin, set, lock, "ROLLBACK"]);
  });

  it.each(["wrong tag", "wrong phase", "busy", "failed"])("does not recycle after %s rollback evidence", async fault => {
    const test = connection();
    const conflict = Error("domain");
    test.fault.after = (text, result) => {
      if (text !== "ROLLBACK") return;
      if (fault === "wrong tag") return { ...result, command: "COMMIT" };
      if (fault === "wrong phase") test.state.status = "T";
      if (fault === "busy") test.state.ready = false;
      if (fault === "failed") throw Error("private driver detail");
    };
    await expect(test.store.transaction(async () => { throw conflict; })).rejects.toBe(conflict);
    expect(test.commands).toEqual([begin, set, lock, "ROLLBACK"]);
    expect(test.release.mock.calls).toEqual([[true]]);
  });

  it("does not queue parallel SQL or rollback over an owned in-flight query", async () => {
    const test = connection();
    const sent = gate(), finish = gate();
    test.fault.before = async text => {
      if (text.includes("FROM office_layout_drafts")) { sent.release(); await finish.wait; }
    };
    try {
      await expect(test.store.transaction(async tx => {
        const first = tx.plans();
        await sent.wait;
        try { await tx.active(); }
        finally { finish.release(); await first.catch(() => {}); }
      })).rejects.toMatchObject({ uncertain: false });
      expect(test.commands).toEqual([begin, set, lock, expect.stringContaining("FROM office_layout_drafts")]);
      expect(test.release.mock.calls).toEqual([[true]]);
    } finally { finish.release(); }
  });

  it("seals a timed-out work callback, so its later query cannot reach the discarded socket", async () => {
    vi.useFakeTimers();
    const test = connection();
    const started = gate(), late = gate(), finished = gate();
    const work = expect(test.store.transaction(async tx => {
      started.release(); await late.wait;
      try { await tx.plans(); }
      finally { finished.release(); }
    })).rejects.toMatchObject({ uncertain: false, reason: "timeout" });
    await started.wait;
    await vi.advanceTimersByTimeAsync(4600);
    await work;
    late.release(); await finished.wait;
    expect(test.commands).toEqual([begin, set, lock]);
    expect(test.release.mock.calls).toEqual([[true]]);
  });

  it.each(["checkout", "read", "BEGIN", "work", "COMMIT"])(
    "rejects a %s completion beyond the absolute deadline even if timer callback has not run", async at => {
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const test = connection();
      const expire = () => { now = 4501; };
      test.fault.after = text => {
        if ((at === "BEGIN" && text === begin) || (at === "COMMIT" && text === "COMMIT") || at === "read") expire();
      };
      if (at === "checkout") test.connect.mockImplementation(async () => { expire(); return test.client; });
      const result = at === "read" ? test.store.plans() : test.store.transaction(async () => {
        if (at === "work") expire();
        return 1;
      });
      await expect(result).rejects.toMatchObject({ reason: "timeout", uncertain: at === "COMMIT" });
      await Promise.resolve(); // late checkout callback has adopted/discarded exactly once
      expect(test.release.mock.calls).toEqual([[true]]);
      expect(test.commands.includes("COMMIT")).toBe(at === "COMMIT");
      expect(test.commands).not.toContain("ROLLBACK");
      if (at === "checkout") expect(test.commands).toEqual([]);
    },
  );

  it("a dirty pre-SQL release failure is definite, while release failure after COMMIT is uncertain", async () => {
    for (const dirty of [true, false]) {
      const test = connection();
      if (dirty) test.state.status = "T";
      test.release.mockImplementation(() => { throw Error("private driver detail"); });
      const error = await test.store.transaction(async () => 1).catch(e => e);
      expect(error).toMatchObject({ reason: "release", uncertain: !dirty });
      expect(String(error) + JSON.stringify(error)).not.toContain("private driver detail");
      expect(test.commands).toEqual(dirty ? [] : [begin, set, lock, "COMMIT"]);
      expect(test.release).toHaveBeenCalledOnce();
    }
  });
});
