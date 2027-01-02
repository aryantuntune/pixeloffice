import { afterEach, expect, vi } from "vitest";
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
export const sub=companyId(issuer,"member"),otherSub=companyId(issuer,"other"),ownerSub=companyId(issuer,"owner");
export const id=()=>randomBytes(32).toString("base64url");
export const token="synthetic-private-refresh-never-for-browser";
export function deferred<T>(){
  let resolve!:(value:T)=>void,reject!:(reason?:unknown)=>void;
  const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};
}
export function delivered<T>(result:CalendarConsentResult<T>):T{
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

export function fixture(limits:{maxAttempts?:number;maxRequests?:number;maxRevocations?:number}={}, officeOrigin=origin, now=NOW){
  let wall=now,mono=1000,authorityRevision=3;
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
  const make=()=>{const service=new CalendarConsentService({origin:officeOrigin,authority,grants,provider,quarantine,now:()=>wall,monotonicNow:()=>mono,...limits});allServices.push(service);return service;};
  const service=make();
  const verified=(subject=sub,revision=subject===sub?"1":"2"):VerifiedOfficeSession=>({sub:subject,officeRevision:revision,officeLoginId:id(),role:subject===ownerSub?"superadmin":"member",exp:Math.floor(now/1000)+600});
  const context=(v:VerifiedOfficeSession):CalendarRequestContext=>({origin:officeOrigin,verified:v});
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
