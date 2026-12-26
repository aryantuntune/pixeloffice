import { EventEmitter } from "node:events";
import type { QueryResultRow } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Database } from "../../persistence/database";
import { prepareObservedOwnRegistration } from "./office-registration-observation";
import { VersionedLayouts } from "../../maps/layout-repository";
import { inspectUserSchema } from "../../persistence/user-schema";
import type { UserQueries } from "../../repositories/postgres-user.repository";
import { companyId } from "../company/identity";
import { prepareBoundOfficeAuthorityStorage } from "./bound-office-authority-storage";
import { bindAuthorityStorage, BoundedTransactions, type AuthorityBoundClient, type AuthorityBindingOptions, type BoundOfficeAuthorityStorage } from "./bound-authority-storage.internal";
import { OfficeAuthorityUnavailable } from "./office-authority.repository";

const issuer = "https://fixture.example.test", owner = companyId(issuer, "owner"), member = companyId(issuer, "member");
const expected = { database: "fixture_database", role: "fixture_role", schema: "fixture_schema", issuer, owners: [owner], roles: { company: (id: string) => id === owner ? "superadmin" as const : "member" as const } } satisfies AuthorityBindingOptions;
const base = Object.freeze({ database_name: expected.database, role_name: expected.role, session_role: expected.role, schema_name: expected.schema,
  database_oid: "11", role_oid: "12", schema_oid: "13", authority_oid: "14", sequence_oid: "15", users_oid: "16", users_sequence_oid: "17", version_num: "160006", compatible: true });
const users = { database: expected.database, role: expected.role, schema: expected.schema, owner: "fixture_migration_owner", namespace: "13", relation: "16", primary: "18", legacy: null, replacement: "19", sequence: "17", compatible: true, attested: true, legacy_ok: false, replacement_ok: true, sequence_ok: true };
const authority = { database_oid: "11", role_oid: "12", schema_oid: "13", authority_oid: "14", sequence_oid: "15", compatible: true };
const generic = /Office authorization storage is unavailable/;
const qresult = (rows: unknown[], command = "SELECT") => ({ rows, command });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
class FakeClient extends EventEmitter implements AuthorityBoundClient {
  readonly statements: string[] = [];
  readonly releases: boolean[] = [];
  status: unknown = "I";
  readyForQuery: unknown = true;
  afterQuery?: (sql: string) => void;
  getTransactionStatus() { return this.status; }
  constructor(private readonly answer: (sql: string) => Promise<unknown>) { super(); }
  async query<R extends QueryResultRow>(sql: string): Promise<{ rows: R[]; command: string }> {
    this.statements.push(sql);
    this.readyForQuery = false;
    const result = await this.answer(sql) as { rows: R[]; command: string };
    if (result.command === "BEGIN") this.status = "T";
    else if (result.command === "COMMIT" || result.command === "ROLLBACK") this.status = "I";
    this.readyForQuery = true;
    this.afterQuery?.(sql);
    return result;
  }
  release(discard = false) { this.releases.push(discard); }
}
const bindings: BoundOfficeAuthorityStorage[] = [];
afterEach(() => { for (const b of bindings.splice(0)) b.close(); vi.useRealTimers(); });
function fixture(limits: { budgetMs?: number; maxPending?: number } = {}) {
  let mono = 1000;
  const hooks = {
    compact: async () => qresult([base] as unknown[]),
    users: async () => qresult([users] as unknown[]),
    progression: async () => qresult([{ ready: true }]),
    authority: async () => qresult([authority] as unknown[]),
    commit: async () => qresult([], "COMMIT"),
    read: async () => qresult([{ subject: member, revision: "1", enabled: true }]),
  };
  const answer = async (sql: string): Promise<unknown> => {
    if (sql.startsWith("BEGIN")) return qresult([], "BEGIN");
    if (sql.startsWith("SET LOCAL")) return qresult([], "SET");
    if (sql === "COMMIT") return hooks.commit();
    if (sql.includes("server_version_num")) return hooks.compact();
    if (sql.includes("users_invitation_email_idx")) return hooks.users();
    if (sql.includes("users_invitation_revision_seq") && sql.includes("s.last_value")) return hooks.progression();
    if (sql.includes("WITH target AS") && sql.includes("office_subject_authority")) return hooks.authority();
    if (sql.includes("ORDER BY a.revision DESC")) return qresult([]);
    if (sql === "SELECT last_value::text AS last_value, is_called FROM office_authority_revision_seq") return qresult([{ last_value: "1", is_called: false }]);
    if (sql.startsWith("SELECT subject, enabled")) return hooks.read();
    throw Error("private synthetic driver detail");
  };
  const clients: FakeClient[] = [];
  const makeClient = () => { const client = new FakeClient(answer); clients.push(client); return client; };
  const checkout = vi.fn(async () => makeClient());
  const bind = async (options: AuthorityBindingOptions = expected) => {
    const binding = await bindAuthorityStorage(checkout, { ...options, monotonicNow: () => mono }, limits);
    bindings.push(binding); return binding;
  };
  return { hooks, checkout, clients, makeClient, bind, advance: (ms: number) => { mono += ms; } };
}

const isPrivateRead = (sql: string) => sql.startsWith("SELECT subject, enabled");

describe("unwired exact PostgreSQL office authority binding", () => {
  it("rejects a structural or real legacy Database before any checkout", async () => {
    const checkout = vi.fn();
    await expect(prepareBoundOfficeAuthorityStorage({ connect: checkout } as unknown as Database, expected)).rejects.toThrow(generic);
    expect(checkout).not.toHaveBeenCalled();
    const legacy = new Database({ connectionString: "postgresql://synthetic:synthetic@127.0.0.1:5432/fixture_database", autoMigrate: false }, {});
    try {
      const spy = vi.spyOn(legacy, "connect");
      await expect(prepareBoundOfficeAuthorityStorage(legacy, expected)).rejects.toThrow(generic);
      expect(spy).not.toHaveBeenCalled();
    } finally { await legacy.end(); }
  });

  it("an injectable storage test binding cannot mint an observed registration capability", async () => {
    const f = fixture(), binding = await f.bind();
    expect(() => prepareObservedOwnRegistration(binding, { accepting: true } as VersionedLayouts)).toThrow(generic);
    expect(f.checkout).toHaveBeenCalledOnce();
  });

  it("rejects a caller-substituted checkout even with an actual strict Database object", async () => {
    const database = new Database({
      connectionString: "postgresql://synthetic:synthetic@127.0.0.1:5432/fixture_database?sslmode=disable", autoMigrate: false,
    }, { OFFICE_DEPLOYMENT_PROFILE: "enterprise" });
    const f = fixture();
    try {
      await expect(bindAuthorityStorage(f.checkout, expected, {}, database)).rejects.toThrow(generic);
      expect(f.checkout).not.toHaveBeenCalled();
    } finally { await database.end(); }
  });

  it("attests actual user and authority catalogs in one read-only checkout; runtime uses one compact check and verifies COMMIT", async () => {
    const f = fixture(), binding = await f.bind();
    expect(Object.isFrozen(binding)).toBe(true);
    expect(Object.keys(binding).sort()).toEqual(["close", "repository"]);
    expect(f.checkout).toHaveBeenCalledTimes(1);
    const init = f.clients[0];
    expect(init.statements[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    expect(init.statements.filter(s => s.includes("server_version_num"))).toHaveLength(2);
    expect(init.statements.filter(s => s.includes("WITH target AS"))).toHaveLength(3);
    expect(init.statements.at(-1)).toBe("COMMIT"); expect(init.releases).toEqual([false]);
    expect(init.statements.every(s => /^(BEGIN|SET LOCAL (statement_timeout|lock_timeout|idle_in_transaction_session_timeout)|SELECT|WITH|COMMIT)\b/.test(s.trim()))).toBe(true);
    expect(init.statements.join("\n")).not.toMatch(/\b(nextval|setval|CREATE|INSERT INTO|SET LOCAL search_path|UPDATE office_subject_authority)\b/i);
    expect(await binding.repository.read(member)).toEqual({ subject: member, revision: "1", enabled: true });
    const runtime = f.clients[1];
    expect(runtime.statements[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED");
    expect(runtime.statements.filter(s => s.includes("server_version_num"))).toHaveLength(1);
    expect(runtime.statements.filter(isPrivateRead)).toHaveLength(1);
    expect(runtime.statements.some(s => s.includes("WITH target AS"))).toBe(false);
    expect(runtime.statements.at(-1)).toBe("COMMIT"); expect(runtime.releases).toEqual([false]);
    binding.close(); binding.close();
    await expect(binding.repository.read(member)).rejects.toThrow(generic);
    expect(f.checkout).toHaveBeenCalledTimes(2);
  });

  it.each([
    { schema: "public" }, { schema: "pg_temp" }, { schema: "wrong, public" }, { schema: "UPPER" },
    { database: "" }, { role: "bad\nrole" }, { issuer: "http://unverified.test" },
    { owners: [] }, { owners: [owner, owner] }, { owners: [companyId("https://different.test", "owner")] },
    { owners: [member] }, { roles: { company: () => "member" as const } },
  ])("rejects malformed explicit binding/owner options before checkout", async patch => {
    const f = fixture();
    await expect(f.bind({ ...expected, ...patch })).rejects.toThrow(generic);
    expect(f.checkout).not.toHaveBeenCalled();
  });

  it.each([
    { compatible: false }, { compatible: "true" }, { database_name: "other" }, { role_name: "other" },
    { session_role: "other" }, { schema_name: "other" }, { version_num: "150025" }, { version_num: "170001" },
    { version_num: "16000" }, { version_num: 160006 }, { database_oid: "0" }, { role_oid: "4294967296" },
    { users_oid: null }, { users_sequence_oid: "01" }, { authority_oid: 14 }, { sequence_oid: null },
  ])("fails closed on inconsistent original connection identity before schema reads", async patch => {
    const f = fixture(); f.hooks.compact = async () => qresult([{ ...base, ...patch }]);
    await expect(f.bind()).rejects.toThrow(generic);
    const client = f.clients[0]; expect(client.releases).toEqual([true]);
    expect(client.statements.filter(s => s.includes("WITH target AS"))).toHaveLength(0);
    expect(client.statements).not.toContain("COMMIT"); expect(client.statements).not.toContain("ROLLBACK");
  });

  it.each([[], [null], [base, base], {}])("rejects malformed driver identity row evidence", async rows => {
    const f = fixture(); f.hooks.compact = async () => ({ rows, command: "SELECT" }) as ReturnType<typeof qresult>;
    await expect(f.bind()).rejects.toThrow(generic);
    expect(f.clients[0].releases).toEqual([true]);
  });

  it.each([{ relation: "31" }, { namespace: "31" }, { sequence: "31" }, { schema: "other" }, { database: "other" }, { role: "other" }, { compatible: false }])(
    "requires actual user schema readiness to match the same connection receipt", async patch => {
      const f = fixture(); f.hooks.users = async () => qresult([{ ...users, ...patch }]);
      await expect(f.bind()).rejects.toThrow(generic); expect(f.clients[0].releases).toEqual([true]);
    });

  it.each([
    { compatible: "false" }, { sequence_ok: "false" }, { replacement_ok: 1 }, { attested: "false" },
    { primary: null }, { replacement: null }, { owner: null },
    { primary: "0" }, { primary: "01" }, { primary: "4294967296" }, { primary: 18 },
    { primary: users.relation }, { replacement: users.primary }, { sequence: users.replacement },
    { owner: "" }, { owner: "\0" }, { owner: "é".repeat(32) },
    { legacy: "21", legacy_ok: false }, { legacy: null, legacy_ok: true },
    { legacy: undefined }, { legacy_ok: "false" }, { attested: null },
    { replacement: "19", replacement_ok: false }, { sequence: "17", sequence_ok: false },
    { database: 42 }, { role: null }, { namespace: "0" }, { relation: "01" },
    { unexpected: true },
  ])("rejects malformed actual user catalog evidence before any authority query", async patch => {
    const f = fixture(); f.hooks.users = async () => qresult([{ ...users, ...patch }]);
    await expect(f.bind()).rejects.toThrow(generic);
    expect(f.clients[0].statements.filter(s => s.includes("WITH target AS"))).toHaveLength(1);
    expect(f.clients[0].statements).not.toContain("COMMIT");
    expect(f.clients[0].releases).toEqual([true]);
  });

  it.each([null, {}, [], [null], [{ ready: "true" }], [{ ready: 1 }], [{ ready: true, extra: true }], [{ ready: true }, { ready: true }]])(
    "requires one exact boolean user sequence progression receipt", async rows => {
      const f = fixture(); f.hooks.progression = async () => ({ rows, command: "SELECT" }) as ReturnType<typeof qresult>;
      await expect(f.bind()).rejects.toThrow(generic);
      expect(f.clients[0].statements.filter(s => s.includes("WITH target AS"))).toHaveLength(1);
      expect(f.clients[0].releases).toEqual([true]);
    });

  it.each(["database_oid", "role_oid", "schema_oid", "authority_oid", "sequence_oid"] as const)("requires the actual authority catalog receipt to match %s", async key => {
    const f = fixture(); f.hooks.authority = async () => qresult([{ ...authority, [key]: "90" }]);
    await expect(f.bind()).rejects.toThrow(generic); expect(f.clients[0].releases).toEqual([true]);
  });

  it("refuses a changed compact receipt between initial and final observations", async () => {
    const f = fixture(); let seen = 0;
    f.hooks.compact = async () => qresult([{ ...base, users_oid: ++seen === 1 ? "16" : "98" }]);
    await expect(f.bind()).rejects.toThrow(generic);
    expect(f.clients[0].statements).not.toContain("COMMIT"); expect(f.clients[0].releases).toEqual([true]);
  });

  it.each(["database_oid", "role_oid", "schema_oid", "authority_oid", "sequence_oid", "users_oid", "users_sequence_oid", "version_num"] as const)(
    "does not run private queries on a later checkout with changed %s", async key => {
      const f = fixture(), binding = await f.bind();
      f.hooks.compact = async () => qresult([{ ...base, [key]: key === "version_num" ? "160007" : "99" }]);
      await expect(binding.repository.read(member)).rejects.toThrow(generic);
      expect(f.clients[1].statements.some(isPrivateRead)).toBe(false); expect(f.clients[1].releases).toEqual([true]);
      expect(f.clients[1].statements).not.toContain("COMMIT");
    });

  it("does not acknowledge driver COMMIT answered with ROLLBACK, in initial or ongoing binding", async () => {
    const a = fixture(); a.hooks.commit = async () => qresult([], "ROLLBACK");
    await expect(a.bind()).rejects.toThrow(generic); expect(a.clients[0].releases).toEqual([true]);
    const b = fixture(), binding = await b.bind(); b.hooks.commit = async () => qresult([], "ROLLBACK");
    await expect(binding.repository.read(member)).rejects.toThrow(generic);
    expect(b.clients[1].statements.filter(s => s === "COMMIT")).toHaveLength(1);
    expect(b.clients[1].statements).not.toContain("ROLLBACK"); expect(b.clients[1].releases).toEqual([true]);
  });
});

describe("bounded original-pool checkout and transaction ownership", () => {
  it.each(["T", "E", null, undefined, "unknown", 73])("rejects a dirty or unknown prior checkout status %s before any SQL", async status => {
    const f = fixture();
    const dirty = f.makeClient(); dirty.status = status;
    f.checkout.mockResolvedValueOnce(dirty);
    await expect(f.bind()).rejects.toThrow(generic);
    expect(dirty.statements).toEqual([]); expect(dirty.releases).toEqual([true]);
  });

  it.each(["missing getter", "throwing getter", "unready idle", "missing readiness"] as const)(
    "fails closed on unavailable or active pinned-driver readiness: %s", async kind => {
      const f = fixture(), binding = await f.bind(), dirty = f.makeClient();
      if (kind === "missing getter") Object.defineProperty(dirty, "getTransactionStatus", { value: undefined });
      if (kind === "throwing getter") Object.defineProperty(dirty, "getTransactionStatus", { value: () => { throw Error("private driver detail"); } });
      if (kind === "unready idle") dirty.readyForQuery = false;
      if (kind === "missing readiness") dirty.readyForQuery = undefined;
      f.checkout.mockResolvedValueOnce(dirty);
      await expect(binding.repository.read(member)).rejects.toThrow(generic);
      expect(dirty.statements).toEqual([]); expect(dirty.releases).toEqual([true]);
      expect(await binding.repository.read(member)).toMatchObject({ subject: member });
    });

  it.each([
    ["BEGIN", "I", true], ["SET LOCAL", "E", true], ["private SELECT", "I", true],
    ["COMMIT", "T", true], ["COMMIT", "I", false], ["BEGIN", "T", false],
  ] as const)("refuses wrong ReadyForQuery evidence after %s despite a successful command reply", async (target, status, ready) => {
    const f = fixture(), binding = await f.bind(), client = f.makeClient();
    client.afterQuery = sql => {
      if ((target === "private SELECT" && isPrivateRead(sql)) ||
          (target !== "private SELECT" && sql.startsWith(target))) {
        client.status = status; client.readyForQuery = ready;
      }
    };
    f.checkout.mockResolvedValueOnce(client);
    await expect(binding.repository.read(member)).rejects.toThrow(generic);
    expect(client.releases).toEqual([true]); expect(client.statements).not.toContain("ROLLBACK");
    if (target !== "COMMIT") expect(client.statements).not.toContain("COMMIT");
    else expect(client.statements.at(-1)).toBe("COMMIT");
    if (target === "BEGIN" || target === "SET LOCAL") expect(client.statements.some(isPrivateRead)).toBe(false);
  });

  it("rejects a getter fault after a successful BEGIN without any further statements", async () => {
    const f = fixture();
    const broken = f.makeClient();
    broken.afterQuery = sql => {
      if (sql.startsWith("BEGIN")) Object.defineProperty(broken, "getTransactionStatus", {
        value: () => { throw Error("private getter failure"); },
      });
    };
    f.checkout.mockResolvedValueOnce(broken);
    await expect(f.bind()).rejects.toThrow(generic);
    expect(broken.statements).toEqual(["BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY"]);
    expect(broken.releases).toEqual([true]);
  });

  it("cannot confirm an idle COMMIT receipt if its final readiness check crosses the monotonic deadline", async () => {
    const f = fixture({ budgetMs: 100 }), binding = await f.bind(), client = f.makeClient();
    client.afterQuery = sql => {
      if (sql === "COMMIT") Object.defineProperty(client, "getTransactionStatus", {
        value: () => { f.advance(100); return "I"; },
      });
    };
    f.checkout.mockResolvedValueOnce(client);
    await expect(binding.repository.read(member)).rejects.toThrow(generic);
    expect(client.statements.at(-1)).toBe("COMMIT");
    expect(client.releases).toEqual([true]);
  });

  it("checks the last ReadyForQuery evidence immediately before actual SQL dispatch", async () => {
    const f = fixture(), driver = new BoundedTransactions(f.checkout);
    const pending = driver.run(false, async db => {
      const waiting = db.query("SELECT forbidden_late");
      // Queue a prior-borrower-like readiness change before the guarded
      // dispatch microtask. No new statement may be queued on that client.
      f.clients[0].readyForQuery = false;
      return waiting;
    });
    await expect(pending).rejects.toThrow(generic);
    expect(f.clients[0].statements).not.toContain("SELECT forbidden_late");
    expect(f.clients[0].statements).not.toContain("COMMIT");
    expect(f.clients[0].releases).toEqual([true]);
    driver.close();
  });

  it("retains a timed-out checkout reservation until actual late release; no use or double release", async () => {
    vi.useFakeTimers(); const f = fixture({ budgetMs: 100, maxPending: 1 }), binding = await f.bind();
    const entered = deferred<void>(), held = deferred<FakeClient>();
    f.checkout.mockImplementationOnce(async () => { entered.resolve(); return held.promise; });
    const pending = binding.repository.read(member), rejected = expect(pending).rejects.toThrow(generic); await entered.promise;
    await vi.advanceTimersByTimeAsync(100); await rejected;
    await expect(binding.repository.read(member)).rejects.toThrow(generic); expect(f.checkout).toHaveBeenCalledTimes(2);
    const late = f.makeClient(); held.resolve(late); await vi.advanceTimersByTimeAsync(0);
    expect(late.statements).toEqual([]); expect(late.releases).toEqual([true]);
    expect(await binding.repository.read(member)).toMatchObject({ subject: member });
  });

  it("destroys a timed-out checked-out client but reserves the underlying query until it actually settles", async () => {
    vi.useFakeTimers(); const f = fixture({ budgetMs: 100, maxPending: 1 }), binding = await f.bind();
    const entered = deferred<void>(), held = deferred<ReturnType<typeof qresult>>();
    f.hooks.compact = async () => { entered.resolve(); return held.promise; };
    const pending = binding.repository.read(member), rejected = expect(pending).rejects.toThrow(generic); await entered.promise;
    await vi.advanceTimersByTimeAsync(100); await rejected;
    expect(f.clients[1].releases).toEqual([true]); await expect(binding.repository.read(member)).rejects.toThrow(generic);
    expect(f.checkout).toHaveBeenCalledTimes(2); expect(f.clients[1].statements.some(isPrivateRead)).toBe(false);
    held.resolve(qresult([base])); await vi.advanceTimersByTimeAsync(0);
    f.hooks.compact = async () => qresult([base]);
    expect(await binding.repository.read(member)).toMatchObject({ subject: member });
    expect(f.clients[1].releases).toEqual([true]); expect(f.clients[1].statements).not.toContain("ROLLBACK");
  });

  it("refuses a delayed successful COMMIT reply at the monotonic deadline even before timeout timer dispatch", async () => {
    const f = fixture({ budgetMs: 100 }), binding = await f.bind(), entered = deferred<void>(), held = deferred<ReturnType<typeof qresult>>();
    f.hooks.commit = async () => { entered.resolve(); return held.promise; };
    const pending = binding.repository.read(member), rejected = expect(pending).rejects.toThrow(generic); await entered.promise;
    f.advance(100); held.resolve(qresult([], "COMMIT")); await rejected;
    expect(f.clients[1].releases).toEqual([true]); expect(f.clients[1].statements.at(-1)).toBe("COMMIT");
    expect(f.checkout).toHaveBeenCalledTimes(2);
  });

  it("does not dispatch SQL after a late checkout already exceeded a withheld monotonic deadline", async () => {
    const f = fixture({ budgetMs: 100 }), binding = await f.bind(), entered = deferred<void>(), held = deferred<FakeClient>();
    f.checkout.mockImplementationOnce(async () => { entered.resolve(); return held.promise; });
    const pending = binding.repository.read(member), rejected = expect(pending).rejects.toThrow(generic); await entered.promise;
    f.advance(100); const late = f.makeClient(); held.resolve(late); await rejected;
    expect(late.statements).toEqual([]); expect(late.releases).toEqual([true]);
  });

  it("stops on checked-out socket failure without queuing SQL or rollback, and ignores late results", async () => {
    const f = fixture({ maxPending: 1 }), binding = await f.bind(), entered = deferred<void>(), held = deferred<ReturnType<typeof qresult>>();
    f.hooks.read = async () => { entered.resolve(); return held.promise; };
    const pending = binding.repository.read(member), rejected = expect(pending).rejects.toThrow(generic); await entered.promise;
    f.clients[1].emit("error", Error("private-driver-detail")); await rejected;
    expect(f.clients[1].releases).toEqual([true]); await expect(binding.repository.read(member)).rejects.toThrow(generic);
    held.resolve(qresult([{ subject: member, enabled: true, revision: "1" }]));
    await Promise.resolve(); expect(f.clients[1].statements).not.toContain("COMMIT"); expect(f.clients[1].releases).toEqual([true]);
  });

  it("keeps a hung operation reservation after timeout, blocks its late SQL and releases one exact client", async () => {
    vi.useFakeTimers(); const f = fixture(), driver = new BoundedTransactions(f.checkout, () => 1000, { budgetMs: 100, maxPending: 1 });
    const entered = deferred<void>(), held = deferred<void>();
    const pending = driver.run(false, async db => { entered.resolve(); await held.promise; return db.query("SELECT forbidden_late"); });
    const rejected = expect(pending).rejects.toThrow(generic); await entered.promise;
    await vi.advanceTimersByTimeAsync(100); await rejected;
    await expect(driver.run(false, async () => true)).rejects.toThrow(generic);
    held.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(f.clients[0].statements).not.toContain("SELECT forbidden_late"); expect(f.clients[0].releases).toEqual([true]);
    expect(await driver.run(false, async () => true)).toBe(true); driver.close();
  });

  it("close synchronously fences a pending operation, discards exactly once and never owns the shared pool", async () => {
    const f = fixture(), driver = new BoundedTransactions(f.checkout);
    const entered = deferred<void>(), held = deferred<void>();
    const pending = driver.run(false, async db => { entered.resolve(); await held.promise; return db.query("SELECT forbidden_late"); });
    const rejected = expect(pending).rejects.toThrow(generic); await entered.promise;
    driver.close(); driver.close(); await rejected;
    expect(f.clients[0].releases).toEqual([true]); held.resolve(); await Promise.resolve();
    expect(f.clients[0].statements).not.toContain("SELECT forbidden_late"); expect(f.clients[0].releases).toEqual([true]);
    await expect(driver.run(false, async () => true)).rejects.toThrow(generic); expect(f.checkout).toHaveBeenCalledTimes(1);
  });
});


describe("managed guard on the original bounded driver", () => {
  const insert = "INSERT INTO office_subject_authority", update = "UPDATE office_subject_authority";
  const guards = () => ({ sample: () => ({ wall: 1000, mono: 1000 }), failed: vi.fn() });
  const response = (sql: string) => qresult([], sql.split(" ")[0]);

  it.each([insert, update, "COMMIT"])("cannot dispatch %s if the final managed clock synchronously closes the executor", async target => {
    let arming = false, armed = false, closed = 0;
    const client = new FakeClient(async sql => response(sql));
    const driver = new BoundedTransactions(async () => client, () => 1000);
    // Trigger on the sample immediately AFTER the last status check,
    // inside the actual guarded dispatch microtask.
    client.getTransactionStatus = () => { if (arming) armed = true; return client.status; };
    const managed = guards();
    managed.sample = () => {
      if (armed) { armed = arming = false; closed++; driver.close(); }
      return { wall: 1000, mono: 1000 };
    };
    await expect(driver.run(false, async db => {
      if (target !== "COMMIT") { arming = true; await db.query(target); }
      return true;
    }, () => { arming = true; }, managed)).rejects.toThrow(generic);
    expect(closed).toBe(1);
    expect(client.statements).not.toContain(target);
    expect(client.statements).not.toContain("COMMIT");
    expect(client.releases).toEqual([true]);
    expect(managed.failed.mock.calls).toEqual([[false]]);
  });

  it.each(["receipt", "release"] as const)("rejects adoption on reentrant retirement at the final %s", async stage => {
    const client = new FakeClient(async sql => response(sql));
    const driver = new BoundedTransactions(async () => client, () => 1000);
    let closing = false;
    const managed = guards();
    if (stage === "receipt") {
      client.afterQuery = sql => { if (sql === "COMMIT") closing = true; };
      managed.sample = () => { if (closing) driver.close(); return { wall: 1000, mono: 1000 }; };
    } else {
      const release = client.release.bind(client);
      client.release = destroy => { release(destroy); driver.close(); };
    }
    await expect(driver.run(false, async db => db.query(insert), undefined, managed)).rejects.toThrow(generic);
    expect(client.statements.filter(s => s === insert)).toHaveLength(1);
    expect(client.statements.filter(s => s === "COMMIT")).toHaveLength(1);
    expect(client.releases).toHaveLength(1);
    expect(managed.failed.mock.calls).toEqual([[true]]);
  });

  it.each(["checkout", "identity", "lock", "mutation", "commit"] as const)(
    "visible timeout while holding %s cannot prove driver quiescence or permit later SQL", async stage => {
      vi.useFakeTimers();
      const entered = deferred<void>(), held = deferred<void>();
      async function pause() { entered.resolve(); await held.promise; }
      const client = new FakeClient(async sql => {
        if (sql === ({ checkout: "", identity: "SELECT identity", lock: "SELECT lock", mutation: insert, commit: "COMMIT" })[stage]) {
          await pause();
        }
        return response(sql);
      });
      const managed = guards();
      const driver = new BoundedTransactions(async () => {
        if (stage === "checkout") await pause();
        return client;
      }, () => 1000, { budgetMs: 100 });
      const operation = driver.run(false, async db => {
        await db.query("SELECT identity"); await db.query("SELECT lock");
        return db.query(insert);
      }, undefined, managed);
      const rejected = expect(operation).rejects.toThrow(generic);
      await entered.promise;
      const sent = [...client.statements];
      await vi.advanceTimersByTimeAsync(100); await rejected;
      expect(driver.quiescent).toBe(false);
      expect(managed.failed.mock.calls).toEqual([[stage === "commit"]]);
      held.resolve(); await vi.advanceTimersByTimeAsync(0);
      expect(driver.quiescent).toBe(true);
      expect(client.statements).toEqual(sent);
      expect(client.releases).toEqual([true]);
      driver.close();
    });
});

describe("strict shared user catalog parser preserves valid legacy, restricted and ready receipts", () => {
  function actualEvidence(row: unknown, progress: unknown = { rows: [{ ready: true }] }) {
    const query = vi.fn().mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce(progress);
    return { db: { query } as UserQueries, query };
  }

  it.each([
    ["legacy", { legacy: "20", legacy_ok: true, attested: false, replacement: null, replacement_ok: false, sequence: null, sequence_ok: false }, 1],
    ["restricted", { legacy: "20", legacy_ok: true }, 2],
    ["ready", { owner: " Quoted · 名 " }, 2],
  ] as const)("returns %s only for the exact typed state-specific catalog evidence", async (state, patch, queries) => {
    const evidence = actualEvidence({ ...users, ...patch });
    const result = await inspectUserSchema(evidence.db);
    expect(result).toMatchObject({ state, owner: "owner" in patch ? patch.owner : users.owner });
    expect(evidence.query).toHaveBeenCalledTimes(queries);
    if (queries === 2) expect(evidence.query.mock.calls[1][1]).toEqual([users.relation, users.sequence]);
  });

  it.each([null, {}, { 0: users, length: 1 }, [null], [users, users]])(
    "rejects malformed catalog row arrays without querying sequence evidence", async rows => {
      const query = vi.fn().mockResolvedValueOnce({ rows });
      expect(await inspectUserSchema({ query } as UserQueries)).toBeNull();
      expect(query).toHaveBeenCalledTimes(1);
    });

  it("rejects a legacy-like receipt whose future sequence is present but not attested", async () => {
    const evidence = actualEvidence({ ...users, legacy: "20", legacy_ok: true, attested: false, replacement: null, replacement_ok: false, sequence_ok: false });
    expect(await inspectUserSchema(evidence.db)).toBeNull();
    expect(evidence.query).toHaveBeenCalledTimes(1);
  });
});
