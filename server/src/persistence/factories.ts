// ---------------------------------------------------------------------------
// Persistence factories — the single seam the integrator wires into container.ts.
//
// These functions encapsulate ALL the selection + graceful-degradation logic so
// the container change stays tiny:
//   - DATABASE_URL set & reachable  -> PostgresUserRepository (migrated)
//   - DATABASE_URL set but DOWN     -> legacy/demo isolated fallback; enterprise refusal
//   - DATABASE_URL unset            -> InMemoryUserRepository only outside enterprise
//   - REDIS_URL set & reachable     -> Redis for Calendar grants
//   - REDIS_URL unset or down       -> in-memory grants
// The container retains the connections for shutdown.
// ---------------------------------------------------------------------------

import { diagnostic } from "../logging/logger";
import { Database } from "./database";
import { EnterpriseStorageError } from "./enterprise-database-config";
import { inspectUserSchema } from "./user-schema";
import { RedisStore } from "./redis";
import {
  InMemoryUserRepository,
  type UserRepository,
} from "../repositories/user.repository";
import { PostgresUserRepository } from "../repositories/postgres-user.repository";

export interface UserRepositoryResult {
  repository: UserRepository;
  /** Non-null only when Postgres was successfully selected (for health/shutdown). */
  database: Database | null;
  backend: "postgres" | "memory";
}

/**
 * Pick the user repository. Tries Postgres when DATABASE_URL is set (health
 * check + migrate); legacy/demo can use isolated fallback after failure.
 * Enterprise requires the durable, fully ready user schema.
 */
export async function createUserRepository(
  env: NodeJS.ProcessEnv = process.env,
): Promise<UserRepositoryResult> {
  const enterprise = env.OFFICE_DEPLOYMENT_PROFILE === "enterprise";
  const database = Database.fromEnv(env);
  if (!database) {
    if (enterprise) throw new EnterpriseStorageError("connection");
    return { repository: new InMemoryUserRepository(), database: null, backend: "memory" };
  }

  const ok = await database.health();
  if (!ok) {
    if (enterprise) {
      await safeEnd(database);
      throw new EnterpriseStorageError("connection");
    }
    console.warn(
      "[PixelOffice] DATABASE_URL is set but Postgres is unreachable — " +
        "falling back to in-memory user storage (the office keeps working).",
    );
    await safeEnd(database);
    return { repository: new InMemoryUserRepository(false), database: null, backend: "memory" };
  }

  try {
    await database.migrate();
  } catch {
    await safeEnd(database);
    if (enterprise) throw new EnterpriseStorageError("migration");
    diagnostic("postgres.migration_fallback");
    return { repository: new InMemoryUserRepository(false), database: null, backend: "memory" };
  }

  const schema = await inspectUserSchema(database).catch(() => null);
  const ready = schema?.state === "ready";
  if (!ready) {
    if (enterprise) {
      await safeEnd(database);
      throw new EnterpriseStorageError("identity-schema");
    }
    console.warn("[PixelOffice] Invitation address storage unavailable. Check the user schema before enabling company SSO.");
  }
  console.log("[PixelOffice] using PostgreSQL user storage.");
  return { repository: new PostgresUserRepository(database, ready), database, backend: "postgres" };
}

/** Calendar grants are the only Redis consumer. A bad URL or a failed
 * connection must leave the in-memory adapter in service. */
export async function createGrantConnection(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RedisStore | null> {
  let redis: RedisStore | null = null;
  try {
    redis = RedisStore.fromEnv(env);
    if (!redis) return null;
    if (await redis.health()) return redis;
  } catch {
    // Connection errors can contain the configured URL. Report only the fallback.
  }
  diagnostic("redis.grants_fallback");
  // Unselected candidates have no grant consumer. Do not wait for a polite QUIT.
  redis?.discard();
  return null;
}

async function safeEnd(closable: { end(): Promise<void> }): Promise<void> {
  try {
    await closable.end();
  } catch {
    /* ignore — we are already degrading */
  }
}
