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
import { describe, expect, it } from "vitest";
import { Database, MIGRATION_LOCK_KEY } from "../persistence/database";
import { PostgresLayoutStore } from "../maps/postgres-layout-store";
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
