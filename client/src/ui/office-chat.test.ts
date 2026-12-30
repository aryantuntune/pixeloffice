// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfficeInputLocks } from "../input-locks";
import { mountOfficeChat } from "./office-chat";

function mount(account: string | null = "user") {
  const root = document.createElement("div");
  document.body.append(root);
  const locks = new OfficeInputLocks();
  const connection = {};
  const chat = mountOfficeChat(root, focused => locks.set("chat", focused));
  chat.welcome(connection, account);
  const send = vi.fn(() => true);
  chat.ready(send);
  const input = root.querySelector("input")!;
  input.focus();
  input.value = "  draft  ";
  const enter = (props?: KeyboardEventInit) =>
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", ...props }));
  return { root, chat, locks, connection, input, enter, send };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("office chat handoff", () => {
  it("offers explicit recovery while preserving the paused draft, focus and selection", () => {
    const { root, chat, input, connection, send, enter } = mount();
    const reload = vi.fn(), download = vi.fn(() => "Download uncertain. Check your downloads.");
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    input.setSelectionRange(2, 6);
    chat.pause();
    chat.setJoinDelay(reload, download);
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 6]);
    expect(root.querySelector(".chat-status")?.textContent).toMatch(/wait or reload/);
    const [copy, refresh] = Array.from(root.querySelectorAll<HTMLButtonElement>(".chat-recovery button"));
    expect(download).not.toHaveBeenCalled();
    copy.click();
    expect(download).toHaveBeenCalledOnce();
    expect(root.querySelector('.chat-recovery [role="status"]')?.textContent).toMatch(/Check your downloads/);
    refresh.click();
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/unsent chat and unsaved map edits/));
    expect(reload).not.toHaveBeenCalled();
    enter();
    expect(input.value).toBe("  draft  ");
    expect(send).not.toHaveBeenCalled();
    refresh.click();
    expect(reload).toHaveBeenCalledOnce();
    chat.setJoinDelay();
    expect(root.textContent).not.toContain("Reload page");
    chat.welcome(connection, "user");
    chat.ready(send);
    copy.click();
    refresh.click();
    expect(download).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledOnce();
    expect(input.value).toBe("  draft  ");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a hidden draft private and removes delayed actions on replacement or retirement", () => {
    const { root, chat, input } = mount();
    root.classList.add("hud-hidden");
    chat.pause();
    const reload = vi.fn();
    chat.setJoinDelay(reload);
    expect(input.hidden).toBe(true);
    expect(root.textContent).not.toContain("Download map copy");
    expect(root.textContent).not.toContain(input.value);
    const refresh = root.querySelector<HTMLButtonElement>(".chat-recovery button")!;
    chat.welcome({}, "other");
    refresh.click();
    expect(reload).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    expect(root.querySelector(".chat-recovery button")).toBeNull();
    chat.clear();
  });

  it.each(["ready", "clear"])("follows the visible viewport only while paused and releases it on %s", end => {
    const viewport = Object.assign(new EventTarget(), { width: 390, height: 844, offsetLeft: 0, offsetTop: 0 });
    vi.stubGlobal("visualViewport", viewport);
    const add = vi.spyOn(viewport, "addEventListener");
    const remove = vi.spyOn(viewport, "removeEventListener");
    const { chat, root, input, send } = mount();
    const size = (part: string) => root.style.getPropertyValue("--office-visible-" + part);
    root.style.setProperty("--compact-team-top", "64px");
    expect(size("height")).toBe("");
    input.setSelectionRange(1, 4);
    chat.pause();
    chat.pause();
    expect(size("height")).toBe("844px");
    expect(add.mock.calls.map(([event]) => event).sort()).toEqual(["resize", "scroll"]);
    Object.assign(viewport, { width: 195, height: 422 });
    viewport.dispatchEvent(new Event("resize"));
    expect([size("width"), size("height")]).toEqual(["195px", "422px"]);
    Object.assign(viewport, { offsetLeft: 74, offsetTop: 90 });
    viewport.dispatchEvent(new Event("scroll"));
    expect([size("left"), size("top")]).toEqual(["74px", "90px"]);
    viewport.height = 0;
    window.dispatchEvent(new Event("resize"));
    expect(size("height")).toBe("0px");
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 4]);
    expect(document.activeElement).toBe(input);
    if (end === "ready") chat.ready(send);
    else chat.clear();
    for (const [event, handler] of add.mock.calls) expect(remove).toHaveBeenCalledWith(event, handler);
    viewport.dispatchEvent(new Event("scroll"));
    viewport.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    expect(["width", "height", "left", "top"].map(size)).toEqual(["", "", "", ""]);
    expect(root.style.getPropertyValue("--compact-team-top")).toBe("64px");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a hidden draft private through a short resize and follows the explicit reveal", () => {
    vi.stubGlobal("visualViewport", null);
    const { chat, root, input, send } = mount();
    root.classList.add("hud-hidden");
    Object.defineProperty(root, "scrollHeight", { get: () => input.hidden ? 180 : 220 });
    chat.pause();
    root.scrollTop = 0;
    window.dispatchEvent(new Event("resize"));
    expect(input.hidden).toBe(true);
    expect(root.scrollTop).toBe(180);
    root.querySelector("button")!.click();
    expect(input.hidden).toBe(false);
    expect(root.scrollTop).toBe(220);
    expect(document.activeElement).toBe(input);
    chat.clear();
    window.dispatchEvent(new Event("resize"));
    expect(root.scrollTop).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["user", null])("keeps the focused input for the same login (%s), including a second drop during boot", account => {
    const { root, chat, locks, connection, input, enter, send } = mount(account);
    const next = vi.fn(() => true);
    input.setSelectionRange(2, 7);
    for (let i = 0; i < 2; i++) {
      locks.detach();
      chat.pause();
      expect(root.classList.contains("chat-paused")).toBe(true);
      expect(input.getAttribute("aria-describedby")).toBe("chat-paused");
      enter();
      expect(input.value).toBe("  draft  ");
      chat.welcome(connection, account);
      enter(); // The replacement renderer is still booting.
      expect(root.querySelectorAll("input")).toHaveLength(1);
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 7]);
    }
    const game = { setInputLocked: vi.fn() };
    locks.attach(game);
    chat.ready(next);
    expect(document.activeElement).toBe(input);
    expect(game.setInputLocked).toHaveBeenLastCalledWith(true);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(root.classList.contains("chat-paused")).toBe(false);
    enter({ repeat: true });
    expect(send).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(input.value).toBe("  draft  ");
    enter();
    expect(next.mock.calls).toEqual([["draft"]]);
    expect(input.value).toBe("");
    expect(document.activeElement).not.toBe(input);
    expect(game.setInputLocked).toHaveBeenLastCalledWith(false);
  });

  it("keeps text entered offline without restoring focus after Escape", () => {
    const { chat, input, connection, send, enter } = mount();
    chat.pause();
    input.value = "still drafting";
    enter({ key: "Escape" });
    chat.welcome(connection, "user");
    chat.ready(send);
    expect(input.value).toBe("still drafting");
    expect(document.activeElement).not.toBe(input);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not turn composition, a held key or Escape into a send", () => {
    const { input, enter, send } = mount();
    enter({ isComposing: true });
    enter({ keyCode: 229 });
    enter({ repeat: true });
    enter({ key: "Escape", isComposing: true });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("  draft  ");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps text and focus on a failed handoff and releases only its own lock after retry", () => {
    const { root, locks, input, enter, send } = mount();
    locks.set("studio", true);
    send.mockReturnValueOnce(false);
    enter();
    expect(input.value).toBe("  draft  ");
    expect(document.activeElement).toBe(input);
    expect(root.querySelector('[role="status"]')!.textContent).toMatch(/not sent/i);
    enter();
    expect(send.mock.calls).toEqual([["draft"], ["draft"]]);
    expect(input.value).toBe("");
    expect(root.querySelector('[role="status"]')!.textContent).toBe("");
    expect(locks.locked).toBe(true);
    locks.set("studio", false);
    expect(locks.locked).toBe(false);
  });

  it.each(["account", "connection", "logout"])("discards text and stale input events on %s change", reason => {
    const { root, chat, connection, input, enter, send } = mount();
    chat.pause();
    if (reason === "logout") chat.clear();
    chat.welcome(reason === "connection" ? {} : connection, reason === "account" ? "other" : "user");
    chat.ready(send);
    expect(input.isConnected).toBe(false);
    expect(input.value).toBe("");
    expect(root.querySelector("input")!.value).toBe("");
    input.value = "detached";
    enter();
    expect(send).not.toHaveBeenCalled();
    chat.clear();
    expect(chat.bar.hidden).toBe(true);
    expect(root.querySelector("input")).toBeNull();
    expect(root.classList.contains("chat-paused")).toBe(false);
  });

  it("does not leave the keyboard trapped in a draft when the HUD was hidden", () => {
    const { root, chat, connection, locks, input, send } = mount();
    root.classList.add("hud-hidden");
    chat.pause();
    expect(input.hidden).toBe(true);
    const show = root.querySelector("button")!;
    expect(show.hidden).toBe(false);
    show.click();
    expect(input.hidden).toBe(false);
    expect(show.hidden).toBe(true);
    expect(document.activeElement).toBe(input);
    chat.welcome(connection, "user");
    chat.ready(send);
    expect(document.activeElement).not.toBe(input);
    expect(locks.locked).toBe(false);
    expect(input.value).toBe("  draft  ");
    expect(send).not.toHaveBeenCalled();
  });
});
