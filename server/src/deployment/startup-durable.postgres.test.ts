// Real production entry against an explicitly dedicated disposable PostgreSQL
// database. Hold only the fixture's exact migration lock/table; no shared
// services, credentials, real people, external providers, or production data.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { describe, expect, it } from "vitest";
import { Database, MIGRATION_LOCK_KEY } from "../persistence/database";
import { PostgresLayoutStore } from "../maps/postgres-layout-store";
import { VersionedLayouts } from "../maps/layout-repository";
import { verifiedEnterpriseFixture } from "./enterprise-postgres.fixture";
import { runWithoutRedis } from "./disabled-calendar-redis.fixture";

const url = process.env.TEST_ENTERPRISE_STARTUP_DATABASE_URL;
const loader = createRequire(import.meta.url).resolve("tsx/cjs");
const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const secret = createHash("sha256").update("public disposable enterprise startup fixture").digest("hex");

async function runEntry(phase: "migration" | "identity" | "layout") {
  const config = await verifiedEnterpriseFixture(url!, "startup");
  const dbEnv = { OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: url!, AUTO_MIGRATE: "true" };
  // Prepare only the reviewed production tables in this role-owned namespace.
  // Never initialize a live layout process from the test setup.
  if (phase !== "migration") {
    const db = Database.fromEnv(dbEnv)!;
    try {
      await db.migrate();
      if (phase === "layout") await new PostgresLayoutStore(db).migrate();
    } finally { await db.end(); }
  }
  const blocker = new Client(config);
  blocker.on("error", () => {});
  const root = mkdtempSync(join(tmpdir(), "pixeloffice-durable-startup-"));
  const cwd = join(root, "cwd");
  mkdirSync(cwd);
  const portGuard = createServer(socket => socket.destroy());
  await new Promise<void>(resolve => portGuard.listen(0, "127.0.0.1", resolve));
  const port = (portGuard.address() as AddressInfo).port;
  let connected = false, locked = false;
  try {
    await blocker.connect(); connected = true;
    if (phase === "migration") {
      await blocker.query("SELECT pg_catalog.pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    } else {
      await blocker.query("BEGIN");
      await blocker.query(phase === "identity"
        ? "LOCK TABLE users IN ACCESS EXCLUSIVE MODE"
        : "LOCK TABLE office_layout_active IN ACCESS EXCLUSIVE MODE");
    }
    locked = true;
    const child = spawn(process.execPath, ["--require", loader, entry], {
      cwd, stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...dbEnv, AUTO_MIGRATE: phase === "migration" ? "true" : "false",
        AUTH_REQUIRED: "true", TRUST_PROXY: "true", JWT_SECRET: secret,
        PORT: String(port), NPC_COUNT: "0", SystemRoot: process.env.SystemRoot,
      },
    });
    let stdout = "", stderr = "";
    child.stdout?.on("data", bytes => { stdout += String(bytes); });
    child.stderr?.on("data", bytes => { stderr += String(bytes); });
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL"); reject(Error("Held enterprise startup did not exit within the fixture deadline"));
      }, 30000);
      child.once("error", err => { clearTimeout(timer); reject(err); });
      child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    expect(exit).toEqual({ code: 1, signal: null });
    expect(stderr).toContain({
      migration: "Enterprise user schema bootstrap failed",
      identity: "Enterprise identity storage is not ready",
      layout: "Enterprise layout storage is not ready",
    }[phase]);
    expect(stdout).not.toContain("listening on all interfaces");
    expect(stderr).not.toContain(url!);
    expect(stderr).not.toContain(config.password as string);
    expect(stderr).not.toContain(secret);
    if (phase === "migration") {
      // The child's failure must not release the independently held lock.
      const result = await blocker.query("SELECT pg_catalog.pg_advisory_unlock($1) AS released", [MIGRATION_LOCK_KEY]);
      expect(result.rows[0]?.released).toBe(true);
    } else await blocker.query("ROLLBACK");
    locked = false;
    if (phase === "layout") {
      const result = await blocker.query("SELECT count(*)::integer AS registered FROM office_layout_processes");
      expect(result.rows[0]?.registered).toBe(0);
    }
  } finally {
    if (connected && locked) {
      if (phase === "migration") await blocker.query("SELECT pg_catalog.pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {});
      else await blocker.query("ROLLBACK").catch(() => {});
    }
    await blocker.end().catch(() => {});
    await new Promise<void>(resolve => portGuard.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}
describe.skipIf(!url)("actual durable enterprise startup under held PostgreSQL resources", () => {
  it.each(["migration", "identity", "layout"] as const)("refuses held %s startup before listening", async phase => {
    await runEntry(phase);
  }, 45000);
});


// Unlike the resource-lock cases above, these tests prove a durable layout
// registration was created and the failed listener retires only its own token.
function startBindEntry(cwd: string, port: number, syntheticIssuerPort: number) {
  const child = spawn(process.execPath, ["--require", loader, entry], {
    cwd, stdio: ["ignore", "pipe", "pipe"],
    env: {
      OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: url!, AUTO_MIGRATE: "true",
      AUTH_REQUIRED: "true", TRUST_PROXY: "true", JWT_SECRET: secret,
      PORT: String(port), NPC_COUNT: "0", SystemRoot: process.env.SystemRoot,
      OIDC_ENABLED: "true", OIDC_ISSUER: `https://127.0.0.1:${syntheticIssuerPort}/realm`,
      OIDC_CLIENT_ID: "fixture-bind-company", OIDC_CLIENT_SECRET: "fixture-bind-only",
      OIDC_REQUIRED_ASSIGNMENT: "staff", OAUTH_REDIRECT_BASE: "https://office.example.invalid",
    },
  });
  let stdout = "", stderr = "";
  child.stdout?.on("data", bytes => { stdout += String(bytes); });
  child.stderr?.on("data", bytes => { stderr += String(bytes); });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  // An early spawn error is observed even while a readiness poll is in flight.
  void closed.catch(() => {});
  async function wait(ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([closed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("Disposable startup child did not terminate")), ms);
      })]);
    } finally { clearTimeout(timer); }
  }
  return {
    child, wait,
    logs: () => ({ stdout, stderr }),
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      try { await wait(6000); }
      catch {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await wait(3000);
      }
    },
  };
}

async function bindFailure(mode: "occupied" | "unrelated" | "invalid") {
  const config = await verifiedEnterpriseFixture(url!, "startup");
  const db = Database.fromEnv({ OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: url!, AUTO_MIGRATE: "true" })!;
  const inspector = new Client(config);
  inspector.on("error", () => {});
  const root = mkdtempSync(join(tmpdir(), "pixeloffice-durable-bind-"));
  const cwd = join(root, "cwd"); mkdirSync(cwd);
  const guard = createServer(socket => socket.destroy());
  let guardOpen = false;
  let ownSentinel: VersionedLayouts | undefined;
  let failed: ReturnType<typeof startBindEntry> | undefined, retry: ReturnType<typeof startBindEntry> | undefined;
  try {
    await db.migrate();
    const store = new PostgresLayoutStore(db);
    await store.migrate();
    await inspector.connect();
    const tokens = async (): Promise<string[]> =>
      (await inspector.query<{ token: string }>("SELECT token FROM office_layout_processes ORDER BY token")).rows.map(row => row.token);
    // This is the dedicated disposable database only. Never reset unknown rows
    // to arrange a passing test: unexpected records fail the fixture.
    expect(await tokens()).toEqual([]);
    if (mode === "unrelated") {
      const sentinel = new VersionedLayouts(store);
      await sentinel.initialize(buildDefaultBuilding());
      ownSentinel = sentinel;
    }
    const before = await tokens();
    expect(before).toHaveLength(mode === "unrelated" ? 1 : 0);
    await new Promise<void>(resolve => guard.listen(0, "127.0.0.1", resolve));
    guardOpen = true;
    const guardedPort = (guard.address() as AddressInfo).port;
    failed = startBindEntry(cwd, mode === "invalid" ? 65536 : guardedPort, guardedPort);
    expect(await failed.wait(35000)).toEqual({ code: 1, signal: null });
    const { stdout, stderr } = failed.logs();
    expect(stdout).toContain("using PostgreSQL user storage");
    expect(stdout).not.toContain("listening on all interfaces");
    expect(stderr).toContain("Server could not bind its listener; check the configured port.");
    expect(stdout).toContain("clean shutdown complete");
    expect(stderr).not.toContain("incomplete drain");
    for (const value of [url!, config.password as string, secret, "fixture-bind-only"]) {
      expect(stdout + stderr).not.toContain(value);
    }
    expect(guard.listening).toBe(true);
    expect(await tokens()).toEqual(before);
    if (mode === "occupied") {
      await new Promise<void>(resolve => guard.close(() => resolve()));
      guardOpen = false;
      // Retry the exact formerly occupied port against the unchanged DB.
      // A stale registration would now foil sole publication authority.
      retry = startBindEntry(cwd, guardedPort, guardedPort);
      const deadline = Date.now() + 30_000;
      for (;;) {
        if (retry.child.exitCode !== null || retry.child.signalCode !== null) throw Error("Retry child did not start");
        const response = await fetch(`http://127.0.0.1:${guardedPort}/api/ready`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
        if (response?.status === 200) break;
        if (Date.now() >= deadline) throw Error("Retry child did not become ready");
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(await tokens()).toHaveLength(1);
      retry.child.kill("SIGTERM");
      expect(await retry.wait(15000)).toEqual({ code: 0, signal: null });
      expect(await tokens()).toEqual([]);
    }
  } finally {
    await failed?.cleanup();
    await retry?.cleanup();
    if (guardOpen) await new Promise<void>(resolve => guard.close(() => resolve()));
    if (ownSentinel) {
      // Retire only the exact confirmed registration created by this test.
      ownSentinel.stopWrites();
      try { await ownSentinel.releaseProcess(); }
      finally { await inspector.end().catch(() => {}); await db.end(); rmSync(root, { recursive: true, force: true }); }
    } else {
      await inspector.end().catch(() => {});
      await db.end();
      rmSync(root, { recursive: true, force: true });
    }
  }
}

describe.skipIf(!url)("actual durable enterprise listener bind failure", () => {
  it("refuses an occupied port, retires its own registration and successfully retries with sole authority", () => bindFailure("occupied"), 65_000);
  it("preserves an unrelated confirmed process token on occupied-port startup failure", () => bindFailure("unrelated"), 50_000);
  it("retires its own registration after a synchronous invalid listener port exception", () => bindFailure("invalid"), 50_000);
});


describe.skipIf(!url)("actual durable enterprise startup without a Calendar consumer", () => {
  it("company-only durable startup with disabled Calendar never connects to Redis", async () => {
    const config = await verifiedEnterpriseFixture(url!, "startup");
    const db = Database.fromEnv({ OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: url!, AUTO_MIGRATE: "true" })!;
    try {
      await db.migrate();
      await new PostgresLayoutStore(db).migrate();
    } finally { await db.end(); }
    const inspector = new Client(config);
    inspector.on("error", () => {});
    try {
      await inspector.connect();
      const registrations = async () => (await inspector.query<{ n: number }>("SELECT count(*)::int AS n FROM office_layout_processes")).rows[0]?.n;
      // Dedicated disposable test database only; do not erase any unknown rows.
      expect(await registrations()).toBe(0);
      const result = await runWithoutRedis({
        OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: url!, AUTO_MIGRATE: "true",
        AUTH_REQUIRED: "true", TRUST_PROXY: "true", JWT_SECRET: secret,
        OIDC_ENABLED: "true", OIDC_ISSUER: "https://id.example.invalid/realm",
        OIDC_CLIENT_ID: "fixture-company", OIDC_CLIENT_SECRET: "fixture-calendar-disabled",
        OIDC_REQUIRED_ASSIGNMENT: "staff", OAUTH_REDIRECT_BASE: "https://office.example.invalid",
      }, async () => { expect(await registrations()).toBe(1); });
      expect(result.ready).toBe(200);
      expect(result.exit).toEqual({ code: 0, signal: null });
      expect(result.accepted).toBe(0);
      expect(result.bytes).toBe(0);
      expect(result.stdout).toContain("using PostgreSQL user storage");
      expect(result.stdout).toContain("clean shutdown complete");
      expect(result.stderr).not.toContain("redis.grants_fallback");
      for (const value of [url!, config.password as string, secret, "fixture-calendar-disabled"]) {
        expect(result.stdout + result.stderr).not.toContain(value);
      }
      expect(await registrations()).toBe(0);
    } finally { await inspector.end().catch(() => {}); }
  }, 55_000);
});
