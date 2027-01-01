// Assert actual WELCOME and live REST mount behavior, using isolated child
// process environments and a local provider sink that must receive no calls.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, type Room } from "colyseus.js";
import { ROOM_NAME, S2C, type WelcomePayload } from "@pixeloffice/shared";
import { describe, expect, it, vi } from "vitest";
import { JwtService } from "../auth/jwt.service";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const loader = createRequire(import.meta.url).resolve("tsx/cjs");
const key = createHash("sha256").update("public optional integration wire fixture").digest("hex");
const jwt = new JwtService({ secret: key });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const end = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([end, new Promise<void>(resolve => {
    timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 8000);
  })]);
  if (timer) clearTimeout(timer);
}

const calendar = { GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture-only" };
const hr = { GREYTHR_LOGIN_ENABLED: "true", GREYTHR_SUBDOMAIN: "fixture" };
const matrix = [
  ["zero-config", {}, { hrSignIn: false, attendance: false, googleCalendar: false }],
  ["calendar only", calendar, { hrSignIn: false, attendance: false, googleCalendar: true }],
  ["mounted but unconfigured HR login", { GREYTHR_LOGIN_ENABLED: "true" }, { hrSignIn: true, attendance: false, googleCalendar: false }],
  ["HR login and attendance", hr, { hrSignIn: true, attendance: true, googleCalendar: false }],
  ["all mounted", { ...hr, ...calendar }, { hrSignIn: true, attendance: true, googleCalendar: true }],
] as const;

describe("actual server's route capability predicates", () => {
  it.each(matrix)("%s advertises exactly the mounted endpoints", async (_case, env, expected) => {
    const root = mkdtempSync(join(tmpdir(), "pixeloffice-integrations-"));
    const cwd = join(root, "cwd"); mkdirSync(cwd);
    const allocator = createServer();
    await new Promise<void>(resolve => allocator.listen(0, "127.0.0.1", resolve));
    const port = (allocator.address() as AddressInfo).port;
    await new Promise<void>(resolve => allocator.close(() => resolve()));
    let providerCalls = 0;
    const sink = createServer((_req, res) => { providerCalls++; res.statusCode = 503; res.end(); });
    await new Promise<void>(resolve => sink.listen(0, "127.0.0.1", resolve));
    const stub = "http://127.0.0.1:" + (sink.address() as AddressInfo).port;
    const child = spawn(process.execPath, ["--require", loader, entry], {
      cwd, stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, PORT: String(port), NPC_COUNT: "0", JWT_SECRET: key, SystemRoot: process.env.SystemRoot,
        GOOGLE_AUTH_BASE: stub, GOOGLE_TOKEN_BASE: stub, GOOGLE_API_BASE: stub, GREYTHR_CLIENT_URL: stub },
    });
    let output = "";
    child.stdout?.on("data", bytes => { output += String(bytes); });
    child.stderr?.on("data", bytes => { output += String(bytes); });
    const base = "http://127.0.0.1:" + port;
    let room: Room | undefined;
    try {
      for (let i = 0; i < 160 && !output.includes("listening on all interfaces"); i++) {
        if (child.exitCode !== null || child.signalCode !== null) throw Error("Synthetic integration server failed to start");
        await pause(50);
      }
      expect(output).toContain("listening on all interfaces");
      const token = jwt.sign({ sub: "fixture-member", name: "Synthetic", email: "synthetic@example.invalid", role: "member" });
      const options = { name: "Synthetic", department: "Engineering", avatarId: "ruby", ...(expected.hrSignIn ? { token } : {}) };
      // Zero-configuration and calendar-only still permit guest entry.
      room = await new Client("ws://127.0.0.1:" + port).joinOrCreate(ROOM_NAME, options);
      let welcome: WelcomePayload | undefined;
      room.onMessage("*", () => {});
      room.onMessage<WelcomePayload>(S2C.WELCOME, payload => { welcome = payload; });
      await vi.waitFor(() => expect(welcome?.integrations).toEqual(expected), { timeout: 5000 });
      expect(Object.keys(welcome!.integrations!).sort()).toEqual(["attendance", "googleCalendar", "hrSignIn"]);
      const query = "?sessionId=" + encodeURIComponent(room.sessionId);
      // Unauthenticated HR status only exercises the actual route guard,
      // never calls an attendance adapter. Empty login can't call a provider.
      const attendance = await fetch(base + "/api/hr/status" + query);
      expect(attendance.status).toBe(expected.attendance ? 401 : 404);
      const login = await fetch(base + "/api/auth/greythr/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      });
      expect(login.status).toBe(expected.hrSignIn ? (expected.attendance ? 400 : 503) : 404);
      const calendar = await fetch(base + "/api/auth/google/calendar/status" + query, {
        headers: expected.hrSignIn ? { Authorization: "Bearer " + token } : {},
      });
      if (expected.googleCalendar) {
        // The capability asserts route existence, never a permission. Do not
        // freeze today's grant authorization behavior into this mount test.
        expect([200, 401, 403]).toContain(calendar.status);
        if (calendar.status === 200) expect(await calendar.json()).toEqual({ connected: false });
      } else expect(calendar.status).toBe(404);
      expect(providerCalls).toBe(0);
    } finally {
      if (room) await room.leave().catch(() => {});
      await stop(child);
      sink.closeAllConnections();
      await new Promise<void>(resolve => sink.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});
