// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";
import { createLogin } from "./login";

function mount(hr: boolean, studio = false) {
  const request = vi.fn(async () => Response.json({
    authRequired: hr, greythr: { enabled: hr }, providers: [],
  }));
  vi.stubGlobal("fetch", request);
  const parent = document.createElement("div");
  document.body.append(parent);
  const onSubmit = vi.fn();
  const login = createLogin({ parent, onSubmit, ...(studio ? { destination: "studio" as const } : {}) });
  return { parent, onSubmit, request, login };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("office entry", () => {
  it("offers refresh only on the pending office join and retires the old control on recovery", async () => {
    const { parent, login, onSubmit, request } = mount(false);
    const reload = vi.fn();
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    login.setJoinDelay(reload);
    expect(parent.textContent).not.toContain("Reload page");
    parent.querySelector("input")!.value = "Alex";
    parent.querySelector("form")!.requestSubmit();
    expect(onSubmit).toHaveBeenCalledOnce();
    login.setJoinDelay(reload);
    const button = parent.querySelector("button")!;
    const status = parent.querySelector('[role="status"]')!;
    expect(computeAccessibleName(button)).toBe("Reload page");
    expect(status.textContent).toMatch(/wait here or reload/);
    button.click();
    expect(reload).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledOnce();
    login.setJoinDelay();
    expect(status.textContent).toBe("Connecting…");
    button.click();
    login.setJoinDelay(reload);
    const other = parent.querySelector("button")!;
    login.hide();
    other.click();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("requests artwork only when the fitted layout includes the illustration", async () => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("innerHeight", 900);
    vi.stubGlobal("visualViewport", viewport);
    const { parent, login, request, onSubmit } = mount(false);
    const art = () => parent.querySelector(".po-entry-art")!.hasAttribute("data-show-picture");
    expect(art()).toBe(false);
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    expect(art()).toBe(false);
    const fit = (width: number, height: number, scale = 1) => {
      vi.stubGlobal("innerWidth", width);
      Object.assign(viewport, { height, scale });
      viewport.dispatchEvent(new Event("resize"));
      return art();
    };
    expect(fit(760, 844)).toBe(false);
    expect(fit(761, 480)).toBe(false);
    expect(fit(761, 481)).toBe(true);
    expect(fit(840, 380)).toBe(false);
    expect(fit(840, 380, 2)).toBe(true); // pinch zoom keeps the layout viewport
    expect(fit(390, 380, 2)).toBe(false);
    expect(fit(1200, 900)).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    login.hide();
    expect(art()).toBe(false);
    expect(fit(1200, 900)).toBe(false);
    expect(fit(390, 844)).toBe(false);
    login.recover("logout");
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    expect(art()).toBe(false);
    expect(fit(1200, 900)).toBe(true);
    login.hide();
  });

  it.each([false, true])("refits art on back navigation, including a joining screen (%s)", async joining => {
    vi.stubGlobal("innerWidth", 1200);
    vi.stubGlobal("innerHeight", 900);
    const { parent, login, onSubmit } = mount(false);
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    if (joining) {
      parent.querySelector("input")!.value = "Brook";
      parent.querySelector("form")!.requestSubmit();
      await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    }
    const art = () => parent.querySelector(".po-entry-art")!.hasAttribute("data-show-picture");
    expect(art()).toBe(true);
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(art()).toBe(false);
    window.dispatchEvent(new Event("resize"));
    expect(art()).toBe(false);
    vi.stubGlobal("innerWidth", 390);
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(art()).toBe(false);
    vi.stubGlobal("innerWidth", 1200);
    window.dispatchEvent(new Event("resize"));
    expect(art()).toBe(true);
    expect(onSubmit).toHaveBeenCalledTimes(joining ? 1 : 0);
    login.hide();
  });

  it("brings the guest field and its error back together when the visible area shrinks", async () => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    const { parent, login, onSubmit } = mount(false);
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    const input = parent.querySelector("input")!;
    const card = parent.querySelector<HTMLElement>(".login-card")!;
    const field = input.parentElement!;
    // jsdom does not lay out the scrollport. Exercise the same focus and
    // viewport transitions with a field that fits in a scrolling card.
    Object.defineProperties(card, { scrollHeight: { value: 550 }, clientHeight: { value: 220 } });
    const reveal = field.scrollIntoView = vi.fn();
    Object.assign(viewport, { height: 240, offsetTop: 16 });
    viewport.dispatchEvent(new Event("resize"));
    expect(parent.classList.contains("po-short-entry")).toBe(true);
    expect(parent.style.getPropertyValue("--po-entry-height")).toBe("240px");
    expect(parent.style.top).toBe("16px");
    expect(document.activeElement).toBe(input);
    expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));
    reveal.mockClear();

    input.value = "  ";
    parent.querySelector("form")!.requestSubmit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(field.querySelector<HTMLElement>('[role="alert"]')?.hidden).toBe(false);
    expect(reveal).toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(computeAccessibleDescription(input)).toMatch(/display name/i);
    reveal.mockClear();
    viewport.scale = 2;
    viewport.dispatchEvent(new Event("resize"));
    expect(parent.classList.contains("po-short-entry")).toBe(false);
    expect(parent.style.top).toBe("0px");
    expect(reveal).not.toHaveBeenCalled();
    login.hide();
    viewport.scale = 1;
    viewport.dispatchEvent(new Event("resize"));
    expect(reveal).not.toHaveBeenCalled();
    expect(parent.classList.contains("po-short-entry")).toBe(false);
    login.recover("logout");
    await vi.waitFor(() => expect(document.activeElement).toBe(input));
    expect(parent.classList.contains("po-short-entry")).toBe(true);
    login.hide();
  });

  it("keeps Home focused through both height changes without taking it from other controls", async () => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    const { parent, login, onSubmit, request } = mount(false);
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    const home = parent.querySelector<HTMLAnchorElement>(".po-entry-art a")!;
    const compact = parent.querySelector<HTMLAnchorElement>(".po-mobile-brand")!;
    const input = parent.querySelector("input")!;
    const resize = (height: number) => {
      viewport.height = height;
      viewport.dispatchEvent(new Event("resize"));
    };
    home.focus();
    resize(420);
    expect(document.activeElement).toBe(compact);
    expect(compact.href).toBe(home.href);
    resize(844);
    expect(document.activeElement).toBe(home);
    input.focus();
    resize(420);
    expect(document.activeElement).toBe(input);
    resize(844);
    expect(document.activeElement).toBe(input);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    login.hide();
    home.focus();
    resize(420);
    expect(document.activeElement).toBe(home);
  });

  it("keeps the same Home destination across width and height breakpoints", async () => {
    vi.stubGlobal("innerWidth", 761);
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    const { parent, login, request, onSubmit } = mount(false);
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    const home = parent.querySelector<HTMLAnchorElement>(".po-entry-art a")!;
    const compact = parent.querySelector<HTMLAnchorElement>(".po-mobile-brand")!;
    const other = parent.querySelector<HTMLAnchorElement>(".login-destination")!;
    const resize = (width: number, height: number) => {
      vi.stubGlobal("innerWidth", width);
      viewport.height = height;
      window.dispatchEvent(new Event("resize"));
      expect(parent.classList.contains("po-narrow-entry")).toBe(width <= 760);
    };

    home.focus();
    resize(760, 844);
    expect(document.activeElement).toBe(compact);
    resize(760, 420);
    resize(761, 420);
    expect(document.activeElement).toBe(compact);
    resize(761, 844);
    expect(document.activeElement).toBe(home);
    resize(390, 360);
    resize(390, 844);
    expect(document.activeElement).toBe(compact);
    other.focus();
    resize(1200, 900);
    expect(document.activeElement).toBe(other);
    expect(request).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    login.hide();
  });

  it("keeps direct greytHR guidance focused on its office link after a resize", async () => {
    const viewport = Object.assign(new EventTarget(), { height: 568, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    const { parent, login, onSubmit, request } = mount(true, true);
    await vi.waitFor(() => expect(parent.querySelector('[role="status"]')?.textContent).toMatch(/office managers/i));
    const link = parent.querySelector<HTMLAnchorElement>('a[href="/app"]')!;
    parent.querySelectorAll("a").forEach(anchor => expect(anchor.getAttribute("tabindex")).toBe("0"));
    const card = parent.querySelector<HTMLElement>(".login-card")!;
    Object.defineProperties(card, { scrollHeight: { value: 256 }, clientHeight: { value: 150 } });
    const reveal = link.scrollIntoView = vi.fn();
    viewport.height = 170;
    viewport.dispatchEvent(new Event("resize"));
    expect(document.activeElement).toBe(link);
    expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));
    expect(parent.querySelector("form, input, button")).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    login.hide();
  });

  it("keeps the sign-in notice and associates a blank-name error with the focused input until corrected", async () => {
    const { parent, onSubmit, login } = mount(false);
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    const input = parent.querySelector("input")!;
    expect(input.closest(".login-label")?.textContent).toContain("Display name (required)");
    expect(computeAccessibleName(input)).toBe("Display name");
    expect(input.getAttribute("aria-required")).toBe("true");
    expect(input.required).toBe(false); // keep the custom whitespace and error handling
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    const notice = parent.querySelector('[role="status"]')!;
    const before = notice.textContent;
    input.value = "  ";
    parent.querySelector("form")!.requestSubmit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(computeAccessibleName(input)).toBe("Display name");
    expect(computeAccessibleDescription(input)).toMatch(/display name/i);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(notice.textContent).toBe(before);

    input.dispatchEvent(new Event("input"));
    expect(input.getAttribute("aria-invalid")).toBe("true");
    input.value = "Sample";
    input.dispatchEvent(new Event("input"));
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(computeAccessibleDescription(input)).toBe("");
    expect(parent.querySelector<HTMLElement>('[role="alert"]')!.hidden).toBe(true);
    const group = parent.querySelector('[role="group"]')!;
    expect(computeAccessibleName(group)).toMatch(/avatar/i);
    const swatch = group.querySelector<HTMLButtonElement>('[aria-pressed="false"]')!;
    swatch.click();
    expect(Array.from(group.querySelectorAll('[aria-pressed="true"]'))).toEqual([swatch]);
    parent.querySelector("form")!.requestSubmit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ name: "Sample", avatarId: swatch.title });
    login.hide();
  });

  it("offers only a deliberate office refresh and restores neutral focus after page caching", async () => {
    const { parent, request, onSubmit, login } = mount(false);
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    login.recover("incompatible");
    const status = parent.querySelector('[role="status"]')!;
    const button = parent.querySelector("button")!;
    expect(document.activeElement).toBe(status);
    expect(status.textContent).toContain("Refresh to load a newer version of the app");
    expect(computeAccessibleName(button)).toBe("Refresh office");
    expect(parent.querySelector("h1")?.textContent).toBe("Office update needed");
    expect(parent.querySelectorAll("button, form, a:not(.po-brand)")).toHaveLength(1);
    for (const key of ["Enter", " "]) {
      const repeated = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, repeat: true });
      button.dispatchEvent(repeated);
      expect(repeated.defaultPrevented).toBe(true);
      const deliberate = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key });
      button.dispatchEvent(deliberate);
      expect(deliberate.defaultPrevented).toBe(false);
    }
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(button.isConnected).toBe(false);
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(parent.querySelector("button")).not.toBe(button);
    expect(parent.querySelector("button")?.textContent).toBe("Refresh office");
    expect(document.activeElement).toBe(status);
    button.click();
    expect(request).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    login.recover("interrupted");
    await vi.waitFor(() => expect(parent.querySelector("form")).not.toBeNull());
    expect(parent.querySelector("h1")?.textContent).toBe("Enter your office");
    expect(parent.querySelectorAll("a.login-destination")).toHaveLength(1);
    login.hide();
  });

  it("sends greytHR users to the office without presenting a Studio sign-in or taking a seat", async () => {
    const { parent, onSubmit, request, login } = mount(true, true);
    await vi.waitFor(() => expect(parent.querySelector('[role="status"]')?.textContent).toMatch(/office managers/i));
    const entry = parent.querySelector('a[href="/app"]');
    expect(entry).not.toBeNull();
    expect(document.activeElement).toBe(entry);
    expect(parent.querySelector("form, input, button")).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    login.hide();
  });
});
