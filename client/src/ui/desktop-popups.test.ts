// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeAccessibleName } from "dom-accessibility-api";
import { createDesktopPopupControls } from "./desktop-popups";
import { mountSettings } from "./settings";

const key = "pixeloffice.settings.reactionPopups";

function mount() {
  const { root, controller } = createDesktopPopupControls();
  document.body.append(root);
  controller.connect(() => true);
  return {
    controller, input: root.querySelector("input")!, status: root.querySelector("p")!,
    calls: root.querySelector("button")!,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
});

describe("Settings desktop popups", () => {
  it("keeps one listener through a reconnect, distinguishes storage areas and stops at teardown", () => {
    const request = vi.fn();
    vi.stubGlobal("Notification", class { static permission = "granted"; static requestPermission = request; });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    localStorage.setItem(key, "1");
    const settings = mountSettings(document.body.appendChild(document.createElement("div")), {
      onZoom: vi.fn(), onReducedMotion: vi.fn(), onHideNpcs: vi.fn(), onShowTour: vi.fn(),
      onLocationSync: vi.fn(), onLocationRequest: vi.fn(),
    });
    const controller = settings.desktopPopups;
    const restore = vi.spyOn(controller, "restore");
    const change = (k: string | null, value: string | null, area = localStorage) =>
      window.dispatchEvent(new StorageEvent("storage", { key: k, newValue: value, storageArea: area }));
    const input = document.querySelector<HTMLInputElement>(".settings-popups input")!;
    const status = document.querySelector("#popup-status")!;
    try {
      controller.connect(() => true);
      controller.disconnect();
      controller.connect(() => true);
      restore.mockClear();
      localStorage.removeItem(key);
      change("another-key", null);
      change(key, null, sessionStorage);
      expect(restore).not.toHaveBeenCalled();
      expect(input.checked).toBe(true);
      change(key, null);
      expect(restore).toHaveBeenCalledOnce();
      expect(input.checked).toBe(false);

      localStorage.setItem(key, "1");
      change(key, "1");
      expect(input.checked).toBe(false);
      expect(status.textContent).toContain("off in this tab");
      input.click();
      expect(input.checked).toBe(true);
      expect(status.textContent).not.toContain("off in this tab");
      localStorage.clear();
      change(null, null);
      expect(input.checked).toBe(false);

      input.click();
      localStorage.removeItem(key);
      window.dispatchEvent(new Event("pageshow"));
      expect(input.checked).toBe(false);
      expect(request).not.toHaveBeenCalled();
    } finally { settings.destroy(); }
    restore.mockClear();
    change(null, null);
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("focus"));
    expect(restore).not.toHaveBeenCalled();
  });

  it("distinguishes calls-only permission and keeps focus neutral when the button retires", async () => {
    let finish!: (permission: NotificationPermission) => void;
    const request = vi.fn(() => new Promise<NotificationPermission>(resolve => { finish = resolve; }));
    class Fake {
      static permission = "default";
      static requestPermission = request;
    }
    vi.stubGlobal("Notification", Fake);
    const { controller, input, status, calls } = mount();
    expect(request).not.toHaveBeenCalled();
    expect(computeAccessibleName(input)).toBe("Desktop popups for greetings and reactions");
    expect(computeAccessibleName(calls)).toBe("Allow call popups only");
    expect(status.textContent).toContain("also allows incoming call alerts");
    calls.focus();
    for (const key of ["Enter", " "]) {
      const repeat = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
      expect(calls.dispatchEvent(repeat)).toBe(false);
    }
    calls.click();
    calls.click();
    expect(request).toHaveBeenCalledOnce();
    expect(status.textContent).toContain("Waiting");
    expect(input.disabled).toBe(true);
    Fake.permission = "granted";
    finish("granted");
    await Promise.resolve();
    expect(document.activeElement).toBe(status);
    expect(input.disabled).toBe(false);
    expect(input.checked).toBe(false);
    expect(calls.hidden).toBe(true);
    input.click();
    expect(localStorage.getItem(key)).toBe("1");
    controller.disconnect();
    controller.connect(() => true);
    expect(input.checked).toBe(true);
    input.click();
    expect(localStorage.getItem(key)).toBeNull();
    expect(Fake.permission).toBe("granted");
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps a pending checkbox cancellable and never writes a late grant", async () => {
    class Fake {
      static permission = "default";
      static requestPermission = vi.fn().mockResolvedValue("granted");
    }
    vi.stubGlobal("Notification", Fake);
    const { input, status, calls } = mount();
    input.click();
    expect(input.checked && !input.disabled).toBe(true);
    expect(status.textContent).toContain("Uncheck");
    expect(calls.getAttribute("aria-disabled")).toBe("true");
    input.click();
    Fake.permission = "granted";
    await Promise.resolve();
    expect(input.checked).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();
    expect(calls.hidden).toBe(true);
  });

  it.each(["denied", "missing", "throws", "no request"])("explains %s without prompting", mode => {
    const request = vi.fn();
    vi.stubGlobal("Notification", mode === "missing" ? undefined : class {
      static get permission() {
        if (mode === "throws") throw Error();
        return mode === "denied" ? "denied" : "default";
      }
      static requestPermission = mode === "no request" ? undefined : request;
    });
    const { input, status, calls } = mount();
    expect(input.disabled).toBe(true);
    expect(calls.hidden).toBe(true);
    expect(status.textContent).toContain(mode === "denied" ? "blocked" : "unavailable");
    input.click();
    calls.click();
    expect(request).not.toHaveBeenCalled();
  });

  it("starts off when storage throws and still delivers an explicit temporary choice", () => {
    const notify = vi.fn();
    vi.stubGlobal("Notification", class {
      static permission = "granted";
      constructor(title: string, options: NotificationOptions) { notify(title, options); }
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw Error(); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error(); });
    const { controller, input, status } = mount();
    expect(input.checked).toBe(false);
    input.click();
    expect(status.textContent).toContain("only in this tab until reload");
    controller.reaction("A wave");
    expect(notify.mock.calls).toEqual([["PixelOffice", { body: "A wave" }]]);
  });
});
