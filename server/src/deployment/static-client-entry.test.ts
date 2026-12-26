// Actual standalone and server entrypoints from relocated source, with every
// possible external target replaced by an owned loopback TCP sentinel.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ENTERPRISE_STATIC_CLIENT_ERROR } from "../http/static-client";
import { getBrowserEntry, relocatedStaticFixture, type RelocatedStaticChild } from "./static-client.fixture";

type EntryKind = "missing" | "directory" | "empty" | "unreadable" | "fifo" | "readable";
const secret = createHash("sha256").update("pixeloffice relocated static entry fixture only").digest("hex");
function createEntry(index: string, kind: EntryKind) {
  if (kind === "directory") mkdirSync(index);
  else if (kind === "fifo") execFileSync("mkfifo", [index]);
  else if (kind !== "missing") {
    writeFileSync(index, kind === "empty" ? "" : "<!doctype html><p>Local fixture entry</p>");
    if (kind === "unreadable") chmodSync(index, 0);
  }
}

async function close(server: ReturnType<typeof createServer>) {
  await new Promise<void>(resolve => server.close(() => resolve()));
}
async function reservePort() {
  const guard = createServer();
  await new Promise<void>((resolve, reject) => guard.listen(0, "127.0.0.1", resolve).once("error", reject));
  const port = (guard.address() as AddressInfo).port;
  await close(guard);
  return port;
}

async function testPreflight(kind: EntryKind, serve: string, expected: boolean) {
  const fixture = relocatedStaticFixture();
  let peers = 0;
  const sentinel = createServer(socket => { peers++; socket.destroy(); });
  let running: RelocatedStaticChild | undefined;
  try {
    createEntry(fixture.index, kind);
    const marker = join(fixture.root, "admission");
    writeFileSync(marker, "open\n");
    await new Promise<void>((resolve, reject) => sentinel.listen(0, "127.0.0.1", resolve).once("error", reject));
    const port = (sentinel.address() as AddressInfo).port;
    const db = `postgresql://fixture:fixture-static-private@127.0.0.1:${port}/office?sslmode=disable`;
    const env = {
      OFFICE_DEPLOYMENT_PROFILE: "enterprise", OFFICE_ADMISSION_GATE_FILE: marker,
      SERVE_CLIENT: serve, AUTH_REQUIRED: "true", TRUST_PROXY: "true",
      JWT_SECRET: secret, DATABASE_URL: db, PORT: String(port),
      OIDC_ENABLED: "true", OIDC_ISSUER: `https://127.0.0.1:${port}/realm`,
      OIDC_CLIENT_ID: "fixture-static-company", OIDC_CLIENT_SECRET: "fixture-static-signin",
      OIDC_REQUIRED_ASSIGNMENT: "staff", OAUTH_REDIRECT_BASE: "https://office.example.invalid",
    };
    // Actual release preflight never initializes DB or starts a listener.
    running = fixture.start("preflight", env);
    expect(await running.wait(15_000)).toEqual({ code: expected ? 0 : 1, signal: null });
    const log = running.logs();
    if (expected) expect(log.stdout).toContain("PIXEL_OFFICE_ADMISSION_GATE_V1");
    else {
      expect(log.stdout).not.toContain("PIXEL_OFFICE_ADMISSION_GATE_V1");
      expect(log.stderr).toContain(ENTERPRISE_STATIC_CLIENT_ERROR);
      // The actual server must fail on the same artifact before storage.
      running = fixture.start("app", env);
      expect(await running.wait(15_000)).toEqual({ code: 1, signal: null });
      expect(running.logs().stderr).toContain(ENTERPRISE_STATIC_CLIENT_ERROR);
      expect(running.logs().stdout).not.toContain("listening on all interfaces");
    }
    for (const value of [fixture.root, fixture.index, secret, db, "fixture-static-private", "fixture-static-signin"]) {
      expect(log.stdout + log.stderr + running.logs().stdout + running.logs().stderr).not.toContain(value);
    }
    expect(peers).toBe(0);
    expect(sentinel.listening).toBe(true);
  } finally {
    try { await running?.cleanup(); }
    finally { await close(sentinel); fixture.remove(); }
  }
}

describe("actual requested enterprise static entry preflight", () => {
  it.each([["missing", "true"], ["directory", "  YES  "], ["empty", "1"]] as const)(
    "refuses %s static entry with SERVE_CLIENT=%s before any connection",
    (kind, serve) => testPreflight(kind, serve, false), 40_000,
  );
  // POSIX root privileges can legitimately read mode 000, so require the
  // actual nonprivileged OS permission behavior on hosted Linux/local user.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a nonroot unreadable regular static entry before any connection",
    () => testPreflight("unreadable", "true", false), 40_000,
  );
  it.skipIf(process.platform === "win32")(
    "refuses a FIFO without blocking startup or reaching storage",
    () => testPreflight("fifo", "true", false), 40_000,
  );
  it("issues local configuration receipt for a readable requested entry", () => testPreflight("readable", "true", true), 20_000);
  it.each(["", "false", "not-enabled"])("preserves explicit API-only preflight (%s)", serve =>
    testPreflight("missing", serve, true), 20_000);
});

async function waitForReady(running: RelocatedStaticChild, port: number) {
  const deadline = Date.now() + 20_000;
  const base = `http://127.0.0.1:${port}`;
  for (;;) {
    if (running.child.exitCode !== null || running.child.signalCode !== null) throw Error("Fixture exited before ready");
    if (running.logs().stdout.includes(`listening on all interfaces, port ${port} `)) {
      const response = await fetch(base + "/api/ready", { signal: AbortSignal.timeout(1500) }).catch(() => null);
      if (response?.status === 200) break;
    }
    if (Date.now() >= deadline) throw Error("Fixture did not become ready");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return base;
}

describe("actual demo and legacy requested static compatibility", () => {
  it.each([undefined, "demo"])("keeps a stray marker refusal as JSON with a mounted %s client", async profile => {
    const fixture = relocatedStaticFixture();
    let running: RelocatedStaticChild | undefined;
    try {
      createEntry(fixture.index, "readable");
      const port = await reservePort();
      running = fixture.start("app", {
        OFFICE_DEPLOYMENT_PROFILE: profile, OFFICE_ADMISSION_GATE_FILE: join(fixture.root, "admission"),
        SERVE_CLIENT: "true", PORT: String(port),
      });
      const base = await waitForReady(running, port);
      expect(running.logs().stdout).toContain("[static-client] serving client build");
      const denied = await getBrowserEntry(base);
      expect(denied.status).toBe(503);
      expect(denied.type).toBe("application/json");
      expect(JSON.parse(denied.body).code).toBe("office_maintenance");
    } finally {
      try { await running?.cleanup(); }
      finally { fixture.remove(); }
    }
  }, 40_000);

  it.each([undefined, "demo"])("still listens with absent requested build in %s profile", async profile => {
    const fixture = relocatedStaticFixture();
    let running: RelocatedStaticChild | undefined;
    try {
      const port = await reservePort();
      running = fixture.start("app", { OFFICE_DEPLOYMENT_PROFILE: profile, SERVE_CLIENT: "true", PORT: String(port) });
      const base = await waitForReady(running, port);
      expect(running.logs().stderr).toContain("[static-client] build missing");
      expect((await fetch(base + "/app")).status).toBe(404);
      expect((await fetch(base + "/api/nonexistent")).status).toBe(404);
      running.child.kill("SIGTERM");
      expect(await running.wait(12_000)).toEqual({ code: 0, signal: null });
    } finally {
      try { await running?.cleanup(); }
      finally { fixture.remove(); }
    }
  }, 40_000);
});
