// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdmin } from "./admin";
import { Store } from "./state";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function consoleView() {
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ rooms: [], users: [] }));
  const interrupted = vi.fn();
  vi.stubGlobal("fetch", request);
  const parent = document.createElement("div");
  document.body.append(parent);
  const admin = createAdmin(parent, {
    manage: true, store: new Store("fixture"), base: "https://office.example.invalid", token: null,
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
    view.request.mockResolvedValueOnce(Response.json({ ok: true, partial: true }, { status: 202 }));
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
    view.request.mockResolvedValueOnce(Response.json({ ok: true }));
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
