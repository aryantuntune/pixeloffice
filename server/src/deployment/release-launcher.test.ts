import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, chmodSync, mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script=fileURLToPath(new URL("../../../scripts/deploy-pixeloffice.sh",import.meta.url));
const engine=fileURLToPath(new URL("./fixtures/fake-release-engine.cjs",import.meta.url));
const ref=(char:string)=>"djdiptayan/pixeloffice@sha256:"+char.repeat(64);
type Container={id:string;name:string;ref:string;image:string;profile:string;running:boolean;ready:boolean;restart:string;gate:boolean};
type State={
  containers: Record<string,Container>;
  flags: Record<string,boolean>;
  images: Record<string,string>;
  trace:string[];
  sourceEnv:string;
  gateDir:string;
  maxRunning:number;
  preflightHash?:string;
  preflightImage?:string;
  launchHash?:string;
};
const active="pixeloffice-app", previous="pixeloffice-app.previous", failed="pixeloffice-app.failed";
const paths:string[]=[];
const shellQuote=(str:string)=>"'"+str.replaceAll("'","'\\''")+"'";
function fixture(flags:State["flags"]={}, hasOld=true) {
  const root=mkdtempSync(join(tmpdir(),"pixeloffice-release-"));
  paths.push(root);
  const bin=join(root,"bin"); mkdirSync(bin);
  const stateFile=join(root,"engine.json");
  const gateDir=join(root,"admission"); mkdirSync(gateDir,{mode:0o755});
  if (hasOld) writeFileSync(join(gateDir,"open"),"open\n");
  // A prior successful launch would have created this private capability
  // record, after preflight and actual closed-marker verification.
  const capabilityDir=join(root,"gate-capabilities");
  mkdirSync(capabilityDir,{mode:0o700});
  const oldRecord=join(capabilityDir,"1".repeat(64));
  const gateIdentity=()=>{const st=statSync(gateDir); return st.dev+":"+st.ino;};
  const bodyFor=(id:string,digest:string,image:string)=>[
    "PIXEL_OFFICE_ADMISSION_GATE_V1","container="+id,"ref="+digest,
    "image="+image,"gate="+gateIdentity(),"",
  ].join("\n");
  if (hasOld && !flags.unprovenOld) {
    writeFileSync(oldRecord,bodyFor("1".repeat(64),ref("a"),"sha256:"+"a".repeat(64)),{mode:0o600});
  }
  const receipt=join(root,"compatibility.receipt");
  const sourceEnv=join(root,"office.env"); writeFileSync(sourceEnv,"OFFICE_DEPLOYMENT_PROFILE=enterprise\nJWT_SECRET=fixture");
  for (const name of ["docker","curl","sleep"]) {
    const path=join(bin,name);
    writeFileSync(path,`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(engine)} ${name} "$@"\n`);
    chmodSync(path,0o700);
  }
  const base:State={
    containers:hasOld?{[active]:{id:"1".repeat(64),name:active,ref:ref("a"),image:"sha256:"+"a".repeat(64),profile:"enterprise",running:true,ready:true,restart:"unless-stopped",gate:true}}:{},
    images:{[ref("a")]:"sha256:"+"a".repeat(64),[ref("b")]:"sha256:"+"b".repeat(64)},
    flags,sourceEnv,gateDir,trace:[],maxRunning:hasOld?1:0,
  };
  writeFileSync(stateFile,JSON.stringify(base));
  const state=()=>JSON.parse(readFileSync(stateFile,"utf8")) as State;
  const alter=(change:(s:State)=>void)=>{const s=state();change(s);writeFileSync(stateFile,JSON.stringify(s));};
  const invoke=(args:string[])=>{
    const child=spawnSync("bash",[script,...args],{
      cwd:root, encoding:"utf8", timeout:60_000,
      env:{PATH:bin+":"+process.env.PATH,FAKE_RELEASE_STATE:stateFile,PIXEL_OFFICE_DEPLOY_LOCK:join(root,"lock")},
    });
    expect(child.error).toBeUndefined();
    expect(state().maxRunning).toBeLessThanOrEqual(1);
    return child;
  };
  const record=(operation:string,target:string,bad=false)=>{
    const current=state().containers[active];
    writeFileSync(receipt,[
      "operation="+operation,"target="+(bad?"unverified":target),
      "source_image_id="+(current?.image??"none"),"backup_ref=fixture-backup",
      "schema_review_ref=fixture-schema-review",
    ].join("\n")+"\n");
    return receipt;
  };
  return {
    state,alter,
    oldRecord,capabilityDir,bodyFor,gateIdentity,
    gateOpen:()=>existsSync(join(gateDir,"open")),
    retainedReceipts:()=>existsSync(join(root,"receipts"))?readdirSync(join(root,"receipts")).length:0,
    deploy:(image=ref("b"),confirm=true,bad=false)=>invoke(["deploy",image,sourceEnv,...(confirm?["--confirm-compatible",record("deploy",image,bad)]:[])]),
    rollback:(confirm=true,bad=false)=>invoke(["rollback",...(confirm?["--confirm-compatible",record("rollback",state().containers[previous]?.ref??"missing",bad)]:[])]),
  };
}

const hasFlock=process.platform==="linux" && spawnSync("flock",["--version"]).status===0;
describe.skipIf(!hasFlock)("standalone release state machine (fake Docker and loopback readiness)",()=>{
  afterEach(()=>{for(const p of paths.splice(0)) rmSync(p,{recursive:true,force:true});});
  it("pins image, snapshots configuration, preserves stopped predecessor, and enables restart only when ready",()=>{
    const f=fixture({editSource:true});
    expect(f.deploy().status).toBe(0);
    const s=f.state();
    expect(s.containers[active]).toMatchObject({ref:ref("b"),running:true,restart:"unless-stopped"});
    expect(s.containers[previous]).toMatchObject({ref:ref("a"),running:false,restart:"no"});
    expect(s.preflightHash).toBe(s.launchHash);
    expect(s.preflightImage).toBe(s.containers[active].image);
    const candidateRecord=join(f.capabilityDir,s.containers[active].id);
    expect(readFileSync(candidateRecord,"utf8")).toBe(f.bodyFor(
      s.containers[active].id,s.containers[active].ref,s.containers[active].image,
    ));
    expect(statSync(candidateRecord).mode & 0o777).toBe(0o600);
    expect(f.gateOpen()).toBe(true);
    expect(f.retainedReceipts()).toBe(1);
    expect(s.trace.indexOf("preflight")).toBeLessThan(s.trace.indexOf("stop:1"));
    expect(s.trace.indexOf("stop:1")).toBeLessThan(s.trace.indexOf("launch"));
    expect(s.trace.indexOf("probe:candidate")).toBeLessThan(s.trace.indexOf("probe-gate"));
    expect(s.trace.indexOf("probe-gate")).toBeLessThan(s.trace.indexOf("restart:2:unless-stopped"));
    expect(s.trace.indexOf("restart:2:unless-stopped")).toBeLessThan(s.trace.indexOf("probe-open"));
    expect(s.trace.at(-1)).toBe("probe:candidate");
    expect(f.deploy().status).toBe(1); // retained predecessor never silently overwritten
  },65_000);
  it("refuses mutable tags and unconfirmed compatibility before touching the engine",()=>{
    const f=fixture();
    expect(f.deploy("djdiptayan/pixeloffice:latest").status).toBe(1);
    expect(f.deploy(ref("b"),false).status).toBe(1);
    expect(f.state().trace).toEqual([]);
  });
  it("refuses a mismatched compatibility receipt before closing admission or stopping the predecessor",()=>{
    const f=fixture();
    expect(f.deploy(ref("b"),true,true).status).toBe(1);
    expect(f.gateOpen()).toBe(true);
    expect(f.retainedReceipts()).toBe(0);
    expect(f.state().trace).not.toContain("stop:1");
  },65_000);
  it.each(["pullFail","preflightFail","oldPreflight","stopOldFail"])("retains the currently running office and does not launch when %s",flag=>{
    const f=fixture({[flag]:true});
    expect(f.deploy().status).toBe(1);
    expect(f.state().containers[active].id).toBe("1".repeat(64));
    expect(f.state().containers[active].running).toBe(true);
    expect(f.state().trace).not.toContain("launch");
  },65_000);
  it("refuses a remote Docker context before any rollout",()=>{
    const f=fixture({remoteContext:true});
    expect(f.deploy().status).toBe(1);
    expect(f.state().trace).toEqual([]);
    expect(f.state().containers[active].running).toBe(true);
  });
  it("refuses a replacement if the old running container was not proven ready",()=>{
    const f=fixture(); f.alter(s=>{s.containers[active].ready=false;});
    expect(f.deploy().status).toBe(1);
    expect(f.state().trace).not.toContain("launch");
    expect(f.state().containers[active].running).toBe(true);
  });
  it("recovers a compatible pinned predecessor only on explicit rollback after failed readiness",()=>{
    const f=fixture({notReady:true});
    expect(f.deploy().status).toBe(1);
    let s=f.state();
    expect(s.containers[active]).toMatchObject({running:false,restart:"no"});
    expect(s.containers[previous].running).toBe(false);
    expect(s.trace.filter(t=>t==="probe:candidate")).toHaveLength(20);
    expect(f.gateOpen()).toBe(false);
    expect(f.rollback(false).status).toBe(1);
    expect(f.rollback(true,true).status).toBe(1);
    expect(f.rollback().status).toBe(0);
    expect(f.gateOpen()).toBe(true);
    expect(f.retainedReceipts()).toBe(2);
    s=f.state();
    expect(s.containers[active]).toMatchObject({id:"1".repeat(64),running:true,restart:"unless-stopped"});
    expect(s.containers[failed]).toMatchObject({id:"2".repeat(64),running:false});
    expect(s.containers[previous]).toBeUndefined();
  },65_000);
  it.each(["wrongImage","wrongGate","gateIgnored","launchFailAfterCreate","interruptLaunch","restartEnableFail"])("stops only the created candidate and retains the predecessor after %s",flag=>{
    const f=fixture({[flag]:true});
    const child=f.deploy();
    expect(child.status).not.toBe(0);
    expect(f.state().containers[active]).toMatchObject({id:"2".repeat(64),running:false});
    expect(f.state().containers[previous]).toMatchObject({id:"1".repeat(64),running:false});
    expect(f.gateOpen()).toBe(false);
  },65_000);
  it.each(["stopAfterRestartUpdate","stuckClosedAfterPermit","badOpenResponse","unreadyAfterPermit"])(
    "does not report deployment success after %s",flag=>{
      const f=fixture({[flag]:true});
      const child=f.deploy();
      expect(child.status).toBe(1);
      expect(child.stdout).not.toContain("Verified immutable release");
      expect(f.gateOpen()).toBe(false);
      expect(f.state().containers[active]).toMatchObject({id:"2".repeat(64),running:false,restart:"no"});
      expect(f.state().containers[previous]).toMatchObject({id:"1".repeat(64),running:false,restart:"no"});
      if (flag==="stopAfterRestartUpdate") expect(f.state().trace).not.toContain("probe-open");
      else expect(f.state().trace).toContain("probe-open");
    },65_000,
  );
  it.each(["stopAfterRestartUpdate","stuckClosedAfterPermit","badOpenResponse","unreadyAfterPermit"])(
    "does not report explicit rollback success after %s",flag=>{
      const f=fixture({launchFailBeforeCreate:true});
      expect(f.deploy().status).toBe(1);
      f.alter(s=>{s.flags[flag]=true;});
      const child=f.rollback();
      expect(child.status).toBe(1);
      expect(child.stdout).not.toContain("Verified compatible rollback");
      expect(f.gateOpen()).toBe(false);
      expect(f.state().containers[active]).toMatchObject({id:"1".repeat(64),running:false,restart:"no"});
      if (flag==="stopAfterRestartUpdate") expect(f.state().trace).not.toContain("probe-open");
      else expect(f.state().trace).toContain("probe-open");
    },65_000,
  );
  it("retains the predecessor when launch fails before container creation",()=>{
    const f=fixture({launchFailBeforeCreate:true});
    expect(f.deploy().status).toBe(1);
    expect(f.state().containers[active]).toBeUndefined();
    expect(f.state().containers[previous].running).toBe(false);
    expect(f.rollback().status).toBe(0);
  },65_000);
  it("does not try an unprofiled or mutable legacy rollback",()=>{
    const f=fixture({launchFailBeforeCreate:true});
    expect(f.deploy().status).toBe(1);
    f.alter(s=>{s.containers[previous].profile="demo";});
    expect(f.rollback().status).toBe(1);
    f.alter(s=>{s.containers[previous].profile="enterprise";s.containers[previous].ref="djdiptayan/pixeloffice:latest";});
    expect(f.rollback().status).toBe(1);
    expect(f.state().containers[previous].running).toBe(false);
    expect(f.state().trace).not.toContain("start:1");
  },65_000);
  it("refuses legacy rollback when predecessor lacks the verified read-only admission gate",()=>{
    const f=fixture({launchFailBeforeCreate:true});
    expect(f.deploy().status).toBe(1);
    f.alter(s=>{s.containers[previous].gate=false;});
    expect(f.rollback().status).toBe(1);
    expect(f.gateOpen()).toBe(false);
    expect(f.state().containers[previous].running).toBe(false);
  },65_000);
  it("refuses a merely gate-shaped legacy predecessor before any stop/start/rename",()=>{
    const f=fixture({unprovenOld:true});
    expect(f.deploy().status).toBe(0);
    // Retained metadata would previously pass all rollback prerequisites.
    // The older executable actually ignores the gate on start.
    f.alter(s=>{s.flags.gateIgnored=true;});
    const trace=f.state().trace;
    const child=f.rollback();
    expect(child.status).toBe(1);
    expect(child.stderr).toContain("no exact verified admission capability record");
    const s=f.state();
    expect(s.trace).toEqual(trace);
    expect(s.containers[active]).toMatchObject({id:"2".repeat(64),running:true});
    expect(s.containers[previous]).toMatchObject({id:"1".repeat(64),running:false});
    expect(f.gateOpen()).toBe(true);
  },65_000);
  it.each(["mismatched-container","mismatched-digest","mismatched-image","mismatched-gate","non-private","symlink"])(
    "rejects %s proof before touching either writer",kind=>{
      const f=fixture();
      expect(f.deploy().status).toBe(0);
      if (kind==="mismatched-container") writeFileSync(f.oldRecord,
        f.bodyFor("9".repeat(64),ref("a"),"sha256:"+"a".repeat(64)));
      if (kind==="mismatched-digest") writeFileSync(f.oldRecord,
        f.bodyFor("1".repeat(64),ref("c"),"sha256:"+"a".repeat(64)));
      if (kind==="mismatched-image") writeFileSync(f.oldRecord,
        f.bodyFor("1".repeat(64),ref("a"),"sha256:"+"c".repeat(64)));
      if (kind==="mismatched-gate") writeFileSync(f.oldRecord,
        readFileSync(f.oldRecord,"utf8").replace("gate="+f.gateIdentity(),"gate=0:0"));
      if (kind==="non-private") chmodSync(f.oldRecord,0o644);
      if (kind==="symlink") {
        const target=f.oldRecord+".old"; writeFileSync(target,readFileSync(f.oldRecord),{mode:0o600});
        rmSync(f.oldRecord); symlinkSync(target,f.oldRecord);
      }
      const trace=f.state().trace;
      expect(f.rollback().status).toBe(1);
      expect(f.state().trace).toEqual(trace);
      expect(f.gateOpen()).toBe(true);
    },65_000,
  );
  it("still checks the closed admission response after a certified predecessor starts",()=>{
    const f=fixture({launchFailBeforeCreate:true});
    expect(f.deploy().status).toBe(1);
    f.alter(s=>{s.flags.gateIgnored=true;});
    expect(f.rollback().status).toBe(1);
    expect(f.state().trace).toContain("start:1");
    expect(f.state().containers[active]).toMatchObject({id:"1".repeat(64),running:false,restart:"no"});
    expect(f.gateOpen()).toBe(false);
  },65_000);
  it("refuses rollback when the retained image is missing or mismatched",()=>{
    const f=fixture({launchFailBeforeCreate:true});
    expect(f.deploy().status).toBe(1);
    f.alter(s=>{delete s.images[ref("a")];});
    expect(f.rollback().status).toBe(1);
    f.alter(s=>{s.images[ref("a")]="sha256:"+"c".repeat(64);});
    expect(f.rollback().status).toBe(1);
    expect(f.state().containers[previous].running).toBe(false);
  },65_000);
  it("refuses to leave a failed compatible rollback running",()=>{
    const f=fixture({launchFailBeforeCreate:true,rollbackNotReady:true});
    expect(f.deploy().status).toBe(1);
    expect(f.rollback().status).toBe(1);
    expect(f.state().containers[active]).toMatchObject({id:"1".repeat(64),running:false,restart:"no"});
  },65_000);
  it("supports a first deployment with no predecessor",()=>{
    const f=fixture({},false);
    expect(f.deploy().status).toBe(0);
    expect(f.state().containers[active].running).toBe(true);
    expect(f.state().containers[previous]).toBeUndefined();
  },65_000);
});
