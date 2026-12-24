import { describe, expect, it, vi } from "vitest";
import {
  buildDefaultBuilding, BuildingParseError, type BuildingJSON, type PublishLayout,
} from "@pixeloffice/shared";
import { VersionedLayouts } from "./layout-repository";
import { LayoutStorageError } from "./layout-store";
import { PostgresLayoutStore, type LayoutConnection } from "./postgres-layout-store";
import type { QueryResult, QueryResultRow } from "pg";
import { memoryFixture, postgresFixture, type LayoutFixture } from "./layout-store.fixture";

function plan(name = "Office", id = "hq"): BuildingJSON {
  return {
    id, name, schemaVersion: 1, entryFloorId: "entry", arrivalPolicy: "reception-first",
    floors: [{
      id: "entry", name: "Reception", index: 0, width: 4, height: 4,
      desks: [], furniture: [], areas: [], walls: [], portals: [], anchors: {},
      solid: Array.from({ length: 4 }, () => [false, false, false, false]),
      spawn: { x: 1, y: 1 },
    }],
  };
}

function publish(expectedDraftRevision = 1, expectedActiveRevision = 1, id = "hq"): PublishLayout {
  return { id, expectedDraftRevision, expectedActiveRevision, operationId: "intent__" + expectedActiveRevision };
}

function contract(make: () => Promise<LayoutFixture>) {
  const test = (name: string, run: (repo: VersionedLayouts, fixture: LayoutFixture) => Promise<void>) => {
    it(name, async () => {
      const fixture = await make();
      try { await run(new VersionedLayouts(fixture.store), fixture); }
      finally { await fixture.close(); }
    }, 30000);
  };

  test("initializes once and keeps edited geometry private across reopen", async (repo, fixture) => {
    const seed = plan();
    const [first, second] = await Promise.all([repo.initialize(seed), repo.initialize(seed)]);
    expect(first).toEqual(second);
    first.building.name = "Mutated";
    seed.floors[0].name = "Changed";
    const pending = plan("Draft");
    const saving = repo.save(pending, 1);
    pending.name = "Mutated before the response";
    const saved = await saving;
    expect(saved.building.name).toBe("Draft");
    saved.building.floors[0].name = "Mutated";
    expect(await repo.plans()).toEqual([{ id: "hq", name: "Draft", draftRevision: 2, publishedRevision: 1 }]);
    const again = new VersionedLayouts(await fixture.reopen());
    expect(await again.initialize(plan("Different seed", "new"))).toMatchObject({ revision: 1, building: plan() });
    expect(await again.draft("hq")).toEqual({ building: plan("Draft"), draftRevision: 2 });
    expect(await again.draft("new")).toBeNull();
  });

  test("preserves the furnished starter and opaque legacy identities", async (repo, fixture) => {
    const building = buildDefaultBuilding();
    building.id = "  North / Café · 東京  ";
    await repo.initialize(building);
    const after = new VersionedLayouts(await fixture.reopen());
    expect((await after.initialize(plan())).building).toEqual(building);
    expect((await after.draft(building.id))?.building).toEqual(building);
    expect(await after.draft(building.id.trim())).toBeNull();
  });

  test("allows unfinished geometry in a draft while rejecting unplayable publication", async (repo, fixture) => {
    await repo.initialize(plan());
    const invalid = plan("Work in progress");
    invalid.entryFloorId = "unfinished";
    await repo.save(invalid, 1);
    const prepare = vi.fn();
    await expect(repo.publish(publish(2), prepare)).rejects.toBeInstanceOf(BuildingParseError);
    await expect(repo.save({ id: "hq", floors: [] }, 2)).rejects.toBeInstanceOf(BuildingParseError);
    expect(prepare).not.toHaveBeenCalled();
    expect(await repo.draft("hq")).toEqual({ building: invalid, draftRevision: 2 });
    expect((await fixture.store.active())?.building).toEqual(plan());
    expect(await repo.history("hq")).toHaveLength(1);
  });

  test("serializes two editors and rejects stale creates, overwrites, restores and publishes", async (repo) => {
    await repo.initialize(plan());
    const attempts = await Promise.allSettled([repo.save(plan("A"), 1), repo.save(plan("B"), 1)]);
    expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find(a => a.status === "rejected")).toMatchObject({
      reason: { code: "DRAFT_CONFLICT", currentRevision: 2 },
    });
    for (const write of [() => repo.save(plan(), 0), () => repo.restore("hq", 1, 1),
      () => repo.publish(publish(1), vi.fn())]) {
      await expect(write()).rejects.toMatchObject({ code: "DRAFT_CONFLICT", currentRevision: 2 });
    }
    expect((await repo.draft("hq"))?.draftRevision).toBe(2);
    await expect(repo.publish(publish(2, 5), vi.fn())).rejects.toMatchObject({
      code: "ACTIVE_CONFLICT", currentRevision: 1,
    });
    await expect(repo.restore("hq", 10, 2)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("commits and preflights only once on a duplicate request, including after restart", async (repo, fixture) => {
    await repo.initialize(plan());
    await repo.save(plan("Updated"), 1);
    const request = publish(2);
    const prepare = vi.fn();
    const results = await Promise.all([repo.publish(request, prepare), repo.publish(request, prepare)]);
    expect(results.map(r => r.applied).sort()).toEqual([false, true]);
    expect(prepare).toHaveBeenCalledTimes(1);
    const retry = new VersionedLayouts(await fixture.reopen());
    const active = await retry.initialize(plan());
    expect(active).toEqual({ id: "hq", name: "Updated", revision: 2, draftRevision: 2, building: plan("Updated") });
    const receipt = { ...request, revision: 2 };
    expect(await retry.reconcile(request)).toEqual({ receipt, active });
    expect(await retry.publish(request, prepare)).toEqual({ receipt, applied: false });
    for (const change of [{ id: "other" }, { expectedDraftRevision: 3 }, { expectedActiveRevision: 2 }]) {
      await expect(retry.publish({ ...request, ...change }, prepare)).rejects.toMatchObject({ code: "OPERATION_CONFLICT" });
    }
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  test("arbitrates different plans against a single active revision", async (repo, fixture) => {
    await repo.initialize(plan());
    await repo.save(plan("Branch", "west"), 0);
    expect(await repo.history("west")).toEqual([]);
    const prepare = vi.fn();
    const requests = [publish(), { ...publish(1, 1, "west"), operationId: "west-office" }];
    const results = await Promise.allSettled(requests.map(input => repo.publish(input, prepare)));
    expect(prepare).toHaveBeenCalledTimes(1);
    const loser = results.findIndex(r => r.status === "rejected");
    expect(results[loser]).toMatchObject({ reason: { code: "ACTIVE_CONFLICT", currentRevision: 2 } });
    expect((await fixture.store.active())?.id).toBe(requests[1 - loser].id);
  });

  test("restores to a new draft only and retains ten earlier documents plus the latest per plan", async (repo, fixture) => {
    await repo.initialize(plan());
    await repo.save(plan("Separate", "other"), 0);
    for (let n = 2; n <= 14; n++) {
      await repo.save(plan("Update " + n), n - 1);
      await repo.publish(publish(n, n - 1), vi.fn());
    }
    await repo.publish(publish(1, 14, "other"), vi.fn());
    const history = await repo.history("hq");
    expect(history.map(p => p.revision)).toEqual([14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
    expect(history[0]).not.toHaveProperty("building");
    expect(await repo.history("other")).toHaveLength(1);
    await expect(repo.restore("hq", 3, 14)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await repo.restore("hq", 4, 14)).toEqual({ draftRevision: 15, building: plan("Update 4") });
    expect(await repo.history("hq")).toEqual(history);
    expect((await fixture.store.active())?.id).toBe("other");
    expect(await repo.publish(publish(2, 1), vi.fn())).toEqual({
      applied: false, receipt: { ...publish(2, 1), revision: 2 },
    });
    await repo.publish(publish(15, 15), vi.fn());
    expect(await fixture.store.active()).toMatchObject({ name: "Update 4", revision: 16, draftRevision: 15 });
  });

  test("releases the transaction after failed preflight without consuming the receipt", async (repo, fixture) => {
    await repo.initialize(plan());
    await repo.save(plan("Change"), 1);
    const action = publish(2);
    await expect(repo.publish(action, async () => { throw new Error("occupied"); })).rejects.toThrow("occupied");
    expect(await repo.reconcile(action)).toMatchObject({ receipt: null, active: { revision: 1 } });
    const result = await repo.publish(action, candidate => { candidate.building.name = "mutated"; });
    result.receipt.revision = 99;
    expect(await repo.reconcile(action)).toMatchObject({ receipt: { revision: 2 }, active: { building: plan("Change") } });
    expect((await fixture.store.active())?.revision).toBe(2);
  });

  test("keeps the entire previous snapshot visible during a failed write", async (repo, fixture) => {
    await repo.initialize(plan());
    const request = publish(2);
    await expect(fixture.store.transaction(async tx => {
      await tx.putDraft({ building: plan("Uncommitted"), draftRevision: 2 });
      await tx.append({
        id: "hq", name: "Uncommitted", revision: 2, draftRevision: 2, building: plan("Uncommitted"),
      }, { ...request, revision: 2 });
      expect((await fixture.store.active())?.revision).toBe(1);
      expect((await repo.draft("hq"))?.draftRevision).toBe(1);
      throw new Error("abort");
    })).rejects.toThrow("abort");
    expect(await repo.reconcile(request)).toMatchObject({ receipt: null, active: { revision: 1 } });
    expect((await repo.draft("hq"))?.draftRevision).toBe(1);
  });

  test("refuses to seed a partially initialized store", async (repo, fixture) => {
    await fixture.store.transaction(tx => tx.putDraft({ building: plan(), draftRevision: 1 }));
    await expect(repo.initialize(plan())).rejects.toBeInstanceOf(LayoutStorageError);
    expect(await fixture.store.active()).toBeNull();
  });

  test("requires valid revision counters and an operation ID", async repo => {
    await repo.initialize(plan());
    for (const n of [-1, 1.5, NaN, Infinity, 2 ** 53]) {
      await expect(repo.save(plan(), n)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    for (const operationId of ["", "a", "not valid", "a".repeat(97)]) {
      await expect(repo.publish({ ...publish(), operationId }, vi.fn()))
        .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
  });
}

describe("layout repository in memory", () => contract(memoryFixture));
const live = process.env.TEST_LAYOUT_DATABASE_URL;
describe.skipIf(!live)("layout repository on a disposable PostgreSQL database", () => {
  contract(() => postgresFixture(live!));
});

it("allows a degraded local draft and export but never publishes it", async () => {
  const { store } = await memoryFixture();
  const repo = new VersionedLayouts(store, true);
  await repo.initialize(plan());
  expect(repo.mode).toBe("degraded");
  await repo.save(plan("Local"), 1);
  const prepare = vi.fn();
  await expect(repo.publish(publish(2), prepare)).rejects.toMatchObject({ code: "PUBLICATION_DISABLED" });
  expect(prepare).not.toHaveBeenCalled();
  expect((await repo.draft("hq"))?.building.name).toBe("Local");
  expect((await store.active())?.name).toBe("Office");
});

it("rejects a normal database name before attempting to connect", async () => {
  await expect(postgresFixture("postgresql://example:fixture@localhost:1/office"))
    .rejects.toThrow("Expected a dedicated disposable layout test database");
});
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(done => { release = done; });
  return { wait, release };
}

it.skipIf(!live).each(["committed", "rolled back"])(
  "serializes recovery after a lost acknowledgement when the server %s", async outcome => {
    const held = gate();
    const recoveryStarted = gate();
    const finish = gate();
    let arm = false;
    let blocked = false;
    const fixture = await postgresFixture(live!, client => ({
      on: (_, fn) => client.on("error", fn),
      off: (_, fn) => client.off("error", fn),
      release: discard => client.release(discard),
      async query<R extends QueryResultRow>(text: string, values?: unknown[]) {
        if (blocked && text.includes("pg_advisory_xact_lock")) recoveryStarted.release();
        if (text === "COMMIT" && arm) {
          arm = false;
          blocked = true;
          held.release();
          await finish.wait;
          await client.query(outcome === "committed" ? "COMMIT" : "ROLLBACK");
          blocked = false;
          throw new Error("Simulated lost reply");
        }
        return client.query<R>(text, values);
      },
    }));
    try {
      const repo = new VersionedLayouts(fixture.store);
      await repo.initialize(plan());
      await repo.save(plan("Candidate"), 1);
      const input = publish(2);
      const prepare = vi.fn();
      arm = true;
      const publishing = expect(repo.publish(input, prepare)).rejects.toMatchObject({ uncertain: true });
      await held.wait;
      let settled = false;
      const recovery = repo.reconcile(input).then(result => { settled = true; return result; });
      await recoveryStarted.wait;
      expect(settled).toBe(false);
      expect((await fixture.store.active())?.revision).toBe(1);
      finish.release();
      await publishing;
      const result = await recovery;
      const durable = outcome === "committed";
      expect(result.active.revision).toBe(durable ? 2 : 1);
      expect(result.receipt).toEqual(durable ? { ...input, revision: 2 } : null);
      const retry = await repo.publish(input, prepare);
      expect(retry.applied).toBe(!durable);
      expect(prepare).toHaveBeenCalledTimes(durable ? 1 : 2);
      expect((await repo.history("hq")).map(p => p.revision)).toEqual([2, 1]);
    } finally {
      finish.release();
      await fixture.close();
    }
  }, 15000,
);

it.each(["checkout", "query", "work", "commit"])("bounds a stalled %s and discards the client", async at => {
  vi.useFakeTimers();
  const deferred = gate();
  const release = vi.fn();
  const commands: string[] = [];
  const client: LayoutConnection = {
    release, on: vi.fn(), off: vi.fn(),
    async query<R extends QueryResultRow>(text: string) {
      commands.push(text);
      if ((at === "query" && text.includes("advisory")) || (at === "commit" && text === "COMMIT")) {
        await deferred.wait;
      }
      return { command: text, rows: [] } as unknown as QueryResult<R>;
    },
  };
  const store = new PostgresLayoutStore({
    async connect() {
      if (at === "checkout") await deferred.wait;
      return client;
    },
  });
  try {
    const result = expect(store.transaction(async () => {
      if (at === "work") await deferred.wait;
    })).rejects.toMatchObject({ uncertain: at === "commit" });
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    deferred.release();
    await vi.advanceTimersByTimeAsync(1);
    expect(release.mock.calls).toEqual([[true]]);
    expect(commands.includes("COMMIT")).toBe(at === "commit");
  } finally {
    deferred.release();
    vi.useRealTimers();
  }
});
