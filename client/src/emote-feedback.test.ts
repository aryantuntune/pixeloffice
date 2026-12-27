import { afterEach, describe, expect, it, vi } from "vitest";
import type { Emote } from "@pixeloffice/shared";
import { showEmoteFeedback } from "./emote-feedback";

describe("confirmed floor reactions", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function fixture(permission: string, fails = false) {
    const game = { showEmote: vi.fn() };
    const toasts = { show: vi.fn(() => () => {}) };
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
    const receive = (emote: Emote, sessionId = "peer") =>
      showEmoteFeedback({ sessionId, emote }, "Mina", "self", game, toasts);
    return { receive, bubble: game.showEmote, info: toasts.show, notify, requestPermission };
  }

  it.each([
    ["WAVE", "Mina waved 👋"],
    ["THUMBS_UP", "Mina gave a thumbs up 👍"],
    ["COFFEE", "Mina wants a coffee break ☕"],
    ["HEART", "Mina sent a heart ❤️"],
  ] as const)("shows a matching bubble, readable notice and allowed notification for %s", (emote, message) => {
    const { receive, bubble, info, notify, requestPermission } = fixture("granted");
    receive(emote);
    expect(bubble).toHaveBeenCalledOnce();
    expect(bubble).toHaveBeenCalledWith("peer", emote);
    expect(info).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith(message, "info");
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith("PixelOffice", { body: message });
    expect(requestPermission).not.toHaveBeenCalled();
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
