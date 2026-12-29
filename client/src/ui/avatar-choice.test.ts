// @vitest-environment jsdom
import { computeAccessibleName } from "dom-accessibility-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AVATAR_IDS, type AvatarId } from "@pixeloffice/shared";
import { AVATAR_FRAME_SIZE, AVATAR_PALETTES, paintAvatarPortrait } from "../game/avatar-art";
import { createAvatarChoice } from "./avatar-choice";

// Hash the actual native-sized RGBA raster, including transparency. These six
// reference values came from frame zero of the pre-extraction world sheets.
const REST_RASTERS: Record<AvatarId, string> = {
  ruby: "ebfb038d", sapphire: "c7c2bda9", emerald: "42c8b7b6",
  amber: "0cab42c5", violet: "acc2138d", slate: "0fc42441",
};

function raster() {
  const size = AVATAR_FRAME_SIZE;
  const data = new Uint8Array(size * size * 4);
  const ctx = {
    fillStyle: "",
    fillRect(x: number, y: number, w: number, h: number) {
      const rgb = Number.parseInt(String(this.fillStyle).slice(1), 16);
      for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++)
        data.set([rgb >> 16, (rgb >> 8) & 255, rgb & 255, 255], (j * size + i) * 4);
    },
  } as CanvasRenderingContext2D;
  return { ctx, hash() {
    let h = 0x811c9dc5;
    for (const byte of data) h = Math.imul(h ^ byte, 0x01000193);
    return (h >>> 0).toString(16).padStart(8, "0");
  }};
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("static avatar choice", () => {
  it.each(AVATAR_IDS)("renders the original world idle raster for %s, with a visible accessible name", id => {
    vi.stubGlobal("CanvasRenderingContext2D", class {});
    const { ctx, hash } = raster();
    const get = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
    const button = createAvatarChoice(id);
    expect(get).toHaveBeenCalledOnce();
    expect(hash()).toBe(REST_RASTERS[id]);
    const art = button.querySelector("canvas")!;
    expect([art.width, art.height]).toEqual([32, 32]);
    expect(art.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(computeAccessibleName(button)).toBe(id[0].toUpperCase() + id.slice(1));
    expect(button.querySelector(".avatar-choice-fallback")).toBeNull();
    expect(button.type).toBe("button");
    expect(button.hasAttribute("aria-pressed")).toBe(false); // parent owns selection
  });

  it.each(["missing", "null", "allocation", "paint"] as const)("preserves meaningful controls when canvas is %s", mode => {
    vi.stubGlobal("CanvasRenderingContext2D", mode === "missing" ? undefined : class {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => {
      if (mode === "allocation") throw Error("unavailable backing store");
      if (mode === "paint") return { fillRect() { throw Error("paint unavailable"); } } as unknown as CanvasRenderingContext2D;
      return null;
    });
    const group = document.createElement("div");
    group.append(...AVATAR_IDS.map(createAvatarChoice));
    expect(group.querySelectorAll("canvas")).toHaveLength(0);
    for (const [idx, button] of Array.from(group.querySelectorAll("button")).entries()) {
      const id = AVATAR_IDS[idx];
      expect(computeAccessibleName(button)).toBe(id[0].toUpperCase() + id.slice(1));
      expect((button.querySelector(".avatar-choice-fallback") as HTMLElement).style.backgroundColor).not.toBe("");
      expect(button.querySelector(".avatar-choice-mark")?.textContent).toBe("✓");
      expect(button.title).toBe(id);
    }
  });

  it("uses the actual per-avatar palette, not the former unrelated swatch tint", () => {
    for (const id of AVATAR_IDS) {
      const { ctx, hash } = raster();
      paintAvatarPortrait(ctx, id);
      expect(hash()).toBe(REST_RASTERS[id]);
      const chip = createAvatarChoice(id).querySelector<HTMLElement>(".avatar-choice-fallback")!;
      const comparable = document.createElement("i");
      comparable.style.backgroundColor = AVATAR_PALETTES[id].shirt;
      expect(chip.style.backgroundColor).toBe(comparable.style.backgroundColor);
    }
  });
});
