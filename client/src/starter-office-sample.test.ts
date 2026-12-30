// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Floor } from "@pixeloffice/shared";
import { renderStarterOfficeSample } from "./starter-office-sample";

const { raster, dispose, texture } = vi.hoisted(() => ({
  raster: vi.fn<(canvas: HTMLCanvasElement, floor: Floor, texture: unknown) => boolean>(),
  dispose: vi.fn(),
  texture: vi.fn(),
}));
vi.mock("./studio/floor-raster", () => ({ renderFloor: raster }));
vi.mock("./studio/local-artwork", () => ({ LocalStudioArtwork: class {
  texture = texture;
  destroy = dispose;
} }));

describe("fixed shipped lobby crop", () => {
  const draw = vi.fn();
  let context: CanvasRenderingContext2D;
  beforeEach(() => {
    draw.mockReset();
    dispose.mockReset();
    raster.mockReset().mockImplementation((canvas, floor) => {
      canvas.width = floor.width * 32;
      canvas.height = floor.height * 32;
      return true;
    });
    context = { imageSmoothingEnabled: true, drawImage: draw } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
  });
  afterEach(() => vi.restoreAllMocks());

  it("uses the real starter ground geometry and absolute lounge crop, releasing the full raster", () => {
    const crop = renderStarterOfficeSample()!;
    expect(crop.width).toBe(384);
    expect(crop.height).toBe(288);
    const [full, floor, readSprite] = raster.mock.calls[0];
    expect(floor.id).toBe("ground");
    expect(readSprite).toBe(texture);
    expect(floor.areas.find(a=>a.name==="Lobby Lounge")).toMatchObject({x:3,y:7,w:12,h:9});
    expect(draw).toHaveBeenCalledWith(full,96,224,384,288,0,0,384,288);
    expect(context.imageSmoothingEnabled).toBe(false);
    expect(full.width).toBe(0);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(["incomplete","wrong size","drawing context missing","drawing throws"] as const)(
    "returns no image for %s and releases temporary artwork", failure => {
      if(failure==="incomplete") raster.mockReturnValue(false);
      if(failure==="wrong size") raster.mockReturnValue(true);
      if(failure==="drawing context missing") vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
      if(failure==="drawing throws") draw.mockImplementation(()=>{throw Error("Allocation unavailable");});
      expect(renderStarterOfficeSample()).toBeNull();
      expect(raster.mock.calls[0][0].width).toBe(0);
      expect(dispose).toHaveBeenCalledOnce();
    },
  );
});
