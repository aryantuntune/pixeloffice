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
