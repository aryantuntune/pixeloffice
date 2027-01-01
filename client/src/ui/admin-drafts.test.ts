// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { PresenceState } from "@pixeloffice/shared";
import { createAdmin } from "./admin";
import { Store } from "./state";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function created(type: string, minutes: number) {
  return Response.json({ event: {
    id: "coffee", title: "event", type, areaName: "Coffee Area", participantIds: [],
    startTime: 1000, endTime: 1000 + minutes * 60_000,
  } }, { status: 201 });
}

function consoleView() {
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
    rooms: [{ roomName: "Library", roomFloorId: "one", floorName: "First", floorIndex: 1, seats: 3 }],
    users: [{ userId: "guest", name: "Ada" }],
  }));
  const interrupted = vi.fn();
  vi.stubGlobal("fetch", request);
  const parent = document.createElement("div");
  document.body.append(parent);
  const store = new Store("fixture");
  store.upsertPlayer({ sessionId: "fixture", userId: "me", name: "Local", department: "Design", avatarId: "ruby",
    dir: "up", x: 3, y: 4, presence: PresenceState.AVAILABLE, source: "SYSTEM" });
  const admin = createAdmin(parent, {
    manage: true, store, base: "https://office.example.invalid", token: null,
    isCurrent: () => true, onOpenChange() {}, onInterrupted: interrupted,
  });
  const modal = parent.querySelector("dialog")!;
  modal.showModal = () => modal.setAttribute("open", "");
  modal.close = () => modal.removeAttribute("open");
  const open = () => parent.querySelector<HTMLButtonElement>(".admin-trigger")!.click();
  const tab = (name: string) => Array.from(modal.querySelectorAll<HTMLButtonElement>(".admin-tab"))
    .find(b => b.textContent === name)!.click();
  const event = () => ({
    title: modal.querySelector<HTMLInputElement>('input[type="text"]')!,
    duration: modal.querySelector<HTMLInputElement>('input[type="number"]')!,
    type: modal.querySelector("select")!,
  });
  const message = () => modal.querySelector("textarea")!;
  const submit = () => modal.querySelector("form")!.requestSubmit();
  const status = () => modal.querySelector(".admin-status")!.textContent;
  open();
  return { open, modal, tab, event, message, request, interrupted, submit, status, destroy: admin.destroy };
}

function captureFrames() {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++next, fn);
    return next;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  return frames;
}

describe("Broadcast focus after native scrolling", () => {
  function messageFrame(height = 118) {
    const frames = captureFrames();
    const view = consoleView();
    view.tab("Broadcast");
    const message = view.message();
    const panel = view.modal.querySelector<HTMLElement>(".admin-panel")!;
    Object.defineProperties(panel, { clientHeight: { value: height }, clientWidth: { value: 288 } });
    panel.getBoundingClientRect = () => new DOMRect(16, 109, 288, height);
    message.getBoundingClientRect = () => new DOMRect(30, 143 - panel.scrollTop, 260, 68);
    message.style.outlineStyle = "solid";
    message.style.outlineWidth = "2px";
    message.style.outlineOffset = "2px";
    message.value = "One\nTwo\nThree\nFour\nFive\nSix";
    message.focus();
    message.setSelectionRange(8, 13);
    // Simulate the native offset that arrives between focus and paint.
    panel.scrollTop = 44;
    panel.dispatchEvent(new Event("scroll"));
    expect(frames.size).toBe(1);
    const callback = Array.from(frames.values())[0];
    const flush = () => {
      frames.clear();
      callback(0);
    };
    return { ...view, frames, field: message, panel, flush };
  }

  it("fits the full ring once and leaves subsequent edits and deliberate scrolling alone", () => {
    const { frames, field: message, panel, flush, request, destroy } = messageFrame();
    flush();
    expect(panel.scrollTop).toBe(30);
    expect(document.activeElement).toBe(message);
    expect([message.selectionStart, message.selectionEnd]).toEqual([8, 13]);
    panel.scrollTop = 46;
    message.dispatchEvent(new Event("input", { bubbles: true }));
    panel.dispatchEvent(new Event("scroll"));
    expect(frames.size).toBe(0);
    expect(panel.scrollTop).toBe(46);
    expect(request).not.toHaveBeenCalled();
    destroy();
  });

  it.each([76, 75])("checks the 76px message and ring against a %i px panel", height => {
    const { panel, flush, destroy } = messageFrame(height);
    flush();
    expect(panel.scrollTop).toBe(height === 76 ? 30 : 44);
    destroy();
  });

  it.each(["pointerdown", "wheel", "touchmove"])("respects %s on the panel before paint", type => {
    const { field, frames, flush, panel, destroy } = messageFrame();
    panel.dispatchEvent(new Event(type));
    panel.scrollTop = 70;
    panel.dispatchEvent(new Event("scroll"));
    expect(frames.size).toBe(0);
    flush();
    expect(panel.scrollTop).toBe(70);
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([8, 13]);
    destroy();
  });

  it.each(["pointer", "blur", "tab", "close", "destroy"])("cancels a queued frame on %s even if it arrives late", reason => {
    const view = messageFrame();
    if (reason === "pointer") view.field.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    if (reason === "blur") view.field.blur();
    if (reason === "tab") {
      view.tab("Events");
      view.tab("Broadcast");
      expect(view.message().value).toBe(view.field.value);
      expect(view.panel.scrollTop).toBe(0);
    }
    if (reason === "close") view.modal.querySelector<HTMLButtonElement>(".admin-close")!.click();
    if (reason === "destroy") view.destroy();
    expect(view.frames.size).toBe(0);
    const scroll = view.panel.scrollTop;
    view.flush();
    expect(view.panel.scrollTop).toBe(scroll);
    expect(view.request).not.toHaveBeenCalled();
    view.destroy();
  });
});

describe("Meeting audience focus in two scroll areas", () => {
  async function choiceFrame(height = 88) {
    const frames = captureFrames();
    const view = consoleView();
    view.tab("Meetings");
    const panel = view.modal.querySelector<HTMLElement>(".admin-panel")!;
    const list = panel.querySelector<HTMLElement>(".admin-participants-list")!;
    await vi.waitFor(() => expect(list.querySelector("input")).not.toBeNull());
    const input = list.querySelector("input")!;
    const row = input.closest("label")!;
    Object.defineProperties(panel, { clientHeight: { value: 120 }, clientWidth: { value: 288 } });
    Object.defineProperties(list, { clientHeight: { value: 100 }, clientWidth: { value: 256 } });
    panel.getBoundingClientRect = () => new DOMRect(16, 100, 288, 120);
    list.getBoundingClientRect = () => new DOMRect(30, 150 - panel.scrollTop, 256, 100);
    row.getBoundingClientRect = () => new DOMRect(30, list.getBoundingClientRect().top + 65 - list.scrollTop, 256, height);
    input.focus();
    const nextFrame = () => {
      expect(frames.size).toBe(1);
      const callback = Array.from(frames.values())[0];
      frames.clear();
      return callback;
    };
    const flush = () => {
      nextFrame()(0);
      nextFrame()(0);
    };
    return { ...view, frames, input, panel, list, row, nextFrame, flush };
  }

  it("fits the row in the list before measuring the outer panel, once per focus", async () => {
    const { input, list, panel, row, nextFrame, frames, request, destroy } = await choiceFrame();
    panel.scrollTop = 44;
    nextFrame()(0);
    expect([list.scrollTop, panel.scrollTop]).toEqual([0, 44]);
    // Native focus finishes moving the outer panel between frames.
    panel.scrollTop = 12;
    panel.dispatchEvent(new Event("scroll"));
    nextFrame()(0);
    expect([list.scrollTop, panel.scrollTop]).toEqual([53, 30]);
    expect(row.getBoundingClientRect().bottom).toBe(220);
    expect(document.activeElement).toBe(input);
    expect(input.checked).toBe(false);
    list.scrollTop = 20;
    list.dispatchEvent(new Event("scroll"));
    expect(frames.size).toBe(0);
    expect(list.scrollTop).toBe(20);
    expect(request).toHaveBeenCalledTimes(2);
    destroy();
  });

  it("keeps the browser's offset for a fitting row already in view", async () => {
    const { list, panel, flush, destroy } = await choiceFrame();
    list.scrollTop = 62;
    panel.scrollTop = 49;
    flush();
    expect([list.scrollTop, panel.scrollTop]).toEqual([62, 49]);
    destroy();
  });

  it("leaves an oversized row to native scrolling", async () => {
    const { list, panel, flush, destroy } = await choiceFrame(101);
    list.scrollTop = 14;
    panel.scrollTop = 12;
    flush();
    expect([list.scrollTop, panel.scrollTop]).toEqual([14, 12]);
    destroy();
  });

  for (const stage of ["wait", "measure"]) {
    it.each(["wheel", "pointerdown", "touchmove", "blur", "disabled", "hidden", "tab", "close"])(
      `ignores a stale ${stage} frame after %s`, async reason => {
        const view = await choiceFrame();
        if (stage === "measure") view.nextFrame()(0);
        const stale = view.nextFrame();
        if (reason === "blur") view.input.blur();
        else if (reason === "disabled") view.input.disabled = true;
        else if (reason === "hidden") view.list.hidden = true;
        else if (reason === "tab") view.tab("Users");
        else if (reason === "close") view.modal.querySelector<HTMLButtonElement>(".admin-close")!.click();
        else view.list.dispatchEvent(new Event(reason, { bubbles: true }));
        view.panel.scrollTop = 15;
        stale(0);
        expect(view.frames.size).toBe(0);
        expect([view.list.scrollTop, view.panel.scrollTop]).toEqual([0, 15]);
        view.destroy();
      });

    it.each(["PageDown", "PageUp", "ArrowDown", "ArrowUp", "End", "Home"])(
      `preserves the user's %s scroll during the ${stage} frame`, async key => {
        const view = await choiceFrame();
        if (stage === "measure") view.nextFrame()(0);
        const stale = view.nextFrame();
        const press = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        expect(view.input.dispatchEvent(press)).toBe(true);
        view.list.scrollTop = 14;
        view.panel.scrollTop = 12;
        stale(0);
        expect(view.frames.size).toBe(0);
        expect([view.list.scrollTop, view.panel.scrollTop]).toEqual([14, 12]);
        expect(document.activeElement).toBe(view.input);
        expect(view.input.checked).toBe(false);
        view.destroy();
      });

    it(`lets a newer focus own the pending ${stage} frame`, async () => {
      const view = await choiceFrame();
      if (stage === "measure") view.nextFrame()(0);
      const stale = view.nextFrame();
      view.input.blur();
      view.input.focus();
      stale(0);
      expect([view.list.scrollTop, view.panel.scrollTop]).toEqual([0, 0]);
      view.flush();
      expect([view.list.scrollTop, view.panel.scrollTop]).toEqual([53, 30]);
      view.destroy();
    });
  }
});

describe("Resizing a focused form", () => {
  function resizeForm() {
    const frames = captureFrames();
    const viewport = Object.assign(new EventTarget(), { width: 1200, height: 900, offsetTop: 0 });
    vi.stubGlobal("visualViewport", viewport);
    vi.stubGlobal("innerWidth", 1200);
    vi.stubGlobal("innerHeight", 900);
    const view = consoleView();
    const panel = view.modal.querySelector<HTMLElement>(".admin-panel")!;
    let height = 380;
    Object.defineProperties(panel, { clientHeight: { get: () => height }, clientWidth: { value: 288 } });
    panel.getBoundingClientRect = () => new DOMRect(16, 90, 288, height);
    function focus(target: HTMLElement) {
      target.getBoundingClientRect = () => new DOMRect(30, 305 - panel.scrollTop, 200, 34);
      target.style.outlineStyle = "solid";
      target.style.outlineWidth = "2px";
      target.style.outlineOffset = "2px";
      target.focus();
    }
    function resize(windowHeight: number, panelHeight: number) {
      vi.stubGlobal("innerHeight", windowHeight);
      viewport.height = windowHeight;
      height = panelHeight;
      window.dispatchEvent(new Event("resize"));
      viewport.dispatchEvent(new Event("resize"));
    }
    function frame() {
      expect(frames.size).toBe(1);
      const callback = Array.from(frames.values())[0];
      frames.clear();
      return callback;
    }
    return { ...view, panel, viewport, frames, focus, resize, frame };
  }

  it("coalesces window and visual viewport changes and moves by the remaining distance", () => {
    const view = resizeForm();
    const field = view.event().duration;
    view.focus(field);
    view.resize(360, 200);
    view.resize(310, 160);
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(93);
    expect(document.activeElement).toBe(field);
    expect(view.request).not.toHaveBeenCalled();
    view.panel.scrollTop = 105;
    view.resize(310, 158);
    expect(view.frames.size).toBe(0);
    view.resize(360, 190);
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(105);
    view.destroy();
  });

  it.each([380, 260])("waits when the old %i px panel still extends below the new window", height => {
    const view = resizeForm();
    view.focus(view.event().type);
    view.resize(300, height);
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(0);
    view.resize(300, 160);
    view.frame()(16);
    expect(view.panel.scrollTop).toBe(93);
    view.panel.scrollTop = 15;
    view.viewport.dispatchEvent(new Event("resize"));
    expect(view.frames.size).toBe(0);
    expect(view.panel.scrollTop).toBe(15);
    view.destroy();
  });

  it("bounds the layout wait even when the panel cannot fit the window", () => {
    const view = resizeForm();
    view.focus(view.event().duration);
    view.resize(300, 380);
    view.frame()(0);
    view.frame()(performance.now() + 600);
    expect(view.frames.size).toBe(0);
    expect(view.panel.scrollTop).toBe(43);
    view.destroy();
  });

  it("uses the visual viewport for a shorter message area and keeps the draft and selection", () => {
    const view = resizeForm();
    view.tab("Broadcast");
    const message = view.message();
    message.value = "One\nTwo\nThree";
    view.focus(message);
    message.setSelectionRange(4, 7);
    view.frame()(0);
    view.viewport.height = 230;
    view.viewport.dispatchEvent(new Event("resize"));
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(113);
    expect(message.value).toBe("One\nTwo\nThree");
    expect([message.selectionStart, message.selectionEnd]).toEqual([4, 7]);
    expect(view.request).not.toHaveBeenCalled();
    view.destroy();
  });

  it("measures a panel that moves into the viewport without changing its size", () => {
    const view = resizeForm();
    const target = view.event().duration;
    view.focus(target);
    let top = 140;
    view.panel.getBoundingClientRect = () => new DOMRect(16, top, 288, 180);
    view.resize(300, 180);
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(0);
    top = 90;
    view.frame()(16);
    expect(view.panel.scrollTop).toBe(73);
    expect(document.activeElement).toBe(target);
    expect(view.frames.size).toBe(0);
    view.destroy();
  });

  it.each([
    ["title", "End"], ["title", "Home"], ["duration", "ArrowDown"], ["type", "ArrowUp"],
  ] as const)("keeps the correction when %s receives %s during resize", (field, key) => {
    const view = resizeForm();
    const target = view.event()[field];
    view.focus(target);
    view.resize(310, 160);
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(93);
    expect(document.activeElement).toBe(target);
    expect(view.request).not.toHaveBeenCalled();
    view.destroy();
  });

  it("consumes a resize interrupted by a wheel before the second viewport notification", () => {
    const view = resizeForm();
    view.focus(view.event().duration);
    view.resize(310, 160);
    view.panel.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    view.panel.scrollTop = 19;
    view.viewport.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    expect(view.frames.size).toBe(0);
    expect(view.panel.scrollTop).toBe(19);
    view.resize(300, 145);
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(108);
    view.destroy();
  });

  it("does not follow content changes or a resize that is reversed before paint", () => {
    const view = resizeForm();
    view.focus(view.event().title);
    view.panel.scrollTop = 10;
    view.resize(900, 160);
    expect(view.frames.size).toBe(0);
    view.resize(310, 160);
    view.resize(900, 380);
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(10);
    view.destroy();
  });

  it("keeps a manual scroll through delayed room and directory responses", async () => {
    const view = resizeForm();
    const reads = new Map<string, (response: Response) => void>();
    view.request.mockImplementation(path => new Promise<Response>(resolve => {
      reads.set(new URL(String(path)).pathname, resolve);
    }));
    view.tab("Meetings");
    const title = view.panel.querySelector<HTMLInputElement>('input[type="text"]')!;
    title.value = "Planning";
    view.focus(title);
    await vi.waitFor(() => expect(reads.size).toBe(2));
    view.panel.scrollTop = 19;
    reads.get("/api/meetings/rooms")!(Response.json({
      rooms: [{ roomName: "Library", roomFloorId: "one", floorName: "First", floorIndex: 1, seats: 3 }],
    }));
    reads.get("/api/users")!(Response.json({ users: [{ userId: "guest", name: "Ada" }] }));
    await vi.waitFor(() => {
      expect(view.panel.querySelector<HTMLSelectElement>(".admin-room-control select")!.disabled).toBe(false);
      expect(view.panel.querySelector('.admin-participants-list input')).not.toBeNull();
    });
    view.resize(900, 190);
    expect(view.frames.size).toBe(0);
    expect(view.panel.scrollTop).toBe(19);
    expect(document.activeElement).toBe(title);
    expect(title.value).toBe("Planning");
    expect(view.request).toHaveBeenCalledTimes(2);
    view.destroy();
  });

  it("leaves a control taller than its viewport at a stable edge", () => {
    const view = resizeForm();
    const field = view.event().title;
    view.focus(field);
    field.getBoundingClientRect = () => new DOMRect(30, 305 - view.panel.scrollTop, 200, 180);
    view.resize(310, 160);
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(211);
    view.resize(300, 145);
    view.frame()(0);
    expect(view.panel.scrollTop).toBe(211);
    view.destroy();
  });

  it.each(["blur", "wheel", "pointerdown", "touchmove", "PageDown", "disabled", "hidden", "tab", "close", "destroy"])(
    "retires the queued resize after %s", reason => {
      const view = resizeForm();
      const field = view.event().title;
      view.focus(field);
      view.resize(310, 160);
      const stale = view.frame();
      if (reason === "blur") field.blur();
      else if (reason === "disabled") field.disabled = true;
      else if (reason === "hidden") field.hidden = true;
      else if (reason === "tab") view.tab("Users");
      else if (reason === "close") {
        view.modal.querySelector<HTMLButtonElement>(".admin-close")!.click();
        view.open();
      } else if (reason === "destroy") view.destroy();
      else if (reason === "PageDown") field.dispatchEvent(new KeyboardEvent("keydown", { key: reason, bubbles: true }));
      else view.panel.dispatchEvent(new Event(reason, { bubbles: true }));
      view.panel.scrollTop = 19;
      stale(0);
      expect(view.panel.scrollTop).toBe(19);
      expect(view.frames.size).toBe(0);
      if (reason !== "destroy") view.destroy();
    },
  );

  it("drops the delayed layout when focus changes, even if the original control regains focus", () => {
    const view = resizeForm();
    const field = view.event().title;
    view.focus(field);
    view.resize(300, 380);
    view.frame()(0);
    const stale = view.frame();
    view.event().type.focus();
    field.focus();
    view.resize(300, 160);
    stale(16);
    expect(view.frames.size).toBe(0);
    expect(view.panel.scrollTop).toBe(0);
    view.destroy();
  });
});

describe("unsent fields in one open console", () => {
  it.each([
    [400, { error: "Check the live layout for Coffee Area." }],
    [503, { code: "EVENT_CREATION_PAUSED", error: "Office layout is changing." }],
  ] as const)("preserves a correctable event draft and focuses a %i rejection", async (status, response) => {
    const view = consoleView();
    view.event().type.value = "TEA_BREAK";
    view.event().title.value = "  午後の休憩  ";
    view.event().duration.value = "007";
    view.request.mockResolvedValueOnce(Response.json(response, { status }));
    view.submit();
    await vi.waitFor(() => expect(view.status()).toBe(response.error));
    expect(document.activeElement).toBe(view.modal.querySelector(".admin-status.error"));
    expect(view.modal.querySelector("fieldset")!.disabled).toBe(false);
    view.tab("Broadcast");
    view.tab("Events");
    const { type, title, duration } = view.event();
    expect([type.value, title.value, duration.value]).toEqual(["TEA_BREAK", "  午後の休憩  ", "007"]);
    expect(view.request).toHaveBeenCalledOnce();
    view.destroy();
  });

  it("does not make an unknown service failure retryable", async () => {
    const view = consoleView();
    view.request.mockResolvedValueOnce(Response.json({ error: "Unconfirmed" }, { status: 503 }));
    view.submit();
    await vi.waitFor(() => expect(view.status()).toMatch(/confirmation/));
    expect(view.modal.querySelector("fieldset")!.disabled).toBe(true);
    view.submit();
    expect(view.request).toHaveBeenCalledOnce();
    view.destroy();
  });

  it("restores raw values across real switches without retaining hidden panels or writing", () => {
    const view = consoleView();
    const { tab, modal, request } = view;
    const first = view.event();
    first.type.value = "TOWN_HALL";
    first.title.value = "  開発 ☕  ";
    first.duration.value = "007";
    tab("Events");
    expect(view.event().title).toBe(first.title);
    tab("Broadcast");
    const message = view.message();
    message.value = "  Hello 👋\n  ";
    tab("Broadcast");
    expect(view.message()).toBe(message);
    tab("Meetings");
    expect(first.title.isConnected || message.isConnected).toBe(false);
    first.title.value = "late";
    message.value = "detached";
    tab("Users");
    tab("Broadcast");
    expect(view.message().value).toBe("  Hello 👋\n  ");
    tab("Events");
    expect(modal.querySelectorAll("form")).toHaveLength(1);
    const restored = view.event();
    expect([restored.type.value, restored.title.value, restored.duration.value])
      .toEqual(["TOWN_HALL", "  開発 ☕  ", "007"]);
    restored.title.value = "   ";
    restored.duration.value = "";
    tab("Broadcast");
    view.message().value = "";
    tab("Events");
    expect(view.event().title.value).toBe("   ");
    expect(view.event().duration.value).toBe("");
    tab("Broadcast");
    expect(view.message().value).toBe("");
    expect(request.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    view.destroy();
  });

  it("drops both drafts on close and replacement, even with a queued native close event", () => {
    const view = consoleView();
    for (const close of [
      () => view.modal.querySelector<HTMLButtonElement>(".admin-close")!.click(),
      () => view.modal.dispatchEvent(new Event("cancel", { cancelable: true })),
      () => view.modal.close(),
    ]) {
      view.tab("Events");
      view.event().title.value = "discard";
      view.tab("Broadcast");
      view.message().value = "discard";
      close();
      view.open();
      view.modal.dispatchEvent(new Event("close"));
      expect(view.event().title.value).toBe("");
      view.tab("Broadcast");
      expect(view.message().value).toBe("");
    }
    view.message().value = "old";
    view.tab("Events");
    view.destroy();
    const next = consoleView();
    next.tab("Broadcast");
    expect(next.message().value).toBe("");
    next.destroy();
  });

  it.each(["Events", "Broadcast"])("retires only the successful %s draft before another intent", async name => {
    const view = consoleView();
    view.event().title.value = "event";
    view.tab("Broadcast");
    view.message().value = "announcement";
    view.tab("Events");
    view.tab(name);
    view.request.mockResolvedValueOnce(name === "Events" ? created("COFFEE_BREAK", 15) :
      Response.json({ ok: true, partial: true }, { status: 202 }));
    view.submit();
    await vi.waitFor(() => expect(view.status()).toMatch(/created|partially accepted/));
    view.modal.querySelector<HTMLButtonElement>(".admin-refresh")!.click();
    const field = name === "Events" ? view.event().title : view.message();
    expect(field.value).toBe("");
    expect(document.activeElement).toBe(name === "Events" ? view.event().type : field);
    view.tab("Broadcast");
    expect(view.message().value).toBe(name === "Events" ? "announcement" : "");
    view.tab("Events");
    expect(view.event().title.value).toBe(name === "Events" ? "" : "event");
    expect(view.request).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("starts fresh after leaving a successful event without choosing another", async () => {
    const view = consoleView();
    const { title, type, duration } = view.event();
    title.value = "event";
    type.value = "TEA_BREAK";
    duration.value = "30";
    view.request.mockResolvedValueOnce(created("TEA_BREAK", 30));
    view.submit();
    await vi.waitFor(() => expect(view.status()).toBe("Event created."));
    title.value = "late";
    view.tab("Broadcast");
    view.tab("Events");
    const next = view.event();
    expect([next.title.value, next.type.value, next.duration.value]).toEqual(["", "COFFEE_BREAK", "15"]);
    expect(view.request).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("keeps a rejected edit for manual correction without turning a lost reply into a new draft", async () => {
    const view = consoleView();
    view.tab("Broadcast");
    view.message().value = "  message  ";
    view.request.mockResolvedValueOnce(Response.json({ error: "Check message" }, { status: 400 }));
    view.submit();
    await vi.waitFor(() => expect(view.status()).toBe("Check message"));
    view.tab("Events");
    view.tab("Broadcast");
    expect(view.message().value).toBe("  message  ");
    view.request.mockRejectedValueOnce(new Error("unavailable"));
    view.submit();
    await vi.waitFor(() => expect(view.status()).toMatch(/No broadcast confirmation/));
    expect(view.message().matches(":disabled")).toBe(true);
    view.tab("Events");
    view.tab("Broadcast");
    expect(view.message().value).toBe("");
    expect(view.request).toHaveBeenCalledTimes(2);
    view.destroy();
  });

  it("does not revive a pending event on switch or overwrite new work with a late receipt", async () => {
    const view = consoleView();
    let finish!: (response: Response) => void;
    view.request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    view.event().title.value = "submitted";
    view.tab("Broadcast");
    view.tab("Events");
    view.submit();
    await vi.waitFor(() => expect(view.request).toHaveBeenCalledTimes(1));
    view.tab("Broadcast");
    expect(view.interrupted).toHaveBeenCalledTimes(1);
    view.tab("Events");
    expect(view.event().title.value).toBe("");
    view.event().title.value = "fresh";
    finish(Response.json({ ok: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    view.tab("Broadcast");
    view.tab("Events");
    expect(view.event().title.value).toBe("fresh");
    expect(view.request).toHaveBeenCalledTimes(1);
    view.destroy();
  });
});

describe("unconfirmed scheduling in one open console", () => {
  it.each(["Events", "Meetings"])("keeps the established server default for a cleared %s duration", async tab => {
    vi.useFakeTimers();
    const view = consoleView();
    view.tab(tab);
    await vi.advanceTimersByTimeAsync(0);
    if (tab === "Meetings") {
      const audience = view.modal.querySelector<HTMLSelectElement>(".admin-participants select")!;
      audience.value = "self";
      audience.dispatchEvent(new Event("change"));
    }
    view.event().title.value = "event";
    view.event().duration.value = "";
    expect(view.event().duration.validity.valid).toBe(true);
    view.request.mockImplementationOnce(async (_url, options) => {
      if (tab === "Events") return created("COFFEE_BREAK", 15);
      const { title, participantIds, startTime: date } = JSON.parse(String(options?.body));
      const startTime = Date.parse(date);
      return Response.json({ meeting: { id: "m", title, participantIds, roomName: "Library",
        startTime, endTime: startTime + 30 * 60_000 }, source: "mock", calendar: { status: "office-only" } }, { status: 201 });
    });
    view.submit();
    await vi.advanceTimersByTimeAsync(0);
    const posts = view.request.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0][1]?.body)).durationMinutes).toBe(0);
    expect(view.status()).toMatch(tab === "Events" ? /Event created/ : /Scheduled in the office only/);
    view.destroy();
  });

  it.each(["malformed", "lost", "server"])("freezes the exact event after a %s receipt until an explicit new intent", async kind => {
    const view = consoleView();
    const { title, type, duration } = view.event();
    type.value = "TEA_BREAK";
    title.value = "  開発 ☕  ";
    duration.value = "007";
    if (kind === "lost") view.request.mockRejectedValueOnce(new Error("lost"));
    else view.request.mockResolvedValueOnce(Response.json({}, { status: kind === "server" ? 503 : 201 }));
    view.submit();
    await vi.waitFor(() => expect(view.status()).toMatch(/confirmation for this event.*duplicate/));
    const status = view.modal.querySelector("#admin-outcome")!;
    expect(document.activeElement).toBe(status);
    const fresh = view.modal.querySelector<HTMLButtonElement>(".admin-form > .admin-refresh")!;
    expect(fresh.getAttribute("aria-describedby")).toBe(status.id);
    expect(fresh.textContent).toBe("Start a new event");
    view.submit();
    view.tab("Users");
    fresh.click();
    expect(view.modal.querySelector("form")).toBeNull();
    view.tab("Events");
    expect([view.event().title.value, view.event().type.value, view.event().duration.value])
      .toEqual(["  開発 ☕  ", "TEA_BREAK", "007"]);
    expect(title.matches(":disabled")).toBe(true);
    expect(document.activeElement).toBe(status);
    view.submit();
    fresh.click();
    expect(document.activeElement).toBe(view.event().type);
    expect(view.event().title.value).toBe("");
    view.event().title.value = "new work";
    fresh.click();
    expect(view.event().title.value).toBe("new work");
    expect(view.request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    view.destroy();
  });

  it("keeps a meeting editable on a participant timeout and read-only after a lost write, ignoring the late receipt", async () => {
    vi.useFakeTimers();
    const view = consoleView();
    view.tab("Meetings");
    await vi.advanceTimersByTimeAsync(0);
    const { title, type: room, duration } = view.event();
    title.value = "  Review  ";
    duration.value = "017";
    room.value = "0";
    room.dispatchEvent(new Event("change"));
    const date = view.modal.querySelector<HTMLInputElement>('input[type="date"]')!;
    const time = view.modal.querySelector<HTMLInputElement>('input[type="time"]')!;
    const choice = view.modal.querySelector<HTMLInputElement>(".admin-check input")!;
    choice.click();
    const fields = () => [title.value, duration.value, date.value, time.value, room.value, choice.checked];
    const original = fields();
    const status = view.modal.querySelector<HTMLElement>("#admin-outcome")!;
    const posts = () => view.request.mock.calls.filter(([, init]) => init?.method === "POST");
    view.request.mockReturnValueOnce(new Promise(() => {}));
    view.submit();
    view.submit();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(status.textContent).toContain("participant list");
    expect(posts()).toHaveLength(0);
    expect(fields()).toEqual(original);
    expect(title.matches(":enabled")).toBe(true);
    let finish!: (response: Response) => void;
    view.request.mockResolvedValueOnce(Response.json({ users: [{ userId: "guest", name: "Ada" }] }))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    view.submit();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(posts()).toHaveLength(1);
    expect(status.textContent).toMatch(/Meeting unconfirmed.*duplicate/);
    expect(title.matches(":disabled")).toBe(true);
    expect(view.modal.querySelector(".admin-room-selection")!.textContent).toContain("Library");
    expect(fields()).toEqual(original);
    view.tab("Events");
    view.tab("Meetings");
    expect(document.activeElement).toBe(status);
    expect(fields()).toEqual(original);
    view.submit();
    view.modal.querySelector<HTMLButtonElement>(".admin-form > .admin-refresh")!.click();
    const next = view.event().title;
    expect(next.value).toBe("");
    expect(document.activeElement).toBe(next);
    next.value = "Current work";
    const submitted = JSON.parse(String(posts()[0][1]?.body));
    const startTime = Date.parse(submitted.startTime);
    finish(Response.json({ meeting: { ...submitted, id: "late", startTime, endTime: startTime + 17 * 60_000 },
      source: "mock", calendar: { status: "office-only" } }, { status: 201 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(next.value).toBe("Current work");
    expect(view.modal.textContent).not.toContain("Scheduled");
    expect(posts()).toHaveLength(1);
    expect(view.interrupted).not.toHaveBeenCalled();
    view.destroy();
  });

  it.each(["close", "native"])("retires a restored submission on %s close and cannot reuse its detached control", async kind => {
    const view = consoleView();
    view.event().title.value = "Discard";
    view.request.mockResolvedValueOnce(Response.json({}, { status: 201 }));
    view.submit();
    await vi.waitFor(() => expect(view.status()).toMatch(/confirmation for this event/));
    const old = view.modal.querySelector<HTMLButtonElement>(".admin-form > .admin-refresh")!;
    view.tab("Broadcast");
    view.tab("Events");
    if (kind === "native") view.modal.close();
    else view.modal.querySelector<HTMLButtonElement>(".admin-close")!.click();
    view.open();
    view.modal.dispatchEvent(new Event("close"));
    const current = view.event().title;
    expect(current.value).toBe("");
    current.value = "Next session";
    old.click();
    expect(view.event().title).toBe(current);
    expect(view.request).toHaveBeenCalledOnce();
    view.destroy();
  });
});
