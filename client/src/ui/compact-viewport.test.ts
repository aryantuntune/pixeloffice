// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { OfficeInputLocks } from "../input-locks";
import { intersectRect, type PlayRect } from "../office-viewport";
import { mountCompactViewport, fitCompactMenu } from "./compact-viewport";
import { mountSettings } from "./settings";
import { mountOnboarding } from "./onboarding";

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

describe("hiding the office controls", () => {
  const mount = () => mountSettings(hud, {
    onZoom: vi.fn(), onReducedMotion: vi.fn(), onHideNpcs: vi.fn(),
    onShowTour: vi.fn(), onLocationSync: vi.fn(), onLocationRequest: vi.fn(),
  });
  const eye = () => hud.querySelector<HTMLButtonElement>(".hud-toggle-btn")!;

  it("hands off the focused Settings replay once, without activating an action", () => {
    const tour = mountOnboarding(hud);
    const onShowTour = vi.fn(tour.start);
    const settings = mountSettings(hud, {
      onZoom: vi.fn(), onReducedMotion: vi.fn(), onHideNpcs: vi.fn(),
      onShowTour, onLocationSync: vi.fn(), onLocationRequest: vi.fn(),
    });
    try {
      const gear = hud.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!;
      const launch = hud.querySelector<HTMLButtonElement>(".settings-tour-link")!;
      const card = hud.querySelector<HTMLElement>(".onboard-callout")!;
      gear.click();
      launch.focus();
      launch.click();
      expect(onShowTour).toHaveBeenCalledWith(launch);
      expect(document.activeElement).toBe(card);
      expect(gear.getAttribute("aria-expanded")).toBe("false");
      launch.click();
      expect(onShowTour).toHaveBeenCalledOnce();
      gear.focus();
      gear.click();
      launch.click();
      expect(onShowTour).toHaveBeenLastCalledWith(undefined);
      expect(document.activeElement).toBe(gear);
      const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
      expect(gear.dispatchEvent(held)).toBe(false);
    } finally {
      settings.destroy();
      tour.destroy();
    }
  });

  it("yields the puzzle invitation to keyboard feedback when the last call choice retires", () => {
    const style = hud.appendChild(document.createElement("style"));
    style.textContent = sheet.match(/#hud-root:has\(\.call-choice-status[^{}]+\{[^}]+\}/)?.[0] ?? "";
    const inbox = hud.appendChild(document.createElement("section"));
    const status = inbox.appendChild(document.createElement("div"));
    status.className = "call-choice-status";
    status.tabIndex = -1;
    const prompt = hud.appendChild(document.createElement("div"));
    prompt.className = "hud-interact-prompt";
    const trigger = document.createElement("button");
    trigger.className = "puzzle-trigger";
    const visibility = () => getComputedStyle(prompt).visibility;
    status.focus();
    prompt.appendChild(trigger);
    expect(visibility()).toBe("hidden");
    trigger.remove();
    expect(visibility()).toBe("visible");
    prompt.appendChild(trigger);
    status.remove();
    expect(visibility()).toBe("visible");
  });

  it("moves focus from a disappearing control to Show HUD, including an open Settings panel", () => {
    const settings = mount();
    try {
      const toggle = eye();
      const gear = hud.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!;
      const popup = hud.querySelector<HTMLElement>(".settings-pop")!;
      const bar = child("hud-topbar", () => rect(12, 12, 300, 54));
      const status = document.createElement("button");
      bar.append(status);
      // jsdom does not perform the native focus fixup or keyboard traversal.
      const css = document.createElement("style");
      css.textContent = ".hud-hidden :is(.hud-topbar, .settings-pop) { visibility: hidden; }";
      hud.append(css);
      for (const target of [status, popup.querySelector("input")!]) {
        if (target !== status) gear.click();
        target.focus();
        expect(document.activeElement).toBe(target);
        toggle.click();
        expect(document.activeElement).toBe(toggle);
        expect(toggle.getAttribute("aria-label")).toBe("Show HUD");
        expect(toggle.hasAttribute("aria-pressed")).toBe(false);
        for (const key of ["Enter", " "]) {
          const press = (repeat: boolean) => new KeyboardEvent("keydown", { key, repeat, cancelable: true, bubbles: true });
          expect(toggle.dispatchEvent(press(true))).toBe(false);
          expect(toggle.dispatchEvent(press(false))).toBe(true);
        }
        expect(popup.hidden).toBe(true);
        expect(gear.getAttribute("aria-expanded")).toBe("false");
        toggle.click();
        expect(toggle.getAttribute("aria-label")).toBe("Hide HUD");
        expect(document.activeElement).toBe(toggle);
      }
    } finally { settings.destroy(); }
  });

  it("leaves independent prompts and dialogs alone and ignores a retired toggle after a rebuild", () => {
    const first = mount();
    const old = eye();
    const prompt = document.createElement("button");
    prompt.className = "hud-interact-prompt";
    const dialog = document.createElement("dialog");
    dialog.open = true;
    const action = document.createElement("button");
    dialog.append(action);
    hud.append(prompt, dialog);
    try {
      for (const target of [prompt, action]) {
        target.focus();
        old.click();
        expect(document.activeElement).toBe(target);
        old.click();
        expect(document.activeElement).toBe(target);
      }
      old.click();
    } finally { first.destroy(); }
    const rebuilt = mount();
    try {
      const toggle = eye();
      expect(toggle.getAttribute("aria-label")).toBe("Show HUD");
      old.click();
      expect(hud.classList.contains("hud-hidden")).toBe(true);
      hud.setAttribute("inert", "");
      toggle.click();
      expect(hud.classList.contains("hud-hidden")).toBe(true);
      hud.removeAttribute("inert");
      toggle.click();
      expect(hud.classList.contains("hud-hidden")).toBe(false);
      expect(toggle.getAttribute("aria-label")).toBe("Hide HUD");
    } finally { rebuilt.destroy(); }
  });
});

describe("compact viewport session ownership",()=>{
  it("reserves a clear play area for the pad, then pauses and recovers without a new preference", async () => {
    const pad = child("walk-pad", () => rect(20, 622, 182, 728));
    const chat = child("hud-chat", () => rect(20, 737, 260, 825));
    const lock = vi.fn();
    sessions.push(mountCompactViewport(hud, game, { resizeGame: vi.fn(), onInputLock: lock }));
    expect(pad.dataset.layout).toBe("arrows");
    expect(intersectRect(currentPlay(), pad.getBoundingClientRect())).toBeNull();
    installBox(chat, () => rect(20, 568, 324, 825));
    chat.classList.add("has-error");
    await vi.waitFor(() => expect(pad.dataset.layout).toBe("paused"));
    expect(lock).toHaveBeenLastCalledWith(true);
    installBox(chat, () => rect(20, 737, 260, 825));
    chat.classList.remove("has-error");
    await vi.waitFor(() => expect(pad.dataset.layout).toBe("arrows"));
    expect(lock).toHaveBeenLastCalledWith(false);
    pad.hidden = true;
    await vi.waitFor(() => expect(currentPlay().bottom).toBeGreaterThan(728));
  });

  it("leaves a settled desktop notice untouched and releases its fit when the last obstacle leaves", async () => {
    dimensionsLike(1440,900);
    hud.classList.add("desktop-session");
    const stack = child("toast-stack has-announcement",()=>rect(520,474,920,774));
    const inbox = child("call-invitations",()=>rect(525,88,915,468));
    const onSettled = vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:vi.fn(),onSettled}));
    const fitted = ["top","center","width","height","bottom"].map(key => "--notice-"+key);
    const values = () => fitted.map(key => hud.style.getPropertyValue(key));
    const previous = values();
    expect(previous[0]).toBe("474px");
    const changes = vi.fn();
    const classes = new MutationObserver(changes);
    classes.observe(hud, { attributes: true, attributeFilter: ["class"] });
    const removed = vi.spyOn(hud.style,"removeProperty");
    const written = vi.spyOn(hud.style,"setProperty");
    onSettled.mockClear();
    stack.dispatchEvent(new Event("transitionend",{bubbles:true}));
    await vi.waitFor(()=>expect(onSettled).toHaveBeenCalled());
    classes.disconnect();
    expect(changes).not.toHaveBeenCalled();
    expect(values()).toEqual(previous);
    expect(removed.mock.calls.filter(([key])=>fitted.includes(key))).toEqual([]);
    expect(written.mock.calls.filter(([key])=>fitted.includes(key))).toEqual([]);
    inbox.remove();
    await vi.waitFor(()=>expect(values()).toEqual(["","","","",""]));
  });

  it("fits a desktop announcement above follow and blocked-path feedback without moving the camera", async () => {
    dimensionsLike(1440,900);
    child("toast-stack has-announcement",()=>rect(520,474,920,774));
    child("call-invitations",()=>rect(525,88,915,468));
    const chip = child("follow-chip",()=>rect(540,761,900,790));
    const path = child("path-feedback",()=>rect(620,761,820,790));
    const resizeGame = vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame,onInputLock:vi.fn()}));
    const height = () => hud.style.getPropertyValue("--notice-height");
    expect(height()).toBe("281px");
    // Both the stack and this passive label outlive the main HUD.
    hud.classList.add("hud-hidden");
    chip.hidden = true;
    await vi.waitFor(()=>expect(height()).toBe("426px"));
    chip.hidden = false;
    await vi.waitFor(()=>expect(height()).toBe("281px"));
    hud.classList.remove("hud-hidden");
    chip.hidden = true;
    await vi.waitFor(()=>expect(height()).toBe("426px"));
    chip.hidden = false;
    await vi.waitFor(()=>expect(height()).toBe("281px"));
    expect(chip.style.cssText).toBe("");
    // A blocked walk ends Locate. The live region remains mounted after release.
    chip.hidden = true;
    await vi.waitFor(()=>expect(height()).toBe("426px"));
    const observer = callbacks[0];
    expect(observer.observed.has(path)).toBe(true);
    path.textContent = "Path occupied.";
    observer.cb([], {} as ResizeObserver);
    await vi.waitFor(()=>expect(height()).toBe("281px"));
    path.textContent = "";
    observer.cb([], {} as ResizeObserver);
    await vi.waitFor(()=>expect(height()).toBe("426px"));
    expect(resizeGame).not.toHaveBeenCalled();
  });

  it("places the desktop announcement between a call offer and the dock without moving either one", async () => {
    dimensionsLike(1440,900);
    installBox(hud,()=>rect(0,0,1440,900));
    const stack = child("toast-stack has-announcement",()=>rect(520,64,920,175));
    const inbox = child("call-invitations",()=>rect(525,88,915,227));
    const dock = child("call-root",()=>rect(560,557,880,790));
    const retry = child("map-retry",()=>rect(589,72,851,115),true);
    const resizeGame = vi.fn(), onInputLock = vi.fn();
    const owner = mountCompactViewport(hud,game,{resizeGame,onInputLock});
    sessions.push(owner);
    const property = (name: string) => hud.style.getPropertyValue("--notice-" + name);
    expect(property("top")).toBe("233px");
    expect(property("height")).toBe("318px");
    expect(property("center")).toBe("720px");
    expect(property("width")).toBe("400px");
    inbox.hidden = true;
    await vi.waitFor(()=>expect(property("top")).toBe("64px"));
    retry.hidden = false;
    await vi.waitFor(()=>expect(property("top")).toBe("121px"));
    stack.classList.remove("has-announcement");
    await vi.waitFor(()=>expect(property("top")).toBe(""));
    expect(dock.getAttribute("style")).toBeNull();
    expect(inbox.getAttribute("style")).toBeNull();
    expect(retry.getAttribute("style")).toBeNull();
    expect(resizeGame).not.toHaveBeenCalled();
    expect(onInputLock).not.toHaveBeenCalled();
  });

  it.each(["call-invitations", "call-root"])("reserves notice space around %s only during an announcement", async panel => {
    dimensionsLike(740,300);
    installBox(hud,()=>rect(0,0,740,300));
    child("hud-topbar",()=>rect(8,8,732,52));
    child("hud-chat",()=>rect(8,210,348,292));
    child("minimap collapsed",()=>rect(618,170,732,204));
    child("emote-bar",()=>rect(8,256,348,292));
    const stack = child("toast-stack",()=>rect(106,64,506,171));
    stack.append(document.createElement("div"));
    let call = rect(116,56,506,195);
    const surface = child(panel,()=>call);
    const button = document.createElement("button");
    surface.append(button);
    button.focus();
    const resizeGame = vi.fn(), onInputLock = vi.fn();
    const owner = mountCompactViewport(hud,game,{resizeGame,onInputLock});
    sessions.push(owner);
    const trigger = hud.querySelector<HTMLButtonElement>(".office-tools-trigger")!;
    const original = currentPlay();
    resizeGame.mockClear();
    expect(trigger.hidden).toBe(true);
    expect(callbacks[0].observed.has(surface)).toBe(false);

    stack.classList.add("has-announcement");
    await vi.waitFor(()=>expect(trigger.hidden).toBe(false));
    expect(trigger.getAttribute("aria-label")).toBe("Office tools and new updates");
    expect(callbacks[0].observed.has(surface)).toBe(true);
    expect(document.activeElement).toBe(button);
    // A dock can move without a size change.
    call = rect(0,56,390,195);
    surface.style.setProperty("--panel-x","0px");
    await vi.waitFor(()=>expect(trigger.hidden).toBe(true));
    expect(hud.style.getPropertyValue("--notice-width")).toBe("216px");
    call = rect(116,56,506,195);
    surface.style.setProperty("--panel-x","116px");
    await vi.waitFor(()=>expect(trigger.hidden).toBe(false));
    stack.classList.remove("has-announcement");
    await vi.waitFor(()=>expect(trigger.hidden).toBe(true));
    expect(callbacks[0].observed.has(surface)).toBe(false);
    expect(currentPlay()).toEqual(original);
    expect(resizeGame).not.toHaveBeenCalled();
    expect(onInputLock).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  it("reserves the full chat height for cards and the folded map, including errors and wrapped rows",()=>{
    dimensionsLike(1440,900);
    const bar=child("hud-chat",()=>rect(12,803,352,888));
    const owner=mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:vi.fn()});
    sessions.push(owner);
    const observer=callbacks[0];
    expect(observer.observed.has(bar)).toBe(true);
    const height=()=>hud.style.getPropertyValue("--office-chat-height");
    function notify(target:HTMLElement){
      observer.cb([{
        target,contentRect:target.getBoundingClientRect(),
        borderBoxSize:[],contentBoxSize:[],devicePixelContentBoxSize:[],
      }],{} as ResizeObserver);
    }
    notify(bar);
    expect(height()).toBe("85px");
    installBox(bar,()=>rect(12,766.8125,352,888));
    notify(bar);
    expect(height()).toBe("122px");
    notify(hud);
    expect(height()).toBe("122px");
    dimensionsLike(320,568);
    installBox(bar,()=>rect(8,429.625,204,560));
    notify(bar);
    expect(height()).toBe("131px");
    installBox(bar,()=>rect(8,483,204,560));
    notify(bar);
    expect(height()).toBe("77px");
    owner.destroy();
    notify(bar);
    expect(height()).toBe("");
  });

  it("defers the observed update list width until after a dock resize callback", async () => {
    dimensionsLike(640,520);
    const stack = child("stack", () => rect(12,220,302,420), true);
    stack.id = "hud-bl-stack";
    child("hud-chat", () => rect(12,426,352,500));
    child("toast-stack", () => rect(120,66,520,66));
    sessions.push(mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:vi.fn()}));
    const width = () => hud.style.getPropertyValue("--notice-width");
    const original = width();
    stack.hidden = false;
    callbacks[0].cb([{
      target:stack,contentRect:stack.getBoundingClientRect(),
      borderBoxSize:[],contentBoxSize:[],devicePixelContentBoxSize:[],
    }],{} as ResizeObserver);
    // Resizing a shallower sibling here would cause a ResizeObserver loop error.
    expect(width()).toBe(original);
    await vi.waitFor(() => expect(width()).not.toBe(original));
  });

  it.each([
    // 104 for the row, 8 for clearance, a 23px notice, 4 at the bottom.
    { height: 187, control: 40, expected: "48px" },
    { height: 186, control: 40, expected: "" },
    { height: 187, control: 41, expected: "" },
    { height: 216, control: 40, expected: "77px" },
    { height: 240, control: 40, expected: "" },
  ])("measures the painted line and dock controls at $height with a $control px input", async ({ height, control, expected }) => {
    dimensionsLike(320, height);
    installBox(hud, () => rect(0, 0, 320, height));
    child("hud-topbar", () => rect(4, 8, 211, 104));
    const row = child("hud-invitation", () => rect(4, 58, 216, 104));
    row.append(document.createElement("button"));
    child("minimap collapsed", () => hud.hasAttribute("data-tight-rows")
      ? rect(222, 62, 312, 96) : rect(198, 72, 312, 106));
    const cap = () => hud.style.getPropertyValue("--compact-notice-cap");
    const dockHeight = () => parseFloat(cap()) || Math.min(86, height - 114);
    const dock = child("hud-chat", () => rect(4, height - 4 - dockHeight(), 248, height - 4));
    dock.style.padding = "4px";
    Object.defineProperty(dock, "clientHeight", { get: dockHeight });
    const input = document.createElement("input");
    input.className = "hud-chat-input";
    dock.append(input);
    installBox(input, () => rect(8, height - dockHeight(), 218, height - dockHeight() + control));
    const resizeGame = vi.fn(), lock = vi.fn(), settled = vi.fn();
    const session = mountCompactViewport(hud, game, { resizeGame, onInputLock: lock, onSettled: settled });
    sessions.push(session);
    const notice = hud.querySelector<HTMLElement>(".compact-play-warning")!;
    const dismiss = notice.querySelector("button")!;
    const play = currentPlay();
    let width = 160;
    installBox(notice, () => notice.hasAttribute("data-brief")
      ? rect(0, 0, width, 22.8) : rect(50, height / 2 - 28, 270, height / 2 + 28));
    dimensionsLike(320, height);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
    expect(cap()).toBe(expected);
    const fits = !!expected || height === 240;
    expect(notice.hasAttribute("data-brief")).toBe(fits);
    expect(dismiss.hidden).toBe(fits);
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.querySelector('[aria-hidden="true"]')?.textContent).toBe("Walking paused. Hide HUD.");
    expect(notice.firstChild?.textContent).toContain("Use the eye button");

    // A larger font may make even the shorter line impossible. No
    // leftover cap or extra walking space may survive that transition.
    width = 350;
    dimensionsLike(320, height);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(3));
    expect(cap()).toBe("");
    expect(notice.hasAttribute("data-brief")).toBe(false);
    expect(dismiss.hidden).toBe(false);
    expect(currentPlay()).toEqual(play);
    expect(lock.mock.calls).toEqual([[true]]);
    expect(resizeGame).toHaveBeenCalledTimes(1);
  });

  it("fits a two-line walking warning between an invitation and Chat on a short screen", async () => {
    dimensionsLike(320,266);
    installBox(hud, () => rect(0,0,320,266));
    child("hud-topbar", () => rect(8,8,312,52));
    child("hud-invitation", () => rect(8,58,312,104));
    child("minimap collapsed", () => rect(198,136,312,170));
    child("hud-chat", () => rect(8,176,204,258));
    child("admin-trigger", () => rect(238,220,312,258));
    const lock = vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:lock}));
    const notice = hud.querySelector<HTMLElement>(".compact-play-warning")!;
    let height = 56;
    installBox(notice, () => rect(50,103,270,103+height));
    dimensionsLike(320,266);
    await vi.waitFor(() => expect(notice.style.width).toBe("192px"));
    expect(notice.style.top).toBe("140px");
    expect(notice.style.left).toBe("96px");
    expect(notice.querySelector("button")!.hidden).toBe(true);
    // An enlarged warning must retain the explicit escape when it cannot fit.
    height = 90;
    dimensionsLike(320,266);
    await vi.waitFor(() => expect(notice.querySelector("button")!.hidden).toBe(false));
    expect(notice.style.width).toBe("");
    expect(lock.mock.calls).toEqual([[true]]);
  });

  it("moves the warning into free play space when it will not fit above the cards",async()=>{
    dimensionsLike(320,568);
    const top=child("hud-topbar",()=>rect(8,8,200,113));
    child("hud-sidebar-toggle",()=>rect(272,121,312,161));
    const chat=child("hud-chat",()=>rect(8,447,204,560));
    const error=document.createElement("span");
    error.className="chat-status--error";
    chat.append(error);
    const stack=child("stack",()=>rect(8,226,198,440));
    stack.id="hud-bl-stack";
    child("minimap collapsed",()=>rect(198,406,312,440));
    const lock=vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:lock}));
    const notice=hud.querySelector<HTMLElement>(".compact-play-warning")!;
    expect(notice.hidden).toBe(false);
    installBox(notice,()=>rect(50,248,270,320));
    dimensionsLike(320,568);
    // 226px stack top minus 6px gap, half the label, and the 8px safe inset.
    await vi.waitFor(()=>expect(notice.style.top).toBe("176px"));
    installBox(top,()=>rect(8,8,200,155));
    dimensionsLike(320,568);
    await vi.waitFor(()=>expect(notice.style.left).not.toBe(""));
    const play=currentPlay();
    expect(parseFloat(notice.style.left)).toBe((play.left+play.right)/2-12);
    expect(parseFloat(notice.style.top)).toBe((play.top+play.bottom)/2-8);
    expect(parseFloat(notice.style.width)).toBeLessThanOrEqual(play.right-play.left);
    expect(parseFloat(notice.style.maxHeight)).toBeLessThanOrEqual(play.bottom-play.top);
    expect(notice.querySelector("button")!.hidden).toBe(true);
    installBox(top,()=>rect(8,8,200,113));
    dimensionsLike(320,568);
    await vi.waitFor(()=>expect(notice.style.top).toBe("176px"));
    expect(notice.style.left).toBe("");
    expect(notice.style.width).toBe("");
    expect(notice.style.maxHeight).toBe("");
    error.remove();
    stack.hidden=true;
    installBox(chat,()=>rect(8,226,204,560));
    dimensionsLike(320,568);
    // The same space above the expanded chat is still clear without cards.
    await new Promise(r=>setTimeout(r,40));
    await vi.waitFor(()=>expect(notice.style.top).toBe("176px"));
    expect(notice.hidden).toBe(false);
    expect(lock.mock.calls).toEqual([[true]]);
  });

  it("moves the warning with the cards in the resize callback before the next animation frame",async()=>{
    dimensionsLike(320,490);
    child("hud-topbar",()=>rect(8,8,200,113));
    child("hud-sidebar-toggle",()=>rect(272,121,312,161));
    const chat=child("hud-chat",()=>rect(8,405,204,482));
    const stack=child("stack",()=>rect(8,182,198,396));
    stack.id="hud-bl-stack";
    child("minimap collapsed",()=>rect(198,328,312,362));
    const resize=vi.fn(), lock=vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame:resize,onInputLock:lock}));
    const notice=hud.querySelector<HTMLElement>(".compact-play-warning")!;
    installBox(notice,()=>rect(50,217,270,273));
    dimensionsLike(320,490);
    await vi.waitFor(()=>expect(notice.style.top).toBe("140px"));
    expect(notice.style.left).toBe("");
    resize.mockClear();
    installBox(chat,()=>rect(8,368.8125,204,482));
    installBox(stack,()=>rect(8,148,198,362));
    callbacks[0].cb([{
      target:chat,contentRect:chat.getBoundingClientRect(),
      borderBoxSize:[],contentBoxSize:[],devicePixelContentBoxSize:[],
    }],{} as ResizeObserver);
    expect(hud.style.getPropertyValue("--office-chat-height")).toBe("114px");
    expect(parseFloat(notice.style.left)).toBeGreaterThan(198);
    expect(notice.style.top).not.toBe("140px");
    expect(resize).not.toHaveBeenCalled();
    expect(lock.mock.calls).toEqual([[true]]);
  });

  it.each(["absent","hidden","separate"])("checks the topbar and chat when cards are %s",async mode=>{
    dimensionsLike(320,240);
    child("hud-topbar",()=>rect(8,8,230,146));
    child("hud-chat",()=>rect(8,126,196,232));
    child("settings-wrap",()=>rect(240,8,312,52));
    child("hud-sidebar-toggle",()=>rect(272,120,312,162));
    if(mode!=="absent") child("stack",()=>rect(8,195,196,225),mode==="hidden").id="hud-bl-stack";
    const lock=vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:lock}));
    const notice=hud.querySelector<HTMLElement>(".compact-play-warning")!;
    installBox(notice,()=>rect(50,84,270,156));
    dimensionsLike(320,240);
    const dismiss=notice.querySelector("button")!;
    await vi.waitFor(()=>expect(dismiss.hidden).toBe(false));
    expect(notice.hidden).toBe(false);
    dismiss.click();
    expect(notice.hidden).toBe(true);
    expect(lock.mock.calls).toEqual([[true]]);
  });

  it.each(["clear slot","usable space","desktop","overlay","other focus"])("recovers focus when Dismiss vanishes for %s",async mode=>{
    dimensionsLike(320,240);
    const stack=child("stack",()=>rect(8,66,312,230));
    stack.id="hud-bl-stack";
    const eye=document.createElement("button");
    eye.className="hud-toggle-btn";
    const other=document.createElement("button");
    hud.append(eye,other);
    const lock=vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:lock}));
    const notice=hud.querySelector<HTMLElement>(".compact-play-warning")!;
    installBox(notice,()=>rect(50,84,270,156));
    dimensionsLike(320,240);
    const dismiss=notice.querySelector("button")!;
    await vi.waitFor(()=>expect(dismiss.hidden).toBe(false));
    dismiss.focus();
    dimensionsLike(320,235);
    await new Promise(r=>setTimeout(r,40));
    expect(document.activeElement).toBe(dismiss);
    expect(dismiss.hidden).toBe(false);
    if(mode==="other focus") other.focus();
    if(mode==="overlay" || mode==="other focus"){
      child("settings-pop",()=>rect(8,60,300,200));
    } else if(mode==="clear slot"){
      installBox(stack,()=>rect(8,95,312,230));
      dimensionsLike(320,240);
      await vi.waitFor(()=>expect(notice.style.top).toBe("45px"));
      expect(notice.hidden).toBe(false);
      expect(dismiss.hidden).toBe(true);
    } else {
      if(mode==="desktop") dimensionsLike(1440,900);
      else dimensionsLike(320,568);
    }
    if(mode!=="clear slot") await vi.waitFor(()=>expect(notice.hidden).toBe(true));
    expect(document.activeElement).toBe(mode==="other focus" ? other : eye);
    expect(lock).toHaveBeenLastCalledWith(!["usable space","desktop"].includes(mode));
  });

  it.each(["width", "height"])("reports only tight transitions across the 128px %s boundary", async axis => {
    const report = vi.fn(), lock = vi.fn();
    let size = 127;
    installBox(hud, () => axis === "width" ? rect(0,0,size,300) : rect(0,0,300,size));
    const handle = mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:lock,onTightChange:report});
    sessions.push(handle);
    for (const next of [127,128,129,128,127]) {
      size = next;
      dimensionsLike(320,320);
      await vi.waitFor(() => {
        const play = currentPlay();
        expect(axis === "width" ? play.right - play.left : play.bottom - play.top).toBe(next);
        expect(report).toHaveBeenLastCalledWith(next < 128);
      });
    }
    dimensionsLike(1440,900);
    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith(false));
    dimensionsLike(320,320);
    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith(true));
    handle.destroy();
    expect(report.mock.calls.flat()).toEqual([true,false,true,false,true,false]);
    expect(lock.mock.calls).toEqual(report.mock.calls);
  });

  async function withDismissibleWarning() {
    dimensionsLike(320,240);
    installBox(hud, () => rect(0,0,320,240));
    child("hud-topbar", () => rect(8,8,312,52));
    const invitation = child("hud-invitation", () => rect(8,58,312,104));
    const join = document.createElement("button");
    join.style.outline = "2px solid black";
    join.style.outlineOffset = "2px";
    installBox(join, () => rect(12,59,261,103));
    invitation.append(join);
    child("minimap collapsed", () => rect(198,110,312,144));
    child("hud-chat", () => rect(8,150,204,232));
    child("ms-trigger", () => rect(224,152,312,190));
    child("admin-trigger", () => rect(238,194,312,232));
    child("settings-wrap", () => rect(218,8,312,52));
    const lock = vi.fn(), resize = vi.fn(), settled = vi.fn();
    const tight = vi.fn();
    const controller = mountCompactViewport(hud,game,{resizeGame:resize,onInputLock:lock,onSettled:settled,onTightChange:tight});
    sessions.push(controller);
    const notice = hud.querySelector<HTMLElement>(".compact-play-warning")!;
    const dismiss = notice.querySelector("button")!;
    installBox(notice, () => dismiss.hidden ? rect(50,92,270,148) : rect(50,67,270,173));
    dimensionsLike(320,240);
    await vi.waitFor(() => expect(dismiss.hidden).toBe(false));
    resize.mockClear();
    settled.mockClear();
    return { notice, dismiss, join, invitation, lock, resize, settled, controller, tight };
  }

  it("keeps the station pause when the warning is dismissed", async () => {
    const { notice, dismiss, tight, lock } = await withDismissibleWarning();
    dismiss.click();
    expect(notice.hidden).toBe(true);
    expect(tight.mock.calls).toEqual([[true]]);
    expect(lock.mock.calls).toEqual([[true]]);
  });

  it("keeps keyboard focus clear of a dismissible warning without changing the play area", async () => {
    const { notice, dismiss, join, lock, resize, settled } = await withDismissibleWarning();
    const play = currentPlay();
    join.focus();
    await vi.waitFor(() => {
      const center = parseFloat(notice.style.top), height = parseFloat(notice.style.maxHeight);
      expect(center - height / 2).toBeGreaterThanOrEqual(107);
      expect(center + height / 2).toBeLessThanOrEqual(240);
    });
    expect(document.activeElement).toBe(join);
    expect(dismiss.hidden).toBe(false);
    const position = notice.style.cssText;
    dismiss.focus();
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(document.activeElement).toBe(dismiss);
    expect(notice.style.cssText).toBe(position);
    join.focus();
    join.blur();
    await vi.waitFor(() => expect(notice.style.top).toBe(""));
    expect(notice.hidden).toBe(false);
    expect(currentPlay()).toEqual(play);
    expect(resize).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    expect(lock.mock.calls).toEqual([[true]]);
  });

  it("resets after a nested target retires without focusout and cancels queued work on destroy", async () => {
    const { notice, join, invitation, lock, settled, controller } = await withDismissibleWarning();
    join.focus();
    await vi.waitFor(() => expect(notice.style.top).not.toBe(""));
    join.remove();
    await vi.waitFor(() => expect(notice.style.top).toBe(""));
    expect(settled).not.toHaveBeenCalled();
    invitation.append(join);
    expect(lock.mock.calls).toEqual([[true]]);
    join.focus();
    controller.destroy();
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(notice.isConnected).toBe(false);
    expect(lock.mock.calls).toEqual([[true],[false]]);
  });

  it.each(["pointerup", "pointercancel", "pointerenter"])(
    "rechecks a retired nested focus target after %s without a layout pass", async event => {
      const { notice, dismiss, join, invitation, lock, resize, settled } = await withDismissibleWarning();
      join.focus();
      await vi.waitFor(() => expect(notice.style.top).not.toBe(""));
      const position = notice.style.cssText, play = currentPlay();
      const matches = hud.matches.bind(hud);
      const held = vi.spyOn(hud,"matches").mockImplementation(s => s === ":active" || matches(s));
      try {
        // Only the nested owner goes away. No resize, HUD mutation or
        // independent layout should mask a lost focus-only update.
        join.remove();
        await Promise.resolve();
        await new Promise(resolve => requestAnimationFrame(resolve));
        expect(notice.style.cssText).toBe(position);
      } finally {
        held.mockRestore();
      }
      (event === "pointerenter" ? hud : invitation).dispatchEvent(new Event(event, {bubbles:true}));
      await vi.waitFor(() => expect(notice.style.top).toBe(""));
      expect(notice.hidden || dismiss.hidden).toBe(false);
      expect(document.activeElement).toBe(document.body);
      expect(currentPlay()).toEqual(play);
      expect(lock.mock.calls).toEqual([[true]]);
      expect(resize).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
    },
  );

  it("keeps a deferred layout ahead of nested focus retirement and resumes only once", async () => {
    const { notice, join, settled, resize } = await withDismissibleWarning();
    join.focus();
    await vi.waitFor(() => expect(notice.style.top).not.toBe(""));
    const position = notice.style.cssText;
    const matches = hud.matches.bind(hud);
    const held = vi.spyOn(hud,"matches").mockImplementation(s => s === ":active" || matches(s));
    try {
      dimensionsLike(320,240);
      await vi.waitFor(() => expect(settled).toHaveBeenCalled());
      join.remove();
      await Promise.resolve();
      await new Promise(resolve => requestAnimationFrame(resolve));
      expect(notice.style.cssText).toBe(position);
    } finally {
      held.mockRestore();
    }
    settled.mockClear();
    hud.dispatchEvent(new Event("pointerup"));
    hud.dispatchEvent(new Event("pointerenter"));
    await vi.waitFor(() => expect(notice.style.top).toBe(""));
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(settled).toHaveBeenCalledTimes(1);
    expect(resize).not.toHaveBeenCalled();
  });

  it("keeps the wrapped row fit stable and restores ordinary spacing at full clearance", async () => {
    dimensionsLike(320, 240);
    const tight = () => hud.hasAttribute("data-tight-rows");
    const invitation = child("hud-invitation", () => rect(20, 66, tight() ? 204 : 302, 112));
    invitation.append(document.createElement("button"));
    let y = 119; // Seven pixels leave only three beyond the outline.
    child("minimap collapsed", () => tight() ? rect(212, 66, 302, 100) : rect(188, y, 302, y + 34));
    const dock = child("hud-chat", () => rect(20, 155, 202, 216));
    const input = document.createElement("input");
    dock.append(input);
    input.value = "local draft";
    input.focus();
    input.setSelectionRange(2, 7);
    const settled = vi.fn();
    sessions.push(mountCompactViewport(hud, game, { resizeGame: vi.fn(), onInputLock: vi.fn(), onSettled: settled }));
    expect(hud.dataset.tightRows).toBe("invitation");
    dock.scrollTop = 12;
    dimensionsLike(320, 240);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
    expect(tight()).toBe(true);
    expect(dock.scrollTop).toBe(12);
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd, input.value]).toEqual([2, 7, "local draft"]);
    y++;
    dimensionsLike(320, 240);
    await vi.waitFor(() => expect(tight()).toBe(false));
  });

  it("budgets for a wrapped invitation without exposing its controls or its empty row", async () => {
    dimensionsLike(320, 240);
    let bottom = 134;
    const measuring = () => hud.hasAttribute("data-measure-invitation");
    const row = child("hud-invitation", () => measuring() ? rect(20, 66, 288, bottom) : rect(0, 0, 0, 0));
    const join = document.createElement("button");
    join.hidden = true;
    row.append(join);
    child("hud-chat", () => rect(20, 139, 204, 216));
    const settled = vi.fn();
    sessions.push(mountCompactViewport(hud, game, { resizeGame: vi.fn(), onInputLock: vi.fn(), onSettled: settled }));
    const limit = () => hud.style.getPropertyValue("--compact-dock-top");
    expect(hud.dataset.tightRows).toBe("invitation");
    expect(limit()).toBe("134px"); // Row bottom relative to the inset HUD, plus the gap.
    expect(measuring()).toBe(false);
    expect(join.hidden).toBe(true);
    expect(row.getBoundingClientRect().height).toBe(0);
    bottom = 152;
    dimensionsLike(320, 240);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
    expect(limit()).toBe("152px");
    bottom = 130;
    dimensionsLike(320, 240);
    await vi.waitFor(() => expect(hud.dataset.tightRows).toBeUndefined());
    expect(measuring()).toBe(false);
    expect(limit()).toBe("");
    expect(join.hidden).toBe(true);
  });

  it("defers a row change through a press and refits on release outside the HUD", async () => {
    dimensionsLike(300, 240);
    const top = child("hud-invitation", () => rect(20, 112, 276, 158), true);
    top.append(document.createElement("button"));
    child("hud-chat", () => rect(20, 120, 182, 216));
    const settled = vi.fn();
    const session = mountCompactViewport(hud, game, { resizeGame: vi.fn(), onInputLock: vi.fn(), onSettled: settled });
    sessions.push(session);
    const matches = hud.matches.bind(hud);
    const pressed = vi.spyOn(hud, "matches").mockImplementation(s => s === ":active" || matches(s));
    top.hidden = false;
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
    expect(hud.dataset.tightRows).toBeUndefined();
    pressed.mockRestore();
    document.body.dispatchEvent(new Event("pointerup", { bubbles: true }));
    await vi.waitFor(() => expect(hud.dataset.tightRows).toBe("invitation"));
    session.destroy();
    expect(hud.dataset.tightRows).toBeUndefined();
    settled.mockClear();
    window.dispatchEvent(new Event("pointercancel"));
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(settled).not.toHaveBeenCalled();
  });

  it("defers a resize during a pointer press without treating a text field as keyboard focus", async () => {
    const { notice, dismiss, settled } = await withDismissibleWarning();
    const input = document.createElement("input");
    installBox(input, () => rect(8,150,204,194));
    hud.querySelector(".hud-chat")!.append(input);
    const matches = hud.matches.bind(hud);
    const pressed = vi.spyOn(hud, "matches").mockImplementation(s => s === ":active" || matches(s));
    dimensionsLike(320,240);
    input.focus();
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(notice.style.top).toBe("");
    expect(document.activeElement).toBe(input);
    pressed.mockRestore();
    settled.mockClear();
    input.dispatchEvent(new Event("pointercancel", {bubbles:true}));
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    expect(notice.style.top).toBe("");
    expect(dismiss.hidden).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  it("requires a fresh Enter after dismissing the warning returns focus to the HUD toggle", async () => {
    dimensionsLike(320, 240);
    child("stack", () => rect(8, 66, 312, 230)).id = "hud-bl-stack";
    const settings = mountSettings(hud, {
      onZoom: vi.fn(), onReducedMotion: vi.fn(), onHideNpcs: vi.fn(),
      onShowTour: vi.fn(), onLocationSync: vi.fn(), onLocationRequest: vi.fn(),
    });
    try {
      const eye = hud.querySelector<HTMLButtonElement>(".hud-toggle-btn")!;
      const lock = vi.fn();
      sessions.push(mountCompactViewport(hud, game, { resizeGame: vi.fn(), onInputLock: lock }));
      const warning = hud.querySelector<HTMLElement>(".compact-play-warning")!;
      installBox(warning, () => rect(50, 84, 270, 156));
      dimensionsLike(320, 240);
      const dismiss = warning.querySelector("button")!;
      await vi.waitFor(() => expect(dismiss.hidden).toBe(false));
      dismiss.focus();
      dismiss.click();
      expect(document.activeElement).toBe(eye);

      // JSDOM does not synthesize a button click from keydown. Check the
      // browser's default action is cancelled only for the held Enter.
      const press = (repeat: boolean) => eye.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", repeat, bubbles: true, cancelable: true,
      }));
      expect(press(true)).toBe(false);
      expect(press(false)).toBe(true);
      expect(lock.mock.calls).toEqual([[true]]);
    } finally {
      settings.destroy();
    }
  });

  it("allows explicit dismissal with no usable space without lifting the walking lock",async()=>{
    dimensionsLike(320,240);
    const stack=child("stack",()=>rect(8,66,312,230));
    stack.id="hud-bl-stack";
    const eye=document.createElement("button");
    eye.className="hud-toggle-btn";
    hud.append(eye);
    const lock=vi.fn();
    sessions.push(mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:lock}));
    const notice=hud.querySelector<HTMLElement>(".compact-play-warning")!;
    installBox(notice,()=>rect(50,84,270,156));
    dimensionsLike(320,240);
    await vi.waitFor(()=>expect(notice.querySelector("button")?.hidden).toBe(false));
    const dismiss=notice.querySelector("button")!;
    expect(dismiss.textContent).toContain("Dismiss");
    dismiss.focus();
    dismiss.click();
    expect(document.activeElement).toBe(eye);
    expect(notice.hidden).toBe(true);
    dimensionsLike(320,235);
    await new Promise(r=>setTimeout(r,40));
    expect(notice.hidden).toBe(true);
    expect(lock.mock.calls).toEqual([[true]]);
    dimensionsLike(1440,900);
    await vi.waitFor(()=>expect(lock).toHaveBeenLastCalledWith(false));
    dimensionsLike(320,240);
    await vi.waitFor(()=>expect(notice.hidden).toBe(false));
    expect(lock.mock.calls).toEqual([[true],[false],[true]]);
  });

  it("reports only visible desktop panels and releases them on hide, resize and teardown",async()=>{
    dimensionsLike(1280,720);
    let left=1028;
    const team=child("hud-sidebar",()=>rect(left,64,1268,444));
    child("hud-chat",()=>rect(12,600,320,708),true);
    const overlays=vi.fn();
    const handle=mountCompactViewport(hud,game,{resizeGame:vi.fn(),onInputLock:vi.fn(),onLabelObstacles:overlays});
    sessions.push(handle);
    expect(overlays).toHaveBeenLastCalledWith([rect(1028,64,1268,444)]);
    left=1004;
    team.dispatchEvent(new Event("animationend",{bubbles:true}));
    await vi.waitFor(()=>expect(overlays).toHaveBeenLastCalledWith([rect(1004,64,1268,444)]));
    hud.classList.add("hud-hidden");
    await vi.waitFor(()=>expect(overlays).toHaveBeenLastCalledWith([]));
    hud.classList.remove("hud-hidden");
    await vi.waitFor(()=>expect(overlays).toHaveBeenLastCalledWith([rect(1004,64,1268,444)]));
    dimensionsLike(390,844);
    await vi.waitFor(()=>expect(overlays).toHaveBeenLastCalledWith([]));
    handle.destroy();
    overlays.mockClear();
    team.dispatchEvent(new Event("animationend",{bubbles:true}));
    await new Promise(r=>setTimeout(r,35));
    expect(overlays).not.toHaveBeenCalled();
  });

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
      // Placement measures the warning immediately after clearing its geometry.
      // Reduced-motion CSS still supplies a small nonzero duration.
      expect(getComputedStyle(notice).transitionProperty).toBe("none");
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

  it.each(["desktop","compact"])("passes fresh walks and plain station presses from the closed %s toolbar",layout=>{
    hud.classList.toggle("compact-office",layout==="compact");
    const settings=mountSettings(hud,{onZoom:vi.fn(),onReducedMotion:vi.fn(),onHideNpcs:vi.fn(),
      onShowTour:vi.fn(),onLocationSync:vi.fn(),onLocationRequest:vi.fn()});
    const eye=hud.querySelector<HTMLButtonElement>(".hud-toggle-btn")!;
    const gear=hud.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
    const slider=hud.querySelector<HTMLInputElement>(".settings-slider")!;
    const checkbox=hud.querySelector<HTMLInputElement>(".settings-toggle input")!;
    const keys:string[]=[];
    hud.addEventListener("keydown",event=>keys.push(event.key));
    const releases:string[]=[];
    hud.addEventListener("keyup",event=>releases.push(event.key));
    const keyCodes:Record<string,number>={ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,
      a:65,d:68,s:83,w:87,W:87,e:69,Enter:13," ":32,Escape:27};
    const press=(el:HTMLElement,key:string,options:KeyboardEventInit={})=>
      el.dispatchEvent(new KeyboardEvent("keydown",{key,keyCode:keyCodes[key],bubbles:true,...options}));
    try {
      eye.focus();
      eye.click();
      expect(document.activeElement).toBe(eye);
      // The eye is the only visible control. A held key must first be released.
      expect(hud.classList.contains("hud-hidden")).toBe(true);
      press(gear,"ArrowRight");
      press(gear,"e");
      press(eye,"ArrowLeft",{repeat:true});
      press(eye,"e",{repeat:true});
      press(eye,"a",{ctrlKey:true});
      press(eye,"ArrowLeft",{altKey:true});
      press(eye,"a",{metaKey:true});
      expect(keys).toEqual([]);
      press(eye,"ArrowLeft"); press(eye,"a"); press(eye," "); press(eye,"Enter");
      press(eye,"e");
      expect(keys).toEqual(["ArrowLeft","a","e"]);
      keys.pop();
      eye.click();
      press(eye,"ArrowRight");
      gear.focus();
      gear.click();
      press(gear,"e"); press(slider,"e");
      press(gear,"ArrowDown"); press(slider,"ArrowLeft"); press(slider,"w");
      checkbox.focus();
      press(checkbox," "); press(checkbox,"ArrowUp");
      expect(keys).toEqual(["ArrowLeft","a","ArrowRight"]);
      checkbox.dispatchEvent(new KeyboardEvent("keyup",{key:"ArrowRight",bubbles:true}));
      expect(releases).toEqual(["ArrowRight"]);
      slider.focus();
      press(slider,"Escape");
      expect(keys.pop()).toBe("Escape");
      expect(document.activeElement).toBe(gear);
      press(gear,"w",{repeat:true});
      press(gear,"e",{repeat:true});
      expect(keys).toEqual(["ArrowLeft","a","ArrowRight"]);
      press(gear,"W"); press(gear," ");
      expect(keys).toEqual(["ArrowLeft","a","ArrowRight","W"]);
      for (const control of [eye,gear]) {
        control.focus();
        keys.length=0;
        press(control===eye?gear:eye,"w");
        press(control,"Enter"); press(control," "); press(control,"Tab");
        press(control,"1",{keyCode:49});
        press(control===eye?gear:eye,"e");
        for (const modifier of ["ctrlKey","metaKey","altKey","shiftKey","repeat","isComposing"]) {
          press(control,"e",{[modifier]:true});
        }
        hud.setAttribute("inert","");
        press(control,"ArrowLeft");
        press(control,"e");
        hud.removeAttribute("inert");
        control.focus();
        const hidden = vi.fn(()=>false);
        control.checkVisibility = hidden;
        press(control,"e");
        expect(hidden).toHaveBeenCalledWith({checkOpacity:true,checkVisibilityCSS:true});
        hidden.mockReturnValue(true);
        control.disabled=true;
        press(control,"e");
        control.disabled=false;
        control.focus();
        expect(keys).toEqual([]);
        press(control,"e");
        expect(keys).toEqual(["e"]);
        keys.length=0;
        // Phaser looks up keyCode even on a non-Latin keyboard layout.
        press(control,"ц",{code:"KeyW",keyCode:87});
        press(control,"ф",{code:"KeyA",keyCode:65});
        press(control,"ы",{code:"KeyS",keyCode:83});
        press(control,"в",{code:"KeyD",keyCode:68});
        press(control,"ArrowUp");
        press(control,"ArrowDown",{shiftKey:true});
        press(control,"ArrowLeft");
        press(control,"ArrowRight");
        press(control,"w",{code:"KeyZ",keyCode:90});
        press(control,"ц",{keyCode:87,repeat:true});
        press(control,"ц",{keyCode:87,ctrlKey:true});
        press(control,"ц",{keyCode:87,isComposing:true});
        expect(keys).toEqual(["ц","ф","ы","в","ArrowUp","ArrowDown","ArrowLeft","ArrowRight"]);
      }
      const replacement = gear.cloneNode(true) as HTMLButtonElement;
      gear.replaceWith(replacement);
      replacement.focus();
      keys.length=0;
      press(replacement,"e");
      expect(keys).toEqual([]);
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

  it("keeps the measured game root and its canvas instantaneous across compact play", () => {
    // The parent is measured synchronously. An inherited visibility transition
    // on the canvas can also leave WebKit a frame behind the accepted map.
    const rule = sheet.match(/body\.office-route #game-root,\s*body\.office-route #game-root canvas\s*\{[^}]+\}/)?.[0];
    const style = document.createElement("style");
    style.textContent = "* { transition-property: all; transition-duration: 0.001ms; }\n" + (rule ?? "");
    document.head.append(style);
    const canvas = document.createElement("canvas");
    game.append(canvas);
    document.body.classList.add("office-route");
    try {
      for (const compact of [false, true, false]) {
        game.classList.toggle("compact-play", compact);
        expect(getComputedStyle(game).transitionProperty).toBe("none");
        expect(getComputedStyle(canvas).transitionProperty).toBe("none");
        expect(getComputedStyle(hud).transitionProperty).toBe("all");
      }
      document.body.classList.remove("office-route");
      expect(getComputedStyle(game).transitionProperty).toBe("all");
      expect(getComputedStyle(canvas).transitionProperty).toBe("all");
    } finally {
      document.body.classList.remove("office-route");
      style.remove();
    }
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
