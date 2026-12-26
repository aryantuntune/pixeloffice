// Actual application entry using a separate verified disposable CI PostgreSQL
// database/role. A loopback proxy cuts and stalls real already-open pool
// connections; no production URL, external provider, or real user is contacted.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { ROOM_NAME } from "@pixeloffice/shared";
import { expect, it } from "vitest";
import { verifiedEnterpriseFixture } from "./enterprise-postgres.fixture";

const fixtureUrl = process.env.TEST_ENTERPRISE_RUNTIME_DATABASE_URL;
const loader = createRequire(import.meta.url).resolve("tsx/cjs");
const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const secret = createHash("sha256").update("public isolated runtime readiness fixture").digest("hex");
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface Pair { frontend: Socket; backend?: Socket }
/** Only accepts verified literal-local backend address. No credentials or
 * bytes are logged, and any stream with withheld replies is destroyed rather
 * than potentially replaying a truncated PostgreSQL protocol on recovery. */
async function proxyFor(host: string, port: number) {
  if (!["127.0.0.1", "::1"].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw Error("Unsafe fixture proxy target");
  let mode: "forward" | "drop" | "stall" = "forward";
  const pairs = new Set<Pair>();
  const stalled = new Set<Pair>();
  let accepted = 0, forwarded = 0, stalledExistingReplies = 0;
  const remove = (pair: Pair) => {
    pairs.delete(pair); stalled.delete(pair);
    pair.frontend.destroy(); pair.backend?.destroy();
  };
  const server = createServer(frontend => {
    accepted++;
    frontend.on("error", () => {});
    if (mode === "drop") { frontend.destroy(); return; }
    const pair: Pair = { frontend };pairs.add(pair);
    const backend = connect({ host, port });pair.backend = backend;
    frontend.on("error", () => remove(pair)); frontend.once("close", () => remove(pair));
    backend.on("error", () => remove(pair)); backend.once("close", () => remove(pair));
    frontend.on("data", data => {
      if (!backend.destroyed) backend.write(data);
    });
    backend.on("data", data => {
      if (mode === "forward" && !frontend.destroyed) {
        forwarded += data.length; frontend.write(data);
      } else if (mode === "stall" && stalled.has(pair)) {
        // Count actual backend bytes withheld on a previously pooled stream.
        stalledExistingReplies += data.length;
      }
    });
  });
  await new Promise<void>((resolve,reject) => { server.once("error",reject);server.listen(0,"127.0.0.1",resolve); });
  return {
    port: (server.address() as AddressInfo).port,
    stats: () => ({ active:pairs.size, accepted, forwarded, stalledExistingReplies }),
    cut() {
      mode="drop";
      const count=pairs.size;
      for (const pair of [...pairs]) remove(pair);
      return count;
    },
    stallExisting() {
      mode="stall";
      for (const pair of pairs) stalled.add(pair);
      return stalled.size;
    },
    restore() {
      // A wire response was deliberately withheld; never reuse that stream.
      if (mode!=="forward") for (const pair of [...pairs]) remove(pair);
      mode="forward";
    },
    async close() {
      for (const pair of [...pairs]) remove(pair);
      await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve,reject) => { server.once("error",reject);server.listen(0,"127.0.0.1",resolve); });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  child.kill("SIGTERM");
  await Promise.race([exited, new Promise<void>(resolve => {
    timer=setTimeout(() => { child.kill("SIGKILL");resolve(); }, 9_000);
  })]);
  if(timer) clearTimeout(timer);
  if(child.exitCode===null && child.signalCode===null) await Promise.race([exited,delay(2000)]);
}
async function waitReady(base: string, expected: number, child: ChildProcess, deadlineMs=20_000) {
  const deadline=performance.now()+deadlineMs;
  for (;;) {
    if(child.exitCode!==null || child.signalCode!==null) throw Error("Isolated runtime child exited");
    const response = await fetch(base+"/api/ready",{signal:AbortSignal.timeout(1500)}).catch(()=>null);
    if(response?.status===expected) {
      expect(await response.json()).toEqual({ready:expected===200});
      return;
    }
    await response?.body?.cancel().catch(()=>{});
    if(performance.now()>=deadline) throw Error("Isolated readiness did not reach expected status "+expected);
    await delay(100);
  }
}
async function rawUpgrade(port: number): Promise<string> {
  return new Promise((resolve,reject)=>{
    const socket=connect(port,"127.0.0.1");
    socket.setTimeout(3000,()=>{socket.destroy();reject(Error("Upgrade timed out"));});
    socket.once("error",reject);
    socket.once("connect",()=>socket.write("GET /reserved-seat HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: "+Buffer.from("fixture-not-real").toString("base64")+"\r\n\r\n"));
    socket.once("data",chunk=>{socket.destroy();resolve(String(chunk));});
  });
}
async function assertGated(base: string, port: number, ready: boolean) {
  const live = await fetch(base+"/api/health",{signal:AbortSignal.timeout(3000)});
  expect(live.status).toBe(200); expect(await live.json()).toEqual({ok:true,ready});
  const auth = await fetch(base+"/api/auth/config",{signal:AbortSignal.timeout(3000)});
  expect(auth.status).toBe(503);
  expect(await auth.json()).toMatchObject({code:"office_maintenance"});
  const matchmaking = await fetch(base+"/matchmake/joinOrCreate/"+ROOM_NAME,{
    method:"POST",headers:{"Content-Type":"application/json"},body:"{}",signal:AbortSignal.timeout(3000),
  });
  expect(matchmaking.status).toBe(503);
  expect((await rawUpgrade(port)).startsWith("HTTP/1.1 503")).toBe(true);
}

it.skipIf(!fixtureUrl)("drops and stalls already-open PostgreSQL streams, closes ready admission and recovers only on a fresh real probe", async()=>{
  const config=await verifiedEnterpriseFixture(fixtureUrl!,"runtime");
  if (config.ssl!==false || !config.host || !config.port) throw Error("Expected verified local plaintext disposable runtime fixture");
  const root=mkdtempSync(join(tmpdir(),"pixeloffice-runtime-readiness-"));
  let proxy: Awaited<ReturnType<typeof proxyFor>> | undefined;
  let child: ChildProcess | undefined;
  try {
    proxy=await proxyFor(config.host,config.port);
    const marker=join(root,"open"), cwd=join(root,"cwd");
    mkdirSync(cwd);writeFileSync(marker,"open\n");
    const target=new URL(fixtureUrl!);target.hostname="127.0.0.1";target.port=String(proxy.port);
    const port=await unusedPort(),base="http://127.0.0.1:"+port;
    child=spawn(process.execPath,["--require",loader,entry],{
      cwd,stdio:["ignore","ignore","ignore"],env:{
        SystemRoot:process.env.SystemRoot,TMPDIR:root,TEMP:root,TMP:root,
        PORT:String(port),NPC_COUNT:"0",OFFICE_DEPLOYMENT_PROFILE:"enterprise",OFFICE_ADMISSION_GATE_FILE:marker,
        AUTH_REQUIRED:"true",TRUST_PROXY:"true",DATABASE_URL:target.toString(),AUTO_MIGRATE:"true",
        JWT_SECRET:secret,OIDC_ENABLED:"true",OIDC_ISSUER:"https://id.example.invalid/realm",
        OIDC_CLIENT_ID:"fixture",OIDC_CLIENT_SECRET:"fixture-only",OIDC_REQUIRED_ASSIGNMENT:"staff",
        OAUTH_REDIRECT_BASE:"https://office.example.invalid",
      },
    });
    // Spawn errors are observed as a bounded fixture failure, not a raw driver log.
    child.on("error",()=>{});
    await waitReady(base,200,child,30_000);
    expect((await fetch(base+"/api/auth/config")).status).toBe(200);
    const initial=proxy.stats();expect(initial.active).toBeGreaterThan(0);
    expect(proxy.cut()).toBeGreaterThan(0);
    await waitReady(base,503,child); await assertGated(base,port,false);
    expect(readFileSync(marker,"utf8")).toBe("open\n"); // no automatic marker write
    const lost=proxy.stats();
    proxy.restore();await waitReady(base,200,child);
    const recovered=proxy.stats();expect(recovered.accepted).toBeGreaterThan(lost.accepted);
    expect(recovered.forwarded).toBeGreaterThan(initial.forwarded);
    expect((await fetch(base+"/api/auth/config")).status).toBe(200);

    // Keep those verified pooled sockets connected, but withhold real replies
    // from the backend. Prove this is not merely refusal of new connections.
    expect(proxy.stallExisting()).toBeGreaterThan(0);
    const stallDeadline=performance.now()+15_000;
    while(proxy.stats().stalledExistingReplies===0 && performance.now()<stallDeadline) await delay(50);
    expect(proxy.stats().stalledExistingReplies).toBeGreaterThan(0);
    await waitReady(base,503,child);await assertGated(base,port,false);
    const stalled=proxy.stats();
    // Operator can close the permit independently of recovered connectivity.
    unlinkSync(marker);proxy.restore();await waitReady(base,200,child);
    expect(proxy.stats().accepted).toBeGreaterThan(stalled.accepted);
    expect(proxy.stats().forwarded).toBeGreaterThan(stalled.forwarded);
    expect(existsSync(marker)).toBe(false);
    await assertGated(base,port,true);
  } finally {
    // Always restore forwarding first; shutdown must be able to retire its
    // exact durable fixture registration. The separate database contains no
    // other tests' records, even if this child fails unexpectedly.
    proxy?.restore();
    try { if(child) await stop(child); }
    finally {
      try { await proxy?.close(); }
      finally { rmSync(root,{recursive:true,force:true}); }
    }
  }
  expect(child?.exitCode).toBe(0);
  const verifier=new Client(config);verifier.on("error",()=>{});
  try {
    await verifier.connect();
    const {rows}=await verifier.query("SELECT count(*)::int AS n FROM office_layout_processes");
    expect(rows).toEqual([{n:0}]);
  } finally { await verifier.end().catch(()=>{}); }
},150_000);
