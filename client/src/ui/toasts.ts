// ---------------------------------------------------------------------------
// Top-center stacked toast notifications. Pure presentation: a caller pushes a
// message + kind, we slide it in, auto-dismiss after 6s, and cap the stack at 4.
// ---------------------------------------------------------------------------

import type { MeetingEndedPayload, ToastPayload } from "@pixeloffice/shared";
import { eventDisplay } from "./event-display";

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

  constructor(parent: HTMLElement) {
    this.container = document.createElement("div");
    this.container.className = "toast-stack";
    parent.appendChild(this.container);
  }

  // Only the invitation notice is superseded. Calendar connection and
  // other notifications may share the same visual kind and stay visible.
  clearInvitation(): void {
    this.container.querySelector(".toast-invitation")?.remove();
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
    // Enforce the stack cap by evicting the oldest before adding.
    while (this.container.children.length >= MAX_STACK) {
      this.container.firstElementChild?.remove();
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
    this.container.appendChild(el);

    // Trigger slide-in on the next frame.
    requestAnimationFrame(() => el.classList.add("toast-in"));

    const dismiss = () => {
      el.classList.remove("toast-in");
      el.classList.add("toast-out");
      window.setTimeout(() => el.remove(), 250);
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
      el.remove();
    };
  }
}
