// @vitest-environment jsdom
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { buildDefaultBuilding, PresenceState } from "@pixeloffice/shared";
import { Store } from "./state";
import { mountMinimap, type MinimapHandle } from "./minimap";

let handles: MinimapHandle[];
const key = "pixeloffice.minimap.collapsed";
let width=390,height=844;
function viewport(w:number,h:number) {
  width=w;height=h;
  window.dispatchEvent(new Event("resize"));
}
beforeEach(()=>{
  handles=[];
  localStorage.clear();
  vi.stubGlobal("ResizeObserver",class{observe(){}disconnect(){}});
  vi.stubGlobal("visualViewport",undefined);
  vi.spyOn(window,"innerWidth","get").mockImplementation(()=>width);
  vi.spyOn(window,"innerHeight","get").mockImplementation(()=>height);
  // Actual minimap layout and toggle; JSDOM only stubs the painting context.
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockImplementation(function(this:HTMLCanvasElement) {
    return new Proxy({canvas:this} as unknown as CanvasRenderingContext2D,{
      get:(obj,name)=>Reflect.has(obj,name)?Reflect.get(obj,name):()=>{},
    }) as any;
  });
  viewport(390,844);
});
afterEach(()=>{
  handles.forEach(h=>h.destroy());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  const f=buildDefaultBuilding().floors[0], store=new Store("self");
  store.upsertPlayer({ sessionId:"self",userId:"synthetic",name:"Synthetic",department:"Design",avatarId:"ruby",
    dir:"up",x:0,y:0,presence:PresenceState.AVAILABLE,source:"SYSTEM",floorId:f.id });
  store.acceptFloor(f);
  const parent=document.createElement("div"); document.body.append(parent);
  const handle=mountMinimap(parent,store,{onLocate:vi.fn(),isNpcHidden:()=>false});
  handles.push(handle);
  return {handle,toggle:parent.querySelector<HTMLButtonElement>(".minimap-toggle")!};
}
describe("actual minimap preference lifecycle",()=>{
  it("defaults folded only on compact, changes default on rotation, persists only explicit button choices",()=>{
    const {toggle}=mount();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem(key)).toBeNull();
    viewport(1440,900);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem(key)).toBeNull();
    viewport(740,360);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem(key)).toBeNull();
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem(key)).toBe("0");
    viewport(390,844);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(localStorage.getItem(key)).toBe("1");
    viewport(1440,900);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
  it("loads old explicit '0' and '1' choices after a reconnect",()=>{
    localStorage.setItem(key,"0");
    const first=mount();
    expect(first.toggle.getAttribute("aria-expanded")).toBe("true");
    first.handle.destroy();
    localStorage.setItem(key,"1");
    viewport(1440,900);
    const second=mount();
    expect(second.toggle.getAttribute("aria-expanded")).toBe("false");
  });
});
