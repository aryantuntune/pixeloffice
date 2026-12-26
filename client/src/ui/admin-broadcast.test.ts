// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdmin } from "./admin";
import { Store } from "./state";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("announcement acknowledgement", () => {
  it.each([
    [{ ok: true }, 202, "Broadcast request accepted. Delivery is unconfirmed."],
    [{ ok: true, partial: false }, 202, "Broadcast request accepted. Delivery is unconfirmed."],
    [{ ok: true, partial: true }, 202, "Broadcast partially accepted. Some recipients may not receive it. Delivery is unconfirmed."],
    [{ error: "No active recipient confirmed announcement acceptance" }, 503, "No broadcast confirmation received. Check with recipients before retrying."],
    [{}, 202, "No broadcast confirmation received. Check with recipients before retrying."],
    [{ ok: false }, 202, "No broadcast confirmation received. Check with recipients before retrying."],
    [{ ok: true, partial: "unknown" }, 202, "No broadcast confirmation received. Check with recipients before retrying."],
    [{ ok: true, partial: null }, 202, "No broadcast confirmation received. Check with recipients before retrying."],
    [{ ok: true, partial: false }, 200, "No broadcast confirmation received. Check with recipients before retrying."],
  ])("renders truthful acknowledgement (%s, %s) and does not retry", async (body, code, message) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(body, { status: code }));
    vi.stubGlobal("fetch", fetchFn);
    const parent = document.createElement("div");
    document.body.append(parent);
    const admin = createAdmin(parent, {
      manage: true, store: new Store("fixture"), base: "https://office.example.invalid", token: null,
      isCurrent: () => true, onOpenChange() {}, onInterrupted() {},
    });
    const modal = parent.querySelector<HTMLDialogElement>("dialog")!;
    // jsdom does not implement the top layer. Only emulate dialog open/close;
    // the real form, handlers, session-owned request and acknowledgement run.
    modal.showModal = () => modal.setAttribute("open", "");
    modal.close = () => modal.removeAttribute("open");
    try {
      parent.querySelector<HTMLButtonElement>(".admin-trigger")!.click();
      Array.from(modal.querySelectorAll<HTMLButtonElement>(".admin-tab")).find(btn => btn.textContent === "Broadcast")!.click();
      const form = modal.querySelector<HTMLFormElement>("form")!;
      form.querySelector("textarea")!.value = "Synthetic message";
      const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      submit();
      await vi.waitFor(() => expect(form.querySelector(".admin-status")?.textContent).toContain(message));
      expect(form.querySelector(".admin-status")?.textContent).not.toContain("Broadcast sent");
      submit();
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
      expect(fetchFn).toHaveBeenCalledWith("https://office.example.invalid/api/broadcast",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ message: "Synthetic message" }) }));
    } finally { admin.destroy(); }
  });
});
