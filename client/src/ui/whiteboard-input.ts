import type { BoardNotice } from "../whiteboard-session";
import type { BoardFiles } from "./whiteboard-files";

// 0.18 handles files, SVG and mixed HTML before calling onPaste. Even with
// the image tool off it can open a scene embedded in a dropped PNG. Refuse
// those inputs before the SDK reads a file or inserts just the text part.
function unsupportedTransfer(data: DataTransfer | null): BoardNotice | undefined {
  if (!data) return;
  const types = Array.from(data.types);
  if (types.some(type => type.startsWith("image/")) ||
      Array.from(data.files).some(file => file.type.startsWith("image/")) ||
      /<(?:img|svg|picture)\b/i.test(data.getData("text/html")) ||
      /^\s*(?:<svg\b|data:image\/)/i.test(data.getData("text/plain"))) return "image";
  if (data.files.length || types.includes("Files")) return "import";
}

export function guardBoardInput(host: HTMLElement, refuse: (notice: BoardNotice) => void, files: BoardFiles) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  function block(event: Event) {
    event.preventDefault();
    event.stopPropagation();
  }

  // 0.18's context Paste bypasses the browser paste event. Its Tab trap
  // counts hidden buttons, and React reuses menu rows for other actions.
  const paste = '.excalidraw .context-menu > li[data-testid="paste"]';
  let disabled: HTMLButtonElement | null = null;
  function syncMenu() {
    const button = host.querySelector<HTMLButtonElement>(paste + " > button");
    if (button === disabled) return;
    if (disabled) disabled.disabled = false;
    disabled = button && !button.disabled ? button : null;
    if (disabled) disabled.disabled = true;
  }
  const menu = new MutationObserver(syncMenu);
  menu.observe(host, { subtree: true, childList: true, attributeFilter: ["data-testid"] });
  syncMenu();
  // The SDK handles activation on the surrounding list item.
  host.addEventListener("click", event => {
    if (event.target instanceof Element && event.target.closest(paste)) block(event);
  }, options);

  function transfer(event: ClipboardEvent | DragEvent) {
    if (host.closest("[inert]")) return;
    const data = "dataTransfer" in event ? event.dataTransfer : event.clipboardData;
    const notice = unsupportedTransfer(data);
    if (!notice) return;
    block(event);
    if (event.type === "drop" && notice === "import" && data?.files.length === 1) files.drop(data.files[0]);
    else refuse(notice);
  }
  host.addEventListener("paste", transfer, options);
  host.addEventListener("drop", transfer, options);
  host.addEventListener("keydown", event => {
    if (host.closest("[inert]") || event.isComposing || event.altKey || event.shiftKey ||
        (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest("input, textarea")))) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() !== "o") return;
      block(event);
      if (!event.repeat) files.open();
    } else if (event.key === "9") {
      block(event);
      refuse("image");
    }
  }, options);
  return () => {
    controller.abort();
    menu.disconnect();
    if (disabled) disabled.disabled = false;
    disabled = null;
  };
}
