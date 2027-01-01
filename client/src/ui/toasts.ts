// ---------------------------------------------------------------------------
// Top-center stacked toast notifications. Pure presentation: a caller pushes a
// message + kind, we slide it in, auto-dismiss after 6s, and cap the stack at 4.
// ---------------------------------------------------------------------------

import { EMOTES, type Emote, type MeetingEndedPayload, type SocialEventType, type ToastPayload } from "@pixeloffice/shared";
import type { NoticeSymbol, OfficeSymbol } from "../game/office-symbols";
import { officeIcon } from "./emote-icon";
import { eventDisplay } from "./event-display";
import { beforeToolUpdate, scrollUpdates } from "./compact-tools";
import { mountPeerNotice } from "./peer-chat-notice";
import { measureControlReveal } from "./control-visibility";

const AUTO_DISMISS_MS = 6000;
const MAX_STACK = 4;

type ToastKind = ToastPayload["kind"];
type OfficeUpdate = NonNullable<ToastPayload["purpose"]> | "arrival" | "calendar-connected" | "profile-save";

const KIND_ACCENT: Record<ToastKind, string> = {
  info: "#2e6fd8",
  event: "#e8a13c",
  meeting: "#e5544b",
  broadcast: "#8e44ad",
};

const EVENT_ICON: Record<SocialEventType, OfficeSymbol | NoticeSymbol> = {
  COFFEE_BREAK: "COFFEE",
  TEA_BREAK: "TEAPOT",
  TEAM_GATHERING: "GATHERING",
  TOWN_HALL: "ANNOUNCEMENT",
};

function toastIcon(kind: ToastKind, message: string, type?: SocialEventType, reaction?: Emote) {
  const icon = document.createElement("span");
  icon.className = "toast-icon";
  if (kind !== "event") {
    icon.setAttribute("aria-hidden", "true");
    if (kind === "meeting") icon.append(officeIcon("CALENDAR"));
    else if (kind === "broadcast") icon.append(officeIcon("ANNOUNCEMENT"));
    else if (reaction && EMOTES.includes(reaction)) icon.append(officeIcon(reaction));
    else icon.textContent = "•";
    return icon;
  }

  // Older servers may already decorate the message. Never trim a user's title.
  const display = eventDisplay(type);
  if (!display || !type) return;
  icon.append(officeIcon(EVENT_ICON[type]));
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
  private status = document.createElement("span");
  private spoken?: HTMLElement;
  private pendingResult?: HTMLElement;
  private notices = new Map<HTMLElement, {
    update?: OfficeUpdate; eventId?: string; peer: boolean; fading: boolean; cancel(): void;
  }>();
  private reading = false;
  private alignment?: { top: number; frame: number };
  private resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.fit());

  constructor(parent: HTMLElement, private readonly peerFocus: (active: boolean) => void = () => {}) {
    this.container = document.createElement("div");
    this.container.className = "toast-stack";
    this.list.className = "toast-list";
    this.list.setAttribute("role", "region");
    this.list.setAttribute("aria-label", "Office updates");
    this.list.onkeydown = this.latest.onkeydown = scrollUpdates;
    this.list.addEventListener("focusin", () => this.revealPeerControl());
    this.list.onscroll = () => {
      const aligned = this.alignment?.top;
      this.clearAlignment();
      if (!this.list.clientHeight || this.container.closest(".office-tools")) return;
      // The viewport can shrink between our scrollTop write and its scroll event.
      // A matching offset can still be following the old bottom. Refit it once.
      if (aligned !== undefined && Math.abs(this.list.scrollTop - aligned) <= 1) this.fit();
      else this.readPosition();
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
    // A single, pre-mounted polite region. The visible stack may be folded
    // into Office tools, reflowed or scrolled without replaying a message.
    this.status.className = "toast-status";
    this.status.setAttribute("role", "status");
    this.status.setAttribute("aria-atomic", "true");
    parent.append(this.container, this.status);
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

  private clearAlignment(): void {
    if (this.alignment) cancelAnimationFrame(this.alignment.frame);
    this.alignment = undefined;
  }

  private readPosition(): void {
    const { scrollTop, clientHeight, scrollHeight } = this.list;
    const start = this.latestTop();
    // A tall notice's automatic first line and its end are both live.
    this.reading = Math.abs(scrollTop - start) > 1 && scrollTop < scrollHeight - clientHeight - 1;
    if (scrollTop >= start - 1) this.hideLatest();
    else this.latest.hidden = false;
  }

  private revealPeerControl(): boolean {
    const button = document.activeElement;
    if (!button?.matches(".toast-copy") || !this.list.contains(button) || this.container.closest(".office-tools")) return false;
    const reveal = measureControlReveal(this.list, button);
    if (reveal?.offset) this.list.scrollTop += reveal.offset;
    this.readPosition();
    return true;
  }

  private fit(): void {
    // In Office tools the dialog body owns scrolling, including the cards below.
    const list = this.list;
    if (!list.clientHeight || this.container.closest(".office-tools")) {
      this.clearAlignment();
      this.reading = false;
      this.hideLatest();
      list.removeAttribute("tabindex");
      return;
    }
    // A different position may have arrived before the browser delivered scroll.
    if (this.alignment && Math.abs(list.scrollTop - this.alignment.top) > 1) {
      this.clearAlignment();
      this.readPosition();
    }
    if (list.scrollTop >= list.scrollHeight - list.clientHeight - 1) this.reading = false;
    if (!this.revealPeerControl() && !this.reading) {
      this.hideLatest();
      const before = list.scrollTop;
      const target = this.latestTop();
      if (before !== target) list.scrollTop = target;
      if (list.scrollTop !== before) {
        // Record the actual clamped offset. Expire it if no scroll event follows.
        this.clearAlignment();
        this.alignment = {
          top: list.scrollTop,
          frame: requestAnimationFrame(() => { this.alignment = undefined; }),
        };
      }
    }
    // Changing to -1 keeps focus if the older entries expire under a reader.
    list.tabIndex = list.scrollHeight > list.clientHeight ? 0 : -1;
  }

  private release(el: HTMLElement): void {
    const notice = this.notices.get(el);
    if (!notice) return;
    const focused = el.contains(document.activeElement);
    notice.cancel();
    this.notices.delete(el);
    el.remove();
    if (focused && document.activeElement === document.body) {
      const tools = this.container.closest(".office-tools[open]");
      const target = tools ? tools.querySelector<HTMLElement>(".office-tools-close")
        : this.list.childElementCount ? this.list
        : this.container.parentElement?.querySelector<HTMLElement>(".hud-toggle-btn");
      target?.focus({ preventScroll: true });
    }
    if (notice.update === "announcement" && ![...this.notices.values()].some(n => n.update === "announcement")) {
      this.container.classList.remove("has-announcement");
    }
    if (notice.peer && ![...this.notices.values()].some(n => n.peer)) {
      this.container.classList.remove("has-peer");
    }
  }

  private remove(el: HTMLElement): void {
    if (!this.notices.has(el)) return;
    const restore = beforeToolUpdate(this.container, false);
    this.release(el);
    if (this.list.childElementCount) this.fit();
    else {
      if (this.container.contains(document.activeElement)) {
        this.container.parentElement?.querySelector<HTMLElement>(".hud-toggle-btn")?.focus({ preventScroll: true });
      }
      this.resize?.disconnect();
      this.clearAlignment();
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

  showReaction(message: string, reaction: Emote): () => void {
    return this.append(message, "info", { reaction });
  }

  showPeerChat(name: string, text: string): () => void {
    return this.append(`${name}: ${text}`, "info", { peer: { name, text } });
  }

  receive({ message, kind, eventType, purpose, eventId }: ToastPayload): void {
    if (purpose === "announcement" && kind === "broadcast") {
      this.append(message, kind, { update: purpose });
    } else if (purpose === "action-result" && kind === "info") {
      this.append(message, kind, { update: purpose, eventId });
    } else {
      this.show(message, kind, eventType);
    }
  }

  /** The calendar widget owns this exact confirmation until it disconnects. */
  showCalendarConnected(): () => void {
    return this.append("Google Calendar connected", "meeting", { update: "calendar-connected" });
  }

  /** Only explicit profile feedback participates in the polite status region. */
  showProfileStatus(message: string): () => void {
    return this.append(message, "info", { update: "profile-save" });
  }

  showArrival(name: string): void {
    // The roster still updates. Don't push a current result or announcement out of
    // view, queue arrivals for later, or restart the six-second clock.
    for (const notice of this.notices.values()) {
      if (notice.update && notice.update !== "arrival" && !notice.fading) return;
    }
    this.append(`${name} joined the office.`, "info", { update: "arrival" });
  }

  /** Clear one event on confirmation or expiry, or all local results on a new map. */
  clearActionResults(eventId?: string): void {
    for (const [el, notice] of this.notices) {
      if (notice.update === "action-result" && (eventId === undefined || eventId === notice.eventId)) this.remove(el);
    }
  }

  clearOfficeUpdates(): void {
    for (const [el, notice] of this.notices) {
      if (notice.update || notice.peer) this.remove(el);
    }
  }

  private append(message: string, kind: ToastKind,
    { invitation, eventType, update, eventId, reaction, peer }: {
      invitation?: boolean; eventType?: ToastPayload["eventType"]; update?: OfficeUpdate; eventId?: string;
      reaction?: Emote; peer?: { name: string; text: string };
    }): () => void {
    const restore = beforeToolUpdate(this.container, true);
    // Replace only the previous result of this action. Keep the list mounted
    // so replacing its last item doesn't bounce keyboard focus.
    if (eventId || update === "profile-save") {
      for (const [el, notice] of this.notices) {
        if (eventId ? notice.eventId === eventId : notice.update === "profile-save") this.release(el);
      }
    }
    if (!this.list.parentElement) {
      this.container.append(this.list, this.latest);
      this.resize?.observe(this.list);
    }
    // Reuse a fading slot, then the oldest ordinary slot. If every slot
    // holds an announcement, the next non-arrival replaces the oldest.
    if (this.notices.size >= MAX_STACK) {
      const entries = [...this.notices];
      const [oldest] = entries.find(([, n]) => n.fading)
        ?? entries.find(([, n]) => n.update !== "announcement")
        ?? entries[0];
      this.release(oldest);
    }

    const el = document.createElement("div");
    el.className = "toast";
    el.style.setProperty("--toast-accent", KIND_ACCENT[kind]);

    const icon = toastIcon(kind, message, eventType, reaction);

    const text = document.createElement("span");
    text.className = "toast-text";
    text.textContent = message;

    if (icon) el.appendChild(icon);
    el.appendChild(text);
    if (invitation) el.classList.add("toast-invitation");
    const remove = () => this.remove(el);
    let controls: ReturnType<typeof mountPeerNotice> | undefined;
    const cancel = () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      controls?.destroy();
      controls = undefined;
      el.onclick = null;
      if (this.pendingResult === el) this.pendingResult = undefined;
      if (this.spoken === el) {
        this.spoken = undefined;
        this.status.textContent = "";
      }
    };
    const notice = { update, eventId, peer: !!peer, fading: false, cancel };
    this.notices.set(el, notice);
    if (update === "announcement") this.container.classList.add("has-announcement");
    if (peer) this.container.classList.add("has-peer");
    // Only the latest result in a frame can speak. Keep the usual visible
    // timer and let a later deliberate retry announce even identical words.
    const result = update === "action-result" || update === "calendar-connected" || update === "profile-save";
    if (result) this.pendingResult = el;
    const frame = requestAnimationFrame(() => {
      if (notice.fading || !this.notices.has(el)) return;
      el.classList.add("toast-in");
      const pending = this.pendingResult === el;
      if (pending) this.pendingResult = undefined;
      if ((update === "announcement" || pending) && el.isConnected) {
        this.spoken = el;
        this.status.textContent = update === "announcement" ? `Office announcement. ${message}` : message;
      }
    });
    const created = performance.now();
    const limit = created + 2 * AUTO_DISMISS_MS;
    let deadline = created + AUTO_DISMISS_MS;
    const dismiss = () => {
      if (notice.fading || !this.notices.has(el)) return;
      const remaining = peer ? limit - performance.now() : 250;
      if (remaining <= 0) return remove();
      notice.fading = true;
      cancel();
      if (peer) el.inert = true;
      el.classList.remove("toast-in");
      el.classList.add("toast-out");
      timer = window.setTimeout(remove, Math.min(250, remaining));
    };
    const expire = () => {
      const now = performance.now();
      if (controls && deadline < limit && now < limit && controls.engaged()) {
        deadline = limit;
        timer = window.setTimeout(remove, limit - now);
      } else if (controls && now >= limit) remove();
      else dismiss();
    };
    let timer = window.setTimeout(peer ? expire : dismiss, AUTO_DISMISS_MS);
    if (peer) {
      controls = mountPeerNotice(el, text, peer.name, peer.text, {
        current: () => this.notices.get(el) === notice && !notice.fading && el.isConnected && performance.now() < deadline,
        dismiss,
        focus: this.peerFocus,
        result: message => {
          this.spoken = el;
          this.status.textContent = message;
          this.revealPeerControl();
        },
      });
    } else el.onclick = dismiss;
    this.list.appendChild(el);
    if (this.reading) this.latest.hidden = false;
    this.fit();
    restore?.();
    return remove;
  }
}
