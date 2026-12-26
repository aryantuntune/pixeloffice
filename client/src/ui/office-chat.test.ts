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

afterEach(() => document.body.replaceChildren());

describe("office chat handoff", () => {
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
