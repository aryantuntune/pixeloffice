import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { processCommand, runProcessCommand } from "./layout-processes";
import { VersionedLayouts } from "./layout-repository";
import { memoryFixture, postgresFixture } from "./layout-store.fixture";

describe("offline registration inspection", () => {
  const id = randomUUID();
  it("requires an exact token and explicit stopped confirmation", () => {
    expect(processCommand(["list"])).toEqual({ action: "list" });
    expect(processCommand(["release", "--confirm-stopped", id])).toEqual({ action: "release", token: id });
    for (const args of [[], ["release"], ["list", id], ["release", id], ["release", id, "--confirm-stopped"],
      ...["", "all", "*", id.slice(1), id + " ", id + id].map(raw => ["release", "--confirm-stopped", raw])]) {
      expect(processCommand(args)).toBeNull();
    }
  });

  const live = process.env.TEST_LAYOUT_DATABASE_URL;
  for (const variant of ["memory", "postgres"]) {
    it.skipIf(variant === "postgres" && !live)("keeps registrations after connection loss in " + variant, async () => {
      // Deliberately discard this fixture's connections after use. In-memory
      // process objects live on. No server-wide connection control is needed.
      let discarded = 0;
      const fixture = variant === "memory" ? await memoryFixture() : await postgresFixture(live!, client => ({
        on: (_, fn) => client.on("error", fn),
        off: (_, fn) => client.off("error", fn),
        getTransactionStatus: () => client.getTransactionStatus?.(),
        get readyForQuery() { return client.readyForQuery; },
        query: client.query.bind(client),
        release: () => { discarded++; client.release(true); },
      }));
      try {
        const first = new VersionedLayouts(fixture.store), second = new VersionedLayouts(fixture.store);
        const seed = buildDefaultBuilding();
        const list = () => runProcessCommand(fixture.store, { action: "list" });
        expect(await list()).toEqual([]);
        await first.initialize(seed);
        const [keeper] = await list();
        await second.initialize(seed);
        if (variant === "postgres") expect(discarded).toBeGreaterThanOrEqual(4);
        const tokens = await list();
        expect(tokens).toHaveLength(2);
        expect(second.accepting).toBe(true);
        const action = { id: seed.id, expectedDraftRevision: 1, expectedActiveRevision: 1, operationId: "next-plan" };
        await expect(first.publish(action, () => [])).rejects.toMatchObject({ code: "MULTIPLE_PROCESSES" });
        second.stopWrites(); // Simulate a stopped process that did not run its clean release.
        await expect(first.publish(action, () => [])).rejects.toMatchObject({ code: "MULTIPLE_PROCESSES" });
        await expect(runProcessCommand(fixture.store, { action: "release", token: randomUUID() })).rejects.toThrow();
        expect(await list()).toEqual(tokens);
        const orphan = tokens.find(t => t !== keeper)!;
        await runProcessCommand(fixture.store, { action: "release", token: orphan });
        expect(await list()).toEqual([keeper]);
        expect((await first.publish(action, () => [])).receipt.revision).toBe(2);
      } finally {
        await fixture.close();
      }
    });
  }
});
