// ---------------------------------------------------------------------------
// Call panel — floating conference & 1:1 call dock (video tiles + ring card).
//
// Replaces the old 2-tile proximity prompt with global calling. Operates on
// server-owned CallStateS2C / CallRingS2C / CallEndedS2C payloads — no distance
// tracking, no proximity recompute.
// ---------------------------------------------------------------------------

import type {
  CallOffersS2C,
  CallDecisionS2C,
  RtcSignalC2S,
  CallRingS2C,
  CallStateS2C,
  CallEndedS2C,
  RtcSignalS2C,
} from "@pixeloffice/shared";
import { CallSession, type CallActions, type CallSnapshot } from "../rtc/call-session";
import type { CallOffer } from "../rtc/call-offers";
import { mountVideoTile } from "./call-video";
import { mountDockTool } from "./call-tools";
import "./call-offers.css";
import { mountCallLayout } from "./call-layout";
import { mountPeerPlayback } from "./call-playback";
import { CallManager } from "../rtc/call-manager";
import { startRingtone, stopRingtone, playJoinTone, playLeaveTone } from "../rtc/call-audio";

export interface CallPanelDeps extends CallActions {
  getSelfId: () => string;
  fetchBase?: string;
  sendSignal(p: RtcSignalC2S): void;
  toast?(message: string): void;
  ringNotice?(message: string): () => void;
  /** Incoming choices can appear without changing the active call. */
  onChoicesChange?(visible: boolean): void;
}

export interface CallPanelHandle extends Pick<CallSession, "snapshot" | "subscribe" | "watchIncoming" | "invite" | "room"> {
  readonly surface: HTMLElement;
  readonly gameForeground: HTMLDialogElement;
  fit(): void;
  handleOffers(p: CallOffersS2C): void;
  handleDecision(p: CallDecisionS2C): void;
  handleRing(p: CallRingS2C): void;
  handleState(p: CallStateS2C): void;
  handleEnded(p: CallEndedS2C): void;
  handleSignal(p: RtcSignalS2C): void;
  destroy(): void;
}

interface PeerTile {
  tile: HTMLElement;
  picture?: ReturnType<typeof mountVideoTile>;
  video: HTMLVideoElement;
  caption: HTMLElement;
  playback?: ReturnType<typeof mountPeerPlayback>;
}

export function mountCallPanel(parent: HTMLElement, deps: CallPanelDeps): CallPanelHandle {
  const root = document.createElement("div");
  root.className = "call-root";
  const inbox = document.createElement("section");
  inbox.className = "call-invitations";
  inbox.setAttribute("aria-label", "Incoming calls");
  inbox.setAttribute("aria-live", "polite");
  const layout = mountCallLayout(parent, root, inbox);
  const cards = new Map<string, {
    card: HTMLDivElement;
    count: HTMLSpanElement;
    invitation: CallOffer;
    answering: boolean;
    shown: CallSnapshot;
  }>();
  let recoveryCard: HTMLDivElement | undefined;
  let ringing = false;
  let call: CallStateS2C | null = null;
  const tiles = new Map<string, PeerTile>();
  const playback = document.createElement("div");
  playback.className = "call-playbacks";
  let localStream: MediaStream | null = null;
  let selfTile: PeerTile | undefined;
  let dock: ReturnType<typeof createDock> | undefined;
  let destroyed = false;
  let isTheaterMode = false;
  let isSelfHidden = false;
  const manager = new CallManager({
    selfId: deps.getSelfId,
    fetchBase: deps.fetchBase,
    sendSignal: (to, data, stamp) => deps.sendSignal({ to, data, ...stamp }),
    events: {
      onRemoteStream(peerId, stream) {
        if (!call || destroyed || manager.failedPeer(peerId)) return;
        let entry = tiles.get(peerId);
        if (!entry) {
          entry = createPeerTile(peerId);
          tiles.set(peerId, entry);
        }
        if (entry.video.srcObject !== stream) {
          entry.playback?.destroy();
          entry.video.srcObject = stream;
          entry.playback = mountPeerPlayback(entry.video, stream, getPeerName(peerId), {
            list: playback, dock: root, schedule: layout.schedule,
          });
        }
        render();
      },
      onRemoteGone(peerId) {
        removePeer(peerId);
        render();
      },
      onLocalStream(stream, _kind) {
        localStream = stream;
        render();
      },
      onMediaState(_state) {
        render();
      },
      onFailure() { session.leave(); },
      onError(message) {
        deps.toast?.(message);
      },
    },
  });

  const session = new CallSession(manager, {
    ...deps,
    selfId: deps.getSelfId,
    notice: deps.toast,
    notify(offer) {
      const body = offer.fromName + (offer.kind === "video" ? " is video calling…" : " is calling…");
      const dismiss = deps.ringNotice?.(body);
      let notification: Notification | undefined;
      try {
        if (typeof Notification !== "undefined" && Notification.permission === "granted") {
          notification = new Notification("PixelOffice", { body });
        }
      } catch { /* The in-office choice remains available. */ }
      return () => {
        dismiss?.();
        try { notification?.close(); } catch { /* Already dismissed by the browser. */ }
      };
    },
    choices: renderOffers,
    changed(next, joined) {
      if (!next) {
        releaseTiles();
        if (session.available()) playLeaveTone();
      } else {
        if (joined) {
          if (call) releaseTiles();
          playJoinTone();
        }
        for (const id of tiles.keys()) {
          if (next.participants.some(p => p.sessionId === id)) continue;
          removePeer(id);
        }
      }
      call = next;
      render();
    },
  });

  function removePeer(id: string): void {
    const entry = tiles.get(id);
    if (!entry) return;
    entry.playback?.destroy();
    entry.picture?.destroy();
    entry.video.srcObject = null;
    entry.tile.remove();
    tiles.delete(id);
  }

  function releaseTiles(): void {
    layout.cancelGesture();
    dock = undefined;
    if (!destroyed && root.contains(document.activeElement)) {
      const profile = layout.surface.querySelector<HTMLElement>(".profile-card:not([hidden]) .profile-name");
      if (profile) profile.focus();
      else if (layout.foreground.open) layout.foreground.focus({ preventScroll: true });
    }
    root.replaceChildren();
    layout.schedule();
    if (selfTile) {
      selfTile.picture?.destroy();
      selfTile.video.srcObject = null;
      selfTile = undefined;
    }
    localStream = null;
    for (const id of tiles.keys()) removePeer(id);
  }

  const hide = () => session.suspend();
  const show = () => session.restore();
  globalThis.addEventListener?.("pagehide", hide);
  globalThis.addEventListener?.("pageshow", show);

  function createPeerTile(peerId: string): PeerTile {
    const tile = document.createElement("div");
    tile.className = "call-tile";
    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;
    const caption = document.createElement("span");
    caption.className = "call-tile-name";
    caption.textContent = getPeerName(peerId);
    tile.append(video, caption);
    const picture = call?.kind === "video" ? mountVideoTile(tile, video, caption) : undefined;
    return { tile, video, caption, picture };
  }

  function getPeerName(peerId: string): string {
    if (!call) return "Participant";
    const found = call.participants.find((p) => p.sessionId === peerId);
    return found?.name ?? "Participant";
  }

  function renderOffers(offers: readonly CallOffer[], answering?: CallOffer, recovery?: "checking" | "retry"): void {
    const audible = !destroyed && offers.some(offer => offer !== answering);
    if (ringing !== audible) {
      ringing = audible;
      if (audible) startRingtone();
      else stopRingtone();
    }
    if (destroyed) return;
    deps.onChoicesChange?.(offers.length > 0 || !!recovery);
    const shown = session.snapshot();
    inbox.classList.toggle("is-busy", !!shown.current);
    const focused = document.hasFocus() && inbox.contains(document.activeElement) ? document.activeElement : null;
    let fallback: HTMLElement | undefined;
    for (const [id, view] of cards) {
      if (!offers.some(offer => offer.callId === id)) {
        cards.delete(id);
        view.card.remove();
      }
    }
    for (const invitation of offers) {
      const previous = cards.get(invitation.callId);
      // The same immutable offer represents the same audience and revision.
      // A harmless source roster refresh updates the click's current snapshot
      // without detaching a focused keyboard control.
      if (previous?.invitation === invitation && previous.answering === (answering === invitation) &&
          previous.shown.current?.membership === shown.current?.membership &&
          previous.shown.current?.callId === shown.current?.callId &&
          previous.shown.current?.kind === shown.current?.kind &&
          previous.shown.waiting === shown.waiting && previous.shown.available === shown.available) {
        previous.shown = shown;
        continue;
      }
      const card = document.createElement("div");
      card.className = "call-ring";
      card.setAttribute("role", "group");
      const media = invitation.kind === "video" ? "video" : "voice";
      card.setAttribute("aria-label", invitation.fromName + " · " + media + " call");

      const title = document.createElement("div");
      title.className = "call-ring-title";
      title.setAttribute("role", "heading");
      title.setAttribute("aria-level", "2");
      title.tabIndex = -1;
      title.textContent = answering === invitation ? "Checking your choice" : invitation.fromName + " is calling";

      const audience = document.createElement("div");
      audience.className = "call-ring-audience";
      const names = invitation.participants.map(p => p.name);
      audience.textContent = (media === "video" ? "Video" : "Voice") + " · " + names.length + " in call";
      const count = document.createElement("span");
      count.className = "call-invite-count";
      audience.append(count);
      const list = document.createElement("div");
      list.className = "call-ring-sub";
      list.textContent = names.join(", ");
      card.append(title, audience, list);
      if (previous?.invitation.offerId === invitation.offerId &&
          previous.invitation.rosterRevision !== invitation.rosterRevision) {
        const update = document.createElement("div");
        update.className = "call-ring-note";
        update.textContent = "Participants changed. Review before answering.";
        card.appendChild(update);
      }
      if (shown.current) {
        const note = document.createElement("div");
        note.className = "call-ring-note";
        note.textContent = "Switching leaves your current call." +
          (shown.current.kind === "audio" && media === "video" ? " Your camera will stay off." : "");
        card.appendChild(note);
      }

      const view = { card, count, invitation, shown, answering: answering === invitation };
      const buttons = document.createElement("div");
      buttons.className = "call-ring-btns";
      function control(action: "reject" | "switch" | "accept", label: string) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "call-btn call-btn-" + action;
        button.textContent = label;
        button.disabled = shown.waiting || !shown.available;
        button.addEventListener("click", () => {
          if (button.isConnected && cards.get(invitation.callId) === view) {
            session.answer(invitation, action, view.shown);
          }
        });
        buttons.appendChild(button);
      }
      if (answering === invitation) {
        card.setAttribute("aria-busy", "true");
        buttons.textContent = "Waiting for the call…";
      } else if (shown.current) {
        control("reject", "Stay in current call");
        control("switch", "Switch to " + media);
      } else {
        control("accept", "Accept " + media);
        control("reject", "Reject");
      }
      card.appendChild(buttons);
      cards.set(invitation.callId, view);
      if (previous) {
        if (previous.card.contains(focused)) fallback = title;
        previous.card.replaceWith(card);
      } else inbox.appendChild(card);
    }
    // Keep existing cards and buttons in place when another invitation rings.
    let index = 0;
    for (const { count } of cards.values()) {
      const label = cards.size > 1 ? ++index + " of " + cards.size + " invitations" : "";
      if (count.textContent !== label) count.textContent = label;
    }
    if (recoveryCard && recoveryCard.dataset.recovery !== recovery) {
      recoveryCard.remove();
      recoveryCard = undefined;
    }
    if (recovery && !recoveryCard) {
      const status = recoveryCard = document.createElement("div");
      status.dataset.recovery = recovery;
      status.setAttribute("role", "status");
      status.tabIndex = -1;
      status.className = "call-offer-recovery";
      status.textContent = recovery === "checking" ? "Checking invitations…" : "Some invitations may be missing.";
      if (recovery === "retry") {
        const retry = document.createElement("button");
        retry.className = "call-btn call-offer-retry";
        retry.type = "button";
        retry.textContent = "Check invitations";
        retry.onclick = () => { if (retry.isConnected) session.retryOffers(); };
        status.appendChild(retry);
      }
      inbox.prepend(status);
    }
    // A replacement offer, a changed seat and a retired choice all require
    // a fresh decision. Do not redirect a held key onto a different action.
    if (focused && !focused.isConnected && document.activeElement === document.body && session.available()) {
      if (!fallback) {
        fallback = document.createElement("div");
        fallback.setAttribute("role", "status");
        fallback.className = "call-choice-status";
        fallback.textContent = "Call choices updated.";
        fallback.tabIndex = -1;
        const status = fallback;
        status.onblur = () => layout.retireChoice(status);
        inbox.prepend(fallback);
      }
      fallback.focus({ preventScroll: true });
    }
    layout.schedule();
  }

  // Keep controls, focus and playing video elements for this admission.
  // releaseTiles retires the entire dock on Leave, Switch and teardown.
  function createDock(shown: CallStateS2C) {
    function box(parent: HTMLElement, className: string) {
      const element = document.createElement("div");
      element.className = className;
      return parent.appendChild(element);
    }
    function button(parent: HTMLElement, className: string, activate: () => void) {
      const control = document.createElement("button");
      control.type = "button";
      control.className = className;
      control.onclick = () => {
        if (!destroyed && control.isConnected && call === shown) activate();
      };
      return parent.appendChild(control);
    }

    const panel = box(root, "call-panel");
    const header = box(panel, "call-panel-header");
    const info = box(header, "call-panel-header-left");
    const title = box(info, "call-panel-title").appendChild(document.createElement("span"));
    const pending = box(info, "call-pending");
    pending.id = "call-ringing-names";
    const count = box(info, "call-ringing-count");
    const shortCount = box(info, "call-ringing-count is-short");
    const cue = box(header, "call-ringing-cue");
    cue.setAttribute("aria-hidden", "true");
    cue.textContent = "↕";
    const actions = box(header, "call-panel-header-actions");
    const video = shown.kind === "video";
    const selfToggle = video ? mountDockTool(button(actions, "call-panel-tool-btn", () => {
      isSelfHidden = !isSelfHidden;
      render();
    }), "preview") : null;
    const theater = mountDockTool(button(actions, "call-panel-tool-btn", () => {
      isTheaterMode = !isTheaterMode;
      render();
    }), "theater");
    const grid = box(panel, "call-tiles");
    const preview = video ? createPeerTile(deps.getSelfId()) : null;
    if (preview) {
      preview.tile.classList.add("call-tile-self");
      preview.caption.textContent = "You";
      selfTile = preview;
      preview.video.muted = true;
      grid.appendChild(preview.tile);
    }

    // The audio player and even the entire tile grid can be hidden in a
    // compact dock. Recovery stays next to the existing safety controls.
    panel.append(playback);
    const controls = box(panel, "call-controls");
    const mic = button(controls, "call-btn call-btn-mic", () => manager.setMicEnabled(!manager.wantsMic()));
    const camera = video ? button(controls, "call-btn call-btn-cam", () => {
      manager.setCamEnabled(!manager.wantsCamera());
    }) : null;
    const leave = button(controls, "call-btn call-btn-hangup", () => session.leave(shown));
    box(panel, "call-resize-handle").title = "Drag to resize";

    return (next: CallStateS2C) => {
      shown = next;
      const outgoing = next.participants.length === 1 && next.pending.length > 0;
      title.textContent = outgoing ? `Calling ${next.pending[0].name}…` :
        `${video ? "Video" : "Voice"} call · ${next.participants.length} people`;
      pending.hidden = outgoing || !next.pending.length;
      pending.textContent = pending.hidden ? "" : `Ringing ${next.pending.map(p => p.name).join(", ")}…`;
      count.textContent = pending.hidden || !video ? "" : next.pending.length === 1
        ? "Ringing 1 person…" : `Ringing ${next.pending.length} people…`;
      shortCount.textContent = count.textContent ? `${next.pending.length} ringing` : "";
      panel.classList.toggle("is-theater", isTheaterMode);
      theater(isTheaterMode);

      const remotes = next.participants.filter(p => p.sessionId !== deps.getSelfId());
      grid.className = "call-tiles" + (video ? "" : " is-audio") +
        (remotes.length >= 2 ? " is-group" : remotes.length ? " is-1on1" : " is-solo");
      for (const peer of remotes) {
        let entry = tiles.get(peer.sessionId);
        if (!entry) {
          entry = createPeerTile(peer.sessionId);
          tiles.set(peer.sessionId, entry);
        }
        const name = video && !peer.name.trim() ? "Participant" : peer.name;
        const failed = manager.failedPeer(peer.sessionId);
        entry.caption.textContent = failed && !entry.picture ? name + " · Disconnected" : name;
        entry.playback?.rename(name);
        entry.picture?.update(failed ? "disconnected" : "media");
        if (entry.tile.parentElement !== grid) grid.insertBefore(entry.tile, preview?.tile ?? null);
      }
      if (selfToggle && preview) {
        selfToggle(isSelfHidden);
        preview.tile.hidden = isSelfHidden;
        const stream = isSelfHidden ? null : localStream;
        if (preview.video.srcObject !== stream) {
          preview.video.srcObject = stream;
          if (stream) void preview.video.play().catch(() => {});
        }
      }

      const startingMic = manager.wantsMic() && !manager.isMicEnabled();
      mic.classList.toggle("is-muted", !manager.isMicEnabled());
      mic.textContent = startingMic ? "Cancel mic" : manager.isMicEnabled() ? "Mute" : "Unmute";
      mic.title = startingMic ? "Starting microphone. Click to mute." : "";
      if (camera) {
        const startingCam = manager.wantsCamera() && !manager.isCamEnabled();
        preview?.picture?.update(startingCam ? "starting" : manager.wantsCamera() ? "media" : "camera-off");
        camera.classList.toggle("is-off", !manager.isCamEnabled());
        camera.textContent = startingCam ? "Cancel video" : manager.isCamEnabled() ? "Camera off" : "Camera on";
        camera.title = startingCam ? "Starting camera. Click to cancel." : "";
      }
      leave.textContent = outgoing ? "Cancel" : "Leave";
    };
  }

  function render(): void {
    if (destroyed || !call) return;
    dock ??= createDock(call);
    dock(call);
    layout.schedule();
  }

  return {
    surface: layout.surface,
    gameForeground: layout.foreground,
    fit: layout.schedule,
    snapshot: () => session.snapshot(),
    subscribe: listener => session.subscribe(listener),
    watchIncoming: (from, changed) => session.watchIncoming(from, changed),
    invite: (to, kind, shown) => session.invite(to, kind, shown),
    room: (room, kind, shown) => session.room(room, kind, shown),
    handleDecision: message => session.decision(message),
    handleOffers: message => session.reconcile(message),
    handleRing: message => session.ring(message),
    handleState: message => session.state(message),
    handleEnded(p: CallEndedS2C): void {
      if (!session.ended(p) || p.offerId) return;
      if (p.reason === "left" || p.reason === "empty") deps.toast?.("Call ended.");
    },
    handleSignal: message => session.signal(message),

    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      globalThis.removeEventListener?.("pagehide", hide);
      globalThis.removeEventListener?.("pageshow", show);
      session.destroy();
      releaseTiles();
      cards.clear();
      recoveryCard = undefined;
      call = null;
      layout.destroy();
    },
  };
}
