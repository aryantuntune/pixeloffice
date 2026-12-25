import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { JwtService } from "../auth/jwt.service";
import { requireAuth } from "../auth/middleware";
import { canonicalSource, createOfficeRateLimiter, createRateLimiter } from "./rate-limit";

// Public fixture label only. The real JWT verifier checks locally signed and
// tampered synthetic sessions; no provider/account credentials are involved.
const jwt = new JwtService({ secret: createHash("sha256").update("pixeloffice public rate budget fixture").digest("hex") });
const sign = (sub:string, name="Synthetic") => jwt.sign({sub,email:"synthetic@example.invalid",name,role:"member"});
const verify = (token:string) => jwt.tryVerify(token)?.sub ?? null;
const defaultPeer = "192.0.2.20";
function request(path="/hr/status", token?:string, ip=defaultPeer, method="GET"):Request {
  return { path, method, ip, headers: token ? { authorization:"Bearer "+token } : {},
    socket:{remoteAddress:ip} } as unknown as Request;
}
function send(middleware: (req:Request,res:Response,next:()=>void)=>void, req:Request) {
  const headers: Record<string,string> = {};
  let status=200, nextCalls=0, body:unknown;
  const res={
    setHeader:(k:string,v:string)=>{headers[k]=v;},
    status:(code:number)=>{status=code;return res;},
    json:(value:unknown)=>{body=value;return res;},
  } as unknown as Response;
  middleware(req,res,()=>{nextCalls++;});
  return {status,headers,nextCalls,body};
}

describe("canonical rate source",()=>{
  it("collapses IPv4 mapped IPv6 and equivalent IPv6 spellings",()=>{
    expect(canonicalSource("::ffff:192.0.2.20")).toBe(defaultPeer);
    expect(canonicalSource("0:0:0:0:0:ffff:c000:214")).toBe(defaultPeer);
    expect(canonicalSource("2001:0db8:0:0:0:0:0:1")).toBe(canonicalSource("2001:db8::1"));
    expect(canonicalSource("malformed source")).toBe("unknown");
    expect(canonicalSource("another malformed source")).toBe("unknown");
  });
});

describe("bounded aggregate token budgets",()=>{
  afterEach(()=>vi.useRealTimers());
  it("does not charge the aggregate allowance after a local denial",()=>{
    const gate=createRateLimiter({capacity:1,globalCapacity:2,windowMs:1000,now:()=>0});
    expect(send(gate,request("/events",undefined,"192.0.2.1")).status).toBe(200);
    expect(send(gate,request("/events",undefined,"192.0.2.1")).status).toBe(429);
    expect(send(gate,request("/events",undefined,"192.0.2.2")).status).toBe(200);
    const denied=send(gate,request("/events",undefined,"192.0.2.3"));
    expect(denied.status).toBe(429);
    expect(denied.nextCalls).toBe(0);
    expect(denied.body).toEqual({error:"Too many requests, slow down.",code:"rate_limited_before_dispatch"});
    expect(denied.headers["Retry-After"]).toMatch(/^[1-9]\d*$/);
    expect(gate.buckets.size).toBe(2);
  });
  it("never evicts a depleted key to admit rotating new keys and reclaims full keys without traffic",()=>{
    vi.useFakeTimers();
    const gate=createRateLimiter({capacity:1,globalCapacity:10,maxBuckets:2,windowMs:1000,
      sweepIntervalMs:500,now:()=>Date.now()});
    expect(send(gate,request("/events",undefined,"192.0.2.1")).status).toBe(200);
    expect(send(gate,request("/events",undefined,"192.0.2.2")).status).toBe(200);
    for(let i=3;i<200;i++) expect(send(gate,request("/events",undefined,"192.0.2."+i)).status).toBe(429);
    expect(gate.buckets.size).toBe(2);
    expect(send(gate,request("/events",undefined,"192.0.2.1")).status).toBe(429);
    vi.advanceTimersByTime(1000);
    expect(gate.buckets.size).toBe(0);
    expect(send(gate,request("/events",undefined,"192.0.2.3")).status).toBe(200);
  });
  it.each([0,-1,Infinity,NaN,1.5])("uses safe finite defaults for invalid budgets %s",value=>{
    let now=0;
    const gate=createRateLimiter({capacity:value,windowMs:value,globalCapacity:value,now:()=>now});
    for(let i=0;i<60;i++) expect(send(gate,request()).status).toBe(200);
    const denied=send(gate,request());
    expect(denied.status).toBe(429);
    expect(denied.headers["Retry-After"]).toBe("1");
    now=1000;
    expect(send(gate,request()).status).toBe(200);
  });
});

describe("office lanes behind one corporate source",()=>{
  it("supports a 150-person burst of company sign-in handoffs and normal verified attendance reads",()=>{
    const gate=createOfficeRateLimiter({verifySubject:verify,now:()=>0});
    for(let i=0;i<150;i++) {
      const token=sign("employee:"+i);
      expect(send(gate,request("/auth/config")).status).toBe(200);
      expect(send(gate,request("/auth/company/start",undefined,defaultPeer,"POST")).status).toBe(200);
      expect(send(gate,request("/auth/company/callback",undefined,defaultPeer,"POST")).status).toBe(200);
      expect(send(gate,request("/auth/company/finish",undefined,defaultPeer,"POST")).status).toBe(200);
      for(let poll=0;poll<4;poll++) expect(send(gate,request("/hr/status",token)).status).toBe(200);
    }
    expect(gate.bucketCounts().member).toEqual([150,1]);
    expect(gate.bucketCounts().verification).toEqual([1]);
  });
  it("stable verified subject cannot reset its budget by issuing another token or changing IP",()=>{
    const gate=createOfficeRateLimiter({verifySubject:verify,capacity:1,now:()=>0});
    expect(send(gate,request("/hr/status",sign("same","One"))).status).toBe(200);
    expect(send(gate,request("/hr/status",sign("same","Two"),"192.0.2.23")).status).toBe(429);
    expect(send(gate,request("/hr/status",sign("other"))).status).toBe(200);
    expect(gate.bucketCounts().member[0]).toBe(2);
  });
  it("invalid bearer claims get only the anonymous source budget",()=>{
    const otherSigner=new JwtService({secret:createHash("sha256").update("public invalid fixture signer").digest("hex")});
    const forged=otherSigner.sign({sub:"spoofed",email:"fixture@example.invalid",name:"Fixture",role:"member"});
    const gate=createOfficeRateLimiter({verifySubject:verify,capacity:1,now:()=>0});
    expect(send(gate,request("/hr/status",forged)).status).toBe(200);
    expect(send(gate,request("/hr/status",forged)).status).toBe(429);
    expect(gate.bucketCounts().member).toEqual([0,0]);
    expect(send(gate,request("/hr/status",sign("valid"))).status).toBe(200);
  });
  it("bounds expensive verification before processing further signature attempts",()=>{
    const verifier=vi.fn(()=>null);
    const gate=createOfficeRateLimiter({verifySubject:verifier,capacity:1,now:()=>0});
    for(let i=0;i<260;i++) send(gate,request("/hr/status","synthetic.token.signature"));
    expect(verifier).toHaveBeenCalledTimes(200);
    expect(gate.bucketCounts().anonymous).toEqual([1]);
    expect(gate.bucketCounts().member).toEqual([0,0]);
  });
  it("does not burn another subject's NAT allowance on individual denials, or the subject/global budget on NAT denials",()=>{
    const gate=createOfficeRateLimiter({verifySubject:verify,capacity:1,now:()=>0});
    const token=sign("first");
    expect(send(gate,request("/hr/status",token)).status).toBe(200);
    for(let i=0;i<50;i++) expect(send(gate,request("/hr/status",token)).status).toBe(429);
    for(let i=1;i<100;i++) expect(send(gate,request("/hr/status",sign("peer:"+i))).status).toBe(200);
    const unused=sign("unused");
    expect(send(gate,request("/hr/status",unused)).status).toBe(429);
    expect(gate.bucketCounts().member).toEqual([100,1]);
    expect(send(gate,request("/hr/status",unused,"192.0.2.22")).status).toBe(200);
  });
  it("enforces an aggregate verified-member limit without allocating rejected fresh keys",()=>{
    const gate=createOfficeRateLimiter({verifySubject:verify,capacity:1,now:()=>0});
    for(let i=1;i<=200;i++) expect(send(gate,request("/hr/status",sign("member:"+i),"192.0.2."+i)).status).toBe(200);
    expect(send(gate,request("/hr/status",sign("blocked"),"198.51.100.1")).status).toBe(429);
    expect(gate.bucketCounts().member).toEqual([200,200]);
  });
  it("source saturation remains isolated from member state and the handoff lane",()=>{
    const gate=createOfficeRateLimiter({verifySubject:verify,capacity:1,maxBuckets:2,now:()=>0});
    for(let i=1;i<=2;i++) expect(send(gate,request("/events",undefined,"192.0.2."+i,"POST")).status).toBe(200);
    expect(send(gate,request("/events",undefined,"192.0.2.3","POST")).status).toBe(429);
    expect(send(gate,request("/hr/status",sign("employee"),"192.0.2.3")).status).toBe(200);
    expect(gate.bucketCounts().anonymous).toEqual([2]);
    expect(gate.bucketCounts().member).toEqual([1,1]);
    for(let i=0;i<4;i++) expect(send(gate,request("/auth/company/start",undefined,defaultPeer,"POST")).status).toBe(200);
    expect(send(gate,request("/auth/company/start",undefined,defaultPeer,"POST")).status).toBe(429);
    expect(send(gate,request("/auth/company/finish",undefined,defaultPeer,"POST")).status).toBe(200);
  });
  it("retains the strict credential IP budget across case, trailing-slash and bearer variants",()=>{
    const gate=createOfficeRateLimiter({verifySubject:verify,capacity:1,now:()=>0});
    expect(send(gate,request("/auth/greythr/login",sign("one"),defaultPeer,"POST")).status).toBe(200);
    expect(send(gate,request("/AUTH/GREYTHR/LOGIN/",sign("two"),defaultPeer,"POST")).status).toBe(429);
    expect(send(gate,request("/auth/greythr/reconnect",sign("three"),defaultPeer,"POST")).status).toBe(429);
    expect(gate.bucketCounts().member).toEqual([0,0]);
  });
  it("health and readiness do not even verify credentials or allocate a key",()=>{
    const v=vi.fn(()=>null);
    const gate=createOfficeRateLimiter({verifySubject:v,capacity:1,now:()=>0});
    for(let i=0;i<100;i++) {
      expect(send(gate,request("/health","synthetic.token.signature")).status).toBe(200);
      expect(send(gate,request("/ready")).status).toBe(200);
    }
    expect(v).not.toHaveBeenCalled();
    expect(Object.values(gate.bucketCounts()).flat().every(n=>n===0)).toBe(true);
  });
});

describe("actual HTTP middleware and existing authorization guard",()=>{
  it("different verified subjects share a source; bad signatures remain unauthorized and exhausted requests never enter the route",async()=>{
    const app=express();
    const gate=createOfficeRateLimiter({verifySubject:verify,capacity:1,now:()=>0});
    app.use("/api",gate);
    let actions=0;
    app.get("/api/hr/status",requireAuth(jwt),(_req,res)=>{actions++;res.json({ok:true});});
    const server=createServer(app);
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const url="http://127.0.0.1:"+(server.address() as AddressInfo).port+"/api/hr/status";
    const get=(token:string)=>fetch(url,{headers:{Authorization:"Bearer "+token}});
    try {
      expect((await get(sign("one"))).status).toBe(200);
      expect((await get(sign("two"))).status).toBe(200);
      const blocked=await get(sign("one"));
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("retry-after")).toBe("60");
      expect(await blocked.json()).toMatchObject({code:"rate_limited_before_dispatch"});
      expect((await get("not.a.jwt")).status).toBe(401);
      expect((await get("not.a.jwt")).status).toBe(429);
      expect(actions).toBe(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    }
  });
});

// Mirror Express's dynamic legacy provider route and HEAD fallback. Exercise
// raw HTTP URL spellings, not just hand-built Request.path objects.
describe("actual Express equivalent and malformed authentication routes",()=>{
  async function authFixture() {
    const gate=createOfficeRateLimiter({verifySubject:verify,capacity:1,now:()=>0});
    const app=express();
    app.use("/api",gate);
    app.get("/api/ready",(_req,res)=>res.status(200).json({ready:true}));
    let dispatched=0;
    const provider=(req:Request,res:Response)=>{
      dispatched++;
      if (req.params.provider!=="google" && req.params.provider!=="microsoft") return res.status(404).end();
      return res.status(204).end();
    };
    const auth=express.Router();
    auth.get("/:provider/login",provider);
    auth.get("/:provider/callback",provider);
    auth.get("/config",(_req,res)=>res.status(204).end());
    auth.get("/me",requireAuth(jwt),(_req,res)=>res.status(204).end());
    app.use("/api/auth",auth);
    app.use((_error:unknown,_req:Request,res:Response,_next:unknown)=>res.status(400).end());
    const server=createServer(app);
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const base="http://127.0.0.1:"+(server.address() as AddressInfo).port;
    const get=(path:string,method="GET",token?:string)=>fetch(base+path,{method,
      headers:token ? {Authorization:"Bearer "+token} : {}});
    const close=async()=>{
      server.closeAllConnections();
      await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    };
    return {gate,get,close,dispatched:()=>dispatched};
  }
  it.each([
    ["/api/auth/google/login","HEAD","/api/auth/google/login",4],
    ["/api/auth/%67oogle/login","GET","/api/auth/google/login",4],
    ["/api/auth/microsoft/callback","HEAD","/api/auth/microsoft/callback",8],
    ["/api/auth/%6dicrosoft/callback","GET","/api/auth/microsoft/callback",8],
    ["/api/AUTH/%67oogle/LOGIN/","HEAD","/api/auth/google/login",4],
  ] as const)("shares the real route budget for %s %s",async(variant,method,canonical,cap)=>{
    const f=await authFixture();
    try {
      for(let i=0;i<cap;i++) expect((await f.get(canonical)).status).toBe(204);
      expect((await f.get(variant,method,sign("synthetic-member"))).status).toBe(429);
      expect((await f.get(variant,method)).status).toBe(429);
      expect(f.dispatched()).toBe(cap);
      expect(f.gate.bucketCounts().member).toEqual([0,0]);
      expect(f.gate.bucketCounts().verification).toEqual([0]);
    } finally { await f.close(); }
  });
  it("exempts only the real mount-relative readiness probe, not a duplicated prefix",async()=>{
    const f=await authFixture();
    try {
      for(let i=0;i<4;i++) expect((await f.get("/api/ready","GET",sign("member"))).status).toBe(200);
      expect(Object.values(f.gate.bucketCounts()).flat().every(n=>n===0)).toBe(true);
      expect((await f.get("/api/api/ready","GET",sign("member"))).status).toBe(404);
      expect((await f.get("/api/api/ready","GET",sign("member"))).status).toBe(429);
      expect(f.gate.bucketCounts().anonymous).toEqual([1]);
      expect(f.gate.bucketCounts().member).toEqual([0,0]);
      expect(f.gate.bucketCounts().verification).toEqual([0]);
    } finally { await f.close(); }
  });
  it.each(["/api/auth/unknown/login","/api/auth/%2567oogle/login","/api/auth/%E0%A4%A/login",
    "/api/auth/%2fgoogle/login","/api/%61uth/google/login","/api/api/auth/google/login","/api/api/auth/google/callback"])("uses only a strict anonymous budget for malformed or unknown %s",async(path)=>{
    const f=await authFixture();
    try {
      expect((await f.get(path,"GET",sign("one"))).status).toBeGreaterThanOrEqual(400);
      expect((await f.get(path,"GET",sign("two"))).status).toBe(429);
      expect(f.gate.bucketCounts().member).toEqual([0,0]);
      expect(f.gate.bucketCounts().verification).toEqual([0]);
      expect(f.gate.bucketCounts().enrollment).toEqual([0]);
      // A genuine ordinary member endpoint still gets its separate budget.
      expect((await f.get("/api/auth/me","GET",sign("one"))).status).toBe(204);
      expect((await f.get("/api/auth/me","GET",sign("two"))).status).toBe(204);
    } finally { await f.close(); }
  });
});
