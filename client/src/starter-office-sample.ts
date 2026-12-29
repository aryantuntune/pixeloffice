import { buildDefaultBuilding, GROUND_FLOOR_ID, TILE } from "@pixeloffice/shared";
import { renderFloor } from "./studio/floor-raster";
import { LocalStudioArtwork } from "./studio/local-artwork";

/** Fixed shipped example, never a live office or a saved layout. Use the
 * complete original raster so texture phases and layering match the product. */
export function renderStarterOfficeSample(): HTMLCanvasElement | null {
  const floor = buildDefaultBuilding().floors.find(f => f.id === GROUND_FLOOR_ID);
  const area = floor?.areas.find(a => a.name === "Lobby Lounge");
  // This display describes a specific 12×9 room in the shipped 48×34 floor.
  // If that seed changes, retire this example rather than showing another area.
  if (!floor || floor.name !== "Ground Floor" || !area ||
      floor.width !== 48 || floor.height !== 34 ||
      area.x !== 3 || area.y !== 7 || area.w !== 12 || area.h !== 9) return null;
  // Keep the descriptive alternative accurate if the shipped furnishings change.
  const furnishings = floor.furniture.filter(item =>
    item.x >= area.x && item.y >= area.y &&
    item.x + item.w <= area.x + area.w && item.y + item.h <= area.y + area.h);
  if (furnishings.filter(item => item.kind === "sofa").length !== 2 ||
      !["rug", "table", "beanbag", "plant", "bookshelf"].every(kind =>
        furnishings.some(item => item.kind === kind))) return null;
  const art = new LocalStudioArtwork();
  const full = document.createElement("canvas");
  let crop: HTMLCanvasElement | undefined;
  let complete = false;
  try {
    if (!renderFloor(full, floor, art.texture) ||
        full.width !== floor.width * TILE || full.height !== floor.height * TILE) return null;
    crop = document.createElement("canvas");
    crop.width = area.w * TILE;
    crop.height = area.h * TILE;
    const ctx = crop.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(full, area.x * TILE, area.y * TILE, crop.width, crop.height,
      0, 0, crop.width, crop.height);
    complete = true;
    return crop;
  } catch {
    // A partial/unavailable picture is not a finished product example.
    return null;
  } finally {
    full.width = 0;
    art.destroy();
    if (!complete && crop) crop.width = 0;
  }
}
