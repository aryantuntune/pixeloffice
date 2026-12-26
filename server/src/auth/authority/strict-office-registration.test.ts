import { buildDefaultBuilding, parseBuilding, type BuildingJSON } from "@pixeloffice/shared";
import type { QueryResultRow } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Database } from "../../persistence/database";
import { VersionedLayouts, reserveStrictLayoutRegistration } from "../../maps/layout-repository";
import { LAYOUT_TRANSACTION_LOCK, PostgresLayoutStore, type StrictLayoutQueries } from "../../maps/postgres-layout-store";
import { MemoryLayoutStore } from "../../maps/memory-layout-store";
import { initializeStrictRegistration, type StrictRegistrationConnection } from "./strict-office-registration.internal";
import { BoundedTransactions, type AuthorityBoundClient } from "./bound-authority-storage.internal";

const seed = () => structuredClone(buildDefaultBuilding());
const generic = /Office authorization storage is unavailable/;
function deferred() { let resolve!: () => void; return { promise: new Promise<void>(yes => { resolve = yes; }), resolve }; }
const dbs: Database[] = [];
afterEach(async () => { for (const db of dbs.splice(0)) await db.end(); vi.useRealTimers(); });
function strictDatabase() {
  const db = new Database({ connectionString: "postgresql://synthetic:synthetic@127.0.0.1:5432/fixture_database?sslmode=disable", autoMigrate: false },
    { OFFICE_DEPLOYMENT_PROFILE: "enterprise" });
  dbs.push(db); return db;
}
const result = (rows: unknown[], command: string, rowCount: number | null = rows.length) => ({ rows, command, rowCount });
type DraftRow = { id: unknown; name: unknown; draft_revision: string; document: BuildingJSON };
type World = { tokens: string[]; draft: DraftRow | null; active: (DraftRow & {revision:string}) | null };
function fixture() {
  const database = strictDatabase(), layouts = new VersionedLayouts(new PostgresLayoutStore(database));
  const local = reserveStrictLayoutRegistration(layouts, database, "fixture")!;
  let world: World = { tokens: [], draft: null, active: null };
  let relation = "10", primary = "11", compatible = true, lock = true, current = true, catalogue = 0;
  const sql: string[] = [], mutations: string[] = [];
  const hooks = {
    reply: async (_statement: string, response: ReturnType<typeof result>) => response,
    beforeCommit: async () => {}, afterCommit: async () => {},
  };
  const connection: StrictRegistrationConnection = {
    schema: "fixture", namespace: "12", current: () => current,
    async run(readOnly, guard, work) {
      const staged = structuredClone(world);
      function check() { if (!guard() || !current) throw Error("synthetic guard"); }
      const db: StrictLayoutQueries = {
        async query<R extends QueryResultRow>(statement: string, params: readonly unknown[] = []) {
          check(); sql.push(statement);
          let response: ReturnType<typeof result>;
          if (statement.includes("pg_try_advisory_xact_lock")) { expect(params).toEqual([LAYOUT_TRANSACTION_LOCK]); response = result([{ locked: lock }], "SELECT"); }
          else if (statement.includes("WITH target AS")) {
            ++catalogue; response = result(compatible ? [{ relation_oid: relation, primary_oid: primary, schema_oid: "12" }] : [], "SELECT");
          } else if (statement.startsWith("LOCK TABLE")) response = result([], "LOCK", null);
          else if (statement.includes("SELECT NOT EXISTS (SELECT 1 FROM ONLY")) response = result([{ empty: !staged.tokens.length }], "SELECT");
          else if (statement.includes("bounded_registry")) response = result([{ sole: staged.tokens.length === 1 && staged.tokens[0] === params[0] }], "SELECT");
          else if (statement.includes("SELECT p.* FROM office_layout_active")) response = result(staged.active ? [staged.active] : [], "SELECT");
          else if (statement.includes("SELECT NOT (") && statement.includes("office_layout_drafts")) response = result([{ empty: !staged.active && !staged.draft && !staged.tokens.length }], "SELECT");
          else if (statement.includes("SELECT id, name, draft_revision, document FROM office_layout_drafts")) response = result(staged.draft ? [staged.draft] : [], "SELECT");
          else if (statement.includes("INSERT INTO office_layout_drafts")) {
            mutations.push("draft"); staged.draft = { id: params[0], name: params[1], draft_revision: String(params[2]), document: JSON.parse(String(params[3])) }; response = result([], "INSERT", 1);
          } else if (statement.includes("INSERT INTO office_layout_publications")) {
            mutations.push("publication"); staged.active = { revision: String(params[0]), id: params[1], name: params[2], draft_revision: String(params[3]), document: JSON.parse(String(params[4])) }; response = result([], "INSERT", 1);
          } else if (statement.includes("INSERT INTO office_layout_active")) { mutations.push("pointer"); response = result([], "INSERT", 1); }
          else if (statement.startsWith('INSERT INTO "fixture".office_layout_processes')) {
            mutations.push("register"); staged.tokens.push(String(params[0])); response = result([], "INSERT", 1);
          } else if (statement.startsWith('DELETE FROM "fixture".office_layout_processes')) {
            mutations.push("remove"); const before = staged.tokens.length; staged.tokens = staged.tokens.filter(token => token !== params[0]); response = result([], "DELETE", before - staged.tokens.length);
          } else throw Error("unrecognized synthetic query");
          return await hooks.reply(statement, response) as { rows: R[]; command: string; rowCount: number | null };
        },
      };
      check(); const value = await work(db);
      await hooks.beforeCommit(); check(); sql.push("COMMIT");
      if (!readOnly) world = staged;
      await hooks.afterCommit();
      if (!current) throw Error("lost receipt");
      return value;
    },
  };
  return { database, layouts, local, connection, sql, mutations, hooks,
    get world() { return world; }, get catalogue() { return catalogue; },
    setCatalog: (next: { relation?: string; primary?: string; compatible?: boolean }) => { if (next.relation) relation = next.relation; if (next.primary) primary = next.primary; if (next.compatible !== undefined) compatible = next.compatible; },
    busy: () => { lock = false; }, close: () => { current = false; },
    start: () => initializeStrictRegistration(connection, local, seed()),
  };
}

describe("strict original registration (unwired)", () => {
  it("requires the genuine exact database and never-started owner, with one-use reservation", async () => {
    const f = fixture(), other = strictDatabase();
    expect(reserveStrictLayoutRegistration(f.layouts, f.database, "fixture")).toBeNull();
    expect(reserveStrictLayoutRegistration(new VersionedLayouts(new PostgresLayoutStore(other)), f.database, "fixture")).toBeNull();
    expect(reserveStrictLayoutRegistration(new VersionedLayouts(new MemoryLayoutStore()), f.database, "fixture")).toBeNull();
    const stopped = new VersionedLayouts(new PostgresLayoutStore(f.database)); stopped.stopWrites();
    expect(reserveStrictLayoutRegistration(stopped, f.database, "fixture")).toBeNull();
    const ordinary = new VersionedLayouts(new PostgresLayoutStore(f.database));
    await expect(ordinary.initialize({ ...seed(), floors: [] })).rejects.toThrow();
    expect(reserveStrictLayoutRegistration(ordinary, f.database, "fixture")).toBeNull();
    await expect(f.layouts.initialize(seed())).rejects.toThrow();
    await expect(f.layouts.releaseProcess()).rejects.toThrow();
    expect(f.layouts.accepting).toBe(false); expect(f.sql).toEqual([]);
  });
  it("checks canonical seed readback, pins first witness, never admits, and releases only its own token", async () => {
    const f = fixture(), registration = await f.start();
    expect(registration.state).toBe("owned");
    expect(registration.snapshot).toEqual({building: parseBuilding(seed(), {rejectUnknownFields:true}), id: seed().id, name: seed().name, draftRevision: 1, revision: 1});
    expect(Object.isFrozen(registration.snapshot.building.floors)).toBe(true);
    expect(f.mutations).toEqual(["draft", "publication", "pointer", "register"]);
    expect(f.sql.filter(s => s.includes("WITH target AS"))).toHaveLength(3);
    expect(f.sql.some(s => s.includes("SHARE ROW EXCLUSIVE MODE NOWAIT"))).toBe(true);
    expect(f.sql.some(s => s.includes("has_table_privilege(t.oid, 'INSERT')") && s.includes("has_table_privilege(t.oid, 'DELETE')"))).toBe(true);
    expect(f.sql.at(-1)).toBe("COMMIT"); expect(f.world.tokens).toHaveLength(1); expect(f.layouts.accepting).toBe(false);
    expect(await registration.witness.observe()).toBe("sole");
    f.world.tokens.push("unrelated");
    expect(await registration.witness.observe()).toBe("lost");
    const first = registration.releaseNeverExposed(); expect(registration.releaseNeverExposed()).toBe(first);
    await first; expect(registration.state).toBe("released"); expect(f.world.tokens).toEqual(["unrelated"]);
    expect(f.mutations.filter(m => m === "remove")).toHaveLength(1);
    await expect(f.layouts.initialize(seed())).rejects.toThrow();
  });
  it("normalizes only an expected legal negative-zero seed to the exact durable JSON representation", async () => {
    const f = fixture(), startup = seed(), zero = startup.floors.find(floor => floor.index === 0)!;
    zero.index = -0;
    expect(Object.is(zero.index, -0)).toBe(true);
    const registration = await initializeStrictRegistration(f.connection, f.local, startup);
    expect(Object.is(registration.snapshot.building.floors.find(floor => floor.id === zero.id)?.index, 0)).toBe(true);
    expect(registration.snapshot.building).toEqual(f.world.active?.document);
    expect(Object.is(zero.index, -0)).toBe(true);
    await registration.releaseNeverExposed();
  });
  it.each(["busy", "existing", "incompatible"])("known %s refusal mutates nothing and consumes the reservation", async kind => {
    const f = fixture();
    if (kind === "busy") f.busy(); if (kind === "existing") f.world.tokens.push("orphan"); if (kind === "incompatible") f.setCatalog({compatible:false});
    await expect(f.start()).rejects.toThrow(generic); expect(f.local.phase).toBe("lost"); expect(f.mutations).toEqual([]);
    expect(f.sql).not.toContain("COMMIT"); expect(f.layouts.accepting).toBe(false);
    await expect(f.layouts.initialize(seed())).rejects.toThrow();
  });
  it.each(["draft", "publication", "pointer", "register"])("rejects wrong %s mutation count", async which => {
    const f = fixture();
    f.hooks.reply = async (statement, reply) => f.mutations.at(-1) === which && statement.trim().startsWith("INSERT") ? { ...reply, rowCount: 0 } : reply;
    await expect(f.start()).rejects.toThrow(generic); expect(f.world.tokens).toEqual([]); expect(f.world.active).toBeNull(); expect(f.sql).not.toContain("COMMIT");
  });
  it.each(["wrong command", "string count", "altered seed", "extra field", "altered relational name", "altered relational id", "malformed revision", "false sole", "changed catalog"])("rejects %s before confirmation", async problem => {
    const f = fixture();
    f.hooks.reply = async (statement, reply) => {
      if (problem === "wrong command" && statement.includes('INSERT INTO "fixture".office_layout_processes')) return { ...reply, command:"UPDATE" };
      if (problem === "string count" && statement.includes("INSERT INTO office_layout_active")) return { ...reply, rowCount:"1" as unknown as number };
      if ((problem === "altered seed" || problem === "extra field") && statement.includes("SELECT id, name, draft_revision, document") && reply.rows.length) {
        const row = reply.rows[0] as DraftRow;
        return { ...reply, rows: [{ ...row, document: { ...row.document, ...(problem === "altered seed" ? {name:"different"} : {unexpected: true}) } }] };
      }
      if (statement.includes("SELECT id, name, draft_revision, document") && reply.rows.length) {
        const row = reply.rows[0] as DraftRow;
        if (problem === "altered relational name") return { ...reply, rows: [{...row, name:"changed"}] };
        if (problem === "altered relational id") return { ...reply, rows: [{...row, id:"changed"}] };
        if (problem === "malformed revision") return { ...reply, rows: [{...row, draft_revision: true}] };
      }
      if (problem === "false sole" && statement.includes("bounded_registry")) return result([{sole:false}],"SELECT");
      if (problem === "changed catalog" && statement.includes("WITH target AS") && f.catalogue === 3) return result([{relation_oid:"10",primary_oid:"22",schema_oid:"12"}],"SELECT");
      return reply;
    };
    await expect(f.start()).rejects.toThrow(generic); expect(f.world.tokens).toEqual([]); expect(f.sql).not.toContain("COMMIT");
  });
  it("rejects a copied-token registry replacement before even the first observation and release", async () => {
    const f = fixture(), registration = await f.start(); f.setCatalog({relation:"20", primary:"21"});
    expect(await registration.witness.observe()).toBe("lost");
    await expect(registration.releaseNeverExposed()).rejects.toThrow(generic);
    expect(registration.state).toBe("lost"); expect(f.world.tokens).toHaveLength(1); expect(f.mutations).not.toContain("remove");
  });
  it("refuses before COMMIT dispatch on local cancellation", async () => {
    const f = fixture(); f.hooks.beforeCommit = async () => f.layouts.stopWrites();
    await expect(f.start()).rejects.toThrow(generic); expect(f.world.tokens).toEqual([]); expect(f.sql).not.toContain("COMMIT"); expect(f.local.phase).toBe("lost");
  });
  it("takes only stopping ownership after an acknowledged receipt during cancellation", async () => {
    const f = fixture(), reached = deferred(), response = deferred();
    f.hooks.afterCommit = async () => { reached.resolve(); await response.promise; };
    const opening = f.start(); await Promise.race([reached.promise, opening.then(() => { throw Error("COMMIT not held"); })]); f.layouts.stopWrites(); response.resolve();
    const registration = await opening; expect(registration.state).toBe("stopping"); expect(f.layouts.accepting).toBe(false);
    expect(await registration.witness.observe()).toBe("lost"); f.hooks.afterCommit = async () => {};
    await registration.releaseNeverExposed(); expect(f.world.tokens).toEqual([]);
  });
  it("does not adopt, delete or reopen after a lost committed acknowledgement", async () => {
    const f = fixture(); f.hooks.afterCommit = async () => { throw Error("synthetic lost receipt"); };
    await expect(f.start()).rejects.toThrow(generic); expect(f.local.phase).toBe("lost"); expect(f.world.tokens).toHaveLength(1);
    expect(f.mutations).not.toContain("remove"); await expect(f.layouts.releaseProcess()).rejects.toThrow();
    await expect(f.layouts.initialize(seed())).rejects.toThrow();
  });
  it("missing exact DELETE receipt is terminal and never retries", async () => {
    const f = fixture(), registration = await f.start(); f.world.tokens = ["other"];
    const pending = registration.releaseNeverExposed(); await expect(pending).rejects.toThrow(generic);
    expect(registration.releaseNeverExposed()).toBe(pending); expect(f.world.tokens).toEqual(["other"]); expect(f.mutations.filter(m => m === "remove")).toHaveLength(1);
  });
  it("unknown committed release stays lost and does not replay", async () => {
    const f = fixture(), registration = await f.start(); f.world.tokens.push("other");
    f.hooks.afterCommit = async () => { throw Error("synthetic unknown delete acknowledgement"); };
    const pending = registration.releaseNeverExposed(); await expect(pending).rejects.toThrow(generic);
    expect(registration.state).toBe("lost"); expect(f.world.tokens).toEqual(["other"]); expect(registration.releaseNeverExposed()).toBe(pending);
    expect(f.mutations.filter(m => m === "remove")).toHaveLength(1);
  });
  it("bounded executor fences cancellation immediately before actual COMMIT invocation", async () => {
    let status = "I", ready = true; const sent: string[] = [], releases: boolean[] = [];
    const client: AuthorityBoundClient = {
      getTransactionStatus: () => status, get readyForQuery() { return ready; },
      on: vi.fn(), off: vi.fn(), release: discard => { releases.push(discard === true); },
      async query<R extends QueryResultRow>(statement: string) {
        sent.push(statement); ready = false;
        const command = statement.startsWith("BEGIN") ? "BEGIN" : statement.startsWith("SET") ? "SET" : "COMMIT";
        status = command === "COMMIT" ? "I" : "T"; ready = true;
        return { rows: [] as R[], command };
      },
    };
    const executor = new BoundedTransactions(async () => client);
    try {
      await expect(executor.run(false, async () => true, () => { throw Error("stop before dispatch"); })).rejects.toThrow(generic);
      expect(sent).not.toContain("COMMIT"); expect(releases).toEqual([true]);
    } finally { executor.close(); }
  });
});
