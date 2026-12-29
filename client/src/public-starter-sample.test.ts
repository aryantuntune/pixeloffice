// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderPublicPage } from "./public-pages";

const render = vi.hoisted(() => vi.fn<() => HTMLCanvasElement | null>());
vi.mock("./starter-office-sample", () => ({ renderStarterOfficeSample: render }));

describe("public starter office disclosure", () => {
  let root: HTMLElement;
  const details = () => root.querySelector<HTMLDetailsElement>(".po-starter")!;
  const status = () => details().querySelector<HTMLElement>(".po-starter-status")!;
  const figure = () => details().querySelector<HTMLElement>("figure")!;
  const toggle = (open: boolean) => {
    details().open = open;
    details().dispatchEvent(new Event("toggle"));
  };
  beforeEach(() => {
    document.body.innerHTML = '<div id="public-root"></div>';
    root = document.getElementById("public-root")!;
    history.replaceState(null, "", "/");
    vi.stubGlobal("IntersectionObserver", undefined);
    render.mockReset().mockImplementation(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 384; canvas.height = 288;
      return canvas;
    });
  });
  afterEach(() => {
    document.body.replaceChildren();
    document.body.classList.remove("public-route");
    vi.unstubAllGlobals();
  });

  it("does not render until explicitly expanded, then loads once and keeps native disclosure focus", async () => {
    renderPublicPage("landing", root);
    expect(details().open).toBe(false);
    expect(details().querySelector("summary")?.textContent).toBe("See the starter office");
    expect(figure().hidden).toBe(true);
    expect(render).not.toHaveBeenCalled();
    details().querySelector("summary")!.focus();
    toggle(true);
    expect(status().textContent).toContain("Loading starter-office sample");
    await vi.dynamicImportSettled();
    const canvas = figure().querySelector("canvas")!;
    expect(canvas.getAttribute("role")).toBe("img");
    expect(canvas.getAttribute("aria-label")).toContain("two sofas");
    expect(figure().hidden).toBe(false);
    expect(figure().textContent).toContain("Fixed shipped layout, not a live office.");
    expect(status().hidden).toBe(true);
    expect(document.activeElement).toBe(details().querySelector("summary"));
    toggle(false); toggle(true);
    expect(render).toHaveBeenCalledOnce();
    expect(figure().querySelector("canvas")).toBe(canvas);
  });

  it.each(["incomplete", "throw"] as const)("offers an honest fallback when the sample is %s", async failure => {
    if (failure === "incomplete") render.mockReturnValue(null);
    else render.mockImplementation(() => { throw Error("Unavailable artwork"); });
    renderPublicPage("landing", root);
    toggle(true);
    await vi.dynamicImportSettled();
    expect(figure().hidden).toBe(true);
    expect(figure().querySelector("canvas")).toBeNull();
    expect(status().hidden).toBe(false);
    expect(status().textContent).toBe("Starter-office preview unavailable");
  });

  it("retires a lost display instead of leaving a blank sample", async () => {
    renderPublicPage("landing", root);
    toggle(true);
    await vi.dynamicImportSettled();
    const canvas = figure().querySelector("canvas")!;
    canvas.dispatchEvent(new Event("contextlost"));
    expect(canvas.width).toBe(0);
    expect(canvas.isConnected).toBe(false);
    expect(figure().hidden).toBe(true);
    expect(status().textContent).toBe("Starter-office preview unavailable");
  });

  it("does not render a pending disclosure after switching to a legal page", async () => {
    renderPublicPage("landing", root);
    const retired = details();
    toggle(true);
    renderPublicPage("privacy", root);
    await vi.dynamicImportSettled();
    expect(render).not.toHaveBeenCalled();
    expect(retired.querySelector("canvas")).toBeNull();
    expect(root.querySelector(".po-starter")).toBeNull();
  });
});
