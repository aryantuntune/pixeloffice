// @vitest-environment jsdom
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { buildDefaultBuilding, PRESENCE_META, PresenceState } from "@pixeloffice/shared";
import { Store } from "./state";
import { mountMinimap, type MinimapHandle } from "./minimap";

let handles: MinimapHandle[];
let buffers: CanvasRenderingContext2D[];
const key = "pixeloffice.minimap.collapsed";
let width=390,height=844;
function viewport(w:number,h:number) {
  width=w;height=h;
  window.dispatchEvent(new Event("resize"));
}
beforeEach(()=>{
  handles=[];
  buffers=[];
  localStorage.clear();
  vi.stubGlobal("ResizeObserver",class{observe(){}disconnect(){}});
  vi.stubGlobal("visualViewport",undefined);
  vi.spyOn(window,"innerWidth","get").mockImplementation(()=>width);
  vi.spyOn(window,"innerHeight","get").mockImplementation(()=>height);
  // Actual minimap layout and toggle; JSDOM only stubs the painting context.
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockImplementation(function(this:HTMLCanvasElement) {
    let ctx = contexts.get(this);
    if (!ctx) {
      ctx = new Proxy({ canvas: this } as unknown as CanvasRenderingContext2D, {
        get: (obj, name) => Reflect.has(obj, name) ? Reflect.get(obj, name) : () => {},
      });
      contexts.set(this, ctx);
      buffers.push(ctx);
    }
    return ctx;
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
  return {
    handle, store,
    canvas: parent.querySelector("canvas")!,
    toggle: parent.querySelector<HTMLButtonElement>(".minimap-toggle")!,
  };
}

it("fills both runs as a single path bounded by their exact projected tiles", () => {
  viewport(390, 320);
  const { store, toggle, canvas } = mount();
  const floor = buildDefaultBuilding().floors[0];
  store.acceptFloor({ ...floor, width: 128, height: 128,
    walls: [{ x: 40, y: 12 }, { x: 42, y: 12 }, { x: 42, y: 13 }] });
  const background = buffers.find(c => c.canvas !== canvas)!;
  background.beginPath = vi.fn();
  background.rect = vi.fn();
  background.fill = vi.fn();
  toggle.click();

  const s = 54 / 128;
  expect(background.beginPath).toHaveBeenCalledOnce();
  expect(vi.mocked(background.rect).mock.calls).toEqual([
    [61 + 40 * s, 5 + 12 * s, s, s],
    [61 + 42 * s, 5 + 12 * s, s, s],
    [61 + 42 * s, 5 + 13 * s, s, s],
  ]);
  expect(background.fill).toHaveBeenCalledOnce();
});

it("separates peer markers from the floor while keeping bot fills subdued and self last", () => {
  const { toggle, store, canvas } = mount();
  const self = store.self()!;
  store.upsertPlayer({ ...self, sessionId: "bot", isNpc: true, presence: PresenceState.FOCUS });
  store.upsertPlayer({ ...self, sessionId: "peer", presence: PresenceState.IN_MEETING });
  const ctx = canvas.getContext("2d")!;
  const fills: [typeof ctx.fillStyle, number][] = [];
  const strokes: [typeof ctx.strokeStyle, number, number][] = [];
  let radius = 0;
  ctx.save = vi.fn();
  ctx.restore = vi.fn();
  ctx.arc = (_x, _y, r) => { radius = r; };
  ctx.fill = () => fills.push([ctx.fillStyle, ctx.globalAlpha]);
  ctx.stroke = () => strokes.push([ctx.strokeStyle, ctx.globalAlpha, radius + ctx.lineWidth / 2]);

  toggle.click();

  expect(fills).toEqual([
    [PRESENCE_META.FOCUS.color, 0.5],
    [PRESENCE_META.IN_MEETING.color, 1],
    [PRESENCE_META.AVAILABLE.color, 1],
  ]);
  expect(strokes).toEqual([
    ["#fff8e4", 0.95, expect.closeTo(2.6)],
    ["#fff8e4", 1, expect.closeTo(2.6)],
    ["#ffffff", 1, expect.closeTo(3.9)],
  ]);
  expect(ctx.save).toHaveBeenCalledOnce();
  expect(ctx.restore).toHaveBeenCalledOnce();
});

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
  it("batches bar measurements outside observer delivery and retires a queued resize on teardown", () => {
    let changed!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: () => void) { changed = cb; }
      observe() {}
      disconnect() {}
    });
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (n: number) => frames.delete(n));
    const { handle, toggle } = mount();
    // Change the available region without dispatching a window resize.
    width = 1440;
    height = 900;
    changed();
    changed();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(frames.size).toBe(1);
    const frame = frames.get(id)!;
    frames.clear();
    frame(0);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem(key)).toBeNull();
    changed();
    expect(frames.size).toBe(1);
    handle.destroy();
    expect(frames.size).toBe(0);
    changed();
    expect(frames.size).toBe(0);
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
