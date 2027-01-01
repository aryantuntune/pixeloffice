// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, type BuildingJSON, type Floor, type StudioActive } from "@pixeloffice/shared";
import { compareLayouts } from "./comparison";
import { StudioDocument } from "./document";
import { openComparison, renderComparison } from "./comparison-dialog";
import { drawComparison } from "./comparison-picture";

// Geometry and highlighting are checked with the real changedTiles in
// comparison.test.ts. JSDOM exercises real DOM/text/pagination, not pixels.
vi.mock("./comparison-picture", () => ({ drawComparison: vi.fn(() => true) }));

function office(): BuildingJSON {
  const f: Floor = {
    id: "ground", name: "Ground", index: 0, width: 8, height: 8, spawn: { x: 7, y: 7 },
    solid: Array.from({ length: 8 }, () => Array(8).fill(false)), anchors: {}, areas: [],
    portals: [], desks: [], walls: [],
    furniture: Array.from({ length: 24 }, (_, i) => ({
      kind: "chair", x: i % 8, y: Math.floor(i / 8), w: 1, h: 1, solid: false,
    })),
  };
  return { id: "hq", name: "Office", schemaVersion: 1, entryFloorId: f.id, floors: [f] };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("Compare with live refresh", () => {
  beforeEach(() => {
    // jsdom has no modal top layer. Real focus and hit testing run in the browser.
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
      close: { configurable: true, value(this: HTMLDialogElement) {
        this.open = false;
        this.dispatchEvent(new Event("close"));
      } },
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  });

  function setup() {
    const parent = document.createElement("dialog");
    document.body.append(parent);
    parent.showModal();
    const building = new StudioDocument(buildDefaultBuilding()).plan;
    const draft = structuredClone(building);
    draft.floors[0].name = "Workshop";
    draft.floors[1].name = "Lounge";
    const live: StudioActive = { building, revision: 2, draftRevision: 1, id: building.id, name: building.name,
      storageMode: "memory", storeId: "482df86e-b246-40ab-a7cf-b44598b8f6e6" };
    const inspect = vi.fn();
    const queue: { signal: AbortSignal; read: (snapshot: StudioActive) => void; fail: () => void }[] = [];
    const storage = {
      active: (signal: AbortSignal) => new Promise<StudioActive>((read, reject) => {
        queue.push({ signal, read, fail: () => reject(Error("offline")) });
      }),
    };
    function open() {
      const dialog = openComparison(parent, draft, draft.floors[0].id, { texture: () => null, storage }, inspect);
      const refresh = dialog.querySelector<HTMLButtonElement>(".ms-review-status button")!;
      const close = dialog.querySelector<HTMLButtonElement>(".ms-review-header button")!;
      const ready = () => vi.waitFor(() => expect(dialog.querySelector("[role=status]")?.textContent)
        .not.toMatch(/Reading/));
      return { dialog, refresh, close, ready };
    }
    return { live, draft, queue, inspect, open, ...open() };
  }

  it("retains the native action for success, failure and retry without stealing focus from Close", async () => {
    const { live, draft, queue, refresh, close, dialog, ready } = setup();
    expect(refresh.disabled).toBe(false);
    expect(refresh.getAttribute("aria-disabled")).toBe("true");
    refresh.focus();
    refresh.click();
    expect(queue).toHaveLength(1);
    queue[0].read(live);
    await ready();
    expect(document.activeElement).toBe(refresh);
    expect(refresh.hasAttribute("aria-disabled")).toBe(false);
    refresh.click();
    expect(refresh.disabled).toBe(false);
    expect(refresh.getAttribute("aria-disabled")).toBe("true");
    queue[1].fail();
    await ready();
    expect(dialog.textContent).toContain("Couldn’t compare");
    expect(document.activeElement).toBe(refresh);
    refresh.click();
    close.focus();
    queue[2].read({ ...live, building: draft });
    await ready();
    expect(dialog.textContent).toContain("No layout changes");
    expect(document.activeElement).toBe(close);
    expect(dialog.querySelector(".ms-review-status button")).toBe(refresh);
    expect(refresh.hasAttribute("aria-disabled")).toBe(false);
    close.click();
  });

  it("ignores repeated keys and a pointer gesture started busy, even if it ends after settlement", async () => {
    const { live, queue, refresh, close, ready } = setup();
    const key = (key: string, repeat = false) => refresh.dispatchEvent(
      new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }));
    const down = () => refresh.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    const pointerClick = () => refresh.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    refresh.focus();
    expect(key("Enter")).toBe(false);
    expect(key(" ")).toBe(false);
    expect(key("Tab")).toBe(true);
    expect(down()).toBe(false);
    queue[0].read(live);
    await ready();
    pointerClick();
    expect(key("Enter", true)).toBe(false);
    expect(key(" ", true)).toBe(false);
    expect(queue).toHaveLength(1);
    expect(key(" ")).toBe(true);
    refresh.click(); // Native keyboard / assistive activation has no pointer press.
    refresh.click();
    expect(queue).toHaveLength(2);
    queue[1].read(live);
    await ready();
    expect(down()).toBe(true);
    pointerClick();
    expect(queue).toHaveLength(3);
    close.click();
  });

  it("keeps the other picture and text when one side fails, then recovers on explicit refresh", async () => {
    const { dialog, live, draft, queue, inspect, ready, refresh } = setup();
    const paint = vi.mocked(drawComparison);
    paint.mockReturnValueOnce(false);
    queue[0].read(live);
    await ready();
    const side = (name: string) => dialog.querySelector('[data-side="' + name + '"]')!;
    const unavailable = () => dialog.querySelectorAll(".ms-review-unavailable");
    const selected = () => dialog.querySelector("select")!.value;
    const fields = () => dialog.querySelector(".ms-review-fields")!.textContent;
    const changes = fields();
    expect(changes).toContain("Workshop");
    expect(side("live").textContent).toContain("Floor picture unavailable");
    expect(side("live").querySelector("canvas")).toBeNull();
    expect(side("live").querySelector(".ms-review-caption")?.textContent).toContain("Live");
    const drawn = side("draft").querySelector("canvas")!;
    expect(drawn.getAttribute("aria-label")).toBe("Draft floor plan for Workshop");
    expect(unavailable()).toHaveLength(1);
    expect(selected()).toBe(draft.floors[0].id);
    expect(queue).toHaveLength(1);
    refresh.focus();
    paint.mockReturnValueOnce(false).mockReturnValueOnce(false);
    refresh.click();
    expect(drawn.width).toBe(0);
    queue[1].read(live);
    await ready();
    expect(unavailable()).toHaveLength(2);
    expect(fields()).toBe(changes);
    expect(dialog.querySelector("canvas")).toBeNull();
    expect(document.activeElement).toBe(refresh);
    refresh.click();
    queue[2].read(live);
    await ready();
    expect(unavailable()).toHaveLength(0);
    expect(dialog.querySelectorAll("canvas")).toHaveLength(2);
    expect(fields()).toBe(changes);
    expect(selected()).toBe(draft.floors[0].id);
    expect(document.activeElement).toBe(refresh);
    expect(inspect).not.toHaveBeenCalled();
  });

  it("keeps the selected floor on refresh and shows it in the plan only on request", async () => {
    const { draft, live, dialog, inspect, queue, ready, refresh } = setup();
    queue[0].read(live);
    await ready();
    const selected = () => dialog.querySelector("select")!;
    selected().value = draft.floors[1].id;
    selected().dispatchEvent(new Event("change"));
    const canvas = dialog.querySelector("canvas")!;
    refresh.click();
    expect(canvas.width).toBe(0);
    queue[1].read(live);
    await ready();
    expect(selected().value).toBe(draft.floors[1].id);
    expect(inspect).not.toHaveBeenCalled();
    dialog.querySelector<HTMLButtonElement>(".ms-review-picker button")!.click();
    expect(inspect).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledWith(draft.floors[1]);
    expect(dialog.isConnected).toBe(false);
  });

  it("releases rendered pictures on failed close and ignores the old Inspect action", async () => {
    const { queue, close, dialog, live, open, ready, inspect } = setup();
    queue[0].read(live);
    await ready();
    const picture = dialog.querySelector("canvas")!;
    const retired = dialog.querySelector<HTMLButtonElement>(".ms-review-picker button")!;
    expect(picture.width).toBeGreaterThan(0);
    vi.spyOn(dialog, "close").mockImplementation(() => { throw Error("close"); });
    close.click();
    expect(picture.width).toBe(0);
    expect(dialog.isConnected || dialog.open).toBe(false);
    const replacement = open();
    retired.click();
    dialog.dispatchEvent(new Event("close"));
    expect(inspect).not.toHaveBeenCalled();
    expect(replacement.dialog.open).toBe(true);
    expect(queue[1].signal.aborted).toBe(false);
    replacement.close.click();
  });

  it("cancels on close and retires stale callbacks without starting or touching a newer read", async () => {
    const { queue, refresh, close, dialog, live, open } = setup();
    close.click();
    expect(queue[0].signal.aborted).toBe(true);
    const replacement = open();
    replacement.refresh.focus();
    refresh.click();
    expect(queue).toHaveLength(2);
    queue[0].read(live);
    await Promise.resolve();
    expect(dialog.querySelector("canvas")).toBeNull();
    expect(replacement.refresh.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(replacement.refresh);
    queue[1].read(live);
    await replacement.ready();
    expect(replacement.dialog.textContent).toContain("Live revision 2");
    replacement.close.click();
  });
});

it("keeps added, removed and identical floors distinct from a missing picture", () => {
  const live = office(), draft = office();
  draft.floors[0].id = draft.entryFloorId = "new";
  const parent = document.createElement("div");
  const inspect = vi.fn();
  const draw = (next: BuildingJSON) => {
    renderComparison(parent, compareLayouts(live, next), "ground", () => null, inspect);
  };
  vi.mocked(drawComparison).mockReturnValueOnce(false);
  draw(draft);
  expect(parent.textContent).toContain("Floor removed");
  expect(parent.querySelector(".ms-review-unavailable")?.closest(".ms-review-card")?.getAttribute("data-side")).toBe("live");
  expect(parent.querySelector<HTMLButtonElement>(".ms-review-picker button")?.disabled).toBe(true);
  const selector = parent.querySelector("select")!;
  selector.value = "new";
  selector.dispatchEvent(new Event("change"));
  expect(parent.textContent).toContain("New floor");
  expect(parent.querySelector(".ms-review-unavailable")).toBeNull();
  expect(parent.querySelector("canvas")?.getAttribute("aria-label")).toBe("Draft floor plan for Ground");
  draw(live);
  expect(parent.textContent).toContain("No layout changes");
  expect(parent.querySelector(".ms-review-unavailable")).toBeNull();
  expect(inspect).not.toHaveBeenCalled();
});

describe("retained item order comparison details", () => {
  it("paginates reordered identities and positions, not just a generic warning; closing releases rendered rows", async () => {
    const live = office(), next = office();
    next.floors[0].furniture.reverse();
    const parent = document.createElement("div");
    document.body.append(parent);
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      renderComparison(parent, compareLayouts(live, next), "ground", () => null, vi.fn());
      const detail = parent.querySelector("details")!;
      const summary = detail.querySelector("summary")!;
      const entries = () => Array.from(detail.querySelectorAll(".ms-review-item"));
      const buttons = () => Array.from(detail.querySelectorAll("button"));
      const range = () => detail.querySelector('[role="status"]')?.textContent;
      expect(summary.textContent).toContain("24 reordered");
      expect(entries()).toHaveLength(0);
      summary.click();
      await vi.waitFor(() => expect(entries()).toHaveLength(10));
      expect(range()).toBe("1–10 of 24");
      expect(entries()[0].textContent).toContain("chair · 1 × 1 at (7, 2)");
      expect(entries()[0].textContent).toContain("Live position 24 → Draft position 1");
      expect(buttons()[0].disabled).toBe(true);
      buttons()[1].click();
      expect(entries()).toHaveLength(10);
      expect(range()).toBe("11–20 of 24");
      buttons()[1].focus();
      buttons()[1].click();
      expect(entries()).toHaveLength(4);
      expect(range()).toBe("21–24 of 24");
      expect(entries()[3].textContent).toContain("Live position 1 → Draft position 24");
      expect(buttons()[1].disabled).toBe(true);
      expect(document.activeElement).toBe(buttons()[0]);
      summary.click();
      await vi.waitFor(() => expect(entries()).toHaveLength(0));
      summary.click();
      await vi.waitFor(() => expect(entries()).toHaveLength(4));
    } finally { HTMLElement.prototype.scrollIntoView = scrollIntoView; }
  });

  it("describes duplicate ambiguity without concrete reorder labels or positions", async () => {
    const live = office(), next = office();
    const a = live.floors[0].furniture[0], b = live.floors[0].furniture[1];
    live.floors[0].furniture = [a, a, b, a];
    next.floors[0].furniture = [b, a, b, a];
    const parent = document.createElement("div");
    document.body.append(parent);
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      renderComparison(parent, compareLayouts(live, next), "ground", () => null, vi.fn());
      const detail = parent.querySelector("details")!;
      const summary = detail.querySelector("summary")!;
      expect(summary.textContent).toContain("Order uncertain");
      expect(detail.textContent).toContain("exact positions cannot be inferred");
      summary.click();
      await vi.waitFor(() => expect(detail.querySelectorAll(".ms-review-item")).toHaveLength(2));
      expect(detail.textContent).not.toContain("Live position");
      expect(detail.textContent).not.toContain("Reordered");
      // One-sided surplus whose replacement order cannot match monotonically:
      // some relative order change is proven, but the exact duplicate isn't.
      live.floors[0].furniture = [a, a, b];
      next.floors[0].furniture = [b, a];
      renderComparison(parent, compareLayouts(live, next), "ground", () => null, vi.fn());
      expect(parent.querySelector("summary")?.textContent).toContain("Order changed (ambiguous)");
      expect(parent.textContent).toContain("exact positions ambiguous");
    } finally { HTMLElement.prototype.scrollIntoView = scrollIntoView; }
  });

  it("uses one page budget for removals, additions and order changes", async () => {
    const live = office(), next = office();
    next.floors[0].furniture.reverse();
    next.floors[0].furniture.shift();
    next.floors[0].furniture.push({ kind: "chair", x: 7, y: 6, w: 1, h: 1, solid: false });
    const parent = document.createElement("div");
    document.body.append(parent);
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      renderComparison(parent, compareLayouts(live, next), "ground", () => null, vi.fn());
      const detail = parent.querySelector("details")!;
      const summary = detail.querySelector("summary")!;
      const entries = () => Array.from(detail.querySelectorAll(".ms-review-item"));
      expect(summary.textContent).toContain("−1  +1  23 reordered");
      summary.click();
      await vi.waitFor(() => expect(entries()).toHaveLength(10));
      expect(entries().slice(0, 3).map(row => row.querySelector("strong")?.textContent)).toEqual(["Removed", "Added", "Reordered"]);
      expect(entries()[2].textContent).toContain("Live position 23 → Draft position 1");
      const nextButton = detail.querySelectorAll("button")[1];
      nextButton.click();
      expect(entries()).toHaveLength(10);
      nextButton.click();
      expect(entries()).toHaveLength(5);
      expect(detail.querySelector('[role="status"]')?.textContent).toBe("21–25 of 25");
      expect(nextButton.disabled).toBe(true);
    } finally { HTMLElement.prototype.scrollIntoView = scrollIntoView; }
  });
});
