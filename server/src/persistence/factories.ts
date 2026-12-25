// ---------------------------------------------------------------------------
// Persistence factories — the single seam the integrator wires into container.ts.
//
// These functions encapsulate ALL the selection + graceful-degradation logic so
// the container change stays tiny:
//   - DATABASE_URL set & reachable  -> PostgresUserRepository (migrated)
//   - DATABASE_URL set but DOWN     -> warn + InMemoryUserRepository (fallback)
//   - DATABASE_URL unset            -> InMemoryUserRepository (zero-config path)
//   - REDIS_URL set & reachable     -> Redis for Calendar grants
//   - REDIS_URL unset or down       -> in-memory grants
// The container retains the connections for shutdown.
// ---------------------------------------------------------------------------

import { diagnostic } from "../logging/logger";
import { Database } from "./database";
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
 * check + migrate); on any failure logs a clear warning and returns in-memory.
 */
export async function createUserRepository(
  env: NodeJS.ProcessEnv = process.env,
): Promise<UserRepositoryResult> {
  const database = Database.fromEnv(env);
  if (!database) {
    return { repository: new InMemoryUserRepository(), database: null, backend: "memory" };
  }

  const ok = await database.health();
  if (!ok) {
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
    diagnostic("postgres.migration_fallback");
    await safeEnd(database);
    return { repository: new InMemoryUserRepository(false), database: null, backend: "memory" };
  }

  console.log("[PixelOffice] using PostgreSQL user storage.");
  const schema = await inspectUserSchema(database).catch(() => null);
  const ready = schema?.state === "ready";
  if (!ready) {
    console.warn("[PixelOffice] Invitation address storage unavailable. Check the user schema before enabling company SSO.");
  }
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
  if (redis) await safeEnd(redis);
  return null;
}

async function safeEnd(closable: { end(): Promise<void> }): Promise<void> {
  try {
    await closable.end();
  } catch {
    /* ignore — we are already degrading */
  }
}
