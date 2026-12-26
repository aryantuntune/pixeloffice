import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { companyId } from "../company/identity";
import { OfficeAuthority, type VerifiedOfficeSession } from "../authority/office-authority.service";
import type { OfficeAccess, OfficeAuthorityRepository } from "../authority/office-authority.repository";
import {
  CalendarConsentService, type CalendarConsentResult, type CalendarRequestContext,
  type CalendarConsentStart, type CalendarConsentReceipt,
} from "./calendar-consent.service";
import type { CalendarGrantMutation, CalendarGrantOwner, OwnedCalendarGrants, OwnedCalendarGrant } from "./owned-calendar-grants";

const issuer="https://company.example.test",origin="https://office.example.test",NOW=1_700_000_000_000;
const sub=companyId(issuer,"member"),otherSub=companyId(issuer,"other"),ownerSub=companyId(issuer,"owner");
const id=()=>randomBytes(32).toString("base64url");
const token="synthetic-private-refresh-never-for-browser";
function deferred<T>(){
  let resolve!:(value:T)=>void,reject!:(reason?:unknown)=>void;
  const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};
}
function delivered<T>(result:CalendarConsentResult<T>):T{
  if(result.kind!=="ready")throw Error("Expected guarded delivery, got "+result.kind);
  let value:T|undefined;
  expect(result.deliver(v=>{value=v;})).toBe(true);
  expect(result.deliver(()=>{})).toBe(false);
  return value!;
}
interface Row {revision:string;version:string;intent?:{id:string;login:string;expiresAt:number};grant?:OwnedCalendarGrant}
const allServices:CalendarConsentService[]=[];
const allAuthorities:OfficeAuthority[]=[];
afterEach(()=>{for(const service of allServices.splice(0))service.close();for(const authority of allAuthorities.splice(0))authority.close();vi.useRealTimers();});

function fixture(limits:{maxAttempts?:number;maxRequests?:number;maxRevocations?:number}={}){
  let wall=NOW,mono=1000,authorityRevision=3;
  const records=new Map<string,OfficeAccess>([[sub,{subject:sub,revision:"1",enabled:true}],[otherSub,{subject:otherSub,revision:"2",enabled:true}],[ownerSub,{subject:ownerSub,revision:"3",enabled:true}]]);
  const repo:OfficeAuthorityRepository={
    read:async subject=>records.get(subject)??null,
    readMany:async subjects=>new Map(subjects.filter(s=>records.has(s)).map(s=>[s,records.get(s)!])),
    recordVerifiedAdmission:async()=>{throw Error("No implicit enrollment");},
    change:async request=>{
      const actor=records.get(request.actor.subject),old=records.get(request.target)??null;
      if(request.actor.subject!==ownerSub||!actor?.enabled||actor.revision!==request.actor.revision||request.target===ownerSub)return {kind:"forbidden"};
      if(!old||old.revision!==request.expectedRevision)return {kind:"conflict",current:old};
      if(old.enabled===request.enabled)return {kind:"unchanged",access:old};
      const changed={subject:request.target,revision:String(++authorityRevision),enabled:request.enabled};
      records.set(request.target,changed);await hooks.afterAuthorityChange();
      return {kind:"changed",access:changed};
    },
  };
  const authority=new OfficeAuthority({repository:repo,issuer,roles:{company:subject=>subject===ownerSub?"superadmin":"member"},now:()=>wall,monotonicNow:()=>mono,leaseMs:30_000});
  allAuthorities.push(authority);
  const rows=new Map<string,Row>();
  const hooks={
    beforeBeginMatch:async()=>{},
    afterBegin:async()=>{},
    beforeProve:async()=>{},
    afterProof:async()=>{},
    afterAuthorityChange:async()=>{},
    beforeInstall:async()=>{},
    afterInstall:async()=>{},
    afterDisconnectFence:async()=>{},
    afterDisconnect:async()=>{},
    beforeStatus:async()=>{},
    afterStatus:async()=>{},
    cancel:async()=>{},
    redeem:async(_code:string,_signal:AbortSignal)=>({refreshToken:token,scope:"calendar.readonly"}),
  };
  const stats={begin:0,prove:0,install:0,disconnect:0,cancel:0,provider:0};
  const status=(row?:Row)=>({connected:!!row?.grant,version:row?.version??null});
  const rowFor=(o:CalendarGrantOwner)=>{const r=rows.get(o.subject);return r?.revision===o.officeRevision?r:undefined;};
  const current=(o:CalendarGrantOwner)=>o.current()&&records.get(o.subject)?.enabled===true&&records.get(o.subject)?.revision===o.officeRevision;
  const denied=():CalendarGrantMutation=>({kind:"denied"});
  const grants:OwnedCalendarGrants={
    status:async o=>{await hooks.beforeStatus();const result:CalendarGrantMutation=current(o)?{kind:"ok",status:status(rowFor(o))}:denied();await hooks.afterStatus();return result;},
    begin:async(o,expected,i,beforeChange)=>{
      stats.begin++;await hooks.beforeBeginMatch();
      if(!current(o))return denied();
      const old=rowFor(o);
      if(status(old).version!==expected)return {kind:"conflict",status:status(old)};
      if(beforeChange&&!beforeChange()||!current(o))return denied();
      const row={...(old??{revision:o.officeRevision}),version:id(),intent:{id:i.id,login:o.officeLoginId,expiresAt:i.expiresAt}};
      rows.set(o.subject,row);const snapshot=status(row);
      await hooks.afterBegin();return {kind:"ok",status:snapshot};
    },
    intentCurrent:async(o,intentId)=>{
      stats.prove++;await hooks.beforeProve();
      const r=rowFor(o),proved=current(o)&&r?.intent?.id===intentId&&r.intent.login===o.officeLoginId&&r.intent.expiresAt>wall;
      await hooks.afterProof();return proved;
    },
    install:async(o,intentId,secret,beforeChange)=>{
      stats.install++;await hooks.beforeInstall();
      if(!current(o))return denied();
      const old=rowFor(o);
      if(old?.intent?.id!==intentId||old.intent.login!==o.officeLoginId)return {kind:"conflict",status:status(old)};
      if(old.intent.expiresAt<=wall)return denied();
      if(beforeChange&&!beforeChange()||!current(o))return denied();
      const grant={...secret,connectedAtMs:wall,subject:o.subject,revision:o.officeRevision,version:id()};
      const row={revision:o.officeRevision,version:id(),grant};
      rows.set(o.subject,row);
      await hooks.afterInstall();return {kind:"ok",status:status(row)};
    },
    disconnect:async(o,expected,beforeChange)=>{
      stats.disconnect++;if(!current(o))return denied();
      const old=rowFor(o);
      if(status(old).version!==expected)return {kind:"conflict",status:status(old)};
      if(!old||(!old.intent&&!old.grant))return {kind:"ok",status:status(old)};
      if(beforeChange&&!beforeChange()||!current(o))return denied();
      await hooks.afterDisconnectFence();
      if(!current(o))return denied();
      const row={revision:o.officeRevision,version:id()};rows.set(o.subject,row);
      await hooks.afterDisconnect();
      return {kind:"ok",status:status(row)};
    },
    cancelIntent:async i=>{
      stats.cancel++;await hooks.cancel();const old=rows.get(i.subject);
      if(old?.revision!==i.revision||old.intent?.id!==i.id||old.intent.login!==i.loginId)return false;
      rows.set(i.subject,{revision:old.revision,version:id(),grant:old.grant});return true;
    },
    readGrant:async subject=>rows.get(subject)?.grant??null,
    retireGrant:async()=>false,
    connectedSubjects:async()=>({subjects:[],next:null}),
  };
  const quarantine=vi.fn();
  const provider={offer:(state:string)=>({authorizationUrl:"https://calendar-fixture.example.test/authorize?state="+state,
    redeem:(code:string,signal:AbortSignal)=>{stats.provider++;return hooks.redeem(code,signal);}})};
  const make=()=>{const service=new CalendarConsentService({origin,authority,grants,provider,quarantine,now:()=>wall,monotonicNow:()=>mono,...limits});allServices.push(service);return service;};
  const service=make();
  const verified=(subject=sub,revision=subject===sub?"1":"2"):VerifiedOfficeSession=>({sub:subject,officeRevision:revision,officeLoginId:id(),role:subject===ownerSub?"superadmin":"member",exp:NOW/1000+600});
  const context=(v:VerifiedOfficeSession):CalendarRequestContext=>({origin,verified:v});
  const a=context(verified()),b=context(verified()),other=context(verified(otherSub)),boss=verified(ownerSub,"3");
  const start=async(ctx=a,version?:string|null,s=service)=>{
    const expected=version===undefined?delivered(await s.status(ctx)).version:version;
    return delivered(await s.start(ctx,expected));
  };
  const callback=async(attempt:CalendarConsentStart,s=service)=>delivered(await s.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"}));
  const finish=async(attempt:CalendarConsentStart,receipt:CalendarConsentReceipt,ctx=a,s=service)=>
    delivered(await s.finish(ctx,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket));
  return {service,make,authority,provider,grants,records,rows,stats,hooks,quarantine,a,b,other,boss,verified,context,start,callback,finish,
    advance:(ms:number,stall=false)=>{mono+=ms;if(!stall)wall+=ms;}};
}

describe("enterprise Calendar consent lifecycle, actual authority leases + synthetic provider/store",()=>{
  it("requires same origin and stamped current authority, never returns a refresh secret, isolates subjects and preserves accepted grant on owner logout",async()=>{
    const f=fixture();
    expect(await f.service.start({...f.a,origin:"https://wrong.example.test"},null)).toEqual({kind:"denied"});
    expect(await f.service.start({...f.a,verified:{...f.a.verified,officeLoginId:undefined}},null)).toEqual({kind:"denied"});
    const attempt=await f.start();
    expect(JSON.stringify(attempt)).not.toContain(token);
    expect(await f.service.callback(attempt.state,id(),{code:"synthetic-code"})).toEqual({kind:"denied"});
    expect(f.stats.provider).toBe(0);
    const receipt=await f.callback(attempt);
    expect(JSON.stringify(receipt)).not.toContain(token);
    expect(await f.service.finish(f.a,attempt.state,attempt.browserProof,id(),receipt.ticket)).toEqual({kind:"denied"});
    expect(await f.service.finish(f.b,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket)).toEqual({kind:"denied"});
    expect(await f.service.finish(f.other,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket)).toEqual({kind:"denied"});
    expect((await f.finish(attempt,receipt)).connected).toBe(true);
    expect(f.stats.provider).toBe(1);expect(f.stats.install).toBe(1);
    expect(delivered(await f.service.status(f.b)).connected).toBe(true);
    expect(delivered(await f.service.status(f.other)).connected).toBe(false);
    f.service.retireLogin(f.a.verified);
    expect(await f.service.status(f.a)).toEqual({kind:"denied"});
    expect(delivered(await f.service.status(f.b)).connected).toBe(true);
    expect(JSON.stringify(delivered(await f.service.status(f.b)))).not.toContain(token);
    expect(f.rows.get(sub)?.grant?.refreshToken).toBe(token);
  });

  it("consumes provider callback exactly once and aborts a held exchange after exact subject disconnect",async()=>{
    const f=fixture(),attempt=await f.start(),expected=delivered(await f.service.status(f.a)).version;
    const entered=deferred<AbortSignal>(),reply=deferred<{refreshToken:string;scope:string}>();
    f.hooks.redeem=async(_code,signal)=>{entered.resolve(signal);return reply.promise;};
    const pending=f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    const signal=await entered.promise;
    expect(await f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"})).toEqual({kind:"denied"});
    expect(delivered(await f.service.disconnect(f.b,expected)).connected).toBe(false);
    expect(signal.aborted).toBe(true);
    reply.resolve({refreshToken:token,scope:"calendar.readonly"});
    expect(await pending).toEqual({kind:"unavailable"});
    expect(f.stats.provider).toBe(1);expect(f.stats.install).toBe(0);expect(f.rows.get(sub)?.grant).toBeUndefined();
  });

  it.each(["rolled back","committed"] as const)("consumes every earlier local receipt when a matched disconnect has unknown %s outcome",async outcome=>{
    const f=fixture(),existing=await f.start(f.b);
    await f.finish(existing,await f.callback(existing),f.b);
    const accepted=f.rows.get(sub)!.grant,attempt=await f.start(f.a),receipt=await f.callback(attempt);
    const expected=delivered(await f.service.status(f.b)).version,installs=f.stats.install,cancels=f.stats.cancel;
    if(outcome==="rolled back")f.hooks.afterDisconnectFence=async()=>{throw Error("synthetic rollback with lost response");};
    else f.hooks.afterDisconnect=async()=>{throw Error("synthetic committed disconnect with lost response");};
    expect(await f.service.disconnect(f.b,expected)).toEqual({kind:"unavailable"});
    expect(await f.service.finish(f.a,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket)).toEqual({kind:"denied"});
    expect(f.stats.install).toBe(installs);expect(f.stats.disconnect).toBe(1);
    expect(f.stats.cancel).toBe(cancels+1); // exact old intent cleanup only
    expect(f.rows.get(sub)?.intent).toBeUndefined();
    expect(f.rows.get(sub)?.grant).toBe(outcome==="rolled back"?accepted:undefined);
    expect(delivered(await f.service.status(f.b)).connected).toBe(outcome==="rolled back");
  });

  it("retires earlier local proof on a matched disconnect whose caller is retired before commit",async()=>{
    const f=fixture(),attempt=await f.start(f.a),receipt=await f.callback(attempt);
    const expected=delivered(await f.service.status(f.b)).version;
    f.hooks.afterDisconnectFence=async()=>{f.service.retireLogin(f.b.verified);};
    expect(await f.service.disconnect(f.b,expected)).toEqual({kind:"denied"});
    expect(await f.service.finish(f.a,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket)).toEqual({kind:"denied"});
    expect(f.stats.install).toBe(0);expect(f.stats.disconnect).toBe(1);
    expect(f.rows.get(sub)?.intent).toBeUndefined();
  });

  it("aborts a held external exchange when disconnect matched but its rollback outcome is unknown",async()=>{
    const f=fixture(),existing=await f.start(f.b);
    await f.finish(existing,await f.callback(existing),f.b);
    const accepted=f.rows.get(sub)!.grant,attempt=await f.start(f.a);
    const entered=deferred<AbortSignal>(),reply=deferred<{refreshToken:string;scope:string}>(),installs=f.stats.install;
    f.hooks.redeem=async(_code,signal)=>{entered.resolve(signal);return reply.promise;};
    const pending=f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    const signal=await entered.promise;
    const expected=delivered(await f.service.status(f.b)).version;
    f.hooks.afterDisconnectFence=async()=>{throw Error("synthetic rollback with lost response");};
    expect(await f.service.disconnect(f.b,expected)).toEqual({kind:"unavailable"});
    expect(signal.aborted).toBe(true);
    reply.resolve({refreshToken:token,scope:"calendar.readonly"});
    expect(await pending).toEqual({kind:"unavailable"});
    expect(f.stats.install).toBe(installs);expect(f.stats.disconnect).toBe(1);
    expect(f.rows.get(sub)?.intent).toBeUndefined();expect(f.rows.get(sub)?.grant).toBe(accepted);
  });

  it("late unknown matched disconnect cannot retire a later proven consent whose begin was already in flight",async()=>{
    const f=fixture(),old=await f.start(f.a),receipt=await f.callback(old);
    const expected=delivered(await f.service.status(f.b)).version;
    const beginEntered=deferred<void>(),beginLock=deferred<void>(),disconnectEntered=deferred<void>(),disconnectReply=deferred<void>();
    f.hooks.beforeBeginMatch=async()=>{beginEntered.resolve();await beginLock.promise;};
    const beginning=f.service.start(f.b,expected);await beginEntered.promise;
    // The older disconnect matches under the lock, then rolls back; its
    // response is delayed after the lock releases, allowing the queued begin.
    f.hooks.afterDisconnectFence=async()=>{disconnectEntered.resolve();await disconnectReply.promise;throw Error("synthetic rollback response lost");};
    const disconnect=f.service.disconnect(f.a,expected);await disconnectEntered.promise;
    beginLock.resolve();const newer=delivered(await beginning);
    disconnectReply.resolve();expect(await disconnect).toEqual({kind:"unavailable"});
    expect(await f.service.finish(f.a,old.state,old.browserProof,old.tabProof,receipt.ticket)).toEqual({kind:"denied"});
    expect((await f.finish(newer,await f.callback(newer),f.b)).connected).toBe(true);
  });

  it("stale start or disconnect cannot evict a valid pending attempt; newer successful intent supersedes older callback",async()=>{
    const f=fixture(),old=await f.start(),oldVersion=delivered(await f.service.status(f.a)).version;
    expect(await f.service.start(f.b,null)).toEqual({kind:"conflict"});
    const newer=await f.start(f.b,oldVersion);
    expect(await f.service.callback(old.state,old.browserProof,{code:"synthetic-code"})).toEqual({kind:"denied"});
    expect(await f.service.disconnect(f.a,oldVersion)).toEqual({kind:"conflict"});
    expect(f.stats.provider).toBe(0);
    expect((await f.finish(newer,await f.callback(newer),f.b)).connected).toBe(true);
    expect(f.stats.provider).toBe(1);
  });

  it("late older successful begin response cannot replace a newer already confirmed intent",async()=>{
    const f=fixture(),held=deferred<void>(),entered=deferred<void>();
    let count=0;
    f.hooks.afterBegin=async()=>{if(++count===1){entered.resolve();await held.promise;}};
    const older=f.service.start(f.a,null);
    await entered.promise;
    const newer=await f.start(f.b,delivered(await f.service.status(f.b)).version);
    held.resolve();
    expect(await older).toEqual({kind:"unavailable"});
    expect((await f.finish(newer,await f.callback(newer),f.b)).connected).toBe(true);
  });

  it("an uncertain older begin response cannot retire a later proven newer pending intent",async()=>{
    const f=fixture(),held=deferred<void>(),entered=deferred<void>();let count=0;
    f.hooks.afterBegin=async()=>{if(++count===1){entered.resolve();await held.promise;throw Error("synthetic older COMMIT response lost");}};
    const older=f.service.start(f.a,null);await entered.promise;
    const newer=await f.start(f.b,delivered(await f.service.status(f.b)).version);
    held.resolve();expect(await older).toEqual({kind:"unavailable"});
    expect((await f.finish(newer,await f.callback(newer),f.b)).connected).toBe(true);
  });

  it("rejects malformed or secret-bearing authorization URLs without beginning consent or evicting the valid older tab",async()=>{
    const f=fixture(),old=await f.start(),valid=f.provider.offer,expected=delivered(await f.service.status(f.a)).version;
    const calls=f.stats.begin;
    f.provider.offer=state=>({...valid(state),authorizationUrl:"https://calendar-fixture.example.test/authorize?state="+state+"&client_secret=synthetic-secret"});
    expect(await f.service.start(f.b,expected)).toEqual({kind:"unavailable"});
    expect(f.stats.begin).toBe(calls);
    f.provider.offer=valid;
    expect((await f.finish(old,await f.callback(old))).connected).toBe(true);
  });

  it("rechecks exact durable pending intent before any provider call, including a superseded late-store receipt",async()=>{
    const f=fixture(),attempt=await f.start();
    const row=f.rows.get(sub)!;row.intent={...row.intent!,id:id()};row.version=id();
    expect(await f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"})).toEqual({kind:"unavailable"});
    expect(f.stats.provider).toBe(0);
    expect(f.stats.install).toBe(0);
  });

  it("rechecks intent after asynchronous provider response before accepting a tab receipt",async()=>{
    const f=fixture(),attempt=await f.start();
    f.hooks.redeem=async()=>{const row=f.rows.get(sub)!;row.intent={...row.intent!,id:id()};row.version=id();return {refreshToken:token,scope:"calendar.readonly"};};
    expect(await f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"})).toEqual({kind:"unavailable"});
    expect(f.stats.provider).toBe(1);expect(f.stats.install).toBe(0);
  });

  it("protects the final intent check and dispatch from concurrent begin/disconnect without evicting the valid callback",async()=>{
    const f=fixture(),attempt=await f.start(),expected=delivered(await f.service.status(f.a)).version;
    const entered=deferred<void>(),hold=deferred<void>();let calls=0;
    f.hooks.beforeProve=async()=>{if(++calls===1){entered.resolve();await hold.promise;}};
    const pending=f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    await entered.promise;
    expect(await f.service.start(f.b,expected)).toEqual({kind:"conflict"});
    expect(await f.service.disconnect(f.b,expected)).toEqual({kind:"conflict"});
    expect(f.stats.provider).toBe(0);
    hold.resolve();
    expect((await f.finish(attempt,delivered(await pending))).connected).toBe(true);
  });

  it("authority offboarding during held durable intent lookup retires owner before provider dispatch",async()=>{
    const f=fixture(),attempt=await f.start(),entered=deferred<void>(),hold=deferred<void>();
    f.hooks.beforeProve=async()=>{entered.resolve();await hold.promise;};
    const pending=f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    await entered.promise;
    f.records.set(sub,{subject:sub,revision:"3",enabled:false});await f.authority.refresh();
    hold.resolve();
    expect(await pending).toEqual({kind:"unavailable"});
    expect(f.stats.provider).toBe(0);expect(f.stats.install).toBe(0);
  });

  it("retired login during held grant installation cannot dispatch a stale commit or cancel a sibling accepted grant",async()=>{
    const f=fixture(),existing=await f.start(f.b);
    expect((await f.finish(existing,await f.callback(existing),f.b)).connected).toBe(true);
    const attempt=await f.start(f.a),receipt=await f.callback(attempt);
    const entered=deferred<void>(),hold=deferred<void>();
    f.hooks.beforeInstall=async()=>{entered.resolve();await hold.promise;};
    const pending=f.service.finish(f.a,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket);
    await entered.promise;f.service.retireLogin(f.a.verified);hold.resolve();
    expect((await pending).kind).not.toBe("ready");
    expect(delivered(await f.service.status(f.b)).connected).toBe(true);
    expect(f.rows.get(sub)?.grant?.refreshToken).toBe(token);
  });

  it("uncertain committed install never retries nor acknowledges success; sibling reads durable status",async()=>{
    const f=fixture(),attempt=await f.start(),receipt=await f.callback(attempt);
    f.hooks.afterInstall=async()=>{throw Error("synthetic uncertain commit");};
    expect(await f.service.finish(f.a,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket)).toEqual({kind:"unavailable"});
    expect(await f.service.finish(f.a,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket)).toEqual({kind:"denied"});
    expect(f.stats.install).toBe(1);expect(f.quarantine.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(delivered(await f.service.status(f.b)).connected).toBe(true);
  });

  it("one-use receipt and status delivery is fenced at synchronous serialization after local logout",async()=>{
    const f=fixture(),startResult=await f.service.start(f.a,null);
    if(startResult.kind!=="ready")throw Error();
    f.service.retireLogin(f.a.verified);
    const serialize=vi.fn();
    expect(startResult.deliver(serialize)).toBe(false);expect(serialize).not.toHaveBeenCalled();
    const status=await f.service.status(f.b);
    if(status.kind!=="ready")throw Error();
    f.service.retireLogin(f.b.verified);
    expect(status.deliver(serialize)).toBe(false);expect(serialize).not.toHaveBeenCalled();
  });

  it("quarantines private grant caches before dispatch and again at confirmed durable install/disconnect",async()=>{
    const f=fixture(),attempt=await f.start(),receipt=await f.callback(attempt);
    f.hooks.beforeInstall=async()=>{expect(f.quarantine).toHaveBeenCalledTimes(0);};
    f.hooks.afterInstall=async()=>{expect(f.quarantine).toHaveBeenCalledTimes(1);};
    expect((await f.finish(attempt,receipt)).connected).toBe(true);
    expect(f.quarantine).toHaveBeenCalledTimes(2);
    const current=delivered(await f.service.status(f.b)).version;
    expect(delivered(await f.service.disconnect(f.b,current)).connected).toBe(false);
    expect(f.quarantine).toHaveBeenCalledTimes(4);
  });

  it("withdraws a completed install delivery when a later valid disconnect supersedes it",async()=>{
    const f=fixture(),attempt=await f.start(),receipt=await f.callback(attempt);
    const result=await f.service.finish(f.a,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket);
    if(result.kind!=="ready")throw Error();
    const expected=delivered(await f.service.status(f.b)).version;
    expect(delivered(await f.service.disconnect(f.b,expected)).connected).toBe(false);
    const serialize=vi.fn();expect(result.deliver(serialize)).toBe(false);expect(serialize).not.toHaveBeenCalled();
  });

  it("expires consent with stalled UTC and expiring monotonic deadline; no restart recovery of pending browser proof",async()=>{
    const f=fixture(),attempt=await f.start();
    const restarted=f.make();
    expect(await restarted.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"})).toEqual({kind:"denied"});
    for(let i=0;i<36;i++){f.advance(5000,true);await f.authority.refresh();}
    expect(await f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"})).toEqual({kind:"denied"});
    expect(f.stats.provider).toBe(0);
  });

  it("fails closed at attempt, request and revocation capacity without evicting a valid pending attempt",async()=>{
    const f=fixture({maxAttempts:1,maxRequests:2,maxRevocations:1}),attempt=await f.start();
    expect(await f.service.start(f.other,null)).toEqual({kind:"unavailable"});
    const entered=deferred<void>(),held=deferred<void>();let calls=0;
    f.hooks.beforeStatus=async()=>{if(++calls===2)entered.resolve();await held.promise;};
    const a=f.service.status(f.a),b=f.service.status(f.b);await entered.promise;
    expect(await f.service.status(f.other)).toEqual({kind:"unavailable"});
    held.resolve();delivered(await a);delivered(await b);
    expect((await f.finish(attempt,await f.callback(attempt))).connected).toBe(true);
    f.service.retireLogin(f.a.verified);f.service.retireLogin(f.b.verified);
    expect(await f.service.status(f.other)).toEqual({kind:"unavailable"});
    expect(f.rows.get(sub)?.grant).toBeDefined();
  });

  it("refuses malformed status/secret-bearing DTO evidence and quarantines private cache",async()=>{
    const f=fixture();
    f.grants.status=async()=>({kind:"ok",status:{connected:false,version:null,refreshToken:token} as unknown as {connected:boolean;version:string|null}});
    expect(await f.service.status(f.a)).toEqual({kind:"unavailable"});
    expect(f.quarantine).toHaveBeenCalledWith(sub);
  });

  it("authority changes between successful storage read and actual response serialization fail closed",async()=>{
    const f=fixture(),status=await f.service.status(f.a);
    if(status.kind!=="ready")throw Error();
    f.records.set(sub,{subject:sub,revision:"4",enabled:false});await f.authority.refresh();
    const serialize=vi.fn();
    expect(status.deliver(serialize)).toBe(false);expect(serialize).not.toHaveBeenCalled();
    expect(f.quarantine).toHaveBeenCalledWith(sub);
  });

  it("retains no abandoned tab-proof delivery beyond the bounded delivery timeout",async()=>{
    vi.useFakeTimers();
    const f=fixture({maxAttempts:1}),result=await f.service.start(f.a,null);
    if(result.kind!=="ready")throw Error();
    await vi.advanceTimersByTimeAsync(2000);
    expect(result.deliver(()=>{})).toBe(false);
    expect((await f.start(f.b)).state).toHaveLength(43);
  });

  it("expires an exchanged receipt before installation even while the authority lease stays renewed",async()=>{
    const f=fixture(),attempt=await f.start(),receipt=await f.callback(attempt);
    for(let i=0;i<6;i++){f.advance(5000,true);await f.authority.refresh();}
    expect(await f.service.finish(f.a,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket)).toEqual({kind:"denied"});
    expect(f.stats.install).toBe(0);
  });

  it("checks delivery deadlines with only monotonic clock progress, before withheld cleanup timers run",async()=>{
    const f=fixture(),serialize=vi.fn();
    const status=await f.service.status(f.a);
    if(status.kind!=="ready")throw Error();
    f.advance(2000,true);
    expect(status.deliver(serialize)).toBe(false);
    const pending=await f.service.start(f.a,null);
    if(pending.kind!=="ready")throw Error();
    f.advance(2000,true);
    expect(pending.deliver(serialize)).toBe(false);
    const retry=await f.start(f.b);
    const receipt=await f.service.callback(retry.state,retry.browserProof,{code:"synthetic-code"});
    if(receipt.kind!=="ready")throw Error();
    f.advance(2000,true);
    expect(receipt.deliver(serialize)).toBe(false);
    expect(serialize).not.toHaveBeenCalled();
    expect(f.stats.install).toBe(0);
  });

  it("snapshots the validated provider code before the durable intent await",async()=>{
    const f=fixture(),attempt=await f.start(),entered=deferred<void>(),hold=deferred<void>();
    let proves=0;
    f.hooks.beforeProve=async()=>{if(++proves===1){entered.resolve();await hold.promise;}};
    f.hooks.redeem=async code=>{expect(code).toBe("original-code");return {refreshToken:token,scope:"calendar.readonly"};};
    const response={code:"original-code"};
    const pending=f.service.callback(attempt.state,attempt.browserProof,response);
    await entered.promise;response.code="replacement-code";hold.resolve();
    expect(delivered(await pending).ticket).toHaveLength(43);
  });

  it("does not dispatch a provider exchange after a held durable intent check crosses its monotonic deadline",async()=>{
    const f=fixture(),attempt=await f.start(),entered=deferred<void>(),hold=deferred<void>();
    f.hooks.beforeProve=async()=>{entered.resolve();await hold.promise;};
    const result=f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    await entered.promise;
    f.advance(5000,true); // no fake-timer advancement / no elapsed real five seconds
    hold.resolve();
    expect(await result).toEqual({kind:"unavailable"});
    expect(f.stats.provider).toBe(0);expect(f.stats.install).toBe(0);
  });

  it("rejects an exchange result at the monotonic deadline even before delayed abort timer fires",async()=>{
    const f=fixture(),attempt=await f.start(),entered=deferred<AbortSignal>(),reply=deferred<{refreshToken:string;scope:string}>();
    f.hooks.redeem=async(_code,signal)=>{entered.resolve(signal);return reply.promise;};
    const result=f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    const signal=await entered.promise;
    f.advance(5000,true);
    expect(signal.aborted).toBe(false); // real cleanup timer has not fired
    reply.resolve({refreshToken:token,scope:"calendar.readonly"});
    expect(await result).toEqual({kind:"unavailable"});
    expect(signal.aborted).toBe(true);expect(f.stats.install).toBe(0);
  });

  it("does not release a receipt after the post-provider durable intent check crosses the exchange deadline",async()=>{
    const f=fixture(),attempt=await f.start(),entered=deferred<void>(),hold=deferred<void>();
    let calls=0;
    f.hooks.beforeProve=async()=>{if(++calls===2){entered.resolve();await hold.promise;}};
    const result=f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    await entered.promise;
    f.advance(5000,true);hold.resolve();
    expect(await result).toEqual({kind:"unavailable"});
    expect(f.stats.provider).toBe(1);expect(f.stats.install).toBe(0);
  });

  it("stale CAS and a known no-op disconnect leave a healthy accepted grant cache and earlier status receipt intact",async()=>{
    const f=fixture(),attempt=await f.start();
    const connected=await f.finish(attempt,await f.callback(attempt));
    const prior=await f.service.status(f.a);
    const quarantineBefore=f.quarantine.mock.calls.length;
    expect(await f.service.start(f.b,id())).toEqual({kind:"conflict"});
    expect(await f.service.disconnect(f.b,id())).toEqual({kind:"conflict"});
    expect(f.quarantine).toHaveBeenCalledTimes(quarantineBefore);
    expect(delivered(prior)).toEqual(connected);
    const beforeNoOp=await f.service.status(f.other);
    expect(delivered(await f.service.disconnect(f.other,null))).toEqual({connected:false,version:null});
    expect(delivered(beforeNoOp)).toEqual({connected:false,version:null});
    expect(f.quarantine).toHaveBeenCalledTimes(quarantineBefore);
    // A real same-subject change still invalidates a stale status receipt
    // and quarantines before SQL and after confirmed change.
    const previous=await f.service.status(f.b);
    expect(delivered(await f.service.disconnect(f.b,connected.version)).connected).toBe(false);
    if(previous.kind!=="ready")throw Error();
    expect(previous.deliver(()=>{})).toBe(false);
    expect(f.quarantine).toHaveBeenCalledTimes(quarantineBefore+2);
  });

  it("matched begin changes status epoch, while a stale install intent cannot quarantine an accepted newer grant",async()=>{
    const f=fixture(),existing=await f.start(f.b),connected=await f.finish(existing,await f.callback(existing),f.b);
    const before=await f.service.status(f.a);
    const next=await f.start(f.a,connected.version);
    if(before.kind!=="ready")throw Error();
    expect(before.deliver(()=>{})).toBe(false);
    const receipt=await f.callback(next);
    const row=f.rows.get(sub)!;row.intent={...row.intent!,id:id()};row.version=id();
    const stillCurrent=await f.service.status(f.b);
    const calls=f.quarantine.mock.calls.length,cancels=f.stats.cancel;
    expect(await f.service.finish(f.a,next.state,next.browserProof,next.tabProof,receipt.ticket)).toEqual({kind:"conflict"});
    expect(delivered(stillCurrent)).toEqual({connected:true,version:row.version});
    await Promise.resolve();
    expect(f.stats.cancel).toBe(cancels); // exact known mismatch needs no cleanup SQL
    expect(f.quarantine).toHaveBeenCalledTimes(calls);
    expect(f.rows.get(sub)?.grant?.refreshToken).toBe(token);
    expect(await f.service.finish(f.a,next.state,next.browserProof,next.tabProof,receipt.ticket)).toEqual({kind:"denied"});
  });

  it("bounds a hung provider exchange and ignores late results without installing a grant",async()=>{
    vi.useFakeTimers();
    const f=fixture(),attempt=await f.start(),entered=deferred<AbortSignal>(),reply=deferred<{refreshToken:string;scope:string}>();
    f.hooks.redeem=async(_code,signal)=>{entered.resolve(signal);return reply.promise;};
    const pending=f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    const signal=await entered.promise;
    await vi.advanceTimersByTimeAsync(5000);
    expect(signal.aborted).toBe(true);expect(await pending).toEqual({kind:"unavailable"});
    reply.resolve({refreshToken:token,scope:"calendar.readonly"});
    await Promise.resolve();expect(f.stats.install).toBe(0);
  });
});


describe("actual consent operations fenced by local authority mutation",()=>{
  it("dispatches no provider request and serializes no old status when a pre-change durable proof reply crosses a committed disable before acknowledgement",async()=>{
    const f=fixture(),attempt=await f.start(),oldStatus=await f.service.status(f.a);
    if(oldStatus.kind!=="ready")throw Error();
    const proofSeen=deferred<void>(),proofReply=deferred<void>(),committed=deferred<void>(),changeReply=deferred<void>();
    f.hooks.afterProof=async()=>{proofSeen.resolve();await proofReply.promise;};
    f.hooks.afterAuthorityChange=async()=>{committed.resolve();await changeReply.promise;};
    const callback=f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});await proofSeen.promise;
    const mutation=f.authority.change(f.boss,sub,"1",false);await committed.promise;
    expect(f.records.get(sub)?.enabled).toBe(false);
    const serialize=vi.fn(),deliveredOld=oldStatus.deliver(serialize);
    proofReply.resolve();const result=await callback;
    changeReply.resolve();expect((await mutation).kind).toBe("changed");
    expect(deliveredOld).toBe(false);expect(serialize).not.toHaveBeenCalled();
    expect(f.stats.provider).toBe(0);expect(f.stats.install).toBe(0);expect(result).toEqual({kind:"unavailable"});
    expect(await f.service.status(f.a)).toEqual({kind:"unavailable"});
  });

  it("withdraws a held status snapshot even across a completed unrelated owner change; a fresh explicit read still works",async()=>{
    const f=fixture(),seen=deferred<void>(),reply=deferred<void>();
    f.hooks.afterStatus=async()=>{seen.resolve();await reply.promise;};
    const pending=f.service.status(f.a);await seen.promise;
    expect((await f.authority.change(f.boss,otherSub,"2",false)).kind).toBe("changed");
    reply.resolve();expect(await pending).toEqual({kind:"unavailable"});
    expect(delivered(await f.service.status(f.a))).toEqual({connected:false,version:null});
  });

  it("does not expose a begun consent URL after the exact operation crossed an unrelated authority change",async()=>{
    const f=fixture(),seen=deferred<void>(),reply=deferred<void>();
    f.hooks.afterBegin=async()=>{seen.resolve();await reply.promise;};
    const pending=f.service.start(f.a,null);await seen.promise;
    expect((await f.authority.change(f.boss,otherSub,"2",false)).kind).toBe("changed");
    reply.resolve();expect(await pending).toEqual({kind:"unavailable"});
    expect(f.rows.get(sub)?.intent).toBeUndefined();expect(f.stats.provider).toBe(0);
    const newAttempt=await f.start();expect(newAttempt.state).toHaveLength(43);
  });

  it("rejects a callback receipt at actual one-use delivery after a local owner change began, even if grant result was already returned",async()=>{
    const f=fixture(),attempt=await f.start();
    const result=await f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    if(result.kind!=="ready")throw Error();
    const committed=deferred<void>(),reply=deferred<void>();
    f.hooks.afterAuthorityChange=async()=>{committed.resolve();await reply.promise;};
    const mutation=f.authority.change(f.boss,otherSub,"2",false);await committed.promise;
    const serialize=vi.fn(),received=result.deliver(serialize);
    reply.resolve();expect((await mutation).kind).toBe("changed");
    expect(received).toBe(false);expect(serialize).not.toHaveBeenCalled();
    expect(f.stats.provider).toBe(1);expect(f.stats.install).toBe(0);
    expect(await f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"})).toEqual({kind:"denied"});
  });

  it("does not acknowledge or replay an accepted install whose response crosses an unrelated authority change",async()=>{
    const f=fixture(),attempt=await f.start(),receipt=await f.callback(attempt),committed=deferred<void>(),reply=deferred<void>();
    f.hooks.afterInstall=async()=>{committed.resolve();await reply.promise;};
    const finish=f.service.finish(f.a,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket);await committed.promise;
    expect(f.rows.get(sub)?.grant).toBeDefined();
    expect((await f.authority.change(f.boss,otherSub,"2",false)).kind).toBe("changed");
    reply.resolve();expect(await finish).toEqual({kind:"unavailable"});
    expect(await f.service.finish(f.a,attempt.state,attempt.browserProof,attempt.tabProof,receipt.ticket)).toEqual({kind:"denied"});
    expect(f.stats.install).toBe(1);expect(delivered(await f.service.status(f.b)).connected).toBe(true);
  });

  it("does not acknowledge or replay a committed disconnect whose durable result crosses an unrelated authority change",async()=>{
    const f=fixture(),attempt=await f.start(),connected=await f.finish(attempt,await f.callback(attempt));
    const committed=deferred<void>(),reply=deferred<void>();
    f.hooks.afterDisconnect=async()=>{committed.resolve();await reply.promise;};
    const pending=f.service.disconnect(f.b,connected.version);await committed.promise;
    expect(f.rows.get(sub)?.grant).toBeUndefined();
    expect((await f.authority.change(f.boss,otherSub,"2",false)).kind).toBe("changed");
    reply.resolve();expect(await pending).toEqual({kind:"unavailable"});
    expect(f.stats.disconnect).toBe(1);expect(delivered(await f.service.status(f.a)).connected).toBe(false);
  });

  it("expires the individual held operation even while the exact authority lease is continuously refreshed",async()=>{
    const f=fixture(),seen=deferred<void>(),reply=deferred<void>();
    f.hooks.afterStatus=async()=>{seen.resolve();await reply.promise;};
    const pending=f.service.status(f.a);await seen.promise;
    for(let i=0;i<6;i++){f.advance(5000,true);expect(await f.authority.refresh()).toBe(true);}
    reply.resolve();expect(await pending).toEqual({kind:"unavailable"});
    expect(delivered(await f.service.status(f.a))).toEqual({connected:false,version:null});
  });

  it("preserves the deliberate long consent window, with fresh callback and finish operations after unrelated changes",async()=>{
    const f=fixture(),attempt=await f.start();
    for(let i=0;i<24;i++){f.advance(5000,true);expect(await f.authority.refresh()).toBe(true);}
    const committed=deferred<void>(),reply=deferred<void>();
    f.hooks.afterAuthorityChange=async()=>{committed.resolve();await reply.promise;};
    const changing=f.authority.change(f.boss,otherSub,"2",false);await committed.promise;
    const blocked=await f.service.callback(attempt.state,attempt.browserProof,{code:"synthetic-code"});
    reply.resolve();expect((await changing).kind).toBe("changed");
    expect(blocked).toEqual({kind:"unavailable"});expect(f.stats.provider).toBe(0);
    // No provider call was dispatched; the user can explicitly retry the
    // still-valid pending attempt after unrelated change acknowledgement.
    const receipt=await f.callback(attempt);
    expect((await f.authority.change(f.boss,otherSub,f.records.get(otherSub)!.revision,true)).kind).toBe("changed");
    expect((await f.finish(attempt,receipt)).connected).toBe(true);
    expect(f.stats.provider).toBe(1);expect(f.stats.install).toBe(1);
  });
});
