import { TILE, type Floor } from "@pixeloffice/shared";
import { requestLocalDownload, type MapDownloadResult } from "./map-download";
import { pictureMarks, renderFloor, type Sprite } from "./surface";

const limit = 2048;
const titleInset = 184; // Left padding and the right-hand dimensions column.
const titleFont = "650 22px system-ui";

function titleLines(name: string, measure: (s: string) => number, width: number): string[] {
  if (measure(name) <= width) return [name];
  const units = typeof Intl.Segmenter === "function"
    ? Array.from(new Intl.Segmenter().segment(name), part => part.segment) : Array.from(name);
  const lines: string[] = [];
  while (units.length) {
    let count = 0, space = 0, line = "";
    while (count < units.length && measure(line + units[count]) <= width) {
      line += units[count++];
      if (line.endsWith(" ")) space = count;
    }
    if (count < units.length && space) count = space;
    lines.push(units.splice(0, Math.max(count, 1)).join(""));
  }
  return lines;
}

/** Reserve the whole title strip before choosing the largest integer tile.
 * A narrow floor stays centered at its natural aspect below the strip. */
function frame(c: CanvasRenderingContext2D, floor: Floor) {
  c.font = titleFont;
  const max = Math.min(TILE, Math.floor(limit / floor.width), Math.floor((limit - 80) / floor.height));
  for (let tile = max; tile > 0; tile--) {
    const width = Math.max(512, floor.width * tile);
    const lines = titleLines(floor.name, s => c.measureText(s).width, width - titleInset);
    const header = 80 + (lines.length - 1) * 28;
    const height = header + tile * floor.height;
    if (height <= limit) return { width, height, lines, header, tile };
  }
}

function paint(output: HTMLCanvasElement, floor: Floor, texture: Sprite) {
  const c = output.getContext("2d");
  const layout = c && frame(c, floor);
  if (!c || !layout) return false;
  const { width, height, lines, header, tile } = layout;
  const map = document.createElement("canvas");
  try {
    if (!renderFloor(map, floor, texture, tile * Math.max(floor.width, floor.height))) return false;
    const ctx = map.getContext("2d");
    // Even an empty room has an opaque base material. A lost or blank
    // source must not turn into a convincing title over an empty sheet.
    if (!ctx || !ctx.getImageData(0, 0, 1, 1).data[3]) return false;
    pictureMarks(ctx, floor, tile);
    output.width = width;
    output.height = height;
    c.imageSmoothingEnabled = false;
    c.fillStyle = "#faf8f0";
    c.fillRect(0, 0, width, height);
    c.fillStyle = "#c7cebf";
    c.fillRect(0, header - 1, width, 1);
    c.fillStyle = "#36634f";
    c.font = "600 14px system-ui";
    c.fillText("Map Studio working plan · image only", 20, 26);
    c.fillStyle = "#20362e";
    c.font = titleFont;
    lines.forEach((line, i) => c.fillText(line, 20, 58 + i * 28, width - titleInset));
    c.textAlign = "right";
    c.fillStyle = "#53625b";
    c.font = "13px system-ui";
    c.fillText("Not a live-office capture", width - 20, 26);
    c.fillStyle = "#20362e";
    c.font = "600 16px system-ui";
    c.fillText(floor.width + " × " + floor.height + " tiles", width - 20, 58);
    c.drawImage(map, Math.floor((width - map.width) / 2), header);
    return !c.isContextLost?.() && !ctx.isContextLost?.();
  } finally {
    map.width = 0;
  }
}

export type PictureResult = MapDownloadResult | "busy" | "artwork" | "encoding" | "cancelled";

export const pictureFeedback: Record<PictureResult, string> = {
  requested: "PNG download requested.",
  "activation-uncertain": "Download uncertain. Check your downloads.",
  "preparation-failed": "Couldn’t prepare the download. Try again.",
  busy: "Finishing another picture. Try again shortly.",
  artwork: "Some floor artwork is unavailable. Try again.",
  encoding: "Couldn’t create a PNG. Try again.",
  cancelled: "Picture cancelled. Check your current plan and access.",
};

// Canvas encoders cannot be aborted. A retiring workspace must not release
// this slot until its own callback settles, even if its replacement opens.
let encoding = false;

export async function requestFloorPicture(
  floor: Floor, texture: Sprite, current: () => boolean,
): Promise<PictureResult> {
  if (encoding) return "busy";
  encoding = true;
  let output: HTMLCanvasElement | undefined;
  try {
    if (!current()) return "cancelled";
    output = document.createElement("canvas");
    if (!paint(output, floor, texture)) return "artwork";
    if (!current()) return "cancelled";
    const image = output;
    const png = await new Promise<Blob | null>(resolve => image.toBlob(resolve, "image/png")).catch(() => null);
    if (!current()) return "cancelled";
    const context = image.getContext("2d");
    if (!png?.size || png.type !== "image/png" || !context || context.isContextLost?.()) return "encoding";
    return requestLocalDownload("floor-plan.png", () => png, current);
  } catch {
    return "artwork";
  } finally {
    encoding = false;
    if (output) output.width = 0;
  }
}
