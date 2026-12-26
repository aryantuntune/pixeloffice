import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { mountStaticClient } from "../http/static-client";
import { installAdmissionServerGate } from "./admission-gate";

const deniedJson = '{"error":"Office temporarily unavailable.","code":"office_maintenance"}';
const deniedUpgrade = "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 5\r\nContent-Length: 0\r\n\r\n";
const admittedUpgrade = "HTTP/1.1 400 Fixture Upgrade\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const appDocument = "<!doctype html><html><title>Fixture admitted client</title><body>Fixture app</body></html>";
const browserHeaders = {
  Accept:"text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
  "Sec-Fetch-Dest":"document", "Sec-Fetch-Mode":"navigate",
};
interface Receipt { code: number; headers: IncomingHttpHeaders; body: string }
async function fixture(staticMode: "mounted" | "missing" | "disabled" = "mounted") {
  const root = mkdtempSync(join(tmpdir(), "pixeloffice-maintenance-wire-"));
  const dist = join(root,"dist");
  if(staticMode==="mounted") {
    mkdirSync(dist);writeFileSync(join(dist,"index.html"),appDocument);
    writeFileSync(join(dist,"fixture.js"),"fixture asset");
  }
  const app=express(),requestReceipts:string[]=[],upgradeReceipts:string[]=[];
  app.use((req,_res,next)=>{requestReceipts.push(req.method+" "+req.url);next()});
  app.get("/api/health",(_req,res)=>res.set("Cache-Control","no-store").json({ok:true,ready:false}));
  app.get("/api/ready",(_req,res)=>res.set("Cache-Control","no-store").status(503).json({ready:false}));
  app.use("/api",(_req,res)=>res.status(404).json({error:"Not found"}));
  const log={log:vi.fn(),warn:vi.fn()};
  const mounted=staticMode!=="disabled"&&mountStaticClient(app,{distDir:dist,logger:log});
  let open=false;
  const server=createServer(app);
  server.on("upgrade",(req,socket)=>{upgradeReceipts.push(req.url??"");socket.end(admittedUpgrade)});
  installAdmissionServerGate(server,()=>open,mounted);
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve)});
  const port=(server.address() as AddressInfo).port;
  function send(path:string,headers:OutgoingHttpHeaders={},method="GET"):Promise<Receipt> {
    return new Promise((resolve,reject)=>{
      // Node's actual request target is supplied directly: unlike some URL
      // clients, this does not normalize encoded, repeated or dot segments.
      const req=request({hostname:"127.0.0.1",port,path,method,headers,agent:false},res=>{
        let body="";res.setEncoding("utf8");res.on("data",chunk=>body+=chunk);res.on("error",reject);
        res.once("end",()=>resolve({code:res.statusCode!,headers:res.headers,body}));
      });
      req.setTimeout(3000,()=>{req.destroy(Error("Fixture request timed out"))});req.once("error",reject);req.end();
    });
  }
  function upgrade(path:string):Promise<string> {
    return new Promise((resolve,reject)=>{
      const socket=connect(port,"127.0.0.1");let body="";
      socket.setTimeout(3000,()=>socket.destroy(Error("Fixture upgrade expired")));socket.once("error",reject);
      socket.on("data",chunk=>body+=String(chunk));socket.once("end",()=>resolve(body));
      socket.once("connect",()=>socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAccept: text/html\r\nSec-Fetch-Dest: document\r\nSec-Fetch-Mode: navigate\r\n\r\n`));
    });
  }
  return {mounted,log,send,upgrade,requestReceipts,upgradeReceipts,setOpen:(v:boolean)=>{open=v},
    async close(){try{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()))}finally{rmSync(root,{recursive:true,force:true})}},
  };
}
function assertJson(r:Receipt,head=false) {
  expect(r.code).toBe(503);expect(r.headers["content-type"]).toBe("application/json");
  expect(r.headers["cache-control"]).toBe("no-store");expect(r.headers["retry-after"]).toBe("5");expect(r.headers.connection).toBe("close");
  expect(r.body).toBe(head?"":deniedJson);
  // Do not change the existing API response contract or allow browser-only
  // negotiation headers to spread to protocol clients.
  expect(r.headers["content-security-policy"]).toBeUndefined();expect(r.headers.vary).toBeUndefined();
}
function assertHtml(r:Receipt,destination:string) {
  expect(r.code).toBe(503);expect(r.headers["content-type"]).toBe("text/html; charset=utf-8");
  expect(r.headers["cache-control"]).toBe("no-store");expect(r.headers["retry-after"]).toBe("5");expect(r.headers.connection).toBe("close");
  expect(r.headers["x-content-type-options"]).toBe("nosniff");expect(r.headers["referrer-policy"]).toBe("no-referrer");
  expect(r.headers.vary).toBe("Accept, Sec-Fetch-Dest, Sec-Fetch-Mode");
  expect(r.body).toContain('<html lang="en">');expect(r.body).toContain('<meta name="viewport"');
  expect(r.body).toContain("<title>Office temporarily unavailable | PixelOffice</title>");
  expect(r.body).toContain("<main>");expect(r.body).toContain("<h1>Office temporarily unavailable.</h1>");
  expect(r.body.match(/<a\b/g)).toHaveLength(1);expect(r.body).toContain(`<a href="${destination}">Try again</a>`);
  expect(r.body).not.toMatch(/<script\b|<iframe\b|<form\b|<img\b|<link\b|http-equiv|on(?:click|load|error)\s*=|https?:\/\/|url\(/i);
  expect(r.headers.location).toBeUndefined();expect(r.headers["set-cookie"]).toBeUndefined();
  const css=r.body.match(/<style>([\s\S]*?)<\/style>/)?.[1];expect(css).toBeTruthy();
  const hash=createHash("sha256").update(css!,"utf8").digest("base64");
  expect(r.headers["content-security-policy"]).toBe(`default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
}

describe("actual denied Node browser maintenance response",()=>{
  it("serves static accessible HTML for the actual mounted client's exact paths, including one recognized trailing slash, without dispatch",async()=>{
    const f=await fixture();
    try {
      expect(f.mounted).toBe(true);
      const routes=[["/","/"],["/app","/app"],["/app/","/app"],["/studio","/studio"],["/studio/","/studio"],
        ["/privacy","/privacy"],["/privacy/","/privacy"],["/terms","/terms"],["/terms/","/terms"]];
      for(const [raw,destination] of routes)assertHtml(await f.send(raw,browserHeaders),destination);
      const reflected=await f.send("/app",{...browserHeaders,"X-Fixture-Reflection":"<script>alert(1)</script>"});
      assertHtml(reflected,"/app");expect(reflected.body).not.toContain("alert(1)");
      expect(f.requestReceipts).toEqual([]);expect(f.upgradeReceipts).toEqual([]);
    }finally{await f.close()}
  });

  it("requires unambiguous explicit positive HTML negotiation and honors explicit JSON preference and document fetch metadata",async()=>{
    const f=await fixture();
    try {
      const positive:OutgoingHttpHeaders[]=[
        {Accept:"text/html"}, {Accept:"Text/HTML;Q=0.8, application/json;q=0.4"},
        {Accept:"text/html;q=1.000"}, {Accept:"text/html; q=0.9 , application/json; q=0.5"}, {Accept:"text/html,application/json;q=0"},
        {Accept:"text/html;q=0.5,*/*;q=1"}, {Accept:"application/json;q=0.9,text/html"},
        {Accept:"text/html","Sec-Fetch-Dest":"document"},{Accept:"text/html","Sec-Fetch-Mode":"navigate"},browserHeaders,
      ];
      for(const headers of positive)assertHtml(await f.send("/app",headers),"/app");
      const negative:OutgoingHttpHeaders[]=[
        {}, {Accept:"*/*"},{Accept:"text/*"},{Accept:"application/json"},{Accept:"application/xhtml+xml"},
        {Accept:"text/html;q=0,*/*;q=1"},{Accept:"text/html;q=0.000"},
        {Accept:"text/html,application/json"},{Accept:"text/html;q=0.5,application/json;q=0.9"},
        {Accept:"text/html;q=0.7,application/json;q=0.7"},{Accept:"text/html;q=NaN"},{Accept:"text/html;q=1.1"},
        {Accept:"text/html;q =1"},{Accept:"text/html; q= 1"},{Accept:"text/html,application/json;q =0"},
        {Accept:"text/html;q=.5"},{Accept:"text/html;q=0.1234"},{Accept:"text/html;q=00"},
        {Accept:"text/html;q=0;q=1"},{Accept:"text/html;q=0.1;Q=0.2"},{Accept:"text/html;q=\"1\""},
        {Accept:"text/html;q=0,text/html"},{Accept:"text/html,text/html"},{Accept:["text/html;q=0","text/html;q=1"]},
        {Accept:"text/html,application/json;q=0,application/json;q=1"},{Accept:"text/html,"},{Accept:"text/html,malformed"},
        {Accept:"text/html;charset=iso-8859-1"},{Accept:"text/html,*/json"},
        {Accept:"text/html,application/signed-exchange;v="+"x".repeat(4096)},
        {Accept:"text/html","Sec-Fetch-Dest":"empty"},{Accept:"text/html","Sec-Fetch-Dest":"iframe"},
        {Accept:"text/html","Sec-Fetch-Dest":"script"},{Accept:"text/html","Sec-Fetch-Dest":"document, document"},
        {Accept:"text/html","Sec-Fetch-Mode":"cors"},{Accept:"text/html","Sec-Fetch-Mode":"same-origin"},
        {Accept:"text/html","Sec-Fetch-Dest":"document","Sec-Fetch-Mode":"cors"},
      ];
      for(const headers of negative)assertJson(await f.send("/app",headers));
      expect(f.requestReceipts).toEqual([]);
    }finally{await f.close()}
  });

  it("never serves HTML to an API, asset, auth/matchmake, unknown or noncanonical raw target or wrong HTTP method",async()=>{
    const f=await fixture();
    try {
      for(const path of ["/api/auth/config","/api/unknown","/api/health?other=/matchmake/joinOrCreate/office",
        "/api/ready?probe=1","/api//ready","/api/%72eady","/matchmake/joinOrCreate/office","/fixture.js","/assets/main.js","/unknown",
        "/app?return=/privacy","/app?x=%3Cscript%3E","/APP","//app","/app//","/app/./","/app/../studio","/%61pp","/app%2F",
        "/studio//","/privacy?x=1","http://127.0.0.1/app"])assertJson(await f.send(path,browserHeaders));
      for(const method of ["POST","PUT","OPTIONS","DELETE","HEAD"])assertJson(await f.send("/app",browserHeaders,method),method==="HEAD");
      assertJson(await f.send("/api/health",browserHeaders,"HEAD"),true);
      assertJson(await f.send("/api/ready",browserHeaders,"POST"));
      expect(await f.upgrade("/app")).toBe(deniedUpgrade);
      expect(await f.upgrade("/api/health")).toBe(deniedUpgrade);
      expect(f.requestReceipts).toEqual([]);expect(f.upgradeReceipts).toEqual([]);
    }finally{await f.close()}
  });

  it.each(["disabled","missing"] as const)("keeps API JSON when actual static client is %s",async mode=>{
    const f=await fixture(mode);
    try {
      expect(f.mounted).toBe(false);
      if(mode==="missing")expect(f.log.warn).toHaveBeenCalledOnce();
      assertJson(await f.send("/app",browserHeaders));assertJson(await f.send("/",browserHeaders));
      expect(f.requestReceipts).toEqual([]);expect(await f.upgrade("/app")).toBe(deniedUpgrade);
    }finally{await f.close()}
  });

  it("keeps exact GET probes and admitted requests delegated unmodified, including normal API 404 and upgrade",async()=>{
    const f=await fixture();
    try {
      const health=await f.send("/api/health",browserHeaders),ready=await f.send("/api/ready",browserHeaders);
      expect(health.code).toBe(200);expect(health.headers["content-type"]).toMatch(/application\/json/);expect(JSON.parse(health.body)).toEqual({ok:true,ready:false});
      expect(ready.code).toBe(503);expect(JSON.parse(ready.body)).toEqual({ready:false});
      assertJson(await f.send("/api/ready?x=1",browserHeaders));
      expect(f.requestReceipts).toEqual(["GET /api/health","GET /api/ready"]);
      f.setOpen(true);
      const app=await f.send("/app",browserHeaders);expect(app.code).toBe(200);expect(app.body).toBe(appDocument);
      const asset=await f.send("/fixture.js",browserHeaders);expect(asset.body).toBe("fixture asset");
      const unknown=await f.send("/api/unknown",browserHeaders);expect(unknown.code).toBe(404);expect(JSON.parse(unknown.body)).toEqual({error:"Not found"});
      expect((await f.send("/unknown",browserHeaders)).body).toBe(appDocument);
      expect(await f.upgrade("/app")).toBe(admittedUpgrade);
      expect(f.requestReceipts).toEqual(["GET /api/health","GET /api/ready","GET /app","GET /fixture.js","GET /api/unknown","GET /unknown"]);
      expect(f.upgradeReceipts).toEqual(["/app"]);
      f.setOpen(false);assertHtml(await f.send("/app",browserHeaders),"/app");
      expect(f.requestReceipts).toHaveLength(6);
    }finally{await f.close()}
  });
});
