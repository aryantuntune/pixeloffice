// @vitest-environment jsdom
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { buildDefaultBuilding, PRESENCE_META, PresenceState } from "@pixeloffice/shared";
import { minimapFrame } from "../minimap-view";
import { Store } from "./state";
import { stubDialogs } from "./dialog-fixture";
import { mountMinimap, type MinimapHandle } from "./minimap";

let frames: Map<number, FrameRequestCallback>;
function flush() {
  const scheduled = [...frames.values()];
  frames.clear();
  for (const frame of scheduled) frame(0);
}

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
  frames = new Map();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++id, fn);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (ticket: number) => frames.delete(ticket));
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
  const team = document.createElement("div");
  team.className = "hud-sidebar collapsed";
  parent.append(team);
  const onLocate = vi.fn(), isNpcHidden = vi.fn(() => false), onPlacesOpenChange = vi.fn();
  const handle=mountMinimap(parent,store,{onLocate,isNpcHidden,onPlacesOpenChange});
  store.subscribe(handle.render);
  handles.push(handle);
  return {
    handle, store, parent, team, onLocate, isNpcHidden, onPlacesOpenChange, floor: f,
    canvas: parent.querySelector("canvas")!,
    toggle: parent.querySelector<HTMLButtonElement>(".minimap-toggle")!,
  };
}

it("paints a local highlight below the current markers and retires it on a floor replacement", () => {
  viewport(1440, 900);
  const { store, floor, parent, canvas, onLocate, onPlacesOpenChange } = mount();
  const places = parent.querySelector<HTMLButtonElement>(".minimap-places")!;
  expect(places.hidden).toBe(true);
  store.invalidateFloor(buildDefaultBuilding());
  store.acceptFloor(floor);
  expect(places.hidden).toBe(false);
  const ctx = canvas.getContext("2d")!;
  ctx.strokeRect = vi.fn();
  ctx.arc = vi.fn();
  const append = parent.append.bind(parent);
  vi.spyOn(parent, "append").mockImplementation((...nodes) => {
    append(...nodes);
    stubDialogs(parent);
  });
  places.click();
  const dialog = parent.querySelector("dialog")!;
  const choice = Array.from(dialog.querySelectorAll<HTMLButtonElement>("#places-list button"))[0];
  choice.click();
  dialog.querySelector<HTMLButtonElement>(".places-show")!.click();
  flush();
  expect(onPlacesOpenChange.mock.calls).toEqual([[true], [false]]);
  expect(canvas.getAttribute("aria-label")).toContain(choice.textContent);
  expect(ctx.strokeRect).toHaveBeenCalledOnce();
  expect(vi.mocked(ctx.strokeRect).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(ctx.arc).mock.invocationCallOrder[0]);
  expect(onLocate).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBeNull();
  places.click();
  store.acceptFloor({ ...floor });
  flush();
  expect(parent.querySelector("dialog")).toBeNull();
  expect(places.hasAttribute("data-highlight")).toBe(false);
  expect(ctx.strokeRect).toHaveBeenCalledOnce();
  expect(onPlacesOpenChange.mock.calls).toEqual([[true], [false], [true], [false]]);
  expect(canvas.getAttribute("aria-label")).not.toContain(choice.textContent);
});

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
  flush();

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
  flush();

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
    const { handle, toggle } = mount();
    // Change the available region without dispatching a window resize.
    width = 1440;
    height = 900;
    changed();
    changed();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(frames.size).toBe(1);
    flush();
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

describe("painted minimap ownership", () => {
  it.each([2, 40, 100])("paints one fresh frame for %i moving players and none while hidden or folded", async count => {
    viewport(1440, 900);
    const { store, parent, toggle, canvas, floor } = mount();
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage = vi.fn();
    ctx.arc = vi.fn();
    const ids = ["self"];
    for (let i = 1; i < count; i++) {
      ids.push("p" + i);
      store.upsertPlayer({ ...store.self()!, sessionId: ids[i] });
    }
    const burst = (x: number) => ids.forEach((id, i) => store.movePlayer(id, x + i % 10, 5, "right", true));
    burst(1);
    expect(frames.size).toBe(1);
    flush();
    flush();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.arc).toHaveBeenCalledTimes(count);

    burst(2);
    parent.classList.add("hud-hidden");
    await Promise.resolve();
    expect(frames.size).toBe(0);
    burst(3);
    store.setPresence("self", PresenceState.FOCUS, "MANUAL");
    flush();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.arc).toHaveBeenCalledTimes(count);
    parent.classList.remove("hud-hidden");
    await Promise.resolve();
    flush();
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
    expect(ctx.arc).toHaveBeenCalledTimes(2 * count);
    const frame = minimapFrame(floor, { width, height, top: 64, dpr: 1 });
    expect(ctx.arc).toHaveBeenLastCalledWith(frame.left + 3.5 * frame.scale, frame.top + 5.5 * frame.scale,
      3.2, 0, 2 * Math.PI);
    expect(ctx.fillStyle).toBe(PRESENCE_META.FOCUS.color);

    toggle.click();
    burst(4);
    flush();
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
    expect(ctx.arc).toHaveBeenCalledTimes(2 * count);
    toggle.click();
    flush();
    expect(ctx.drawImage).toHaveBeenCalledTimes(3);
  });

  it("cancels a pending frame when the document hides and wakes once without a store update", () => {
    viewport(1440, 900);
    const { store, canvas, parent } = mount();
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage = vi.fn();
    const measure = vi.spyOn(parent, "clientWidth", "get");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    store.movePlayer("self", 3, 5, "right", true);
    expect(frames.size).toBe(1);
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    store.setPresence("self", PresenceState.FOCUS, "MANUAL");
    expect(frames.size).toBe(0);
    expect(ctx.drawImage).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    flush();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.fillStyle).toBe(PRESENCE_META.FOCUS.color);
    expect(measure).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);
  });

  it("defers backing resize and geometry work until Team and the hidden HUD both release Map", async () => {
    const { store, parent, team, toggle, canvas, floor, handle } = mount();
    parent.classList.add("compact-office");
    toggle.click();
    flush();
    const resize = vi.spyOn(HTMLCanvasElement.prototype, "width", "set");
    const background = buffers.find(c => c.canvas !== canvas)!;
    background.fill = vi.fn();
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage = vi.fn();
    team.classList.remove("collapsed");
    await Promise.resolve();
    vi.stubGlobal("devicePixelRatio", 3);
    viewport(740, 360);
    store.acceptFloor({ ...floor, width: 128, height: 128 });
    flush();
    expect(ctx.drawImage).not.toHaveBeenCalled();
    parent.classList.add("hud-hidden");
    team.classList.add("collapsed");
    await Promise.resolve();
    flush();
    expect(resize).not.toHaveBeenCalled();
    expect(background.fill).not.toHaveBeenCalled();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    parent.classList.remove("hud-hidden");
    await Promise.resolve();
    flush();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(background.fill).toHaveBeenCalledOnce();
    expect(canvas.width).toBe(528);
    expect(canvas.height).toBe(312);
    handle.deferForInvitation(true);
    store.teleportPlayer("self", 12, 8);
    flush();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    handle.deferForInvitation(false);
    flush();
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(key)).toBe("0");
  });

  it("picks the painted dot until repaint and checks the live player's eligibility", () => {
    viewport(1440, 900);
    const { store, canvas, floor, onLocate, isNpcHidden } = mount();
    const box = minimapFrame(floor, { width, height, top: 64, dpr: 1 });
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 30, box.width / 2, box.height * 2));
    const click = (x: number) => canvas.dispatchEvent(new MouseEvent("click", {
      clientX: 20 + (box.left + (x + 0.5) * box.scale) / 2, clientY: 30 + (box.top + 6.5 * box.scale) * 2,
    }));
    const peer = { ...store.self()!, sessionId: "peer", x: 4, y: 6 };
    store.upsertPlayer(peer);
    flush();
    store.movePlayer("peer", 17, 6, "right", true);
    click(17);
    expect(onLocate).not.toHaveBeenCalled();
    click(4);
    expect(onLocate.mock.calls).toEqual([["peer"]]);
    flush();
    click(4);
    click(17);
    expect(onLocate.mock.calls).toEqual([["peer"], ["peer"]]);

    store.removePlayer("peer");
    click(17);
    store.upsertPlayer({ ...peer, floorId: "elsewhere" });
    click(17);
    store.upsertPlayer({ ...peer, x: -1 });
    click(17);
    store.upsertPlayer({ ...peer, isNpc: true });
    isNpcHidden.mockReturnValue(true);
    click(17);
    expect(onLocate).toHaveBeenCalledTimes(2);
  });

  it("invalidates hits and retires queued work on floor replacement, invalidation and teardown", () => {
    viewport(1440, 900);
    const { store, floor, canvas, onLocate, handle } = mount();
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage = vi.fn();
    ctx.arc = vi.fn();
    flush();
    const [clientX, clientY] = vi.mocked(ctx.arc).mock.calls[0];
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, canvas.width, canvas.height));
    const click = () => canvas.dispatchEvent(new MouseEvent("click", { clientX, clientY }));
    click();
    expect(onLocate).toHaveBeenCalledOnce();
    handle.render();
    const [old] = frames.values();
    store.acceptFloor({ ...floor });
    click();
    old(0);
    expect(onLocate).toHaveBeenCalledOnce();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    flush();
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
    handle.render();
    store.invalidateFloor();
    expect(frames.size).toBe(0);
    click();
    expect(onLocate).toHaveBeenCalledOnce();
    store.acceptFloor(floor);
    const [late] = frames.values();
    handle.destroy();
    late(0);
    handle.render();
    expect(frames.size).toBe(0);
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
  });
});
