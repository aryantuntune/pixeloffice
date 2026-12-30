import { afterEach, describe, expect, it, vi } from "vitest";
import type { Emote } from "@pixeloffice/shared";
import { DesktopPopups } from "./desktop-popups";
import { showEmoteFeedback } from "./emote-feedback";

describe("confirmed floor reactions", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function fixture(permission: string, fails = false, saved = true) {
    const game = { showEmote: vi.fn() };
    const toasts = { showReaction: vi.fn(() => () => {}) };
    const notify = vi.fn();
    const requestPermission = vi.fn();
    vi.stubGlobal("Notification", class {
      static permission = permission;
      static requestPermission = requestPermission;
      constructor(title: string, options: NotificationOptions) {
        notify(title, options);
        if (fails) throw new TypeError("Desktop notifications unsupported");
      }
    });
    vi.stubGlobal("localStorage", {
      getItem: () => saved ? "1" : null,
      setItem: () => { saved = true; },
      removeItem: () => { saved = false; },
    });
    const desktop = new DesktopPopups(() => {});
    desktop.connect(() => true);
    const receive = (emote: Emote, sessionId = "peer", name = "Mina") =>
      showEmoteFeedback({ sessionId, emote }, name, "self", game, toasts, desktop);
    return { receive, bubble: game.showEmote, info: toasts.showReaction, notify, requestPermission, desktop };
  }

  it("keeps in-office feedback independent of consent, a saved Off in another tab and disconnect", () => {
    const { receive, bubble, info, notify, requestPermission, desktop } = fixture("granted", false, false);
    receive("WAVE");
    expect(notify).not.toHaveBeenCalled();
    desktop.setReactions(true);
    receive("THUMBS_UP");
    expect(notify).toHaveBeenCalledWith("PixelOffice", { body: "Mina gave a thumbs up 👍" });
    const otherTab = new DesktopPopups(() => {});
    otherTab.connect(() => true);
    otherTab.setReactions(false);
    receive("COFFEE");
    desktop.setReactions(true);
    desktop.disconnect();
    receive("HEART");
    expect(bubble).toHaveBeenCalledTimes(4);
    expect(info).toHaveBeenCalledTimes(4);
    expect(notify).toHaveBeenCalledOnce();
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it.each([
    ["WAVE", "Mina waved", "👋"],
    ["THUMBS_UP", "Mina gave a thumbs up", "👍"],
    ["COFFEE", "Mina wants a coffee break", "☕"],
    ["HEART", "Mina sent a heart", "❤️"],
  ] as const)("shows a matching bubble, readable notice and allowed notification for %s", (emote, message, glyph) => {
    const { receive, bubble, info, notify, requestPermission } = fixture("granted");
    receive(emote);
    expect(bubble).toHaveBeenCalledOnce();
    expect(bubble).toHaveBeenCalledWith("peer", emote);
    expect(info).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith(message, emote);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith("PixelOffice", { body: message + " " + glyph });
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("keeps the member's own symbols in both messages", () => {
    const { receive, info, notify } = fixture("granted");
    receive("WAVE", "peer", "Mina 👋☕");
    expect(info).toHaveBeenCalledWith("Mina 👋☕ waved", "WAVE");
    expect(notify).toHaveBeenCalledWith("PixelOffice", { body: "Mina 👋☕ waved 👋" });
  });

  it("shows only a bubble for self and ignores unsupported reactions", () => {
    const { receive, bubble, info, notify } = fixture("granted");
    receive("WAVE", "self");
    for (const other of ["THUMB", "OTHER", "constructor", null]) receive(other as Emote);
    expect(bubble).toHaveBeenCalledOnce();
    expect(bubble).toHaveBeenCalledWith("self", "WAVE");
    expect(info).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(["default", "denied"])("leaves desktop permission %s alone", permission => {
    const { receive, bubble, info, notify, requestPermission } = fixture(permission);
    receive("HEART");
    expect(bubble).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("finishes in-office feedback before an unsupported notification and never retries it", () => {
    const { receive, bubble, info, notify, requestPermission } = fixture("granted", true);
    expect(() => receive("COFFEE")).not.toThrow();
    expect(bubble.mock.invocationCallOrder[0]).toBeLessThan(notify.mock.invocationCallOrder[0]!);
    expect(info.mock.invocationCallOrder[0]).toBeLessThan(notify.mock.invocationCallOrder[0]!);
    expect(notify).toHaveBeenCalledOnce();
    expect(requestPermission).not.toHaveBeenCalled();
  });
});
