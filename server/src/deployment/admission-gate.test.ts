import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, type Room } from "colyseus.js";
import { ROOM_NAME } from "@pixeloffice/shared";
import { describe, expect, it } from "vitest";
import { JwtService } from "../auth/jwt.service";
import { createAdmissionGate, installAdmissionServerGate } from "./admission-gate";
import { verifiedEnterpriseFixture } from "./enterprise-postgres.fixture";
import { getBrowserEntry } from "./static-client.fixture";

const entry=fileURLToPath(new URL("../index.ts",import.meta.url));
const loader=createRequire(import.meta.url).resolve("tsx/cjs");
const fixtureKey=createHash("sha256").update("pixeloffice public admission gate fixture").digest("hex");
const enterpriseUrl=process.env.TEST_ENTERPRISE_DATABASE_URL;
const delay=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
async function localPort():Promise<number> {
  const allocator=createServer();
  await new Promise<void>(r=>allocator.listen(0,"127.0.0.1",r));
  const port=(allocator.address() as AddressInfo).port;
  await new Promise<void>((r,reject)=>allocator.close(e=>e?reject(e):r()));
  return port;
}
async function stop(child:ChildProcess) {
  if (child.exitCode!==null || child.signalCode!==null) return;
  const ended=new Promise<void>(resolve=>child.once("exit",()=>resolve()));
  child.kill("SIGTERM");
  let timer:ReturnType<typeof setTimeout>|undefined;
  await Promise.race([ended,new Promise<void>(resolve=>{
    timer=setTimeout(()=>{child.kill("SIGKILL");resolve();},9000);
  })]);
  if(timer) clearTimeout(timer);
}
async function office(root:string, marker:string, registration=true) {
  const databaseUrl=enterpriseUrl!;
  await verifiedEnterpriseFixture(databaseUrl,"enterprise");
  const port=await localPort();
  const cwd=join(root,"cwd");mkdirSync(cwd);
  const child=spawn(process.execPath,["--require",loader,entry],{
    cwd,stdio:["ignore","pipe","pipe"],
    env:{
      SystemRoot:process.env.SystemRoot,TMPDIR:root,TEMP:root,TMP:root,
      PORT:String(port),NPC_COUNT:"0",OFFICE_DEPLOYMENT_PROFILE:"enterprise",
      OFFICE_ADMISSION_GATE_FILE:marker,AUTH_REQUIRED:"true",TRUST_PROXY:"true",
      DATABASE_URL:databaseUrl,AUTO_MIGRATE:"true",
      JWT_SECRET:fixtureKey,OIDC_ENABLED:"true",OIDC_ISSUER:"https://id.example.invalid/realm",
      OIDC_CLIENT_ID:"fixture",OIDC_CLIENT_SECRET:"fixture-only",OIDC_REQUIRED_ASSIGNMENT:registration?"staff":"",
      OAUTH_REDIRECT_BASE:"https://office.example.invalid",
    },
  });
  let output="";
  child.stdout!.on("data",chunk=>{output+=String(chunk);});
  child.stderr!.on("data",chunk=>{output+=String(chunk);});
  const base="http://127.0.0.1:"+port;
  try {
    for(let i=0;i<150;i++) {
      if(child.exitCode!==null || child.signalCode!==null) throw Error("Fixture failed before listener: "+output.replaceAll(fixtureKey,"[fixture]").replaceAll(databaseUrl,"[fixture database]"));
      if(output.includes("listening on all interfaces")) {
        const health=await fetch(base+"/api/health");
        // The runtime reachability monitor is initially unverified; only a
        // valid configured office waits for its first actual ready receipt.
        if(health.status===200 && (!registration || (await fetch(base+"/api/ready")).status===200)) return {port,base,child};
      }
      await delay(80);
    }
    throw Error("Fixture listener did not start");
  } catch(e) { await stop(child); throw e; }
}
function rawUpgrade(port:number):Promise<string> {
  return new Promise((resolve,reject)=>{
    const socket=connect(port,"127.0.0.1");
    socket.setTimeout(3000,()=>{socket.destroy();reject(Error("Upgrade timed out"));});
    socket.on("error",reject);
    socket.on("connect",()=>socket.write("GET /reserved-seat HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: "+Buffer.from("fixture-not-real").toString("base64")+"\r\n\r\n"));
    socket.once("data",chunk=>{socket.destroy();resolve(String(chunk));});
  });
}

describe("standalone admission gate",()=>{
  it("is opt-in, fails closed on missing/bad marker and internal unready; refuses symlinks",()=>{
    const root=mkdtempSync(join(tmpdir(),"pixeloffice-gate-"));
    const marker=join(root,"open");
    try {
      let ready=false;
      expect(createAdmissionGate({},()=>false)()).toBe(true);
      const env={OFFICE_DEPLOYMENT_PROFILE:"enterprise",OFFICE_ADMISSION_GATE_FILE:marker};
      const gate=createAdmissionGate(env,()=>ready);
      expect(gate()).toBe(false);
      writeFileSync(marker,"open\n");
      expect(gate()).toBe(false);
      ready=true;
      expect(gate()).toBe(true);
      writeFileSync(marker,"open\nextra");
      expect(gate()).toBe(false);
      unlinkSync(marker);
      if(process.platform!=="win32"){
        const other=join(root,"other");writeFileSync(other,"open\n");
        symlinkSync(other,marker);
        expect(gate()).toBe(false);
      }
      expect(createAdmissionGate({...env,OFFICE_DEPLOYMENT_PROFILE:"demo"},()=>true)()).toBe(false);
    } finally { rmSync(root,{recursive:true,force:true}); }
  });
  it("refuses unexpected HTTP/upgrade listener topology, rather than leaving bypass",()=>{
    const server=createServer((_req,res)=>res.end());
    expect(()=>installAdmissionServerGate(server,()=>false)).toThrow(/admission gate/);
  });
  it.skipIf(!enterpriseUrl)("blocks actual HTTP, matchmaking and raw websocket upgrades until ready permit, then allows a signed synthetic room join",async()=>{
    const root=mkdtempSync(join(tmpdir(),"pixeloffice-gated-office-"));
    const marker=join(root,"open");
    let child:ChildProcess|undefined;
    let room:Room|undefined;
    try {
      const live=await office(root,marker);child=live.child;
      expect((await fetch(live.base+"/api/ready")).status).toBe(200);
      expect((await fetch(live.base+"/api/auth/config")).status).toBe(503);
      // Even an explicit document navigation keeps its JSON denial on an API-only server.
      const apiOnly=await getBrowserEntry(live.base);
      expect(apiOnly.status).toBe(503);expect(apiOnly.type).toBe("application/json");
      expect(JSON.parse(apiOnly.body)).toEqual({error:"Office temporarily unavailable.",code:"office_maintenance"});
      expect((await fetch(live.base+"/api/health?other=/matchmake/joinOrCreate/office")).status).toBe(503);
      const first=await fetch(live.base+"/matchmake/joinOrCreate/"+ROOM_NAME,{
        method:"POST",headers:{"Content-Type":"application/json"},body:"{}",
      });
      expect(first.status).toBe(503);
      expect((await rawUpgrade(live.port)).startsWith("HTTP/1.1 503")).toBe(true);
      writeFileSync(marker,"open\n");
      expect((await fetch(live.base+"/api/auth/config")).status).toBe(200);
      const token=new JwtService({secret:fixtureKey}).sign({sub:"fixture-member",
        email:"fixture@example.invalid",name:"Fixture",role:"member"});
      room=await new Client("ws://127.0.0.1:"+live.port).joinOrCreate(ROOM_NAME,{token,name:"Fixture",department:"Engineering",avatarId:"emerald"});
      expect(room.sessionId).toBeTruthy();
      // The new admission gate must not weaken the existing exact session
      // deadline. A validly signed but already expired token cannot join even
      // while the marker is open and internal readiness is healthy.
      const expired=new JwtService({secret:fixtureKey,expiresIn:0}).sign({sub:"fixture-expired",
        email:"expired@example.invalid",name:"Expired",role:"member"});
      await expect(new Client("ws://127.0.0.1:"+live.port).joinOrCreate(ROOM_NAME,{
        token:expired,name:"Expired",department:"Engineering",avatarId:"emerald",
      })).rejects.toBeDefined();
      unlinkSync(marker);
      expect((await fetch(live.base+"/api/ready")).status).toBe(200);
      expect((await fetch(live.base+"/api/auth/config")).status).toBe(503);
      expect((await rawUpgrade(live.port)).startsWith("HTTP/1.1 503")).toBe(true);
      expect((await fetch(live.base+"/matchmake/joinOrCreate/"+ROOM_NAME,{
        method:"POST",headers:{"Content-Type":"application/json"},body:"{}",
      })).status).toBe(503);
    } finally {
      if(room) await Promise.race([room.leave().catch(()=>undefined),delay(2000)]);
      if(child) await stop(child);
      rmSync(root,{recursive:true,force:true});
    }
  },30_000);
  it.skipIf(!enterpriseUrl)("a lingering open permit cannot expose an internally unready restarted office",async()=>{
    const root=mkdtempSync(join(tmpdir(),"pixeloffice-unready-gated-"));
    const marker=join(root,"open");writeFileSync(marker,"open\n");
    let child:ChildProcess|undefined;
    try {
      const live=await office(root,marker,false);child=live.child;
      expect((await fetch(live.base+"/api/health")).status).toBe(200);
      expect((await fetch(live.base+"/api/ready")).status).toBe(503);
      expect((await fetch(live.base+"/api/auth/config")).status).toBe(503);
      expect((await rawUpgrade(live.port)).startsWith("HTTP/1.1 503")).toBe(true);
    } finally {
      if(child) await stop(child);
      rmSync(root,{recursive:true,force:true});
    }
  },30_000);
});
