// The normal 104px-wide picture is up to 80px high, with a 12px
// inset and two more pixels above it while the pointer is over it.
export const roomyHeight = 94;

function headerPocket(header: HTMLElement, width: number, line: number) {
  // At larger type sizes the pending count can be the only visible line.
  const mode = header.dataset.ringing;
  const title = header.querySelector<HTMLElement>(
    mode === "cue" ? ".call-panel-header-left" :
    mode === "short" ? ".call-ringing-count.is-short" :
    mode === "count" ? ".call-ringing-count" : ".call-panel-title > span",
  );
  const buttons = header.querySelector<HTMLElement>(".call-panel-header-actions");
  if (!title || !buttons) return;
  // Measure the text itself. A longer "Ringing …" line can stretch the
  // title's flex box well beyond its last painted character.
  const text = document.createRange();
  text.selectNodeContents(title);
  // At the physical limit the title is hidden. The remaining empty
  // column can still hold the small self caption beside the fixed tools.
  const row = mode === "cue" ? title.getBoundingClientRect() : text.getBoundingClientRect();
  const tools = buttons.getBoundingClientRect();
  const region = header.getBoundingClientRect();
  const rtl = tools.left < row.left;
  const start = rtl ? tools.right + 4 : row.right;
  const end = rtl ? row.left : tools.left - 4;
  // Keep at least two pixels of backplate on each side of the text
  // and two more between the plate and its neighbours.
  const pad = Math.min(4, (end - start - width - 4) / 2);
  const anchor = mode === "cue" ? tools : row;
  if (pad < 2 || anchor.height < line) return;
  return {
    pad,
    left: (start + end - width) / 2 - pad - region.left,
    top: (anchor.top + anchor.bottom - line) / 2 - region.top,
  };
}

/** Reuse the one passive name. The picture, title, controls and grid never
 * contribute any new intrinsic size, including at the controls-only edge. */
export function fitSelfPreview(dock: HTMLElement) {
  const tile = dock.querySelector<HTMLElement>(".call-tile-self");
  const header = dock.querySelector<HTMLElement>(".call-panel-header");
  const picture = tile?.parentElement;
  const caption = tile?.querySelector<HTMLElement>(".call-tile-name") ??
    header?.querySelector<HTMLElement>(".call-tile-name");
  if (!tile || !picture || !header || !caption) return;
  const height = picture.getBoundingClientRect().height;
  const compact = !tile.hidden && height < roomyHeight && header.getClientRects().length &&
    picture.getClientRects().length &&
    picture.matches(".is-1on1:not(.is-audio)") && !tile.closest(".is-theater") &&
    !tile.querySelector(".call-video-fallback:not([hidden])");
  if (compact) {
    const style = getComputedStyle(caption);
    // Computed border-box dimensions are fractional and exclude hover scale.
    const line = parseFloat(style.height) - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    const labelWidth = parseFloat(style.width) - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const fit = height < line + 8 ? "line" : "short";
    const pocket = height < line && headerPocket(header, labelWidth, line);
    tile.style.setProperty("--preview-line", line + "px");
    if (tile.dataset.previewFit !== fit) tile.dataset.previewFit = fit;
    if (pocket) {
      if (caption.parentElement !== header) {
        // Preserve the self picture's name in the accessibility tree.
        if (!tile.hasAttribute("aria-label")) {
          caption.id = "call-self-caption";
          tile.setAttribute("aria-owns", caption.id);
        }
        header.append(caption);
      }
      caption.style.setProperty("--caption-pad", pocket.pad + "px");
      caption.style.left = pocket.left + "px";
      caption.style.top = pocket.top + "px";
      return;
    }
  } else if (tile.dataset.previewFit) {
    delete tile.dataset.previewFit;
    tile.style.removeProperty("--preview-line");
  }
  if (caption.parentElement === header) {
    caption.style.removeProperty("--caption-pad");
    caption.style.removeProperty("left");
    caption.style.removeProperty("top");
    if (caption.id === "call-self-caption") {
      caption.removeAttribute("id");
      tile.removeAttribute("aria-owns");
    }
    tile.append(caption);
  }
}
