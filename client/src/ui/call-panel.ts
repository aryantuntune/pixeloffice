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
import "./call-offers.css";
import { CallManager } from "../rtc/call-manager";
import { startRingtone, stopRingtone, playJoinTone, playLeaveTone } from "../rtc/call-audio";

export interface CallPanelDeps extends CallActions {
  getSelfId: () => string;
  fetchBase?: string;
  sendSignal(p: RtcSignalC2S): void;
  toast?(message: string): void;
  ringNotice?(message: string): () => void;
}

export interface CallPanelHandle extends Pick<CallSession, "snapshot" | "subscribe" | "invite" | "room"> {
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
  video: HTMLVideoElement;
  caption: HTMLElement;
}

export function mountCallPanel(parent: HTMLElement, deps: CallPanelDeps): CallPanelHandle {
  const root = document.createElement("div");
  root.className = "call-root";
  parent.appendChild(root);
  const inbox = document.createElement("section");
  inbox.className = "call-invitations";
  inbox.setAttribute("aria-label", "Incoming calls");
  inbox.setAttribute("aria-live", "polite");
  parent.appendChild(inbox);
  const cards = new Map<string, {
    card: HTMLDivElement;
    invitation: CallOffer;
    answering: boolean;
    shown: CallSnapshot;
  }>();
  let recoveryCard: HTMLDivElement | undefined;
  let ringing = false;
  let call: CallStateS2C | null = null;
  const tiles = new Map<string, PeerTile>();
  let localStream: MediaStream | null = null;
  let selfVideo: HTMLVideoElement | undefined;
  let endGesture: (() => void) | undefined;
  let destroyed = false;
  let isTheaterMode = false;
  let isSelfHidden = false;
  let panelPos: { x: number; y: number } | null = null;
  let customWidth: number | null = null;
  const manager = new CallManager({
    selfId: deps.getSelfId,
    fetchBase: deps.fetchBase,
    sendSignal: (to, data, stamp) => deps.sendSignal({ to, data, ...stamp }),
    events: {
      onRemoteStream(peerId, stream) {
        let entry = tiles.get(peerId);
        if (!entry) {
          entry = createPeerTile(peerId);
          tiles.set(peerId, entry);
        }
        if (entry.video.srcObject !== stream) {
          entry.video.srcObject = stream;
          void entry.video.play().catch(() => {});
        }
        render();
      },
      onRemoteGone(peerId) {
        const entry = tiles.get(peerId);
        if (entry) {
          entry.video.srcObject = null;
          entry.tile.remove();
          tiles.delete(peerId);
        }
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
        for (const [id, entry] of tiles) {
          if (next.participants.some(p => p.sessionId === id)) continue;
          entry.video.srcObject = null;
          entry.tile.remove();
          tiles.delete(id);
        }
      }
      call = next;
      render();
    },
  });

  function releaseTiles(): void {
    endGesture?.();
    if (selfVideo) selfVideo.srcObject = null;
    selfVideo = undefined;
    localStream = null;
    for (const entry of tiles.values()) entry.video.srcObject = null;
    tiles.clear();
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
    return { tile, video, caption };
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

      const view = { card, invitation, shown, answering: answering === invitation };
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
        fallback.onblur = () => fallback?.remove();
        inbox.prepend(fallback);
      }
      fallback.focus({ preventScroll: true });
    }
  }

  function render(): void {
    if (destroyed) return;
    endGesture?.();
    if (selfVideo) selfVideo.srcObject = null;
    selfVideo = undefined;
    root.innerHTML = "";

    // Active media stays mounted when only the incoming choices change.
    if (call) {
      const shown = call;
      const panel = document.createElement("div");
      panel.className = `call-panel ${isTheaterMode ? "is-theater" : ""}`;
      if (customWidth && !isTheaterMode) {
        panel.style.width = `${customWidth}px`;
        panel.style.maxWidth = "none";
      }

      const isOutgoing = call.participants.length === 1 && call.pending.length > 0;
      const header = document.createElement("div");
      header.className = "call-panel-header";

      const headerLeft = document.createElement("div");
      headerLeft.className = "call-panel-header-left";

      const title = document.createElement("div");
      title.className = "call-panel-title";
      if (isOutgoing) {
        title.textContent = `Calling ${call.pending[0].name}…`;
      } else {
        const kindLabel = call.kind === "video" ? "Video" : "Voice";
        title.textContent = `${kindLabel} call · ${call.participants.length} people`;
      }
      headerLeft.appendChild(title);

      if (!isOutgoing && call.pending.length > 0) {
        const pendingLine = document.createElement("div");
        pendingLine.className = "call-pending";
        pendingLine.textContent = `Ringing ${call.pending.map((p) => p.name).join(", ")}…`;
        headerLeft.appendChild(pendingLine);
      }

      const headerActions = document.createElement("div");
      headerActions.className = "call-panel-header-actions";

      if (call.kind === "video") {
        const selfToggleBtn = document.createElement("button");
        selfToggleBtn.type = "button";
        selfToggleBtn.className = `call-panel-tool-btn ${isSelfHidden ? "is-active" : ""}`;
        selfToggleBtn.title = isSelfHidden ? "Show my video" : "Hide my video";
        selfToggleBtn.textContent = isSelfHidden ? "👁️‍🗨️" : "👁";
        selfToggleBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          isSelfHidden = !isSelfHidden;
          render();
        });
        headerActions.appendChild(selfToggleBtn);
      }

      const theaterBtn = document.createElement("button");
      theaterBtn.type = "button";
      theaterBtn.className = `call-panel-tool-btn ${isTheaterMode ? "is-active" : ""}`;
      theaterBtn.title = isTheaterMode ? "Restore compact dock" : "Expand theater mode";
      theaterBtn.textContent = isTheaterMode ? "🗗" : "⛶";
      theaterBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        isTheaterMode = !isTheaterMode;
        render();
      });
      headerActions.appendChild(theaterBtn);

      header.append(headerLeft, headerActions);

      // Drag-to-move handling on header
      header.addEventListener("pointerdown", (e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest("button")) return;
        e.preventDefault();
        const startX = e.clientX;
        const startY = e.clientY;
        const rect = root.getBoundingClientRect();
        const startLeft = rect.left;
        const startTop = rect.top;

        const onPointerMove = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          const maxX = Math.max(10, window.innerWidth - rect.width - 10);
          const maxY = Math.max(10, window.innerHeight - rect.height - 10);
          const newX = Math.min(Math.max(10, startLeft + dx), maxX);
          const newY = Math.min(Math.max(10, startTop + dy), maxY);
          panelPos = { x: newX, y: newY };
          root.style.left = `${newX}px`;
          root.style.top = `${newY}px`;
          root.style.bottom = "auto";
          root.style.transform = "none";
        };

        const onPointerUp = () => {
          window.removeEventListener("pointermove", onPointerMove);
          window.removeEventListener("pointerup", onPointerUp);
          window.removeEventListener("pointercancel", onPointerUp);
          endGesture = undefined;
        };

        endGesture?.();
        endGesture = onPointerUp;
        window.addEventListener("pointercancel", onPointerUp);
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", onPointerUp);
      });

      panel.appendChild(header);

      // Video tiles container
      const selfId = deps.getSelfId();
      const remotes = call.participants.filter((p) => p.sessionId !== selfId);
      const isGroup = remotes.length >= 2;
      const is1on1 = remotes.length === 1;
      const isAudio = call.kind === "audio";
      const grid = document.createElement("div");
      grid.className = `call-tiles ${isAudio ? "is-audio" : ""} ${isGroup ? "is-group" : is1on1 ? "is-1on1" : "is-solo"}`;
      for (const p of remotes) {
        let entry = tiles.get(p.sessionId);
        if (!entry) {
          entry = createPeerTile(p.sessionId);
          tiles.set(p.sessionId, entry);
        }
        entry.caption.textContent = manager.failedPeer(p.sessionId) ? p.name + " · Disconnected" : p.name;
        grid.appendChild(entry.tile);
      }

      // Self view: stays as sleek floating PiP in both 1:1 and group video calls
      if (call.kind === "video" && !isSelfHidden) {
        const selfTile = document.createElement("div");
        selfTile.className = "call-tile call-tile-self";
        const selfVid = selfVideo = document.createElement("video");
        selfVid.muted = true;
        selfVid.autoplay = true;
        selfVid.playsInline = true;
        if (localStream && selfVid.srcObject !== localStream) {
          selfVid.srcObject = localStream;
          void selfVid.play().catch(() => {});
        }
        const selfCap = document.createElement("span");
        selfCap.className = "call-tile-name";
        selfCap.textContent = "You";
        selfTile.append(selfVid, selfCap);
        grid.appendChild(selfTile);
      }

      panel.appendChild(grid);

      // Controls dock
      const controls = document.createElement("div");
      controls.className = "call-controls";

      const micBtn = document.createElement("button");
      micBtn.type = "button";
      micBtn.className = `call-btn call-btn-mic ${manager.isMicEnabled() ? "" : "is-muted"}`;
      const startingMic = manager.wantsMic() && !manager.isMicEnabled();
      micBtn.textContent = startingMic ? "Cancel mic" : manager.isMicEnabled() ? "🎤 Mute" : "🔇 Unmute";
      if (startingMic) micBtn.title = "Starting microphone. Click to mute.";
      micBtn.addEventListener("click", (e) => {
        e.preventDefault();
        if (call === shown) manager.setMicEnabled(!manager.wantsMic());
      });
      controls.appendChild(micBtn);

      if (call.kind === "video") {
        const camBtn = document.createElement("button");
        camBtn.type = "button";
        camBtn.className = `call-btn call-btn-cam ${manager.isCamEnabled() ? "" : "is-off"}`;
        const startingCam = manager.wantsCamera() && !manager.isCamEnabled();
        camBtn.textContent = startingCam ? "Cancel video" : manager.isCamEnabled() ? "📹 Camera off" : "📹 Camera on";
        if (startingCam) camBtn.title = "Starting camera. Click to cancel.";
        camBtn.addEventListener("click", (e) => {
          e.preventDefault();
          if (call === shown) manager.setCamEnabled(!manager.wantsCamera());
        });
        controls.appendChild(camBtn);
      }

      const leaveBtn = document.createElement("button");
      leaveBtn.type = "button";
      leaveBtn.className = "call-btn call-btn-hangup";
      leaveBtn.textContent = isOutgoing ? "✖ Cancel" : "✖ Leave";
      leaveBtn.addEventListener("click", (e) => {
        e.preventDefault();
        session.leave(shown);
      });
      controls.appendChild(leaveBtn);

      panel.appendChild(controls);

      // Corner drag-to-resize handle
      const resizeHandle = document.createElement("div");
      resizeHandle.className = "call-resize-handle";
      resizeHandle.title = "Drag to resize";
      resizeHandle.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const startX = e.clientX;
        const startWidth = panel.getBoundingClientRect().width;

        const onPointerMove = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          const maxWidth = Math.min(window.innerWidth - 40, 920);
          const newWidth = Math.min(Math.max(300, startWidth + dx), maxWidth);
          customWidth = newWidth;
          panel.style.width = `${newWidth}px`;
          panel.style.maxWidth = "none";
        };

        const onPointerUp = () => {
          window.removeEventListener("pointermove", onPointerMove);
          window.removeEventListener("pointerup", onPointerUp);
          window.removeEventListener("pointercancel", onPointerUp);
          endGesture = undefined;
        };

        endGesture?.();
        endGesture = onPointerUp;
        window.addEventListener("pointercancel", onPointerUp);
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", onPointerUp);
      });
      panel.appendChild(resizeHandle);

      // Restore preserved drag coordinates if moved
      if (panelPos) {
        root.style.left = `${panelPos.x}px`;
        root.style.top = `${panelPos.y}px`;
        root.style.bottom = "auto";
        root.style.transform = "none";
      }

      root.appendChild(panel);
    }
  }

  return {
    snapshot: () => session.snapshot(),
    subscribe: listener => session.subscribe(listener),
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
      inbox.remove();
      call = null;
      root.remove();
    },
  };
}
