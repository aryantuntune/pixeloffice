// ---------------------------------------------------------------------------
// Top-center stacked toast notifications. Pure presentation: a caller pushes a
// message + kind, we slide it in, auto-dismiss after 6s, and cap the stack at 4.
// ---------------------------------------------------------------------------

import type { MeetingEndedPayload, ToastPayload } from "@pixeloffice/shared";
import { eventDisplay } from "./event-display";
import { beforeToolUpdate, scrollUpdates } from "./compact-tools";

const AUTO_DISMISS_MS = 6000;
const MAX_STACK = 4;

type ToastKind = ToastPayload["kind"];

const KIND_ACCENT: Record<ToastKind, string> = {
  info: "#2e6fd8",
  event: "#e8a13c",
  meeting: "#e5544b",
  broadcast: "#8e44ad",
};

const KIND_ICON: Record<Exclude<ToastKind, "event">, string> = {
  info: "•",
  meeting: "📅",
  broadcast: "📣",
};

function toastIcon(kind: ToastKind, message: string, type?: ToastPayload["eventType"]) {
  const icon = document.createElement("span");
  icon.className = "toast-icon";
  if (kind !== "event") {
    icon.textContent = KIND_ICON[kind];
    return icon;
  }

  // Older servers may already decorate the message. Never trim a user's title.
  const display = eventDisplay(type);
  if (!display) return;
  const glyph = document.createElement("span");
  glyph.setAttribute("aria-hidden", "true");
  glyph.textContent = display.icon;
  icon.append(glyph);
  // The type always comes from the payload. Avoid repeating a full label
  // already in the copy, without mistaking e.g. "Tea Breakfast" for "Tea Break".
  if (new RegExp("\\b" + display.label + "\\b", "i").test(message)) {
    icon.setAttribute("aria-hidden", "true");
  } else {
    icon.setAttribute("role", "img");
    icon.setAttribute("aria-label", display.label);
  }
  return icon;
}

export class Toasts {
  private container: HTMLElement;
  private list = document.createElement("div");
  private latest = document.createElement("button");
  private reading = false;
  private resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.fit());

  constructor(parent: HTMLElement) {
    this.container = document.createElement("div");
    this.container.className = "toast-stack";
    this.list.className = "toast-list";
    this.list.setAttribute("role", "region");
    this.list.setAttribute("aria-label", "Office updates");
    this.list.onkeydown = this.latest.onkeydown = scrollUpdates;
    this.list.onscroll = () => {
      const { scrollTop, clientHeight, scrollHeight } = this.list;
      if (!clientHeight || this.container.closest(".office-tools")) return;
      const start = this.latestTop();
      // A tall notice's automatic first line and its end are both live.
      this.reading = Math.abs(scrollTop - start) > 1 && scrollTop < scrollHeight - clientHeight - 1;
      if (scrollTop >= start - 1) this.hideLatest();
      else this.latest.hidden = false;
    };
    this.latest.type = "button";
    this.latest.className = "toast-latest";
    this.latest.textContent = "Latest ↓";
    this.latest.setAttribute("aria-label", "Show latest office update");
    this.latest.hidden = true;
    this.latest.onclick = () => {
      this.reading = false;
      this.fit();
    };
    parent.appendChild(this.container);
  }

  // Align a long update at its beginning instead of showing only its last line.
  private latestTop(): number {
    const last = this.list.lastElementChild as HTMLElement | null;
    return Math.max(0, this.list.scrollHeight - Math.max(this.list.clientHeight, last?.offsetHeight ?? 0));
  }

  private hideLatest(): void {
    if (document.activeElement === this.latest) this.list.focus({ preventScroll: true });
    this.latest.hidden = true;
  }

  private fit(): void {
    // In Office tools the dialog body owns scrolling, including the cards below.
    const list = this.list;
    if (!list.clientHeight || this.container.closest(".office-tools")) {
      this.reading = false;
      this.hideLatest();
      list.removeAttribute("tabindex");
      return;
    }
    if (list.scrollTop >= list.scrollHeight - list.clientHeight - 1) this.reading = false;
    if (!this.reading) {
      this.hideLatest();
      list.scrollTop = this.latestTop();
    }
    // Changing to -1 keeps focus if the older entries expire under a reader.
    list.tabIndex = list.scrollHeight > list.clientHeight ? 0 : -1;
  }

  private remove(el: HTMLElement): void {
    if (el.parentElement !== this.list) return;
    const restore = beforeToolUpdate(this.container, false);
    el.remove();
    if (this.list.childElementCount) this.fit();
    else {
      if (this.container.contains(document.activeElement)) {
        this.container.parentElement?.querySelector<HTMLElement>(".hud-toggle-btn")?.focus({ preventScroll: true });
      }
      this.resize?.disconnect();
      this.reading = false;
      this.hideLatest();
      this.container.replaceChildren();
    }
    restore?.();
  }

  // Only the invitation notice is superseded. Calendar connection and
  // other notifications may share the same visual kind and stay visible.
  clearInvitation(): void {
    const invitation = this.list.querySelector<HTMLElement>(".toast-invitation");
    if (invitation) this.remove(invitation);
  }

  showInvitation(message: string): void {
    this.clearInvitation();
    this.append(message, "meeting", { invitation: true });
  }

  withdrawInvitation({ unconfirmed }: MeetingEndedPayload): void {
    this.showInvitation(unconfirmed
      ? "Calendar unavailable. We can’t confirm this meeting."
      : "Your meeting has ended.");
  }

  show(message: string, kind: ToastKind = "info", eventType?: ToastPayload["eventType"]): () => void {
    return this.append(message, kind, { eventType });
  }

  private append(message: string, kind: ToastKind,
    { invitation, eventType }: { invitation?: boolean; eventType?: ToastPayload["eventType"] }): () => void {
    const restore = beforeToolUpdate(this.container, true);
    if (!this.list.childElementCount) {
      this.container.append(this.list, this.latest);
      this.resize?.observe(this.list);
    }
    // Enforce the stack cap by evicting the oldest before adding.
    while (this.list.childElementCount >= MAX_STACK) {
      this.list.firstElementChild?.remove();
    }

    const el = document.createElement("div");
    el.className = "toast";
    el.style.setProperty("--toast-accent", KIND_ACCENT[kind]);

    const icon = toastIcon(kind, message, eventType);

    const text = document.createElement("span");
    text.className = "toast-text";
    text.textContent = message;

    if (icon) el.appendChild(icon);
    el.appendChild(text);
    this.list.appendChild(el);
    if (this.reading) this.latest.hidden = false;
    this.fit();
    restore?.();

    // Trigger slide-in on the next frame.
    requestAnimationFrame(() => el.classList.add("toast-in"));

    const dismiss = () => {
      el.classList.remove("toast-in");
      el.classList.add("toast-out");
      window.setTimeout(() => this.remove(el), 250);
    };
    const timer = window.setTimeout(dismiss, AUTO_DISMISS_MS);
    el.addEventListener("click", () => {
      window.clearTimeout(timer);
      dismiss();
    });
    if (invitation) el.classList.add("toast-invitation");
    // Retire this exact notice immediately when its owner is resolved.
    return () => {
      window.clearTimeout(timer);
      this.remove(el);
    };
  }
}
