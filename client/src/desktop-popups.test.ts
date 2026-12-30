import { describe, expect, it, vi } from "vitest";
import { DesktopPopups, type DesktopPopupPort, type DesktopPopupView } from "./desktop-popups";

function setup(initial: DesktopPopupView["permission"] = "default", saved = false) {
  const requests: Array<(result: NotificationPermission) => void> = [];
  const port = {
    permission: vi.fn(() => initial),
    request: vi.fn(() => new Promise<NotificationPermission>(resolve => requests.push(resolve))),
    notify: vi.fn(),
    read: vi.fn(() => saved),
    write: vi.fn((enabled: boolean) => { saved = enabled; }),
  } satisfies DesktopPopupPort;
  let view!: Readonly<DesktopPopupView>;
  const popups = new DesktopPopups(next => { view = next; }, port);
  const owner = vi.fn(() => true);
  popups.connect(owner);
  return {
    popups, port, owner, view: () => view,
    async finish(result: NotificationPermission, index = 0, actual = result) {
      port.permission.mockReturnValue(actual);
      requests[index](result);
      await Promise.resolve();
    },
  };
}

describe("desktop popup consent", () => {
  it("checks the saved choice before delivery even before a storage event arrives", () => {
    const { popups, port, view } = setup("granted", true);
    port.read.mockReturnValue(false);
    popups.reaction("wave");
    expect(view().checked).toBe(false);
    expect(port.notify).not.toHaveBeenCalled();
    expect(port.write).not.toHaveBeenCalled();
    expect(port.request).not.toHaveBeenCalled();
  });

  it("requires explicit On in an unchecked tab even if another tab saves On", () => {
    const { popups, port, view } = setup("granted");
    port.read.mockReturnValue(true);
    popups.restore();
    expect(view()).toMatchObject({ checked: false, savedForNextOpen: true });
    popups.reaction("quiet");
    popups.setReactions(true);
    popups.restore(true); // A queued removal is older than the saved On.
    expect(view()).toMatchObject({ checked: true, savedForNextOpen: false });
    popups.reaction("fresh");
    expect(port.notify.mock.calls).toEqual([["fresh"]]);
    expect(port.write.mock.calls).toEqual([[true]]);
    expect(port.request).not.toHaveBeenCalled();
  });

  it("retires only a superseded reaction request when another tab turns popups off", async () => {
    const { popups, port, view, finish } = setup();
    popups.setReactions(true);
    popups.restore(true);
    expect(view()).toMatchObject({ checked: false, pending: undefined });
    popups.allowCalls();
    await finish("granted");
    expect(view().pending).toBe("calls");
    popups.restore(true);
    expect(view().pending).toBe("calls");
    await finish("granted", 1);
    popups.reaction("late");
    expect(view()).toMatchObject({ checked: false, pending: undefined, permission: "granted" });
    expect(port.request).toHaveBeenCalledTimes(2);
    expect(port.notify).not.toHaveBeenCalled();
    expect(port.write).not.toHaveBeenCalled();
  });

  it("keeps a failed Off local when the saved value is still On", () => {
    const { popups, port, view } = setup("granted", true);
    port.write.mockImplementation(() => { throw Error(); });
    popups.setReactions(false);
    popups.restore();
    popups.disconnect();
    popups.connect(() => true);
    popups.reaction("quiet");
    expect(view()).toMatchObject({ checked: false, temporary: true });
    expect(port.notify).not.toHaveBeenCalled();
    expect(port.write.mock.calls).toEqual([[false]]);
  });

  it("observes a removal while storage is unavailable without writing it back", () => {
    const { popups, port, view } = setup("granted", true);
    port.read.mockImplementation(() => { throw Error(); });
    popups.restore(true);
    popups.reaction("quiet");
    expect(view()).toMatchObject({ checked: false, temporary: false });
    expect(port.notify).not.toHaveBeenCalled();
    expect(port.write).not.toHaveBeenCalled();
  });

  it("keeps an existing browser grant quiet until explicit opt-in, with no prompt or retained body", () => {
    const { popups, port, view } = setup("granted");
    popups.reaction("first");
    expect(view().checked).toBe(false);
    expect(port.notify).not.toHaveBeenCalled();
    popups.setReactions(true);
    popups.reaction("second");
    popups.setReactions(false);
    popups.reaction("third");
    expect(port.notify.mock.calls).toEqual([["second"]]);
    expect(port.write.mock.calls).toEqual([[true], [false]]);
    expect(port.request).not.toHaveBeenCalled();
  });

  it("asks only from an explicit gesture, once while pending, and never queues old reactions", async () => {
    const { popups, port, view, finish } = setup();
    popups.refresh();
    popups.reaction("before");
    expect(port.request).not.toHaveBeenCalled();
    popups.setReactions(true);
    popups.setReactions(true);
    popups.allowCalls();
    popups.refresh();
    popups.reaction("pending");
    expect(port.request).toHaveBeenCalledOnce();
    expect(view()).toMatchObject({ checked: true, pending: "reactions" });
    expect(port.write).not.toHaveBeenCalled();
    await finish("granted");
    expect(view()).toMatchObject({ checked: true, pending: undefined });
    expect(port.notify).not.toHaveBeenCalled();
    popups.reaction("new");
    expect(port.notify.mock.calls).toEqual([["new"]]);
  });

  it("keeps reactions off on a late grant after Off, including during a second attempt", async () => {
    const { popups, port, view, finish } = setup();
    popups.setReactions(true);
    popups.setReactions(false);
    expect(view().checked).toBe(false);
    popups.setReactions(true);
    await finish("granted");
    expect(view().pending).toBe("reactions");
    popups.reaction("stale");
    popups.setReactions(false);
    await finish("granted", 1);
    expect(view()).toMatchObject({ checked: false, permission: "granted", pending: undefined });
    popups.reaction("late");
    expect(port.notify).not.toHaveBeenCalled();
    expect(port.write).not.toHaveBeenCalledWith(true);
  });

  it.each(["logout", "replacement", "stale owner"])("retires a pending request on %s", async reason => {
    const { popups, port, view, owner, finish } = setup();
    popups.setReactions(true);
    if (reason === "logout") popups.disconnect();
    if (reason === "replacement") popups.connect(() => true);
    if (reason === "stale owner") owner.mockReturnValue(false);
    await finish("granted");
    if (reason === "replacement") expect(view()).toMatchObject({ checked: false, permission: "granted" });
    popups.connect(() => true);
    expect(view().checked).toBe(false);
    popups.reaction("later");
    expect(port.write).not.toHaveBeenCalled();
    expect(port.notify).not.toHaveBeenCalled();
    expect(port.request).toHaveBeenCalledOnce();
  });

  it.each([false, true])("a calls-only grant leaves reactions off even after revocation (saved %s)", async saved => {
    const { popups, port, view, finish } = setup("default", saved);
    popups.allowCalls();
    popups.setReactions(true);
    expect(view()).toMatchObject({ pending: "calls", checked: false });
    await finish("granted");
    expect(view()).toMatchObject({ checked: false, permission: "granted" });
    popups.reaction("quiet");
    expect(port.request).toHaveBeenCalledOnce();
    expect(port.write).not.toHaveBeenCalledWith(true);
    expect(port.notify).not.toHaveBeenCalled();
  });

  it.each(["default", "denied", "granted"] as const)("requires a confirmed current grant after %s", async result => {
    const { popups, port, view, finish } = setup();
    popups.setReactions(true);
    await finish(result, 0, result === "granted" ? "default" : result);
    popups.refresh();
    popups.reaction("quiet");
    expect(view()).toMatchObject({ checked: false, pending: undefined, unconfirmed: true });
    expect(port.request).toHaveBeenCalledOnce();
    expect(port.notify).not.toHaveBeenCalled();
  });

  it("contains synchronous and asynchronous permission failures without retries", async () => {
    const { popups, port, view } = setup();
    port.request.mockImplementationOnce(() => { throw Error(); }).mockRejectedValueOnce(Error());
    popups.setReactions(true);
    expect(view().unconfirmed).toBe(true);
    popups.allowCalls();
    await Promise.resolve();
    popups.refresh();
    expect(view()).toMatchObject({ checked: false, pending: undefined, unconfirmed: true });
    expect(port.request).toHaveBeenCalledTimes(2);
  });

  it("retains the deliberate in-memory choice across reconnects without re-reading failed storage", () => {
    const { popups, port, view, owner } = setup("granted");
    port.read.mockClear();
    port.write.mockImplementation(() => { throw Error(); });
    port.notify.mockImplementation(() => { throw Error(); });
    popups.setReactions(true);
    expect(view().temporary).toBe(true);
    owner.mockReturnValue(false);
    popups.reaction("old");
    popups.disconnect();
    popups.reaction("offline");
    popups.connect(() => true);
    popups.reaction("live");
    popups.setReactions(false);
    popups.connect(() => true);
    popups.reaction("off");
    expect(port.read).not.toHaveBeenCalled();
    expect(port.notify.mock.calls).toEqual([["live"]]);
    expect(view()).toMatchObject({ checked: false, temporary: true });
  });

  it("checks current permission for every reaction and stays off when access is restored", () => {
    const { popups, port, view } = setup("granted", true);
    popups.reaction("seen");
    port.permission.mockReturnValue("denied");
    popups.reaction("revoked");
    expect(view().checked).toBe(false);
    popups.setReactions(true);
    port.permission.mockReturnValue("granted");
    popups.reaction("still off");
    expect(port.request).not.toHaveBeenCalled();
    expect(port.notify.mock.calls).toEqual([["seen"]]);
  });
});
