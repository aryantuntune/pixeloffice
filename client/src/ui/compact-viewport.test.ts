// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OfficeInputLocks } from "../input-locks";
import { intersectRect, type PlayRect } from "../office-viewport";
import { mountCompactViewport, fitCompactMenu } from "./compact-viewport";

const rect = (left:number,top:number,right:number,bottom:number): PlayRect => ({left,top,right,bottom});
function domRect(r:PlayRect): DOMRect {
  return { ...r, x:r.left, y:r.top, width:r.right-r.left, height:r.bottom-r.top, toJSON:()=>r };
}
const dimensions = { width:390,height:844,offsetLeft:0,offsetTop:0 };
let sessions: ReturnType<typeof mountCompactViewport>[];
let callbacks: {cb: ResizeObserverCallback; disconnect: ReturnType<typeof vi.fn>; observed:Set<Element>}[];
let visual: EventTarget;
let hud: HTMLElement, game: HTMLElement;
function installBox(el:HTMLElement, box:()=>PlayRect) {
  el.getBoundingClientRect = () => domRect(box());
}
function child(className:string, bounds:()=>PlayRect, hidden=false) {
  const el=document.createElement("div");
  el.className=className;
  el.hidden=hidden;
  installBox(el,bounds);
  hud.append(el);
  return el;
}
function dimensionsLike(width:number,height:number,x=0,y=0) {
  Object.assign(dimensions,{width,height,offsetLeft:x,offsetTop:y});
  visual.dispatchEvent(new Event("resize"));
}
function currentPlay(): PlayRect {
  const value=(name:string)=>parseFloat(game.style.getPropertyValue("--office-play-"+name));
  return rect(value("left"),value("top"),value("left")+value("width"),value("top")+value("height"));
}

beforeEach(()=>{
  sessions=[];
  callbacks=[];
  vi.stubGlobal("ResizeObserver",class {
    private readonly state;
    constructor(cb:ResizeObserverCallback) {
      this.state={cb,disconnect:vi.fn(),observed:new Set<Element>()};
      callbacks.push(this.state);
    }
    observe(el:Element){this.state.observed.add(el)}
    unobserve(el:Element){this.state.observed.delete(el)}
    disconnect(){this.state.observed.clear();this.state.disconnect()}
  });
  Object.assign(dimensions,{width:390,height:844,offsetLeft:0,offsetTop:0});
  visual=new EventTarget();
  for(const key of Object.keys(dimensions) as (keyof typeof dimensions)[]){
    Object.defineProperty(visual,key,{get:()=>dimensions[key]});
  }
  vi.stubGlobal("visualViewport",visual);
  hud=document.createElement("div"); hud.id="hud-root";
  game=document.createElement("div"); game.id="game-root";
  document.body.append(hud,game);
  installBox(hud,()=>rect(dimensions.offsetLeft+12,dimensions.offsetTop+8,
    dimensions.offsetLeft+dimensions.width-10,dimensions.offsetTop+dimensions.height-16));
});
afterEach(()=>{
  sessions.forEach(s=>s.destroy());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("compact viewport session ownership",()=>{
  it("measures real element identities, avoids covered tiles, respects hidden role controls, and restores desktop without repeated resizes",async()=>{
    const top=child("hud-topbar",()=>rect(12,12,284,122));
    const settings=child("settings-wrap",()=>rect(296,12,374,46));
    const team=child("hud-sidebar-toggle",()=>rect(330,130,370,170));
    const prompt=child("hud-interact-prompt",()=>rect(20,130,322,188));
    const chat=child("hud-chat",()=>rect(20,735,240,820));
    const map=child("minimap collapsed",()=>rect(260,680,372,714));
    const admin=child("admin-trigger",()=>rect(270,775,372,820));
    const studio=child("ms-trigger",()=>rect(0,200,390,700),true);
    const resize=vi.fn(), lock=vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame:resize,onInputLock:lock}));
    expect(hud.classList.contains("compact-office")).toBe(true);
    expect(game.classList.contains("compact-play")).toBe(true);
    const clear=currentPlay();
    expect(clear.left).toBeGreaterThanOrEqual(12);
    expect(clear.right).toBeLessThanOrEqual(380);
    expect(clear.bottom-clear.top).toBeGreaterThanOrEqual(128);
    for(const el of [top,settings,team,prompt,chat,map,admin]) expect(intersectRect(clear,el.getBoundingClientRect())).toBeNull();
    expect(intersectRect(clear,studio.getBoundingClientRect())).not.toBeNull();
    expect(lock).not.toHaveBeenCalled();
    expect(resize).toHaveBeenCalledOnce();
    callbacks[0].cb([],{} as ResizeObserver);
    await new Promise(r=>setTimeout(r,35));
    expect(resize).toHaveBeenCalledOnce();
    dimensionsLike(1440,900);
    await vi.waitFor(()=>expect(game.classList.contains("compact-play")).toBe(false));
    expect(game.style.getPropertyValue("--office-play-left")).toBe("");
    expect(resize).toHaveBeenCalledTimes(2);
    expect(hud.classList.contains("compact-office")).toBe(false);
  });

  it("locks an expanded compact map/Team independently of chat and restores on hide, close, teardown and reorientation",async()=>{
    child("hud-topbar",()=>rect(12,12,284,82));
    const map=child("minimap collapsed",()=>rect(260,650,372,690));
    const sidebar=child("hud-sidebar collapsed",()=>rect(100,100,374,700),true);
    const button=document.createElement("button");map.append(button);
    button.onclick=()=>map.classList.toggle("collapsed");
    const input={setInputLocked:vi.fn()}, locks=new OfficeInputLocks();
    locks.attach(input);
    const handle=mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:open=>locks.set("compactHud",open)});
    sessions.push(handle);
    expect(locks.locked).toBe(false);
    button.click();
    // Not postponed until the next animation frame.
    expect(locks.locked).toBe(true);
    locks.set("chat",true);
    button.click();
    expect(locks.locked).toBe(true);
    locks.set("chat",false);
    expect(locks.locked).toBe(false);
    // A programmatically open but role-hidden drawer is not an input lock.
    sidebar.classList.remove("collapsed");
    await new Promise(r=>setTimeout(r,35));
    expect(locks.locked).toBe(false);
    sidebar.hidden=false;
    await vi.waitFor(()=>expect(locks.locked).toBe(true));
    hud.classList.add("hud-hidden");
    await vi.waitFor(()=>expect(locks.locked).toBe(false));
    hud.classList.remove("hud-hidden");
    await vi.waitFor(()=>expect(locks.locked).toBe(true));
    dimensionsLike(1440,900);
    await vi.waitFor(()=>expect(locks.locked).toBe(false));
    dimensionsLike(740,360);
    await vi.waitFor(()=>expect(locks.locked).toBe(true));
    handle.destroy();
    expect(locks.locked).toBe(false);
    expect(callbacks[0].disconnect).toHaveBeenCalledOnce();
    expect(callbacks[0].observed.size).toBe(0);
    expect(game.classList.contains("compact-play")).toBe(false);
    sidebar.classList.remove("collapsed");
    dimensionsLike(320,568);
    await new Promise(r=>setTimeout(r,35));
    expect(locks.locked).toBe(false);
    expect(hud.querySelector(".compact-play-warning")).toBeNull();
  });

  it("keeps compact popup bounds in the visible safe-area and removes only compact styles on desktop",()=>{
    hud.classList.add("compact-office");
    const anchor=child("hud-floor",()=>rect(300,90,370,126));
    const menu=document.createElement("div"); anchor.append(menu);
    expect(fitCompactMenu(hud,anchor,menu,304)).toBe(true);
    const left=anchor.getBoundingClientRect().left+parseFloat(menu.style.left);
    expect(left).toBeGreaterThanOrEqual(20);
    expect(left+parseFloat(menu.style.width)).toBeLessThanOrEqual(372);
    expect(parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(420);
    hud.classList.remove("compact-office");
    expect(fitCompactMenu(hud,anchor,menu,304)).toBe(false);
    expect(menu.style.width).toBe("");
    expect(menu.style.top).toBe("");
  });
});
