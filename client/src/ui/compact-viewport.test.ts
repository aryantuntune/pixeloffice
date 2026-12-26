// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { OfficeInputLocks } from "../input-locks";
import { intersectRect, type PlayRect } from "../office-viewport";
import { mountCompactViewport, fitCompactMenu } from "./compact-viewport";
import { mountSettings } from "./settings";

const sheet = readFileSync(existsSync("src/styles.css") ? "src/styles.css" : "client/src/styles.css","utf8");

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

  it("suspends compact walking behind an explicitly open navigation/settings popup and a zero visual viewport",async()=>{
    child("hud-topbar",()=>rect(12,12,284,82));
    const floor=child("hud-floor-menu",()=>rect(20,92,320,240),true);
    const status=child("hud-status-menu",()=>rect(20,92,280,240),true);
    const settings=child("settings-pop",()=>rect(20,92,320,440),true);
    const lock=vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:lock}));
    const first=currentPlay();
    expect(lock).not.toHaveBeenCalled();
    floor.hidden=false;
    await vi.waitFor(()=>expect(lock).toHaveBeenLastCalledWith(true));
    status.hidden=false;
    floor.hidden=true;
    await new Promise(r=>setTimeout(r,30));
    expect(lock).toHaveBeenCalledTimes(1);
    settings.hidden=false;
    status.hidden=true;
    await new Promise(r=>setTimeout(r,30));
    expect(lock).toHaveBeenCalledTimes(1);
    settings.hidden=true;
    await vi.waitFor(()=>expect(lock).toHaveBeenLastCalledWith(false));
    // Deliberate popovers don't force a camera reframe during their open state.
    expect(currentPlay()).toEqual(first);
    dimensionsLike(0,0);
    await vi.waitFor(()=>expect(lock).toHaveBeenLastCalledWith(true));
    await vi.waitFor(()=>expect(currentPlay().right-currentPlay().left).toBe(1));
    expect(currentPlay().bottom-currentPlay().top).toBe(1);
    expect(hud.querySelector<HTMLElement>(".compact-play-warning")!.hidden).toBe(false);
    dimensionsLike(390,844);
    await vi.waitFor(()=>expect(lock).toHaveBeenLastCalledWith(false));
    expect(currentPlay()).toEqual(first);
  });

  it("keeps the tiny-viewport warning above ordinary controls and below the real HUD recovery toggle",async()=>{
    // JSDOM does not paint or hit-test. Exercise the real Settings toggle
    // and CSS stacking rule; a Chromium fixture verifies actual pixels/hits.
    dimensionsLike(320,240);
    const top=child("hud-topbar",()=>rect(12,12,240,116));
    const chat=child("hud-chat",()=>rect(12,154,306,224));
    const map=child("minimap collapsed",()=>rect(246,100,306,150));
    const team=child("hud-sidebar collapsed",()=>rect(150,90,306,200));
    const floor=child("hud-floor-menu",()=>rect(18,60,305,186),true);
    const status=child("hud-status-menu",()=>rect(18,120,290,192),true);
    const settings=mountSettings(hud,{onZoom:vi.fn(),onReducedMotion:vi.fn(),onHideNpcs:vi.fn(),
      onShowTour:vi.fn(),onLocationSync:vi.fn(),onLocationRequest:vi.fn()});
    const wrap=hud.querySelector<HTMLElement>(".settings-wrap")!;
    const toggle=wrap.querySelector<HTMLButtonElement>(".hud-toggle-btn")!;
    installBox(wrap,()=>rect(242,16,310,50));
    installBox(toggle,()=>rect(242,16,278,50));
    const gear=wrap.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
    const settingsPop=wrap.querySelector<HTMLElement>(".settings-pop")!;
    installBox(settingsPop,()=>rect(60,52,306,210));
    const style=document.createElement("style");
    const selectors=[/\.hud-topbar\s*\{[^}]+\}/g,/\.settings-wrap\s*\{[^}]+\}/g,/#hud-root \.compact-play-warning\s*\{[^}]+\}/g];
    const rules=selectors.map((r,i)=>Array.from(sheet.matchAll(r),m=>m[0]).find(rule=>i===2||rule.includes("z-index:")));
    expect(rules.every(Boolean)).toBe(true);
    style.textContent=rules.join("\n");
    document.head.append(style);
    const lock=vi.fn();
    const handle=mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:lock});
    sessions.push(handle);
    try{
      const notice=hud.querySelector<HTMLElement>(".compact-play-warning")!;
      expect(notice.hidden).toBe(false);
      expect(notice.getAttribute("role")).toBe("status");
      expect(notice.textContent).toContain("eye button");
      expect(Number(getComputedStyle(notice).zIndex)).toBeGreaterThan(Number(getComputedStyle(top).zIndex));
      expect(Number(getComputedStyle(notice).zIndex)).toBeLessThan(Number(getComputedStyle(wrap).zIndex));
      expect(getComputedStyle(notice).pointerEvents).toBe("auto");
      expect(lock).toHaveBeenLastCalledWith(true);
      // All deliberate visible overlays have precedence over the notice;
      // their open/close never releases the underlying geometry lock.
      const overlays=[
        ()=>{map.classList.remove("collapsed");return ()=>map.classList.add("collapsed")},
        ()=>{team.classList.remove("collapsed");return ()=>team.classList.add("collapsed")},
        ()=>{floor.hidden=false;return ()=>{floor.hidden=true}},
        ()=>{status.hidden=false;return ()=>{status.hidden=true}},
        ()=>{gear.click();return ()=>gear.click()},
      ];
      for(const show of overlays){
        const close=show();
        await vi.waitFor(()=>expect(notice.hidden).toBe(true));
        expect(lock).toHaveBeenCalledTimes(1);
        close();
        await vi.waitFor(()=>expect(notice.hidden).toBe(false));
        expect(lock).toHaveBeenCalledTimes(1);
      }
      // A hidden role-controlled menu never suppresses the notice.
      floor.hidden=true;
      dimensionsLike(0,0);
      await vi.waitFor(()=>expect(currentPlay().right-currentPlay().left).toBe(1));
      expect(notice.hidden).toBe(false);
      expect(lock).toHaveBeenCalledTimes(1);
      dimensionsLike(320,240);
      await vi.waitFor(()=>expect(currentPlay().right-currentPlay().left).toBeGreaterThan(1));
      toggle.click();
      expect(hud.classList.contains("hud-hidden")).toBe(true);
      await vi.waitFor(()=>expect(notice.hidden).toBe(true));
      expect(lock).toHaveBeenLastCalledWith(false);
      // Tight status recurs if the user restores controls in the same space.
      toggle.click();
      await vi.waitFor(()=>expect(notice.hidden).toBe(false));
      expect(lock).toHaveBeenLastCalledWith(true);
      expect(chat.isConnected&&map.isConnected).toBe(true);
    }finally{handle.destroy();settings.destroy();style.remove()}
  });

  it("lets movement keys reach the game after using the compact eye without taking native controls",()=>{
    const settings=mountSettings(hud,{onZoom:vi.fn(),onReducedMotion:vi.fn(),onHideNpcs:vi.fn(),
      onShowTour:vi.fn(),onLocationSync:vi.fn(),onLocationRequest:vi.fn()});
    const eye=hud.querySelector<HTMLButtonElement>(".hud-toggle-btn")!;
    const gear=hud.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
    const slider=hud.querySelector<HTMLInputElement>(".settings-slider")!;
    const keys:string[]=[];
    hud.addEventListener("keydown",event=>keys.push(event.key));
    const keyCodes:Record<string,number>={ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,
      a:65,d:68,s:83,w:87,W:87,Enter:13," ":32,Escape:27};
    const press=(el:HTMLElement,key:string,options:KeyboardEventInit={})=>
      el.dispatchEvent(new KeyboardEvent("keydown",{key,keyCode:keyCodes[key],bubbles:true,...options}));
    try {
      eye.focus();
      press(eye,"ArrowLeft");
      expect(keys).toEqual([]); // desktop keyboard behavior stays unchanged
      hud.classList.add("compact-office");
      eye.click();
      expect(document.activeElement).toBe(eye);
      // A held key from the tight viewport must be released before it can walk.
      press(eye,"ArrowLeft",{repeat:true});
      press(eye,"a",{ctrlKey:true});
      press(eye,"ArrowLeft",{altKey:true});
      press(eye,"a",{metaKey:true});
      expect(keys).toEqual([]);
      press(eye,"ArrowLeft"); press(eye,"a"); press(eye," "); press(eye,"Enter");
      expect(keys).toEqual(["ArrowLeft","a"]);
      eye.click();
      press(eye,"ArrowRight");
      gear.click();
      press(gear,"ArrowDown"); press(slider,"ArrowLeft"); press(slider,"w");
      expect(keys).toEqual(["ArrowLeft","a","ArrowRight"]);
      slider.focus();
      press(slider,"Escape");
      expect(keys.pop()).toBe("Escape");
      expect(document.activeElement).toBe(gear);
      press(gear,"w",{repeat:true});
      expect(keys).toEqual(["ArrowLeft","a","ArrowRight"]);
      press(gear,"W"); press(gear," ");
      expect(keys).toEqual(["ArrowLeft","a","ArrowRight","W"]);
      for (const control of [eye,gear]) {
        control.focus();
        keys.length=0;
        // Phaser looks up keyCode even on a non-Latin keyboard layout.
        press(control,"ц",{code:"KeyW",keyCode:87});
        press(control,"ф",{code:"KeyA",keyCode:65});
        press(control,"ы",{code:"KeyS",keyCode:83});
        press(control,"в",{code:"KeyD",keyCode:68});
        press(control,"ArrowUp");
        press(control,"ArrowDown",{shiftKey:true});
        press(control,"w",{code:"KeyZ",keyCode:90});
        press(control,"ц",{keyCode:87,repeat:true});
        press(control,"ц",{keyCode:87,ctrlKey:true});
        press(control,"ц",{keyCode:87,isComposing:true});
        expect(keys).toEqual(["ц","ф","ы","в","ArrowUp","ArrowDown"]);
      }
    } finally {settings.destroy()}
  });

  it("keeps the send hint readable on a narrow display without disturbing a chat draft",async()=>{
    const chat=child("hud-chat",()=>rect(8,460,204,540));
    const field=document.createElement("input");
    field.className="hud-chat-input";
    field.placeholder="Say something… (Enter to send)";
    field.value="unsent";
    chat.append(field);
    let width=196;
    Object.defineProperty(field,"clientWidth",{get:()=>width});
    dimensionsLike(320,568);
    sessions.push(mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:vi.fn()}));
    expect(field.placeholder).toBe("Chat (Enter to send)");
    width=266;
    dimensionsLike(390,844);
    await vi.waitFor(()=>expect(field.placeholder).toBe("Say something… (Enter to send)"));
    width=196;
    dimensionsLike(320,568);
    await vi.waitFor(()=>expect(field.placeholder).toBe("Chat (Enter to send)"));
    sessions[0].destroy();
    expect(field.placeholder).toBe("Say something… (Enter to send)");
    expect(field.value).toBe("unsent");
  });

  it("disables the exact compact HUD glide transition on measured controls, but not desktop",()=>{
    // JSDOM has no layout/animation clock; apply this exact CSS rule to actual
    // DOM nodes and check the cascade against a pre-existing decorative glide.
    const rule=sheet.match(/#hud-root\.compact-office :is\(\.hud-topbar,\.hud-sidebar,\.hud-sidebar-toggle,\.hud-chat,\s*#hud-bl-stack,\.minimap,\.admin-trigger,\.ms-trigger,\.settings-wrap > \.settings-trigger,\.hud-interact-prompt\)\s*\{[^}]+\}/)?.[0];
    expect(rule).toBeTruthy();
    const styles=document.createElement("style");
    styles.textContent=".measured { transition: transform 0.35s ease, opacity 0.25s ease; }\n"+rule;
    document.head.append(styles);
    const classes=["hud-topbar","hud-sidebar","hud-sidebar-toggle","hud-chat","minimap","admin-trigger","ms-trigger","hud-interact-prompt"];
    const nodes:HTMLElement[]=classes.map(c=>child(c+" measured",()=>rect(0,0,20,20)));
    const stack=child("measured",()=>rect(0,0,20,20));stack.id="hud-bl-stack";nodes.push(stack);
    const settings=child("settings-wrap",()=>rect(0,0,20,20));
    const gear=document.createElement("button");gear.className="settings-trigger measured";settings.append(gear);nodes.push(gear);
    try{
      for(const el of nodes)expect(getComputedStyle(el).transition).toContain("0.35s");
      hud.classList.add("compact-office");
      for(const el of nodes)expect(getComputedStyle(el).transition).toBe("none");
      hud.classList.remove("compact-office");
      for(const el of nodes)expect(getComputedStyle(el).transition).toContain("0.35s");
    }finally{styles.remove()}
  });

  it("keeps the actual Settings popup within an offset compact visual viewport and restores desktop placement",()=>{
    hud.classList.add("compact-office");
    dimensionsLike(264,260,30,44);
    const settings=mountSettings(hud,{onZoom:vi.fn(),onReducedMotion:vi.fn(),onHideNpcs:vi.fn(),
      onShowTour:vi.fn(),onLocationSync:vi.fn(),onLocationRequest:vi.fn()});
    const wrap=hud.querySelector<HTMLElement>(".settings-wrap")!;
    const gear=wrap.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
    const pop=wrap.querySelector<HTMLElement>(".settings-pop")!;
    installBox(wrap,()=>rect(dimensions.offsetLeft+dimensions.width-92,dimensions.offsetTop+16,
      dimensions.offsetLeft+dimensions.width-18,dimensions.offsetTop+50));
    try{
      gear.click();
      expect(pop.hidden).toBe(false);
      const x=wrap.getBoundingClientRect().left+parseFloat(pop.style.left);
      expect(x).toBeGreaterThanOrEqual(dimensions.offsetLeft+20);
      expect(x+parseFloat(pop.style.width)).toBeLessThanOrEqual(dimensions.offsetLeft+dimensions.width-18);
      expect(wrap.getBoundingClientRect().bottom+6+parseFloat(pop.style.maxHeight)).toBeLessThanOrEqual(dimensions.offsetTop+dimensions.height-24);
      dimensionsLike(172,190,80,110);
      const moved=wrap.getBoundingClientRect().left+parseFloat(pop.style.left);
      expect(moved).toBeGreaterThanOrEqual(dimensions.offsetLeft+20);
      expect(moved+parseFloat(pop.style.width)).toBeLessThanOrEqual(dimensions.offsetLeft+dimensions.width-18);
      hud.classList.remove("compact-office");
      dimensionsLike(1440,900);
      expect(pop.style.width).toBe("");
      expect(pop.style.left).toBe("");
      expect(pop.style.maxHeight).toBe("");
    }finally{settings.destroy()}
    expect(callbacks[0].disconnect).toHaveBeenCalledOnce();
  });

  it("refits visible menus after an offset-only visual scroll settles the HUD anchor",async()=>{
    dimensionsLike(264,260,30,44);
    // The actual CSS anchor changes only after the controller's rAF assigns
    // its new position. Offset-only movement does not resize its box, so
    // ResizeObserver cannot repair a pre-measure fit.
    const applied=(key:string, fallback:number)=>{
      const n=parseFloat(hud.style.getPropertyValue("--office-visible-"+key));
      return Number.isFinite(n)?n:fallback;
    };
    const parentRect=()=>rect(applied("left",0)+12,applied("top",0)+8,
      applied("left",0)+applied("width",264)-10,applied("top",0)+applied("height",260)-16);
    installBox(hud,parentRect);
    const settings=mountSettings(hud,{onZoom:vi.fn(),onReducedMotion:vi.fn(),onHideNpcs:vi.fn(),
      onShowTour:vi.fn(),onLocationSync:vi.fn(),onLocationRequest:vi.fn()});
    const wrap=hud.querySelector<HTMLElement>(".settings-wrap")!;
    installBox(wrap,()=>{const r=parentRect();return rect(r.right-82,r.top+8,r.right-8,r.top+42)});
    const gear=wrap.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
    const pop=wrap.querySelector<HTMLElement>(".settings-pop")!;
    const floor=child("hud-floor",()=>{const r=parentRect();return rect(r.left+8,r.top+8,r.left+80,r.top+42)});
    const floorMenu=document.createElement("div");floorMenu.className="hud-floor-menu";floor.append(floorMenu);
    installBox(floorMenu,()=>rect(0,0,1,1));
    // Same ordering as createHud's existing visual scroll listener.
    const prefit=()=>fitCompactMenu(hud,floor,floorMenu,304);
    visual.addEventListener("scroll",prefit);
    const handle=mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:vi.fn(),
      onSettled:()=>{settings.fitPopup();prefit()}});
    sessions.push(handle);
    try{
      gear.click();
      expect(pop.hidden).toBe(false);
      const inBounds=(anchor:HTMLElement,menu:HTMLElement)=>{
        const x=anchor.getBoundingClientRect().left+parseFloat(menu.style.left);
        expect(x).toBeGreaterThanOrEqual(dimensions.offsetLeft+20);
        expect(x+parseFloat(menu.style.width)).toBeLessThanOrEqual(dimensions.offsetLeft+dimensions.width-18);
      };
      inBounds(wrap,pop);inBounds(floor,floorMenu);
      Object.assign(dimensions,{offsetLeft:420});
      visual.dispatchEvent(new Event("scroll"));
      // No fake ResizeObserver notification. The post-measure callback, not
      // a resize event, must fix both menus after the anchor moves.
      await vi.waitFor(()=>expect(applied("left",0)).toBe(420));
      inBounds(wrap,pop);inBounds(floor,floorMenu);
    }finally{handle.destroy();visual.removeEventListener("scroll",prefit);settings.destroy()}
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
