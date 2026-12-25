import { describe, expect, it, vi } from "vitest";
import type { AuthorityQueries } from "./office-authority.repository";
import { createRegistrationObservation } from "./office-registration-observation.internal";
import { prepareObservedOwnRegistration } from "./office-registration-observation";
import type { BoundOfficeAuthorityStorage } from "./bound-office-authority-storage";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { Database } from "../../persistence/database";
import { claimLayoutRegistration, VersionedLayouts } from "../../maps/layout-repository";
import { MemoryLayoutStore } from "../../maps/memory-layout-store";
import { PostgresLayoutStore, LAYOUT_TRANSACTION_LOCK } from "../../maps/postgres-layout-store";

const schema = "fixture_schema", namespace = "13";
const base = Object.freeze({ relation_oid: "17", primary_oid: "18", schema_oid: namespace });
const deferred = <T>() => { let resolve!: (result: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
const result = (rows: unknown[], command = "SELECT") => ({ rows, command });
const catalog = (sql: string) => sql.includes("WITH target AS");
const lock = (sql: string) => sql.startsWith("LOCK TABLE");
const tryLock = (sql: string) => sql.includes("pg_try_advisory_xact_lock");

function fixture() {
  let active = true, bound = true;
  const hooks = {
    tryLock: async () => result([{ locked: true }]),
    catalog: async () => result([base]),
    lock: async () => result([], "LOCK"),
    sole: async () => true as unknown,
    after: async () => {},
  };
  const query = vi.fn(async (sql: string) => {
    if (tryLock(sql)) return hooks.tryLock();
    if (catalog(sql)) return hooks.catalog();
    if (lock(sql)) return hooks.lock();
    throw Error("unexpected fixture SQL");
  });
  const local = {
    locallyOwned: () => active,
    readSole: vi.fn(async () => await hooks.sole() as boolean),
  };
  const readOnly = vi.fn(async (work: (db: AuthorityQueries) => Promise<unknown>) => {
    const value = await work({ query } as AuthorityQueries);
    await hooks.after(); // held confirmed-COMMIT receipt seam, not live SQL
    return value;
  });
  const callReadOnly = <T>(work: (db: AuthorityQueries) => Promise<T>) => readOnly(work) as Promise<T>;
  const witness = createRegistrationObservation({ schema, namespace, current: () => bound, readOnly: callReadOnly }, local);
  return { witness, hooks, query, local, readOnly, callReadOnly,
    stop: () => { active = false; }, closeBinding: () => { bound = false; } };
}

describe("unwired current own-registration observation", () => {
  it("attests a bounded qualified registry under separate try-lock and NOWAIT, then pins first confirmed OIDs", async () => {
    const f = fixture();
    expect(Object.keys(f.witness).sort()).toEqual(["close", "locallyOwned", "observe"]);
    expect(f.witness.locallyOwned()).toBe(true); // LOCAL ONLY, no durable observation yet
    expect(f.query).not.toHaveBeenCalled();
    expect(await f.witness.observe()).toBe("sole");
    const calls = f.query.mock.calls.map(c => c[0]);
    expect(calls).toHaveLength(5);
    expect(calls[0]).toContain("pg_try_advisory_xact_lock");
    expect(f.query).toHaveBeenNthCalledWith(1, expect.any(String), [LAYOUT_TRANSACTION_LOCK]);
    expect(catalog(calls[1])).toBe(true);
    expect(calls[2]).toBe('LOCK TABLE ONLY "fixture_schema".office_layout_processes IN ACCESS SHARE MODE NOWAIT');
    expect(calls[3]).toBe(calls[1]);
    expect(calls[4]).toBe(calls[1]);
    expect(f.query).toHaveBeenNthCalledWith(2, expect.any(String), ['"fixture_schema".office_layout_processes', namespace, schema]);
    expect(f.local.readSole).toHaveBeenCalledOnce();
    expect(await f.witness.observe()).toBe("sole");
    expect(f.readOnly).toHaveBeenCalledTimes(2);
    f.hooks.catalog = async () => result([{ ...base, primary_oid: "19" }]);
    expect(await f.witness.observe()).toBe("lost");
    expect(f.local.readSole).toHaveBeenCalledTimes(2);
    f.hooks.catalog = async () => result([base]);
    expect(await f.witness.observe()).toBe("lost");
    expect(f.witness.locallyOwned()).toBe(false); expect(f.readOnly).toHaveBeenCalledTimes(3);
  });

  it("busy try-lock grants no proof or cached sole and does not queue table/data reads", async () => {
    const f = fixture();
    f.hooks.tryLock = async () => result([{ locked: false }]);
    expect(await f.witness.observe()).toBe("busy");
    expect(f.query).toHaveBeenCalledOnce(); expect(f.local.readSole).not.toHaveBeenCalled();
    f.hooks.tryLock = async () => result([{ locked: true }]);
    expect(await f.witness.observe()).toBe("sole");
    f.hooks.tryLock = async () => result([{ locked: false }]);
    expect(await f.witness.observe()).toBe("busy");
    expect(f.local.readSole).toHaveBeenCalledOnce(); expect(f.witness.locallyOwned()).toBe(true);
  });

  it.each([[], [null], [{ locked: "false" }], [{ locked: 0 }], [{ locked: true, extra: 1 }], [{ locked: true }, { locked: false }], {}].map(rows => ({ rows })))(
    "fails closed on malformed try-lock evidence before registry/catalog access", async ({ rows }) => {
      const f = fixture();
      f.hooks.tryLock = async () => ({ rows, command: "SELECT" }) as ReturnType<typeof result>;
      expect(await f.witness.observe()).toBe("unavailable");
      expect(f.query).toHaveBeenCalledOnce(); expect(f.local.readSole).not.toHaveBeenCalled();
      expect(await f.witness.observe()).toBe("lost");
    });

  it.each(["try", "catalog"] as const)("requires the actual SELECT command receipt for %s", async phase => {
    const f = fixture();
    if (phase === "try") f.hooks.tryLock = async () => result([{ locked: true }], "UPDATE");
    else f.hooks.catalog = async () => result([base], "UPDATE");
    expect(await f.witness.observe()).toBe("unavailable");
    expect(f.local.readSole).not.toHaveBeenCalled();
    expect(await f.witness.observe()).toBe("lost");
  });

  it.each([
    { relation_oid: "0" }, { relation_oid: "01" }, { relation_oid: 17 }, { relation_oid: null }, { relation_oid: "4294967296" },
    { primary_oid: "0" }, { primary_oid: "17" }, { primary_oid: undefined }, { schema_oid: "14" }, { schema_oid: 13 },
    { unexpected: true },
  ])("refuses malformed catalog identity before taking any relation lock", async patch => {
    const f = fixture();
    f.hooks.catalog = async () => result([{ ...base, ...patch }]);
    expect(await f.witness.observe()).toBe("unavailable");
    expect(f.query.mock.calls.some(([sql]) => lock(sql))).toBe(false);
    expect(f.local.readSole).not.toHaveBeenCalled();
    expect(await f.witness.observe()).toBe("lost");
  });

  it.each([null, {}, [null], [base, base], { 0: base, length: 1 }].map(rows => ({ rows })))("refuses malformed catalog array evidence", async ({ rows }) => {
    const f = fixture(); f.hooks.catalog = async () => ({ rows, command: "SELECT" }) as ReturnType<typeof result>;
    expect(await f.witness.observe()).toBe("unavailable"); expect(f.local.readSole).not.toHaveBeenCalled();
  });

  it("requires the built-in heap table access method by catalog OID, not a same-handler alternate AM", async () => {
    const f = fixture();
    // The actual registry catalog must reject a different table AM even if
    // the ordinary relation, UUID column and primary-index identities match.
    f.hooks.catalog = async () => result([]);
    expect(await f.witness.observe()).toBe("lost");
    const catalogSql = f.query.mock.calls.find(([sql]) => catalog(sql))?.[0] ?? "";
    expect(catalogSql).toContain("t.relam=(SELECT oid FROM pg_catalog.pg_am WHERE amname='heap' AND amtype='t')");
    expect(f.local.readSole).not.toHaveBeenCalled();
    expect(f.query.mock.calls.some(([sql]) => lock(sql))).toBe(false);
  });

  it("confirmed missing/incompatible registry is terminal, never reads or locks a possible shadow", async () => {
    const f = fixture(); f.hooks.catalog = async () => result([]);
    expect(await f.witness.observe()).toBe("lost");
    expect(f.query.mock.calls.some(([sql]) => lock(sql))).toBe(false);
    expect(f.local.readSole).not.toHaveBeenCalled();
    f.hooks.catalog = async () => result([base]);
    expect(await f.witness.observe()).toBe("lost");
  });

  it.each(["relation_oid", "primary_oid"] as const)("does not read registry when its %s changes between catalog and locked proof", async key => {
    const f = fixture(); let reads = 0;
    f.hooks.catalog = async () => result([{ ...base, [key]: ++reads === 1 ? base[key] : "19" }]);
    expect(await f.witness.observe()).toBe("lost"); expect(f.local.readSole).not.toHaveBeenCalled();
    expect(f.query.mock.calls.filter(([sql]) => catalog(sql))).toHaveLength(2);
  });

  it.each(["extra catalog behavior", "relation_oid", "primary_oid", "malformed"] as const)(
    "rechecks the exact registry after membership and rejects %s before reporting sole", async kind => {
      const f = fixture(); let reads = 0;
      f.hooks.catalog = async () => {
        if (++reads < 3) return result([base]);
        // The first two exact observations are not the final catalog state.
        expect(f.local.readSole).toHaveBeenCalledOnce();
        if (kind === "extra catalog behavior") return result([]);
        if (kind === "malformed") return result([{ ...base, relation_oid: "01" }]);
        return result([{ ...base, [kind]: "19" }]);
      };
      expect(await f.witness.observe()).toBe(kind === "malformed" ? "unavailable" : "lost");
      expect(reads).toBe(3); expect(f.local.readSole).toHaveBeenCalledOnce();
      f.hooks.catalog = async () => result([base]);
      expect(await f.witness.observe()).toBe("lost");
      expect(f.local.locallyOwned()).toBe(true);
    });

  it.each(["unexpected command", "unexpected rows", "throws"] as const)("refuses unconfirmed relation lock: %s", async kind => {
    const f = fixture();
    f.hooks.lock = async () => {
      if (kind === "throws") throw Error("private lock detail");
      return kind === "unexpected command" ? result([], "SELECT") : result([{ any: 1 }], "LOCK");
    };
    expect(await f.witness.observe()).toBe("unavailable");
    expect(f.local.readSole).not.toHaveBeenCalled(); expect(await f.witness.observe()).toBe("lost");
  });

  it("confirmed bounded not-sole result terminally retires only the witness", async () => {
    const f = fixture(); expect(await f.witness.observe()).toBe("sole");
    f.hooks.sole = async () => false;
    expect(await f.witness.observe()).toBe("lost"); expect(f.local.locallyOwned()).toBe(true);
    f.hooks.sole = async () => true; expect(await f.witness.observe()).toBe("lost");
  });

  it.each(["false", 0, null, undefined])("refuses malformed not-sole receipt without coercion", async value => {
    const f = fixture(); f.hooks.sole = async () => value;
    expect(await f.witness.observe()).toBe("unavailable"); expect(await f.witness.observe()).toBe("lost");
  });

  it.each(["try", "catalog", "lock", "sole", "final catalog", "commit"] as const)("one in-flight and no late revival after local stop at %s", async phase => {
    const f = fixture(), entered = deferred<void>(), held = deferred<void>();
    const pause = async () => { entered.resolve(); await held.promise; };
    if (phase === "try") f.hooks.tryLock = async () => { await pause(); return result([{ locked: true }]); };
    if (phase === "catalog") f.hooks.catalog = async () => { await pause(); return result([base]); };
    if (phase === "lock") f.hooks.lock = async () => { await pause(); return result([], "LOCK"); };
    if (phase === "sole") f.hooks.sole = async () => { await pause(); return true; };
    if (phase === "final catalog") {
      let reads = 0;
      f.hooks.catalog = async () => { if (++reads === 3) await pause(); return result([base]); };
    }
    if (phase === "commit") f.hooks.after = pause;
    const pending = f.witness.observe(); await entered.promise;
    expect(await f.witness.observe()).toBe("busy"); expect(f.readOnly).toHaveBeenCalledOnce();
    f.stop(); expect(f.witness.locallyOwned()).toBe(false);
    held.resolve(); expect(await pending).toBe("lost");
    expect(await f.witness.observe()).toBe("lost"); expect(f.readOnly).toHaveBeenCalledOnce();
  });

  it.each(["witness", "binding"] as const)("close during held COMMIT receipt never publishes sole for %s", async which => {
    const f = fixture(), entered = deferred<void>(), held = deferred<void>();
    f.hooks.after = async () => { entered.resolve(); await held.promise; };
    const pending = f.witness.observe(); await entered.promise;
    if (which === "witness") f.witness.close(); else f.closeBinding();
    held.resolve(); expect(await pending).toBe("lost");
    expect(f.witness.locallyOwned()).toBe(false); expect(await f.witness.observe()).toBe("lost");
    expect(f.local.locallyOwned()).toBe(true); // no layout status mutation
  });

  it("indeterminate commit does not return sole or launch another observation", async () => {
    const f = fixture(); f.hooks.after = async () => { throw Error("private commit detail"); };
    expect(await f.witness.observe()).toBe("unavailable"); expect(f.local.readSole).toHaveBeenCalledOnce();
    expect(await f.witness.observe()).toBe("lost"); expect(f.readOnly).toHaveBeenCalledOnce();
  });

  it.each(["public", "pg_temp", "a;DROP", "", "other,public", "UPPER"])("rejects unsafe schema before any operation", value => {
    const f = fixture();
    expect(() => createRegistrationObservation({ schema: value, namespace,
      current: () => true, readOnly: f.callReadOnly }, f.local)).toThrow(/authorization storage is unavailable/);
    expect(f.readOnly).not.toHaveBeenCalled();
  });
});

describe("concrete local registration claim (synthetic database objects, no connections)", () => {
  const url = "postgresql://fixture:fixture@127.0.0.1:5432/fixture_db?sslmode=disable";
  const strict = () => new Database({ connectionString: url, autoMigrate: false }, { OFFICE_DEPLOYMENT_PROFILE: "enterprise" });
  async function syntheticLayout(database: Database) {
    const store = new PostgresLayoutStore(database);
    const memory = new MemoryLayoutStore();
    // Only the local coordinator lifecycle is simulated. Neither this fake
    // transaction nor an injectable bound-store test can prove a real DB.
    vi.spyOn(store, "transaction").mockImplementation((work) => memory.transaction(work));
    return { layout: new VersionedLayouts(store), memory };
  }

  it("requires concrete same strict Database, confirmed local registration and one claim across all callers", async () => {
    const database = strict(), other = strict(), legacy = new Database({ connectionString: url, autoMigrate: false }, {});
    try {
      const { layout, memory } = await syntheticLayout(database);
      const unsupported = new VersionedLayouts(new MemoryLayoutStore());
      await unsupported.initialize(buildDefaultBuilding());
      const legacyLayout = (await syntheticLayout(legacy)).layout; await legacyLayout.initialize(buildDefaultBuilding());
      expect(claimLayoutRegistration(unsupported, database, schema)).toBeNull();
      expect(claimLayoutRegistration(legacyLayout, legacy, schema)).toBeNull();
      expect(claimLayoutRegistration(layout, database, schema)).toBeNull();
      await layout.initialize(buildDefaultBuilding());
      expect(claimLayoutRegistration(layout, other, schema)).toBeNull();
      expect(claimLayoutRegistration(layout, database, "public")).toBeNull();
      const claim = claimLayoutRegistration(layout, database, schema)!;
      expect(claim).toBeTruthy(); expect(claimLayoutRegistration(layout, database, schema)).toBeNull();
      expect(Object.keys(claim).sort()).toEqual(["locallyOwned", "readSole"]);
      const tokenCount = await memory.transaction(tx => tx.registeredProcesses());
      expect(tokenCount.length).toBe(1);
      const query = vi.fn(async () => result([{ sole: true }]));
      expect(await claim.readSole({ query })).toBe(true);
      expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM (SELECT token FROM ONLY "fixture_schema".office_layout_processes LIMIT 2)'), [tokenCount[0]]);
      layout.stopWrites(); expect(claim.locallyOwned()).toBe(false);
      await expect(claim.readSole({ query })).rejects.toThrow();
      expect(query).toHaveBeenCalledOnce();
      await layout.releaseProcess();
      expect((await memory.transaction(tx => tx.registeredProcesses())).length).toBe(0);
      unsupported.stopWrites(); await unsupported.releaseProcess(); legacyLayout.stopWrites(); await legacyLayout.releaseProcess();
    } finally { await Promise.all([database.end(), other.end(), legacy.end()]); }
  });

  it.each([[], [{ sole: "true" }], [{ sole: 1 }], [{ sole: true, token: "not returned" }], [null], [{ sole: true }, { sole: false }]].map(rows => ({ rows })))(
    "local query requires one literal sole boolean and never returns a record", async ({ rows }) => {
      const database = strict();
      try {
        const { layout } = await syntheticLayout(database); await layout.initialize(buildDefaultBuilding());
        const claim = claimLayoutRegistration(layout, database, schema)!;
        await expect(claim.readSole({ query: async () => result(rows) })).rejects.toThrow();
      } finally { await database.end(); }
    });

  it("rejects structural bound storage and layout objects before any registration query", () => {
    const repository = { read: vi.fn() }, bound = { repository, close: vi.fn() } as unknown as BoundOfficeAuthorityStorage;
    expect(() => prepareObservedOwnRegistration(bound, {} as VersionedLayouts)).toThrow(/authorization storage is unavailable/);
    expect(repository.read).not.toHaveBeenCalled(); expect(bound.close).not.toHaveBeenCalled();
  });
});
