// Unwired enterprise Calendar consent coordinator. Only the trusted HTTP
// boundary may supply an already verified session and observed request origin.
// No provider/network implementation, room identity, route or startup wiring.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { authorityClock } from "../authority/authority-clock";
import { officeSessionStamp, officeLoginId } from "../authority/office-authority-claims";
import type { OfficeAuthority, OfficeAuthorityLease, OfficeOperationFence, VerifiedOfficeSession } from "../authority/office-authority.service";
import type { CalendarGrantSecret } from "./owned-calendar-grant-codec";
import type { CalendarGrantMutation, CalendarGrantOwner, CalendarGrantStatus, OwnedCalendarGrants } from "./owned-calendar-grants";

const opaque = () => randomBytes(32).toString("base64url");
export const CALENDAR_CONSENT_MS = 180_000;
const RECEIPT_MS=30_000, DELIVERY_MS=2000, EXCHANGE_MS=5000, OPERATION_MS=30_000;
const sameSecret = (a: string, b: unknown): boolean =>
  officeLoginId(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));

export interface CalendarRequestContext {
  readonly origin: string;
  readonly verified: VerifiedOfficeSession;
}
type RefreshSecret = Pick<CalendarGrantSecret,"refreshToken"|"scope">;
export interface CalendarConsentOffer {
  readonly authorizationUrl: string;
  redeem(code:string,signal:AbortSignal):Promise<RefreshSecret>;
}
export interface CalendarConsentProvider {
  /** Trusted provider configuration, e.g. exact redirect + PKCE. No real
   * provider implementation is part of this slice. */
  offer(state:string):CalendarConsentOffer;
}
type Refusal = { readonly kind:"denied"|"conflict"|"unavailable" };
type Delivery<T> = { readonly kind:"ready"; deliver(serialize?:(value:T)=>void):boolean };
export type CalendarConsentResult<T> = Refusal | Delivery<T>;
export interface CalendarConsentStart {
  readonly state:string;
  readonly tabProof:string;
  /** Internal HTTP-only cookie value, NOT part of outbound JSON. */
  readonly browserProof:string;
  readonly authorizationUrl:string;
}
export interface CalendarConsentReceipt { readonly state:string; readonly ticket:string }
export interface CalendarConsentDependencies {
  readonly origin:string;
  readonly authority:Pick<OfficeAuthority,"acquire">;
  readonly grants:OwnedCalendarGrants;
  readonly provider:CalendarConsentProvider;
  /** Synchronous private adapter quarantine before grant-changing dispatch
   * or on ambiguous authority/store results. No external provider call. */
  readonly quarantine:(subject:string)=>void;
  readonly now?:()=>number;
  readonly monotonicNow?:()=>number;
  readonly maxAttempts?:number;
  readonly maxRequests?:number;
  readonly maxRevocations?:number;
}
interface VerifiedOwner {
  readonly subject:string;
  readonly revision:string;
  readonly login:string;
  readonly expiresAt:number;
  readonly expiresMono:number;
  readonly verified:VerifiedOfficeSession;
}
interface OwnerHandle {
  readonly identity:VerifiedOwner;
  readonly lease:OfficeAuthorityLease;
  current():boolean;
  release():void;
}
interface SubjectWork {
  readonly subject:string;
  refs:number;
  starts:number;
  committedOrder:number;
  epoch:number;
  checking?:Attempt;
  mutations:number;
  active?:Attempt;
}
interface Attempt {
  readonly state:string;
  readonly browser:string;
  readonly proof:string;
  readonly intent:string;
  readonly order:number;
  readonly work:SubjectWork;
  readonly owner:OwnerHandle;
  readonly abort:AbortController;
  readonly offer:CalendarConsentOffer;
  untilWall:number;
  untilMono:number;
  /** Set only when the durable locked CAS has matched a real begin. */
  startEpoch?:number;
  phase:"starting"|"pending"|"exchanging"|"receipt"|"saving"|"delivering"|"retired";
  ticket?:string;
  secret?:RefreshSecret;
  timer:ReturnType<typeof setTimeout>;
}

function safeSecret(value: unknown): RefreshSecret | null {
  if(!value||typeof value!=="object"||Array.isArray(value))return null;
  const r=value as Record<string,unknown>;
  if(typeof r.refreshToken!=="string"||!r.refreshToken||Buffer.byteLength(r.refreshToken)>8192||
    /[\x00-\x20\x7f]/.test(r.refreshToken)||(r.scope!==undefined&&(typeof r.scope!=="string"||
    Buffer.byteLength(r.scope)>4096||/[\x00-\x1f\x7f]/.test(r.scope))))return null;
  return {refreshToken:r.refreshToken,...(r.scope===undefined?{}:{scope:r.scope})};
}

function publicStatus(value:unknown):CalendarGrantStatus|null{
  if(!value||typeof value!=="object"||Array.isArray(value))return null;
  const r=value as Record<string,unknown>;
  if(Object.keys(r).some(k=>k!=="version"&&k!=="connected")||typeof r.connected!=="boolean"||
    !(r.version===null||officeLoginId(r.version))||(r.connected&&r.version===null))return null;
  return {connected:r.connected,version:r.version};
}

function waitFor<T>(signal:AbortSignal,operation:()=>Promise<T>):Promise<T>{
  if(signal.aborted)return Promise.reject(Error("Calendar consent unavailable"));
  return new Promise<T>((resolve,reject)=>{
    const cleanup=()=>signal.removeEventListener("abort",stopped);
    const stopped=()=>{cleanup();reject(Error("Calendar consent unavailable"));};
    signal.addEventListener("abort",stopped,{once:true});
    try{Promise.resolve(operation()).then(value=>{cleanup();if(signal.aborted)reject(Error("Calendar consent unavailable"));else resolve(value);},
      ()=>{cleanup();reject(Error("Calendar consent unavailable"));});}
    catch{cleanup();reject(Error("Calendar consent unavailable"));}
  });
}

export class CalendarConsentService {
  private readonly clock:ReturnType<typeof authorityClock>;
  private readonly slots=new Map<string,Attempt>();
  private readonly subjects=new Map<string,SubjectWork>();
  private readonly revoked=new Map<string,{wall:number;mono:number}>();
  private readonly maxAttempts:number;
  private readonly maxRequests:number;
  private readonly maxRevocations:number;
  private requests=0;
  private deliveries=0;
  private cleanups=0;
  private order=0;
  private closed=false;

  constructor(private readonly deps:CalendarConsentDependencies){
    const origin=new URL(deps.origin);
    if(origin.origin!==deps.origin||origin.protocol!=="https:"||origin.username||origin.password)throw Error("Invalid Calendar consent origin");
    this.clock=authorityClock(deps.now,deps.monotonicNow);
    this.maxAttempts=deps.maxAttempts??256;this.maxRequests=deps.maxRequests??64;this.maxRevocations=deps.maxRevocations??4096;
    if(!Number.isSafeInteger(this.maxAttempts)||this.maxAttempts<1||this.maxAttempts>512||
      !Number.isSafeInteger(this.maxRequests)||this.maxRequests<1||this.maxRequests>64||
      !Number.isSafeInteger(this.maxRevocations)||this.maxRevocations<1||this.maxRevocations>4096)throw Error("Invalid Calendar consent capacity");
  }
  private verified(v:VerifiedOfficeSession):VerifiedOwner|null{
    if(!v||typeof v!=="object")return null;
    const stamp=officeSessionStamp(v.sub,v.officeRevision,v.officeLoginId),time=this.clock();
    const expiresAt=v.exp*1000,expiresMono=time.mono+(expiresAt-time.wall);
    if(!stamp||!Number.isInteger(v.exp)||!Number.isSafeInteger(expiresAt)||!Number.isSafeInteger(expiresMono)||
      expiresAt<=time.wall||expiresMono<=time.mono||!["member","admin","superadmin"].includes(v.role))return null;
    return {subject:v.sub,revision:stamp.officeRevision,login:stamp.officeLoginId,expiresAt,expiresMono,
      verified:{sub:v.sub,role:v.role,exp:v.exp,officeRevision:stamp.officeRevision,officeLoginId:stamp.officeLoginId}};
  }
  private loginKey(i:VerifiedOwner):string{return JSON.stringify([i.subject,i.revision,i.login]);}
  private prune():void{
    const {wall,mono}=this.clock();
    if(!Number.isFinite(wall)||!Number.isFinite(mono)){this.close();return;}
    for(const [key,expiry] of this.revoked)if(wall>=expiry.wall||mono>=expiry.mono)this.revoked.delete(key);
    for(const slot of this.slots.values())if(wall>=slot.untilWall||mono>=slot.untilMono)this.retire(slot);
  }
  private live(i:VerifiedOwner):boolean{
    const time=this.clock();
    return !this.closed&&time.wall<i.expiresAt&&time.mono<i.expiresMono&&!this.revoked.has(this.loginKey(i));
  }
  private context(ctx:CalendarRequestContext):VerifiedOwner|null{
    this.prune();
    if(ctx.origin!==this.deps.origin)return null;
    const identity=this.verified(ctx.verified);
    return identity&&this.live(identity)?identity:null;
  }
  private sameOwner(a:VerifiedOwner,b:VerifiedOwner):boolean{
    return a.subject===b.subject&&a.revision===b.revision&&a.login===b.login;
  }
  private async request<T>(operation:()=>Promise<CalendarConsentResult<T>>):Promise<CalendarConsentResult<T>>{
    if(this.closed||this.requests>=this.maxRequests)return {kind:"unavailable"};
    this.requests++;
    try{return await operation();}catch{return {kind:"unavailable"};}finally{this.requests--;}
  }
  private async acquire(identity:VerifiedOwner,onRetire?:()=>void):Promise<OwnerHandle|null>{
    if(!this.live(identity))return null;
    let retired=false,handedOff=false,lease:OfficeAuthorityLease|undefined;
    try{
      const result=await this.deps.authority.acquire(identity.verified,()=>{retired=true;this.quarantine(identity.subject);onRetire?.();});
      if(result.kind!=="authorized"){if(result.kind==="unavailable")this.quarantine(identity.subject);return null;}
      lease=result.lease;
      const same=lease.subject===identity.subject&&lease.officeRevision===identity.revision&&lease.officeLoginId===identity.login&&
        lease.expiresAt===identity.expiresAt&&lease.role===identity.verified.role;
      if(!same||retired||!this.live(identity)||!lease.current()||retired)return null;
      const exact=lease;let released=false;
      handedOff=true;
      return {identity,lease:exact,current:()=>!retired&&!released&&this.live(identity)&&exact.current()&&!retired&&!released,
        release:()=>{if(released)return;released=true;retired=true;exact.release();}};
    }catch{return null;}
    finally{if(!handedOff)lease?.release();}
  }
  private operation(handle:OwnerHandle,ms=OPERATION_MS):OfficeOperationFence|null{
    try{return handle.current()?handle.lease.captureOperation(ms):null;}
    catch{return null;}
  }
  private retain(subject:string):SubjectWork{
    let work=this.subjects.get(subject);
    if(!work){work={subject,refs:0,starts:0,committedOrder:0,epoch:0,mutations:0};this.subjects.set(subject,work);}
    work.refs++;return work;
  }
  private release(work:SubjectWork):void{
    if(--work.refs===0&&this.subjects.get(work.subject)===work)this.subjects.delete(work.subject);
  }
  private current(slot:Attempt):boolean{
    const time=this.clock();
    return slot.phase!=="retired"&&this.slots.get(slot.state)===slot&&time.wall<slot.untilWall&&time.mono<slot.untilMono&&
      slot.owner.current()&&this.slots.get(slot.state)===slot;
  }
  private active(slot:Attempt):boolean{return this.current(slot)&&slot.work.active===slot;}
  private owner(handle:OwnerHandle,current:()=>boolean=()=>true):CalendarGrantOwner {
    const i=handle.identity;
    return {subject:i.subject,officeRevision:i.revision,officeLoginId:i.login,expiresAt:i.expiresAt,current:()=>handle.current()&&current()};
  }
  private bump(work:SubjectWork):number{
    if(work.epoch===Number.MAX_SAFE_INTEGER){this.close();throw Error("Calendar consent unavailable");}
    return ++work.epoch;
  }
  private quarantine(subject:string):boolean{
    try{this.deps.quarantine(subject);return !this.closed;}
    catch{this.close();return false;}
  }
  private cleanup(slot:Attempt):void{
    if(this.cleanups>=this.maxRequests)return; // local attempt already irreversibly gone
    this.cleanups++;
    const id=slot.owner.identity;
    void Promise.resolve().then(()=>this.deps.grants.cancelIntent({subject:id.subject,revision:id.revision,loginId:id.login,id:slot.intent}))
      .catch(()=>{this.quarantine(id.subject);}).finally(()=>{this.cleanups--;});
  }
  private retire(slot:Attempt,cleanup=true):void{
    if(slot.phase==="retired")return;
    slot.phase="retired";slot.secret=undefined;slot.ticket=undefined;
    clearTimeout(slot.timer);slot.abort.abort();
    if(this.slots.get(slot.state)===slot)this.slots.delete(slot.state);
    if(slot.work.checking===slot)slot.work.checking=undefined;
    if(slot.work.active===slot){
      slot.work.active=undefined;
      if(cleanup&&slot.work.epoch<Number.MAX_SAFE_INTEGER)slot.work.epoch++;
    }
    try{slot.owner.release();}finally{this.release(slot.work);}
    // Exact conditional cleanup cannot touch any already accepted grant
    // or newer pending intent, even after an uncertain commit response.
    if(cleanup)this.cleanup(slot);
  }
  private retireThrough(work:SubjectWork,epoch:number,cleanup=true):void{
    for(const slot of this.slots.values())if(slot.work===work&&slot.startEpoch!==undefined&&slot.startEpoch<=epoch)this.retire(slot,cleanup);
  }
  private timer(slot:Attempt):ReturnType<typeof setTimeout>{
    const time=this.clock();
    return setTimeout(()=>this.retire(slot),Math.max(0,Math.min(slot.untilWall-time.wall,slot.untilMono-time.mono))).unref();
  }
  private touchReceiptDeadline(slot:Attempt):void{
    const time=this.clock();
    slot.untilWall=Math.min(slot.untilWall,time.wall+RECEIPT_MS);
    slot.untilMono=Math.min(slot.untilMono,time.mono+RECEIPT_MS);
    clearTimeout(slot.timer);slot.timer=this.timer(slot);
  }
  private deadline(ms:number):{wall:number;mono:number}|null{
    const time=this.clock(),wall=time.wall+ms,mono=time.mono+ms;
    return Number.isSafeInteger(wall)&&Number.isSafeInteger(mono)?{wall,mono}:null;
  }
  private before(deadline:{wall:number;mono:number}|null):boolean{
    const time=this.clock();
    return !!deadline&&time.wall<deadline.wall&&time.mono<deadline.mono;
  }
  /** Expose only a one-use synchronous serialization operation; no saved
   * snapshot can be delivered after local retirement or a newer intent. */
  private delivery<T>(value:T,current:()=>boolean,done:()=>void,abandoned:()=>void):CalendarConsentResult<T>{
    const deadline=this.deadline(DELIVERY_MS);
    if(this.deliveries>=this.maxRequests||!this.before(deadline)){abandoned();return {kind:"unavailable"};}
    this.deliveries++;
    let active=true;
    const release=()=>{active=false;this.deliveries--;clearTimeout(timer);};
    const cancel=()=>{if(!active)return;release();abandoned();};
    const timer=setTimeout(cancel,DELIVERY_MS).unref();
    return {kind:"ready",deliver:serialize=>{
      if(!active)return false;
      release();
      let permitted=false;
      try{permitted=!!serialize&&this.before(deadline)&&current()&&this.before(deadline)&&current();}catch{/* fail closed */}
      if(!serialize||!permitted){abandoned();return false;}
      try{serialize(value);}catch{abandoned();return false;}
      done();return true;
    }};
  }

  start(ctx:CalendarRequestContext,expectedVersion:string|null):Promise<CalendarConsentResult<CalendarConsentStart>>{
    return this.request(()=>this.startOwned(ctx,expectedVersion));
  }
  private async startOwned(ctx:CalendarRequestContext,expectedVersion:string|null):Promise<CalendarConsentResult<CalendarConsentStart>>{
    const identity=this.context(ctx);
    if(!identity||(expectedVersion!==null&&!officeLoginId(expectedVersion)))return {kind:"denied"};
    let slot:Attempt|undefined,beginDispatched=false,handedOff=false;
    const handle=await this.acquire(identity,()=>{if(slot)this.retire(slot);});
    if(!handle)return {kind:"unavailable"};
    const operation=this.operation(handle);
    if(!operation){handle.release();return {kind:"unavailable"};}
    const work=this.retain(identity.subject);
    if(work.checking||work.mutations||["exchanging","saving","delivering"].includes(work.active?.phase??"")){
      operation.release();handle.release();this.release(work);return {kind:"conflict"};
    }
    if(this.slots.size>=this.maxAttempts||work.starts>=2||!handle.current()||!operation.current()||this.order===Number.MAX_SAFE_INTEGER){
      operation.release();handle.release();this.release(work);return {kind:"unavailable"};
    }
    work.starts++;
    try{
      if(!operation.current())return {kind:"unavailable"};
      const state=opaque(),candidate=this.deps.provider.offer(state),authorizationUrl=candidate.authorizationUrl;
      if(typeof authorizationUrl!=="string"||authorizationUrl.length>8192)return {kind:"unavailable"};
      const url=new URL(authorizationUrl),states=url.searchParams.getAll("state");
      const forbidden=new Set(["access_token","refresh_token","id_token","client_secret","code","password","assertion"]);
      if(url.protocol!=="https:"||url.username||url.password||url.hash||states.length!==1||states[0]!==state||
        [...url.searchParams.keys()].some(key=>forbidden.has(key.toLowerCase())))return {kind:"unavailable"};
      const offer:CalendarConsentOffer={authorizationUrl,redeem:candidate.redeem.bind(candidate)};
      const time=this.clock(),untilWall=Math.min(identity.expiresAt,time.wall+CALENDAR_CONSENT_MS),
        untilMono=Math.min(identity.expiresMono,time.mono+CALENDAR_CONSENT_MS);
      slot={state,browser:opaque(),proof:opaque(),intent:opaque(),order:++this.order,work,owner:handle,
        abort:new AbortController(),offer,untilWall,untilMono,phase:"starting",
        timer:undefined as unknown as ReturnType<typeof setTimeout>};
      this.slots.set(state,slot);slot.timer=this.timer(slot);
      const s=slot;
      const current=()=>this.current(s)&&operation.current()&&this.slots.get(s.state)===s&&s.phase==="starting";
      if(!current())return {kind:"unavailable"};
      beginDispatched=true;
      const beforeChange=()=>{
        if(s.startEpoch!==undefined||!current())return false;
        s.startEpoch=this.bump(work);
        return current();
      };
      const result=await this.deps.grants.begin(this.owner(handle,current),expectedVersion,{id:s.intent,expiresAt:s.untilWall},beforeChange);
      if(result.kind!=="ok"){
        if(result.kind==="conflict"&&s.startEpoch!==undefined)throw Error("Calendar consent unavailable");
        beginDispatched=false;return {kind:result.kind==="conflict"?"conflict":"denied"};
      }
      if(s.startEpoch===undefined||!publicStatus(result.status)?.version)throw Error("Calendar consent unavailable");
      if(s.order<work.committedOrder)return {kind:"unavailable"};
      work.committedOrder=s.order;
      const old=work.active;
      if(old&&old!==s&&old.order<s.order)this.retire(old,false);
      if(!current())return {kind:"unavailable"};
      work.active=s;s.phase="pending";handedOff=true;
      return this.delivery({state:s.state,tabProof:s.proof,browserProof:s.browser,authorizationUrl:offer.authorizationUrl},
        ()=>this.active(s)&&operation.current()&&work.active===s&&s.phase==="pending",()=>operation.release(),()=>{operation.release();this.retire(s);});
    }catch{
      if(beginDispatched&&slot){
        this.quarantine(identity.subject);
        // Uncertain older begin cannot evict a later confirmed local intent.
        if(slot.startEpoch!==undefined)this.retireThrough(work,slot.startEpoch);
      }
      return {kind:"unavailable"};
    }finally{
      work.starts--;
      if(!handedOff)operation.release();
      if(!slot){handle.release();this.release(work);}
      else if(slot.phase==="starting")this.retire(slot,beginDispatched);
    }
  }

  callback(state:string,browserProof:unknown,response:{code:string}|"denied"|"invalid"):Promise<CalendarConsentResult<CalendarConsentReceipt>>{
    return this.request(()=>this.callbackOwned(state,browserProof,response));
  }
  private async callbackOwned(state:string,browserProof:unknown,response:{code:string}|"denied"|"invalid"):Promise<CalendarConsentResult<CalendarConsentReceipt>>{
    this.prune();
    const slot=this.slots.get(state);
    if(!officeLoginId(state)||!slot||slot.phase!=="pending"||!sameSecret(slot.browser,browserProof)||!this.active(slot))return {kind:"denied"};
    const work=slot.work;
    // Never let a pending start/disconnect race the last durable intent
    // check and provider dispatch. A conflict does not consume/evict an
    // otherwise valid callback; future route can ask the tab to retry.
    if(work.starts||work.mutations||work.checking)return {kind:"conflict"};
    // A callback is a new bounded operation on the original exact lease,
    // not a 30-second deadline for the entire user consent interaction.
    const operation=this.operation(slot.owner,EXCHANGE_MS+DELIVERY_MS);
    if(!operation)return {kind:"unavailable"}; // no code dispatched/consumed
    // Exact phase/gate recheck after the trusted authority clock/role seam;
    // a reentrant cancellation/callback must not consume the same code twice.
    if(this.slots.get(state)!==slot||slot.phase!=="pending"||work.active!==slot){operation.release();return {kind:"denied"};}
    if(work.starts||work.mutations||work.checking){operation.release();return {kind:"conflict"};}
    let handedOff=false;
    slot.phase="exchanging";work.checking=slot; // consume before awaits
    let code:string|undefined;
    try{
      if(response&&typeof response==="object"){
        const candidate=response.code;
        if(typeof candidate==="string"&&(/^[!-~]{1,4096}$/).test(candidate))code=candidate;
      }
    }catch{/* invalid receipt */}
    if(!code){
      if(work.checking===slot)work.checking=undefined;operation.release();this.retire(slot);return {kind:"denied"};
    }
    const deadline=this.deadline(EXCHANGE_MS);
    const timeout=new AbortController(),signal=AbortSignal.any([timeout.signal,slot.abort.signal]);
    const timer=setTimeout(()=>timeout.abort(),EXCHANGE_MS).unref();
    const within=()=>{
      if(!this.before(deadline)){timeout.abort();return false;}
      return !signal.aborted;
    };
    const current=()=>within()&&this.active(slot)&&slot.phase==="exchanging"&&within()&&operation.current()&&
      work.active===slot&&slot.phase==="exchanging"&&!signal.aborted;
    const prove=async()=>{
      try{return await this.deps.grants.intentCurrent(this.owner(slot.owner,current),slot.intent);}
      catch{this.quarantine(work.subject);return false;}
    };
    try{
      if(!current()||!await prove()||!current())return {kind:"unavailable"};
      // Invoke the provider before releasing the synchronous dispatch gate.
      // External requests cannot be recalled; a subsequent disconnect
      // aborts this attempt and no late result can install.
      const exchanged=waitFor(signal,()=>{if(!current())throw Error("Calendar consent unavailable");return slot.offer.redeem(code,signal);});
      if(work.checking===slot)work.checking=undefined;
      const exchangedSecret=await exchanged;
      if(!current())return {kind:"unavailable"};
      const secret=safeSecret(exchangedSecret);
      if(!secret||!current()||!await prove()||!current())return {kind:"unavailable"};
      const ticket=opaque();
      if(!current())return {kind:"unavailable"};
      slot.secret=secret;slot.ticket=ticket;slot.phase="receipt";this.touchReceiptDeadline(slot);
      const receiptCurrent=()=>this.active(slot)&&operation.current()&&work.active===slot&&slot.phase==="receipt";
      if(!receiptCurrent()){this.retire(slot);return {kind:"unavailable"};}
      handedOff=true;
      return this.delivery({state,ticket:slot.ticket},receiptCurrent,()=>operation.release(),()=>{operation.release();this.retire(slot);});
    }catch{return {kind:"unavailable"};}
    finally{if(!handedOff)operation.release();if(work.checking===slot)work.checking=undefined;clearTimeout(timer);timeout.abort();if(slot.phase==="exchanging")this.retire(slot);}
  }

  finish(ctx:CalendarRequestContext,state:string,browserProof:unknown,tabProof:unknown,ticket:unknown):Promise<CalendarConsentResult<CalendarGrantStatus>>{
    return this.request(()=>this.finishOwned(ctx,state,browserProof,tabProof,ticket));
  }
  private async finishOwned(ctx:CalendarRequestContext,state:string,browserProof:unknown,tabProof:unknown,ticket:unknown):Promise<CalendarConsentResult<CalendarGrantStatus>>{
    const identity=this.context(ctx),slot=this.slots.get(state);
    if(!identity||!slot||!officeLoginId(state)||slot.phase!=="receipt"||!slot.ticket||
      !sameSecret(slot.browser,browserProof)||!sameSecret(slot.proof,tabProof)||!sameSecret(slot.ticket,ticket)||
      !this.sameOwner(identity,slot.owner.identity)||!this.active(slot))return {kind:"denied"};
    if(slot.work.mutations||slot.work.checking||slot.work.starts)return {kind:"conflict"};
    slot.phase="saving";slot.ticket=undefined;
    const secret=slot.secret;slot.secret=undefined; // consume receipt and private secret before await
    const handle=await this.acquire(identity,()=>this.retire(slot));
    if(!handle||!secret||!this.active(slot)){handle?.release();this.retire(slot);return {kind:"unavailable"};}
    const operation=this.operation(handle);
    if(!operation){handle.release();this.retire(slot);return {kind:"unavailable"};}
    const work=slot.work;
    let handedOff=false,cleanup=true;
    try{
      let epoch=work.epoch,matched=false;
      const current=()=>this.active(slot)&&handle.current()&&operation.current()&&work.active===slot&&slot.phase==="saving"&&work.epoch===epoch;
      const beforeChange=()=>{
        if(matched||!current())return false;
        matched=true;epoch=this.bump(work);
        return this.quarantine(identity.subject)&&current();
      };
      if(!current())return {kind:"unavailable"};
      const result=await this.deps.grants.install(this.owner(handle,current),slot.intent,secret,beforeChange);
      if(result.kind!=="ok"){
        if(result.kind==="conflict"){
          if(matched)throw Error("Calendar consent unavailable");
          // The locked store proved this exact pending intent is no longer
          // the one it could install. Consume the local proof, but do not
          // invalidate a healthy sibling status or dispatch a stale cleanup.
          cleanup=false;
          return {kind:"conflict"};
        }
        return {kind:"denied"};
      }
      const status=publicStatus(result.status);
      if(!matched||!status?.connected)throw Error("Calendar consent unavailable");
      // Quarantine again at confirmed durable grant change in case an old
      // refresh started while the mutation was in flight.
      if(!this.quarantine(identity.subject)||!current())return {kind:"unavailable"};
      slot.phase="delivering";handedOff=true;
      const done=()=>{operation.release();handle.release();this.retire(slot,false);};
      return this.delivery(status,()=>this.active(slot)&&handle.current()&&operation.current()&&work.active===slot&&slot.phase==="delivering"&&work.epoch===epoch,done,done);
    }catch{
      this.quarantine(identity.subject);return {kind:"unavailable"};
    }finally{if(!handedOff){operation.release();handle.release();this.retire(slot,cleanup);}}
  }

  private async statusMutation(ctx:CalendarRequestContext,expectedVersion?:string|null):Promise<CalendarConsentResult<CalendarGrantStatus>>{
    const identity=this.context(ctx),disconnect=expectedVersion!==undefined;
    if(!identity||(disconnect&&expectedVersion!==null&&!officeLoginId(expectedVersion)))return {kind:"denied"};
    const handle=await this.acquire(identity);
    if(!handle)return {kind:"unavailable"};
    const operation=this.operation(handle);
    if(!operation){handle.release();return {kind:"unavailable"};}
    const work=this.retain(identity.subject);
    let handedOff=false,mutating=false,epoch=work.epoch,matched=false;
    const done=()=>{operation.release();handle.release();this.release(work);};
    try{
      if(disconnect&&(work.checking||work.mutations||work.active?.phase==="saving"))return {kind:"conflict"};
      if(disconnect){work.mutations++;mutating=true;}
      const current=()=>handle.current()&&operation.current()&&work.epoch===epoch;
      const beforeChange=()=>{
        if(matched||!current())return false;
        matched=true;epoch=this.bump(work);
        return this.quarantine(identity.subject)&&current();
      };
      if(!current())return {kind:"unavailable"};
      const result:CalendarGrantMutation=disconnect
        ?await this.deps.grants.disconnect(this.owner(handle,current),expectedVersion!,beforeChange)
        :await this.deps.grants.status(this.owner(handle,current));
      if(result.kind!=="ok"){
        if(result.kind==="conflict"&&matched)throw Error("Calendar consent unavailable");
        if(disconnect&&matched)this.retireThrough(work,epoch);
        return {kind:result.kind==="conflict"?"conflict":"denied"};
      }
      const status=publicStatus(result.status);
      if(!status||(disconnect&&(status.connected||(matched?(status.version===null||status.version===expectedVersion):(status.version!==expectedVersion)))))throw Error("Calendar consent unavailable");
      if(disconnect&&matched){
        if(!this.quarantine(identity.subject))return {kind:"unavailable"};
        this.retireThrough(work,epoch,false);
      }
      if(!current())return {kind:"unavailable"};
      handedOff=true;
      return this.delivery(status,current,done,done);
    }catch{
      this.quarantine(identity.subject);
      // An authorized matched disconnect is the one-use retirement boundary
      // even when its durable outcome is unknown (including rollback). An
      // older pending receipt must not silently restore the connection after
      // that boundary. Exact cleanup can only cancel the earlier intent,
      // never an accepted grant or a subsequent consent epoch.
      if(disconnect&&matched)this.retireThrough(work,epoch);
      return {kind:"unavailable"};
    }
    finally{if(mutating)work.mutations--;if(!handedOff)done();}
  }
  status(ctx:CalendarRequestContext):Promise<CalendarConsentResult<CalendarGrantStatus>>{return this.request(()=>this.statusMutation(ctx));}
  disconnect(ctx:CalendarRequestContext,expectedVersion:string|null):Promise<CalendarConsentResult<CalendarGrantStatus>>{
    if(expectedVersion!==null&&!officeLoginId(expectedVersion))return Promise.resolve({kind:"denied"});
    return this.request(()=>this.statusMutation(ctx,expectedVersion));
  }
  cancel(ctx:CalendarRequestContext,state:string,browserProof:unknown,tabProof:unknown):boolean{
    const identity=this.context(ctx),slot=this.slots.get(state);
    if(!identity||!slot||!sameSecret(slot.browser,browserProof)||!sameSecret(slot.proof,tabProof)||
      !this.sameOwner(identity,slot.owner.identity)||!this.active(slot)||slot.phase==="saving"||slot.phase==="delivering")return false;
    this.retire(slot);return true;
  }
  /** Explicit verified login retirement, not socket leave. The local
   * tombstone survives until signed expiry; no accepted grant is revoked.
   * Restart cannot recover pending proof, but is not durable JWT logout. */
  retireLogin(verified:VerifiedOfficeSession):void{
    this.prune();const identity=this.verified(verified);
    if(!identity||this.closed)return;
    const key=this.loginKey(identity);
    if(!this.revoked.has(key)&&this.revoked.size>=this.maxRevocations){this.close();return;}
    this.revoked.set(key,{wall:identity.expiresAt,mono:identity.expiresMono});
    for(const slot of this.slots.values())if(this.sameOwner(identity,slot.owner.identity))this.retire(slot);
  }
  close():void{
    if(this.closed)return;
    this.closed=true;
    for(const slot of this.slots.values())this.retire(slot);
    this.revoked.clear();
  }
}
