// Real production entry against an explicitly dedicated disposable PostgreSQL
// database. Hold only the fixture's exact migration lock/table; no shared
// services, credentials, real people, external providers, or production data.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
import { ENTERPRISE_STATIC_CLIENT_ERROR } from "../http/static-client";
import { getBrowserEntry, relocatedStaticFixture, type RelocatedStaticChild } from "./static-client.fixture";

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


// Actual local artifact removed while a real startup waits on the dedicated
// PostgreSQL migration lock. Unlike the early preflight cases this process has
// initialized durable storage by the time its final static mount fails.
function staticEnterpriseEnv(port: number, issuerPort: number, serve: string, marker: string): NodeJS.ProcessEnv {
  return {
    OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: url!, AUTO_MIGRATE: "true",
    AUTH_REQUIRED: "true", TRUST_PROXY: "true", JWT_SECRET: secret, SERVE_CLIENT: serve,
    OFFICE_ADMISSION_GATE_FILE: marker,
    PORT: String(port), OIDC_ENABLED: "true", OIDC_ISSUER: `https://127.0.0.1:${issuerPort}/realm`,
    OIDC_CLIENT_ID: "fixture-static-company", OIDC_CLIENT_SECRET: "fixture-static-entry-only",
    OIDC_REQUIRED_ASSIGNMENT: "staff", OAUTH_REDIRECT_BASE: "https://office.example.invalid",
  };
}

async function closeStaticGuard(server: ReturnType<typeof createServer>) {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

describe.skipIf(!url)("actual durable enterprise requested static entry", () => {
  it("refuses a static entry removed during held migration, retires only its own registration before any bind", async () => {
    const config = await verifiedEnterpriseFixture(url!, "startup");
    const db = Database.fromEnv({ OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: url!, AUTO_MIGRATE: "true" })!;
    const inspector = new Client(config);
    inspector.on("error", () => {});
    const fixture = relocatedStaticFixture();
    let peers = 0;
    const guard = createServer(socket => { peers++; socket.destroy(); });
    let lockHeld = false;
    let ownSentinel: VersionedLayouts | undefined, running: RelocatedStaticChild | undefined;
    try {
      await db.migrate();
      const store = new PostgresLayoutStore(db);
      await store.migrate();
      await inspector.connect();
      const tokens = async () => (await inspector.query<{ token: string }>(
        "SELECT token FROM office_layout_processes ORDER BY token")).rows.map(row => row.token);
      expect(await tokens()).toEqual([]);
      const sentinel = new VersionedLayouts(store);
      await sentinel.initialize(buildDefaultBuilding());
      ownSentinel = sentinel;
      const before = await tokens();
      expect(before).toHaveLength(1);
      // Only the held application's actual release can delete a registration
      // before the independent sentinel is intentionally retired in finally.
      // PostgreSQL statistics supply an independent actual DELETE receipt.
      const deletes = async () => {
        await inspector.query("SELECT pg_stat_clear_snapshot()");
        const receipt = await inspector.query<{ n: number }>(
          "SELECT n_tup_del::int AS n FROM pg_stat_user_tables WHERE schemaname=current_user AND relname='office_layout_processes'");
        expect(receipt.rows).toHaveLength(1);
        return receipt.rows[0]!.n;
      };
      const beforeDeletes = await deletes();
      writeFileSync(fixture.index, "<!doctype html><p>Owned startup fixture entry</p>");
      const marker = join(fixture.root, "admission");
      writeFileSync(marker, "open\n");
      await inspector.query("SELECT pg_catalog.pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      lockHeld = true;
      await new Promise<void>((resolve, reject) => guard.listen(0, "127.0.0.1", resolve).once("error", reject));
      const port = (guard.address() as AddressInfo).port;
      running = fixture.start("app", staticEnterpriseEnv(port, port, "true", marker));
      // A real ungranted advisory lock proves the actual child passed the
      // initial filesystem preflight and reached database initialization.
      const until = Date.now() + 25_000;
      for (;;) {
        if (running.child.exitCode !== null || running.child.signalCode !== null) throw Error("Startup exited before held migration");
        const blocked = await inspector.query<{ n: number }>(`
          SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
          WHERE a.datname=current_database() AND a.usename=current_user
            AND l.locktype='advisory' AND l.classid=0 AND l.objid=$1::oid
            AND l.objsubid=1 AND NOT l.granted AND l.pid<>pg_backend_pid()`, [MIGRATION_LOCK_KEY]);
        if (blocked.rows[0]?.n === 1) break;
        if (Date.now() >= until) throw Error("Never observed the actual held fixture migration");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(await tokens()).toEqual(before);
      rmSync(fixture.index);
      expect((await inspector.query<{ released: boolean }>(
        "SELECT pg_catalog.pg_advisory_unlock($1) AS released", [MIGRATION_LOCK_KEY])).rows[0]?.released).toBe(true);
      lockHeld = false;
      expect(await running.wait(35_000)).toEqual({ code: 1, signal: null });
      const { stdout, stderr } = running.logs();
      expect(stdout).toContain("using PostgreSQL user storage");
      expect(stderr).toContain(ENTERPRISE_STATIC_CLIENT_ERROR);
      expect(stdout).not.toContain("[static-client] serving client build");
      expect(stdout).not.toContain("listening on all interfaces");
      expect(stderr).not.toContain("Server could not bind its listener");
      expect(stdout).toContain("clean shutdown complete");
      expect(stderr).not.toContain("incomplete drain");
      expect(guard.listening).toBe(true);
      expect(peers).toBe(0);
      expect(await tokens()).toEqual(before);
      const statsDeadline = Date.now() + 5_000;
      let afterDeletes = await deletes();
      while (afterDeletes === beforeDeletes && Date.now() < statsDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
        afterDeletes = await deletes();
      }
      expect(afterDeletes).toBe(beforeDeletes + 1);
      for (const value of [fixture.root, url!, config.password as string, secret, "fixture-static-entry-only"]) {
        expect(stdout + stderr).not.toContain(value);
      }
    } finally {
      try {
        if (lockHeld) await inspector.query("SELECT pg_catalog.pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {});
        await running?.cleanup();
        if (ownSentinel) {
          ownSentinel.stopWrites();
          await ownSentinel.releaseProcess();
        }
      } finally {
        await closeStaticGuard(guard);
        await inspector.end().catch(() => {});
        await db.end();
        fixture.remove();
      }
    }
  }, 75_000);

  it("serves the exact readable static entry and preserves API routing and explicit API-only startup", async () => {
    const config = await verifiedEnterpriseFixture(url!, "startup");
    const inspector = new Client(config);
    inspector.on("error", () => {});
    const fixture = relocatedStaticFixture();
    const html = "<!doctype html><title>Owned static fixture</title><p>Example entry only</p>";
    let peers = 0, running: RelocatedStaticChild | undefined;
    const issuer = createServer(socket => { peers++; socket.destroy(); });
    try {
      await inspector.connect();
      const registrations = async () => (await inspector.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM office_layout_processes")).rows[0]?.n;
      expect(await registrations()).toBe(0);
      await new Promise<void>((resolve, reject) => issuer.listen(0, "127.0.0.1", resolve).once("error", reject));
      const issuerPort = (issuer.address() as AddressInfo).port;
      const marker = join(fixture.root, "admission");
      writeFileSync(marker, "open\n");
      for (const serve of ["true", "false"]) {
        if (serve === "true") {
          writeFileSync(fixture.index, html);
          writeFileSync(join(fixture.distDir, "fixture.js"), "/* synthetic static asset */");
        } else rmSync(fixture.index);
        const guard = createServer();
        await new Promise<void>((resolve, reject) => guard.listen(0, "127.0.0.1", resolve).once("error", reject));
        const port = (guard.address() as AddressInfo).port;
        await closeStaticGuard(guard);
        running = fixture.start("app", staticEnterpriseEnv(port, issuerPort, serve, marker));
        const base = `http://127.0.0.1:${port}`;
        const deadline = Date.now() + 30_000;
        for (;;) {
          if (running.child.exitCode !== null || running.child.signalCode !== null) throw Error("Static control exited before ready");
          if (running.logs().stdout.includes(`listening on all interfaces, port ${port} `)) {
            const response = await fetch(base + "/api/ready", { signal: AbortSignal.timeout(1500) }).catch(() => null);
            if (response?.status === 200) {
              expect(await response.json()).toEqual({ ready: true });
              break;
            }
          }
          if (Date.now() >= deadline) throw Error("Static control did not become ready");
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        expect(await registrations()).toBe(1);
        // Exercise the actual server wiring with the operator permit closed.
        // Only the mounted, readable enterprise client can render the document.
        rmSync(marker);
        const denied = await getBrowserEntry(base);
        expect(denied.status).toBe(503);
        if (serve === "true") {
          expect(denied.type).toBe("text/html; charset=utf-8");
          expect(denied.body).toContain('<a href="/app">Try again</a>');
        } else {
          expect(denied.type).toBe("application/json");
          expect(JSON.parse(denied.body).code).toBe("office_maintenance");
        }
        expect((await fetch(base + "/api/ready")).status).toBe(200);
        expect((await fetch(base + "/api/auth/config")).status).toBe(503);
        writeFileSync(marker, "open\n");
        expect((await fetch(base + "/api/auth/config")).status).toBe(200);
        const api = await fetch(base + "/api/no-such-route");
        expect(api.status).toBe(404);
        expect(await api.json()).toEqual({ error: "Not found" });
        const app = await fetch(base + "/app");
        if (serve === "true") {
          expect(app.status).toBe(200);
          expect(await app.text()).toBe(html);
          expect(await (await fetch(base + "/")).text()).toBe(html);
          expect(await (await fetch(base + "/fixture.js")).text()).toBe("/* synthetic static asset */");
          expect((await fetch(base + "/app", { method: "POST" })).status).toBe(404);
          expect(running.logs().stdout).toContain("[static-client] serving client build");
        } else {
          expect(app.status).toBe(404);
          expect(running.logs().stdout).not.toContain("[static-client] serving client build");
        }
        running.child.kill("SIGTERM");
        expect(await running.wait(12_000)).toEqual({ code: 0, signal: null });
        expect(await registrations()).toBe(0);
      }
      expect(peers).toBe(0);
    } finally {
      try { await running?.cleanup(); }
      finally {
        await closeStaticGuard(issuer);
        await inspector.end().catch(() => {});
        fixture.remove();
      }
    }
  }, 100_000);
});
