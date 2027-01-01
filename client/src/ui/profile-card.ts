// ---------------------------------------------------------------------------
// Profile card. A small, dismissable card that shows a single player's identity
// and live presence: avatar color swatch, name (+"·bot" for NPCs), department
// chip, presence dot + label + source ("In Meeting · calendar"), current area,
// and a "Wave to this floor" button that sends the WAVE emote FROM YOU (your own emote —
// kept enabled even when viewing an NPC, since waving is your action).
//
// The card reads the latest visible roster entry on every store update.
// ---------------------------------------------------------------------------

import {
  AVATAR_IDS,
  PRESENCE_META,
  type AvatarId,
  type PresenceSource,
  type RtcCallKind,
} from "@pixeloffice/shared";
import type { Store } from "./state";
import type { CallSnapshot, IncomingWatch } from "../rtc/call-session";
import { preventHeldReaction } from "./emote-bar";
import { emoteIcon } from "./emote-icon";
import { areaNameFor } from "../floor-display";

// Avatar swatch colors — mirror the in-game palette order (AVATAR_IDS) so the
// card's color swatch reads the same as the avatar on the map. These are gem
// tints matching the avatar id names; purely cosmetic + display-only.
const AVATAR_COLORS: Record<AvatarId, string> = {
  ruby: "#e5544b",
  sapphire: "#2e6fd8",
  emerald: "#3ecf6e",
  amber: "#e8a13c",
  violet: "#8a63e8",
  slate: "#7a8694",
};

function avatarColor(id: AvatarId): string {
  return AVATAR_COLORS[id] ?? AVATAR_COLORS[AVATAR_IDS[0]];
}

/** Human-friendly source label ("calendar", "manual", …) for transparency. */
const SOURCE_LABEL: Record<PresenceSource, string> = {
  MANUAL: "manual",
  CALENDAR: "calendar",
  EVENT: "event",
  AUTO: "auto",
  SYSTEM: "system",
};

export interface ProfileCardCallbacks {
  /** Send the WAVE emote from the local user (always YOUR avatar). */
  onWave(): void;
  onCall?(sessionId: string, kind: RtcCallKind, shown: CallSnapshot): boolean;
  onOpenChange?(open: boolean): void;
  callSnapshot?(): CallSnapshot;
  watchIncoming?(sessionId: string, changed: () => void): IncomingWatch;
  isNpcHidden(): boolean;
}

export interface ProfileCardHandle {
  open(sessionId: string): void;
  render(): void;
  close(): void;
  destroy(): void;
}

let nextReasonId = 0;

function areaPin(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.classList.add("profile-area-icon");
  icon.setAttribute("viewBox", "0 0 16 16");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");
  const pin = icon.appendChild(document.createElementNS(ns, "path"));
  pin.setAttribute("fill", "currentColor");
  pin.setAttribute("fill-rule", "evenodd");
  pin.setAttribute("d", "M5 1h6v1h2v2h1v5h-1v2h-2v2H9v2H7v-2H5v-2H3V9H2V4h1V2h2zM6 4v4h4V4z");
  return icon;
}

export function mountProfileCard(parent: HTMLElement, store: Store, cb: ProfileCardCallbacks): ProfileCardHandle {
  const card = document.createElement("div");
  card.className = "profile-card";
  card.hidden = true;
  parent.appendChild(card);

  function node<K extends keyof HTMLElementTagNameMap>(tag: K, classes: string, parent: HTMLElement) {
    const item = document.createElement(tag);
    item.className = classes;
    parent.appendChild(item);
    return item;
  }
  function text(element: HTMLElement, value: string) {
    if (element.textContent !== value) element.textContent = value;
  }

  // Retain focus and button identity across updates. Keep only the selected ID,
  // never a frozen copy of someone's position or a detached roster row.
  let selected: string | null = null;
  let returnTo: { origin: HTMLElement | null; prior: HTMLElement | null; player: ReturnType<typeof visiblePlayer> } | undefined;
  const head = node("div", "profile-head", card);
  const swatch = node("span", "profile-swatch", head);
  const nameWrap = node("div", "profile-name-wrap", head);
  const name = node("div", "profile-name", nameWrap);
  name.tabIndex = -1;
  const bot = node("span", "profile-bot", nameWrap);
  bot.textContent = "· bot";
  const closeBtn = node("button", "profile-close", head);
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close profile");
  closeBtn.textContent = "✕";
  closeBtn.onclick = () => close();
  const chip = node("span", "dept-chip", node("div", "profile-row", card));
  const presence = node("div", "profile-row profile-presence", card);
  const dot = node("span", "presence-dot", presence);
  const label = node("span", "profile-presence-label", presence);
  const area = node("div", "profile-row profile-area", card);
  area.append(areaPin());
  const room = node("span", "profile-area-name", area);
  const hint = node("div", "profile-incoming", card);
  hint.setAttribute("role", "status");
  hint.tabIndex = -1;
  hint.hidden = true;
  const calls = node("div", "profile-call-btns", card);
  const reason = node("div", "profile-call-reason", card);
  reason.id = "profile-call-reason-" + ++nextReasonId;
  hint.id = reason.id + "-incoming";
  reason.setAttribute("role", "status");
  reason.tabIndex = -1;
  reason.hidden = true;

  const owner = parent.classList.contains("call-surfaces") ? parent : card;
  const hud = parent.closest<HTMLElement>("#hud-root") ?? parent;
  let destroyed = false;
  let incoming: IncomingWatch | undefined;
  type Choice = { id: string; shown: CallSnapshot; status: string; kinds: IncomingWatch["kinds"] };
  let rendered: Choice | undefined;
  name.setAttribute("role", "heading");
  name.setAttribute("aria-level", "2");

  function visiblePlayer(id: string) {
    const player = store.get().players.get(id);
    if (!player || (player.isNpc && cb.isNpcHidden())) return;
    const floorId = store.self()?.floorId ?? store.get().floor?.id;
    if (floorId && player.floorId && player.floorId !== floorId) return;
    return player;
  }

  function action(view: Choice, kind: RtcCallKind, label: string) {
    const btn = node("button", "profile-wave-btn profile-call-btn", calls);
    btn.type = "button";
    btn.disabled = !reason.hidden;
    if (btn.disabled) btn.setAttribute("aria-describedby", reason.id);
    else if (view.kinds) btn.setAttribute("aria-describedby", hint.id);
    text(btn, label);
    btn.onclick = () => {
      const { id, shown } = view;
      if (btn.disabled || rendered !== view || !btn.isConnected || calls.hidden || selected !== id ||
          shown !== cb.callSnapshot?.() || !shown.available || shown.waiting) return;
      const target = visiblePlayer(id);
      if (!target || target.isNpc || store.get().selfId === id) return;
      // An invitation can change to pending, admitted or available again while
      // this card is open. Only a successful idle start dismisses it.
      if (cb.onCall?.(id, kind, shown) && !shown.current) close();
    };
  }

  function choices(id: string, hidden: boolean) {
    const shown = cb.callSnapshot?.();
    const hadFocus = calls.contains(document.activeElement) ||
      document.activeElement === reason || document.activeElement === hint;
    calls.hidden = hidden || !shown || !cb.onCall;
    if (!shown || calls.hidden) {
      clearCalls();
      if (hadFocus) name.focus();
      return;
    }
    if (rendered?.id !== id) {
      incoming?.destroy();
      incoming = cb.watchIncoming?.(id, render);
    }
    const current = shown.current;
    const kinds = !current && shown.available && !shown.waiting ? incoming?.kinds : undefined;
    if (rendered?.id === id && rendered.shown === shown && rendered.kinds === kinds) return;
    const status = current?.participants.some(p => p.sessionId === id) ? "Already in this call" :
      current?.pending.some(p => p.sessionId === id) ? "Invitation pending" : "";
    const previous = rendered?.shown.current;
    // Preserve focus across display name edits and unrelated requests. A new
    // listener or seat must never inherit an Enter press from the old group.
    const sameListeners = previous?.participants === current?.participants ||
      (previous && current && previous.participants.length === current.participants.length &&
        previous.participants.every((p, i) => {
          const next = current.participants[i];
          return p.sessionId === next.sessionId && p.membership === next.membership;
        }));
    if (rendered?.id === id && rendered.kinds === kinds && rendered.status === status &&
        rendered.shown.available === shown.available &&
        rendered.shown.waiting === shown.waiting && sameListeners && previous?.callId === current?.callId &&
        previous?.membership === current?.membership && previous?.kind === current?.kind) {
      rendered.shown = shown;
      return;
    }
    const view = rendered = { id, shown, status, kinds };
    hint.hidden = !kinds;
    const media = kinds === "both" ? "voice and video calls" : kinds === "audio" ? "voice call" : "video call";
    text(hint, kinds ? "Incoming " + media + ". Answer in the call panel." : "");
    const message = status ? "" : !shown.available ? "This session doesn’t support calls."
      : shown.waiting ? "Waiting for the office to confirm your request." : "";
    reason.hidden = !message;
    text(reason, message);
    calls.replaceChildren();
    // Follow an active invitation from request to result, but leave focus
    // alone if the person has moved on to another control in the meantime.
    let neutral: HTMLElement = current && shown.waiting && message ? reason : name;
    if (status) {
      neutral = node("div", "profile-call-status", calls);
      neutral.setAttribute("role", "status");
      neutral.tabIndex = -1;
      text(neutral, status);
    } else if (current) {
      action(view, current.kind, current.kind === "audio" ? "Invite to voice call" : "Invite to video call");
    } else {
      if (kinds) neutral = hint;
      action(view, "audio", kinds ? "Start separate voice call" : "Voice");
      action(view, "video", kinds ? "Start separate video call" : "Video");
    }
    if (hadFocus && (document.activeElement === document.body ||
        document.activeElement === reason || document.activeElement === hint)) neutral.focus();
  }
  const wave = node("button", "profile-wave-btn", card);
  wave.type = "button";
  wave.append(emoteIcon("WAVE"), "Wave to this floor");
  wave.onkeydown = preventHeldReaction;
  wave.onclick = () => {
    if (destroyed || !selected || !wave.isConnected || wave.closest("[hidden], [inert], .hud-hidden")) return;
    if (visiblePlayer(selected)) cb.onWave();
    close();
  };

  function clearCalls(): void {
    if (!rendered) return;
    rendered = undefined;
    incoming?.destroy();
    incoming = undefined;
    hint.hidden = true;
    text(hint, "");
    calls.replaceChildren();
    reason.hidden = true;
    text(reason, "");
  }

  function canFocus(el: HTMLElement | null): el is HTMLElement {
    if (!el?.isConnected || !hud.contains(el) || el.matches(":disabled") || el.closest("[hidden], [inert]")) return false;
    if (el.closest(".compact-office .hud-sidebar.collapsed")) return false;
    if (el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return false;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (!document.elementFromPoint) return true;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 &&
      el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  }

  // Holding Enter on Wave can continue on the button that regains focus.
  // Guard only that return target and only while it keeps focus.
  let waveReturn: HTMLElement | undefined;
  function clearWaveReturn(): void {
    waveReturn?.removeEventListener("keydown", preventHeldReaction);
    waveReturn?.removeEventListener("blur", clearWaveReturn);
    waveReturn = undefined;
  }

  // Explicit dismissal ends the whole interaction. A roster or floor change
  // retires only the card: Mute and the incoming choices can still be live.
  function close(restoreFrom: HTMLElement | null = owner): void {
    if (!selected) return;
    const fromWave = document.activeElement === wave;
    const focused = restoreFrom && (restoreFrom.contains(document.activeElement) || document.activeElement === document.body);
    const origin = returnTo?.player === visiblePlayer(selected) ? returnTo?.origin : null;
    const prior = returnTo?.prior;
    returnTo = undefined;
    selected = null;
    clearCalls();
    card.hidden = true;
    room.textContent = "";
    owner.classList.remove("profile-open");
    owner.removeAttribute("role");
    owner.removeAttribute("aria-modal");
    owner.removeAttribute("aria-label");
    document.removeEventListener("click", outside, true);
    document.removeEventListener("keydown", keys, true);
    window.removeEventListener("pagehide", suspend);
    if (focused) {
      const destination = [
        origin, hud.querySelector<HTMLElement>(".hud-sidebar-toggle"), prior,
        hud.querySelector<HTMLElement>(".hud-status-pill"), hud.querySelector<HTMLElement>(".hud-toggle-btn"),
      ].find(el => canFocus(el ?? null));
      destination?.focus({ preventScroll: true });
      if (fromWave && destination && document.activeElement === destination && !destroyed) {
        clearWaveReturn();
        waveReturn = destination;
        destination.addEventListener("keydown", preventHeldReaction);
        destination.addEventListener("blur", clearWaveReturn);
      }
    }
    cb.onOpenChange?.(false);
  }

  function render(): void {
    if (!selected) return;
    const { selfId, floor } = store.get();
    const player = visiblePlayer(selected);
    if (!player) return close(card);
    swatch.style.background = avatarColor(player.avatarId);
    if (name.textContent !== player.name || !owner.hasAttribute("aria-label")) {
      owner.setAttribute("aria-label", "Profile of " + player.name);
      text(name, player.name);
    }
    bot.hidden = !player.isNpc;
    chip.dataset.dept = player.department;
    text(chip, player.department);
    const meta = PRESENCE_META[player.presence];
    dot.style.background = meta.color;
    text(label, meta.label + " · " + (SOURCE_LABEL[player.source] ?? "system"));
    const location = areaNameFor(floor, player);
    text(room, location ?? "");
    area.hidden = location === null;
    choices(selected, !!player.isNpc || selfId === selected);
    card.hidden = false;
  }

  function outside(event: MouseEvent) {
    if (event.target === owner || !owner.contains(event.target as Node)) close();
  }
  function suspend() { close(null); }

  function keys(event: KeyboardEvent) {
    if (event.defaultPrevented || !owner.contains(event.target as Node)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    } else if (event.key === "Tab") {
      // In compact mode the actual safety controls and inbox share this
      // interaction. Do not tab into the game or underneath the card.
      const controls = Array.from(owner.querySelectorAll<HTMLButtonElement>("button:enabled"))
        .filter(el => el.getClientRects().length);
      // A roster or call change can leave focus on a neutral heading or
      // status. It may precede the first remaining button in DOM order.
      const from = event.target as Node;
      const direction = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
      const wrap = event.shiftKey ? controls.at(-1) : controls[0];
      if (wrap && !controls.some(el => from.compareDocumentPosition(el) & direction)) {
        event.preventDefault();
        wrap.focus();
      }
    }
  }

  return {
    open(sessionId) {
      if (destroyed) return;
      const player = visiblePlayer(sessionId);
      if (!player) return close(card);
      const origin = hud.querySelector<HTMLElement>('.roster-row[data-session="' + CSS.escape(sessionId) + '"] .roster-info-btn');
      const prior = document.activeElement;
      returnTo = { origin, player, prior: prior instanceof HTMLElement && !owner.contains(prior) &&
        !prior.closest(".roster-row") ? prior : null };
      if (!selected) {
        cb.onOpenChange?.(true);
        // A modal profile must include the actual microphone, Leave and
        // incoming decisions in the same accessible interaction.
        owner.classList.add("profile-open");
        owner.setAttribute("role", "dialog");
        owner.setAttribute("aria-modal", "true");
        document.addEventListener("click", outside, true);
        document.addEventListener("keydown", keys, true);
        window.addEventListener("pagehide", suspend);
      }
      selected = sessionId;
      render();
      card.scrollTop = 0;
      closeBtn.focus({ preventScroll: true });
    },
    render,
    close: () => close(card),
    destroy() {
      destroyed = true;
      clearWaveReturn();
      close(null);
      card.remove();
    },
  };
}
