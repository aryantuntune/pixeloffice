// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderPublicPage } from "./public-pages";

const previewPath = "/pixel-office-workplace-map-og.png";
const scroll = vi.fn();
const originalScroll = Element.prototype.scrollIntoView;

class PreviewObserver {
  static latest: PreviewObserver | undefined;
  readonly observe = vi.fn();
  readonly disconnect = vi.fn();

  constructor(
    readonly notify: (entries: Pick<IntersectionObserverEntry, "isIntersecting">[]) => void,
    readonly options: IntersectionObserverInit,
  ) {
    PreviewObserver.latest = this;
  }
}

describe("public illustrations and late section links", () => {
  let root: HTMLElement;
  const preview = () => root.querySelector<HTMLImageElement>("#studio-note img")!;

  beforeEach(() => {
    document.body.innerHTML = '<div id="public-root"></div><div id="outside"></div>';
    root = document.getElementById("public-root")!;
    history.replaceState(null, "", "/");
    Element.prototype.scrollIntoView = scroll;
    PreviewObserver.latest = undefined;
    vi.stubGlobal("IntersectionObserver", PreviewObserver);
  });

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScroll;
    scroll.mockClear();
    vi.unstubAllGlobals();
    history.replaceState(null, "", "/");
    document.body.replaceChildren();
    document.body.classList.remove("public-route");
  });

  it("makes the hero immediately available and reserves both illustrated slots", () => {
    renderPublicPage("landing", root);
    const hero = root.querySelector<HTMLImageElement>(".po-image img")!;
    expect(hero.getAttribute("src")).toBe("/pixel-office-golden-hour-og.png");
    expect(hero.getAttribute("fetchpriority")).toBe("high");
    expect(hero.getAttribute("loading")).not.toBe("lazy");
    for (const image of [hero, preview()]) {
      expect(image.alt).toBeTruthy();
      expect(image.getAttribute("width")).toBe("1672");
      expect(image.getAttribute("height")).toBe("941");
    }
    expect(preview().hasAttribute("src")).toBe(false);
    expect(scroll).not.toHaveBeenCalled();
  });

  it("uses the scrolling body and assigns a real preview source only on approach", () => {
    renderPublicPage("landing", root);
    const watch = PreviewObserver.latest!;
    expect(watch.observe).toHaveBeenCalledWith(preview());
    expect(watch.options.root).toBe(document.body);
    watch.notify([{ isIntersecting: false }]);
    expect(preview().hasAttribute("src")).toBe(false);
    expect(watch.disconnect).not.toHaveBeenCalled();
    watch.notify([{ isIntersecting: true }]);
    expect(preview().getAttribute("src")).toBe(previewPath);
    expect(watch.disconnect).toHaveBeenCalledOnce();
    expect(scroll).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });

  it.each(["missing", "constructor", "observe"])("loads immediately when observation fails (%s)", reason => {
    vi.stubGlobal("IntersectionObserver", reason === "missing" ? undefined : class extends PreviewObserver {
      constructor(notify: PreviewObserver["notify"], options: IntersectionObserverInit) {
        super(notify, options);
        if (reason === "constructor") throw new Error("Unavailable");
        this.observe.mockImplementation(() => { throw new Error("Unsupported root"); });
      }
    });
    renderPublicPage("landing", root);
    expect(preview().getAttribute("src")).toBe(previewPath);
    expect(root.querySelector(".po-workshop a")?.getAttribute("href")).toBe("/studio");
    if (reason === "observe") expect(PreviewObserver.latest!.disconnect).toHaveBeenCalledOnce();
  });

  it.each([
    ["office-intro", false],
    ["field-guide", false],
    ["studio-note", true],
    ["po-workshop-heading", true],
  ] as const)("restores #%s after mount without changing the URL or adding a tab stop", (id, immediate) => {
    history.replaceState(null, "", "/?visit=public#" + id);
    renderPublicPage("landing", root);
    const target = document.getElementById(id)!;
    expect(document.activeElement).toBe(target);
    expect(target.tabIndex).toBe(-1);
    expect(scroll.mock.contexts).toEqual([target]);
    expect(preview().getAttribute("src")).toBe(immediate ? previewPath : null);
    expect(location.search + location.hash).toBe("?visit=public#" + id);
    expect(document.querySelector<HTMLLinkElement>('link[rel="canonical"]')!.href).toBe(location.origin + "/");
  });

  it("resolves an encoded direct Studio link like a native fragment", () => {
    history.replaceState(null, "", "/#studio%2Dnote");
    renderPublicPage("landing", root);
    expect(document.activeElement?.id).toBe("studio-note");
    expect(location.hash).toBe("#studio%2Dnote");
    expect(preview().getAttribute("src")).toBe(previewPath);
  });

  it.each(["outside", "public-root", "not-a-section", "%zz["])("ignores unrelated fragments (%s)", id => {
    history.replaceState(null, "", "/#" + id);
    renderPublicPage("landing", root);
    expect(scroll).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    expect(preview().hasAttribute("src")).toBe(false);
  });

  it.each(["terms", "privacy"] as const)("stops watching after switching to %s and uses the shared mark", route => {
    renderPublicPage("landing", root);
    const oldPreview = preview();
    const oldWatch = PreviewObserver.latest!;
    renderPublicPage(route, root);
    expect(oldWatch.disconnect).toHaveBeenCalledOnce();
    oldWatch.notify([{ isIntersecting: true }]);
    expect(oldPreview.hasAttribute("src")).toBe(false);
    expect(root.querySelector(".po-nav .po-brand .po-mark")?.getAttribute("aria-hidden")).toBe("true");
    expect(root.querySelector(".po-brand")?.getAttribute("href")).toBe("/");
    expect(root.querySelector("img")).toBeNull();
    expect(PreviewObserver.latest).toBe(oldWatch);
    expect(document.querySelector<HTMLMetaElement>('meta[property="og:image"]')!.content)
      .toBe(location.origin + "/pixel-office-og.png");
  });
  it.each([
    ["privacy", "Privacy Policy", 6],
    ["terms", "Terms and Conditions", 5],
  ] as const)("keeps %s readable and reachable without initializing a landing preview", (route, title, sections) => {
    history.replaceState(null, "", "/" + route + "/?from=office#office-intro");
    renderPublicPage(route, root);
    const main = root.querySelector("main")!;
    const skip = root.querySelector<HTMLAnchorElement>(".po-skip")!;
    expect(skip.hash).toBe("#" + main.id);
    expect(main.tabIndex).toBe(-1);
    expect(main.querySelector("article h1")?.textContent).toBe(title);
    expect(main.querySelectorAll("article section > h2")).toHaveLength(sections);
    expect(main.querySelector<HTMLTimeElement>("article time")?.dateTime).toBe("2026-06-12");
    expect(main.querySelector("article time")?.textContent).toBe("June 12, 2026");
    expect(main.querySelector("article a")?.getAttribute("href")).toBe("mailto:support@pixeloffice.app");
    expect(root.querySelectorAll('nav [aria-current="page"]')).toHaveLength(1);
    expect(root.querySelector('nav [aria-current="page"]')?.getAttribute("href")).toBe("/" + route);
    for (const group of ["nav", "footer"]) {
      expect(Array.from(root.querySelectorAll(group + " a"), a => a.getAttribute("href")))
        .toEqual(["/privacy", "/terms", "/app"]);
    }
    expect(document.title).toBe(title + " | Pixel Office");
    expect(document.querySelector<HTMLLinkElement>('link[rel="canonical"]')!.href).toBe(location.origin + "/" + route);
    expect(document.querySelector<HTMLMetaElement>('meta[property="og:url"]')!.content).toBe(location.origin + "/" + route);
    expect(document.querySelector<HTMLMetaElement>('meta[name="twitter:title"]')!.content).toBe(document.title);
    expect(PreviewObserver.latest).toBeUndefined();
    expect(scroll).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    renderPublicPage("landing", root);
    expect(root.querySelector(".po-policy")).toBeNull();
    expect(root.querySelector(".po-skip")?.getAttribute("href")).toBe("#office-intro");
    expect(PreviewObserver.latest).toBeDefined();
  });
});
