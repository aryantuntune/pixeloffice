import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { openLayouts } from "./open-layouts";
import { PostgresLayoutStore } from "./postgres-layout-store";
import { LayoutCompatibilityError, UnreadablePublishedLayout, VersionedLayouts } from "./layout-repository";

const configured = { DATABASE_URL: "test-only-fixture" };
const disconnected = () => ({
  connect: vi.fn(async (): Promise<never> => { throw new Error("private connection details"); }),
});

afterEach(() => { vi.restoreAllMocks(); });

describe("selecting layout storage at startup", () => {
  it("uses full in-memory semantics only when no database was requested", async () => {
    const source = disconnected();
    const { repository, active } = await openLayouts({ DATABASE_URL: " " }, source);
    expect(source.connect).not.toHaveBeenCalled();
    expect(repository.mode).toBe("memory");
    expect(active.building.floors).toHaveLength(3);
    expect((await repository.publish({
      id: active.id, expectedDraftRevision: 1, expectedActiveRevision: 1, operationId: "local-office",
    }, () => [])).receipt.revision).toBe(2);
  });

  it.each(["no connection", "migration", "read"] as const)(
    "keeps an isolated temporary office after a configured failure during %s", async phase => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const source = disconnected();
      const migrate = vi.spyOn(PostgresLayoutStore.prototype, "migrate");
      const { repository, active } = await openLayouts({
        ...configured, AUTO_MIGRATE: phase === "read" ? "false" : "true",
      }, phase === "no connection" ? null : source);
      expect(migrate).toHaveBeenCalledTimes(phase === "migration" ? 1 : 0);
      expect(repository.mode).toBe("degraded");
      expect((await repository.save({ ...active.building, name: "Local" }, 1)).draftRevision).toBe(2);
      await expect(repository.publish({
        id: active.id, expectedDraftRevision: 2, expectedActiveRevision: 1, operationId: "offline-edit",
      }, () => [])).rejects.toMatchObject({ code: "PUBLICATION_DISABLED" });
      expect(source.connect).toHaveBeenCalledTimes(phase === "no connection" ? 0 : 1);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private connection|test-only-fixture/);
    },
  );

  it.each([null, disconnected()])("does not serve a temporary layout in enterprise mode", async database => {
    await expect(openLayouts({ ...configured, OFFICE_DEPLOYMENT_PROFILE: "enterprise" }, database))
      .rejects.toThrow("Enterprise layout storage is not ready");
  });

  it.each([new LayoutCompatibilityError(), new UnreadablePublishedLayout()])(
    "fails closed on a known unreadable active layout without opening a temporary office", async error => {
      const open = vi.spyOn(VersionedLayouts.prototype, "initialize").mockRejectedValue(error);
      for (const OFFICE_DEPLOYMENT_PROFILE of ["demo", "enterprise"]) {
        await expect(openLayouts({ ...configured, AUTO_MIGRATE: "false", OFFICE_DEPLOYMENT_PROFILE }, disconnected()))
          .rejects.toBe(error);
      }
      expect(open).toHaveBeenCalledTimes(2);
    },
  );

  it.each([undefined, "false"])("reopens an existing office with AUTO_MIGRATE=%s", async mode => {
    const building = { ...buildDefaultBuilding(), id: "hq", name: "Existing" };
    const published = { id: building.id, name: building.name, building, draftRevision: 23, revision: 42 };
    const migrate = vi.spyOn(PostgresLayoutStore.prototype, "migrate").mockResolvedValue();
    const open = vi.spyOn(VersionedLayouts.prototype, "initialize").mockResolvedValue(published);
    const { active, repository } = await openLayouts({ ...configured, AUTO_MIGRATE: mode }, disconnected());
    expect(migrate).toHaveBeenCalledTimes(mode === "false" ? 0 : 1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(active).toEqual(published);
    expect(repository.mode).toBe("postgres");
  });
});
