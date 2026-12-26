// ---------------------------------------------------------------------------
// Profile card. A small, dismissable card that shows a single player's identity
// and live presence: avatar color swatch, name (+"·bot" for NPCs), department
// chip, presence dot + label + source ("In Meeting · calendar"), current area,
// and a "👋 Wave" button that sends the WAVE emote FROM YOU (your own emote —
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
import type { CallSnapshot } from "../rtc/call-session";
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
  onCall?(sessionId: string, kind: RtcCallKind, shown: CallSnapshot): void;
  callSnapshot?(): CallSnapshot;
  isNpcHidden(): boolean;
}

export interface ProfileCardHandle {
  open(sessionId: string): void;
  render(): void;
  close(): void;
  destroy(): void;
}

let nextReasonId = 0;

export function mountProfileCard(parent: HTMLElement, store: Store, cb: ProfileCardCallbacks): ProfileCardHandle {
  const card = document.createElement("div");
  card.className = "profile-card";
  card.hidden = true;
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "Player profile");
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
  closeBtn.onclick = close;
  const chip = node("span", "dept-chip", node("div", "profile-row", card));
  const presence = node("div", "profile-row profile-presence", card);
  const dot = node("span", "presence-dot", presence);
  const label = node("span", "profile-presence-label", presence);
  const area = node("div", "profile-row profile-area", card);
  node("span", "profile-area-icon", area).textContent = "📍";
  const room = node("span", "profile-area-name", area);
  const calls = node("div", "profile-call-btns", card);
  const reason = node("div", "profile-call-reason", card);
  reason.id = "profile-call-reason-" + ++nextReasonId;
  reason.setAttribute("role", "status");
  reason.hidden = true;
  let rendered: { id: string; shown: CallSnapshot } | undefined;
  function call(id: string, kind: RtcCallKind, shown: CallSnapshot) {
    const btn = node("button", "profile-wave-btn profile-call-btn", calls);
    btn.type = "button";
    const active = shown.current;
    btn.disabled = !reason.hidden;
    if (btn.disabled) btn.setAttribute("aria-describedby", reason.id);
    const media = active?.kind ?? kind;
    const icon = media === "video" ? "📹 " : "🎤 ";
    text(btn, icon + (active ? "Add to call" : kind === "video" ? "Video" : "Call"));
    btn.onclick = () => {
      if (btn.disabled || !btn.isConnected || calls.hidden || selected !== id || shown !== cb.callSnapshot?.()) return;
      const target = store.get().players.get(id);
      if (!target || target.isNpc || store.get().selfId === id) return;
      cb.onCall?.(id, media, shown);
      close();
    };
  }
  const wave = node("button", "profile-wave-btn", card);
  wave.type = "button";
  wave.textContent = "👋 Wave";
  wave.onclick = () => {
    if (selected) cb.onWave();
    close();
  };

  function clearCalls(): void {
    if (!rendered) return;
    rendered = undefined;
    calls.replaceChildren();
    reason.hidden = true;
    text(reason, "");
  }

  function close(): void {
    const restore = card.contains(document.activeElement);
    const id = selected;
    selected = null;
    clearCalls();
    card.hidden = true;
    room.textContent = "";
    if (restore && id) {
      parent.querySelector<HTMLElement>('.roster-row[data-session="' + CSS.escape(id) + '"] .roster-info-btn')
        ?.focus({ preventScroll: true });
    }
  }

  function render(): void {
    if (!selected) return;
    const { players, selfId, floor } = store.get();
    const player = players.get(selected);
    if (!player || (player.isNpc && cb.isNpcHidden())) return close();
    swatch.style.background = avatarColor(player.avatarId);
    text(name, player.name);
    bot.hidden = !player.isNpc;
    chip.dataset.dept = player.department;
    text(chip, player.department);
    const meta = PRESENCE_META[player.presence];
    dot.style.background = meta.color;
    text(label, meta.label + " · " + (SOURCE_LABEL[player.source] ?? "system"));
    const location = areaNameFor(floor, player);
    text(room, location ?? "");
    area.hidden = location === null;
    const shown = cb.callSnapshot?.();
    calls.hidden = !shown || !cb.onCall || !!player.isNpc || selfId === selected;
    const hadFocus = calls.contains(document.activeElement);
    if (!shown || calls.hidden) {
      clearCalls();
    } else if (rendered?.id !== selected || rendered.shown !== shown) {
      rendered = { id: selected, shown };
      const message = !shown.available ? "This session doesn’t support calls."
        : shown.waiting ? "Waiting for the office to confirm your request." : "";
      reason.hidden = !message;
      text(reason, message);
      calls.replaceChildren();
      if (shown.current) {
        call(selected, shown.current.kind, shown);
      } else {
        call(selected, "audio", shown);
        call(selected, "video", shown);
      }
    }
    // A changed action must never inherit a pending Enter or Space press.
    if (hadFocus && !calls.contains(document.activeElement)) name.focus({ preventScroll: true });
    card.hidden = false;
  }

  // Capture runs before the roster's click handler opens the card, so there
  // is no deferred listener that can outlive a session.
  const outside = (e: MouseEvent) => {
    if (selected && !card.contains(e.target as Node)) close();
  };
  const escape = (e: KeyboardEvent) => {
    if (selected && e.key === "Escape") close();
  };
  document.addEventListener("click", outside, true);
  document.addEventListener("keydown", escape);

  return {
    open(sessionId) {
      selected = sessionId;
      render();
      if (!card.hidden) closeBtn.focus({ preventScroll: true });
    },
    render,
    close,
    destroy() {
      close();
      document.removeEventListener("keydown", escape);
      document.removeEventListener("click", outside, true);
      card.remove();
    },
  };
}
