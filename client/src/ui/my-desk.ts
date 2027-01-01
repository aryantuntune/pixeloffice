import type { DeskSession } from "../desk/session";
import { mountOfficeForeground } from "./game-foreground";
import { watchControlVisibility } from "./control-visibility";
import "./my-desk.css";

interface DeskOptions {
  parent: HTMLElement;
  foreground: HTMLDialogElement;
  isCurrent(): boolean;
  onOpenChange(open: boolean): void;
  load?: () => Promise<typeof import("../desk/view")>;
}

/** The welcome owns the arrangement. Each explicit open owns just one
 * foreground and one in-flight request for the optional artwork. */
export function createMyDesk({ parent, foreground, isCurrent, onOpenChange, load }: DeskOptions) {
  let session: DeskSession | undefined;
  let dispose: (() => void) | undefined;
  let destroyed = false;

  function close() {
    const release = dispose;
    dispose = undefined;
    release?.();
  }

  function open(opener: HTMLButtonElement, invitation: HTMLElement) {
    if (destroyed || dispose || !isCurrent() || parent.inert || !parent.contains(opener) ||
        !parent.contains(invitation) || !parent.contains(foreground) ||
        parent.querySelector("dialog[open], .compact-office :is(.minimap, .hud-sidebar):not(.collapsed)")) return;

    const view = mountOfficeForeground(parent, foreground, close, {
      panelClass: "desk-view", titleId: "my-desk-title", initialFocus: ".desk-return",
      opener, fallback: () => parent.querySelector(".hud-status-pill"),
    });
    const header = document.createElement("header");
    header.innerHTML = `
      <h2 id="my-desk-title">My desk</h2>
      <span>Changes last for this office session.</span>
      <button type="button" class="desk-arrange" aria-expanded="false" aria-controls="desk-tools" hidden>Arrange desk</button>
      <button type="button" class="desk-return">Return to office</button>`;
    const arrange = header.querySelector<HTMLButtonElement>(".desk-arrange")!;
    header.querySelector("button.desk-return")!.addEventListener("click", close);

    // Keep the actual Join/Leave, Meet and Dismiss controls current. A
    // marker returns them to the toolbar without copying their handlers.
    const marker = document.createComment("meeting invitation");
    invitation.before(marker);
    invitation.classList.replace("hud-invitation", "desk-invitation");
    const workspace = document.createElement("div");
    workspace.className = "desk-workspace";
    const notice = document.createElement("p");
    notice.setAttribute("role", "status");
    notice.textContent = "Opening your desk…";
    workspace.append(notice);
    view.panel.append(header, invitation, workspace);

    const onClose = () => { if (!foreground.open) close(); };
    let stopWatching: (() => void) | undefined;
    const release = () => {
      foreground.removeEventListener("close", onClose);
      stopWatching?.();
      invitation.classList.replace("desk-invitation", "hud-invitation");
      marker.replaceWith(invitation);
      view.destroy();
      onOpenChange(false);
    };
    dispose = release;
    foreground.addEventListener("close", onClose);
    onOpenChange(true);
    view.show(workspace);
    const current = () => dispose === release && isCurrent() && foreground.open && workspace.isConnected;
    const render = async () => {
      try {
        const module = await (load ? load() : import("../desk/view"));
        if (!current()) return;
        session ??= new module.DeskSession();
        const tools = module.mountDeskView(workspace, arrange, session);
        stopWatching = watchControlVisibility(foreground, undefined, tools);
      } catch {
        if (!current()) return;
        arrange.hidden = true;
        notice.textContent = "Your desk could not open. Return to the office and try again.";
        workspace.replaceChildren(notice);
      }
    };
    void render();
  }

  return {
    open, close,
    destroy() {
      destroyed = true;
      close();
      session = undefined;
    },
  };
}
