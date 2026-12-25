import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  buildDefaultBuilding, BuildingParseError, type BuildingJSON, type PublishLayout,
} from "@pixeloffice/shared";
import { CallService } from "../calls/call.service";
import { EventService } from "../events/event.service";
import { ReachableArrivals } from "./arrival.service";
import { LiveLayoutService } from "./live-layout.service";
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

function future(name = "Future", id = "hq"): BuildingJSON {
  const b=plan(name,id);
  b.floors[0].furniture = [{ x: 2, y: 2, w: 1, h: 1, kind: "rug", solid: false }];
  Object.assign(b.floors[0].furniture[0], { facing: "east", extension: { label: "synthetic-private-value" } });
  return b;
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

  test("refuses to create any draft until seeding and snapshots the seed before waiting", async repo => {
    await expect(repo.save(plan(), 0)).rejects.toBeInstanceOf(LayoutStorageError);
    expect(await repo.plans()).toEqual([]);
    const seed = plan();
    const initializing = repo.initialize(seed);
    seed.name = "Too late";
    seed.floors[0].spawn.x = -1;
    expect((await initializing).building).toEqual(plan());
    expect((await repo.draft("hq"))?.building).toEqual(plan());
  });

  test("rejects a metadata downgrade even at the right draft revision", async repo => {
    const legacy = plan("Legacy");
    delete legacy.schemaVersion;
    delete legacy.arrivalPolicy;
    delete legacy.entryFloorId;
    await repo.initialize(legacy);
    await repo.save(plan("Edited"), 1);
    await expect(repo.save(legacy, 2)).rejects.toMatchObject({ code: "UPGRADE_REQUIRED" });
    expect(await repo.draft("hq")).toEqual({ draftRevision: 2, building: plan("Edited") });
    expect(await repo.restore("hq", 1, 2)).toEqual({ draftRevision: 3, building: legacy });
    expect((await repo.save(legacy, 3)).draftRevision).toBe(4);
  });

  test("checks occupied positions and rejects missing or asynchronous snapshots", async (repo, fixture) => {
    await repo.initialize(plan());
    const candidate = plan();
    const floor = candidate.floors[0];
    // Enclose the south-east corner without blocking the spawn.
    floor.walls = [{ x: 2, y: 3 }, { x: 3, y: 2 }];
    for (const p of floor.walls) floor.solid[p.y][p.x] = true;
    await repo.save(candidate, 1);
    for (const point of [
      { floorId: "removed", x: 1, y: 1 }, { floorId: "entry", x: 3, y: 2 },
      { floorId: "entry", x: 3, y: 3 }, { floorId: "entry", x: 0.5, y: 1 },
    ]) {
      await expect(repo.publish(publish(2), () => [point])).rejects.toMatchObject({ code: "OCCUPIED" });
    }
    // @ts-expect-error A legacy callback that silently returns cannot authorize a publish.
    await expect(repo.publish(publish(2), () => {})).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    // @ts-expect-error Guard acquisition and the current position snapshot must be synchronous.
    await expect(repo.publish(publish(2), async () => [])).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect((await fixture.store.active())?.revision).toBe(1);
    expect((await repo.reconcile(publish(2))).receipt).toBeNull();
    const ready = () => [{ floorId: "entry", x: 1, y: 2 }];
    expect((await repo.publish(publish(2), ready)).applied).toBe(true);
  });

  test("checks an occupied portal against the actual candidate including its floor", async repo => {
    const building = buildDefaultBuilding();
    await repo.initialize(building);
    const floor = building.floors[0];
    const { x, y } = floor.portals[0];
    await expect(repo.publish(publish(1, 1, building.id), () => [{ floorId: floor.id, x, y }]))
      .rejects.toMatchObject({ code: "OCCUPIED" });
  });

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

  test("round-trips valid own prototype-like anchor groups through draft and publication", async (repo, fixture) => {
    await repo.initialize(plan());
    const original = plan("Own anchor groups"), floor = original.floors[0];
    floor.areas = [
      { name: "__proto__", type: "MEETING_ROOM", x: 0, y: 0, w: 1, h: 1 },
      { name: "constructor", type: "MEETING_ROOM", x: 3, y: 3, w: 1, h: 1 },
    ];
    floor.anchors = Object.fromEntries([
      ["__proto__", [{ x: 0, y: 0 }]], ["constructor", [{ x: 3, y: 3 }]],
    ]);
    expect(await repo.save(original, 1)).toEqual({ building: original, draftRevision: 2 });
    const stored = (await repo.draft("hq"))!;
    expect(stored.building).toEqual(original);
    for (const key of ["__proto__", "constructor"]) {
      expect(Object.hasOwn(stored.building.floors[0].anchors, key)).toBe(true);
    }
    const prepare = vi.fn(() => []);
    expect((await repo.publish(publish(2), prepare)).applied).toBe(true);
    expect(prepare).toHaveBeenCalledOnce();
    expect((await fixture.store.active())?.building).toEqual(original);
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

  test("rejects unsupported submitted layout fields before replacing any draft", async (repo, fixture) => {
    const initial = await repo.initialize(plan());
    const before = JSON.stringify(await fixture.store.draft("hq"));
    for (const incoming of [future(), future("New","new")]) {
      await expect(repo.save(incoming,incoming.id==="hq"?1:0)).rejects.toMatchObject({
        errors: [expect.objectContaining({ code: "UNSUPPORTED_FIELD" })],
      });
    }
    expect(JSON.stringify(await fixture.store.draft("hq"))).toBe(before);
    expect(await fixture.store.draft("new")).toBeNull();
    expect(await fixture.store.active()).toEqual(initial);
    expect(await repo.history("hq")).toHaveLength(1);
  });

  test("refuses to read or replace incompatible stored drafts and preserves CAS precedence", async (repo, fixture) => {
    const initial = await repo.initialize(plan());
    const incompatible = future();
    // Independent, disposable store injection models a document from a newer
    // or external writer. Do not exercise a real customer database.
    await fixture.store.transaction(tx => tx.putDraft({ building: incompatible, draftRevision: 2 }));
    const before = JSON.stringify(await fixture.store.draft("hq"));
    const prepare = vi.fn(() => []);
    await expect(repo.draft("hq")).rejects.toMatchObject({ code: "UPGRADE_REQUIRED" });
    for (const stale of [() => repo.save(plan(),1), () => repo.restore("hq",1,1), () => repo.publish(publish(1),prepare)]) {
      await expect(stale()).rejects.toMatchObject({ code:"DRAFT_CONFLICT", currentRevision:2 });
    }
    for (const edit of [() => repo.save(plan("Rename"),2), () => repo.restore("hq",1,2), () => repo.publish(publish(2),prepare)]) {
      await expect(edit()).rejects.toMatchObject({ code:"UPGRADE_REQUIRED" });
      expect(JSON.stringify(await fixture.store.draft("hq"))).toBe(before);
    }
    expect(prepare).not.toHaveBeenCalled();
    expect(await fixture.store.active()).toEqual(initial);
    expect(await repo.history("hq")).toHaveLength(1);
    expect((await repo.reconcile(publish(2))).receipt).toBeNull();
  });

  test("does not replace or expose an explicitly unsupported stored schema version", async (repo, fixture) => {
    const initial = await repo.initialize(plan());
    const unsupported = { ...plan("Newer schema"), schemaVersion: 2 } as unknown as BuildingJSON;
    await fixture.store.transaction(tx => tx.putDraft({ building: unsupported, draftRevision: 2 }));
    const before = JSON.stringify(await fixture.store.draft("hq"));
    await expect(repo.draft("hq")).rejects.toMatchObject({ code: "UPGRADE_REQUIRED" });
    await expect(repo.save(plan("Older editor"), 2)).rejects.toMatchObject({ code: "UPGRADE_REQUIRED" });
    await expect(repo.restore("hq", 1, 2)).rejects.toMatchObject({ code: "UPGRADE_REQUIRED" });
    expect(JSON.stringify(await fixture.store.draft("hq"))).toBe(before);
    expect(await fixture.store.active()).toEqual(initial);
  });

  test("refuses incompatible historical restore without projecting or overwriting its document", async (repo, fixture) => {
    const seeded = await repo.initialize(plan());
    const incompatible = future();
    const version2 = { id: "hq", name: incompatible.name, revision: 2, draftRevision: 1, building: incompatible};
    const version3 = {...seeded, revision: 3};
    await fixture.store.transaction(async tx => {
      await tx.append(version2,{...publish(1,1), revision: 2, operationId: "future-history2"});
      await tx.append(version3,{...publish(1,2), revision: 3, operationId: "future-history3"});
    });
    const before = JSON.stringify(await fixture.store.draft("hq"));
    const original = JSON.stringify(await fixture.store.publication("hq",2));
    // The historical list stays metadata-only, but restore must use the exact document.
    expect((await repo.history("hq")).map(p => p.revision)).toEqual([3,2,1]);
    await expect(repo.restore("hq",2,2)).rejects.toMatchObject({ code: "DRAFT_CONFLICT", currentRevision: 1});
    await expect(repo.restore("hq",2,1)).rejects.toMatchObject({ code: "UPGRADE_REQUIRED"});
    expect(JSON.stringify(await fixture.store.draft("hq"))).toBe(before);
    expect(JSON.stringify(await fixture.store.publication("hq",2))).toBe(original);
    expect(await fixture.store.active()).toEqual(version3);
    expect(await repo.history("hq")).toHaveLength(3);
  });

  test("refuses incompatible active startup without registering a process", async (repo, fixture) => {
    const incompatible = future();
    await fixture.store.transaction(async tx => {
      await tx.putDraft({ building: incompatible, draftRevision: 1});
      await tx.append({ id: "hq", name: incompatible.name, revision: 1, draftRevision: 1, building: incompatible});
    });
    const before = JSON.stringify(await fixture.store.active());
    await expect(repo.initialize(plan())).rejects.toMatchObject({ code: "UPGRADE_REQUIRED"});
    expect(repo.accepting).toBe(false);
    expect(await fixture.store.transaction(tx => tx.registeredProcesses())).toEqual([]);
    expect(JSON.stringify(await fixture.store.active())).toBe(before);
  });

  test("refuses a null active document as unreadable rather than serving a replacement seed", async (repo, fixture) => {
    await fixture.store.transaction(async tx => {
      await tx.putDraft({ building: plan(), draftRevision: 1 });
      await tx.append({ id: "hq", name: "Office", revision: 1, draftRevision: 1,
        building: null as unknown as BuildingJSON });
    });
    const before = JSON.stringify(await fixture.store.active());
    await expect(repo.initialize(plan())).rejects.toBeInstanceOf(LayoutStorageError);
    expect(repo.accepting).toBe(false);
    expect(await fixture.store.transaction(tx => tx.registeredProcesses())).toEqual([]);
    expect(JSON.stringify(await fixture.store.active())).toBe(before);
  });

  test("checks current stored active before new publication and reconciliation while keeping receipt replay metadata-only", async (repo, fixture) => {
    await repo.initialize(plan());
    const original = publish();
    const first = await repo.publish(original,() => []);
    const incompatible = future();
    const later = {...publish(1,2), operationId: "newer-writer3", revision: 3};
    await fixture.store.transaction(tx => tx.append({
      id:"hq", name: incompatible.name, draftRevision: 1, revision: 3, building: incompatible,
    },later));
    const before = JSON.stringify(await fixture.store.active());
    const prepare = vi.fn(() => []);
    expect(await repo.publish(original,prepare)).toEqual({ receipt: first.receipt, applied: false});
    await expect(repo.reconcile(original)).rejects.toMatchObject({ code: "UPGRADE_REQUIRED"});
    await expect(repo.publish({...original, expectedDraftRevision: 2},prepare)).rejects.toMatchObject({ code: "OPERATION_CONFLICT"});
    await expect(repo.publish(publish(1,2),prepare)).rejects.toMatchObject({ code: "ACTIVE_CONFLICT", currentRevision: 3});
    const next = publish(1,3);
    await expect(repo.publish(next,prepare)).rejects.toMatchObject({ code: "UPGRADE_REQUIRED"});
    expect(await fixture.store.transaction(tx => tx.receipt(next.operationId))).toBeNull();
    expect(await fixture.store.transaction(tx => tx.receipt(original.operationId))).toEqual(first.receipt);
    expect(prepare).not.toHaveBeenCalled();
    expect(JSON.stringify(await fixture.store.active())).toBe(before);
    expect(await repo.history("hq")).toHaveLength(3);
  });

  test("refuses a corrupt published envelope without admitting or adding a process registration", async (repo, fixture) => {
    await fixture.store.transaction(async tx => {
      await tx.putDraft({ building: plan(), draftRevision:1 });
      await tx.append({ id:"hq", name:"Metadata mismatch", revision:1, draftRevision:1, building:plan() });
    });
    const before = JSON.stringify(await fixture.store.active());
    await expect(repo.initialize(plan())).rejects.toBeInstanceOf(LayoutStorageError);
    expect(repo.accepting).toBe(false);
    expect(await fixture.store.transaction(tx => tx.registeredProcesses())).toEqual([]);
    expect(JSON.stringify(await fixture.store.active())).toBe(before);
  });

  test("checks canonical legacy defaults against metadata rather than discarding legacy document data", async (repo, fixture) => {
    const canonical = plan("hq");
    // The published envelope carries the canonical name but a legacy document
    // can omit it. Keep the existing draft valid and independent.
    const legacy = {...canonical} as Partial<BuildingJSON>;
    delete legacy.name;
    await fixture.store.transaction(async tx => {
      await tx.putDraft({ building: canonical, draftRevision: 1});
      await tx.append({ id: "hq", name: "hq", revision: 1, draftRevision: 1, building: legacy as BuildingJSON});
    });
    expect((await repo.initialize(plan())).building).toEqual(canonical);
    expect(await repo.restore("hq",1,1)).toEqual({ building: canonical, draftRevision: 2});
    expect((await fixture.store.active())?.building).toEqual(legacy);
  });

  test("allows unfinished geometry in a draft while rejecting unplayable publication", async (repo, fixture) => {
    await repo.initialize(plan());
    const invalid = plan("Work in progress");
    invalid.entryFloorId = "unfinished";
    await repo.save(invalid, 1);
    const prepare = vi.fn(() => []);
    await expect(repo.publish(publish(2), prepare)).rejects.toBeInstanceOf(BuildingParseError);
    await expect(repo.save({ id: "hq", floors: [] }, 2)).rejects.toBeInstanceOf(BuildingParseError);
    expect(prepare).not.toHaveBeenCalled();
    expect(await repo.draft("hq")).toEqual({ building: invalid, draftRevision: 2 });
    expect((await fixture.store.active())?.building).toEqual(plan());
    expect(await repo.history("hq")).toHaveLength(1);
    // The stricter read of the prior draft must not prevent ordinary repair
    // of known but incomplete geometry.
    expect(await repo.save(plan("Repaired"), 2)).toEqual({ building: plan("Repaired"), draftRevision: 3 });
    expect((await fixture.store.active())?.building).toEqual(plan());
  });

  test("serializes two editors and rejects stale creates, overwrites, restores and publishes", async (repo) => {
    await repo.initialize(plan());
    const attempts = await Promise.allSettled([repo.save(plan("A"), 1), repo.save(plan("B"), 1)]);
    expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find(a => a.status === "rejected")).toMatchObject({
      reason: { code: "DRAFT_CONFLICT", currentRevision: 2 },
    });
    for (const write of [() => repo.save(plan(), 0), () => repo.restore("hq", 1, 1),
      () => repo.publish(publish(1), () => [])]) {
      await expect(write()).rejects.toMatchObject({ code: "DRAFT_CONFLICT", currentRevision: 2 });
    }
    expect((await repo.draft("hq"))?.draftRevision).toBe(2);
    await expect(repo.publish(publish(2, 5), () => [])).rejects.toMatchObject({
      code: "ACTIVE_CONFLICT", currentRevision: 1,
    });
    await expect(repo.restore("hq", 10, 2)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("commits and preflights only once on a duplicate request, including after restart", async (repo, fixture) => {
    await repo.initialize(plan());
    await repo.save(plan("Updated"), 1);
    const request = publish(2);
    const prepare = vi.fn(() => []);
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
    await expect(repo.history("west")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await repo.save(plan("Branch", "west"), 0);
    expect(await repo.history("west")).toEqual([]);
    const prepare = vi.fn(() => []);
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
      await repo.publish(publish(n, n - 1), () => []);
    }
    await repo.publish(publish(1, 14, "other"), () => []);
    const history = await repo.history("hq");
    expect(history.map(p => p.revision)).toEqual([14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
    expect(history[0]).not.toHaveProperty("building");
    expect(await repo.history("other")).toHaveLength(1);
    await expect(repo.restore("hq", 3, 14)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await repo.restore("hq", 4, 14)).toEqual({ draftRevision: 15, building: plan("Update 4") });
    expect(await repo.history("hq")).toEqual(history);
    expect((await fixture.store.active())?.id).toBe("other");
    expect(await repo.publish(publish(2, 1), () => [])).toEqual({
      applied: false, receipt: { ...publish(2, 1), revision: 2 },
    });
    await repo.publish(publish(15, 15), () => []);
    expect(await fixture.store.active()).toMatchObject({ name: "Update 4", revision: 16, draftRevision: 15 });
  });

  test("installs the same furnished snapshot after losing a successful publish response", async repo => {
    const initial = await repo.initialize(plan());
    const office = buildDefaultBuilding();
    await repo.save(office, 0);
    const events = new EventService();
    const service = new LiveLayoutService(
      repo, initial, new ReachableArrivals(), () => events.holdDestinations(0), new CallService(), vi.fn(),
    );
    const publishOnce = repo.publish.bind(repo);
    vi.spyOn(repo, "publish").mockImplementationOnce(async (request, prepare) => {
      await publishOnce(request, prepare);
      throw new LayoutStorageError(true, "disconnect");
    });
    const action = publish(1, 1, office.id);
    const { receipt } = await service.publish(action);
    expect(service.active).toEqual((await repo.reconcile(action)).active);
    expect(service.active.building).toStrictEqual(office);
    expect(service.paused).toBe(false);
    expect(await service.publish(action)).toEqual({ receipt, applied: false });
  });

  test("releases the transaction after failed preflight without consuming the receipt", async (repo, fixture) => {
    await repo.initialize(plan());
    await repo.save(plan("Change"), 1);
    const action = publish(2);
    await expect(repo.publish(action, () => { throw new Error("occupied"); })).rejects.toThrow("occupied");
    expect(await repo.reconcile(action)).toMatchObject({ receipt: null, active: { revision: 1 } });
    const result = await repo.publish(action, candidate => { candidate.building.name = "mutated"; return []; });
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

  test("allows shared draft work and identical receipt replay but only one process can publish", async (first, fixture) => {
    await first.initialize(plan());
    const a = publish();
    const { receipt } = await first.publish(a, () => []);
    const second = new VersionedLayouts(fixture.store);
    const later = await second.initialize(plan());
    expect(later.revision).toBe(2);
    const prepare = vi.fn(() => []);
    expect(await second.publish(a, prepare)).toEqual({ receipt, applied: false });
    expect(await first.reconcile(a)).toEqual({ receipt, active: later });
    await expect(second.publish({ ...a, expectedDraftRevision: 2 }, prepare))
      .rejects.toMatchObject({ code: "OPERATION_CONFLICT" });
    await second.save(plan("New"), 1);
    const next = publish(2, 2);
    for (const process of [first, second]) {
      await expect(process.publish(next, prepare)).rejects.toMatchObject({ code: "MULTIPLE_PROCESSES" });
    }
    expect(prepare).not.toHaveBeenCalled();
    await expect(second.releaseProcess()).rejects.toBeInstanceOf(LayoutStorageError);
    second.stopWrites();
    await expect(second.save(plan(), 2)).rejects.toBeInstanceOf(LayoutStorageError);
    await expect(second.restore("hq", 1, 2)).rejects.toBeInstanceOf(LayoutStorageError);
    await second.releaseProcess();
    expect((await first.publish(next, prepare)).receipt.revision).toBe(3);
    expect(prepare).toHaveBeenCalledOnce();
    await expect(second.initialize(plan())).rejects.toBeInstanceOf(LayoutStorageError);
    await expect(second.publish(next, prepare)).rejects.toBeInstanceOf(LayoutStorageError);
  });

  test("never assumes it is the owner when only a different token survives", async (first, fixture) => {
    await Promise.all([first.initialize(plan()), first.initialize(plan())]);
    const tokens = await fixture.store.transaction(tx => tx.registeredProcesses());
    expect(tokens).toHaveLength(1);
    const second = new VersionedLayouts(fixture.store);
    await second.initialize(plan());
    await fixture.store.transaction(tx => tx.removeProcess(tokens[0]));
    const prepare = vi.fn(() => []);
    await expect(first.publish(publish(), prepare)).rejects.toBeInstanceOf(LayoutStorageError);
    expect(first.accepting).toBe(false);
    second.stopWrites();
    await second.releaseProcess();
    await expect(first.initialize(plan())).rejects.toBeInstanceOf(LayoutStorageError);
    await expect(first.publish(publish(), prepare)).rejects.toBeInstanceOf(LayoutStorageError);
    expect(prepare).not.toHaveBeenCalled();
  });

  test("requires valid revision counters and an operation ID", async repo => {
    await repo.initialize(plan());
    for (const n of [-1, 1.5, NaN, Infinity, 2 ** 53]) {
      await expect(repo.save(plan(), n)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    for (const operationId of ["", "a", "not valid", "a".repeat(97)]) {
      await expect(repo.publish({ ...publish(), operationId }, () => []))
        .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
  });
}

describe("layout repository in memory", () => contract(memoryFixture));
const live = process.env.TEST_LAYOUT_DATABASE_URL;
describe.skipIf(!live)("layout repository on a disposable PostgreSQL database", () => {
  contract(() => postgresFixture(live!));
});

it("enforces the compact UTF-8 budget at save and again before preflight", async () => {
  const { store } = await memoryFixture();
  const repo = new VersionedLayouts(store);
  await repo.initialize(plan());
  const big = plan();
  const keys = Array.from({ length: 3200 }, (_, i) => ["界".repeat(115) + i, []]);
  big.floors = Array.from({ length: 4 }, (_, i) => ({
    ...big.floors[0], id: "id-" + i, index: i, anchors: Object.fromEntries(keys),
  }));
  expect(JSON.stringify(big).length).toBeLessThan(4 * 1024 * 1024);
  const limit = { errors: [{ code: "BYTE_LIMIT" }] };
  await expect(repo.save(big, 1)).rejects.toMatchObject(limit);
  expect((await repo.draft("hq"))?.draftRevision).toBe(1);
  await store.transaction(tx => tx.putDraft({ building: big, draftRevision: 2 }));
  const prepare = vi.fn(() => []);
  await expect(repo.publish(publish(2), prepare)).rejects.toMatchObject(limit);
  expect(prepare).not.toHaveBeenCalled();
});

it("rejects IDs that change when encoded by a database driver", async () => {
  const repo = new VersionedLayouts((await memoryFixture()).store);
  await expect(repo.initialize(plan("Office", "a\ud800b"))).rejects.toBeInstanceOf(BuildingParseError);
  expect((await repo.initialize(plan("Office", "a🌐b"))).id).toBe("a🌐b");
});

it("never infers a rollback from fallback memory after a commit in the authoritative store", async () => {
  const primary = new VersionedLayouts((await memoryFixture()).store);
  const fallback = new VersionedLayouts((await memoryFixture()).store, true);
  const action = publish(2);
  await primary.initialize(plan());
  await primary.save(plan("Committed"), 1);
  await primary.publish(action, () => []);
  await fallback.initialize(plan());
  await expect(fallback.reconcile(action)).rejects.toMatchObject({ code: "PUBLICATION_DISABLED" });
  expect(await primary.reconcile(action)).toMatchObject({
    receipt: { ...action, revision: 2 }, active: { revision: 2, name: "Committed" },
  });
});

it("allows a degraded local draft and export but never publishes it", async () => {
  const { store } = await memoryFixture();
  const repo = new VersionedLayouts(store, true);
  await repo.initialize(plan());
  expect(repo.mode).toBe("degraded");
  await repo.save(plan("Local"), 1);
  const prepare = vi.fn(() => []);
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

it.skipIf(!live)("takes its baseline after a concurrent COMMIT and waits for registration acknowledgement", async () => {
  const commit = gate(), release = gate(), newLock = gate(), ack = gate(), confirm = gate();
  let mode = "setup";
  const fixture = await postgresFixture(live!, client => ({
    on: (_, fn) => client.on("error", fn),
    off: (_, fn) => client.off("error", fn),
    getTransactionStatus: () => client.getTransactionStatus?.(),
    get readyForQuery() { return client.readyForQuery; },
    release: discard => client.release(discard),
    async query<R extends QueryResultRow>(sql: string, values?: unknown[]) {
      if (mode === "joining" && sql.includes("pg_advisory_xact_lock")) newLock.release();
      if (mode === "writing" && sql === "COMMIT") {
        mode = "joining";
        commit.release();
        await release.wait;
        return client.query<R>(sql, values);
      }
      if (mode === "joining" && sql === "COMMIT") {
        const result = await client.query<R>(sql, values);
        mode = "ack";
        ack.release();
        await confirm.wait;
        return result;
      }
      return client.query<R>(sql, values);
    },
  }));
  try {
    const first = new VersionedLayouts(fixture.store), second = new VersionedLayouts(fixture.store);
    await first.initialize(plan());
    await first.save(plan("Candidate"), 1);
    mode = "writing";
    const writing = first.publish(publish(2), () => []);
    await commit.wait;
    const opening = second.initialize(plan());
    await newLock.wait;
    expect(second.accepting).toBe(false);
    release.release();
    expect((await writing).receipt.revision).toBe(2);
    await ack.wait;
    expect(second.accepting).toBe(false);
    await expect(first.publish(publish(2, 2), () => [])).rejects.toMatchObject({ code: "MULTIPLE_PROCESSES" });
    confirm.release();
    expect(await opening).toMatchObject({ revision: 2, name: "Candidate" });
    expect(second.accepting).toBe(true);
  } finally {
    release.release();
    confirm.release();
    await fixture.close();
  }
}, 15_000);

it.skipIf(!live)("a lost registration reply leaves the token in place and never grants admission", async () => {
  let lose = false;
  const fixture = await postgresFixture(live!, client => ({
    on: (_, fn) => client.on("error", fn),
    off: (_, fn) => client.off("error", fn),
    getTransactionStatus: () => client.getTransactionStatus?.(),
    get readyForQuery() { return client.readyForQuery; },
    release: discard => client.release(discard),
    async query<R extends QueryResultRow>(sql: string, values?: unknown[]) {
      const result = await client.query<R>(sql, values);
      if (sql === "COMMIT" && lose) {
        lose = false;
        throw new Error("Lost acknowledgement");
      }
      return result;
    },
  }));
  try {
    const first = new VersionedLayouts(fixture.store), second = new VersionedLayouts(fixture.store);
    await first.initialize(plan());
    lose = true;
    await expect(second.initialize(plan())).rejects.toMatchObject({ uncertain: true });
    expect(second.accepting).toBe(false);
    await expect(second.initialize(plan())).rejects.toBeInstanceOf(LayoutStorageError);
    second.stopWrites();
    await expect(second.releaseProcess()).rejects.toBeInstanceOf(LayoutStorageError);
    expect(await fixture.store.transaction(tx => tx.registeredProcesses())).toHaveLength(2);
    await expect(first.publish(publish(), () => [])).rejects.toMatchObject({ code: "MULTIPLE_PROCESSES" });
  } finally { await fixture.close(); }
});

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
      getTransactionStatus: () => client.getTransactionStatus?.(),
      get readyForQuery() { return client.readyForQuery; },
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
      const prepare = vi.fn(() => []);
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

// Inject only after the fixture verifies its exact private namespace and
// tables. The returned client is the real driver checkout, with dynamic
// state (not fake flags); every production SQL call and release is observed.
// No SQL outside the owned disposable fixture, no actual organization data.
for (const kind of ["T", "E", "in-flight I"] as const) {
  it.skipIf(!live)(`rejects real ${kind} layout checkout before read or transaction SQL and discards only that socket`, async () => {
    interface Dirty {
      marker: string;
      read: boolean;
      pid?: number;
      status?: unknown;
      ready?: unknown;
      commands: string[];
      releases: (boolean | undefined)[];
      flight?: Promise<unknown>;
    }
    let armed: Dirty | undefined;
    let retiredPid: number | undefined;
    let confirmedFresh = false;
    async function waitUntil(condition: () => boolean | Promise<boolean>) {
      const end = performance.now() + 3000;
      while (!await condition()) {
        if (performance.now() >= end) throw Error("Disposable driver state did not settle");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    const fixture = await postgresFixture(live!, async client => {
      const { rows: [connection] } = await client.query("SELECT pg_catalog.pg_backend_pid() AS pid");
      if (!armed) {
        if (retiredPid !== undefined) {
          expect(connection.pid).not.toBe(retiredPid);
          // Confirm the exact prior backend has actually quit, not just that
          // the uncommitted sentinel is invisible to another connection.
          await waitUntil(async () => (await client.query(
            "SELECT NOT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1) AS gone", [retiredPid],
          )).rows[0]?.gone === true);
          confirmedFresh = true;
          retiredPid = undefined;
        }
        return client;
      }
      const dirty = armed;
      armed = undefined;
      dirty.pid = connection.pid;
      expect(client.getTransactionStatus?.()).toBe("I");
      expect(client.readyForQuery).toBe(true);
      if (kind === "in-flight I") {
        // Generated UUID, not an interpolated caller input. The last ReadyForQuery
        // byte is still I while the preceding BEGIN/insert are actually in flight.
        const flight = client.query(`BEGIN; INSERT INTO office_layout_processes (token) VALUES ('${dirty.marker}'); SELECT pg_catalog.pg_sleep(1)`);
        dirty.flight = flight.then(() => {}, () => {});
        expect(client.getTransactionStatus?.()).toBe("I");
        expect(client.readyForQuery).toBe(false);
      } else {
        await client.query("BEGIN");
        await client.query("INSERT INTO office_layout_processes (token) VALUES ($1)", [dirty.marker]);
        if (dirty.read) await client.query("UPDATE office_layout_drafts SET draft_revision = 2, name = $1, document = $2 WHERE id = $3", [
          "Uncommitted", JSON.stringify(plan("Uncommitted")), "hq",
        ]);
        if (kind === "E") {
          await expect(client.query("SELECT 1/0")).rejects.toThrow();
          // pg can reject before the following ReadyForQuery(E) arrives. Wait
          // for both actual observations instead of guessing with a sleep.
          await waitUntil(() => client.getTransactionStatus?.() === "E" && client.readyForQuery === true);
        }
        expect(client.getTransactionStatus?.()).toBe(kind);
        expect(client.readyForQuery).toBe(true);
      }
      dirty.status = client.getTransactionStatus?.();
      dirty.ready = client.readyForQuery;
      return {
        on: (_, fn) => client.on("error", fn), off: (_, fn) => client.off("error", fn),
        getTransactionStatus: () => client.getTransactionStatus?.(),
        get readyForQuery() { return client.readyForQuery; },
        release(discard?: boolean) { dirty.releases.push(discard); client.release(discard); },
        async query<R extends QueryResultRow>(text: string, values?: unknown[]) {
          dirty.commands.push(text);
          return client.query<R>(text, values);
        },
      };
    });
    try {
      const repo = new VersionedLayouts(fixture.store);
      const initial = await repo.initialize(plan());
      const tokens = await fixture.store.transaction(tx => tx.registeredProcesses());
      expect(tokens).toHaveLength(1);
      // Cover a draft mutation, a nominally read-only ordered receipt read,
      // and an ordinary Reader query on the same real checkout boundary.
      for (const [read, operation] of [
        [false, () => repo.save(plan("Would overwrite"), 1)],
        [false, () => repo.reconcile(publish())],
        [true, () => repo.draft("hq")],
      ] as const) {
        const dirty: Dirty = { marker: randomUUID(), read, commands: [], releases: [] };
        armed = dirty;
        await expect(operation()).rejects.toMatchObject({ reason: "checkout", uncertain: false });
        expect(armed).toBeUndefined();
        expect(dirty.pid).toEqual(expect.any(Number));
        expect(dirty.status).toBe(kind === "in-flight I" ? "I" : kind);
        expect(dirty.ready).toBe(kind !== "in-flight I");
        expect(dirty.commands).toEqual([]);
        expect(dirty.releases).toEqual([true]);
        retiredPid = dirty.pid;
        confirmedFresh = false;
        expect(await fixture.store.transaction(tx => tx.registeredProcesses())).toEqual(tokens);
        expect(confirmedFresh).toBe(true);
        expect(await repo.draft("hq")).toEqual({ building: plan(), draftRevision: 1 });
        expect(await fixture.store.active()).toEqual(initial);
        expect(await repo.history("hq")).toHaveLength(1);
        if (dirty.flight) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([dirty.flight, new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error("Discarded synthetic query did not settle")), 3000);
            })]);
          } finally { clearTimeout(timer); }
        }
      }
      expect(await repo.save(plan("Clean checkout"), 1)).toEqual({ building: plan("Clean checkout"), draftRevision: 2 });
      expect((await repo.reconcile(publish(2))).receipt).toBeNull();
      expect(await fixture.store.active()).toEqual(initial);
      repo.stopWrites(); await repo.releaseProcess();
      expect(await fixture.store.transaction(tx => tx.registeredProcesses())).toEqual([]);
    } finally { await fixture.close(); }
  }, 30000);
}

it.each([
  ["checkout", ""], ["query", "XX000"], ["schema", "42P01"], ["timeout", "57014"],
])("returns only a safe %s category for database failure", async (reason, code) => {
  const error = Object.assign(new Error("private detail"), { code });
  const store = new PostgresLayoutStore({
    async connect() {
      if (reason === "checkout") throw error;
      return { release: vi.fn(), on: vi.fn(), off: vi.fn(),
        getTransactionStatus: () => "I", readyForQuery: true, async query() { throw error; } };
    },
  });
  const failure = await store.plans().catch(e => e);
  expect(failure).toMatchObject({ reason, uncertain: false });
  expect(failure).toBeInstanceOf(LayoutStorageError);
  expect(String(failure) + JSON.stringify(failure)).not.toContain("private detail");
});

it.each(["checkout", "query", "work", "commit"])("bounds a stalled %s and discards the client", async at => {
  vi.useFakeTimers();
  const deferred = gate();
  const release = vi.fn();
  const commands: string[] = [];
  let phase = "I", ready = true;
  const client: LayoutConnection = {
    release, on: vi.fn(), off: vi.fn(),
    getTransactionStatus: () => phase,
    get readyForQuery() { return ready; },
    async query<R extends QueryResultRow>(text: string) {
      commands.push(text);
      ready = false;
      if ((at === "query" && text.includes("advisory")) || (at === "commit" && text === "COMMIT")) {
        await deferred.wait;
      }
      const command = text.split(" ")[0];
      if (command === "BEGIN") phase = "T";
      else if (command === "COMMIT" || command === "ROLLBACK") phase = "I";
      ready = true;
      return { command, rows: [] } as unknown as QueryResult<R>;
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
    })).rejects.toMatchObject({ uncertain: at === "commit", reason: "timeout" });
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
