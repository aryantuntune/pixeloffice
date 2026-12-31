// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { artwork } from "../desk/artwork";
import * as deskView from "../desk/view";
import { createMyDesk } from "./my-desk";

let parent: HTMLElement, foreground: HTMLDialogElement;
let opener: HTMLButtonElement, invitation: HTMLElement, accept: HTMLButtonElement;
let desk: ReturnType<typeof createMyDesk>;
const changes = vi.fn();
let current = true;

function setup(load?: () => Promise<typeof deskView>) {
  desk = createMyDesk({ parent, foreground, load, onOpenChange: changes, isCurrent: () => current });
}
function find<T extends HTMLElement = HTMLButtonElement>(selector: string) {
  return parent.querySelector<T>(selector)!;
}
function action(name: string) {
  return Array.from(foreground.querySelectorAll("button")).find(el => el.textContent === name)!;
}
async function open() {
  desk.open(opener, invitation);
  await Promise.resolve();
}

beforeEach(() => {
  parent = document.createElement("div");
  parent.innerHTML = `
    <div class="hud-topbar"><button class="hud-status-pill">Available</button>
    <div class="hud-invitation"><button>Join meeting</button></div></div>
    <dialog><div class="call-invitations"><button>Accept voice</button></div></dialog>`;
  document.body.append(parent);
  opener = find(".hud-status-pill");
  invitation = find(".hud-invitation");
  foreground = find("dialog");
  accept = find(".call-invitations button");
  foreground.showModal = () => { foreground.open = true; find("[autofocus]").focus(); };
  foreground.close = () => { foreground.open = false; };
  current = true;
  setup(async () => deskView);
  vi.spyOn(artwork, "draw").mockImplementation(() => {});
  vi.spyOn(artwork, "thumbnail").mockImplementation(() => {});
});

afterEach(() => {
  desk.destroy();
  parent.remove();
  changes.mockClear();
  vi.restoreAllMocks();
});

describe("My desk foreground", () => {
  it("keeps the arrangement and undo history only during the same welcome", async () => {
    await open();
    expect(document.activeElement).toBe(action("Return to office"));
    const tools = find("#desk-tools");
    expect(tools.hidden).toBe(true);
    action("Arrange desk").click();
    action("Add laptop").click();
    expect(action("Add laptop").disabled).toBe(true);
    action("Add monitor").click();
    expect(action("Add monitor").disabled).toBe(true);
    const select = find<HTMLSelectElement>('[aria-label="Display 3"]');
    select.value = "Portrait";
    select.dispatchEvent(new Event("change"));
    find('[aria-label="Move display 3 left"]').click();
    expect(document.activeElement).toBe(find('[aria-label="Display 2"]'));
    const edited = find("figcaption").textContent;
    expect(edited).toContain("Display 2, Portrait monitor. Display 3, Laptop.");
    action("Return to office").click();
    expect(document.activeElement).toBe(opener);
    expect(foreground.open).toBe(false);
    await open();
    expect(find("figcaption").textContent).toBe(edited);
    expect(find("#desk-tools").hidden).toBe(true);
    action("Arrange desk").click();
    action("Undo").click();
    expect(find("figcaption").textContent).toContain("Display 2, Laptop. Display 3, Portrait monitor.");
    desk.destroy();
    setup(async () => deskView);
    await open();
    expect(action("Undo").disabled).toBe(true);
    expect(find("figcaption").textContent).toContain("Display 1, Landscape monitor.");
    expect(changes.mock.calls).toEqual([[true], [false], [true], [false], [true]]);
  });

  it("leaves an occupied foreground alone and preserves both kinds of live actions", async () => {
    foreground.open = true;
    await open();
    expect(changes).not.toHaveBeenCalled();
    foreground.open = false;
    const join = invitation.querySelector("button")!;
    const click = vi.fn();
    join.addEventListener("click", click);
    await open();
    expect(foreground.contains(join)).toBe(true);
    expect(action("Accept voice")).toBe(accept);
    expect(click).not.toHaveBeenCalled();
    join.click();
    expect(click).toHaveBeenCalledTimes(1);
    accept.focus();
    foreground.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(foreground.open).toBe(true);
    desk.close();
    expect(document.activeElement).toBe(accept);
    expect(find(".hud-topbar .hud-invitation")).toBe(invitation);
    expect(invitation.contains(join)).toBe(true);
  });

  it("ignores stale loads after return, reopening and teardown", async () => {
    let finish!: (view: typeof deskView) => void;
    const waiting = new Promise<typeof deskView>(resolve => { finish = resolve; });
    setup(vi.fn().mockReturnValueOnce(waiting).mockResolvedValueOnce(deskView).mockReturnValueOnce(waiting));
    await open();
    action("Return to office").click();
    await open();
    expect(artwork.draw).toHaveBeenCalledTimes(1);
    desk.close();
    await open();
    current = false;
    desk.destroy();
    finish(deskView);
    await waiting;
    expect(artwork.draw).toHaveBeenCalledTimes(1);
    expect(foreground.open).toBe(false);
    expect(find(".desk-view")).toBeNull();
    expect(changes.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
    current = true;
    await open();
    expect(foreground.open).toBe(false);
  });

  it("keeps a working return and distinguishes an empty arrangement from failed artwork", async () => {
    vi.mocked(artwork.draw).mockImplementation(() => { throw Error("unavailable"); });
    await open();
    expect(find(".desk-picture canvas").hidden).toBe(true);
    expect(find(".desk-picture p").hidden).toBe(false);
    action("Arrange desk").click();
    action("Clear desk").click();
    expect(find("figcaption").textContent).toContain("No displays.");
    const details = action("Desk details");
    details.click();
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(find("#desk-description").textContent).toContain("Left side, Empty.");
    action("Hide details").click();
    expect(details.getAttribute("aria-expanded")).toBe("false");
    vi.mocked(artwork.draw).mockImplementation(() => {});
    action("Undo").click();
    expect(find(".desk-picture canvas").hidden).toBe(false);
    expect(find(".desk-picture p").hidden).toBe(true);
    desk.destroy();
    setup(async () => { throw Error("failed import"); });
    await open();
    expect(find(".desk-workspace").textContent).toContain("could not open");
    expect(action("Arrange desk").hidden).toBe(true);
    const replacement = opener.cloneNode(true);
    opener.replaceWith(replacement);
    action("Return to office").click();
    expect(document.activeElement).toBe(replacement);
    expect(foreground.open).toBe(false);
  });

  it("requires a fresh key after opening and returning", async () => {
    await open();
    const repeat = (key: string) => action("Return to office").dispatchEvent(
      new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true }),
    );
    for (const key of ["Enter", " ", "Escape"]) expect(repeat(key)).toBe(false);
    foreground.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(foreground.open).toBe(false);
    expect(document.activeElement).toBe(opener);
  });
});
