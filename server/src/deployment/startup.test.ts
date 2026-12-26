import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const loader = createRequire(import.meta.url).resolve("tsx/cjs");

describe("actual server admission preflight", () => {
  it("actual zero-config entry fails nonzero on an occupied listener port", async () => {
    const root = mkdtempSync(join(tmpdir(), "pixeloffice-bind-demo-"));
    const cwd = join(root, "cwd"); mkdirSync(cwd);
    const guard = createServer(socket => socket.destroy());
    await new Promise<void>(resolve => guard.listen(0, "127.0.0.1", resolve));
    const port = (guard.address() as AddressInfo).port;
    try {
      const child = spawn(process.execPath, ["--require", loader, entry], {
        cwd, env: { PORT: String(port), NPC_COUNT: "0", SystemRoot: process.env.SystemRoot },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout?.on("data", chunk => { stdout += String(chunk); });
      child.stderr?.on("data", chunk => { stderr += String(chunk); });
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); reject(Error("Failed bind did not terminate")); }, 15000);
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
      });
      expect(exit).toEqual({ code: 1, signal: null });
      expect(stderr).toContain("Server could not bind its listener; check the configured port.");
      expect(stdout).not.toContain("listening on all interfaces");
      expect(stdout).toContain("clean shutdown complete");
      expect(guard.listening).toBe(true);
    } finally {
      await new Promise<void>(resolve => guard.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it.each([
    [{ OFFICE_DEPLOYMENT_PROFILE: "enterprise" }, "Enterprise mode requires authenticated entry"],
    [{ OFFICE_DEPLOYMENT_PROFILE: "fixture-private-profile" }, "OFFICE_DEPLOYMENT_PROFILE must be demo or enterprise"],
    [{
      OFFICE_DEPLOYMENT_PROFILE: "enterprise", AUTH_REQUIRED: "true", TRUST_PROXY: "true",
      JWT_SECRET: createHash("sha256").update("pixeloffice public database preflight fixture").digest("hex"),
      DATABASE_URL: "postgresql://fixture:private-test-password@db.example.invalid/office?sslmode=no-verify",
    }, "Enterprise PostgreSQL requires verified TLS"],
    [{
      OFFICE_DEPLOYMENT_PROFILE: "enterprise", AUTH_REQUIRED: "true", TRUST_PROXY: "true",
      JWT_SECRET: createHash("sha256").update("pixeloffice public native driver fixture").digest("hex"),
      DATABASE_URL: "postgresql://fixture:private-test-password@db.example.invalid/office",
      NODE_PG_FORCE_NATIVE: "0",
    }, "forced native driver"],
  ])("refuses invalid profiles before binding a listener", (env, diagnostic) => {
    const root = mkdtempSync(join(tmpdir(), "pixeloffice-preflight-"));
    const cwd = join(root, "cwd");
    mkdirSync(cwd);
    try {
      // Don't inherit database/provider URLs or load the project's real .env.
      // Both directories the environment loader checks are fixture-owned.
      const child = spawnSync(process.execPath, ["--require", loader, entry], {
        cwd, encoding: "utf8", timeout: 18_000,
        env: { ...env, NPC_COUNT: "0", SystemRoot: process.env.SystemRoot },
      });
      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).toBe(1);
      expect(child.stderr).toContain(diagnostic);
      expect(child.stderr).not.toContain("fixture-private-profile");
      expect(child.stderr).not.toContain("private-test-password");
      expect(child.stderr).not.toContain("Cannot find module 'pg-native'");
      expect(child.stdout).not.toContain("listening on all interfaces");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(["partial", "complete"] as const)("refuses actual enterprise startup with %s managed media before any connection", async mode => {
    const root = mkdtempSync(join(tmpdir(), "pixeloffice-media-preflight-"));
    const cwd = join(root, "cwd"); mkdirSync(cwd);
    let peers = 0;
    const stub = createServer(socket => { peers++; socket.destroy(); });
    await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
    const port = (stub.address() as AddressInfo).port;
    const db = `postgresql://fixture:fixture-db-password@127.0.0.1:${port}/office?sslmode=disable`;
    const media = mode === "partial" ? { LIVEKIT_API_KEY: " " } : {
      LIVEKIT_URL: `wss://127.0.0.1:${port}`, LIVEKIT_API_KEY: "fixture-media-key", LIVEKIT_API_SECRET: "fixture-media-secret",
    };
    const key = createHash("sha256").update("pixeloffice public managed media preflight test").digest("hex");
    try {
      const child = spawn(process.execPath, ["--require", loader, entry], {
        cwd, stdio: ["ignore", "pipe", "pipe"],
        env: {
          OFFICE_DEPLOYMENT_PROFILE: "enterprise", AUTH_REQUIRED: "true", TRUST_PROXY: "true",
          JWT_SECRET: key, DATABASE_URL: db, PORT: String(port), NPC_COUNT: "0",
          OIDC_ENABLED: "true", OIDC_ISSUER: `https://127.0.0.1:${port}/realm`, OIDC_CLIENT_ID: "fixture",
          OIDC_CLIENT_SECRET: "fixture-oidc-secret", OIDC_REQUIRED_ASSIGNMENT: "staff",
          OAUTH_REDIRECT_BASE: "https://office.example.invalid",
          ...media, SystemRoot: process.env.SystemRoot,
        },
      });
      let stdout = "", stderr = "";
      child.stdout?.on("data", chunk => { stdout += chunk.toString(); });
      child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const time = setTimeout(() => { child.kill("SIGKILL"); reject(Error("Media preflight did not exit")); }, 15000);
        child.once("error", error => { clearTimeout(time); reject(error); });
        child.once("close", (code, signal) => { clearTimeout(time); resolve({ code, signal }); });
      });
      expect(exit).toEqual({ code: 1, signal: null });
      expect(peers).toBe(0); // DB, issuer and media addresses are this local stub.
      expect(stderr).toContain("Enterprise mode does not support configured managed media");
      expect(stdout).not.toContain("listening on all interfaces");
      for (const value of [key, db, "fixture-db-password", "fixture-oidc-secret", "fixture-media-key", "fixture-media-secret", `wss://127.0.0.1:${port}`]) {
        expect(stdout + stderr).not.toContain(value);
      }
    } finally {
      await new Promise<void>(resolve => stub.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it.each(["id-only", "secret-only", "whitespace", "complete"] as const)(
    "refuses actual company-only enterprise startup with %s legacy Calendar configuration before any connection", async mode => {
      const root = mkdtempSync(join(tmpdir(), "pixeloffice-calendar-preflight-"));
      const cwd = join(root, "cwd"); mkdirSync(cwd);
      let peers = 0;
      const stub = createServer(socket => { peers++; socket.destroy(); });
      await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
      const port = (stub.address() as AddressInfo).port;
      const db = `postgresql://fixture:fixture-calendar-db-password@127.0.0.1:${port}/office?sslmode=disable`;
      const redis = `redis://127.0.0.1:${port}`;
      const google = `http://127.0.0.1:${port}`;
      const legacy = mode === "id-only" ? { GOOGLE_CLIENT_ID: "fixture-calendar-client-id" }
        : mode === "secret-only" ? { GOOGLE_CLIENT_SECRET: "fixture-calendar-secret" }
        : mode === "whitespace" ? { GOOGLE_CLIENT_SECRET: " " }
        : { GOOGLE_CLIENT_ID: "fixture-calendar-client-id", GOOGLE_CLIENT_SECRET: "fixture-calendar-secret" };
      const key = createHash("sha256").update("pixeloffice public legacy Calendar preflight test").digest("hex");
      try {
        // Explicit fixture environment only: every possible connector target
        // is this disposable loopback listener, no actual provider/DB.
        const child = spawn(process.execPath, ["--require", loader, entry], {
          cwd, stdio: ["ignore", "pipe", "pipe"],
          env: {
            OFFICE_DEPLOYMENT_PROFILE: "enterprise", AUTH_REQUIRED: "true", TRUST_PROXY: "true",
            JWT_SECRET: key, DATABASE_URL: db, REDIS_URL: redis, PORT: String(port), NPC_COUNT: "0",
            OIDC_ENABLED: "true", OIDC_ISSUER: `https://127.0.0.1:${port}/realm`, OIDC_CLIENT_ID: "fixture-company-id",
            OIDC_CLIENT_SECRET: "fixture-company-calendar-independent", OIDC_REQUIRED_ASSIGNMENT: "staff",
            OAUTH_REDIRECT_BASE: "https://office.example.invalid",
            GOOGLE_AUTH_BASE: google, GOOGLE_TOKEN_BASE: google, GOOGLE_API_BASE: google,
            ...legacy, SystemRoot: process.env.SystemRoot,
          },
        });
        let stdout = "", stderr = "";
        child.stdout?.on("data", chunk => { stdout += chunk.toString(); });
        child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
          const time = setTimeout(() => { child.kill("SIGKILL"); reject(Error("Calendar preflight did not exit")); }, 15000);
          child.once("error", error => { clearTimeout(time); reject(error); });
          child.once("close", (code, signal) => { clearTimeout(time); resolve({ code, signal }); });
        });
        expect(exit).toEqual({ code: 1, signal: null });
        expect(peers).toBe(0);
        expect(stderr).toContain("Enterprise mode does not support configured legacy Google Calendar");
        expect(stderr).not.toContain("Enterprise mode currently supports only assignment/subject-bound company sign-in");
        expect(stdout).not.toContain("listening on all interfaces");
        for (const value of [key, db, redis, google, "fixture-calendar-db-password", "fixture-company-calendar-independent",
          "fixture-calendar-client-id", "fixture-calendar-secret", "fixture-company-id"]) {
          expect(stdout + stderr).not.toContain(value);
        }
      } finally {
        await new Promise<void>(resolve => stub.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    }, 20000);

  it("the actual enterprise entry exits without a listener if verified database TLS is unavailable", async () => {
    const root = mkdtempSync(join(tmpdir(), "pixeloffice-db-failed-"));
    const cwd = join(root, "cwd"); mkdirSync(cwd);
    const connections = new Set<Socket>();
    let tlsRequests = 0;
    const stub = createServer(socket => {
      connections.add(socket);
      socket.on("error", () => {});
      socket.once("data", packet => {
        if (packet.length === 8 && packet.readInt32BE(4) === 80877103) tlsRequests++;
        socket.end("N"); // Only a synthetic local PostgreSQL SSLRequest rejection.
      });
    });
    await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
    const port = (stub.address() as AddressInfo).port;
    try {
      const child = spawn(process.execPath, ["--require", loader, entry], {
        cwd, stdio: ["ignore", "pipe", "pipe"],
        env: {
          OFFICE_DEPLOYMENT_PROFILE: "enterprise", AUTH_REQUIRED: "true", TRUST_PROXY: "true",
          JWT_SECRET: createHash("sha256").update("pixeloffice public database outage fixture").digest("hex"),
          DATABASE_URL: `postgresql://fixture:private-test-password@127.0.0.1:${port}/office?sslmode=verify-full`,
          PORT: String(port), NPC_COUNT: "0", SystemRoot: process.env.SystemRoot,
        },
      });
      let stdout = "", stderr = "";
      child.stdout?.on("data", chunk => { stdout += chunk.toString(); });
      child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const time = setTimeout(() => { child.kill("SIGKILL"); reject(Error("Enterprise startup did not exit")); }, 15000);
        child.once("error", err => { clearTimeout(time); reject(err); });
        child.once("close", (code, signal) => { clearTimeout(time); resolve({ code, signal }); });
      });
      expect(exit).toEqual({ code: 1, signal: null });
      expect(tlsRequests).toBe(1);
      expect(stderr).toContain("Enterprise PostgreSQL is unavailable");
      expect(stderr).not.toContain("private-test-password");
      expect(stdout).not.toContain("listening on all interfaces");
    } finally {
      connections.forEach(socket => socket.destroy());
      await new Promise<void>(resolve => stub.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(["close", "stall"] as const)("refuses enterprise startup if a checked-out migration connection %ss after health succeeds", async phase => {
    const root = mkdtempSync(join(tmpdir(), "pixeloffice-db-migration-"));
    const cwd = join(root, "cwd"); mkdirSync(cwd);
    const connections = new Set<Socket>();
    let health = 0, migration = 0;
    const message = (type: string, body: Buffer) => {
      const h = Buffer.alloc(5); h.write(type); h.writeInt32BE(body.length + 4, 1);
      return Buffer.concat([h, body]);
    };
    const ready = message("Z", Buffer.from("I"));
    const stub = createServer(socket => {
      connections.add(socket);
      socket.on("error", () => {});
      let state = "startup";
      socket.on("data", packet => {
        if (state === "startup") {
          if (packet.length < 8 || packet.readInt32BE(4) !== 196608) { socket.destroy(); return; }
          state = "health";
          socket.write(Buffer.concat([message("R", Buffer.alloc(4)), ready]));
        } else if (state === "health") {
          if (packet[0] !== 0x51 || !packet.toString().includes("SELECT 1")) { socket.destroy(); return; }
          health++; state = "migration";
          socket.write(Buffer.concat([message("C", Buffer.from("SELECT 1\0")), ready]));
        } else if (state === "migration") {
          migration++; state = "held";
          if (phase === "close") socket.destroy();
          // For stall, never reply to the extended migration query. Actual
          // enterprise client response timeout must abandon the exact connection.
        }
      });
    });
    await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
    const port = (stub.address() as AddressInfo).port;
    try {
      const child = spawn(process.execPath, ["--require", loader, entry], {
        cwd, stdio: ["ignore", "pipe", "pipe"],
        env: {
          OFFICE_DEPLOYMENT_PROFILE: "enterprise", AUTH_REQUIRED: "true", TRUST_PROXY: "true",
          JWT_SECRET: createHash("sha256").update("pixeloffice public migration failure fixture").digest("hex"),
          DATABASE_URL: `postgresql://fixture:private-test-password@127.0.0.1:${port}/office?sslmode=disable`,
          PORT: String(port), NPC_COUNT: "0", SystemRoot: process.env.SystemRoot,
        },
      });
      let stdout = "", stderr = "";
      child.stdout?.on("data", chunk => { stdout += chunk.toString(); });
      child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const time = setTimeout(() => { child.kill("SIGKILL"); reject(Error("Held enterprise migration did not exit")); }, 30000);
        child.once("error", err => { clearTimeout(time); reject(err); });
        child.once("close", (code, signal) => { clearTimeout(time); resolve({ code, signal }); });
      });
      expect(exit).toEqual({ code: 1, signal: null });
      expect(health).toBe(1);
      expect(migration).toBe(1);
      expect(stderr).toContain("Enterprise user schema bootstrap failed");
      expect(stderr).not.toContain("private-test-password");
      expect(stderr).not.toContain("Unhandled 'error' event");
      expect(stdout).not.toContain("listening on all interfaces");
    } finally {
      connections.forEach(socket => socket.destroy());
      await new Promise<void>(resolve => stub.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 35000);
});
