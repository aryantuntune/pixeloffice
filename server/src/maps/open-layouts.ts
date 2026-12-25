import { buildDefaultBuilding, type PublishedLayout } from "@pixeloffice/shared";
import { diagnostic } from "../logging/logger";
import type { Database } from "../persistence/database";
import { EnterpriseStorageError } from "../persistence/enterprise-database-config";
import { VersionedLayouts, type LayoutRepository } from "./layout-repository";
import { MemoryLayoutStore } from "./memory-layout-store";
import { PostgresLayoutStore } from "./postgres-layout-store";

export interface OpenLayouts {
  repository: LayoutRepository;
  active: PublishedLayout;
}

/** Reuse the optional user database. A failed connection, missing migration
 * or unreadable active document is different from intentional memory mode.
 * Never try to copy a temporary draft into a recovered database at runtime. */
export async function openLayouts(
  env: NodeJS.ProcessEnv, database: Pick<Database, "connect"> | null,
): Promise<OpenLayouts> {
  const configured = !!env.DATABASE_URL?.trim();
  const seed = buildDefaultBuilding();
  if (configured && database) {
    try {
      const store = new PostgresLayoutStore(database);
      if (env.AUTO_MIGRATE !== "false") await store.migrate();
      const repository = new VersionedLayouts(store);
      return { repository, active: await repository.initialize(seed) };
    } catch {
      // Preserve the existing store. The office can run in isolation.
    }
  }
  if (env.OFFICE_DEPLOYMENT_PROFILE === "enterprise") throw new EnterpriseStorageError("layout");
  if (configured) diagnostic("layout.storage_fallback");
  const repository = new VersionedLayouts(new MemoryLayoutStore(), configured);
  return { repository, active: await repository.initialize(seed) };
}
